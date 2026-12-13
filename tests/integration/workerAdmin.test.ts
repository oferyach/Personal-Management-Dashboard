import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { getSqlite } from "@/db/client";
import { seedRbac } from "@/db/seed/rbac";
import { claimJob, enqueueJob, failJob, retryJob } from "@/lib/jobs";
import { can, type Actor } from "@/lib/rbac";
import { ensureSchedules } from "@/lib/worker";
import { readWorkerAdminSnapshot, sanitizeDiagnostic } from "@/lib/workerAdmin";
import { closeTestDatabases, resetTestDatabase } from "../helpers/testDb";

/**
 * Phase 3I — worker administration.
 *
 * Covers the packet's four test obligations: RBAC (who may view/manage the
 * queue), sanitized errors (diagnostics never carry a secret), the retry
 * transition (failed -> queued, attempts reset), and the stale worker display
 * (derived from the lock row, not from a meta key).
 */

const SCOPE = "worker-admin-integration";

/** Long enough to trip the embedded-secret thresholds in `redactEmbedded`. */
const SECRET_BLOB = "***" + "a1B2".repeat(12);
const SECRET_JWT = ["AbCdEfGh".repeat(3), "IjKxMnQw".repeat(4), "RzStUvWx".repeat(3)].join(".");

const actorOf = (role: Actor["role"]): Actor => ({
  userId: "u-" + role,
  role,
  twoFactorEnabled: true,
  sessionFresh: true,
});

describe("worker administration (3I)", () => {
  beforeAll(() => {
    resetTestDatabase(SCOPE);
    seedRbac();
  });

  afterAll(() => {
    closeTestDatabases();
  });

  it("grants queue administration to the privileged roles only", async () => {
    expect(await can(actorOf("super_admin"), "system.jobs.view")).toBe(true);
    expect(await can(actorOf("super_admin"), "system.jobs.manage")).toBe(true);
    expect(await can(actorOf("admin"), "system.jobs.view")).toBe(true);
    expect(await can(actorOf("admin"), "system.jobs.manage")).toBe(true);
    expect(await can(actorOf("user"), "system.jobs.view")).toBe(false);
    expect(await can(actorOf("user"), "system.jobs.manage")).toBe(false);
    expect(await can(actorOf("read_only"), "system.jobs.view")).toBe(false);
    expect(await can(actorOf("read_only"), "system.jobs.manage")).toBe(false);
  });

  it("sanitizes embedded secrets out of diagnostic text", () => {
    expect(sanitizeDiagnostic(null)).toBeNull();
    expect(sanitizeDiagnostic("connection timed out")).toBe("connection timed out");

    const withBlob = sanitizeDiagnostic("SMTP 535 auth failed: " + SECRET_BLOB);
    expect(withBlob).not.toContain(SECRET_BLOB);
    expect(withBlob).toContain("[redacted]");

    const withJwt = sanitizeDiagnostic("upstream echoed " + SECRET_JWT);
    expect(withJwt).not.toContain("AbCdEfGh");
    expect(withJwt).toContain("[redacted]");

    const long = sanitizeDiagnostic("connection timed out; upstream unreachable. ".repeat(20)) ?? "";
    expect(long).toHaveLength(501);
    expect(long.endsWith("…")).toBe(true);
  });

  it("re-queues a permanently failed job through the manual retry", () => {
    const enqueued = enqueueJob({
      type: "reminder.deliver",
      payload: { reminderId: "reminder-1", recipient: "someone@example.com" },
      dedupeKey: "retry-transition-" + Date.now(),
      maxAttempts: 1,
    });
    expect(enqueued.created).toBe(true);

    const claimed = claimJob("test-worker");
    expect(claimed?.id).toBe(enqueued.id);

    const outcome = failJob(enqueued.id, "test-worker", "delivery failed: " + SECRET_BLOB);
    expect(outcome.state).toBe("failed");
    expect(outcome.willRetry).toBe(false);

    const rowOf = (id: string) =>
      getSqlite()
        .prepare("SELECT state, attempts, last_error FROM jobs WHERE id = ?")
        .get(id) as { state: string; attempts: number; last_error: string | null };

    let row = rowOf(enqueued.id);
    expect(row.state).toBe("failed");
    expect(row.attempts).toBe(1);

    expect(retryJob(enqueued.id)).toBe(true);
    row = rowOf(enqueued.id);
    expect(row.state).toBe("queued");
    expect(row.attempts).toBe(0);
    expect(row.last_error).toBeNull();

    // A second retry is a no-op: the job is no longer in a failed state.
    expect(retryJob(enqueued.id)).toBe(false);
    expect(rowOf(enqueued.id).state).toBe("queued");
  });

  it("exposes sanitized failures, schedules and worker state without payloads", () => {
    ensureSchedules();

    // A failed job whose stored error and payload both carry sensitive text.
    // `failJob` stores the error as-is, so this is exactly what the read model
    // has to protect against.
    const jobId = randomUUID();
    const nowIso = new Date().toISOString();
    getSqlite()
      .prepare(
        `INSERT INTO jobs (id, type, state, payload, attempts, max_attempts, run_after, last_error, created_at, updated_at)
         VALUES (?, 'reminder.deliver', 'failed', ?, 1, 1, ?, ?, ?, ?)`,
      )
      .run(
        jobId,
        JSON.stringify({ reminderId: "secret-recipient-77", recipient: "someone@example.com" }),
        nowIso,
        "delivery failed: " + SECRET_BLOB,
        nowIso,
        nowIso,
      );

    const snapshot = readWorkerAdminSnapshot();

    expect(snapshot.schedules.map((schedule) => schedule.name)).toContain("reminder.plan");
    expect(snapshot.stats.failed).toBeGreaterThanOrEqual(1);

    const failedRow = snapshot.jobs.find((job) => job.id === jobId);
    expect(failedRow).toBeDefined();
    expect(failedRow?.lastError).not.toContain(SECRET_BLOB);
    expect(failedRow?.lastError).toContain("[redacted]");

    // Nothing sensitive crosses the boundary: no payload content, no secret.
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain("secret-recipient-77");
    expect(serialized).not.toContain(SECRET_BLOB);

    // The test environment configures no SMTP settings at all.
    expect(snapshot.smtp.source).toBe("none");
    expect(snapshot.smtp.settings).toBeNull();
  });

  it("derives the worker card from the lock row: online, stale and absent", () => {
    const sqlite = getSqlite();
    const setLock = (heartbeatAt: string, pid = 4242) =>
      sqlite
        .prepare(
          `INSERT INTO worker_locks (id, worker_id, heartbeat_at, started_at, pid)
           VALUES ('default', 'test-worker', ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET heartbeat_at = excluded.heartbeat_at, pid = excluded.pid`,
        )
        .run(heartbeatAt, new Date().toISOString(), pid);
    const clearLock = () => sqlite.prepare("DELETE FROM worker_locks WHERE id = 'default'").run();

    try {
      clearLock();
      let worker = readWorkerAdminSnapshot().worker;
      expect(worker.alive).toBe(false);
      expect(worker.heartbeatAt).toBeNull();
      expect(worker.heartbeatAgeSeconds).toBeNull();

      setLock(new Date().toISOString());
      worker = readWorkerAdminSnapshot().worker;
      expect(worker.alive).toBe(true);
      expect(worker.workerId).toBe("test-worker");
      expect(worker.heartbeatAgeSeconds).toBeLessThanOrEqual(2);

      setLock(new Date(Date.now() - 10 * 60 * 1000).toISOString());
      worker = readWorkerAdminSnapshot().worker;
      expect(worker.alive).toBe(false);
      expect(worker.heartbeatAt).not.toBeNull();
      expect((worker.heartbeatAgeSeconds ?? 0)).toBeGreaterThan(30);
    } finally {
      clearLock();
    }
  });
});
