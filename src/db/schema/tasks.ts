/**
 * Task tables (packet 2L): `tasks` and `task_notes`.
 *
 * `tasks` stores the core work item with six statuses, four priorities,
 * parent/child hierarchy, dates, progress, and reminder fields.
 * `task_notes` is an append-only note table for each task.
 *
 * Traceability: `README.md` §6 ("Each task should support: … Owner … Status …
 * Priority … Dates … Progress"), `docs/PLAN.md` §6 (2.3 `tasks`, `task_notes`;
 * 2.4 "status transitions, progress rules, parent cycle detection"),
 * `docs/ARCHITECTURE.md` §2 ("Ownership is a column on every user-owned table"),
 * §3 ("All timestamps stored UTC in ISO-8601 `TEXT`").
 *
 * Intentionally omitted: project link (2P adds it with a real foreign key),
 * subtask UI (2N), tags (2N), and bulk actions (2O).
 */
import { sql } from "drizzle-orm";
import { check, foreignKey, index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

import { projects } from "./projects";
import { users } from "./auth";

/**
 * Task statuses (packet 2L). Six states mirroring a typical Kanban workflow:
 * `backlog` → `todo` → `in_progress` → `review` → `done` → `cancelled`.
 *
 * Transition rules enforced by CHECK constraints and service-layer validation:
 * - `completed` forces progress to 100 and sets `completed_at`.
 * - Reopening clears `completed_at` and resets progress below 100.
 * - Progress 100 alone does NOT complete; the actor must explicitly set status to `done`.
 * - Parent cycles are impossible (enforced by service, not schema).
 */
export const tasks = sqliteTable(
  "tasks",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    description: text("description"),
    // Six statuses: backlog, todo, in_progress, review, done, cancelled.
    status: text("status").notNull().default("backlog"),
    // Four priorities: low, medium, high, urgent.
    priority: text("priority").notNull().default("medium"),
    // Parent task id (null for root tasks). Cycle detection is service-layer.
    parentId: text("parent_id"),
    // Assigned user (null = unassigned). Different from owner.
    assigneeId: text("assignee_id").references(() => users.id, { onDelete: "set null" }),
    // ISO-8601 dates stored as UTC instants.
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    // Optional due date (UTC instant). Null = no deadline.
    dueAt: text("due_at"),
    // Optional project link (packet 2P). Null = no project; cascade keeps the
    // task alive when its project is deleted, and assignment is transactional.
    projectId: text("project_id").references(() => projects.id, { onDelete: "set null" }),
    // Optional reminder offset in minutes before due_at (0–10080 = 1 week).
    reminderMinutes: integer("reminder_minutes"),
    // "Never remind me about this one" — see the note on `events.reminder_disabled`.
    // A third state distinct from both "no offset stored" (use the profile default)
    // and any particular offset, because NULL already means the former.
    reminderDisabled: integer("reminder_disabled", { mode: "boolean" }).notNull().default(false),
    // Progress 0–100. 100 alone does NOT complete; status must be "done".
    progress: integer("progress").notNull().default(0),
    // Set when status transitions to "done". Cleared on reopen.
    completedAt: text("completed_at"),
  },
  (table) => [
    // Self-referencing FK, expressed through the table handle so the column
    // map does not reference `tasks` inside its own initializer.
    foreignKey({
      name: "tasks_parent_fk",
      columns: [table.parentId],
      foreignColumns: [table.id],
    }).onDelete("cascade"),
    // "My tasks in this window, ordered by due_at then priority then id".
    index("tasks_owner_due_priority_idx").on(
      table.ownerUserId,
      table.dueAt,
      table.priority,
      table.id,
    ),
    // "My tasks by status" — the list view filter.
    index("tasks_owner_status_idx").on(table.ownerUserId, table.status),
    // "Tasks assigned to me" — the assignee-scoped read.
    index("tasks_assignee_idx").on(table.assigneeId, table.status),
    // "My subtasks" — parent-scoped read.
    index("tasks_parent_idx").on(table.parentId, table.status),
    // CHECK constraints:
    check(
      "tasks_status_chk",
      sql`"status" in ('backlog', 'todo', 'in_progress', 'review', 'done', 'cancelled')`,
    ),
    check("tasks_priority_chk", sql`"priority" in ('low', 'medium', 'high', 'urgent')`),
    check("tasks_progress_chk", sql`"progress" between 0 and 100`),
    check("tasks_progress_done_chk", sql`"status" != 'done' OR "progress" = 100`),
    check("tasks_title_chk", sql`length("title") between 1 and 300`),
    check("tasks_description_chk", sql`"description" is null or length("description") <= 5000`),
    check(
      "tasks_reminder_chk",
      sql`"reminder_minutes" is null OR ("reminder_minutes" >= 0 AND "reminder_minutes" <= 10080)`,
    ),
    check(
      "tasks_due_at_utc_chk",
      sql`"due_at" is null OR ("due_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*Z' AND length("due_at") between 21 and 32)`,
    ),
    check(
      "tasks_completed_at_utc_chk",
      sql`"completed_at" is null OR ("completed_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*Z' AND length("completed_at") between 21 and 32)`,
    ),
  ],
);

/**
 * Notes attached to a task. Append/edit/delete only by allowed actors;
 * history is not editable.
 *
 * One row per note, keyed by `id`. Each note belongs to exactly one task
 * and one user (the author). The task owner or the note author can edit
 * or delete their note.
 */
export const task_notes = sqliteTable(
  "task_notes",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    authorUserId: text("author_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    content: text("content").notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    // "Notes for this task, newest first".
    index("task_notes_task_idx").on(table.taskId, table.createdAt, table.id),
    // "Notes by this author" — for the author's edit/delete authorization.
    index("task_notes_author_idx").on(table.authorUserId, table.taskId),
    check("task_notes_content_chk", sql`length("content") between 1 and 10000`),
  ],
);
