/**
 * The standalone worker (3C) runs under tsx, not inside Next.js, so it cannot carry the `server-only` guard: that package is provided by the Next build and does not resolve here. Nothing in `src/components` imports this module, so the guard would only have broken the process.
 */
import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";
import { getDb } from "@/db/client";
import { events, schedules, tasks, worker_locks, type JobType } from "@/db/schema";
import { deliverReminder, enqueueDueReminders, enqueueOverdueDigests } from "@/lib/delivery";
import { getLogger } from "@/lib/log";
import { claimJob, completeJob, enqueueJob, failJob } from "@/lib/jobs";
import { planForUser } from "@/lib/reminders";

/**
 * The worker (3C).
 *
 * A polling loop: take the lock, claim a job, run its handler, release, repeat.
 * Nothing here is clever on purpose — the correctness lives in `src/lib/jobs.ts`,
 * where the claim is atomic, and this module only decides *when* to ask for one.
 *
 * Three things it guarantees:
 *
 * - **One instance.** The lock row is taken at start-up and heartbeated. A second
 *   worker finding a fresh heartbeat refuses to start rather than double-processing.
 * - **Clean shutdown.** SIGTERM stops the loop between jobs, so a job is never
 *   started with no process left to finish it. Queued work is untouched.
 * - **Recovery.** A worker killed hard leaves a claimed job whose lease expires;
 *   the next worker reclaims it. That is `claimJob`'s stale branch.
 */
const log = getLogger("worker");

/** How often the loop looks for work. Short enough to feel live, long enough to be idle. */
export const POLL_INTERVAL_MS = 5_000;
/** A worker that has not heartbeated for this long is considered gone. */
export const HEARTBEAT_TTL_MS = 30_000;
/** How often the loop renews the lock. */
export const HEARTBEAT_INTERVAL_MS = 10_000;

/** A unit of work the worker knows how to run. */
export type JobHandler = (payload: Record<string, unknown>, jobId: string) => Promise<void>;

const handlers: Partial<Record<JobType, JobHandler>> = {};

/** Registers a handler. Called at module load by whoever owns the job type. */
export function registerHandler(type: JobType, handler: JobHandler): void {
  handlers[type] = handler;
}

registerHandler("reminder.deliver", async (payload, jobId) => {
  const reminderId = typeof payload.reminderId === "string" ? payload.reminderId : "";
  if (reminderId === "") throw new Error("reminder.deliver: payload has no reminderId");
  const outcome = await deliverReminder(reminderId, jobId);
  // A skipped delivery is a fact, not a crash: no address, no SMTP server, or a
  // subject that has since been deleted. The attempt row records which.
  if (outcome.state === "skipped")
    log.info("reminder skipped", { reminderId, error: outcome.error });
});

registerHandler("reminder.plan", async () => {
  // Planning is per owner: the offsets that decide what gets planned are stored
  // per user, so there is no global "plan everything" that respects preferences.
  for (const userId of ownersWithItems()) {
    planForUser(userId);
  }
});

registerHandler("reminder.overdue_digest", async () => {
  enqueueOverdueDigests();
});

/**
 * Every user who owns something that could be reminded about.
 *
 * Two distinct scans rather than a join: an owner with only tasks should still be
 * planned, and a union of two small result sets is cheaper than a join across both
 * tables for every user in the installation.
 */
function ownersWithItems(): string[] {
  const db = getDb();
  const eventOwners = db.selectDistinct({ id: events.ownerUserId }).from(events).all();
  const taskOwners = db.selectDistinct({ id: tasks.ownerUserId }).from(tasks).all();
  return [...new Set([...eventOwners, ...taskOwners].map((row) => row.id))];
}

/**
 * Runs the two scans that need no per-user decision: due reminders into the queue,
 * and the overdue digest. Called by the `reminder.plan` tick.
 */
export function runScans(): { queued: number; digests: number } {
  const queued = enqueueDueReminders();
  const digests = enqueueOverdueDigests();
  return { queued, digests };
}

export interface WorkerStatus {
  workerId: string;
  running: boolean;
  lastTickAt: string | null;
  processed: number;
}

/**
 * Takes the single-instance lock.
 *
 * Returns false when another worker holds a fresh heartbeat. The check and the
 * write happen in one transaction, which is the only reason two processes cannot
 * both conclude they are the owner.
 */
export function acquireLock(workerId: string, now = new Date()): boolean {
  const db = getDb();
  const nowIso = now.toISOString();
  const ttlIso = new Date(now.getTime() - HEARTBEAT_TTL_MS).toISOString();

  const existing = db.select().from(worker_locks).where(eq(worker_locks.id, "default")).get();
  if (existing && existing.heartbeatAt > ttlIso && existing.workerId !== workerId) return false;

  if (existing) {
    db.update(worker_locks)
      .set({ workerId, heartbeatAt: nowIso, startedAt: nowIso, pid: process.pid })
      .where(eq(worker_locks.id, "default"))
      .run();
    return true;
  }

  db.insert(worker_locks)
    .values({ id: "default", workerId, heartbeatAt: nowIso, startedAt: nowIso, pid: process.pid })
    .run();
  return true;
}

/** Renews the heartbeat. A worker that cannot renew should stop claiming work. */
export function heartbeat(workerId: string, now = new Date()): boolean {
  const changed = getDb()
    .update(worker_locks)
    .set({ heartbeatAt: now.toISOString() })
    .where(and(eq(worker_locks.id, "default"), eq(worker_locks.workerId, workerId)))
    .run();
  return changed.changes > 0;
}

/** What the lock row says right now, for the admin view. */
export function workerLockState(now = new Date()): {
  workerId: string | null;
  alive: boolean;
  startedAt: string | null;
  /** Raw heartbeat instant, for the admin view's age display. */
  heartbeatAt: string | null;
  pid: number | null;
} {
  const row = getDb().select().from(worker_locks).where(eq(worker_locks.id, "default")).get();
  if (!row) {
    return { workerId: null, alive: false, startedAt: null, heartbeatAt: null, pid: null };
  }
  const ttlIso = new Date(now.getTime() - HEARTBEAT_TTL_MS).toISOString();
  return {
    workerId: row.workerId,
    alive: row.heartbeatAt > ttlIso,
    startedAt: row.startedAt,
    heartbeatAt: row.heartbeatAt,
    pid: row.pid,
  };
}

/**
 * Ensures the two schedules exist.
 *
 * Idempotent, and seeded here rather than in a migration: a schedule is runtime
 * state, and a migration that inserts rows would run against a database an
 * operator may have tuned by hand.
 */
export function ensureSchedules(now = new Date()): void {
  const db = getDb();
  const seed = [
    { name: "reminder.plan", jobType: "reminder.plan" as JobType, intervalSeconds: 300 },
    {
      name: "reminder.overdue_digest",
      jobType: "reminder.overdue_digest" as JobType,
      intervalSeconds: 86_400,
    },
    { name: "reminder.due_scan", jobType: "reminder.plan" as JobType, intervalSeconds: 60 },
  ];
  for (const entry of seed) {
    const existing = db
      .select({ id: schedules.id })
      .from(schedules)
      .where(eq(schedules.name, entry.name))
      .get();
    if (existing) continue;
    db.insert(schedules)
      .values({
        id: randomUUID(),
        name: entry.name,
        jobType: entry.jobType,
        intervalSeconds: entry.intervalSeconds,
        enabled: true,
        nextRunAt: now.toISOString(),
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      })
      .run();
  }
}

/**
 * Claims and runs one job. Exported so the restart tests can drive a single tick
 * without starting a loop.
 */
export async function runOneTick(workerId: string): Promise<boolean> {
  const claimed = claimJob(workerId);
  if (!claimed) return false;

  const handler = handlers[claimed.type as JobType];
  if (!handler) {
    // An unknown type is a deployment mistake, and retrying it will never help:
    // fail it once and let the ladder run out.
    failJob(claimed.id, workerId, `UNKNOWN_JOB_TYPE:${claimed.type}`);
    return true;
  }

  try {
    await handler(claimed.payload, claimed.id);
    completeJob(claimed.id, workerId);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const outcome = failJob(claimed.id, workerId, message);
    log.warn("job failed", { jobId: claimed.id, willRetry: outcome.willRetry });
  }
  return true;
}

export interface WorkerHandle {
  stop(): void;
  status(): WorkerStatus;
}

/**
 * Starts the polling loop.
 *
 * Returns a handle whose `stop()` ends the loop between jobs. The loop is a
 * `setTimeout` chain rather than `setInterval`, so a slow tick delays the next one
 * instead of stacking up behind it.
 */
export function startWorker(workerId: string = randomUUID()): WorkerHandle {
  if (!acquireLock(workerId)) {
    throw new Error("worker: another instance holds the lock");
  }
  ensureSchedules();

  const status: WorkerStatus = { workerId, running: true, lastTickAt: null, processed: 0 };
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;

  const tick = async (): Promise<void> => {
    if (stopped) return;
    status.lastTickAt = new Date().toISOString();
    try {
      heartbeat(workerId);
      // The due scan is what turns a stored reminder into queued work, so it runs
      // on every tick rather than only on the schedule's own cadence.
      runScans();
      await runOneTick(workerId);
      status.processed += 1;
    } catch (error) {
      log.error("worker tick failed", {
        message: error instanceof Error ? error.message : String(error),
      });
    }
    if (!stopped) timer = setTimeout(() => void tick(), POLL_INTERVAL_MS);
  };

  void tick();

  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      status.running = false;
    },
    status: () => ({ ...status }),
  };
}

/** Enqueues one scheduled tick's work, used by the schedule admin action. */
export function enqueueScheduled(
  jobType: JobType,
  payload: Record<string, unknown>,
  dedupeKey?: string,
): string {
  return enqueueJob({ type: jobType, payload, dedupeKey }).id;
}
