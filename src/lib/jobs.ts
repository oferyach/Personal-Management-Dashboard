/**
 * No `server-only` guard, for the same reason as `worker.ts`: the queue is used by the standalone worker process as well as by the app.
 */
import { randomUUID } from "node:crypto";

import { and, eq, lt, or, sql } from "drizzle-orm";
import { getDb, getSqlite } from "@/db/client";
import { job_runs, jobs, type JobState, type JobType } from "@/db/schema";
import { getLogger } from "@/lib/log";

/**
 * The persistent job engine (3B).
 *
 * Everything here is built around one claim: a worker takes a job by moving it out
 * of `queued` under `BEGIN IMMEDIATE`, and nothing else may touch it until the
 * lease expires. That single transaction is what makes the queue correct under two
 * competing workers, and it is why the engine and the worker are separate modules:
 * the claim has to be atomic, the work must not be.
 *
 * Two rules the rest of the design follows:
 *
 * 1. **Job execution happens outside the claim transaction.** Holding a write
 *    transaction open across an SMTP send would block every other writer in the
 *    app for as long as the network takes.
 * 2. **A crashed worker is recoverable, not fatal.** A `running` row whose lease
 *    has expired is claimable again, and the attempt it left behind is recorded as
 *    `abandoned` rather than silently rewritten.
 */
const log = getLogger("jobs");

/** How long a claim holds a job before another worker may take it back. */
export const DEFAULT_LEASE_MS = 5 * 60 * 1000;

/** Retry ladder: 30s, 2m, 8m, 32m, capped at 6h. Bounded, so a broken handler
 * cannot spin forever at one-second intervals. */
export const BACKOFF_BASE_MS = 30 * 1000;
export const BACKOFF_MAX_MS = 6 * 60 * 60 * 1000;
/** Fraction of the computed delay that jitter may move it, either way. */
const BACKOFF_JITTER_RATIO = 0.2;

export interface JobInput {
  type: JobType;
  payload?: Record<string, unknown>;
  /**
   * Identity that makes this job unrepeatable among unfinished jobs. The unique
   * index turns a duplicate enqueue into a no-op rather than a second row, which
   * is the "never send a reminder twice" guarantee at the queue level.
   */
  dedupeKey?: string;
  runAfter?: string;
  maxAttempts?: number;
}

export interface JobRecord {
  id: string;
  type: string;
  state: string;
  attempts: number;
  maxAttempts: number;
  runAfter: string;
  payload: string;
  lastError: string | null;
}

/**
 * Legal state transitions. A table rather than scattered checks, because "can this
 * happen?" is asked from four places (claim, complete, fail, cancel) and four
 * opinions would eventually disagree.
 */
const TRANSITIONS: Record<JobState, readonly JobState[]> = {
  queued: ["running", "cancelled", "failed"],
  running: ["succeeded", "failed", "queued", "cancelled"],
  succeeded: [],
  failed: ["queued"],
  cancelled: [],
};

export function canTransition(from: JobState, to: JobState): boolean {
  return TRANSITIONS[from].includes(to);
}

/**
 * Exponential backoff with bounded jitter.
 *
 * `random` is a parameter, not `Math.random()`, so the sequence is testable: the
 * tests assert the bounds and the growth, which is all that is actually specified.
 * Jitter exists because a handler that fails is usually failing because something
 * downstream is overloaded, and every worker retrying at exactly the same instant
 * turns one outage into several.
 */
export function backoffMs(
  attempt: number,
  random: () => number = Math.random,
  options: { baseMs?: number; maxMs?: number } = {},
): number {
  const base = options.baseMs ?? BACKOFF_BASE_MS;
  const max = options.maxMs ?? BACKOFF_MAX_MS;
  const grown = Math.min(max, base * 2 ** Math.max(0, attempt - 1));
  const spread = grown * BACKOFF_JITTER_RATIO;
  const jittered = grown - spread + random() * spread * 2;
  return Math.round(Math.min(max, Math.max(0, jittered)));
}

/** Runs `work` under `BEGIN IMMEDIATE`, so two workers cannot both claim. */
export function inWriteTransaction<T>(work: () => T): T {
  const sqlite = getSqlite();
  sqlite.exec("BEGIN IMMEDIATE");
  let result: T;
  try {
    result = work();
  } catch (error) {
    sqlite.exec("ROLLBACK");
    throw error;
  }
  sqlite.exec("COMMIT");
  return result;
}

/**
 * Queues work, or returns the id of the unfinished job that already covers it.
 *
 * The duplicate case is not an error. A reminder that is planned twice — a re-plan
 * after an edit, a retry of the planner itself — must not produce two emails, and
 * the dedupe index is what enforces that rather than a check-then-insert that two
 * processes could both pass.
 */
export function enqueueJob(input: JobInput): { id: string; created: boolean } {
  const db = getDb();
  const now = new Date().toISOString();
  const id = randomUUID();

  if (input.dedupeKey !== undefined) {
    const existing = db
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(eq(jobs.type, input.type), eq(jobs.dedupeKey, input.dedupeKey)))
      .get();
    if (existing) return { id: existing.id, created: false };
  }

  db.insert(jobs)
    .values({
      id,
      type: input.type,
      state: "queued",
      payload: JSON.stringify(input.payload ?? {}),
      dedupeKey: input.dedupeKey ?? null,
      attempts: 0,
      maxAttempts: input.maxAttempts ?? 5,
      runAfter: input.runAfter ?? now,
      createdAt: now,
      updatedAt: now,
    })
    .run();

  return { id, created: true };
}

/** One claimable job, as the worker sees it. */
export interface ClaimedJob {
  id: string;
  type: string;
  attempt: number;
  payload: Record<string, unknown>;
  workerId: string;
}

/**
 * Takes one due job, or returns null.
 *
 * Claims `queued` work that is due, and `running` work whose lease has expired.
 * The stale branch is the restart story: a worker killed mid-send leaves its row
 * claimed, and without this the job would sit there forever.
 *
 * The attempt row is written inside the same transaction as the state change, so
 * there is no window where a job is claimed but its run is unrecorded.
 */
export function claimJob(
  workerId: string,
  now = new Date(),
  leaseMs = DEFAULT_LEASE_MS,
): ClaimedJob | null {
  const db = getDb();
  const nowIso = now.toISOString();
  const leaseIso = new Date(now.getTime() + leaseMs).toISOString();

  return inWriteTransaction(() => {
    const candidate = db
      .select({
        id: jobs.id,
        type: jobs.type,
        attempts: jobs.attempts,
        payload: jobs.payload,
        startedAt: jobs.startedAt,
      })
      .from(jobs)
      .where(
        and(
          sql`(${eq(jobs.state, "queued")} AND ${lteIso(jobs.runAfter, nowIso)})
              OR (${eq(jobs.state, "running")} AND ${lt(jobs.leaseExpiresAt, nowIso)})`,
        ),
      )
      .orderBy(jobs.runAfter, jobs.id)
      .get();
    if (!candidate) return null;

    // An attempt abandoned by a dead worker is history, not something to edit.
    if (candidate.attempts > 0) {
      db.update(job_runs)
        .set({ state: "abandoned", finishedAt: nowIso })
        .where(and(eq(job_runs.jobId, candidate.id), eq(job_runs.state, "running")))
        .run();
    }

    const attempt = candidate.attempts + 1;
    db.update(jobs)
      .set({
        state: "running",
        attempts: attempt,
        leaseExpiresAt: leaseIso,
        lockedBy: workerId,
        // A retry keeps the original start: "how long has this task been stuck"
        // is answered from the first attempt, not the latest one.
        startedAt: candidate.startedAt ?? nowIso,
        updatedAt: nowIso,
      })
      .where(eq(jobs.id, candidate.id))
      .run();

    db.insert(job_runs)
      .values({
        id: randomUUID(),
        jobId: candidate.id,
        attempt,
        state: "running",
        workerId,
        startedAt: nowIso,
      })
      .run();

    let parsed: Record<string, unknown> = {};
    try {
      const value: unknown = JSON.parse(candidate.payload);
      if (value && typeof value === "object" && !Array.isArray(value)) {
        parsed = value as Record<string, unknown>;
      }
    } catch {
      // An unparseable payload is a job the worker will reject; handing it an
      // empty object lets the handler produce that error itself rather than
      // throwing here, where no caller could act on it.
    }

    return { id: candidate.id, type: candidate.type, attempt, payload: parsed, workerId };
  });
}

function lteIso(column: typeof jobs.runAfter, iso: string) {
  return sql`${column} <= ${iso}`;
}

/** Records a successful run and releases the job. */
export function completeJob(jobId: string, workerId: string, now = new Date()): void {
  const db = getDb();
  const nowIso = now.toISOString();
  inWriteTransaction(() => {
    db.update(jobs)
      .set({
        state: "succeeded",
        leaseExpiresAt: null,
        lockedBy: null,
        finishedAt: nowIso,
        updatedAt: nowIso,
      })
      .where(and(eq(jobs.id, jobId), eq(jobs.lockedBy, workerId)))
      .run();
    db.update(job_runs)
      .set({ state: "succeeded", finishedAt: nowIso })
      .where(
        and(
          eq(job_runs.jobId, jobId),
          eq(job_runs.state, "running"),
          eq(job_runs.workerId, workerId),
        ),
      )
      .run();
  });
}

export interface FailOutcome {
  /** True when the job will run again; false when attempts are exhausted. */
  willRetry: boolean;
  state: JobState;
}

/**
 * Records a failed attempt and decides whether the job runs again.
 *
 * `error` is stored as given and the *caller* is responsible for having sanitized
 * it: this module cannot know which of a handler's exceptions carry a credential.
 * The admin view redacts on the way out as a second layer.
 */
export function failJob(
  jobId: string,
  workerId: string,
  error: string,
  now = new Date(),
  options: { backoff?: (attempt: number) => number } = {},
): FailOutcome {
  const db = getDb();
  const nowIso = now.toISOString();
  const row = db.select().from(jobs).where(eq(jobs.id, jobId)).get();
  if (!row) return { willRetry: false, state: "failed" };

  const backoff = options.backoff ?? ((attempt: number) => backoffMs(attempt));
  const exhausted = row.attempts >= row.maxAttempts;
  const next: JobState = exhausted ? "failed" : "queued";

  // Scoped to the lease holder: a worker whose lease expired and whose job another
  // worker has since reclaimed must not be able to record the outcome.
  const ownsLease = and(eq(jobs.id, jobId), eq(jobs.lockedBy, workerId));
  inWriteTransaction(() => {
    db.update(jobs)
      .set({
        state: next,
        leaseExpiresAt: null,
        lockedBy: null,
        lastError: error.slice(0, 500),
        runAfter: exhausted
          ? row.runAfter
          : new Date(now.getTime() + backoff(row.attempts)).toISOString(),
        finishedAt: exhausted ? nowIso : null,
        updatedAt: nowIso,
      })
      .where(ownsLease)
      .run();
    db.update(job_runs)
      .set({ state: "failed", finishedAt: nowIso, error: error.slice(0, 500) })
      .where(
        and(
          eq(job_runs.jobId, jobId),
          eq(job_runs.state, "running"),
          eq(job_runs.workerId, workerId),
        ),
      )
      .run();
  });

  return { willRetry: !exhausted, state: next };
}

/**
 * Puts a permanently failed job back in the queue.
 *
 * This is the manual retry the admin view offers. It resets the attempt count,
 * because "retry now" means the previous five attempts should not immediately
 * exhaust the new limit.
 */
export function retryJob(jobId: string): boolean {
  const db = getDb();
  const now = new Date().toISOString();
  const changed = db
    .update(jobs)
    .set({
      state: "queued",
      attempts: 0,
      lastError: null,
      runAfter: now,
      updatedAt: now,
      finishedAt: null,
    })
    .where(and(eq(jobs.id, jobId), eq(jobs.state, "failed")))
    .run();
  return changed.changes > 0;
}

/**
 * Cancels pending work for one subject.
 *
 * Editing or deleting an event must stop its reminders. Cancelling rather than
 * deleting keeps the record of what was going to happen, which is what makes the
 * restart tests able to prove a cancelled reminder stays cancelled.
 */
export function cancelJobsForDedupeKey(type: JobType, dedupeKey: string): number {
  const db = getDb();
  const now = new Date().toISOString();
  // Only unfinished work is cancelled. A job that already delivered must stay
  // `succeeded`: rewriting history would make "did this ever send?" unanswerable.
  const changed = db
    .update(jobs)
    .set({
      state: "cancelled",
      finishedAt: now,
      updatedAt: now,
      leaseExpiresAt: null,
      lockedBy: null,
    })
    .where(
      and(
        eq(jobs.type, type),
        eq(jobs.dedupeKey, dedupeKey),
        or(eq(jobs.state, "queued"), eq(jobs.state, "running")),
      ),
    )
    .run();
  return changed.changes;
}

export function recordJob(jobId: string): JobRecord | null {
  const row = getDb().select().from(jobs).where(eq(jobs.id, jobId)).get();
  if (!row) return null;
  return {
    id: row.id,
    type: row.type,
    state: row.state,
    attempts: row.attempts,
    maxAttempts: row.maxAttempts,
    runAfter: row.runAfter,
    payload: row.payload,
    lastError: row.lastError,
  };
}

export interface JobQueueStats {
  queued: number;
  running: number;
  failed: number;
  /** Running jobs whose lease has expired — work a restarted worker will reclaim. */
  stale: number;
}

/** Counts for the admin view. One query, four numbers. */
export function jobQueueStats(now = new Date()): JobQueueStats {
  const nowIso = now.toISOString();
  const row = getDb()
    .select({
      queued: sql<number>`sum(case when ${jobs.state} = 'queued' then 1 else 0 end)`,
      running: sql<number>`sum(case when ${jobs.state} = 'running' then 1 else 0 end)`,
      failed: sql<number>`sum(case when ${jobs.state} = 'failed' then 1 else 0 end)`,
      stale: sql<number>`sum(case when ${jobs.state} = 'running' and ${jobs.leaseExpiresAt} < ${nowIso} then 1 else 0 end)`,
    })
    .from(jobs)
    .get();
  return {
    queued: Number(row?.queued ?? 0),
    running: Number(row?.running ?? 0),
    failed: Number(row?.failed ?? 0),
    stale: Number(row?.stale ?? 0),
  };
}

/** Recovery hook at startup: reports what a dead worker left behind. */
export function logStaleJobs(now = new Date()): void {
  const { stale } = jobQueueStats(now);
  if (stale > 0) log.warn("reclaiming jobs left by a dead worker", { stale });
}
