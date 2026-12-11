"use server";

import { redirect } from "next/navigation";

import { ActionError, type NoticeCode } from "@/lib/actionError";
import { mustAllow } from "@/lib/actionGuard";
import { ProductivityError } from "@/lib/productivity";
import { AuthorizationError } from "@/lib/rbac";
import {
  addMember,
  assignTaskToProject,
  createProject,
  deleteProject,
  getProjectStats,
  removeMember,
  updateProject,
} from "@/lib/projects";
import { actionContext, type ActionContext } from "@/lib/requestAuth";
import { getLogger } from "@/lib/log";
import { readDateTimeField } from "@/lib/localInput";
import { readPreferences } from "@/lib/preferences";
import type { ProjectInput, ProjectUpdate } from "@/lib/projects";

/**
 * Server actions for the project console (work item 1.8).
 *
 * Same contract as the task packet: every mutation goes through `src/lib/projects.ts`,
 * which enforces RBAC, validation and activity logging. The action redirects back
 * to `/projects` with `?done=` on success or `?notice=` on failure, so the outcome
 * survives the redirect and needs no client script.
 *
 * Membership and task assignment have no dedicated permission: both are covered by
 * the account's own project edit right (`projects.edit.own`), which the service
 * re-checks itself — plus the task's own edit right inside `assignTaskToProject`.
 */
const PROJECTS_PATH = "/projects";

const log = getLogger("projects.actions");

/**
 * Translates what the service layer throws into a user-safe notice. The service
 * is deliberately chatty about reasons; the screen is not, so an unknown reason
 * collapses to the generic input failure while keeping the reason as the machine
 * code in the LTR island.
 */
function noticeOf(error: unknown): { notice: NoticeCode; machineCode: string } {
  if (error instanceof ActionError) {
    return { notice: error.notice, machineCode: error.machineCode ?? error.message };
  }
  if (error instanceof ProductivityError) {
    const notice: NoticeCode =
      error.reason === "not_found"
        ? "not_found"
        : error.reason === "not_authorized"
          ? "forbidden"
          : error.reason === "duplicate_project"
            ? "duplicate_project"
            : error.reason === "version_conflict"
              ? "version_conflict"
              : error.reason === "member_is_owner"
                ? "member_is_owner"
                : "invalid_input";
    return { notice, machineCode: error.reason };
  }
  if (error instanceof AuthorizationError) {
    return { notice: "forbidden", machineCode: error.reason };
  }
  return { notice: "failed", machineCode: "unexpected_error" };
}

/**
 * Runs one action, then redirects with the outcome. Anything the service did not
 * name as a refusal, a missing row or a bad input is logged before it collapses
 * into the generic failure: on screen those answers are deliberately identical.
 */
async function run(
  work: (
    ctx: ActionContext,
  ) => Promise<{ done: string; project?: string } | { notice: NoticeCode; project?: string }>,
): Promise<never> {
  let outcome: { done: string; project?: string } | { notice: NoticeCode; project?: string } = {
    notice: "failed",
  };
  try {
    const ctx = await actionContext();
    outcome = await work(ctx);
  } catch (error) {
    const mapped = noticeOf(error);
    if (mapped.notice === "failed") {
      log.error("project action failed", { message: String(error) });
    }
    outcome = { notice: mapped.notice };
  }
  const query = new URLSearchParams();
  if ("done" in outcome) query.set("done", outcome.done);
  if ("notice" in outcome) query.set("notice", outcome.notice);
  if (outcome.project) query.set("project", outcome.project);
  redirect(`${PROJECTS_PATH}?${query.toString()}`);
}

/** The project the form was rendered for, as an opaque resource id. */
function requireProjectId(raw: unknown): string {
  const projectId = typeof raw === "string" ? raw.trim() : "";
  if (projectId === "") throw new ActionError("invalid_input", "MISSING_PROJECT_ID");
  return projectId;
}

/** A task named by an assignment form. */
function requireTaskId(raw: unknown): string {
  const taskId = typeof raw === "string" ? raw.trim() : "";
  if (taskId === "") throw new ActionError("invalid_input", "MISSING_TASK_ID");
  return taskId;
}

/** The account a membership form names. Ids come from the page, never typed in. */
function requireUserId(raw: unknown): string {
  const userId = typeof raw === "string" ? raw.trim() : "";
  if (userId === "") throw new ActionError("invalid_input", "MISSING_USER_ID");
  return userId;
}

/**
 * The 24-hour date picker's value, as an ISO instant.
 *
 * The picker submits wall clock with no offset, so the account's stored timezone is
 * applied here; the service layer only accepts an instant. `readDateTimeField` returns
 * `undefined` when the field was not in the form at all, which callers test for, and `""`
 * for a field that was submitted but left blank — "not set", which the service maps to
 * null.
 */
function instantOf(
  ctx: ActionContext,
  formData: FormData,
  name: string,
): string | null | undefined {
  const iso = readDateTimeField(formData, name, readPreferences(ctx.user.id).timezone);
  if (iso === undefined) return undefined;
  return iso === "" ? null : iso;
}

/**
 * POST /projects — create a project. Only the name is required; everything else
 * is passed through as the service's own `unknown` input so its validation,
 * defaults and duplicate-name rule stay the single authority.
 */
export async function createProjectAction(formData: FormData): Promise<never> {
  return run(async (ctx) => {
    await mustAllow(ctx, "projects.create");

    const input: ProjectInput = {
      actor: ctx.user.actor,
      name: formData.get("name"),
      description: formData.get("description") || null,
      status: formData.get("status") || undefined,
      progressMode: formData.get("mode") || undefined,
      manualProgress: formData.get("progress") || undefined,
    };
    const start = instantOf(ctx, formData, "start");
    if (start !== undefined) input.startAt = start;
    const target = instantOf(ctx, formData, "target");
    if (target !== undefined) input.targetAt = target;

    const created = await createProject(ctx.user.actor, input);
    return { done: "projectCreated", project: created.id };
  });
}

/**
 * PATCH /projects — edit an existing project. Only the fields the form actually
 * submitted are patched, so an untouched select cannot overwrite a stored value.
 *
 * The form carries the `updated_at` it was rendered with. The service compares
 * it before writing, so a project changed in another tab answers
 * `version_conflict` instead of silently losing that edit.
 */
export async function updateProjectAction(formData: FormData): Promise<never> {
  return run(async (ctx) => {
    await mustAllow(ctx, "projects.edit.own");

    const patch: ProjectUpdate = {
      actor: ctx.user.actor,
      projectId: requireProjectId(formData.get("projectId")),
    };
    if (formData.has("updatedAt")) patch.expectedUpdatedAt = formData.get("updatedAt");
    if (formData.has("name")) patch.name = formData.get("name");
    if (formData.has("description")) {
      patch.description = formData.get("description") || null;
    }
    if (formData.has("status")) patch.status = formData.get("status");
    if (formData.has("mode")) patch.progressMode = formData.get("mode");
    if (formData.has("progress")) patch.manualProgress = formData.get("progress");
    const start = instantOf(ctx, formData, "start");
    if (start !== undefined) patch.startAt = start;
    const target = instantOf(ctx, formData, "target");
    if (target !== undefined) patch.targetAt = target;

    await updateProject(ctx.user.actor, patch);
    return { done: "projectUpdated", project: String(patch.projectId) };
  });
}

/**
 * POST /projects — delete a project. The service refuses while tasks are still
 * attached, so the detail view has to unassign them first; that refusal arrives
 * here as the generic input failure with `tasks_attached` as its machine code.
 */
export async function deleteProjectAction(formData: FormData): Promise<never> {
  return run(async (ctx) => {
    await mustAllow(ctx, "projects.edit.own");
    const projectId = requireProjectId(formData.get("projectId"));

    // `tasks.project_id` references `projects(id)` with no ON DELETE action, so
    // SQLite would abort the delete with a bare constraint error. The count is
    // a courtesy check that turns that into a readable notice; the constraint
    // stays the invariant if a task attaches between the count and the delete.
    const stats = await getProjectStats(ctx.user.actor, projectId);
    if (stats.totalTasks > 0) {
      throw new ActionError("project_has_tasks", "TASKS_ATTACHED");
    }

    await deleteProject(ctx.user.actor, projectId);
    return { done: "projectDeleted" };
  });
}

/**
 * POST /projects — add a member. Re-adding an existing member is a no-op in the
 * service (the unique index is the invariant), so the form reports it as done
 * rather than as an error.
 */
export async function addMemberAction(formData: FormData): Promise<never> {
  return run(async (ctx) => {
    await mustAllow(ctx, "projects.edit.own");
    const project = requireProjectId(formData.get("projectId"));
    await addMember(ctx.user.actor, project, requireUserId(formData.get("userId")));
    return { done: "memberAdded", project };
  });
}

/**
 * POST /projects — remove a member. The owner themself is never removable,
 * because ownership is a column on `projects`; that refusal keeps its own notice
 * so the screen can explain it.
 */
export async function removeMemberAction(formData: FormData): Promise<never> {
  return run(async (ctx) => {
    await mustAllow(ctx, "projects.edit.own");
    const project = requireProjectId(formData.get("projectId"));
    await removeMember(ctx.user.actor, project, requireUserId(formData.get("userId")));
    return { done: "memberRemoved", project };
  });
}

/**
 * POST /projects — attach a task to the project whose detail is on screen. The
 * service requires both the task edit right and the project's owner reach, and
 * bumps the task's `updated_at` in the same transaction as the link.
 */
export async function assignTaskAction(formData: FormData): Promise<never> {
  return run(async (ctx) => {
    await mustAllow(ctx, "tasks.edit.own");
    const project = requireProjectId(formData.get("projectId"));
    await assignTaskToProject(ctx.user.actor, requireTaskId(formData.get("taskId")), project);
    return { done: "taskAssigned", project };
  });
}

/**
 * POST /projects — detach a task. Passing a null project clears the link, which
 * is the service's documented unassign path; the task itself is untouched.
 */
export async function unassignTaskAction(formData: FormData): Promise<never> {
  return run(async (ctx) => {
    await mustAllow(ctx, "tasks.edit.own");
    const project = requireProjectId(formData.get("projectId"));
    await assignTaskToProject(ctx.user.actor, requireTaskId(formData.get("taskId")), null);
    return { done: "taskUnassigned", project };
  });
}
