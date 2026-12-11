import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";

import { closeTestDatabases, resetTestDatabase } from "../helpers/testDb";
import { getDb } from "@/db/client";
import { tasks, users } from "@/db/schema";
import { eq } from "drizzle-orm";
import { resetAuthInstance } from "@/lib/auth";
import { createFirstAdmin } from "@/lib/adminBootstrap";
import { AuthorizationError, type Actor } from "@/lib/rbac";
import { createTask, listAssignees, updateTask } from "@/lib/tasks";
import { listNotifications } from "@/lib/notifications";

/**
 * Assigning a task to another account.
 *
 * The interesting cases are the ones where a picker could quietly destroy data: a
 * patch that omits the field must leave it alone, an explicit empty value must
 * clear it, and a deactivated account must be refused rather than notified.
 */
describe("task assignment", () => {
  const PASSWORD = "Task-Assignment-Password-2026!";

  function actorFor(user: { id: string; role: Actor["role"] }): Actor {
    return { userId: user.id, role: user.role, twoFactorEnabled: true, sessionFresh: true };
  }

  let owner: Actor;
  let assigneeId = "";
  let otherId = "";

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
    resetTestDatabase("taskAssignment");
    resetAuthInstance();
    owner = (await makeUser("admin", "Assigning Owner")).actor;
    assigneeId = (await makeUser("user", "Ada Assignee")).id;
    otherId = (await makeUser("user", "Grace Assignee")).id;
  });

  afterAll(() => {
    closeTestDatabases();
  });

  async function newTask(title = "Ship the report") {
    return createTask(owner, { actor: owner, status: "todo", title });
  }

  function rowOf(taskId: string) {
    const [row] = getDb().select().from(tasks).where(eq(tasks.id, taskId)).all();
    return row!;
  }

  it("lists active accounts, by display name", async () => {
    const choices = await listAssignees(owner);
    expect(choices.map((choice) => choice.id)).toContain(assigneeId);
    expect(choices.map((choice) => choice.id)).toContain(otherId);
    expect(choices.map((choice) => choice.label)).toContain("Ada Assignee");
  });

  it("leaves an assignee out of the list once the account is deactivated", async () => {
    getDb().update(users).set({ banned: true }).where(eq(users.id, assigneeId)).run();

    const choices = await listAssignees(owner);
    expect(choices.map((choice) => choice.id)).not.toContain(assigneeId);
    expect(choices.map((choice) => choice.id)).toContain(otherId);
  });

  it("refuses the picker to a role that may not share work", async () => {
    const reader = { ...owner, role: "read_only" as Actor["role"] };
    await expect(listAssignees(reader)).rejects.toBeInstanceOf(AuthorizationError);
  });

  it("assigns, reassigns and clears", async () => {
    const task = await newTask();

    await updateTask(owner, { actor: owner, taskId: task.id, assigneeId });
    expect(rowOf(task.id).assigneeId).toBe(assigneeId);

    await updateTask(owner, { actor: owner, taskId: task.id, assigneeId: otherId });
    expect(rowOf(task.id).assigneeId).toBe(otherId);

    await updateTask(owner, { actor: owner, taskId: task.id, assigneeId: null });
    expect(rowOf(task.id).assigneeId).toBeNull();
  });

  it("leaves the assignee alone when the patch omits the field", async () => {
    const task = await newTask();
    await updateTask(owner, { actor: owner, taskId: task.id, assigneeId });

    // An untouched select must not overwrite the value — this is the case a form
    // that always submits its fields would get wrong.
    await updateTask(owner, { actor: owner, taskId: task.id, title: "Renamed only" });
    expect(rowOf(task.id).assigneeId).toBe(assigneeId);
    expect(rowOf(task.id).title).toBe("Renamed only");
  });

  it("refuses to assign to a deactivated account", async () => {
    const task = await newTask();
    getDb().update(users).set({ banned: true }).where(eq(users.id, assigneeId)).run();

    await expect(
      updateTask(owner, { actor: owner, taskId: task.id, assigneeId }),
    ).rejects.toMatchObject({ reason: "invalid_assignee" });
    expect(rowOf(task.id).assigneeId).toBeNull();
  });

  it("notifies on assignment and on reassignment, but not on unassignment", async () => {
    const task = await newTask();

    await updateTask(owner, { actor: owner, taskId: task.id, assigneeId });
    expect(unreadFor(assigneeId)).toBe(1);

    await updateTask(owner, { actor: owner, taskId: task.id, assigneeId: otherId });
    expect(unreadFor(otherId)).toBe(1);
    // The first assignee is not told about the second one.
    expect(unreadFor(assigneeId)).toBe(1);

    await updateTask(owner, { actor: owner, taskId: task.id, assigneeId: null });
    expect(unreadFor(otherId)).toBe(1);
  });

  it("creates a task already assigned", async () => {
    const task = await createTask(owner, {
      actor: owner,
      status: "todo",
      title: "Assigned at birth",
      assigneeId,
    });
    expect(rowOf(task.id).assigneeId).toBe(assigneeId);
    expect(unreadFor(assigneeId)).toBe(1);
  });

  function unreadFor(userId: string): number {
    return listNotifications({ userId, filter: "unread", page: 1, pageSize: 50 }).unread;
  }
});
