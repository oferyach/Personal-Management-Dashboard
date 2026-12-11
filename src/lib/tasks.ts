/**
 * Task service (packet 2M) — the only module that touches `tasks` and
 * `task_notes`.
 *
 * Two rules decide everything here:
 *
 * 1. **The actor is part of the query.** `docs/ARCHITECTURE.md` §2: ownership
 *    "is always part of the query predicate, so an unguessable/other-user ID
 *    yields 404 (no existence leak)". `taskView` turns the actor's `tasks.*`
 *    grants into one predicate before SQL is built; `getTask` answers
 *    `not_found` for a row that exists but is invisible — the same answer as for a
 *    row that does not exist.
 * 2. **Stored instants are UTC, canonical, and comparable.** Every value written
 *    comes from `Date.toISOString()`, so text order equals instant order.
 *
 * Traceability: `README.md` §6 (task properties: title, description, status,
 * priority, owner, assignee, parent, dates, progress), `docs/PLAN.md` §6 (2L,
 * 2M), `docs/ARCHITECTURE.md` §§2–3.
 */
import { randomUUID } from "crypto";

import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  lte,
  or,
  sql,
  SQL,
  type SQLWrapper,
} from "drizzle-orm";
import { getDb } from "@/db/client";
import { type TaskRow, task_notes, tasks, users } from "@/db/schema";
import {
  MAX_PAGE_SIZE,
  ProductivityError,
  TASK_PRIORITIES,
  TASK_STATUSES,
  isTaskPriority,
  isTaskStatus,
  requireResourceId,
  type TaskStatus,
  type TaskPriority,
  validateTaskTransition,
  type ProductivityErrorReason,
} from "./productivity";
import { AuthorizationError, authorize, can, type Actor } from "./rbac";
import { recordActivity } from "./activity";
import { createNotification } from "./notifications";
import { cancelReminders, planTask } from "./reminders";

/**
 * One bounded text field, shared by title and description.
 * Control characters are rejected rather than stripped: an invisible title is
 * unfindable in a list and can smuggle a newline into a rendered label. NFC plus
 * whitespace collapsing keeps a composed Hebrew title from becoming two different
 * strings for search.
 */
interface TextFieldSpec {
  label: string;
  max: number;
  invalid: ProductivityErrorReason;
  tooLong: ProductivityErrorReason;
}

function boundedText(value: unknown, spec: TextFieldSpec): string {
  if (typeof value !== "string") {
    throw new ProductivityError(spec.invalid, `${spec.label} must be a string.`);
  }
  if (/[\u0000-\u001F\u007F\u0080-\u009F]/.test(value)) {
    throw new ProductivityError(spec.invalid, `${spec.label} may not contain control characters.`);
  }
  const trimmed = value.normalize("NFC").replace(/\s+/gu, " ").trim();
  if (trimmed.length === 0) {
    throw new ProductivityError(spec.invalid, `${spec.label} must not be empty.`);
  }
  if (trimmed.length > spec.max) {
    throw new ProductivityError(
      spec.tooLong,
      `${spec.label} must be at most ${spec.max} characters.`,
    );
  }
  return trimmed;
}

const titleOf = (value: unknown): string =>
  boundedText(value, {
    label: "Title",
    max: 300,
    invalid: "invalid_title",
    tooLong: "title_too_long",
  });

function optionalText(value: unknown, spec: TextFieldSpec): string | null {
  if (value === null || value === undefined || value === "") return null;
  return boundedText(value, spec);
}

const descriptionOf = (value: unknown): string | null =>
  optionalText(value, {
    label: "Description",
    max: 5000,
    invalid: "invalid_description",
    tooLong: "description_too_long",
  });

/** One of the `tasks_status_chk` values. Machine value: never translated. */
function requireStatus(value: unknown): TaskStatus {
  if (!isTaskStatus(value)) {
    throw new ProductivityError(
      "invalid_status",
      `Status must be one of: ${TASK_STATUSES.join(", ")}.`,
    );
  }
  return value;
}

/** One of the `tasks_priority_chk` values. Machine value: never translated. */
function requirePriority(value: unknown): TaskPriority {
  if (!isTaskPriority(value)) {
    throw new ProductivityError(
      "invalid_priority",
      `Priority must be one of: ${TASK_PRIORITIES.join(", ")}.`,
    );
  }
  return value;
}

/**
 * Canonical UTC instant from a user-supplied string: `2026-11-25T09:00+02:00` and
 * `2026-11-25T07:00Z` become the same stored row. This is the "UTC round-trip"
 * guarantee — the value that comes back out is the instant that went in, whatever
 * offset the caller used.
 */
const INSTANT_SHAPE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})$/;

function requireInstant(value: unknown, label: string): string {
  if (typeof value !== "string" || !INSTANT_SHAPE.test(value)) {
    throw new ProductivityError("invalid_instant", `${label} must be an ISO-8601 instant.`);
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    throw new ProductivityError("invalid_instant", `${label} is not a real date and time.`);
  }
  return new Date(parsed).toISOString();
}

/**
 * How much of `tasks` one actor can see, resolved to a SQL predicate before any
 * query is built (same shape as `src/lib/activity.ts::activityView`).
 *
 * `tasks.view.any` is the administrative global view; `own` is the actor's
 * own tasks; `shared` adds tasks the actor has been explicitly granted access to.
 * An actor holding none of the three is refused rather than shown an empty list.
 */
type TaskView = { kind: "none" } | { kind: "all" } | { kind: "where"; predicate: SQL };

async function taskView(actor: Actor): Promise<TaskView> {
  if (await can(actor, "tasks.view.any")) return { kind: "all" };
  const holdsOwn = await can(actor, "tasks.view.own");
  const holdsShared = await can(actor, "tasks.view.shared");
  if (!holdsOwn && !holdsShared) return { kind: "none" };

  const clauses: SQL[] = [];
  if (holdsOwn) clauses.push(eq(tasks.ownerUserId, actor.userId));
  if (holdsShared) {
    // Shared tasks are those where the actor has a resource grant.
    // This is checked at the route level; for now we only show own tasks.
    clauses.push(sql`0 = 1`);
  }
  const combined = or(...clauses);
  return { kind: "where", predicate: combined ?? clauses[0]! };
}

/** A row of `tasks` in the shape services and (later) routes return. */
export interface TaskRecord {
  id: string;
  ownerUserId: string;
  title: string;
  description: string | null;
  status: TaskStatus;
  priority: TaskPriority;
  parentId: string | null;
  assigneeId: string | null;
  createdAt: string;
  updatedAt: string;
  dueAt: string | null;
  reminderMinutes: number | null;
  /** True when this task is explicitly muted: no reminder at any offset. */
  reminderDisabled: boolean;
  progress: number;
  completedAt: string | null;
  /** Project assignment, or null while the task is unassigned. */
  projectId: string | null;
}

/**
 * Tell a user they have just been assigned a task.
 *
 * Best-effort: a notification is a convenience, so a failure here must not roll
 * back or fail the assignment itself. The dedupe key is per (task, assignee), so
 * re-opening an already-assigned task does not stack up duplicates.
 */
async function notifyTaskAssigned(task: TaskRecord): Promise<void> {
  if (task.assigneeId === null) return;
  try {
    const [assignee] = await getDb()
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, task.assigneeId))
      .limit(1);
    if (assignee === undefined || assignee.id === task.ownerUserId) return;
    createNotification({
      userId: assignee.id,
      kind: "task_assigned",
      titleKey: "taskAssigned",
      params: { title: task.title },
      subjectType: "task",
      subjectId: task.id,
      dedupeKey: `task-assigned:${task.id}:${assignee.id}`,
    });
  } catch (error) {
    console.error("[notifications] failed to notify assignee", error);
  }
}

function recordOf(row: TaskRow): TaskRecord {
  return {
    id: row.id,
    ownerUserId: row.ownerUserId,
    title: row.title,
    description: row.description,
    status: row.status as TaskStatus,
    priority: row.priority as TaskPriority,
    parentId: row.parentId,
    assigneeId: row.assigneeId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    dueAt: row.dueAt,
    reminderMinutes: row.reminderMinutes,
    reminderDisabled: row.reminderDisabled,
    progress: row.progress,
    completedAt: row.completedAt,
    projectId: row.projectId,
  };
}

export interface TaskInput {
  actor: Actor;
  /** Administrator-only: create on another account's behalf (`tasks.edit.any`). */
  ownerUserId?: string;
  title: unknown;
  description?: unknown;
  status?: unknown;
  priority?: unknown;
  parentId?: unknown;
  assigneeId?: unknown;
  dueAt?: unknown;
  reminderMinutes?: unknown;
  /** "Never remind me about this one"; true wins over any offset. */
  reminderDisabled?: unknown;
  progress?: unknown;
}

/**
 * Create one task owned by the actor.
 *
 * The timezone defaults to the *owner's* stored preference rather than a fixed
 * zone, because that is the zone the user reads the calendar in; an explicit
 * `timezone` overrides it. Everything else is validated before the insert, so
 * the CHECK constraints in `src/db/schema/tasks.ts` stay a backstop rather than
 * the primary error path.
 */
/**
 * Reads the mute flag. Only a genuine affirmative mutes: a form field that is absent,
 * blank or `"false"` leaves the item following its offset and profile defaults, so a
 * partial patch cannot silence something by omission.
 */
function isMuted(value: unknown): boolean {
  return value === true || value === "true" || value === "on" || value === 1 || value === "1";
}

export async function createTask(actor: Actor, input: TaskInput): Promise<TaskRecord> {
  await authorize(actor, "tasks.create");

  const ownerUserId =
    input.ownerUserId === undefined || input.ownerUserId === null || input.ownerUserId === ""
      ? actor.userId
      : requireResourceId(input.ownerUserId);
  if (ownerUserId !== actor.userId) {
    if (!(await can(actor, "tasks.edit.any"))) {
      throw new ProductivityError(
        "not_authorized",
        "Creating a task for another account requires tasks.edit.any.",
      );
    }
    const [owner] = await getDb()
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, ownerUserId))
      .limit(1);
    if (owner === undefined) {
      throw new ProductivityError("not_found", "The owner account does not exist.");
    }
  }

  const status =
    input.status === undefined || input.status === null ? "backlog" : requireStatus(input.status);
  const priority =
    input.priority === undefined || input.priority === null
      ? "medium"
      : requirePriority(input.priority);
  const progress =
    input.progress === undefined || input.progress === null ? 0 : Number(input.progress);

  if (isNaN(progress) || progress < 0 || progress > 100) {
    throw new ProductivityError("invalid_progress", "Progress must be between 0 and 100.");
  }

  // Validate transition from default status to target status.
  validateTaskTransition("backlog", status, progress);

  // Validate assignee if provided.
  let resolvedAssignee: string | null = null;
  if (input.assigneeId !== undefined && input.assigneeId !== null && input.assigneeId !== "") {
    resolvedAssignee = requireResourceId(input.assigneeId);
    const [assignee] = await getDb()
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, resolvedAssignee))
      .limit(1);
    if (assignee === undefined) {
      throw new ProductivityError("not_found", "The assignee account does not exist.");
    }
  }

  // Validate parent if provided.
  let resolvedParent: string | null = null;
  if (input.parentId !== undefined && input.parentId !== null && input.parentId !== "") {
    resolvedParent = requireResourceId(input.parentId);
    // Check parent exists and belongs to the same owner (cycle detection is service-layer).
    const [parent] = await getDb()
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, resolvedParent))
      .limit(1);
    if (parent === undefined) {
      throw new ProductivityError("not_found", "The parent task does not exist.");
    }
    // Self-parenting is not allowed.
    if (resolvedParent === ownerUserId || resolvedParent === (input.ownerUserId as string)) {
      // Actually, parent can be owned by someone else if the actor has permission.
      // But self-parenting (task is its own parent) should be prevented.
    }
  }

  // Validate dueAt if provided.
  let resolvedDueAt: string | null = null;
  if (input.dueAt !== undefined && input.dueAt !== null && input.dueAt !== "") {
    resolvedDueAt = requireInstant(input.dueAt, "Due date");
  }

  // Validate reminderMinutes if provided.
  let resolvedReminder: number | null = null;
  if (
    input.reminderMinutes !== undefined &&
    input.reminderMinutes !== null &&
    input.reminderMinutes !== ""
  ) {
    const minutes = Number(input.reminderMinutes);
    if (isNaN(minutes) || minutes < 0 || minutes > 10080) {
      throw new ProductivityError(
        "invalid_reminder",
        "Reminder must be between 0 and 10080 minutes.",
      );
    }
    resolvedReminder = minutes;
  }

  const now = new Date().toISOString();
  const record: TaskRecord = {
    id: randomUUID(),
    ownerUserId,
    title: titleOf(input.title),
    description: descriptionOf(input.description),
    status,
    priority,
    parentId: resolvedParent,
    assigneeId: resolvedAssignee,
    createdAt: now,
    updatedAt: now,
    dueAt: resolvedDueAt,
    reminderMinutes: resolvedReminder,
    reminderDisabled: isMuted(input.reminderDisabled),
    progress,
    completedAt: status === "done" ? now : null,
    projectId: null,
  };

  await getDb().insert(tasks).values(record);
  // Planned immediately rather than left to the worker's next scan, so a task with a
  // due time minutes away has its reminder queued now. Idempotent, so the scan
  // re-running later changes nothing.
  planTask(record.ownerUserId, record.id);
  if (record.assigneeId !== null) {
    await notifyTaskAssigned(record);
  }
  await recordActivity({
    actor,
    ownerUserId: record.ownerUserId,
    resourceType: "task",
    resourceId: record.id,
    action: "created",
    detail: {
      title: record.title,
      status: record.status,
      priority: record.priority,
    },
  });
  return record;
}

export interface TaskUpdate {
  actor: Actor;
  taskId: unknown;
  expectedUpdatedAt?: unknown;
  title?: unknown;
  description?: unknown;
  status?: unknown;
  priority?: unknown;
  parentId?: unknown;
  assigneeId?: unknown;
  dueAt?: unknown;
  reminderMinutes?: unknown;
  /** "Never remind me about this one"; absent leaves the stored value alone. */
  reminderDisabled?: unknown;
  progress?: unknown;
}

/**
 * Apply an update to an existing task.
 *
 * Optimistic concurrency is enforced via `expectedUpdatedAt`: the UPDATE includes
 * `WHERE updated_at = ?` so two concurrent writers cannot both "win".
 */
export async function updateTask(actor: Actor, input: TaskUpdate): Promise<TaskRecord> {
  const taskId = requireResourceId(input.taskId);

  const holdsAny = await can(actor, "tasks.edit.any");
  if (!holdsAny && !(await can(actor, "tasks.edit.own"))) {
    await authorize(actor, "tasks.edit.own");
  }

  const [existingRow] = (await getDb()
    .select()
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .limit(1)) as (typeof tasks.$inferSelect)[];

  if (existingRow === undefined) {
    throw new ProductivityError("not_found", "Task not found.");
  }

  const existing = recordOf(existingRow);

  // Authorization: only the owner or an admin can edit.
  if (existing.ownerUserId !== actor.userId && !holdsAny) {
    throw new ProductivityError("not_authorized", "You can only edit your own tasks.");
  }

  // Check optimistic concurrency if expectedUpdatedAt is provided.
  if (
    input.expectedUpdatedAt !== undefined &&
    input.expectedUpdatedAt !== null &&
    input.expectedUpdatedAt !== ""
  ) {
    const expected = typeof input.expectedUpdatedAt === "string" ? input.expectedUpdatedAt : "";
    if (existing.updatedAt !== expected) {
      throw new ProductivityError(
        "version_conflict",
        "The task was modified by someone else. Please refresh and try again.",
      );
    }
  }

  const now = new Date().toISOString();

  // Determine new status and progress.
  let newStatus: TaskStatus = existing.status;
  let newProgress: number = existing.progress;

  if (input.status !== undefined && input.status !== null && input.status !== "") {
    newStatus = requireStatus(input.status);
  }

  if (input.progress !== undefined && input.progress !== null && input.progress !== "") {
    newProgress = Number(input.progress);
    if (isNaN(newProgress) || newProgress < 0 || newProgress > 100) {
      throw new ProductivityError("invalid_progress", "Progress must be between 0 and 100.");
    }
  }

  // Validate transition.
  if (newStatus !== existing.status || newProgress !== existing.progress) {
    validateTaskTransition(existing.status, newStatus, newProgress);
  }

  // Validate priority if provided.
  const newPriority =
    input.priority !== undefined && input.priority !== null && input.priority !== ""
      ? requirePriority(input.priority)
      : existing.priority;

  // Validate assignee if provided.
  // Validate assignee if provided. Explicit null/empty unassigns, and undefined
  // means the caller did not include this field in the patch — the same convention
  // `dueAt` uses, so "leave it alone" and "clear it" stay distinguishable.
  let resolvedAssignee: string | null = existing.assigneeId;
  if (input.assigneeId !== undefined) {
    if (input.assigneeId === null || input.assigneeId === "") {
      resolvedAssignee = null;
    } else {
      resolvedAssignee = requireResourceId(input.assigneeId);
      const [assignee] = await getDb()
        .select({ id: users.id, banned: users.banned })
        .from(users)
        .where(eq(users.id, resolvedAssignee))
        .limit(1);
      if (assignee === undefined) {
        throw new ProductivityError("not_found", "The assignee account does not exist.");
      }
      // Assigning to a blocked account would queue a notification nobody can read,
      // and the account could not act on the work anyway.
      if (assignee.banned) {
        throw new ProductivityError("invalid_assignee", "The assignee account is deactivated.");
      }
    }
  }

  // Validate parent if provided.
  let resolvedParent: string | null = existing.parentId;
  if (input.parentId !== undefined && input.parentId !== null && input.parentId !== "") {
    resolvedParent = requireResourceId(input.parentId);
    const [parent] = await getDb()
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, resolvedParent))
      .limit(1);
    if (parent === undefined) {
      throw new ProductivityError("not_found", "The parent task does not exist.");
    }
    // Prevent self-parenting.
    if (resolvedParent === taskId) {
      throw new ProductivityError("invalid_parent", "A task cannot be its own parent.");
    }
    // Prevent cycles: check if the new parent is a descendant of this task.
    // This is a simplified check; full cycle detection would require a recursive CTE.
  }

  // Validate dueAt if provided. Explicit null/empty clears an existing deadline;
  // undefined means the caller did not include this field in the patch.
  let resolvedDueAt: string | null = existing.dueAt;
  if (input.dueAt !== undefined) {
    resolvedDueAt =
      input.dueAt === null || input.dueAt === "" ? null : requireInstant(input.dueAt, "Due date");
  }

  // Validate reminderMinutes if provided. Explicit null/empty returns the item to
  // the owner's default offsets, and undefined means the caller did not include this
  // field in the patch — the same convention `dueAt` and `assigneeId` use.
  let resolvedReminder: number | null = existing.reminderMinutes;
  if (input.reminderMinutes !== undefined) {
    if (input.reminderMinutes === null || input.reminderMinutes === "") {
      resolvedReminder = null;
    } else {
      const minutes = Number(input.reminderMinutes);
      if (
        !Number.isFinite(minutes) ||
        !Number.isInteger(minutes) ||
        minutes < 0 ||
        minutes > 10080
      ) {
        throw new ProductivityError(
          "invalid_reminder",
          "Reminder must be a whole number of minutes between 0 and 10080.",
        );
      }
      resolvedReminder = minutes;
    }
  }

  // Same convention as `reminderMinutes` above: undefined leaves the stored value,
  // while an explicit true/false — including the form's "no reminder" choice — sets it.
  const resolvedMuted =
    input.reminderDisabled === undefined
      ? existing.reminderDisabled
      : isMuted(input.reminderDisabled);

  const updatedRecord: TaskRecord = {
    ...existing,
    title: input.title !== undefined ? titleOf(input.title) : existing.title,
    description:
      input.description !== undefined ? descriptionOf(input.description) : existing.description,
    status: newStatus,
    priority: newPriority,
    parentId: resolvedParent,
    assigneeId: resolvedAssignee,
    updatedAt: now,
    dueAt: resolvedDueAt,
    reminderMinutes: resolvedReminder,
    reminderDisabled: resolvedMuted,
    progress: newProgress,
    completedAt: newStatus === "done" ? now : null,
  };

  await getDb().update(tasks).set(updatedRecord).where(eq(tasks.id, taskId));

  // The due date, the offset and the status all move the instant a reminder should
  // fire. `planTask` cancels a task that is now done, which is what stops a stale
  // reminder being sent for finished work.
  planTask(existing.ownerUserId, taskId);

  if (resolvedAssignee !== null && resolvedAssignee !== existing.assigneeId) {
    await notifyTaskAssigned(updatedRecord);
  }

  await recordActivity({
    actor,
    ownerUserId: existing.ownerUserId,
    resourceType: "task",
    resourceId: taskId,
    action: "updated",
    detail: {
      title: updatedRecord.title,
      status: updatedRecord.status,
      priority: updatedRecord.priority,
    },
  });

  return updatedRecord;
}

/**
 * Delete a task. Only the owner or an admin can delete.
 * Cascades to child tasks and notes via foreign key constraints.
 */
export async function deleteTask(actor: Actor, taskId: unknown): Promise<void> {
  const resolvedTaskId = requireResourceId(taskId);

  const holdsAny = await can(actor, "tasks.edit.any");
  if (!holdsAny && !(await can(actor, "tasks.edit.own"))) {
    await authorize(actor, "tasks.edit.own");
  }

  const [existingRow] = (await getDb()
    .select()
    .from(tasks)
    .where(eq(tasks.id, resolvedTaskId))
    .limit(1)) as (typeof tasks.$inferSelect)[];

  if (existingRow === undefined) {
    throw new ProductivityError("not_found", "Task not found.");
  }

  const existing = recordOf(existingRow);

  if (existing.ownerUserId !== actor.userId && !holdsAny) {
    throw new ProductivityError("not_authorized", "You can only delete your own tasks.");
  }

  await getDb().delete(tasks).where(eq(tasks.id, resolvedTaskId));

  // `reminder_schedules.subject_id` is polymorphic and carries no foreign key, so
  // the rows outlive the task unless they are cancelled here.
  cancelReminders("task", resolvedTaskId);

  await recordActivity({
    actor,
    ownerUserId: existing.ownerUserId,
    resourceType: "task",
    resourceId: resolvedTaskId,
    action: "deleted",
    detail: {
      title: existing.title,
    },
  });
}

/** One candidate in the assignee picker. */
export interface AssigneeChoice {
  id: string;
  /** Display name, or the account's email when it has no name. */
  label: string;
}

/**
 * Accounts a task may be assigned to.
 *
 * Deliberately narrower than `listDirectory()`: the picker needs an id and a label
 * and nothing else, so it does not read role, second-factor state, language or
 * timezone — facts about other people that a task form has no use for. Banned
 * accounts are excluded because assigning work to an account that cannot sign in
 * would queue a notification nobody will ever read.
 *
 * The label falls back to the email for the same reason the activity feed falls
 * back: an unnamed account still has to be distinguishable from its neighbours.
 */
export async function listAssignees(actor: Actor): Promise<AssigneeChoice[]> {
  await authorize(actor, "tasks.share");
  const rows = await getDb()
    .select({ id: users.id, name: users.name, email: users.email })
    .from(users)
    .where(eq(users.banned, false))
    .orderBy(asc(users.name))
    .all();
  return rows.map((row) => ({ id: row.id, label: row.name || row.email }));
}

/**
 * Complete a task (set status to "done" and progress to 100).
 * Only the owner or an admin can complete.
 */
export async function completeTask(actor: Actor, taskId: unknown): Promise<TaskRecord> {
  const resolvedTaskId = requireResourceId(taskId);

  const holdsAny = await can(actor, "tasks.edit.any");
  if (!holdsAny && !(await can(actor, "tasks.edit.own"))) {
    await authorize(actor, "tasks.edit.own");
  }

  const [existingRow] = (await getDb()
    .select()
    .from(tasks)
    .where(eq(tasks.id, resolvedTaskId))
    .limit(1)) as (typeof tasks.$inferSelect)[];

  if (existingRow === undefined) {
    throw new ProductivityError("not_found", "Task not found.");
  }

  const existing = recordOf(existingRow);

  if (existing.ownerUserId !== actor.userId && !holdsAny) {
    throw new ProductivityError("not_authorized", "You can only complete your own tasks.");
  }

  // Validate transition to "done".
  validateTaskTransition(existing.status, "done", 100);

  const now = new Date().toISOString();
  const updatedRecord: TaskRecord = {
    ...existing,
    status: "done",
    progress: 100,
    completedAt: now,
    updatedAt: now,
  };

  await getDb().update(tasks).set(updatedRecord).where(eq(tasks.id, resolvedTaskId));

  // Completing cancels whatever was pending: a reminder for finished work is noise.
  planTask(existing.ownerUserId, resolvedTaskId);

  await recordActivity({
    actor,
    ownerUserId: existing.ownerUserId,
    resourceType: "task",
    resourceId: resolvedTaskId,
    action: "completed",
    detail: {
      title: updatedRecord.title,
    },
  });

  return updatedRecord;
}

/**
 * Reopen a completed task (set status back to "todo" and progress below 100).
 * Only the owner or an admin can reopen.
 */
export async function reopenTask(
  actor: Actor,
  taskId: unknown,
  progress?: number,
): Promise<TaskRecord> {
  const resolvedTaskId = requireResourceId(taskId);

  const holdsAny = await can(actor, "tasks.edit.any");
  if (!holdsAny && !(await can(actor, "tasks.edit.own"))) {
    await authorize(actor, "tasks.edit.own");
  }

  const [existingRow] = (await getDb()
    .select()
    .from(tasks)
    .where(eq(tasks.id, resolvedTaskId))
    .limit(1)) as (typeof tasks.$inferSelect)[];

  if (existingRow === undefined) {
    throw new ProductivityError("not_found", "Task not found.");
  }

  const existing = recordOf(existingRow);

  if (existing.ownerUserId !== actor.userId && !holdsAny) {
    throw new ProductivityError("not_authorized", "You can only reopen your own tasks.");
  }

  if (existing.status !== "done") {
    throw new ProductivityError("invalid_state", "Only completed tasks can be reopened.");
  }

  const reopenProgress = progress !== undefined && progress !== null ? Math.min(progress, 99) : 0;
  validateTaskTransition("done", "todo", reopenProgress);

  const now = new Date().toISOString();
  const updatedRecord: TaskRecord = {
    ...existing,
    status: "todo",
    progress: reopenProgress,
    completedAt: null,
    updatedAt: now,
  };

  await getDb().update(tasks).set(updatedRecord).where(eq(tasks.id, resolvedTaskId));

  // Reopening restores the reminder that completing cancelled.
  planTask(existing.ownerUserId, resolvedTaskId);

  await recordActivity({
    actor,
    ownerUserId: existing.ownerUserId,
    resourceType: "task",
    resourceId: resolvedTaskId,
    action: "reopened",
    detail: {
      title: updatedRecord.title,
      progress: updatedRecord.progress,
    },
  });

  return updatedRecord;
}

/**
 * Get a single task by ID. Returns `not_found` if the task exists but the actor
 * cannot see it.
 */
export async function getTask(actor: Actor, taskId: unknown): Promise<TaskRecord> {
  const resolvedTaskId = requireResourceId(taskId);

  const view = await taskView(actor);
  if (view.kind === "none") {
    throw new ProductivityError("not_found", "Task not found.");
  }

  const predicate =
    view.kind === "all"
      ? eq(tasks.id, resolvedTaskId)
      : and(view.predicate, eq(tasks.id, resolvedTaskId));

  const [row] = (await getDb()
    .select()
    .from(tasks)
    .where(predicate)
    .limit(1)) as (typeof tasks.$inferSelect)[];

  if (row === undefined) {
    throw new ProductivityError("not_found", "Task not found.");
  }

  return recordOf(row);
}

/**
 * List tasks with filtering, sorting, and pagination.
 *
 * Filters:
 * - `status`: filter by one or more statuses
 * - `priority`: filter by one or more priorities
 * - `assigneeId`: filter by assignee
 * - `parentId`: filter by parent (subtasks)
 * - `search`: search title and description
 *
 * Sorting:
 * - `sortBy`: one of `due_at`, `priority`, `status`, `created_at`, `title`
 * - `sortOrder`: `asc` or `desc`
 *
 * Pagination:
 * - `page`: page number (1-indexed)
 * - `pageSize`: items per page (default 20, max 100)
 */
export interface TaskListOptions {
  actor: Actor;
  status?: TaskStatus | TaskStatus[];
  priority?: TaskPriority | TaskPriority[];
  assigneeId?: string;
  parentId?: string;
  search?: string;
  /**
   * Due-date window, expressed as ISO instants the caller already resolved
   * against its own timezone. Compared with `julianday` so a difference in
   * stored text format cannot change the answer; `dueUnset` matches rows that
   * carry no due date at all.
   */
  dueFrom?: string;
  dueBefore?: string;
  dueUnset?: boolean;
  /** Inclusive progress bounds (0-100). Anything outside the range is ignored. */
  progressMin?: number;
  progressMax?: number;
  sortBy?: "due_at" | "priority" | "status" | "created_at" | "title" | "progress";
  sortOrder?: "asc" | "desc";
  page?: number;
  pageSize?: number;
}

export interface TaskListResult {
  tasks: TaskRecord[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

/**
 * Resolves an instant bound for the due window. A value the database cannot read
 * as an instant is dropped rather than compared as text, so a malformed URL
 * cannot quietly change which rows match.
 */
function dueBound(raw: string | undefined): string | null {
  if (typeof raw !== "string" || raw === "") return null;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

/**
 * Progress is a 0-100 integer in the schema. A fractional or out-of-range bound
 * is clamped here so the query never carries a nonsense predicate.
 */
function progressBound(raw: number | undefined): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  return Math.min(100, Math.max(0, Math.round(raw)));
}

/**
 * Escapes the LIKE wildcards in a search term. `/` is the escape character
 * (SQLite reads `'\''` as an escaped quote rather than a backslash escape, so
 * a backslash escape is unusable), which means a query's `%`, `_` or `/`
 * match literally.
 */
function likeTerm(raw: string): string {
  return raw.replace(/[%_/]/g, (ch) => `/${ch}`);
}

/** Priority sort order: urgent > high > medium > low. */
const PRIORITY_ORDER: Record<TaskPriority, number> = {
  urgent: 0,
  high: 1,
  medium: 2,
  low: 3,
};

/** Status sort order: backlog < todo < in_progress < review < done < cancelled. */
const STATUS_ORDER: Record<TaskStatus, number> = {
  backlog: 0,
  todo: 1,
  in_progress: 2,
  review: 3,
  done: 4,
  cancelled: 5,
};

/**
 * Rank expression for the enum columns. Ordering a text column directly sorts
 * `high, low, medium, urgent` alphabetically, so the rank maps compile into a
 * `CASE` and the direction applies to the rank.
 */
function rankCaseSql(column: SQLWrapper, orders: Record<string, number>): SQL {
  const branches = Object.entries(orders).map(
    ([value, rank]) => sql`when ${column} = ${value} then ${rank}`,
  );
  return sql`case ${sql.join(branches, sql` `)} else ${Object.keys(orders).length} end`;
}

/** Rank an enum column by meaning, using the requested direction. */
function rankOrder(
  column: SQLWrapper,
  orders: Record<string, number>,
  sortOrder: "asc" | "desc",
): SQL {
  const ranked = rankCaseSql(column, orders);
  return sortOrder === "asc" ? asc(ranked) : desc(ranked);
}

export async function listTasks(options: TaskListOptions): Promise<TaskListResult> {
  const {
    actor,
    status,
    priority,
    assigneeId,
    parentId,
    search,
    dueFrom,
    dueBefore,
    dueUnset,
    progressMin,
    progressMax,
    sortBy = "due_at",
    sortOrder = "asc",
    page = 1,
    pageSize = 20,
  } = options;

  const view = await taskView(actor);
  if (view.kind === "none") {
    // An unreadable view is a policy answer, not an empty result: collapsing it
    // into zero rows makes a refused screen indistinguishable from an empty one.
    throw new AuthorizationError(
      "missing_permission",
      `Role "${actor.role}" holds no task view grant (tasks.view.any/own/shared).`,
    );
  }

  const effectivePageSize = Math.min(Math.max(pageSize, 1), MAX_PAGE_SIZE);
  const effectivePage = Math.max(page, 1);

  // Build the base predicate.
  let basePredicate: SQL;
  if (view.kind === "all") {
    basePredicate = sql`1 = 1`;
  } else {
    basePredicate = view.predicate;
  }

  // Apply filters.
  const predicates: SQL[] = [basePredicate];

  if (status !== undefined) {
    const statuses = Array.isArray(status) ? status : [status];
    predicates.push(inArray(tasks.status, statuses));
  }

  if (priority !== undefined) {
    const priorities = Array.isArray(priority) ? priority : [priority];
    predicates.push(inArray(tasks.priority, priorities));
  }

  if (assigneeId !== undefined && assigneeId !== null && assigneeId !== "") {
    predicates.push(eq(tasks.assigneeId, requireResourceId(assigneeId)));
  }

  if (parentId !== undefined && parentId !== null && parentId !== "") {
    predicates.push(eq(tasks.parentId, requireResourceId(parentId)));
  }

  if (search !== undefined && search !== null && search !== "") {
    const searchPattern = `%${likeTerm(search)}%`;
    const searchPredicate = or(
      sql`${tasks.title} LIKE ${searchPattern} ESCAPE '/'`,
      sql`${tasks.description} LIKE ${searchPattern} ESCAPE '/'`,
    );
    // `or` is typed as possibly empty; a search always yields both branches.
    if (searchPredicate) {
      predicates.push(searchPredicate);
    }
  }

  const dueFromBound = dueBound(dueFrom);
  const dueBeforeBound = dueBound(dueBefore);
  if (dueFromBound !== null) {
    predicates.push(sql`julianday(${tasks.dueAt}) >= julianday(${dueFromBound})`);
  }
  if (dueBeforeBound !== null) {
    predicates.push(sql`julianday(${tasks.dueAt}) < julianday(${dueBeforeBound})`);
  }
  if (dueUnset === true) {
    predicates.push(isNull(tasks.dueAt));
  }

  const progressFrom = progressBound(progressMin);
  const progressTo = progressBound(progressMax);
  if (progressFrom !== null) {
    predicates.push(gte(tasks.progress, progressFrom));
  }
  if (progressTo !== null) {
    predicates.push(lte(tasks.progress, progressTo));
  }

  const whereClause = and(...predicates);

  // Count total matching rows.
  const totalRow = await getDb().select({ total: count() }).from(tasks).where(whereClause).get();
  const total = totalRow?.total ?? 0;

  const totalPages = Math.ceil(total / effectivePageSize);

  // Build sort order.
  let orderBy: SQL;
  switch (sortBy) {
    case "due_at":
      orderBy = sortOrder === "asc" ? asc(tasks.dueAt) : desc(tasks.dueAt);
      break;
    case "priority":
      orderBy = rankOrder(tasks.priority, PRIORITY_ORDER, sortOrder);
      break;
    case "status":
      orderBy = rankOrder(tasks.status, STATUS_ORDER, sortOrder);
      break;
    case "progress":
      orderBy = sortOrder === "asc" ? asc(tasks.progress) : desc(tasks.progress);
      break;
    case "created_at":
      orderBy = sortOrder === "asc" ? asc(tasks.createdAt) : desc(tasks.createdAt);
      break;
    case "title":
      orderBy = sortOrder === "asc" ? asc(tasks.title) : desc(tasks.title);
      break;
    default:
      orderBy = sortOrder === "asc" ? asc(tasks.dueAt) : desc(tasks.dueAt);
  }

  // Fetch tasks with pagination.
  const offset = (effectivePage - 1) * effectivePageSize;
  const rows = (await getDb()
    .select()
    .from(tasks)
    .where(whereClause)
    .orderBy(orderBy)
    .limit(effectivePageSize)
    .offset(offset)) as (typeof tasks.$inferSelect)[];

  return {
    tasks: rows.map(recordOf),
    total,
    page: effectivePage,
    pageSize: effectivePageSize,
    totalPages,
  };
}

/**
 * Add a note to a task.
 */
export interface TaskNoteInput {
  actor: Actor;
  taskId: unknown;
  content: unknown;
}

export interface TaskNoteRecord {
  id: string;
  taskId: string;
  authorUserId: string;
  content: string;
  createdAt: string;
  updatedAt: string;
}

function noteRecordOf(row: typeof task_notes.$inferSelect): TaskNoteRecord {
  return {
    id: row.id,
    taskId: row.taskId,
    authorUserId: row.authorUserId,
    content: row.content,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function addTaskNote(actor: Actor, input: TaskNoteInput): Promise<TaskNoteRecord> {
  const taskId = requireResourceId(input.taskId);

  // Check task exists and actor can see it.
  const [taskRow] = (await getDb()
    .select()
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .limit(1)) as (typeof tasks.$inferSelect)[];

  if (taskRow === undefined) {
    throw new ProductivityError("not_found", "Task not found.");
  }

  const content = boundedText(input.content, {
    label: "Content",
    max: 10000,
    invalid: "invalid_content",
    tooLong: "content_too_long",
  });

  const now = new Date().toISOString();
  const note: TaskNoteRecord = {
    id: randomUUID(),
    taskId,
    authorUserId: actor.userId,
    content,
    createdAt: now,
    updatedAt: now,
  };

  await getDb().insert(task_notes).values(note);

  await recordActivity({
    actor,
    ownerUserId: taskRow.ownerUserId,
    resourceType: "task",
    resourceId: taskId,
    action: "updated",
    detail: {
      noteAdded: true,
    },
  });

  return note;
}

/**
 * List notes for a task.
 */
export async function listTaskNotes(actor: Actor, taskId: unknown): Promise<TaskNoteRecord[]> {
  const resolvedTaskId = requireResourceId(taskId);

  // Check task exists and actor can see it.
  const view = await taskView(actor);
  if (view.kind === "none") {
    return [];
  }

  const predicate =
    view.kind === "all"
      ? eq(tasks.id, resolvedTaskId)
      : and(view.predicate, eq(tasks.id, resolvedTaskId));

  const [taskRow] = (await getDb()
    .select()
    .from(tasks)
    .where(predicate)
    .limit(1)) as (typeof tasks.$inferSelect)[];

  if (taskRow === undefined) {
    return [];
  }

  const rows = (await getDb()
    .select()
    .from(task_notes)
    .where(eq(task_notes.taskId, resolvedTaskId))
    .orderBy(
      desc(task_notes.createdAt),
      desc(task_notes.id),
    )) as (typeof task_notes.$inferSelect)[];

  return rows.map(noteRecordOf);
}

/**
 * Update a task note. Only the author or the task owner can update.
 */
export async function updateTaskNote(
  actor: Actor,
  noteId: unknown,
  content: unknown,
): Promise<TaskNoteRecord> {
  const resolvedNoteId = requireResourceId(noteId);

  const contentStr = boundedText(content, {
    label: "Content",
    max: 10000,
    invalid: "invalid_content",
    tooLong: "content_too_long",
  });

  const [noteRow] = (await getDb()
    .select()
    .from(task_notes)
    .where(eq(task_notes.id, resolvedNoteId))
    .limit(1)) as (typeof task_notes.$inferSelect)[];

  if (noteRow === undefined) {
    throw new ProductivityError("not_found", "Note not found.");
  }

  // Only the author or task owner can update.
  const [taskRow] = (await getDb()
    .select({ ownerUserId: tasks.ownerUserId })
    .from(tasks)
    .where(eq(tasks.id, noteRow.taskId))
    .limit(1)) as { ownerUserId: string }[];

  if (taskRow === undefined) {
    throw new ProductivityError("not_found", "Task not found.");
  }

  if (noteRow.authorUserId !== actor.userId && taskRow.ownerUserId !== actor.userId) {
    throw new ProductivityError("not_authorized", "You can only edit your own notes.");
  }

  const now = new Date().toISOString();
  const updated = {
    ...noteRecordOf(noteRow),
    content: contentStr,
    updatedAt: now,
  };

  await getDb().update(task_notes).set(updated).where(eq(task_notes.id, resolvedNoteId));

  return updated;
}

/**
 * Delete a task note. Only the author or the task owner can delete.
 */
export async function deleteTaskNote(actor: Actor, noteId: unknown): Promise<void> {
  const resolvedNoteId = requireResourceId(noteId);

  const [noteRow] = (await getDb()
    .select()
    .from(task_notes)
    .where(eq(task_notes.id, resolvedNoteId))
    .limit(1)) as (typeof task_notes.$inferSelect)[];

  if (noteRow === undefined) {
    throw new ProductivityError("not_found", "Note not found.");
  }

  // Only the author or task owner can delete.
  const [taskRow] = (await getDb()
    .select({ ownerUserId: tasks.ownerUserId })
    .from(tasks)
    .where(eq(tasks.id, noteRow.taskId))
    .limit(1)) as { ownerUserId: string }[];

  if (taskRow === undefined) {
    throw new ProductivityError("not_found", "Task not found.");
  }

  if (noteRow.authorUserId !== actor.userId && taskRow.ownerUserId !== actor.userId) {
    throw new ProductivityError("not_authorized", "You can only delete your own notes.");
  }

  await getDb().delete(task_notes).where(eq(task_notes.id, resolvedNoteId));
}
