"use server";

import { redirect } from "next/navigation";

import { ActionError, type NoticeCode } from "@/lib/actionError";
import { mustAllow } from "@/lib/actionGuard";
import { assignTaskToProject } from "@/lib/projects";
import { completeTask, createTask, deleteTask, updateTask } from "@/lib/tasks";
import { actionContext, type ActionContext } from "@/lib/requestAuth";
import { readPreferences } from "@/lib/preferences";
import { localInputToIso } from "@/lib/localInput";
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
 * user-safe notice code; anything unexpected is reported as the generic failure.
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
function dueAtOf(ctx: ActionContext, raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw === "") return undefined;
  return localInputToIso(raw, readPreferences(ctx.user.id).timezone);
}

/** Empty means unassigned; a non-empty value is validated by the project service. */
function projectIdOf(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const projectId = raw.trim();
  return projectId === "" ? null : projectId;
}

/**
 * POST /tasks — create a task. Everything except the title is optional and is
 * passed through as the service's own `unknown` input for validation.
 */
export async function createTaskAction(formData: FormData): Promise<never> {
  return run(async (ctx) => {
    await mustAllow(ctx, "tasks.create");

    const input: TaskInput = {
      actor: ctx.user.actor,
      title: requireTitle(formData.get("title")),
      description: formData.get("description") || null,
      status: formData.get("status") || undefined,
      priority: formData.get("priority") || undefined,
      dueAt: dueAtOf(ctx, formData.get("due")),
      progress: formData.get("progress") || undefined,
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

    const patch: TaskUpdate = {
      actor: ctx.user.actor,
      taskId: requireTaskId(formData.get("taskId")),
    };
    if (formData.has("title")) patch.title = requireTitle(formData.get("title"));
    if (formData.has("description")) {
      patch.description = formData.get("description") || null;
    }
    if (formData.has("status")) patch.status = formData.get("status");
    if (formData.has("priority")) patch.priority = formData.get("priority");
    if (formData.has("progress")) patch.progress = formData.get("progress");
    if (formData.has("due")) {
      const due = formData.get("due");
      patch.dueAt = due === "" ? null : dueAtOf(ctx, due);
    }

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
