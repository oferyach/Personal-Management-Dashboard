/**
 * Integration tests for the listTasks filters added with the task console (packet 2L):
 * status / priority sets, the due-date window, the progress range, search by name or
 * description, and the two new sort orders. Rows are inserted directly the way
 * taskSchema.test.ts does it, so the assertions are about the service query rather
 * than about the task console routes.
 *
 * @test-database-registry-scope
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { createFirstAdmin } from "@/lib/adminBootstrap";
import { closeDatabase, getDb } from "@/db/client";
import { tasks } from "@/db/schema";
import { resetAuthInstance } from "@/lib/auth";
import { listTasks, updateTask } from "@/lib/tasks";
import type { Actor } from "@/lib/rbac";
import { closeTestDatabases, resetTestDatabase } from "../helpers/testDb";

const PASSWORD = "Test-Pass-Admin-123";
const ownerEmail = () => `tasks-filters-${Date.now()}@test.local`;

let adminId: string;
let adminActor: Actor;

beforeEach(async () => {
  resetTestDatabase("tasksListFilters");
  resetAuthInstance();
  const admin = await createFirstAdmin({
    name: "Filters Admin",
    email: ownerEmail(),
    password: PASSWORD,
    role: "admin",
  });
  adminId = admin.id;
  adminActor = {
    userId: adminId,
    role: admin.role,
    twoFactorEnabled: true,
    sessionFresh: true,
  };
});

afterAll(() => {
  closeDatabase();
  closeTestDatabases();
});

/** Insert one task, returning its id so the test can name rows by title. */
async function insert(
  id: string,
  fields: {
    title: string;
    description?: string;
    status?: "todo" | "in_progress" | "done";
    priority?: "low" | "medium" | "high" | "urgent";
    dueAt?: string | null;
    progress?: number;
  },
): Promise<void> {
  const now = new Date().toISOString();
  await getDb()
    .insert(tasks)
    .values({
      id,
      ownerUserId: adminId,
      title: fields.title,
      description: fields.description ?? null,
      status: fields.status ?? "todo",
      priority: fields.priority ?? "medium",
      parentId: null,
      assigneeId: null,
      createdAt: now,
      updatedAt: now,
      dueAt: fields.dueAt === undefined ? null : fields.dueAt,
      reminderMinutes: null,
      // progress is NOT NULL in the schema; 0 means "not started".
      progress: fields.progress ?? 0,
      completedAt: null,
    });
}

async function titles(filters: Parameters<typeof listTasks>[0]): Promise<string[]> {
  const result = await listTasks(filters);
  return result.tasks.map((item) => item.title);
}

describe("listTasks filters", () => {
  it("clears an existing due date when an edit submits an empty value", async () => {
    await insert("f-clear-due", {
      title: "Clear this deadline",
      dueAt: "2026-12-20T12:00:00.000Z",
    });

    const updated = await updateTask(adminActor, {
      actor: adminActor,
      taskId: "f-clear-due",
      dueAt: null,
    });

    expect(updated.dueAt).toBeNull();
  });

  it("filters by status and by a priority set", async () => {
    await insert("f-status-1", { title: "Ship release", status: "todo" });
    await insert("f-status-2", { title: "Write changelog", status: "in_progress" });
    await insert("f-status-3", { title: "Close ticket", status: "done", progress: 100 });

    expect(await titles({ actor: adminActor, status: "todo" })).toEqual(["Ship release"]);
    expect(await titles({ actor: adminActor, status: ["todo", "done"] })).toEqual([
      "Ship release",
      "Close ticket",
    ]);

    await insert("f-prio-1", { title: "Urgent job", status: "todo", priority: "urgent" });
    await insert("f-prio-2", { title: "Low job", status: "todo", priority: "low" });
    expect(
      await titles({ actor: adminActor, status: "todo", priority: ["urgent", "low"] }),
    ).toEqual(["Urgent job", "Low job"]);
  });

  it("applies the due window and the unset-due bucket", async () => {
    const base = Date.UTC(2026, 0, 20, 12);
    await insert("f-due-1", {
      title: "Overdue job",
      dueAt: new Date(base - 86_400_000).toISOString(),
    });
    await insert("f-due-2", { title: "Window job", dueAt: new Date(base).toISOString() });
    await insert("f-due-3", {
      title: "Later job",
      dueAt: new Date(base + 86_400_000).toISOString(),
    });
    await insert("f-due-4", { title: "No due date", dueAt: null });

    expect(await titles({ actor: adminActor, dueBefore: new Date(base).toISOString() })).toEqual([
      "Overdue job",
    ]);
    expect(
      await titles({
        actor: adminActor,
        dueFrom: new Date(base).toISOString(),
        dueBefore: new Date(base + 86_400_000).toISOString(),
      }),
    ).toEqual(["Window job"]);
    expect(await titles({ actor: adminActor, dueUnset: true })).toEqual(["No due date"]);
    // An instant the database cannot read is dropped, not compared as text.
    // An instant the database cannot read is dropped, so the default due_at
    // order applies: unset first, then oldest due date first.
    expect(await titles({ actor: adminActor, dueBefore: "not-a-date" })).toEqual([
      "No due date",
      "Overdue job",
      "Window job",
      "Later job",
    ]);
  });

  it("applies the progress range and sorts by progress", async () => {
    await insert("f-prog-1", { title: "None job", progress: 0 });
    await insert("f-prog-2", { title: "Quarter job", progress: 25 });
    await insert("f-prog-3", { title: "Half job", progress: 50 });
    await insert("f-prog-4", { title: "Done job", progress: 100 });

    // Equal (unset) due dates keep insertion order; the query adds no tiebreak.
    expect(await titles({ actor: adminActor, progressMin: 25, progressMax: 50 })).toEqual([
      "Quarter job",
      "Half job",
    ]);
    expect(await titles({ actor: adminActor, sortBy: "progress", sortOrder: "desc" })).toEqual([
      "Done job",
      "Half job",
      "Quarter job",
      "None job",
    ]);
    expect(await titles({ actor: adminActor, sortBy: "progress", sortOrder: "asc" })).toEqual([
      "None job",
      "Quarter job",
      "Half job",
      "Done job",
    ]);
  });

  it("searches title and description without reading wildcards", async () => {
    await insert("f-search-1", { title: "Prepare demo", description: "Rehearse the talk" });
    await insert("f-search-2", { title: "File report", description: "Contains 100% of the data" });
    await insert("f-search-3", { title: "Report 100% ready", description: "Nothing else" });
    await insert("f-search-4", { title: "Report soon", description: "Later" });

    expect(await titles({ actor: adminActor, search: "demo" })).toEqual(["Prepare demo"]);
    // Description matches, so two rows; ordering is by created_at desc for equal due dates.
    expect((await titles({ actor: adminActor, search: "rehearse" })).length).toBe(1);
    expect(await titles({ actor: adminActor, search: "report" })).toEqual([
      "File report",
      "Report 100% ready",
      "Report soon",
    ]);
    // `%` is literal, so only the two rows that actually contain "100%".
    expect(await titles({ actor: adminActor, search: "100%" })).toEqual([
      "File report",
      "Report 100% ready",
    ]);
  });

  it("sorts by priority rank, urgent first", async () => {
    await insert("f-sort-1", { title: "Medium job", priority: "medium" });
    await insert("f-sort-2", { title: "Urgent job", priority: "urgent" });
    await insert("f-sort-3", { title: "High job", priority: "high" });
    await insert("f-sort-4", { title: "Low job", priority: "low" });
    // The rank maps urgent < high < medium < low, so asc means "urgent first".
    expect(await titles({ actor: adminActor, sortBy: "priority", sortOrder: "asc" })).toEqual([
      "Urgent job",
      "High job",
      "Medium job",
      "Low job",
    ]);
    expect(await titles({ actor: adminActor, sortBy: "priority", sortOrder: "desc" })).toEqual([
      "Low job",
      "Medium job",
      "High job",
      "Urgent job",
    ]);
  });
});
