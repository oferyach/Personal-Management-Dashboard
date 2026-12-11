import Database from "better-sqlite3";
import { rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";

import { closeDatabase, getSqlite } from "@/db/client";
import { runMigrations } from "@/db/migrate";
import { closeTestDatabases, configureTestEnv, testDatabasePath } from "../helpers/testDb";

const scope = "phase0-upgrade";

afterEach(() => closeTestDatabases());

describe("append-only migration history", () => {
  it("upgrades an approved Phase 0 database without recreating system_meta", () => {
    configureTestEnv(scope);
    closeDatabase();
    rmSync(testDatabasePath(scope), { force: true });

    const phase0 = new Database(testDatabasePath(scope));
    phase0.exec(`
      CREATE TABLE system_meta (
        key text PRIMARY KEY NOT NULL,
        value text NOT NULL,
        updated_at text NOT NULL
      );
      CREATE TABLE __drizzle_migrations (
        id SERIAL PRIMARY KEY,
        hash text NOT NULL,
        created_at numeric
      );
      INSERT INTO __drizzle_migrations (hash, created_at)
      VALUES ('phase0-approved-baseline', 1795349404218);
      INSERT INTO system_meta (key, value, updated_at)
      VALUES ('app.schema_baseline', 'phase0', '2026-11-22T00:00:00.000Z');
    `);
    phase0.close();

    const result = runMigrations();
    expect(result.ok).toBe(true);
    // Every journal entry after the approved baseline: 0000 lean, 0001 identity,
    // 0002 productivity, 0003 events, 0004 recurrence, 0005 holiday columns,
    // 0006 tasks + task_notes, 0007 task columns (status default, progress,
    // parent/assignee links, due/reminder columns), 0008 projects +
    // project_members + the nullable task→project link), 0009 asset domain
    // (assets, sources, files, extracted/provider metadata, collections), 0010 the
    // content hash that lets two uploads of one image share a stored blob, 0011 the
    // EXIF orientation and capture date on extracted metadata, 0012 the asset→project
    // links, 0013 the Phase 3 job queue, reminders and notification inbox, 0014 the
    // per-event reminder offset, 0015 the mute flag on events and tasks.
    expect(result.applied).toBe(16);

    const sqlite = getSqlite();
    const tables = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as { name: string }[];
    expect(tables.map(({ name }) => name)).toContain("users");
    expect(tables.map(({ name }) => name)).toContain("two_factor");
    expect(tables.map(({ name }) => name)).toContain("events");
    expect(tables.map(({ name }) => name)).toContain("event_recurrence_rules");
    expect(tables.map(({ name }) => name)).toContain("event_occurrence_exceptions");
    expect(tables.map(({ name }) => name)).toContain("event_participants");
    expect(tables.map(({ name }) => name)).toContain("projects");
    expect(tables.map(({ name }) => name)).toContain("project_members");
    expect(tables.map(({ name }) => name)).toContain("assets");
    expect(tables.map(({ name }) => name)).toContain("asset_sources");
    expect(tables.map(({ name }) => name)).toContain("asset_files");
    expect(tables.map(({ name }) => name)).toContain("asset_metadata_extracted");
    expect(tables.map(({ name }) => name)).toContain("asset_metadata_provider");
    expect(tables.map(({ name }) => name)).toContain("collections");
    expect(tables.map(({ name }) => name)).toContain("collection_items");
    expect(tables.map(({ name }) => name)).toContain("asset_project_links");
    expect(tables.map(({ name }) => name)).toContain("jobs");
    expect(tables.map(({ name }) => name)).toContain("job_runs");
    expect(tables.map(({ name }) => name)).toContain("schedules");
    expect(tables.map(({ name }) => name)).toContain("worker_locks");
    expect(tables.map(({ name }) => name)).toContain("reminder_schedules");
    expect(tables.map(({ name }) => name)).toContain("notifications");
    expect(tables.map(({ name }) => name)).toContain("email_delivery_attempts");

    const columns = sqlite.prepare("PRAGMA table_info(user_preferences)").all() as {
      name: string;
    }[];
    expect(columns.map(({ name }) => name)).toContain("theme");

    // Added after the baseline, so an upgraded database has to gain it like any other.
    // Nullable because existing rows predate the hash and are not backfilled here.
    const assetFileColumns = sqlite.prepare("PRAGMA table_info(asset_files)").all() as {
      name: string;
      notnull: number;
    }[];
    const contentHash = assetFileColumns.find(({ name }) => name === "content_hash");
    expect(contentHash).toBeDefined();
    expect(contentHash?.notnull).toBe(0);

    const indexes = sqlite
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'asset_files_content_hash_idx'",
      )
      .all() as { name: string }[];
    expect(indexes).toHaveLength(1);

    const baseline = sqlite
      .prepare("SELECT value FROM system_meta WHERE key = 'app.schema_baseline'")
      .get() as { value: string };
    expect(baseline.value).toBe("phase0");
  });
});
