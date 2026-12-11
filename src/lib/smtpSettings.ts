import { createHash } from "node:crypto";
import { z } from "zod";

import { getDb } from "@/db/client";
import { getConfig } from "@/lib/env";
import { systemMeta } from "@/db/schema";
import { eq } from "drizzle-orm";
import { decryptSecret, encryptSecret } from "@/lib/secretStore";

/**
 * SMTP configuration held in the database (packet 3D, operator-facing).
 *
 * The mailer used to read only the environment, which is fine for a deployment
 * that is configured once by hand and never again. An operator who wants to point
 * the app at Gmail needs to type a host, a port and an app password into a form,
 * and that value has to outlive the process — so it lives in `system_meta`.
 *
 * Three rules this module exists to enforce:
 *
 *  1. **The password is encrypted at rest** with the same scoped AES-256-GCM used
 *     for TOTP secrets and integration tokens. It is never returned by a read,
 *     never placed in a form's `value`, and never logged.
 *  2. **The database wins over the environment**, but only when a settings row
 *     exists. An installation configured entirely by `.env` keeps working, and
 *     `describeSource()` lets the page say which one is in force so a change that
 *     appears to do nothing is explainable.
 *  3. **An empty password field means "keep what is stored".** That is what lets an
 *     operator correct the host without re-typing a secret they cannot see again,
 *     and it is why saving is a merge rather than a replace.
 */

const SETTINGS_KEY = "smtp.settings";
const PASSWORD_KEY = "smtp.password";
const SECRET_SCOPE = "smtp.password";

export const SMTP_SECURITY_OPTIONS = ["starttls", "tls", "auto"] as const;
export type SmtpSecurity = (typeof SMTP_SECURITY_OPTIONS)[number];

/** The fields an operator edits. Deliberately excludes the password. */
export interface SmtpSettings {
  host: string;
  port: number;
  security: SmtpSecurity;
  user: string;
  from: string;
  fromName: string;
  /** True when a password is stored. This is a fact, never the secret. */
  hasPassword: boolean;
}

/** Everything a transport needs, including the decrypted password. */
export interface ResolvedSmtp extends Omit<SmtpSettings, "hasPassword"> {
  password: string;
}

/** Where the effective configuration came from, for the page to state honestly. */
export type SmtpSource = "database" | "environment" | "none";

const settingsSchema = z.object({
  host: z.string().trim().min(1).max(255),
  port: z.coerce.number().int().min(1).max(65535),
  security: z.enum(SMTP_SECURITY_OPTIONS),
  user: z.string().trim().min(1).max(255),
  from: z.email(),
  fromName: z.string().trim().min(1).max(255),
});

export class SmtpSettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SmtpSettingsError";
  }
}

function readRow(key: string): string | null {
  const [row] = getDb()
    .select({ value: systemMeta.value })
    .from(systemMeta)
    .where(eq(systemMeta.key, key))
    .limit(1)
    .all();
  return row?.value ?? null;
}

function writeRow(key: string, value: string): void {
  const now = new Date().toISOString();
  getDb()
    .insert(systemMeta)
    .values({ key, value, updatedAt: now })
    .onConflictDoUpdate({ target: systemMeta.key, set: { value, updatedAt: now } })
    .run();
}

function deleteRow(key: string): void {
  getDb().delete(systemMeta).where(eq(systemMeta.key, key)).run();
}

/**
 * Validates raw form input into settings.
 *
 * `password` is optional here: absent or blank means the stored secret is kept.
 * Everything else must be present, because a half-configured transport fails at
 * send time with an error nobody can act on.
 */
export function parseSmtpInput(raw: {
  host?: unknown;
  port?: unknown;
  security?: unknown;
  user?: unknown;
  from?: unknown;
  fromName?: unknown;
}): Omit<SmtpSettings, "hasPassword"> {
  const parsed = settingsSchema.safeParse(raw);
  if (!parsed.success) {
    throw new SmtpSettingsError(parsed.error.issues[0]?.message ?? "Invalid SMTP settings.");
  }
  return parsed.data;
}

/** The stored settings, or null when nothing has been saved. */
export function readSmtpSettings(): SmtpSettings | null {
  const stored = readRow(SETTINGS_KEY);
  if (stored === null) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    // A row that will not parse is treated as absent rather than crashing the page:
    // the operator can still see the environment's configuration and re-save.
    return null;
  }
  const result = settingsSchema.safeParse(parsed);
  if (!result.success) return null;

  return { ...result.data, hasPassword: readRow(PASSWORD_KEY) !== null };
}

/**
 * Persists settings, keeping the stored password unless a new one is given.
 *
 * `password === undefined` means "the form did not include the field"; `null` and
 * `""` both mean "leave the stored secret alone". A transport needs a password to
 * authenticate, so saving without one and without an existing secret is refused
 * rather than stored as something that will fail later.
 */
export function writeSmtpSettings(
  settings: Omit<SmtpSettings, "hasPassword">,
  password: string | null | undefined,
): void {
  // The password check comes first: a transport that cannot authenticate is worse
  // than no configuration at all, and writing the fields before discovering that
  // would leave a half-configured server behind for the mailer to pick up.
  const supplied = password !== null && password !== undefined && password !== "";
  if (!supplied && readRow(PASSWORD_KEY) === null) {
    throw new SmtpSettingsError("A password is required for the first save.");
  }

  writeRow(SETTINGS_KEY, JSON.stringify(settings));
  if (supplied) writeRow(PASSWORD_KEY, encryptSecret(password as string, SECRET_SCOPE));
}

/** Removes the stored configuration entirely, so the environment takes over again. */
export function clearSmtpSettings(): void {
  deleteRow(SETTINGS_KEY);
  deleteRow(PASSWORD_KEY);
}

/**
 * The stored password in clear text.
 *
 * Exported only so the settings actions can build a transport from the stored
 * secret when the operator leaves the password field blank. It never reaches a
 * rendered value, a log line or an audit row.
 */
export function readSmtpPassword(): string | null {
  return storedPassword();
}

/** The stored password in clear text, for constructing a transport only. */
function storedPassword(): string | null {
  const stored = readRow(PASSWORD_KEY);
  if (stored === null) return null;
  try {
    return decryptSecret(stored, SECRET_SCOPE);
  } catch {
    // A stored secret this instance cannot read (key rotated, row hand-edited) must
    // not silently become an empty password: that fails as a confusing auth error.
    return null;
  }
}

/** The effective configuration: database first, environment second. */
export function resolveSmtp(): ResolvedSmtp | null {
  const stored = readSmtpSettings();
  if (stored !== null) {
    const password = storedPassword();
    if (password === null) return null;
    return { ...stored, password };
  }

  const env = getEnvSmtp();
  if (env === null) return null;
  return {
    host: env.host,
    port: env.port,
    security: env.security,
    user: env.user,
    password: process.env.SMTP_PASS ?? "",
    from: env.from,
    fromName: env.fromName,
  };
}

function getEnvSmtp() {
  return getConfig().smtp;
}

/** Which source the effective configuration came from. */
export function describeSource(): SmtpSource {
  if (readSmtpSettings() !== null) return "database";
  if (getEnvSmtp() !== null) return "environment";
  return "none";
}

/**
 * The outcome of the last test send.
 *
 * Stored rather than passed through the URL: a transport error is a long sentence,
 * and a query string would put it in the location bar, the browser history and the
 * access log.
 */
export interface SmtpTestResult {
  at: string;
  ok: boolean;
  recipient: string;
  /** Sanitized transport error. Never contains the password. */
  error: string | null;
}

const TEST_RESULT_KEY = "smtp.test_result";

export function readTestResult(): SmtpTestResult | null {
  const stored = readRow(TEST_RESULT_KEY);
  if (stored === null) return null;
  try {
    const parsed = JSON.parse(stored) as SmtpTestResult;
    return typeof parsed?.ok === "boolean" ? parsed : null;
  } catch {
    return null;
  }
}

export function recordTestResult(result: SmtpTestResult): void {
  writeRow(TEST_RESULT_KEY, JSON.stringify(result));
}

/**
 * A cheap identity for the cached mailer.
 *
 * The mailer holds an open transport, so it must be rebuilt when anything the
 * transport was constructed from changes. Hashing the password rather than
 * comparing it keeps the secret out of the cache key.
 */
export function smtpFingerprint(): string {
  const config = resolveSmtp();
  if (config === null) return "none";
  return createHash("sha256")
    .update(
      JSON.stringify([
        config.host,
        config.port,
        config.security,
        config.user,
        config.from,
        config.fromName,
        config.password,
      ]),
    )
    .digest("hex")
    .slice(0, 32);
}
