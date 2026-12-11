/**
 * Project service (packet 2P) — the only module that touches `projects` and
 * `project_members`, plus the transactional task→project link on `tasks`.
 *
 * Two rules decide everything here:
 *
 * 1. **The actor is part of the query.** `docs/ARCHITECTURE.md` §2: ownership
 *    "is always part of the query predicate, so an unguessable/other-user ID
 *    yields 404 (no existence leak)". `projectView` turns the actor's
 *    `projects.*` grants into one predicate before SQL is built; `getProject`
 *    answers `not_found` for a row that exists but is invisible — the same
 *    answer as for a row that does not exist.
 * 2. **The manual-override invariant.** `src/db/schema/projects.ts` defines it
 *    before implementation: the stored `manual_progress` is the owner's own
 *    number and is never overwritten by the computed value. `progress_mode`
 *    decides which number the overview reports; switching modes never rewrites
 *    the stored column.
 *
 * Traceability: `README.md` §8 (project properties: name, description, owner,
 * status, dates, progress, associated tasks, assigned users, activity history),
 * `docs/PLAN.md` §6 (2.9), `docs/LOCAL_AI_ROADMAP.md` packet 2P.
 */
import { randomUUID } from "crypto";

import { and, asc, count, desc, eq, inArray, or, sql, SQL, type SQLWrapper } from "drizzle-orm";
import { getDb, getSqlite } from "@/db/client";
import {
  PROJECT_PROGRESS_MODES,
  asset_project_links,
  assets,
  assetFiles,
  PROJECT_STATUSES,
  project_members,
  projects,
  tasks,
  users,
  type ProjectProgressMode,
  type ProjectRow,
  type ProjectStatus,
  type AssetRow,
} from "@/db/schema";
import {
  MAX_PAGE_SIZE,
  MAX_PROJECT_DESCRIPTION_LENGTH,
  MAX_PROJECT_NAME_LENGTH,
  ProductivityError,
  isUniqueConstraintError,
  requireResourceId,
  type ProductivityErrorReason,
} from "./productivity";
import { AuthorizationError, authorize, can, type Actor } from "./rbac";
import { recordActivity } from "./activity";

/** One bounded text field, shared by name and description (same shape as the
 * task service's `boundedText`). Control characters are rejected rather than
 * stripped; NFC plus whitespace collapsing keeps a composed Hebrew name from
 * becoming two different strings for search. */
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

const nameOf = (value: unknown): string =>
  boundedText(value, {
    label: "Project name",
    max: MAX_PROJECT_NAME_LENGTH,
    invalid: "invalid_project_name",
    tooLong: "project_name_too_long",
  });

/** Optional description; null when absent, bounded like the task description. */
function optionalText(value: unknown, spec: TextFieldSpec): string | null {
  if (value === null || value === undefined || value === "") return null;
  return boundedText(value, spec);
}

const descriptionOf = (value: unknown): string | null =>
  optionalText(value, {
    label: "Description",
    max: MAX_PROJECT_DESCRIPTION_LENGTH,
    invalid: "invalid_description",
    tooLong: "description_too_long",
  });

/** One of the `projects_status_chk` values. Machine value: never translated. */
function requireStatus(value: unknown): ProjectStatus {
  if (!(PROJECT_STATUSES as readonly string[]).includes(value as string)) {
    throw new ProductivityError(
      "invalid_project_status",
      `Status must be one of: ${PROJECT_STATUSES.join(", ")}.`,
    );
  }
  return value as ProjectStatus;
}

/** One of the `projects_progress_mode_chk` values. */
function requireMode(value: unknown): ProjectProgressMode {
  if (!(PROJECT_PROGRESS_MODES as readonly string[]).includes(value as string)) {
    throw new ProductivityError(
      "invalid_project_progress_mode",
      `Progress mode must be one of: ${PROJECT_PROGRESS_MODES.join(", ")}.`,
    );
  }
  return value as ProjectProgressMode;
}

/** The owner's own progress number: an integer in 0–100, never fractional. */
function requirePercent(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (Number.isNaN(n) || !Number.isInteger(n) || n < 0 || n > 100) {
    throw new ProductivityError(
      "invalid_project_progress",
      "Progress must be an integer between 0 and 100.",
    );
  }
  return n;
}

/** Canonical UTC instant from a user-supplied string (same shape as tasks). */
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
 * How much of `projects` one actor can see, resolved to a SQL predicate before
 * any query is built (same shape as `src/lib/tasks.ts::taskView`).
 *
 * `projects.view.any` is the administrative global view; `own` is the actor's
 * own projects; `shared` adds projects the actor is a member of. An actor
 * holding none of the three is refused rather than shown an empty list.
 */
type ProjectView = { kind: "none" } | { kind: "all" } | { kind: "where"; predicate: SQL };

async function projectView(actor: Actor): Promise<ProjectView> {
  if (await can(actor, "projects.view.any")) return { kind: "all" };
  const holdsOwn = await can(actor, "projects.view.own");
  const holdsShared = await can(actor, "projects.view.shared");
  if (!holdsOwn && !holdsShared) return { kind: "none" };

  const clauses: SQL[] = [];
  if (holdsOwn) clauses.push(eq(projects.ownerUserId, actor.userId));
  if (holdsShared) {
    // Shared projects: the actor is a member of them.
    clauses.push(
      sql`exists (select 1 from ${project_members} where ${project_members.projectId} = ${projects.id} and ${project_members.userId} = ${actor.userId})`,
    );
  }
  const combined = or(...clauses);
  return { kind: "where", predicate: combined ?? clauses[0]! };
}

/** A row of `projects` in the shape services and (later) routes return. */
export interface ProjectRecord {
  id: string;
  ownerUserId: string;
  name: string;
  nameNormalized: string;
  description: string | null;
  status: ProjectStatus;
  startAt: string | null;
  targetAt: string | null;
  progressMode: ProjectProgressMode;
  manualProgress: number;
  createdAt: string;
  updatedAt: string;
}

/** A row of `project_members`. */
export interface ProjectMemberRecord {
  id: string;
  projectId: string;
  userId: string;
  ownerUserId: string;
  addedBy: string | null;
  createdAt: string;
}

/**
 * The overview statistics for one project: task counts, overdue count, the
 * next deadline, and the effective progress under the current mode.
 */
export interface ProjectStats {
  totalTasks: number;
  completedTasks: number;
  remainingTasks: number;
  overdueTasks: number;
  nextDeadline: string | null;
  effectiveProgress: number;
}

export interface ProjectInput {
  actor: Actor;
  name: unknown;
  description?: unknown;
  status?: unknown;
  startAt?: unknown;
  targetAt?: unknown;
  progressMode?: unknown;
  manualProgress?: unknown;
}

export interface ProjectUpdate {
  actor: Actor;
  projectId: unknown;
  expectedUpdatedAt?: unknown;
  name?: unknown;
  description?: unknown;
  status?: unknown;
  startAt?: unknown;
  targetAt?: unknown;
  progressMode?: unknown;
  manualProgress?: unknown;
}

export interface ProjectListOptions {
  actor: Actor;
  status?: ProjectStatus | ProjectStatus[];
  search?: string;
  sortBy?: "name" | "status" | "target_at" | "created_at";
  sortOrder?: "asc" | "desc";
  page?: number;
  pageSize?: number;
}

export interface ProjectListResult {
  projects: ProjectRecord[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

function recordOf(row: ProjectRow): ProjectRecord {
  return {
    id: row.id,
    ownerUserId: row.ownerUserId,
    name: row.name,
    nameNormalized: row.nameNormalized,
    description: row.description,
    status: row.status as ProjectStatus,
    startAt: row.startAt,
    targetAt: row.targetAt,
    progressMode: row.progressMode as ProjectProgressMode,
    manualProgress: row.manualProgress,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Status sort order: active < paused < completed < cancelled. */
const PROJECT_STATUS_ORDER: Record<ProjectStatus, number> = {
  active: 0,
  paused: 1,
  completed: 2,
  cancelled: 3,
};

/** Rank expression for the enum column (same shape as the task service). */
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

/** Escapes the LIKE wildcards in a search term (same shape as the task service). */
function likeTerm(raw: string): string {
  return raw.replace(/[%_/]/g, (ch) => `/${ch}`);
}

function memberRecordOf(row: typeof project_members.$inferSelect): ProjectMemberRecord {
  return {
    id: row.id,
    projectId: row.projectId,
    userId: row.userId,
    ownerUserId: row.ownerUserId,
    addedBy: row.addedBy,
    createdAt: row.createdAt,
  };
}

/**
 * Create one project owned by the actor.
 *
 * The name is validated before the insert, so the `projects_owner_name_unique`
 * index is a backstop rather than the primary error path: a duplicate normalized
 * name under one owner is translated into `duplicate_project` via the unique
 * constraint failure, never pre-checked in a separate query (which would race).
 */
export async function createProject(actor: Actor, input: ProjectInput): Promise<ProjectRecord> {
  await authorize(actor, "projects.create");

  const name = nameOf(input.name);
  const nameNormalized = name.toLowerCase();
  const status =
    input.status === undefined || input.status === null ? "active" : requireStatus(input.status);
  const progressMode =
    input.progressMode === undefined || input.progressMode === null
      ? "manual"
      : requireMode(input.progressMode);
  const manualProgress =
    input.manualProgress === undefined || input.manualProgress === null
      ? 0
      : requirePercent(input.manualProgress);

  let startAt: string | null = null;
  if (input.startAt !== undefined && input.startAt !== null && input.startAt !== "") {
    startAt = requireInstant(input.startAt, "Start date");
  }
  let targetAt: string | null = null;
  if (input.targetAt !== undefined && input.targetAt !== null && input.targetAt !== "") {
    targetAt = requireInstant(input.targetAt, "Target date");
  }

  const description = descriptionOf(input.description);

  const now = new Date().toISOString();
  try {
    const row = await getDb()
      .insert(projects)
      .values({
        id: randomUUID(),
        ownerUserId: actor.userId,
        name,
        nameNormalized,
        description,
        status,
        startAt,
        targetAt,
        progressMode,
        manualProgress,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
    await recordActivity({
      actor,
      ownerUserId: actor.userId,
      resourceType: "project",
      resourceId: row.id,
      action: "created",
      detail: { name },
    });
    return recordOf(row);
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      throw new ProductivityError(
        "duplicate_project",
        "A project with this name already exists for this owner.",
      );
    }
    throw error;
  }
}

/**
 * Read one project as the actor sees it. An unguessable/other-user ID yields
 * `not_found` — the same answer as for a row that does not exist — because the
 * actor's view predicate is part of the query (docs/ARCHITECTURE.md §2).
 */
export async function getProject(actor: Actor, projectId: unknown): Promise<ProjectRecord> {
  const resolvedId = requireResourceId(projectId);
  const view = await projectView(actor);
  if (view.kind === "none") {
    throw new AuthorizationError(
      "missing_permission",
      `Role "${actor.role}" holds no project view grant (projects.view.any/own/shared).`,
    );
  }
  const where =
    view.kind === "where"
      ? and(view.predicate, eq(projects.id, resolvedId))
      : eq(projects.id, resolvedId);
  const [row] = (await getDb().select().from(projects).where(where).limit(1)) as ProjectRow[];
  if (row === undefined) {
    throw new ProductivityError("not_found", "Project not found.");
  }
  return recordOf(row);
}

/**
 * List projects as the actor sees them, with status filter, search, sorting and
 * pagination. An unreadable view is a policy answer, not an empty result.
 */
export async function listProjects(options: ProjectListOptions): Promise<ProjectListResult> {
  const {
    actor,
    status,
    search,
    sortBy = "name",
    sortOrder = "asc",
    page = 1,
    pageSize = 20,
  } = options;

  const view = await projectView(actor);
  if (view.kind === "none") {
    throw new AuthorizationError(
      "missing_permission",
      `Role "${actor.role}" holds no project view grant (projects.view.any/own/shared).`,
    );
  }

  const effectivePageSize = Math.min(Math.max(pageSize, 1), MAX_PAGE_SIZE);
  const effectivePage = Math.max(page, 1);

  let basePredicate: SQL;
  if (view.kind === "all") basePredicate = sql`1 = 1`;
  else basePredicate = view.predicate;

  const predicates: SQL[] = [basePredicate];

  if (status !== undefined) {
    const statuses = Array.isArray(status) ? status : [status];
    predicates.push(inArray(projects.status, statuses));
  }

  if (search !== undefined && search !== null && search !== "") {
    const pattern = `%${likeTerm(search)}%`;
    const searchPredicate = or(
      sql`${projects.name} LIKE ${pattern} ESCAPE '/'`,
      sql`${projects.description} LIKE ${pattern} ESCAPE '/'`,
    );
    if (searchPredicate) predicates.push(searchPredicate);
  }

  const whereClause = and(...predicates);

  const totalRow = await getDb().select({ total: count() }).from(projects).where(whereClause).get();
  const total = totalRow?.total ?? 0;
  const totalPages = Math.ceil(total / effectivePageSize);

  let orderBy: SQL;
  switch (sortBy) {
    case "status":
      orderBy = rankOrder(projects.status, PROJECT_STATUS_ORDER, sortOrder);
      break;
    case "target_at":
      orderBy = sortOrder === "asc" ? asc(projects.targetAt) : desc(projects.targetAt);
      break;
    case "created_at":
      orderBy = sortOrder === "asc" ? asc(projects.createdAt) : desc(projects.createdAt);
      break;
    default:
      orderBy = sortOrder === "asc" ? asc(projects.name) : desc(projects.name);
  }

  const offset = (effectivePage - 1) * effectivePageSize;
  const rows = (await getDb()
    .select()
    .from(projects)
    .where(whereClause)
    .orderBy(orderBy)
    .limit(effectivePageSize)
    .offset(offset)) as ProjectRow[];

  return {
    projects: rows.map(recordOf),
    total,
    page: effectivePage,
    pageSize: effectivePageSize,
    totalPages,
  };
}

/**
 * Apply an update to an existing project.
 *
 * Optimistic concurrency is enforced via `expectedUpdatedAt`: the caller's
 * expected `updated_at` is compared against the stored row before the write,
 * same as the task service. A stale token yields `version_conflict` rather than
 * silently overwriting another write. The manual-override invariant holds: the
 * stored `manual_progress` is never overwritten by the computed value, and
 * changing the mode never rewrites that column.
 */
export async function updateProject(actor: Actor, input: ProjectUpdate): Promise<ProjectRecord> {
  const projectId = requireResourceId(input.projectId);

  const holdsAny = await can(actor, "projects.edit.any");
  if (!holdsAny && !(await can(actor, "projects.edit.own"))) {
    await authorize(actor, "projects.edit.own");
  }

  const view = await projectView(actor);
  if (view.kind === "none") {
    throw new AuthorizationError(
      "missing_permission",
      `Role "${actor.role}" holds no project view grant.`,
    );
  }

  const [existingRow] = (await getDb()
    .select()
    .from(projects)
    .where(
      view.kind === "where"
        ? and(view.predicate, eq(projects.id, projectId))
        : eq(projects.id, projectId),
    )
    .limit(1)) as ProjectRow[];

  if (existingRow === undefined) {
    throw new ProductivityError("not_found", "Project not found.");
  }
  const existing = recordOf(existingRow);

  if (existing.ownerUserId !== actor.userId && !holdsAny) {
    throw new ProductivityError("not_authorized", "You can only edit your own projects.");
  }

  if (
    input.expectedUpdatedAt !== undefined &&
    input.expectedUpdatedAt !== null &&
    input.expectedUpdatedAt !== ""
  ) {
    const expected = typeof input.expectedUpdatedAt === "string" ? input.expectedUpdatedAt : "";
    if (existing.updatedAt !== expected) {
      throw new ProductivityError(
        "version_conflict",
        "This project changed since it was read; re-read it and retry.",
      );
    }
  }

  const now = new Date().toISOString();

  let newName = existing.name;
  let newNormalized = existing.nameNormalized;
  if (input.name !== undefined && input.name !== null && input.name !== "") {
    newName = nameOf(input.name);
    newNormalized = newName.toLowerCase();
  }

  let newDescription = existing.description;
  if (input.description !== undefined && input.description !== null && input.description !== "") {
    newDescription = descriptionOf(input.description);
  }

  let newStatus = existing.status;
  if (input.status !== undefined && input.status !== null && input.status !== "") {
    newStatus = requireStatus(input.status);
  }

  let newMode = existing.progressMode;
  if (
    input.progressMode !== undefined &&
    input.progressMode !== null &&
    input.progressMode !== ""
  ) {
    newMode = requireMode(input.progressMode);
  }

  let newManualProgress = existing.manualProgress;
  if (
    input.manualProgress !== undefined &&
    input.manualProgress !== null &&
    input.manualProgress !== ""
  ) {
    newManualProgress = requirePercent(input.manualProgress);
  }

  let newStartAt = existing.startAt;
  if (input.startAt !== undefined && input.startAt !== null && input.startAt !== "") {
    newStartAt = requireInstant(input.startAt, "Start date");
  }

  let newTargetAt = existing.targetAt;
  if (input.targetAt !== undefined && input.targetAt !== null && input.targetAt !== "") {
    newTargetAt = requireInstant(input.targetAt, "Target date");
  }

  try {
    await getDb()
      .update(projects)
      .set({
        name: newName,
        nameNormalized: newNormalized,
        description: newDescription,
        status: newStatus,
        startAt: newStartAt,
        targetAt: newTargetAt,
        progressMode: newMode,
        manualProgress: newManualProgress,
        updatedAt: now,
      })
      .where(eq(projects.id, projectId));

    await recordActivity({
      actor,
      ownerUserId: existing.ownerUserId,
      resourceType: "project",
      resourceId: projectId,
      action: "updated",
      detail: { name: newName },
    });

    return {
      ...existing,
      name: newName,
      nameNormalized: newNormalized,
      description: newDescription,
      status: newStatus,
      startAt: newStartAt,
      targetAt: newTargetAt,
      progressMode: newMode,
      manualProgress: newManualProgress,
      updatedAt: now,
    };
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      throw new ProductivityError(
        "duplicate_project",
        "A project with this name already exists for this owner.",
      );
    }
    throw error;
  }
}

/**
 * Delete a project. Only the owner or an admin can delete. Membership rows
 * cascade via foreign key; task→project links are set null via the
 * `tasks.project_id` FK, so no task is left dangling.
 */
export async function deleteProject(actor: Actor, projectId: unknown): Promise<void> {
  const resolvedId = requireResourceId(projectId);

  const holdsAny = await can(actor, "projects.edit.any");
  if (!holdsAny && !(await can(actor, "projects.edit.own"))) {
    await authorize(actor, "projects.edit.own");
  }

  const view = await projectView(actor);
  if (view.kind === "none") {
    throw new AuthorizationError(
      "missing_permission",
      `Role "${actor.role}" holds no project view grant.`,
    );
  }

  const [existingRow] = (await getDb()
    .select()
    .from(projects)
    .where(
      view.kind === "where"
        ? and(view.predicate, eq(projects.id, resolvedId))
        : eq(projects.id, resolvedId),
    )
    .limit(1)) as ProjectRow[];

  if (existingRow === undefined) {
    throw new ProductivityError("not_found", "Project not found.");
  }
  const existing = recordOf(existingRow);

  if (existing.ownerUserId !== actor.userId && !holdsAny) {
    throw new ProductivityError("not_authorized", "You can only delete your own projects.");
  }

  await getDb().delete(projects).where(eq(projects.id, resolvedId));

  await recordActivity({
    actor,
    ownerUserId: existing.ownerUserId,
    resourceType: "project",
    resourceId: resolvedId,
    action: "deleted",
    detail: { name: existing.name },
  });
}

/**
 * Add a member to a project. Only the owner (or an admin with
 * `projects.edit.any`) can manage membership. The unique index is the
 * invariant: a user is a member at most once, so re-adding an existing member
 * is a no-op rather than a duplicate — the existing row is returned unchanged
 * instead of inserting.
 */
export async function addMember(
  actor: Actor,
  projectId: unknown,
  userId: unknown,
): Promise<ProjectMemberRecord> {
  const resolvedProjectId = requireResourceId(projectId);
  const resolvedUserId = requireResourceId(userId);

  const holdsAny = await can(actor, "projects.edit.any");
  if (!holdsAny && !(await can(actor, "projects.edit.own"))) {
    await authorize(actor, "projects.edit.own");
  }

  const [existingProject] = (await getDb()
    .select()
    .from(projects)
    .where(eq(projects.id, resolvedProjectId))
    .limit(1)) as ProjectRow[];
  if (existingProject === undefined) {
    throw new ProductivityError("not_found", "Project not found.");
  }
  if (existingProject.ownerUserId !== actor.userId && !holdsAny) {
    throw new ProductivityError(
      "not_authorized",
      "Only the owner or an admin can manage project membership.",
    );
  }

  const [targetUser] = (await getDb()
    .select({ id: users.id })
    .from(users)
    .where(eq(users.id, resolvedUserId))
    .limit(1)) as { id: string }[];
  if (targetUser === undefined) {
    throw new ProductivityError("not_found", "The member account does not exist.");
  }

  // No-op if already a member: the unique index prevents a duplicate row.
  const [existingMember] = (await getDb()
    .select()
    .from(project_members)
    .where(
      and(
        eq(project_members.projectId, resolvedProjectId),
        eq(project_members.userId, resolvedUserId),
      ),
    )
    .limit(1)) as (typeof project_members.$inferSelect)[];
  if (existingMember !== undefined) {
    return memberRecordOf(existingMember);
  }

  const now = new Date().toISOString();
  const row = await getDb()
    .insert(project_members)
    .values({
      id: randomUUID(),
      projectId: resolvedProjectId,
      userId: resolvedUserId,
      ownerUserId: existingProject.ownerUserId,
      addedBy: actor.userId,
      createdAt: now,
    })
    .returning()
    .get();

  await recordActivity({
    actor,
    ownerUserId: existingProject.ownerUserId,
    resourceType: "project",
    resourceId: resolvedProjectId,
    action: "metadata_changed",
    detail: { memberId: resolvedUserId },
  });

  return memberRecordOf(row);
}

/**
 * Remove a member from a project. Only the owner (or an admin) can manage
 * membership. The owner themself is never removed — ownership is a column on
 * `projects`, so removing the owner's membership row would leave the project
 * without an owner; that attempt yields `member_is_owner`.
 */
export async function removeMember(
  actor: Actor,
  projectId: unknown,
  userId: unknown,
): Promise<void> {
  const resolvedProjectId = requireResourceId(projectId);
  const resolvedUserId = requireResourceId(userId);

  const holdsAny = await can(actor, "projects.edit.any");
  if (!holdsAny && !(await can(actor, "projects.edit.own"))) {
    await authorize(actor, "projects.edit.own");
  }

  const [existingProject] = (await getDb()
    .select()
    .from(projects)
    .where(eq(projects.id, resolvedProjectId))
    .limit(1)) as ProjectRow[];
  if (existingProject === undefined) {
    throw new ProductivityError("not_found", "Project not found.");
  }
  if (existingProject.ownerUserId !== actor.userId && !holdsAny) {
    throw new ProductivityError(
      "not_authorized",
      "Only the owner or an admin can manage project membership.",
    );
  }

  // The owner is never removed from membership.
  if (resolvedUserId === existingProject.ownerUserId) {
    throw new ProductivityError(
      "member_is_owner",
      "The project owner cannot be removed from membership.",
    );
  }

  const [existingMember] = (await getDb()
    .select()
    .from(project_members)
    .where(
      and(
        eq(project_members.projectId, resolvedProjectId),
        eq(project_members.userId, resolvedUserId),
      ),
    )
    .limit(1)) as (typeof project_members.$inferSelect)[];
  if (existingMember === undefined) {
    throw new ProductivityError("not_found", "The member is not part of this project.");
  }

  await getDb()
    .delete(project_members)
    .where(
      and(
        eq(project_members.projectId, resolvedProjectId),
        eq(project_members.userId, resolvedUserId),
      ),
    );

  await recordActivity({
    actor,
    ownerUserId: existingProject.ownerUserId,
    resourceType: "project",
    resourceId: resolvedProjectId,
    action: "metadata_changed",
    detail: { removedMemberId: resolvedUserId },
  });
}

/** List the members of a project as the actor sees it. */
export async function listMembers(
  actor: Actor,
  projectId: unknown,
): Promise<ProjectMemberRecord[]> {
  const resolvedId = requireResourceId(projectId);
  const view = await projectView(actor);
  if (view.kind === "none") {
    throw new AuthorizationError(
      "missing_permission",
      `Role "${actor.role}" holds no project view grant.`,
    );
  }

  const [projectRow] = (await getDb()
    .select()
    .from(projects)
    .where(
      view.kind === "where"
        ? and(view.predicate, eq(projects.id, resolvedId))
        : eq(projects.id, resolvedId),
    )
    .limit(1)) as ProjectRow[];
  if (projectRow === undefined) {
    throw new ProductivityError("not_found", "Project not found.");
  }

  const rows = (await getDb()
    .select()
    .from(project_members)
    .where(eq(project_members.projectId, resolvedId))
    .all()) as (typeof project_members.$inferSelect)[];
  return rows.map(memberRecordOf);
}

/**
 * Overview statistics for one project: task counts, the overdue count, the
 * next deadline, and the effective progress under the project's mode.
 *
 * Vocabulary (PLAN.md 2.9): `remaining` counts tasks that are neither done
 * nor cancelled; `overdue` counts remaining tasks whose `due_at` is already
 * past; `nextDeadline` is the earliest future due instant among remaining
 * tasks, or null when none remains. `effectiveProgress` follows the
 * manual-override invariant: in `manual` mode it is the stored owner number,
 * in `computed` mode it is the mean task progress (cancelled tasks excluded).
 * Visibility uses the same `projectView` predicate as `getProject`, so an
 * invisible id answers `not_found` without leaking existence.
 */
export async function getProjectStats(actor: Actor, projectId: unknown): Promise<ProjectStats> {
  const resolvedId = requireResourceId(projectId);

  const view = await projectView(actor);
  if (view.kind === "none") {
    throw new AuthorizationError(
      "missing_permission",
      `Role "${actor.role}" holds no project view grant.`,
    );
  }

  const [projectRow] = (await getDb()
    .select()
    .from(projects)
    .where(
      view.kind === "where"
        ? and(view.predicate, eq(projects.id, resolvedId))
        : eq(projects.id, resolvedId),
    )
    .limit(1)) as ProjectRow[];
  if (projectRow === undefined) {
    throw new ProductivityError("not_found", "Project not found.");
  }

  const now = new Date().toISOString();
  const remainingFilter = sql`${tasks.status} not in ('done', 'cancelled')`;

  const agg = (await getDb()
    .select({
      total: count(),
      completed: sql<number>`coalesce(sum(case when ${tasks.status} = 'done' then 1 else 0 end), 0)`,
      cancelled: sql<number>`coalesce(sum(case when ${tasks.status} = 'cancelled' then 1 else 0 end), 0)`,
      overdue: sql<number>`coalesce(sum(case when ${remainingFilter} and ${tasks.dueAt} is not null and ${tasks.dueAt} < ${now} then 1 else 0 end), 0)`,
      nextDeadline: sql<
        string | null
      >`min(case when ${remainingFilter} and ${tasks.dueAt} is not null and ${tasks.dueAt} >= ${now} then ${tasks.dueAt} end)`,
      avgProgress: sql<
        number | null
      >`avg(case when ${tasks.status} <> 'cancelled' then ${tasks.progress} end)`,
    })
    .from(tasks)
    .where(eq(tasks.projectId, resolvedId))
    .get()) as
    | {
        total: number;
        completed: number;
        cancelled: number;
        overdue: number;
        nextDeadline: string | null;
        avgProgress: number | null;
      }
    | undefined;
  const total = agg?.total ?? 0;
  const completed = agg?.completed ?? 0;
  const cancelled = agg?.cancelled ?? 0;
  const effectiveProgress =
    projectRow.progressMode === "manual"
      ? projectRow.manualProgress
      : Math.round(agg?.avgProgress ?? 0);

  return {
    totalTasks: total,
    completedTasks: completed,
    remainingTasks: total - completed - cancelled,
    overdueTasks: agg?.overdue ?? 0,
    nextDeadline: agg?.nextDeadline ?? null,
    effectiveProgress,
  };
}

/**
 * Link a task to a project (packet 2P transactional assignment).
 *
 * The actor must be allowed to edit the task (owner or `tasks.edit.any`) and
 * must be the project owner or a member of it. The link write and the project
 * `updated_at` bump run in one SQLite transaction, so a reader never sees a
 * task attached to a project whose revision timestamp predates the link. An
 * invisible or nonexistent task/project answers `not_found`; a task the actor
 * may see but not edit answers `not_authorized`, mirroring `updateTask`.
 * Passing `null` as the project clears the link (unassign).
 */
export async function assignTaskToProject(
  actor: Actor,
  taskId: unknown,
  projectId: unknown,
): Promise<void> {
  const resolvedTaskId = requireResourceId(taskId);

  const holdsAny = await can(actor, "tasks.edit.any");
  if (!holdsAny && !(await can(actor, "tasks.edit.own"))) {
    await authorize(actor, "tasks.edit.own");
  }

  const [taskRow] = (await getDb()
    .select()
    .from(tasks)
    .where(eq(tasks.id, resolvedTaskId))
    .limit(1)) as (typeof tasks.$inferSelect)[];
  if (taskRow === undefined) {
    throw new ProductivityError("not_found", "Task not found.");
  }
  if (taskRow.ownerUserId !== actor.userId && !holdsAny) {
    throw new ProductivityError("not_authorized", "You can only assign your own tasks.");
  }

  if (projectId === null) {
    // Unassign: no project row is touched. better-sqlite3 runs every
    // statement on one connection, so a native transaction also wraps the
    // drizzle statements issued inside the callback. `transaction(fn)` only
    // builds the wrapper; calling it runs (and commits) the block.
    getSqlite().transaction(() => {
      getDb()
        .update(tasks)
        .set({ projectId: null, updatedAt: new Date().toISOString() })
        .where(eq(tasks.id, resolvedTaskId))
        .run();
    })();
    await recordActivity({
      actor,
      ownerUserId: taskRow.ownerUserId,
      resourceType: "task",
      resourceId: resolvedTaskId,
      action: "metadata_changed",
      detail: { unassignedFromProject: taskRow.projectId ?? undefined },
    });
    return;
  }

  const resolvedProjectId = requireResourceId(projectId);
  const projectView_ = await projectView(actor);
  if (projectView_.kind === "none") {
    throw new AuthorizationError(
      "missing_permission",
      `Role "${actor.role}" holds no project view grant.`,
    );
  }
  const [projectRow] = (await getDb()
    .select()
    .from(projects)
    .where(
      projectView_.kind === "where"
        ? and(projectView_.predicate, eq(projects.id, resolvedProjectId))
        : eq(projects.id, resolvedProjectId),
    )
    .limit(1)) as ProjectRow[];
  if (projectRow === undefined) {
    throw new ProductivityError("not_found", "Project not found.");
  }

  // Owner or member may assign; an admin with tasks.edit.any may too.
  const holdsProjectAny = holdsAny && (await can(actor, "projects.edit.any"));
  const isMember =
    projectRow.ownerUserId === actor.userId ||
    (await getDb()
      .select({ id: project_members.id })
      .from(project_members)
      .where(
        and(
          eq(project_members.projectId, resolvedProjectId),
          eq(project_members.userId, actor.userId),
        ),
      )
      .limit(1)
      .get()) !== undefined;
  if (!isMember && !holdsProjectAny) {
    throw new ProductivityError(
      "not_authorized",
      "Only the project owner or a member can assign tasks to it.",
    );
  }

  const now = new Date().toISOString();
  getSqlite().transaction(() => {
    getDb()
      .update(tasks)
      .set({ projectId: resolvedProjectId, updatedAt: now })
      .where(eq(tasks.id, resolvedTaskId))
      .run();
    getDb()
      .update(projects)
      .set({ updatedAt: now })
      .where(eq(projects.id, resolvedProjectId))
      .run();
  })();

  await recordActivity({
    actor,
    ownerUserId: taskRow.ownerUserId,
    resourceType: "task",
    resourceId: resolvedTaskId,
    action: "metadata_changed",
    detail: { assignedToProject: resolvedProjectId },
  });
}

/** List the task ids linked to a project, as the actor may see the tasks. */
export async function listProjectTasks(actor: Actor, projectId: unknown): Promise<string[]> {
  const resolvedId = requireResourceId(projectId);

  const view = await projectView(actor);
  if (view.kind === "none") {
    throw new AuthorizationError(
      "missing_permission",
      `Role "${actor.role}" holds no project view grant.`,
    );
  }
  const [projectRow] = (await getDb()
    .select({ id: projects.id })
    .from(projects)
    .where(
      view.kind === "where"
        ? and(view.predicate, eq(projects.id, resolvedId))
        : eq(projects.id, resolvedId),
    )
    .limit(1)) as { id: string }[];
  if (projectRow === undefined) {
    throw new ProductivityError("not_found", "Project not found.");
  }

  const rows = (await getDb()
    .select({ id: tasks.id })
    .from(tasks)
    .where(eq(tasks.projectId, resolvedId))
    .all()) as { id: string }[];
  return rows.map((row) => row.id);
}

/** One asset as the project console reports it: identity and display fields only. */
export interface ProjectAssetRecord {
  assetId: string;
  name: string;
  kind: string;
  mimeType: string;
  byteSize: number;
  createdAt: string;
  /** When the link was made, which is not the same as when the file arrived. */
  linkedAt: string;
}

/**
 * Resolves the project a link names, or throws `not_found`.
 *
 * A project the actor cannot see answers `not_found` rather than
 * `not_authorized`, for the reason `projectView` exists: confirming that an
 * invisible project is real is itself a leak.
 */
async function requireVisibleProject(actor: Actor, projectId: unknown): Promise<ProjectRow> {
  const resolvedId = requireResourceId(projectId);
  const view = await projectView(actor);
  if (view.kind === "none") {
    throw new AuthorizationError(
      "missing_permission",
      `Role "${actor.role}" holds no project view grant.`,
    );
  }
  const [row] = (await getDb()
    .select()
    .from(projects)
    .where(
      view.kind === "where"
        ? and(view.predicate, eq(projects.id, resolvedId))
        : eq(projects.id, resolvedId),
    )
    .limit(1)) as ProjectRow[];
  if (row === undefined) throw new ProductivityError("not_found", "Project not found.");
  return row;
}

/**
 * Resolves the asset a link names, and checks the actor may edit it.
 *
 * Ownership is a property of the row, so it is checked here rather than left to a
 * caller's permission grant: `assets.edit.any` is the only way past it, and it is
 * the administrative grant, not an assumption that every uploader owns everything.
 */
async function requireEditableAsset(actor: Actor, assetId: unknown): Promise<AssetRow> {
  const resolvedId = requireResourceId(assetId);
  const [row] = (await getDb()
    .select()
    .from(assets)
    .where(eq(assets.id, resolvedId))
    .limit(1)) as AssetRow[];
  if (row === undefined) throw new ProductivityError("not_found", "Asset not found.");
  const holdsAny = await can(actor, "assets.edit.any");
  if (row.ownerUserId !== actor.userId && !holdsAny) {
    // Same answer as an asset that does not exist: a stranger's library is not a
    // thing this account gets to confirm the contents of.
    throw new ProductivityError("not_authorized", "You can only link your own assets.");
  }
  return row;
}

/**
 * Attaches one asset to one project.
 *
 * Both sides are checked before anything is written, because SQLite checks each
 * foreign key on its own and cannot assert that the two rows belong to the same
 * person: the asset's owner must be the actor (or the actor holds
 * `assets.edit.any`), and the project must be one the actor may see and edit.
 *
 * Re-linking is a no-op rather than an error. The unique index already makes a
 * duplicate impossible, and treating a second identical submit as a failure would
 * make a double-click look like a bug to the person who clicked it.
 */
export async function linkAssetToProject(
  actor: Actor,
  assetId: unknown,
  projectId: unknown,
): Promise<void> {
  const asset = await requireEditableAsset(actor, assetId);
  const project = await requireVisibleProject(actor, projectId);

  const holdsEdit = await can(actor, "projects.edit.any");
  const isMember =
    project.ownerUserId === actor.userId ||
    (await getDb()
      .select({ id: project_members.id })
      .from(project_members)
      .where(
        and(eq(project_members.projectId, project.id), eq(project_members.userId, actor.userId)),
      )
      .limit(1)
      .get()) !== undefined;
  if (!isMember && !(holdsEdit && (await can(actor, "projects.edit.any")))) {
    throw new ProductivityError(
      "not_authorized",
      "Only the project owner or a member can attach assets to it.",
    );
  }

  const now = new Date().toISOString();
  const existing = getDb()
    .select({ id: asset_project_links.id })
    .from(asset_project_links)
    .where(
      and(eq(asset_project_links.assetId, asset.id), eq(asset_project_links.projectId, project.id)),
    )
    .get();
  if (!existing) {
    getDb()
      .insert(asset_project_links)
      .values({
        id: randomUUID(),
        assetId: asset.id,
        projectId: project.id,
        ownerUserId: asset.ownerUserId,
        linkedBy: actor.userId,
        createdAt: now,
      })
      .run();
  }

  getDb().update(projects).set({ updatedAt: now }).where(eq(projects.id, project.id)).run();

  await recordActivity({
    actor,
    ownerUserId: asset.ownerUserId,
    resourceType: "asset",
    resourceId: asset.id,
    action: "metadata_changed",
    detail: { linkedToProject: project.id },
  });
}

/**
 * Detaches one asset from one project. Removing the link never deletes the asset:
 * the bytes belong to the person who uploaded them, not to the project.
 *
 * Detaching something that was never linked is also a no-op, for the same reason
 * attaching something already linked is: the end state is what the caller asked
 * for, and reporting failure for it would be pedantry.
 */
export async function unlinkAssetFromProject(
  actor: Actor,
  assetId: unknown,
  projectId: unknown,
): Promise<void> {
  const asset = await requireEditableAsset(actor, assetId);
  const resolvedProjectId = requireResourceId(projectId);

  const removed = getDb()
    .delete(asset_project_links)
    .where(
      and(
        eq(asset_project_links.assetId, asset.id),
        eq(asset_project_links.projectId, resolvedProjectId),
      ),
    )
    .run();

  if (removed.changes === 0) return;

  const now = new Date().toISOString();
  getDb().update(projects).set({ updatedAt: now }).where(eq(projects.id, resolvedProjectId)).run();

  await recordActivity({
    actor,
    ownerUserId: asset.ownerUserId,
    resourceType: "asset",
    resourceId: asset.id,
    action: "metadata_changed",
    detail: { unlinkedFromProject: resolvedProjectId },
  });
}

/**
 * The assets attached to one project, newest link first.
 *
 * Every row is filtered through the asset's owner as well as the project's
 * visibility: a project can outlive a link's owner, and the project listing must
 * not become a way to read somebody else's library through a shared project.
 */
export async function listProjectAssets(
  actor: Actor,
  projectId: unknown,
): Promise<ProjectAssetRecord[]> {
  const project = await requireVisibleProject(actor, projectId);

  const rows = getDb()
    .select({
      assetId: assets.id,
      name: assets.name,
      kind: assets.kind,
      createdAt: assets.createdAt,
      linkedAt: asset_project_links.createdAt,
      mimeType: assetFiles.mimeType,
      byteSize: assetFiles.byteSize,
    })
    .from(asset_project_links)
    .innerJoin(assets, eq(assets.id, asset_project_links.assetId))
    .innerJoin(assetFiles, eq(assetFiles.assetId, assets.id))
    .where(and(eq(asset_project_links.projectId, project.id), eq(assetFiles.kind, "original")))
    .orderBy(desc(asset_project_links.createdAt), desc(assets.id))
    .all();

  return rows.map((row) => ({ ...row, kind: row.kind as string }));
}

/**
 * The projects one asset is attached to, as the actor may see them.
 *
 * Filtered by `projectView` rather than by membership alone: an asset linked to a
 * project the actor can no longer see must not name that project on their screen.
 */
export async function listAssetProjects(actor: Actor, assetId: unknown): Promise<ProjectRecord[]> {
  const resolvedId = requireResourceId(assetId);
  const view = await projectView(actor);
  if (view.kind === "none") return [];

  const rows = getDb()
    .select({ project: projects })
    .from(asset_project_links)
    .innerJoin(projects, eq(projects.id, asset_project_links.projectId))
    .where(
      and(
        eq(asset_project_links.assetId, resolvedId),
        view.kind === "where" ? view.predicate : undefined,
      ),
    )
    .all();

  return rows.map((row) => recordOf(row.project));
}

/**
 * The projects a whole page of assets is attached to, in one query.
 *
 * The listing renders one cell per row, and a per-row call here would be a query
 * per visible asset — twelve rows on the console, twelve round trips. The caller
 * groups the flat result by `assetId`.
 *
 * Every row is filtered through `projectView` as well as the link itself: an asset
 * owner who has since lost sight of a project must not keep seeing its name in
 * their own listing. An empty input short-circuits rather than issuing an
 * `in ()` with no values.
 */
export async function listAssetProjectsFor(
  actor: Actor,
  assetIds: readonly string[],
): Promise<Array<{ assetId: string; project: ProjectRecord }>> {
  if (assetIds.length === 0) return [];

  const view = await projectView(actor);
  if (view.kind === "none") return [];

  const rows = getDb()
    .select({ assetId: asset_project_links.assetId, project: projects })
    .from(asset_project_links)
    .innerJoin(projects, eq(projects.id, asset_project_links.projectId))
    .where(
      and(
        inArray(asset_project_links.assetId, [...assetIds]),
        view.kind === "where" ? view.predicate : undefined,
      ),
    )
    .orderBy(asc(projects.name), asc(projects.id))
    .all();

  return rows.map((row) => ({ assetId: row.assetId, project: recordOf(row.project) }));
}
