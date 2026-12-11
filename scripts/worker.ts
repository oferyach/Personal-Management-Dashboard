import { randomUUID } from "node:crypto";

import { closeDatabase } from "@/db/client";
import { runMigrations } from "@/db/migrate";
import { getConfig, getEnvWarnings } from "@/lib/env";
import { configureLogging, getLogger, logStartupWarnings } from "@/lib/log";
import { HEARTBEAT_INTERVAL_MS, acquireLock, heartbeat, startWorker } from "@/lib/worker";

/**
 * The standalone worker process (3C).
 *
 *   npm run worker          foreground, Ctrl-C to drain and exit
 *
 * Migrations run first: a worker started against a database without the job tables
 * would fail on its first claim, and that failure would look like a bug in the
 * queue rather than a deployment that skipped a step.
 *
 * Shutdown is the interesting part. SIGTERM stops the loop *between* jobs, so a job
 * already running is left to finish and its lease expires naturally if the process
 * does not survive. Queued work is untouched — it is rows in SQLite, not memory —
 * which is the whole reason the queue exists.
 */

const env = getConfig();
configureLogging({ level: env.logLevel === "silent" ? "info" : env.logLevel });
const log = getLogger("worker");

const workerId = `worker:${process.pid}:${randomUUID().slice(0, 8)}`;

function main(): void {
  logStartupWarnings(getEnvWarnings(), "worker");

  const migrations = runMigrations();
  if (!migrations.ok) {
    log.error("migrations could not run; worker will not start", { folder: migrations.folder });
    process.exitCode = 1;
    return;
  }

  if (!acquireLock(workerId)) {
    // Two workers would double-process the queue, so refusing to start is the only
    // safe answer. The operator sees it here and in the admin view.
    log.error("another worker holds the lock; refusing to start");
    process.exitCode = 1;
    return;
  }

  const handle = startWorker(workerId);
  log.info("worker started", { workerId, pid: process.pid });

  const heartbeatTimer = setInterval(() => {
    if (!heartbeat(workerId)) log.warn("worker lost the lock; stopping");
  }, HEARTBEAT_INTERVAL_MS);

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info("worker draining", { signal });
    handle.stop();
    clearInterval(heartbeatTimer);
    // The loop has stopped claiming new work, so closing the database here is a
    // drain rather than an interruption of anything in flight.
    closeDatabase();
    log.info("worker stopped", { processed: handle.status().processed });
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main();
