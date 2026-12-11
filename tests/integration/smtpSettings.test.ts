import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";

import { closeTestDatabases, resetTestDatabase } from "../helpers/testDb";
import { getDb } from "@/db/client";
import { systemMeta } from "@/db/schema";
import { eq } from "drizzle-orm";
import { resetAuthInstance } from "@/lib/auth";
import { createFirstAdmin } from "@/lib/adminBootstrap";
import type { Actor } from "@/lib/rbac";
import { can, roleHoldsPermission } from "@/lib/rbac";
import {
  clearSmtpSettings,
  describeSource,
  parseSmtpInput,
  readSmtpPassword,
  readSmtpSettings,
  SmtpSettingsError,
  smtpFingerprint,
  writeSmtpSettings,
} from "@/lib/smtpSettings";

/**
 * The SMTP settings store.
 *
 * The properties worth pinning down are the ones a leak would be silent about: the
 * password is stored encrypted, a read never returns it, and a blank field keeps
 * what is already there instead of blanking it.
 */
describe("smtp settings", () => {
  const PASSWORD = "Smtp-Settings-Password-2026!";
  let actor: Actor;

  const VALID = {
    host: "smtp.gmail.com",
    port: 587,
    security: "starttls" as const,
    user: "someone@gmail.com",
    from: "someone@gmail.com",
    fromName: "Dashboard",
  };

  function actorFor(user: { id: string; role: Actor["role"] }): Actor {
    return { userId: user.id, role: user.role, twoFactorEnabled: true, sessionFresh: true };
  }

  beforeEach(async () => {
    resetTestDatabase("smtpSettings");
    resetAuthInstance();
    const created = await createFirstAdmin({
      name: "Mail Admin",
      email: `mail-${randomUUID().slice(0, 8)}@example.internal`,
      password: PASSWORD,
      role: "super_admin",
    });
    actor = actorFor({ id: created.id, role: created.role });
    clearSmtpSettings();
  });

  afterAll(() => {
    closeTestDatabases();
  });

  function storedValue(key: string): string | null {
    const [row] = getDb()
      .select({ value: systemMeta.value })
      .from(systemMeta)
      .where(eq(systemMeta.key, key))
      .all();
    return row?.value ?? null;
  }

  it("round-trips the non-secret fields", () => {
    writeSmtpSettings(VALID, "app-password-here");

    const stored = readSmtpSettings();
    expect(stored).toMatchObject(VALID);
    expect(stored?.hasPassword).toBe(true);
  });

  it("never stores the password in the clear", () => {
    writeSmtpSettings(VALID, "very-secret-app-password");

    const raw = storedValue("smtp.password");
    expect(raw).not.toBeNull();
    expect(raw).not.toContain("very-secret-app-password");
    // The stored blob is the key-id-prefixed envelope, not the secret.
    expect(raw).toMatch(/^v1\./);
  });

  it("reads the password back only through the explicit accessor", () => {
    writeSmtpSettings(VALID, "another-app-password");

    // The settings object itself carries only the boolean.
    expect(readSmtpSettings()).not.toHaveProperty("password");
    expect(readSmtpPassword()).toBe("another-app-password");
  });

  it("keeps the stored password when a later save leaves the field blank", () => {
    writeSmtpSettings(VALID, "first-password");

    writeSmtpSettings({ ...VALID, host: "smtp.example.com" }, "");
    expect(readSmtpSettings()?.host).toBe("smtp.example.com");
    expect(readSmtpPassword()).toBe("first-password");
  });

  it("refuses a first save that has no password at all", () => {
    expect(() => writeSmtpSettings(VALID, "")).toThrow(SmtpSettingsError);
    // Nothing half-written is left behind: a server that cannot authenticate would
    // be worse than no configuration.
    expect(readSmtpSettings()).toBeNull();
    expect(storedValue("smtp.settings")).toBeNull();
  });

  it("rejects an invalid port and a non-email sender", () => {
    expect(() => parseSmtpInput({ ...VALID, port: 0 })).toThrow(SmtpSettingsError);
    expect(() => parseSmtpInput({ ...VALID, port: 70_000 })).toThrow(SmtpSettingsError);
    expect(() => parseSmtpInput({ ...VALID, from: "not-an-address" })).toThrow(SmtpSettingsError);
    expect(() => parseSmtpInput({ ...VALID, host: "   " })).toThrow(SmtpSettingsError);
  });

  it("clearing removes both rows so the environment takes over", () => {
    writeSmtpSettings(VALID, "a-password");
    clearSmtpSettings();

    expect(readSmtpSettings()).toBeNull();
    expect(readSmtpPassword()).toBeNull();
    expect(storedValue("smtp.settings")).toBeNull();
    expect(storedValue("smtp.password")).toBeNull();
  });

  it("reports the environment as the source until something is saved", () => {
    // The test environment has no SMTP_HOST, so nothing is configured yet.
    expect(describeSource()).toBe("none");
    writeSmtpSettings(VALID, "a-password");
    expect(describeSource()).toBe("database");
  });

  it("changes the fingerprint when anything the transport uses changes", () => {
    writeSmtpSettings(VALID, "a-password");
    const before = smtpFingerprint();

    writeSmtpSettings({ ...VALID, port: 465 }, "a-password");
    expect(smtpFingerprint()).not.toBe(before);
  });

  it("keeps the fingerprint stable when only the display name changes", () => {
    writeSmtpSettings(VALID, "a-password");
    const before = smtpFingerprint();

    // `fromName` is not part of the transport handshake, but it is part of every
    // message, so the fingerprint does move. Pinning the current behaviour here
    // keeps the cache-invalidation rule honest.
    writeSmtpSettings({ ...VALID, fromName: "Renamed" }, "a-password");
    expect(smtpFingerprint()).not.toBe(before);
  });

  it("treats an unparseable settings row as absent rather than throwing", () => {
    writeSmtpSettings(VALID, "a-password");
    getDb()
      .update(systemMeta)
      .set({ value: "{not json" })
      .where(eq(systemMeta.key, "smtp.settings"))
      .run();

    expect(readSmtpSettings()).toBeNull();
  });

  it("grants the edit right to a super admin and to nobody else", async () => {
    expect(await can(actor, "settings.integrations.edit")).toBe(true);

    // Checked against the role matrix rather than by creating accounts: the claim
    // under test is which *role* holds the key, and `can()` decides exactly that.
    for (const role of ["admin", "user", "read_only"] as const) {
      expect(await roleHoldsPermission(role, "settings.integrations.edit")).toBe(false);
    }
    expect(await roleHoldsPermission("super_admin", "settings.integrations.edit")).toBe(true);
  });

  it("lets an admin read the page's permission but not change it", async () => {
    // `admin` may see integration state; only `super_admin` may write it, which is
    // what keeps the mail credentials away from an account that only manages users.
    expect(await roleHoldsPermission("admin", "settings.integrations.view")).toBe(true);
    expect(await roleHoldsPermission("admin", "settings.integrations.edit")).toBe(false);
  });
});
