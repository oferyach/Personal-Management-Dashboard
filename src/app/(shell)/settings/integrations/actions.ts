"use server";

import { redirect } from "next/navigation";
import { z } from "zod";

import { ActionError, type NoticeCode } from "@/lib/actionError";
import { mustAllow } from "@/lib/actionGuard";
import { recordAudit } from "@/lib/audit";
import { escapeHtml } from "@/lib/emailTemplates";
import { getMailer, sanitizeTransportError } from "@/lib/mailer";
import { getLogger } from "@/lib/log";
import { type ActionContext, actionContext } from "@/lib/requestAuth";
import {
  parseSmtpInput,
  resolveSmtp,
  SmtpSettingsError,
  writeSmtpSettings,
  recordTestResult,
} from "@/lib/smtpSettings";

/**
 * Server actions for the SMTP settings page (3D).
 *
 * Both actions are super-admin only in practice: `settings.integrations.edit` is
 * held by no role other than `super_admin`, and `mustAllow` records a
 * `permission_denied` audit row for anyone who tries anyway. The permission is also
 * in the rate-limited action set, so the test button cannot be driven as a relay.
 *
 * The test action sends through the **stored** configuration and does not save the
 * fields on the page. That keeps the test form down to two inputs — a recipient and
 * a message — instead of repeating every server setting a second time; the trade is
 * that an unsaved edit cannot be tested, which the page says out loud.
 */

const SETTINGS_PATH = "/settings/integrations";

const recipientSchema = z.email().max(254);

/**
 * The message a test may carry.
 *
 * Capped because this text is embedded in an outbound message: an unbounded field
 * here is an unbounded email, and the value buys nothing.
 */
const messageSchema = z.string().trim().max(2000);

const DEFAULT_MESSAGE = "This is a test message from your personal management dashboard.";

async function run(
  work: (ctx: ActionContext) => Promise<{ done: string } | { notice: NoticeCode }>,
): Promise<never> {
  let outcome: { done: string } | { notice: NoticeCode } = { notice: "failed" };
  try {
    const ctx = await actionContext();
    outcome = await work(ctx);
  } catch (error) {
    if (error instanceof ActionError) outcome = { notice: error.notice };
    else if (error instanceof SmtpSettingsError) outcome = { notice: "invalid_input" };
    else getLogger("smtp").error("settings action failed", { message: String(error) });
  }
  const query = new URLSearchParams();
  if ("done" in outcome) query.set("done", outcome.done);
  if ("notice" in outcome) query.set("notice", outcome.notice);
  redirect(`${SETTINGS_PATH}?${query.toString()}`);
}

/**
 * The configuration the settings form describes.
 *
 * A blank password means "keep the stored one", which is the only way an operator
 * can correct a host without re-typing a secret the page will not show again.
 */
function parseForm(formData: FormData) {
  return parseSmtpInput({
    host: formData.get("host"),
    port: formData.get("port"),
    security: formData.get("security"),
    user: formData.get("user"),
    from: formData.get("from"),
    fromName: formData.get("fromName"),
  });
}

function passwordOf(formData: FormData): string | null {
  const raw = formData.get("password");
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed === "" ? null : trimmed;
}

function audit(
  ctx: ActionContext,
  action: "integration_settings_updated" | "integration_test_mail",
  detail: Record<string, unknown>,
): void {
  recordAudit({
    actorUserId: ctx.user.id,
    sessionId: ctx.user.session.id,
    targetKind: "integration",
    targetId: "smtp",
    action,
    outcome: "success",
    detail,
    headers: ctx.headers,
  });
}

/** POST /settings/integrations — store the mail server configuration. */
export async function saveSmtpSettingsAction(formData: FormData): Promise<never> {
  return run(async (ctx) => {
    await mustAllow(ctx, "settings.integrations.edit");

    const settings = parseForm(formData);
    const typed = passwordOf(formData);
    writeSmtpSettings(settings, typed);

    audit(ctx, "integration_settings_updated", {
      host: settings.host,
      port: settings.port,
      security: settings.security,
      user: settings.user,
      from: settings.from,
      fromName: settings.fromName,
      // Recorded as a fact, never as the value: the row has to show that the secret
      // moved without becoming a second copy of it.
      passwordReplaced: typed !== null,
    });

    return { done: "smtp_settings_saved" };
  });
}

/**
 * POST /settings/integrations — send one message to a chosen address.
 *
 * Sends through the stored configuration, so the form carries only a recipient and
 * a message. The result is written to `system_meta` and read back by the page, so a
 * long transport error never has to travel through a URL.
 */
export async function sendTestEmailAction(formData: FormData): Promise<never> {
  return run(async (ctx) => {
    await mustAllow(ctx, "settings.integrations.edit");

    const parsed = recipientSchema.safeParse(String(formData.get("testTo") ?? "").trim());
    if (!parsed.success) throw new ActionError("invalid_input", "SMTP_TEST_RECIPIENT");
    const recipient = parsed.data;

    const message = messageSchema.safeParse(String(formData.get("message") ?? ""));
    if (!message.success) throw new ActionError("invalid_input", "SMTP_TEST_MESSAGE");
    const body = message.data === "" ? DEFAULT_MESSAGE : message.data;

    const config = resolveSmtp();
    if (config === null) throw new ActionError("invalid_input", "SMTP_NOT_CONFIGURED");

    const mailer = await getMailer();
    const result = await mailer.send({
      to: recipient,
      subject: "Test message from your dashboard",
      text: body,
      // The operator's text is escaped rather than passed through: a message field
      // that reaches an HTML part unescaped is a way to inject markup into somebody
      // else's mailbox.
      html: `<p>${escapeHtml(body)
        .replace(/\n\s*\n/g, "</p><p>")
        .replace(/\n/g, "<br />")}</p>`,
    });

    recordTestResult({
      at: new Date().toISOString(),
      ok: result.ok,
      recipient,
      error: result.ok ? null : sanitizeTransportError(result.error),
    });
    audit(ctx, "integration_test_mail", { host: config.host, recipient, ok: result.ok });

    if (!result.ok) {
      getLogger("smtp").warn("test mail failed", { recipient, host: config.host });
      return { notice: "smtp_test_failed" };
    }

    // A successful send is reported as a success rather than a notice: `Feedback`
    // styles the two differently, and a delivered test message is not a warning.
    return { done: "smtp_test_sent" };
  });
}
