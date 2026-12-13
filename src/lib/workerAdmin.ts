import "server-only";

import { desc, eq } from "drizzle-orm";

import { getDb } from "@/db/client";
import { job_runs, jobs, schedules } from "@/db/schema";
import { jobQueueStats, type JobQueueStats } from "@/lib/jobs";
import { redact, redactEmbedded } from "@/lib/redact";
import {
  describeSource,
  readSmtpSettings,
  type SmtpSettings,
  type SmtpSource,
} from "@/lib/smtpSettings";
import { workerLockState } from "@/lib/worker";

/**
 * Read model for the worker administration view (Phase 3I).
 *
 * The page this feeds must never show a secret or a private message body, so
 * the rules live here, at the one place that reads the tables:
 *  - Job payloads are not selected at all. A reminder job's payload names its
 *    recipient; the admin view has no use for it — the dedupe key already
 *    carries the subject's identity.
 *  - Diagnostic text (`jobs.last_error`, `job_runs.error`, `schedules.last_error`)
 *    passes through `sanitizeDiagnostic` on the way out, so even a failure that
 *    somehow carried a credential cannot reach the screen.
 *  - SMTP state is reported as facts (source, host, whether a password is
 *    stored), never as the secret itself.
 */

/** How many recent jobs and attempts the view lists. Bounded, so the page stays light. */
export const RECENT_JOBS_LIMIT = 25;
export const RECENT_RUNS_LIMIT = 10;

/** Diagnostics are capped the same way `failJob` caps the error it stores. */
const MAX_DIAGNOSTIC_CHARS = 500;

/**
 * One diagnostic string for the admin view: anything credential-shaped is
 * redacted — whether the whole string is a secret or a secret is embedded in
 * it — and the length is capped. A plain failure ("connection timed out")
 * passes through untouched.
 */
export function sanitizeDiagnostic(value: string | null): string | null {
  if (value === null) return null;
  let text = redactEmbedded(redact(value));
  if (text.length > MAX_DIAGNOSTIC_CHARS) {
    text = `${text.slice(0, MAX_DIAGNOSTIC_CHARS)}…`;
  }
  return text;
}

export interface JobAdminRow {
  id: string;
  type: string;
  state: string;
  attempts: number;
  maxAttempts: number;
  runAfter: string;
  updatedAt: string;
  dedupeKey: string | null;
  /** Sanitized. */
  lastError: string | null;
}

export interface RunAdminRow {
  id: string;
  jobId: string;
  jobType: string;
  attempt: number;
  state: string;
  workerId: string | null;
  /** Sanitized. */
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface ScheduleAdminRow {
  id: string;
  name: string;
  jobType: string;
  intervalSeconds: number;
  enabled: boolean;
  nextRunAt: string;
  lastRunAt: string | null;
  /** Sanitized. */
  lastError: string | null;
}

export interface WorkerAdminSnapshot {
  stats: JobQueueStats;
  worker: ReturnType<typeof workerLockState> & { heartbeatAgeSeconds: number | null };
  schedules: ScheduleAdminRow[];
  jobs: JobAdminRow[];
  runs: RunAdminRow[];
  smtp: { source: SmtpSource; settings: SmtpSettings | null };
}

export function readWorkerAdminSnapshot(now = new Date()): WorkerAdminSnapshot {
  const db = getDb();

  const jobRows = db
    .select({
      id: jobs.id,
      type: jobs.type,
      state: jobs.state,
      attempts: jobs.attempts,
      maxAttempts: jobs.maxAttempts,
      runAfter: jobs.runAfter,
      updatedAt: jobs.updatedAt,
      dedupeKey: jobs.dedupeKey,
      lastError: jobs.lastError,
    })
    .from(jobs)
    .orderBy(desc(jobs.updatedAt))
    .limit(RECENT_JOBS_LIMIT)
    .all();

  const runRows = db
    .select({
      id: job_runs.id,
      jobId: job_runs.jobId,
      jobType: jobs.type,
      attempt: job_runs.attempt,
      state: job_runs.state,
      workerId: job_runs.workerId,
      error: job_runs.error,
      startedAt: job_runs.startedAt,
      finishedAt: job_runs.finishedAt,
    })
    .from(job_runs)
    .innerJoin(jobs, eq(job_runs.jobId, jobs.id))
    .orderBy(desc(job_runs.startedAt))
    .limit(RECENT_RUNS_LIMIT)
    .all();

  const scheduleRows = db
    .select({
      id: schedules.id,
      name: schedules.name,
      jobType: schedules.jobType,
      intervalSeconds: schedules.intervalSeconds,
      enabled: schedules.enabled,
      nextRunAt: schedules.nextRunAt,
      lastRunAt: schedules.lastRunAt,
      lastError: schedules.lastError,
    })
    .from(schedules)
    .orderBy(schedules.name)
    .all();

  const worker = workerLockState(now);
  let heartbeatAgeSeconds: number | null = null;
  if (worker.heartbeatAt !== null) {
    const at = Date.parse(worker.heartbeatAt);
    if (!Number.isNaN(at)) {
      heartbeatAgeSeconds = Math.max(0, Math.round((now.getTime() - at) / 1000));
    }
  }

  return {
    stats: jobQueueStats(now),
    worker: { ...worker, heartbeatAgeSeconds },
    schedules: scheduleRows.map((row) => ({
      ...row,
      lastError: sanitizeDiagnostic(row.lastError),
    })),
    jobs: jobRows.map((row) => ({ ...row, lastError: sanitizeDiagnostic(row.lastError) })),
    runs: runRows.map((row) => ({ ...row, error: sanitizeDiagnostic(row.error) })),
    smtp: { source: describeSource(), settings: readSmtpSettings() },
  };
}
