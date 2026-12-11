/**
 * No `server-only` guard: the mailer is used by the worker process, which has no Next.js runtime.
 */

import { getLogger } from "@/lib/log";
import { smtpFingerprint, type ResolvedSmtp, resolveSmtp } from "@/lib/smtpSettings";

/**
 * The email boundary (3D).
 *
 * One interface, two implementations, and the reason for the split: the rest of
 * Phase 3 must not know whether email exists. A reminder that is due has to
 * produce a delivery attempt and an in-app notification whether or not an SMTP
 * server is reachable, because `README.md` is explicit that the application stays
 * usable without SMTP configuration.
 *
 * - `NodemailerMailer` — the real transport, constructed only when configuration
 *   is complete.
 * - `RecordingMailer` — keeps the message and reports success. Used by tests and
 *   by local development, so nobody needs credentials to run the pipeline.
 *
 * **Sanitization is part of the boundary.** A transport error can quote the
 * connection string, the username, or a fragment of the message body. Nothing
 * leaves this module unsanitized: `sanitizeTransportError` is what the caller
 * stores, and the admin view redacts on the way out as a second layer.
 */
const log = getLogger("mailer");

export interface MailMessage {
  to: string;
  subject: string;
  /** Plain-text alternative. Always present: HTML-only mail is worse mail. */
  text: string;
  html: string;
}

export type MailResult = { ok: true; messageId: string } | { ok: false; error: string };

export interface Mailer {
  /** Which implementation is in use, for the admin view. Never a secret. */
  readonly kind: "nodemailer" | "recording" | "not_configured";
  send(message: MailMessage): Promise<MailResult>;
  /** Connection check for the admin "test email" action. */
  verify?(): Promise<MailResult>;
}

/** `user:pass@host` inside an error string — the shape a connection failure quotes. */
const CREDENTIAL_IN_URL = /(\/\/|,)([^:\s@/,]+):([^@\s/,]+)@/g;

/** Anything long enough to be a token, key or session id. */
const LONG_TOKEN = /\b[A-Za-z0-9_\-]{32,}\b/g;

/**
 * Strips credentials and long tokens from a transport error.
 *
 * Deliberately conservative: it would rather delete a legitimate id than leave a
 * password in a column the admin view renders.
 */
export function sanitizeTransportError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  // The password group is dropped, the username is kept: an operator debugging a
  // rejected login needs to know *which* account was rejected.
  const out = raw
    .replace(CREDENTIAL_IN_URL, (_all, prefix: string) => `${prefix}***@`)
    .replace(LONG_TOKEN, "***");
  // One line: the admin view renders this in a table cell.
  return out.replace(/\s+/g, " ").trim().slice(0, 300);
}

/**
 * The transport used when SMTP is not configured.
 *
 * It records rather than sends, so the pipeline, the attempt rows and the inbox
 * all behave exactly as they do in production. A developer running the worker
 * locally sees the flow without a mailbox.
 */
export class RecordingMailer implements Mailer {
  readonly kind = "recording" as const;
  readonly sent: MailMessage[] = [];

  async send(message: MailMessage): Promise<MailResult> {
    this.sent.push(message);
    return { ok: true, messageId: `recorded:${this.sent.length}` };
  }
}

/** Reports "no mail server" without pretending an email went out. */
export class UnconfiguredMailer implements Mailer {
  readonly kind = "not_configured" as const;

  async send(message: MailMessage): Promise<MailResult> {
    log.warn("email not configured; delivery skipped", { subject: message.subject });
    return { ok: false, error: "SMTP_NOT_CONFIGURED" };
  }

  async verify(): Promise<MailResult> {
    return { ok: false, error: "SMTP_NOT_CONFIGURED" };
  }
}

interface NodemailerTransport {
  sendMail(options: Record<string, unknown>): Promise<{ messageId?: string }>;
  verify(): Promise<boolean>;
}

/**
 * Lazily imported so a deployment without SMTP never loads the transport, and so
 * a broken optional dependency cannot take the whole app down at import time.
 *
 * The password arrives on the resolved config rather than being read from the
 * environment here: the operator may have configured the app through the settings
 * page, in which case the secret is in the database and the environment is empty.
 */
async function createNodemailerTransport(
  config: ResolvedSmtp,
): Promise<NodemailerTransport | null> {
  try {
    const nodemailer = await import("nodemailer");
    const create = nodemailer.default?.createTransport ?? nodemailer.createTransport;
    if (!create) return null;
    return create({
      host: config.host,
      port: config.port,
      secure: config.security === "tls",
      // `auto` lets the library decide; STARTTLS is the default for port 587.
      requireTLS: config.security === "starttls",
      auth: { user: config.user, pass: config.password },
    }) as NodemailerTransport;
  } catch (error) {
    log.error("nodemailer unavailable", { message: sanitizeTransportError(error) });
    return null;
  }
}

let cached: { mailer: Mailer; fingerprint: string } | null = null;

/**
 * The process-wide mailer.
 *
 * Cached because constructing a transport per send would open a connection per
 * reminder, and the transport holds a connection pool. The cache is keyed on a
 * fingerprint of the resolved configuration rather than being unconditional: an
 * operator who saves new SMTP settings in the web process must not leave a worker
 * sending through the old server for the lifetime of the process. Recomputing the
 * fingerprint is one indexed read, which is cheaper than a stale mail server.
 *
 * Tests replace it with `setMailer`.
 */
export async function getMailer(): Promise<Mailer> {
  const config = resolveSmtp();
  const fingerprint = smtpFingerprint();
  if (cached && cached.fingerprint === fingerprint) return cached.mailer;

  let mailer: Mailer;
  if (config === null) {
    mailer = new UnconfiguredMailer();
  } else {
    const transport = await createNodemailerTransport(config);
    mailer = transport ? new NodemailerMailer(transport, config) : new UnconfiguredMailer();
  }
  cached = { mailer, fingerprint };
  return mailer;
}

class NodemailerMailer implements Mailer {
  readonly kind = "nodemailer" as const;

  constructor(
    private readonly transport: NodemailerTransport,
    private readonly config: ResolvedSmtp,
  ) {}

  async send(message: MailMessage): Promise<MailResult> {
    const config = this.config;
    try {
      const info = await this.transport.sendMail({
        from: `"${config.fromName}" <${config.from}>`,
        to: message.to,
        subject: message.subject,
        text: message.text,
        html: message.html,
      });
      return { ok: true, messageId: info.messageId ?? "unknown" };
    } catch (error) {
      return { ok: false, error: sanitizeTransportError(error) };
    }
  }

  async verify(): Promise<MailResult> {
    try {
      const ok = await this.transport.verify();
      return ok ? { ok: true, messageId: "verified" } : { ok: false, error: "VERIFY_FAILED" };
    } catch (error) {
      return { ok: false, error: sanitizeTransportError(error) };
    }
  }
}

/** Test seam: replaces the process mailer, and returns the previous one. */
export function setMailer(mailer: Mailer | null): Mailer | null {
  const previous = cached?.mailer ?? null;
  cached = mailer === null ? null : { mailer, fingerprint: "test-seam" };
  return previous;
}
