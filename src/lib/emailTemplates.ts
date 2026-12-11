/**
 * Email and notification text (3D, 3H).
 *
 * Two jobs, deliberately kept apart:
 *
 * 1. `renderEmail` turns a structured message into HTML **and** plain text. The
 *    text part is not optional — HTML-only mail is spam-filtered and unreadable in
 *    a terminal.
 * 2. Notifications are stored as a **key plus parameters**, so the same row reads
 *    correctly in Hebrew or English depending on who opens it. This module owns
 *    the rendering of those keys, with a fallback for a key that has gone missing.
 *
 * HTML here is deliberately dumb: tables, inline styles, no flexbox. Email clients
 * are the least forgiving renderers in the stack, and a responsive layout that
 * works in Gmail breaks in Outlook.
 */

/** Escapes the five characters that mean something in HTML. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export interface EmailContent {
  subject: string;
  text: string;
  html: string;
}

export interface EmailInput {
  subject: string;
  /** One or more short paragraphs. */
  paragraphs: string[];
  /** A link to the thing in the app, when there is one. */
  actionLabel?: string;
  actionUrl?: string;
  /** Reader's language; Hebrew is the primary locale. */
  locale?: string;
}

/**
 * Renders one email.
 *
 * Every interpolated value is escaped, because these strings carry user-controlled
 * text (a task title, a project name) into a document an email client renders.
 */
export function renderEmail(input: EmailInput): EmailContent {
  const locale = input.locale ?? "he";
  const dir = locale.startsWith("he") ? "rtl" : "ltr";
  const safeParagraphs = input.paragraphs.filter((line) => line.trim() !== "");

  const text = [
    input.subject,
    "",
    ...safeParagraphs,
    input.actionLabel && input.actionUrl ? `\n${input.actionLabel}: ${input.actionUrl}` : "",
  ]
    .filter((line) => line !== "")
    .join("\n");

  const html = [
    `<div dir="${dir}" style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;line-height:1.5;color:#111">`,
    `<h1 style="font-size:20px;margin:0 0 16px">${escapeHtml(input.subject)}</h1>`,
    ...safeParagraphs.map(
      (line) => `<p style="margin:0 0 12px;font-size:15px">${escapeHtml(line)}</p>`,
    ),
    input.actionLabel && input.actionUrl
      ? `<p style="margin:20px 0"><a href="${escapeHtml(input.actionUrl)}" style="background:#2563eb;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none;display:inline-block">${escapeHtml(input.actionLabel)}</a></p>`
      : "",
    `<p style="margin:24px 0 0;font-size:12px;color:#666">Personal Dashboard</p>`,
    `</div>`,
  ].join("\n");

  return { subject: input.subject, text, html };
}

/**
 * Fills `{placeholder}` tokens in a message template.
 *
 * A missing parameter renders as an empty string rather than throwing: a
 * notification stored months ago may reference a field that no longer exists, and
 * a half-readable message beats a crash in the centre.
 */
export function interpolate(template: string, params: Record<string, unknown>): string {
  return template.replace(/\{(\w+)\}/g, (_all, key: string) => {
    const value = params[key];
    if (value === undefined || value === null) return "";
    return String(value);
  });
}
