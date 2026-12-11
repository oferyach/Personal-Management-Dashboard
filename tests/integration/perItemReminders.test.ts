import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";

import { closeTestDatabases, resetTestDatabase } from "../helpers/testDb";
import { getDb } from "@/db/client";
import { events, reminder_schedules, tasks } from "@/db/schema";
import { and, eq } from "drizzle-orm";
import { resetAuthInstance } from "@/lib/auth";
import { createFirstAdmin } from "@/lib/adminBootstrap";
import type { Actor } from "@/lib/rbac";
import { createTask, updateTask } from "@/lib/tasks";
import { createEvent, deleteEvent, updateEvent } from "@/lib/events";
import { planForUser } from "@/lib/reminders";
import { savePreferences } from "@/lib/preferences";

/**
 * Per-item reminder offsets.
 *
 * The property under test is that an item's own offset is planned the moment it is
 * saved, rather than waiting for the worker's next scan — and that going back to
 * "use my default" actually clears the override instead of being ignored.
 */
describe("per-item reminders", () => {
  const PASSWORD = "Per-Item-Reminder-Password-2026!";
  let actor: Actor;

  function actorFor(user: { id: string; role: Actor["role"] }): Actor {
    return { userId: user.id, role: user.role, twoFactorEnabled: true, sessionFresh: true };
  }

  beforeEach(async () => {
    resetTestDatabase("perItemReminders");
    resetAuthInstance();
    const created = await createFirstAdmin({
      name: "Reminder Owner",
      email: `reminders-${randomUUID().slice(0, 8)}@example.internal`,
      password: PASSWORD,
      role: "admin",
    });
    actor = actorFor({ id: created.id, role: created.role });
  });

  afterAll(() => {
    closeTestDatabases();
  });

  const soon = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

  function allReminders(subjectType: "task" | "event", subjectId: string) {
    return getDb()
      .select()
      .from(reminder_schedules)
      .where(
        and(
          eq(reminder_schedules.subjectType, subjectType),
          eq(reminder_schedules.subjectId, subjectId),
        ),
      )
      .all();
  }

  /**
   * The rows that still matter.
   *
   * A re-plan cancels the previous row rather than deleting it, so a count of every
   * row would grow with each edit. Only pending rows are reminders that can fire.
   */
  function remindersFor(subjectType: "task" | "event", subjectId: string) {
    return allReminders(subjectType, subjectId).filter((row) => row.status === "pending");
  }

  async function newEvent(reminderMinutes?: number) {
    return createEvent(actor, {
      actor,
      title: "Dentist",
      start: soon(120),
      end: soon(180),
      reminderMinutes,
    });
  }

  it("plans a task's own offset straight away", async () => {
    const task = await createTask(actor, {
      actor,
      status: "todo",
      title: "Call the insurer",
      dueAt: soon(60),
      reminderMinutes: 30,
    });

    const rows = remindersFor("task", task.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.offsetMinutes).toBe(30);
    // 30 minutes before a due time 60 minutes away is 30 minutes from now.
    const fireIn = Date.parse(rows[0]!.fireAt) - Date.now();
    expect(fireIn).toBeGreaterThan(25 * 60_000);
    expect(fireIn).toBeLessThan(35 * 60_000);
  });

  it("leaves the offset null when the form chose the default", async () => {
    const task = await createTask(actor, {
      actor,
      status: "todo",
      title: "Follow the default",
      dueAt: soon(60),
    });
    expect(
      getDb().select().from(tasks).where(eq(tasks.id, task.id)).all()[0]?.reminderMinutes,
    ).toBeNull();
  });

  it("re-plans when the offset changes, and does not stack rows", async () => {
    const task = await createTask(actor, {
      actor,
      status: "todo",
      title: "Moving target",
      dueAt: soon(120),
      reminderMinutes: 60,
    });
    expect(remindersFor("task", task.id)).toHaveLength(1);

    await updateTask(actor, { actor, taskId: task.id, reminderMinutes: 15 });
    expect(remindersFor("task", task.id)).toHaveLength(1);
    expect(remindersFor("task", task.id)[0]?.offsetMinutes).toBe(15);
    // The superseded row is kept, not deleted: it is the record of what was planned.
    expect(allReminders("task", task.id)).toHaveLength(2);
  });

  it("clears the override when the offset is set back to the default", async () => {
    const task = await createTask(actor, {
      actor,
      status: "todo",
      title: "Set then unset",
      dueAt: soon(120),
      reminderMinutes: 45,
    });
    expect(
      getDb().select().from(tasks).where(eq(tasks.id, task.id)).all()[0]?.reminderMinutes,
    ).toBe(45);

    await updateTask(actor, { actor, taskId: task.id, reminderMinutes: null });
    expect(
      getDb().select().from(tasks).where(eq(tasks.id, task.id)).all()[0]?.reminderMinutes,
    ).toBeNull();
  });

  it("cancels pending reminders when the task is completed", async () => {
    const task = await createTask(actor, {
      actor,
      status: "todo",
      title: "Finish me",
      dueAt: soon(60),
      reminderMinutes: 30,
    });
    expect(remindersFor("task", task.id)[0]?.status).toBe("pending");

    // todo → done is not a legal transition, and completing sets progress to 100.
    await updateTask(actor, { actor, taskId: task.id, status: "in_progress" });
    await updateTask(actor, { actor, taskId: task.id, status: "review" });
    const { completeTask } = await import("@/lib/tasks");
    await completeTask(actor, task.id);
    expect(remindersFor("task", task.id)).toHaveLength(0);
    expect(allReminders("task", task.id).length).toBeGreaterThan(0);
  });

  it("removes the task's reminders when it is deleted", async () => {
    const task = await createTask(actor, {
      actor,
      status: "todo",
      title: "Delete me",
      dueAt: soon(60),
      reminderMinutes: 30,
    });
    const { deleteTask } = await import("@/lib/tasks");
    await deleteTask(actor, task.id);

    // `reminder_schedules.subject_id` has no foreign key, so cancellation is the
    // only thing that stops a reminder outliving its task.
    expect(allReminders("task", task.id).every((row) => row.status === "cancelled")).toBe(true);
  });

  it("rejects an offset outside the permitted range", async () => {
    await expect(
      createTask(actor, {
        actor,
        status: "todo",
        title: "Too far",
        dueAt: soon(60),
        reminderMinutes: -1,
      }),
    ).rejects.toMatchObject({ reason: "invalid_reminder" });
    await expect(
      createTask(actor, {
        actor,
        status: "todo",
        title: "Too far",
        dueAt: soon(60),
        reminderMinutes: 99_999,
      }),
    ).rejects.toMatchObject({ reason: "invalid_reminder" });
  });

  it("plans an event's own offset straight away", async () => {
    const event = await newEvent(45);

    const rows = remindersFor("event", event.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.offsetMinutes).toBe(45);
  });

  it("stores no override for an event that follows the default", async () => {
    const event = await newEvent();
    expect(
      getDb().select().from(events).where(eq(events.id, event.id)).all()[0]?.reminderMinutes,
    ).toBeNull();
  });

  it("re-plans an event when its offset changes", async () => {
    const event = await newEvent(30);
    await updateEvent(actor, {
      actor,
      eventId: event.id,
      expectedUpdatedAt: event.updatedAt,
      reminderMinutes: 10,
    });

    const rows = remindersFor("event", event.id);
    expect(rows.some((row) => row.offsetMinutes === 10)).toBe(true);
  });

  it("cancels an event's reminders when it is deleted", async () => {
    const event = await newEvent(30);
    await deleteEvent(actor, {
      actor,
      eventId: event.id,
      expectedUpdatedAt: event.updatedAt,
    });

    expect(allReminders("event", event.id).every((row) => row.status === "cancelled")).toBe(true);
  });
});

/**
 * A start in the past can never carry a reminder: `planRowsFor` skips any fire time
 * that has already gone by, so such an event saved, appeared scheduled, and quietly
 * emailed nobody. That is how the feature looked broken from the outside.
 */
describe("past starts", () => {
  const PASSWORD = "Past-Start-Password-2026!";
  let actor: Actor;

  beforeEach(async () => {
    resetTestDatabase("pastStarts");
    resetAuthInstance();
    const created = await createFirstAdmin({
      name: "Past Start Owner",
      email: `past-${randomUUID().slice(0, 8)}@example.internal`,
      password: PASSWORD,
      role: "admin",
    });
    actor = { userId: created.id, role: created.role, twoFactorEnabled: true, sessionFresh: true };
  });

  afterAll(() => {
    closeTestDatabases();
  });

  it("creates a past event but plans no reminder for it", async () => {
    // The service stays permissive on purpose: recording something that already
    // happened is legitimate, and the suite depends on past-dated fixtures. The form
    // layer refuses it instead. What must never happen is the silent half — a saved
    // event that looks scheduled and queues nothing.
    const event = await createEvent(actor, {
      actor,
      title: "Yesterday",
      start: new Date(Date.now() - 2 * 60 * 60_000).toISOString(),
      end: new Date(Date.now() - 60 * 60_000).toISOString(),
      reminderMinutes: 15,
    });
    expect(getDb().select().from(events).all()).toHaveLength(1);
    expect(
      getDb()
        .select()
        .from(reminder_schedules)
        .where(
          and(
            eq(reminder_schedules.subjectType, "event"),
            eq(reminder_schedules.subjectId, event.id),
            eq(reminder_schedules.status, "pending"),
          ),
        )
        .all(),
    ).toHaveLength(0);
  });

  it("still creates one that starts in the future, and plans its reminder", async () => {
    const event = await createEvent(actor, {
      actor,
      title: "Tomorrow",
      start: new Date(Date.now() + 2 * 60 * 60_000).toISOString(),
      end: new Date(Date.now() + 3 * 60 * 60_000).toISOString(),
      reminderMinutes: 15,
    });
    expect(getDb().select().from(events).all()).toHaveLength(1);
    const pending = getDb()
      .select()
      .from(reminder_schedules)
      .where(
        and(
          eq(reminder_schedules.subjectType, "event"),
          eq(reminder_schedules.subjectId, event.id),
          eq(reminder_schedules.status, "pending"),
        ),
      )
      .all();
    expect(pending).toHaveLength(1);
  });

  it("still allows editing a record of something that already happened", async () => {
    const event = await createEvent(actor, {
      actor,
      title: "From now",
      start: new Date(Date.now() + 2 * 60 * 60_000).toISOString(),
      end: new Date(Date.now() + 3 * 60 * 60_000).toISOString(),
      reminderMinutes: null,
    });
    // Correcting the record of a meeting that took place is not a scheduling act, so
    // the guard is on creation only.
    const updated = await updateEvent(actor, {
      actor,
      eventId: event.id,
      expectedUpdatedAt: event.updatedAt,
      title: "From now (renamed)",
      start: new Date(Date.now() - 2 * 60 * 60_000).toISOString(),
      end: new Date(Date.now() - 60 * 60_000).toISOString(),
    });
    expect(updated.title).toBe("From now (renamed)");
  });
});

/**
 * The mute flag: "no reminder" is a third state, not a value of `reminder_minutes`.
 *
 * NULL there already means "follow the owner's profile offsets" and 0 is a real answer
 * ("at the time"), so no number could have meant "none". The property under test is that
 * muting survives a change to the profile defaults — which is the whole reason it is a
 * flag and not an empty offset list.
 */
describe("muted reminders", () => {
  const PASSWORD = "Muted-Reminder-Password-2026!";
  let actor: Actor;
  let userId: string;

  beforeEach(async () => {
    resetTestDatabase("mutedReminders");
    resetAuthInstance();
    const created = await createFirstAdmin({
      name: "Muted Owner",
      email: `muted-${randomUUID().slice(0, 8)}@example.internal`,
      password: PASSWORD,
      role: "admin",
    });
    actor = { userId: created.id, role: created.role, twoFactorEnabled: true, sessionFresh: true };
    userId = created.id;
  });

  afterAll(() => {
    closeTestDatabases();
  });

  function pendingFor(subjectType: "task" | "event", subjectId: string) {
    return getDb()
      .select()
      .from(reminder_schedules)
      .where(
        and(
          eq(reminder_schedules.subjectType, subjectType),
          eq(reminder_schedules.subjectId, subjectId),
          eq(reminder_schedules.status, "pending"),
        ),
      )
      .all();
  }

  function setProfileOffsets(task: number[], calendar: number[]) {
    // Through the upsert, not a raw UPDATE: `createFirstAdmin` does not create a
    // preferences row, so an UPDATE would silently match nothing and the test would
    // then be asserting against "no profile at all" without saying so.
    savePreferences(userId, {
      defaultTaskReminderOffsets: task,
      defaultCalendarReminderOffsets: calendar,
    });
  }

  it("plans nothing for a muted event even though the profile has offsets", async () => {
    setProfileOffsets([15, 60], [15, 60]);
    const event = await createEvent(actor, {
      actor,
      title: "Silenced",
      start: new Date(Date.now() + 3 * 60 * 60_000).toISOString(),
      end: new Date(Date.now() + 4 * 60 * 60_000).toISOString(),
      reminderDisabled: true,
    });
    expect(pendingFor("event", event.id)).toHaveLength(0);
    expect(planForUser(userId)).toBe(0);
    expect(pendingFor("event", event.id)).toHaveLength(0);
  });

  it("plans nothing for a muted task even though the profile has offsets", async () => {
    setProfileOffsets([15, 60], [15, 60]);
    const task = await createTask(actor, {
      actor,
      title: "Silenced task",
      status: "todo",
      dueAt: new Date(Date.now() + 3 * 60 * 60_000).toISOString(),
      reminderDisabled: true,
    });
    expect(pendingFor("task", task.id)).toHaveLength(0);
  });

  it("resumes reminders when the mute is cleared", async () => {
    setProfileOffsets([15, 60], [15, 60]);
    const event = await createEvent(actor, {
      actor,
      title: "Was silenced",
      start: new Date(Date.now() + 3 * 60 * 60_000).toISOString(),
      end: new Date(Date.now() + 4 * 60 * 60_000).toISOString(),
      reminderDisabled: true,
    });
    expect(pendingFor("event", event.id)).toHaveLength(0);

    const updated = await updateEvent(actor, {
      actor,
      eventId: event.id,
      expectedUpdatedAt: event.updatedAt,
      reminderDisabled: false,
    });
    expect(updated.reminderDisabled).toBe(false);
    // Back on the profile offsets: two of them, for the one occurrence in the horizon.
    expect(pendingFor("event", event.id)).toHaveLength(2);
  });

  it("keeps the stored offset when muting, so un-muting restores it", async () => {
    setProfileOffsets([], []);
    const event = await createEvent(actor, {
      actor,
      title: "Forty five",
      start: new Date(Date.now() + 3 * 60 * 60_000).toISOString(),
      end: new Date(Date.now() + 4 * 60 * 60_000).toISOString(),
      reminderMinutes: 45,
    });
    expect(pendingFor("event", event.id)).toHaveLength(1);

    const muted = await updateEvent(actor, {
      actor,
      eventId: event.id,
      expectedUpdatedAt: event.updatedAt,
      reminderMinutes: null,
      reminderDisabled: true,
    });
    expect(pendingFor("event", event.id)).toHaveLength(0);
    expect(muted.reminderMinutes).toBe(null);

    const restored = await updateEvent(actor, {
      actor,
      eventId: event.id,
      expectedUpdatedAt: muted.updatedAt,
      reminderMinutes: 45,
      reminderDisabled: false,
    });
    expect(restored.reminderMinutes).toBe(45);
    expect(pendingFor("event", restored.id)).toHaveLength(1);
  });

  it("leaves the stored mute alone when a patch does not mention it", async () => {
    const event = await createEvent(actor, {
      actor,
      title: "Stays muted",
      start: new Date(Date.now() + 3 * 60 * 60_000).toISOString(),
      end: new Date(Date.now() + 4 * 60 * 60_000).toISOString(),
      reminderDisabled: true,
    });
    const updated = await updateEvent(actor, {
      actor,
      eventId: event.id,
      expectedUpdatedAt: event.updatedAt,
      title: "Renamed only",
    });
    expect(updated.reminderDisabled).toBe(true);
  });
});
