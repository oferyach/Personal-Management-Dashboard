import { closeSync, constants, existsSync, openSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { closeDatabase } from "@/db/client";
import { runMigrations } from "@/db/migrate";
import { resetEnvCache } from "@/lib/env";

/**
 * Wait for a file to become deletable (Windows file handle release).
 * Tries to open the file for write — if the handle is still held, this throws.
 * Retries up to 10 times with 200ms gaps.
 */
function waitForFileRelease(filePath: string, maxRetries = 10): void {
  for (let i = 0; i < maxRetries; i++) {
    if (!existsSync(filePath)) return;
    try {
      const fd = openSync(filePath, constants.O_WRONLY);
      closeSync(fd);
      // Handle released — now delete
      rmSync(filePath, { force: true });
      return;
    } catch {
      // File still locked — wait and retry
      const start = Date.now();
      while (Date.now() - start < 200) {
        // busy wait
      }
    }
  }
  // Last resort: try to delete anyway (may work if handle was released between retries)
  try {
    rmSync(filePath, { force: true });
  } catch {
    // Give up — the file will be overwritten on next openDatabase()
  }
}

/**
 * Test databases are real SQLite files with production pragmas, in .test-tmp/,
 * so integration tests exercise the same code paths production uses.
 */

export const testTmpDir = resolve(process.cwd(), ".test-tmp");
export const migrationsFolder = resolve(process.cwd(), "drizzle");

export function testDatabasePath(scope: string): string {
  return resolve(testTmpDir, `${scope}-${process.pid}.db`);
}

/** @types/node marks some known env keys read-only, so assignment goes through a map. */
function setEnv(values: Record<string, string>): void {
  const target = process.env as Record<string, string | undefined>;
  for (const [key, value] of Object.entries(values)) target[key] = value;
}

export function configureTestEnv(scope: string): void {
  setEnv({
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    DATABASE_PATH: testDatabasePath(scope),
    APP_URL: "http://127.0.0.1:4000",
    // Fixed test secrets: deterministic, obviously non-production, never reused.
    SESSION_SECRET: "test-session-secret-00000000000000000000000",
    APP_ENCRYPTION_KEY: "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff",
  });
  resetEnvCache();
}

/**
 * Tests use the production migration path — including the RBAC seed — so a
 * schema/seed problem can never appear in only one of the two worlds.
 */
export function applyMigrations(): void {
  const result = runMigrations();
  if (!result.ok) {
    throw new Error(`test database migrations failed: ${result.folder}`);
  }
}

export function resetTestDatabase(scope: string): void {
  closeDatabase();
  // On Windows, SQLite files may stay locked briefly after close.
  // Use a retry loop to ensure the old file is gone before creating a new one.
  const dbPath = testDatabasePath(scope);
  waitForFileRelease(dbPath);
  waitForFileRelease(`${dbPath}-wal`);
  waitForFileRelease(`${dbPath}-shm`);
  configureTestEnv(scope);
  applyMigrations();
}

export function closeTestDatabases(): void {
  closeDatabase();
}

/**
 * Drizzle's SQLite statement handles throw synchronously when the statement
 * executes, so `expect(stmt.run()).rejects` never sees a rejection. Wrapping the
 * call defers execution into a real promise, letting `.rejects` do its job.
 */
export async function deferStatement(statement: () => unknown): Promise<unknown> {
  return Promise.resolve().then(statement);
}
