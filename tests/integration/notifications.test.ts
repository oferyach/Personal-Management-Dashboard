import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";

import { closeTestDatabases, resetTestDatabase } from "../helpers/testDb";
import { getDb } from "@/db/client";
import { reminder_schedules, tasks } from "@/db/schema";
import { and, eq } from "drizzle-orm";
import { resetAuthInstance } from "@/lib/auth";
import { createFirstAdmin } from "@/lib/adminBootstrap";
import type { Actor } from "@/lib/rbac";
import { createTask, updateTask } from "@/lib/tasks";
import {
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
} from "@/lib/notifications";
import { enqueueJob } from "@/lib/jobs";
import { runOneTick } from "@/lib/worker";
import { replaceReminders } from "@/lib/reminders";

/**
 * The inbox end to end: a job runs, a row lands, the reader sees it, and a second
 * pass does not land a second row.
 *
 * Delivery goes through the real queue rather than by calling the handler, because
 * the guarantee under test is the combination of claim → run → dedupe.
 */
describe("notification pipeline", () => {
  const PASSWORD = "Notification-Pipeline-Password-2026!";

  function actorFor(user: { id: string; role: Actor["role"] }): Actor {
    return { userId: user.id, role: user.role, twoFactorEnabled: true, sessionFresh: true };
  }

  let owner: Actor;
  let assigneeId = "";

  async function makeUser(role: Actor["role"], name: string) {
    const created = await createFirstAdmin({
      name,
      email: `${randomUUID().slice(0, 8)}@example.internal`,
      password: PASSWORD,
      role,
    });
    return { id: created.id, actor: actorFor({ id: created.id, role: created.role }) };
  }

  beforeEach(async () => {
    resetTestDatabase("notifications");
    resetAuthInstance();
    owner = (await makeUser("admin", "Inbox Owner")).actor;
    assigneeId = (await makeUser("user", "Inbox Assignee")).id;
  });

  afterAll(() => {
    closeTestDatabases();
  });

  function inboxFor(userId: string) {
    return listNotifications({ userId, filter: "all", page: 1, pageSize: 50 });
  }

  async function drainQueue(workerId: string): Promise<number> {
    let ran = 0;
    while (await runOneTick(workerId)) ran += 1;
    return ran;
  }

  it("turns a due reminder into one inbox row, however many times the queue is drained", async () => {
    const dueIn = new Date(Date.now() + 60_000).toISOString();
    const task = await createTask(owner, {
      actor: owner,
      status: "todo",
      title: "Renew the domain",
      dueAt: dueIn,
    });

    // An offset of zero makes the reminder due immediately, which is the only way
    // to reach delivery without waiting on the clock.
    replaceReminders({
      userId: owner.userId,
      subjectType: "task",
      subjectId: task.id,
      startsAt: dueIn,
      offsets: [0],
    });

    const [scheduled] = getDb()
      .select()
      .from(reminder_schedules)
      .where(
        and(eq(reminder_schedules.userId, owner.userId), eq(reminder_schedules.subjectId, task.id)),
      )
      .all();
    expect(scheduled).toBeDefined();

    enqueueJob({
      type: "reminder.deliver",
      payload: { reminderId: scheduled!.id },
      dedupeKey: `test-deliver:${scheduled!.id}`,
    });

    await drainQueue(`test-worker:${randomUUID().slice(0, 8)}`);

    const first = inboxFor(owner.userId);
    expect(first.items).toHaveLength(1);
    expect(first.items[0]?.kind).toBe("reminder_due");
    expect(first.unread).toBe(1);

    // Re-delivering the same reminder is a retry, not a second message.
    enqueueJob({
      type: "reminder.deliver",
      payload: { reminderId: scheduled!.id },
      dedupeKey: `test-deliver-retry:${scheduled!.id}`,
    });
    await drainQueue(`test-worker:${randomUUID().slice(0, 8)}`);

    expect(inboxFor(owner.userId).items).toHaveLength(1);
  });

  it("notifies an assignee when a task is assigned, and only once per assignee", async () => {
    const task = await createTask(owner, {
      actor: owner,
      status: "todo",
      title: "Write the runbook",
    });
    expect(inboxFor(assigneeId).items).toHaveLength(0);

    await updateTask(owner, { actor: owner, taskId: task.id, assigneeId });

    const afterAssign = inboxFor(assigneeId);
    expect(afterAssign.items).toHaveLength(1);
    expect(afterAssign.items[0]?.kind).toBe("task_assigned");
    expect(afterAssign.items[0]?.params).toMatchObject({ title: "Write the runbook" });
    expect(afterAssign.items[0]?.subjectType).toBe("task");
    expect(afterAssign.items[0]?.subjectId).toBe(task.id);

    // Re-saving the same assignment must not stack a second row.
    await updateTask(owner, { actor: owner, taskId: task.id, assigneeId });
    expect(inboxFor(assigneeId).items).toHaveLength(1);
  });

  it("does not notify a user about a task they own", async () => {
    const task = await createTask(owner, { actor: owner, status: "todo", title: "Self-assigned" });
    await updateTask(owner, { actor: owner, taskId: task.id, assigneeId: owner.userId });
    expect(inboxFor(owner.userId).items).toHaveLength(0);
  });

  it("keeps one inbox out of another user's sight", async () => {
    const stranger = (await makeUser("user", "Stranger")).actor;
    const task = await createTask(owner, { actor: owner, status: "todo", title: "Private thing" });
    await updateTask(owner, { actor: owner, taskId: task.id, assigneeId });

    expect(inboxFor(stranger.userId).items).toHaveLength(0);
    expect(inboxFor(assigneeId).items).toHaveLength(1);
  });

  it("marks read state per reader", async () => {
    const task = await createTask(owner, { actor: owner, status: "todo", title: "Read me" });
    await updateTask(owner, { actor: owner, taskId: task.id, assigneeId });

    const [row] = inboxFor(assigneeId).items;
    expect(row).toBeDefined();

    const stranger = (await makeUser("user", "Nobody")).actor;
    expect(markNotificationRead(stranger.userId, row!.id)).toBe(false);

    expect(markNotificationRead(assigneeId, row!.id)).toBe(true);
    expect(inboxFor(assigneeId).unread).toBe(0);
  });

  it("marks every unread row read in one call", async () => {
    const first = await createTask(owner, { actor: owner, status: "todo", title: "One" });
    await updateTask(owner, { actor: owner, taskId: first.id, assigneeId });
    const second = await createTask(owner, { actor: owner, status: "todo", title: "Two" });
    await updateTask(owner, { actor: owner, taskId: second.id, assigneeId });

    expect(inboxFor(assigneeId).unread).toBe(2);
    expect(markAllNotificationsRead(assigneeId)).toBe(2);
    expect(inboxFor(assigneeId).unread).toBe(0);
  });

  it("claims and completes a queued job in one tick", async () => {
    enqueueJob({
      type: "reminder.plan",
      payload: {},
      dedupeKey: `test-plan:${randomUUID()}`,
    });

    expect(await runOneTick(`test-worker:${randomUUID().slice(0, 8)}`)).toBe(true);
    // Nothing left to claim once the single job is done.
    expect(await runOneTick(`test-worker:${randomUUID().slice(0, 8)}`)).toBe(false);
  });

  it("lists a task by owner without leaking other owners' rows", async () => {
    const stranger = (await makeUser("user", "Other Owner")).actor;
    await createTask(owner, { actor: owner, status: "todo", title: "Mine" });
    await createTask(stranger, { actor: stranger, status: "todo", title: "Theirs" });

    const mine = getDb().select().from(tasks).where(eq(tasks.ownerUserId, owner.userId)).all();
    expect(mine.map((row) => row.title)).toEqual(["Mine"]);
  });
});
