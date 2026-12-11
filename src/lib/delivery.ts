/**
 * No `server-only` guard: delivery runs inside the worker process (3G), outside the Next.js runtime.
 */

import { and, eq, lt, sql } from "drizzle-orm";
import { getDb } from "@/db/client";
import {
  events,
  notifications,
  OVERDUE_DIGEST_MAX_PER_TASK,
  projects,
  reminder_schedules,
  tasks,
  user_preferences,
  users,
  type ReminderSubject,
} from "@/db/schema";
import { renderEmail } from "@/lib/emailTemplates";
import { formatInstant } from "@/lib/dateFormat";
import { enqueueJob } from "@/lib/jobs";
import { getLogger } from "@/lib/log";
import { getMailer } from "@/lib/mailer";
import {
  createNotification,
  inDeliveryTransaction,
  recordDeliveryAttempt,
} from "@/lib/notifications";
import { markReminderSent } from "@/lib/reminders";

/**
 * The delivery pipeline (3G).
 *
 * Three stages, and the order is the whole design:
 *
 * 1. **Enqueue** — the scan finds pending reminders whose instant has passed,
 *    queues one `reminder.deliver` job each, and marks the reminder `sent`.
 *    Marking happens at enqueue, not after the send: the reminder is durably
 *    represented by the job from that moment, so a crash between the two cannot
 *    produce a second one.
 * 2. **Send** — the handler renders the message and asks the mailer. "No SMTP" and
 *    "no address on file" come back as `skipped`, a fact an operator can act on,
 *    rather than as a handler bug.
 * 3. **Mirror** — the attempt row and the inbox row are written in one
 *    transaction, and the inbox row is deduped by reminder id. Delivery may run
 *    twice; the reader sees it once.
 *
 * Subject titles are read from the domain tables directly rather than through
 * their services: the pipeline runs in a worker with no request, no actor and no
 * session, and forcing it to construct one to read a title would be ceremony.
 */
const log = getLogger("delivery");

/** How far ahead the planner materialises recurring reminders (3F). */
export const REMINDER_HORIZON_DAYS = 30;

export interface DeliveryOutcome {
  state: "sent" | "skipped";
  reminderId: string;
  error?: string;
}

/** What a reminder is about, as the email and the inbox both need it. */
interface SubjectDetails {
  title: string;
  href: string;
  /** Wall-clock instant of the item, for the email's "at" line. */
  at: string;
}

/**
 * The subject of a reminder, or null when it has been deleted.
 *
 * Sending an email about something that no longer exists is worse than dropping
 * it, and the planner cancels those on delete anyway — this is the race where the
 * cancellation had not landed yet.
 */
function subjectDetails(reminder: {
  subjectType: string;
  subjectId: string;
}): SubjectDetails | null {
  const db = getDb();
  if (reminder.subjectType === "event") {
    const row = db
      .select({ title: events.title, startAt: events.startAt })
      .from(events)
      .where(eq(events.id, reminder.subjectId))
      .get();
    if (!row) return null;
    return {
      title: row.title,
      href: `/calendar?event=${reminder.subjectId}`,
      at: row.startAt,
    };
  }
  if (reminder.subjectType === "task") {
    const row = db
      .select({ title: tasks.title, dueAt: tasks.dueAt })
      .from(tasks)
      .where(eq(tasks.id, reminder.subjectId))
      .get();
    if (!row) return null;
    return { title: row.title, href: `/tasks?task=${reminder.subjectId}`, at: row.dueAt ?? "" };
  }
  const row = db
    .select({ name: projects.name, targetAt: projects.targetAt })
    .from(projects)
    .where(eq(projects.id, reminder.subjectId))
    .get();
  if (!row) return null;
  return {
    title: row.name,
    href: `/projects?project=${reminder.subjectId}`,
    at: row.targetAt ?? "",
  };
}

/** The reader's email address and locale. */
function recipientOf(userId: string): {
  email: string;
  locale: string;
  timezone: string;
} | null {
  const db = getDb();
  const row = db.select({ email: users.email }).from(users).where(eq(users.id, userId)).get();
  if (!row) return null;
  const prefs = db
    .select({
      language: user_preferences.language,
      timezone: user_preferences.timezone,
    })
    .from(user_preferences)
    .where(eq(user_preferences.userId, userId))
    .get();
  // The zone is read alongside the language because a reminder email quotes a wall
  // clock: without it the time was rendered in whatever zone the *server* ran in, so
  // a reader in Asia/Jerusalem was told a meeting started two hours from the hour on
  // their own calendar.
  return {
    email: row.email,
    locale: prefs?.language ?? "he",
    timezone: prefs?.timezone ?? "UTC",
  };
}

/**
 * Sends one reminder and mirrors it into the inbox.
 *
 * The job engine decides what to do about a failure; this function reports it.
 * Throwing here would conflate "the mail server refused" with "the handler is
 * broken", and the two deserve different treatment.
 */
export async function deliverReminder(
  reminderId: string,
  jobId?: string,
): Promise<DeliveryOutcome> {
  const db = getDb();
  const reminder = db
    .select()
    .from(reminder_schedules)
    .where(eq(reminder_schedules.id, reminderId))
    .get();
  if (!reminder) return { state: "skipped", reminderId, error: "REMOVED" };

  const subject = subjectDetails(reminder);
  if (!subject) return { state: "skipped", reminderId, error: "SUBJECT_REMOVED" };

  const recipient = recipientOf(reminder.userId);
  if (!recipient) return { state: "skipped", reminderId, error: "RECIPIENT_MISSING" };

  const when = formatInstant(reminder.fireAt, recipient.timezone);
  const message = renderEmail({
    subject: `Reminder: ${subject.title}`,
    paragraphs: recipient.locale.startsWith("he")
      ? [`התזכורת שלך על ${subject.title}.`, when ? `מועד: ${when}` : ""]
      : [`Your reminder for ${subject.title}.`, when ? `Scheduled for ${when}` : ""],
    locale: recipient.locale,
    actionLabel: recipient.locale.startsWith("he") ? "פתיחה" : "Open",
    actionUrl: subject.href,
  });

  const mailer = await getMailer();
  const result =
    recipient.email === ""
      ? { ok: false as const, error: "NO_EMAIL_ON_FILE" }
      : await mailer.send({ to: recipient.email, ...message });

  const attemptId = inDeliveryTransaction(() =>
    recordDeliveryAttempt({
      jobId: jobId ?? null,
      reminderScheduleId: reminderId,
      recipient: recipient.email,
      subject: message.subject,
      state: result.ok ? "sent" : "skipped",
      error: result.ok ? null : result.error,
      messageId: result.ok ? result.messageId : null,
    }),
  );

  createNotification({
    userId: reminder.userId,
    kind: "reminder_due",
    titleKey: "reminderDue",
    params: { title: subject.title, when },
    subjectType: reminder.subjectType as ReminderSubject,
    subjectId: reminder.subjectId,
    // One inbox row per reminder, however many delivery attempts it took.
    dedupeKey: `reminder:${reminder.id}`,
    deliveryAttemptId: attemptId,
  });

  return result.ok
    ? { state: "sent", reminderId }
    : { state: "skipped", reminderId, error: result.error };
}

/**
 * Queues delivery for every reminder whose instant has passed.
 *
 * Idempotent by construction: the job's dedupe key is the reminder id, and the
 * reminder moves to `sent`, so running the scan twice in a minute queues nothing
 * twice. Returns how many new jobs it created.
 */
export function enqueueDueReminders(now = new Date(), limit = 200): number {
  const db = getDb();
  const due = db
    .select({ id: reminder_schedules.id })
    .from(reminder_schedules)
    .where(
      and(
        eq(reminder_schedules.status, "pending"),
        lt(reminder_schedules.fireAt, now.toISOString()),
      ),
    )
    .orderBy(reminder_schedules.fireAt)
    .limit(limit)
    .all();

  let created = 0;
  for (const row of due) {
    const job = enqueueJob({
      type: "reminder.deliver",
      payload: { reminderId: row.id },
      dedupeKey: `reminder:${row.id}`,
    });
    if (!job.created) continue;
    // Marked here rather than after the send: from this line the reminder's
    // existence is guaranteed by the queue, not by this process staying alive.
    if (markReminderSent(row.id, job.id)) created += 1;
  }

  if (created > 0) log.info("queued due reminders", { created });
  return created;
}
/**
 * The overdue policy (3F, `README.md` §11).
 *
 * An overdue **event** gets no reminder at all — a meeting that started an hour ago
 * is not helped by an email about it. An overdue **task** produces at most
 * `OVERDUE_DIGEST_MAX_PER_TASK` digests, one per calendar day, because an endless
 * daily nudge about the same missed deadline trains a person to ignore the inbox.
 *
 * The cap is enforced by counting the digest notifications already stored for the
 * task rather than by a counter column: the count is the truth even if a counter
 * and the rows ever disagree, and it survives a reset of anything else.
 */
export function enqueueOverdueDigests(now = new Date(), limit = 200): number {
  const db = getDb();
  const day = now.toISOString().slice(0, 10);

  const overdue = db
    .select({
      id: tasks.id,
      ownerUserId: tasks.ownerUserId,
      title: tasks.title,
      dueAt: tasks.dueAt,
    })
    .from(tasks)
    .where(
      and(
        sql`${tasks.dueAt} is not null`,
        lt(tasks.dueAt, now.toISOString()),
        sql`${tasks.status} not in ('done','cancelled')`,
      ),
    )
    .orderBy(tasks.dueAt)
    .limit(limit)
    .all();

  let created = 0;
  for (const task of overdue) {
    const already = db
      .select({ total: sql<number>`count(*)` })
      .from(notifications)
      .where(
        and(
          eq(notifications.userId, task.ownerUserId),
          eq(notifications.kind, "overdue_digest"),
          eq(notifications.subjectId, task.id),
        ),
      )
      .get();
    if (Number(already?.total ?? 0) >= OVERDUE_DIGEST_MAX_PER_TASK) continue;

    const result = createNotification({
      userId: task.ownerUserId,
      kind: "overdue_digest",
      titleKey: "overdueTask",
      params: { title: task.title, due: task.dueAt ?? "" },
      subjectType: "task",
      subjectId: task.id,
      // The day is in the key, so the same task nudges once per day at most.
      dedupeKey: `overdue:${task.id}:${day}`,
    });
    if (result.created) created += 1;
  }

  if (created > 0) log.info("created overdue digests", { created });
  return created;
}
