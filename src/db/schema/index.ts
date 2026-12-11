import { accounts, rate_limit, sessions, two_factor, users, verifications } from "./auth";
import {
  audit_logs,
  permissions,
  resource_permissions,
  role_permissions,
  roles,
  user_preferences,
} from "./identity";
import { activity_log, tag_links, tags } from "./productivity";
import { asset_project_links, project_members, projects } from "./projects";
import { job_runs, jobs, reminder_schedules, schedules, worker_locks } from "./jobs";
import { email_delivery_attempts, notifications } from "./notifications";
import { event_participants, events } from "./events";
import {
  assetFiles,
  assetMetadataExtracted,
  assetMetadataProvider,
  assetSources,
  assets,
  collectionItems,
  collections,
} from "./assets";
import { systemMeta } from "./systemMeta";
import { task_notes, tasks } from "./tasks";

/**
 * Every table behind one object, because that is how `src/db/client.ts` configures
 * Drizzle (`drizzle(sqlite, { schema })`) and how `drizzle-kit` generates
 * migrations. Files are grouped by domain so a phase can add its own domain file
 * without touching the database client; this index is the single place that says
 * which tables exist.
 */
export const schema = {
  systemMeta,
  users,
  sessions,
  accounts,
  verifications,
  two_factor,
  rate_limit,
  roles,
  permissions,
  role_permissions,
  resource_permissions,
  user_preferences,
  audit_logs,
  events,
  event_participants,
  tags,
  tag_links,
  activity_log,
  tasks,
  task_notes,
  projects,
  project_members,
  asset_project_links,
  jobs,
  job_runs,
  schedules,
  worker_locks,
  reminder_schedules,
  notifications,
  email_delivery_attempts,
  assets,
  assetSources,
  assetFiles,
  assetMetadataExtracted,
  assetMetadataProvider,
  collections,
  collectionItems,
} as const;

export * from "./auth";
export * from "./identity";
export * from "./events";
export * from "./productivity";
export * from "./systemMeta";
export * from "./tasks";
export * from "./projects";
export * from "./assets";
export * from "./jobs";
export * from "./notifications";

export type Schema = typeof schema;
export type SystemMetaRow = typeof systemMeta.$inferSelect;
export type EventRow = typeof events.$inferSelect;
export type EventParticipantRow = typeof event_participants.$inferSelect;
export type TagRow = typeof tags.$inferSelect;
export type TagLinkRow = typeof tag_links.$inferSelect;
export type ActivityLogRow = typeof activity_log.$inferSelect;
export type TaskRow = typeof tasks.$inferSelect;
export type TaskNoteRow = typeof task_notes.$inferSelect;
export type ProjectRow = typeof projects.$inferSelect;
export type AssetProjectLinkRow = typeof asset_project_links.$inferSelect;
export type ProjectMemberRow = typeof project_members.$inferSelect;
export type AssetRow = typeof assets.$inferSelect;
export type AssetSourceRow = typeof assetSources.$inferSelect;
export type AssetFileRow = typeof assetFiles.$inferSelect;
export type AssetMetadataExtractedRow = typeof assetMetadataExtracted.$inferSelect;
export type AssetMetadataProviderRow = typeof assetMetadataProvider.$inferSelect;
export type CollectionRow = typeof collections.$inferSelect;
export type CollectionItemRow = typeof collectionItems.$inferSelect;
