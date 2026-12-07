/**
 * Project tables (packet 2P): `projects` and `project_members`.
 *
 * Traceability: `README.md` §8 ("Each project should support: Name, Description,
 * Owner, Status, Start date, Target completion date, Progress, Associated tasks,
 * Assigned users, Activity history"), `docs/PLAN.md` §6 (2.9),
 * `docs/LOCAL_AI_ROADMAP.md` packet 2P.
 *
 * The manual-override invariant (defined here before implementation, per 2P):
 * a project's stored `manual_progress` is the owner's own number and is never
 * overwritten by the computed value; `progress_mode` decides which number the
 * overview reports — `manual` reports `manual_progress`, `computed` reports the
 * task-derived average. Changing the mode never rewrites the stored column.
 */
import { sql } from "drizzle-orm";
import { check, index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

import { users } from "./auth";

/**
 * Project statuses: `active`, `paused`, `completed`, `cancelled`. Four states
 * mirroring the task vocabulary's shape, kept distinct because a project's
 * status describes the whole effort, not one work item.
 */
export const PROJECT_STATUSES = ["active", "paused", "completed", "cancelled"] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];

/** Progress modes: `manual` (the owner's number) or `computed` (from tasks). */
export const PROJECT_PROGRESS_MODES = ["manual", "computed"] as const;
export type ProjectProgressMode = (typeof PROJECT_PROGRESS_MODES)[number];

/**
 * A project belongs to exactly one user (spec §13: ownership is a column on
 * every user-owned table). Name uniqueness is on the *normalized* name per
 * owner, so "Work" and "work" cannot become two names for one owner.
 */
export const projects = sqliteTable(
  "projects",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    nameNormalized: text("name_normalized").notNull(),
    description: text("description"),
    status: text("status").notNull().default("active"),
    /** ISO-8601 UTC instant; null = no start date recorded. */
    startAt: text("start_at"),
    /** Target completion date, same shape as `start_at`. */
    targetAt: text("target_at"),
    /** Progress mode: manual or computed. The mode never rewrites the column. */
    progressMode: text("progress_mode").notNull().default("manual"),
    /** 0-100 integer. The owner's own number, preserved under manual override. */
    manualProgress: integer("manual_progress").notNull().default(0),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("projects_owner_name_unique").on(table.ownerUserId, table.nameNormalized),
    index("projects_owner_status_idx").on(table.ownerUserId, table.status),
    index("projects_owner_target_idx").on(table.ownerUserId, table.targetAt),
    check("projects_status_chk", sql`"status" in ('active', 'paused', 'completed', 'cancelled')`),
    check("projects_progress_mode_chk", sql`"progress_mode" in ('manual', 'computed')`),
    check("projects_manual_progress_chk", sql`"manual_progress" between 0 and 100`),
    check("projects_name_chk", sql`length("name") between 1 and 200`),
    check("projects_description_chk", sql`"description" is null or length("description") <= 5000`),
  ],
);

/**
 * Membership: one row per (project, user). The unique index is the invariant —
 * a user is a member of a project at most once, so re-adding is a no-op rather
 * than a duplicate. `owner_user_id` is denormalized from the project so "my
 * projects" stays one indexed lookup instead of a join.
 */
export const project_members = sqliteTable(
  "project_members",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    addedBy: text("added_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("project_members_unique").on(table.projectId, table.userId),
    index("project_members_project_idx").on(table.projectId, table.userId),
    index("project_members_owner_idx").on(table.ownerUserId, table.projectId),
  ],
);
