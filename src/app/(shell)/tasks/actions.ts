"use server";

import { redirect } from "next/navigation";

import {
  ActionError,
  isProductivityError,
  noticeForProductivityError,
  type NoticeCode,
} from "@/lib/actionError";
import { mustAllow } from "@/lib/actionGuard";
import { parseReminderSelection } from "@/lib/reminderOptions";
import { readDateTimeField } from "@/lib/localInput";
import { assignTaskToProject } from "@/lib/projects";
import { completeTask, createTask, deleteTask, updateTask } from "@/lib/tasks";
import { actionContext, type ActionContext } from "@/lib/requestAuth";
import { readPreferences } from "@/lib/preferences";
import type { TaskInput, TaskUpdate } from "@/lib/tasks";

/**
 * Server actions for the task page (work item 1.8).
 *
 * Mirrors the calendar packet: every mutation goes through the service layer,
 * which enforces RBAC, validation and activity logging. The action redirects
 * back to `/tasks` with `?done=` on success or `?notice=` on failure, so the
 * outcome survives a redirect and needs no client script.
 *
 * `src/lib/tasks.ts` has no dedicated permission for completing or deleting a
 * task — both are covered by the account's own edit right (`tasks.edit.own`),
 * which the service re-checks itself.
 */
const TASKS_PATH = "/tasks";

/**
 * Runs one action, then redirects with the outcome. `ActionError` carries a
 * user-safe notice code; a `ProductivityError` from the service layer carries a
 * reason that maps to one. Anything else is a bug rather than a rejected input, so
 * it is logged with its stack before being reported as the generic failure: a notice
 * on screen cannot be debugged from afterwards.
 */
async function run(
  work: (ctx: ActionContext) => Promise<{ done: string } | { notice: NoticeCode }>,
): Promise<never> {
  let outcome: { done: string } | { notice: NoticeCode } = { notice: "failed" };
  try {
    const ctx = await actionContext();
    outcome = await work(ctx);
  } catch (error) {
    if (error instanceof ActionError) {
      outcome = { notice: error.notice };
    } else if (isProductivityError(error)) {
      const mapped = noticeForProductivityError(error);
      console.error("task action rejected", { reason: mapped.machineCode });
      outcome = { notice: mapped.notice };
    } else {
      console.error("task action failed", error);
    }
  }
  const query = new URLSearchParams();
  if ("done" in outcome) query.set("done", outcome.done);
  if ("notice" in outcome) query.set("notice", outcome.notice);
  redirect(`${TASKS_PATH}?${query.toString()}`);
}

/** Shared by the create and edit forms: a task needs a title. */
function requireTitle(raw: unknown): string {
  const title = typeof raw === "string" ? raw.trim() : "";
  if (title === "") throw new ActionError("invalid_input", "MISSING_TITLE");
  return title;
}

/** The task row the form was rendered for. */
function requireTaskId(raw: unknown): string {
  const taskId = typeof raw === "string" ? raw.trim() : "";
  if (taskId === "") throw new ActionError("invalid_input", "MISSING_TASK_ID");
  return taskId;
}

/**
 * `<input type="datetime-local">` carries no offset, so the account's stored
 * timezone is applied here; the service layer only accepts an ISO instant.
 */
function dueAtOf(ctx: ActionContext, formData: FormData): { dueAt: string | null | undefined } {
  // The picker submits five selects, so "was the field sent" is asked of the parts and
  // not of one string. An empty submission still means "no due date", which is how a
  // reader clears one; an absent field means "not part of this patch".
  if (!formData.has("due__day") && !formData.has("due")) return { dueAt: undefined };
  const iso = readDateTimeField(formData, "due", readPreferences(ctx.user.id).timezone);
  if (iso === undefined) return { dueAt: undefined };
  return { dueAt: iso === "" ? null : iso };
}

/** Empty means unassigned; a non-empty value is validated by the project service. */
function projectIdOf(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const projectId = raw.trim();
  return projectId === "" ? null : projectId;
}

/**
 * The assignee the form submitted, or `undefined` when the form carried no
 * assignee field at all.
 *
 * The distinction matters: `undefined` leaves an existing assignee untouched, while
 * `null` clears it. That is the same convention `dueAt` follows, and it is what lets
 * an untouched select avoid overwriting a value while an empty option can still
 * unassign.
 */
function assigneeIdOf(formData: FormData): string | null | undefined {
  const raw = formData.get("assigneeId");
  if (raw === null) return undefined;
  if (typeof raw !== "string") return null;
  const assigneeId = raw.trim();
  return assigneeId === "" ? null : assigneeId;
}

/**
 * Handing a task to another account is a sharing act, not an edit of one's own
 * row, so it is gated on `tasks.share` rather than on the edit right that already
 * covers the rest of the form. Every role that can create a task holds that key;
 * the check exists to stop a request that never rendered the picker.
 */
async function allowAssignment(
  ctx: ActionContext,
  assigneeId: string | null | undefined,
): Promise<void> {
  if (assigneeId !== null && assigneeId !== undefined) {
    await mustAllow(ctx, "tasks.share");
  }
}

/**
 * The per-item reminder choice, as the two columns the service stores, or `undefined`
 * when the form carried no field at all — "not part of this patch".
 *
 * An empty option means "follow the account default", which the service expresses as
 * `null` plus an un-muted flag; the sentinel option means "never", which no offset can
 * express. The mapping lives in `parseReminderSelection` so the calendar action cannot
 * drift from this one.
 */
function reminderChoiceOf(formData: FormData):
  | {
      reminderMinutes: number | null;
      reminderDisabled: boolean;
    }
  | undefined {
  return parseReminderSelection(formData.get("reminderMinutes")) ?? undefined;
}

/**
 * POST /tasks — create a task. Everything except the title is optional and is
 * passed through as the service's own `unknown` input for validation.
 */
export async function createTaskAction(formData: FormData): Promise<never> {
  return run(async (ctx) => {
    await mustAllow(ctx, "tasks.create");

    const assigneeId = assigneeIdOf(formData);
    await allowAssignment(ctx, assigneeId);

    const input: TaskInput = {
      actor: ctx.user.actor,
      title: requireTitle(formData.get("title")),
      description: formData.get("description") || null,
      status: formData.get("status") || undefined,
      priority: formData.get("priority") || undefined,
      ...dueAtOf(ctx, formData),
      progress: formData.get("progress") || undefined,
      assigneeId: assigneeId ?? undefined,
      ...reminderChoiceOf(formData),
    };

    const task = await createTask(ctx.user.actor, input);
    const projectId = projectIdOf(formData.get("projectId"));
    if (projectId !== null) {
      await assignTaskToProject(ctx.user.actor, task.id, projectId);
    }
    return { done: "taskCreated" };
  });
}

/**
 * PATCH /tasks — edit an existing task. Only the fields the form actually
 * submitted are patched, so an untouched select does not overwrite a value.
 */
export async function updateTaskAction(formData: FormData): Promise<never> {
  return run(async (ctx) => {
    await mustAllow(ctx, "tasks.edit.own");

    const assigneeId = assigneeIdOf(formData);
    await allowAssignment(ctx, assigneeId);

    const patch: TaskUpdate = {
      actor: ctx.user.actor,
      taskId: requireTaskId(formData.get("taskId")),
    };
    if (assigneeId !== undefined) patch.assigneeId = assigneeId;
    if (formData.has("title")) patch.title = requireTitle(formData.get("title"));
    if (formData.has("description")) {
      patch.description = formData.get("description") || null;
    }
    if (formData.has("status")) patch.status = formData.get("status");
    if (formData.has("priority")) patch.priority = formData.get("priority");
    if (formData.has("progress")) patch.progress = formData.get("progress");
    const due = dueAtOf(ctx, formData);
    if (due.dueAt !== undefined) patch.dueAt = due.dueAt;
    const reminder = reminderChoiceOf(formData);
    if (reminder !== undefined) Object.assign(patch, reminder);

    const task = await updateTask(ctx.user.actor, patch);
    if (formData.has("projectId")) {
      const projectId = projectIdOf(formData.get("projectId"));
      if (projectId !== task.projectId) {
        await assignTaskToProject(ctx.user.actor, task.id, projectId);
      }
    }
    return { done: "taskUpdated" };
  });
}

/**
 * POST /tasks — mark a task as done.
 */
export async function completeTaskAction(formData: FormData): Promise<never> {
  return run(async (ctx) => {
    await mustAllow(ctx, "tasks.edit.own");
    const taskId = requireTaskId(formData.get("taskId"));
    await completeTask(ctx.user.actor, taskId);
    return { done: "taskCompleted" };
  });
}

/**
 * POST /tasks — delete a task. This is the service layer's soft delete: the
 * row is retained so existing links to it stay resolvable.
 */
export async function deleteTaskAction(formData: FormData): Promise<never> {
  return run(async (ctx) => {
    await mustAllow(ctx, "tasks.edit.own");
    const taskId = requireTaskId(formData.get("taskId"));
    await deleteTask(ctx.user.actor, taskId);
    return { done: "taskDeleted" };
  });
}
