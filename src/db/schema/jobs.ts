/**
 * Persistent background work (Phase 3A).
 *
 * Three tables, and the division between them is the whole design:
 *
 * | Table      | One row per                                                       |
 * | ---------- | ----------------------------------------------------------------- |
 * | `jobs`     | unit of work that must happen, and its current state               |
 * | `job_runs` | one attempt at that work — the history, never overwritten          |
 * | `schedules`| a recurring trigger that produces jobs                              |
 *
 * Keeping the attempt history in `job_runs` rather than a counter on `jobs` is
 * what makes "why did this fail four times" answerable. `jobs.attempts` is the
 * number the claim engine reads; the rows are the evidence.
 *
 * Why not in-memory timers: `README.md` §11 says plainly "Do not rely
 * exclusively on in-memory timers", and the requirement is that a reminder
 * survives a restart. A row in SQLite does; a `setTimeout` does not.
 *
 * Timestamps are ISO-8601 UTC strings, matching the rest of the schema. `fire_at`
 * values are computed in the reminder service from the reader's timezone, and the
 * UTC instant is what is stored — see `src/lib/reminders.ts`.
 */
import { sql } from "drizzle-orm";
import { check, index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

import { users } from "./auth";

/**
 * Job states. The transition table lives in `src/lib/jobs.ts`; the CHECK here is
 * only the vocabulary, not the policy.
 *
 * - `queued` — waiting to be claimed.
 * - `running` — claimed by a worker, which holds a lease.
 * - `succeeded` / `failed` — terminal. `failed` with attempts left is re-queued by
 *   the backoff, so it is not always final.
 * - `cancelled` — terminal, and deliberate: editing an event cancels its pending
 *   reminders rather than sending a stale one.
 */
export const JOB_STATES = ["queued", "running", "succeeded", "failed", "cancelled"] as const;
export type JobState = (typeof JOB_STATES)[number];

/** Job types the worker knows how to run. A queued row with an unknown type is a bug. */
export const JOB_TYPES = ["reminder.deliver", "reminder.plan", "reminder.overdue_digest"] as const;
export type JobType = (typeof JOB_TYPES)[number];

/**
 * A unit of background work.
 *
 * `dedupe_key` is the idempotency mechanism the roadmap asks for: a unique index
 * over the keys of jobs that have not finished yet, so enqueueing the same reminder
 * twice is one row. The index is partial because a job that already succeeded must
 * not block a legitimate later run of the same kind.
 *
 * `payload` is bounded JSON. It must never carry a secret: the delivery pipeline
 * puts a reminder id and a recipient in it, and the admin view redacts it anyway.
 */
export const jobs = sqliteTable(
  "jobs",
  {
    id: text("id").primaryKey(),
    type: text("type").notNull(),
    state: text("state").notNull().default("queued"),
    /** Bounded JSON. See the class comment for what may and may not go in it. */
    payload: text("payload").notNull().default("{}"),
    /** Unique among unfinished jobs; NULL means "this job may repeat freely". */
    dedupeKey: text("dedupe_key"),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(5),
    /** Earliest instant the job may be claimed. Backoff pushes this forward. */
    runAfter: text("run_after").notNull(),
    /**
     * When a running job's lease expires. A worker that dies without finishing
     * leaves the row claimed, and this is what lets another worker take it back.
     */
    leaseExpiresAt: text("lease_expires_at"),
    /** Identity of the worker holding the lease, for the admin view and diagnostics. */
    lockedBy: text("locked_by"),
    /** Sanitized last error. Raw stack traces and credentials never reach here. */
    lastError: text("last_error"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    startedAt: text("started_at"),
    finishedAt: text("finished_at"),
  },
  (table) => [
    check(
      "jobs_state_chk",
      sql`${table.state} in ('queued','running','succeeded','failed','cancelled')`,
    ),
    check(
      "jobs_type_chk",
      sql`${table.type} in ('reminder.deliver','reminder.plan','reminder.overdue_digest')`,
    ),
    check("jobs_attempts_chk", sql`${table.attempts} >= 0 AND ${table.maxAttempts} >= 1`),
    // The due scan selects queued jobs by time, so this is the hot index.
    index("jobs_due_idx").on(table.state, table.runAfter),
    // Dedupe is per type: two different job kinds may legitimately share a key.
    uniqueIndex("jobs_dedupe_unique")
      .on(table.type, table.dedupeKey)
      .where(sql`${table.dedupeKey} is not null AND ${table.state} in ('queued','running')`),
  ],
);

/**
 * One attempt at one job.
 *
 * Append-only. `jobs.attempts` counts, this table explains — including how long
 * each attempt took and what it recorded before it failed. Rows are written inside
 * the claim transaction so a crashed worker cannot leave an attempt that never
 * started.
 */
export const job_runs = sqliteTable(
  "job_runs",
  {
    id: text("id").primaryKey(),
    jobId: text("job_id")
      .notNull()
      .references(() => jobs.id, { onDelete: "cascade" }),
    /** 1-based attempt number, matching `jobs.attempts` at the time of the run. */
    attempt: integer("attempt").notNull(),
    state: text("state").notNull(),
    /** Which worker process claimed it, for the single-instance diagnostics. */
    workerId: text("worker_id"),
    error: text("error"),
    startedAt: text("started_at").notNull(),
    finishedAt: text("finished_at"),
  },
  (table) => [
    check(
      "job_runs_state_chk",
      sql`${table.state} in ('running','succeeded','failed','abandoned')`,
    ),
    uniqueIndex("job_runs_job_attempt_unique").on(table.jobId, table.attempt),
    index("job_runs_job_idx").on(table.jobId, table.startedAt),
  ],
);

/**
 * A recurring trigger.
 *
 * A schedule does not do work; it *enqueues* work. The row records when the next
 * tick is due and which worker last took it, so two schedulers cannot both fire:
 * the claim on `next_run_at` is the same `BEGIN IMMEDIATE` pattern the job claim
 * uses.
 */
export const schedules = sqliteTable(
  "schedules",
  {
    id: text("id").primaryKey(),
    /** Stable name, not a label: `reminder.plan`, `reminder.overdue_digest`. */
    name: text("name").notNull(),
    jobType: text("job_type").notNull(),
    /** Interval in seconds between ticks. */
    intervalSeconds: integer("interval_seconds").notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    nextRunAt: text("next_run_at").notNull(),
    lastRunAt: text("last_run_at"),
    lastError: text("last_error"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    check(
      "schedules_type_chk",
      sql`${table.jobType} in ('reminder.plan','reminder.overdue_digest')`,
    ),
    check("schedules_interval_chk", sql`${table.intervalSeconds} >= 1`),
    uniqueIndex("schedules_name_unique").on(table.name),
    index("schedules_due_idx").on(table.enabled, table.nextRunAt),
  ],
);

/**
 * The worker's single-instance guard (3C).
 *
 * One row, always. A worker takes it by comparing the heartbeat; a second worker
 * finding a fresh heartbeat refuses to start rather than double-processing every
 * queue. SQLite has no advisory locks that outlive a connection, which is why this
 * is a row and not a lock file.
 */
export const worker_locks = sqliteTable(
  "worker_locks",
  {
    id: text("id").primaryKey(),
    workerId: text("worker_id").notNull(),
    /** ISO instant; a heartbeat older than the TTL means the holder is gone. */
    heartbeatAt: text("heartbeat_at").notNull(),
    startedAt: text("started_at").notNull(),
    pid: integer("pid"),
  },
  (table) => [check("worker_locks_singleton_chk", sql`${table.id} = 'default'`)],
);

/** What a reminder is about. Mirrors `activity_log`'s vocabulary minus tags. */
export const REMINDER_SUBJECTS = ["event", "task", "project"] as const;
export type ReminderSubject = (typeof REMINDER_SUBJECTS)[number];

/**
 * One reminder that has to fire, with its instant already computed.
 *
 * `occurrence_key` distinguishes the ten Tuesday instances of a recurring event:
 * without it, editing one occurrence would cancel the whole series. It is NULL for
 * a one-time item.
 *
 * `status` transitions: `pending` → `sent`, or → `cancelled` when the item is
 * edited or deleted, or → `failed` when delivery is permanently broken. The
 * terminal states are terminal so a re-plan cannot resurrect a cancelled reminder.
 */
export const reminder_schedules = sqliteTable(
  "reminder_schedules",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    subjectType: text("subject_type").notNull(),
    /** Polymorphic: the event, task or project the reminder is about. */
    subjectId: text("subject_id").notNull(),
    /** Occurrence identity for recurring events; NULL for one-time items. */
    occurrenceKey: text("occurrence_key"),
    /** The UTC instant to fire. Computed from the user's timezone by the planner. */
    fireAt: text("fire_at").notNull(),
    /** Minutes before the item that produced this row; negative values are "after". */
    offsetMinutes: integer("offset_minutes").notNull(),
    status: text("status").notNull().default("pending"),
    /** Set once the delivery job has been enqueued, so a re-plan cannot double it. */
    jobId: text("job_id"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    sentAt: text("sent_at"),
    cancelledAt: text("cancelled_at"),
  },
  (table) => [
    check("reminder_subject_chk", sql`${table.subjectType} in ('event','task','project')`),
    check("reminder_status_chk", sql`${table.status} in ('pending','sent','cancelled','failed')`),
    check(
      "reminder_offset_chk",
      sql`${table.offsetMinutes} >= -10080 AND ${table.offsetMinutes} <= 10080`,
    ),
    // The due scan reads pending reminders by time; the planner deletes and
    // re-inserts per (user, subject, occurrence), which the second index serves.
    index("reminder_due_idx").on(table.status, table.fireAt),
    index("reminder_subject_idx").on(table.userId, table.subjectType, table.subjectId),
    // A reminder for one occurrence at one offset exists once. This is what makes
    // "re-plan on edit" safe to run twice.
    uniqueIndex("reminder_unique_pending")
      .on(
        table.subjectType,
        table.subjectId,
        table.occurrenceKey,
        table.offsetMinutes,
        table.fireAt,
      )
      .where(sql`${table.status} in ('pending','sent')`),
  ],
);
