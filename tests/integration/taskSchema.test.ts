/**
 * Integration tests for the tasks and task_notes tables (packet 2L).
 *
 * Tests schema constraints, foreign keys, indexes, and cascade behavior.
 * Uses the shared `db` fixture from `tests/fixtures/db.ts`.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { createFirstAdmin } from "@/lib/adminBootstrap";
import { closeDatabase, getDb } from "@/db/client";
import { task_notes, tasks } from "@/db/schema";
import { users } from "@/db/schema/auth";
import { resetAuthInstance } from "@/lib/auth";
import { deferStatement, resetTestDatabase } from "../helpers/testDb";

const PASSWORD = "Task-Schema-Password-2026!";
let adminUserId: string;
let user2Id: string;
let user3Id: string;

beforeEach(async () => {
  resetTestDatabase("taskSchema");
  const admin = await createFirstAdmin({
    name: "Task Schema Test Admin",
    email: "task-schema-admin@test.local",
    password: PASSWORD,
  });
  adminUserId = admin.id;
  // Only one install may hold bootstrap privilege; extra fixtures are ordinary
  // accounts, and they are only ever used as assignees here.
  const user2 = await createFirstAdmin({
    name: "User Two",
    email: "user2@test.local",
    password: PASSWORD,
    role: "user",
  });
  user2Id = user2.id;
  const user3 = await createFirstAdmin({
    name: "User Three",
    email: "user3@test.local",
    password: PASSWORD,
    role: "user",
  });
  user3Id = user3.id;
  resetAuthInstance();
});

afterAll(() => {
  closeDatabase();
});

describe("tasks table", () => {
  it("creates a task with all fields", async () => {
    const now = new Date().toISOString();
    const [task] = (await getDb()
      .insert(tasks)
      .values({
        id: "task-create-all",
        ownerUserId: adminUserId,
        title: "Create a task with all fields",
        description: "A task with every field populated.",
        status: "todo",
        priority: "high",
        parentId: null,
        assigneeId: user2Id,
        createdAt: now,
        updatedAt: now,
        dueAt: new Date(Date.now() + 86_400_000).toISOString(),
        reminderMinutes: 60,
        progress: 50,
        completedAt: null,
      })
      .returning()) as (typeof tasks.$inferSelect)[];

    expect(task!.id).toBe("task-create-all");
    expect(task!.ownerUserId).toBe(adminUserId);
    expect(task!.title).toBe("Create a task with all fields");
    expect(task!.status).toBe("todo");
    expect(task!.priority).toBe("high");
    expect(task!.assigneeId).toBe(user2Id);
    expect(task!.progress).toBe(50);
    expect(task!.completedAt).toBeNull();
  });

  it("creates a task with defaults", async () => {
    const now = new Date().toISOString();
    const [task] = (await getDb()
      .insert(tasks)
      .values({
        id: "task-defaults",
        ownerUserId: adminUserId,
        title: "A minimal task",
        createdAt: now,
        updatedAt: now,
      })
      .returning()) as (typeof tasks.$inferSelect)[];

    expect(task!.status).toBe("backlog");
    expect(task!.priority).toBe("medium");
    expect(task!.progress).toBe(0);
    expect(task!.parentId).toBeNull();
    expect(task!.assigneeId).toBeNull();
    expect(task!.dueAt).toBeNull();
    expect(task!.reminderMinutes).toBeNull();
    expect(task!.completedAt).toBeNull();
  });

  it("rejects invalid status", async () => {
    const now = new Date().toISOString();
    await expect(
      deferStatement(() =>
        getDb()
          .insert(tasks)
          .values({
            id: "task-bad-status",
            ownerUserId: adminUserId,
            title: "Bad status",
            status: "invalid_status",
            createdAt: now,
            updatedAt: now,
          })
          .run(),
      ),
    ).rejects.toThrow(/CHECK constraint failed: tasks_status_chk/);
  });

  it("rejects invalid priority", async () => {
    const now = new Date().toISOString();
    await expect(
      deferStatement(() =>
        getDb()
          .insert(tasks)
          .values({
            id: "task-bad-priority",
            ownerUserId: adminUserId,
            title: "Bad priority",
            priority: "critical",
            createdAt: now,
            updatedAt: now,
          })
          .run(),
      ),
    ).rejects.toThrow();
  });

  it("rejects progress out of range", async () => {
    const now = new Date().toISOString();
    await expect(
      deferStatement(() =>
        getDb()
          .insert(tasks)
          .values({
            id: "task-bad-progress",
            ownerUserId: adminUserId,
            title: "Bad progress",
            progress: 101,
            createdAt: now,
            updatedAt: now,
          })
          .run(),
      ),
    ).rejects.toThrow();
  });

  it("rejects done status with progress not 100", async () => {
    const now = new Date().toISOString();
    await expect(
      deferStatement(() =>
        getDb()
          .insert(tasks)
          .values({
            id: "task-done-not-100",
            ownerUserId: adminUserId,
            title: "Done but not 100%",
            status: "done",
            progress: 99,
            createdAt: now,
            updatedAt: now,
          })
          .run(),
      ),
    ).rejects.toThrow();
  });

  it("allows done status with progress 100", async () => {
    const now = new Date().toISOString();
    const [task] = (await getDb()
      .insert(tasks)
      .values({
        id: "task-done-100",
        ownerUserId: adminUserId,
        title: "Done at 100%",
        status: "done",
        progress: 100,
        completedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .returning()) as (typeof tasks.$inferSelect)[];

    expect(task!.status).toBe("done");
    expect(task!.progress).toBe(100);
  });

  it("rejects title too long", async () => {
    const now = new Date().toISOString();
    await expect(
      deferStatement(() =>
        getDb()
          .insert(tasks)
          .values({
            id: "task-long-title",
            ownerUserId: adminUserId,
            title: "a".repeat(301),
            createdAt: now,
            updatedAt: now,
          })
          .run(),
      ),
    ).rejects.toThrow();
  });

  it("rejects empty title", async () => {
    const now = new Date().toISOString();
    await expect(
      deferStatement(() =>
        getDb()
          .insert(tasks)
          .values({
            id: "task-empty-title",
            ownerUserId: adminUserId,
            title: "",
            createdAt: now,
            updatedAt: now,
          })
          .run(),
      ),
    ).rejects.toThrow();
  });

  it("rejects description too long", async () => {
    const now = new Date().toISOString();
    await expect(
      deferStatement(() =>
        getDb()
          .insert(tasks)
          .values({
            id: "task-long-desc",
            ownerUserId: adminUserId,
            title: "Long description",
            description: "x".repeat(5001),
            createdAt: now,
            updatedAt: now,
          })
          .run(),
      ),
    ).rejects.toThrow();
  });

  it("rejects invalid due_at format", async () => {
    const now = new Date().toISOString();
    await expect(
      deferStatement(() =>
        getDb()
          .insert(tasks)
          .values({
            id: "task-bad-due",
            ownerUserId: adminUserId,
            title: "Bad due date",
            dueAt: "not-a-date",
            createdAt: now,
            updatedAt: now,
          })
          .run(),
      ),
    ).rejects.toThrow();
  });

  it("rejects reminder_minutes out of range", async () => {
    const now = new Date().toISOString();
    await expect(
      deferStatement(() =>
        getDb()
          .insert(tasks)
          .values({
            id: "task-bad-reminder",
            ownerUserId: adminUserId,
            title: "Bad reminder",
            reminderMinutes: -1,
            createdAt: now,
            updatedAt: now,
          })
          .run(),
      ),
    ).rejects.toThrow();
  });

  it("rejects reminder_minutes above 10080", async () => {
    const now = new Date().toISOString();
    await expect(
      deferStatement(() =>
        getDb()
          .insert(tasks)
          .values({
            id: "task-reminder-too-high",
            ownerUserId: adminUserId,
            title: "Reminder too high",
            reminderMinutes: 10081,
            createdAt: now,
            updatedAt: now,
          })
          .run(),
      ),
    ).rejects.toThrow();
  });

  it("allows reminder_minutes at boundaries", async () => {
    const now = new Date().toISOString();
    const [t1] = (await getDb()
      .insert(tasks)
      .values({
        id: "task-reminder-0",
        ownerUserId: adminUserId,
        title: "Reminder 0",
        reminderMinutes: 0,
        createdAt: now,
        updatedAt: now,
      })
      .returning()) as (typeof tasks.$inferSelect)[];
    expect(t1!.reminderMinutes).toBe(0);

    const [t2] = (await getDb()
      .insert(tasks)
      .values({
        id: "task-reminder-max",
        ownerUserId: adminUserId,
        title: "Reminder max",
        reminderMinutes: 10080,
        createdAt: now,
        updatedAt: now,
      })
      .returning()) as (typeof tasks.$inferSelect)[];
    expect(t2!.reminderMinutes).toBe(10080);
  });

  it("enforces owner_user_id foreign key", async () => {
    const now = new Date().toISOString();
    await expect(
      deferStatement(() =>
        getDb()
          .insert(tasks)
          .values({
            id: "task-bad-owner",
            ownerUserId: "nonexistent-user",
            title: "Bad owner",
            createdAt: now,
            updatedAt: now,
          })
          .run(),
      ),
    ).rejects.toThrow();
  });

  it("enforces assignee_id foreign key", async () => {
    const now = new Date().toISOString();
    await expect(
      deferStatement(() =>
        getDb()
          .insert(tasks)
          .values({
            id: "task-bad-assignee",
            ownerUserId: adminUserId,
            title: "Bad assignee",
            assigneeId: "nonexistent-user",
            createdAt: now,
            updatedAt: now,
          })
          .run(),
      ),
    ).rejects.toThrow();
  });

  it("enforces parent_id foreign key", async () => {
    const now = new Date().toISOString();
    await expect(
      deferStatement(() =>
        getDb()
          .insert(tasks)
          .values({
            id: "task-bad-parent",
            ownerUserId: adminUserId,
            title: "Bad parent",
            parentId: "nonexistent-task",
            createdAt: now,
            updatedAt: now,
          })
          .run(),
      ),
    ).rejects.toThrow();
  });

  it("allows self-referencing parent", async () => {
    const now = new Date().toISOString();
    // First create the parent task.
    await getDb()
      .insert(tasks)
      .values({
        id: "task-parent-1",
        ownerUserId: adminUserId,
        title: "Parent task",
        createdAt: now,
        updatedAt: now,
      })
      .run();

    // Then create the child with parent_id pointing to the parent.
    const [child] = (await getDb()
      .insert(tasks)
      .values({
        id: "task-child-1",
        ownerUserId: adminUserId,
        title: "Child task",
        parentId: "task-parent-1",
        createdAt: now,
        updatedAt: now,
      })
      .returning()) as (typeof tasks.$inferSelect)[];

    expect(child!.parentId).toBe("task-parent-1");
  });

  it("cascades delete on parent task deletion", async () => {
    const now = new Date().toISOString();
    // Create parent and child.
    await getDb()
      .insert(tasks)
      .values({
        id: "task-parent-cascade",
        ownerUserId: adminUserId,
        title: "Parent for cascade",
        createdAt: now,
        updatedAt: now,
      })
      .run();

    await getDb()
      .insert(tasks)
      .values({
        id: "task-child-cascade",
        ownerUserId: adminUserId,
        title: "Child for cascade",
        parentId: "task-parent-cascade",
        createdAt: now,
        updatedAt: now,
      })
      .run();

    // Delete the parent.
    await getDb().delete(tasks).where(eq(tasks.id, "task-parent-cascade"));

    // Child should be gone.
    const remaining = await getDb().select().from(tasks).where(eq(tasks.id, "task-child-cascade"));
    expect(remaining).toHaveLength(0);
  });

  it("cascades delete on owner user deletion", async () => {
    const now = new Date().toISOString();
    await getDb()
      .insert(tasks)
      .values({
        id: "task-owner-cascade",
        ownerUserId: adminUserId,
        title: "Owner cascade",
        createdAt: now,
        updatedAt: now,
      })
      .run();

    // Delete the owner user.
    await getDb().delete(users).where(eq(users.id, adminUserId));

    // Task should be gone.
    const remaining = await getDb().select().from(tasks).where(eq(tasks.id, "task-owner-cascade"));
    expect(remaining).toHaveLength(0);
  });

  it("sets assignee to null on user deletion", async () => {
    const now = new Date().toISOString();
    // Create a task assigned to user-2.
    await getDb()
      .insert(tasks)
      .values({
        id: "task-assignee-cascade",
        ownerUserId: adminUserId,
        title: "Assignee cascade",
        assigneeId: user2Id,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    // Delete user-2.
    await getDb().delete(users).where(eq(users.id, user2Id));

    // Task should still exist but assignee should be null.
    const [task] = (await getDb()
      .select()
      .from(tasks)
      .where(eq(tasks.id, "task-assignee-cascade"))) as (typeof tasks.$inferSelect)[];
    expect(task).toBeDefined();
    expect(task!.assigneeId).toBeNull();
  });

  it("queries by owner and status", async () => {
    const now = new Date().toISOString();
    await getDb()
      .insert(tasks)
      .values([
        {
          id: "task-query-1",
          ownerUserId: adminUserId,
          title: "Query test 1",
          status: "todo",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "task-query-2",
          ownerUserId: adminUserId,
          title: "Query test 2",
          status: "todo",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "task-query-3",
          ownerUserId: adminUserId,
          title: "Query test 3",
          status: "in_progress",
          createdAt: now,
          updatedAt: now,
        },
      ])
      .run();

    const todos = await getDb()
      .select()
      .from(tasks)
      .where(eq(tasks.ownerUserId, adminUserId))
      .orderBy(tasks.id);

    expect(todos).toHaveLength(3);

    const todoOnly = todos.filter((t: typeof tasks.$inferSelect) => t.status === "todo");
    expect(todoOnly).toHaveLength(2);
  });

  it("queries by assignee", async () => {
    const now = new Date().toISOString();
    await getDb()
      .insert(tasks)
      .values([
        {
          id: "task-assign-query-1",
          ownerUserId: adminUserId,
          title: "Assigned to user-2",
          assigneeId: user2Id,
          status: "todo",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "task-assign-query-2",
          ownerUserId: adminUserId,
          title: "Assigned to user-3",
          assigneeId: user3Id,
          status: "todo",
          createdAt: now,
          updatedAt: now,
        },
      ])
      .run();

    const assigned = await getDb().select().from(tasks).where(eq(tasks.assigneeId, user2Id));
    expect(assigned).toHaveLength(1);
    expect(assigned[0]!.title).toBe("Assigned to user-2");
  });

  it("queries by parent", async () => {
    const now = new Date().toISOString();
    await getDb()
      .insert(tasks)
      .values([
        {
          id: "task-parent-query",
          ownerUserId: adminUserId,
          title: "Parent for query",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "task-child-query-1",
          ownerUserId: adminUserId,
          title: "Child 1",
          parentId: "task-parent-query",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "task-child-query-2",
          ownerUserId: adminUserId,
          title: "Child 2",
          parentId: "task-parent-query",
          createdAt: now,
          updatedAt: now,
        },
      ])
      .run();

    const children = await getDb()
      .select()
      .from(tasks)
      .where(eq(tasks.parentId, "task-parent-query"));
    expect(children).toHaveLength(2);
  });
});

describe("task_notes table", () => {
  it("creates a note for a task", async () => {
    const now = new Date().toISOString();
    // First create the task.
    await getDb()
      .insert(tasks)
      .values({
        id: "task-note-parent",
        ownerUserId: adminUserId,
        title: "Task with note",
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const [note] = (await getDb()
      .insert(task_notes)
      .values({
        id: "note-1",
        taskId: "task-note-parent",
        authorUserId: adminUserId,
        content: "This is a test note.",
        createdAt: now,
        updatedAt: now,
      })
      .returning()) as (typeof task_notes.$inferSelect)[];

    expect(note!.taskId).toBe("task-note-parent");
    expect(note!.authorUserId).toBe(adminUserId);
    expect(note!.content).toBe("This is a test note.");
  });

  it("rejects note with empty content", async () => {
    const now = new Date().toISOString();
    await getDb()
      .insert(tasks)
      .values({
        id: "task-note-empty",
        ownerUserId: adminUserId,
        title: "Task for empty note",
        createdAt: now,
        updatedAt: now,
      })
      .run();

    await expect(
      deferStatement(() =>
        getDb()
          .insert(task_notes)
          .values({
            id: "note-empty",
            taskId: "task-note-empty",
            authorUserId: adminUserId,
            content: "",
            createdAt: now,
            updatedAt: now,
          })
          .run(),
      ),
    ).rejects.toThrow();
  });

  it("rejects note with content too long", async () => {
    const now = new Date().toISOString();
    await getDb()
      .insert(tasks)
      .values({
        id: "task-note-long",
        ownerUserId: adminUserId,
        title: "Task for long note",
        createdAt: now,
        updatedAt: now,
      })
      .run();

    await expect(
      deferStatement(() =>
        getDb()
          .insert(task_notes)
          .values({
            id: "note-long",
            taskId: "task-note-long",
            authorUserId: adminUserId,
            content: "x".repeat(10001),
            createdAt: now,
            updatedAt: now,
          })
          .run(),
      ),
    ).rejects.toThrow();
  });

  it("rejects note for nonexistent task", async () => {
    const now = new Date().toISOString();
    await expect(
      deferStatement(() =>
        getDb()
          .insert(task_notes)
          .values({
            id: "note-bad-task",
            taskId: "nonexistent-task",
            authorUserId: adminUserId,
            content: "Bad task reference",
            createdAt: now,
            updatedAt: now,
          })
          .run(),
      ),
    ).rejects.toThrow();
  });

  it("rejects note for nonexistent author", async () => {
    const now = new Date().toISOString();
    await getDb()
      .insert(tasks)
      .values({
        id: "task-note-author",
        ownerUserId: adminUserId,
        title: "Task for bad author note",
        createdAt: now,
        updatedAt: now,
      })
      .run();

    await expect(
      deferStatement(() =>
        getDb()
          .insert(task_notes)
          .values({
            id: "note-bad-author",
            taskId: "task-note-author",
            authorUserId: "nonexistent-user",
            content: "Bad author reference",
            createdAt: now,
            updatedAt: now,
          })
          .run(),
      ),
    ).rejects.toThrow();
  });

  it("cascades delete notes when task is deleted", async () => {
    const now = new Date().toISOString();
    // Create task and note.
    await getDb()
      .insert(tasks)
      .values({
        id: "task-note-cascade",
        ownerUserId: adminUserId,
        title: "Task for cascade",
        createdAt: now,
        updatedAt: now,
      })
      .run();

    await getDb()
      .insert(task_notes)
      .values({
        id: "note-cascade",
        taskId: "task-note-cascade",
        authorUserId: adminUserId,
        content: "Note to cascade",
        createdAt: now,
        updatedAt: now,
      })
      .run();

    // Delete the task.
    await getDb().delete(tasks).where(eq(tasks.id, "task-note-cascade"));

    // Note should be gone.
    const remaining = await getDb()
      .select()
      .from(task_notes)
      .where(eq(task_notes.id, "note-cascade"));
    expect(remaining).toHaveLength(0);
  });

  it("queries notes by task", async () => {
    const now = new Date().toISOString();
    await getDb()
      .insert(tasks)
      .values({
        id: "task-notes-query",
        ownerUserId: adminUserId,
        title: "Task with multiple notes",
        createdAt: now,
        updatedAt: now,
      })
      .run();

    await getDb()
      .insert(task_notes)
      .values([
        {
          id: "note-query-1",
          taskId: "task-notes-query",
          authorUserId: adminUserId,
          content: "First note",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "note-query-2",
          taskId: "task-notes-query",
          authorUserId: adminUserId,
          content: "Second note",
          createdAt: now,
          updatedAt: now,
        },
      ])
      .run();

    const notes = await getDb()
      .select()
      .from(task_notes)
      .where(eq(task_notes.taskId, "task-notes-query"))
      .orderBy(task_notes.createdAt, task_notes.id);

    expect(notes).toHaveLength(2);
    expect(notes[0]!.content).toBe("First note");
  });

  it("allows multiple authors on the same task", async () => {
    const now = new Date().toISOString();
    await getDb()
      .insert(tasks)
      .values({
        id: "task-multi-author",
        ownerUserId: adminUserId,
        title: "Multi-author task",
        createdAt: now,
        updatedAt: now,
      })
      .run();

    await getDb()
      .insert(task_notes)
      .values([
        {
          id: "note-author-1",
          taskId: "task-multi-author",
          authorUserId: adminUserId,
          content: "Note from user 1",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "note-author-2",
          taskId: "task-multi-author",
          authorUserId: user2Id,
          content: "Note from user 2",
          createdAt: now,
          updatedAt: now,
        },
      ])
      .run();

    const notes = await getDb()
      .select()
      .from(task_notes)
      .where(eq(task_notes.taskId, "task-multi-author"));

    expect(notes).toHaveLength(2);
    const authors = notes.map((n: typeof task_notes.$inferSelect) => n.authorUserId);
    expect(authors).toContain(adminUserId);
    expect(authors).toContain(user2Id);
  });
});
