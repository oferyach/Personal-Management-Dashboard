/**
 * The in-app notification inbox and the record of email deliveries (3G).
 *
 * `notifications` is deliberately *not* a copy of `email_delivery_attempts`. One
 * is what a person reads; the other is what an operator debugs. Merging them would
 * put SMTP error strings in front of end users, and would make "did this ever get
 * sent?" unanswerable when it did not.
 *
 * The message is stored as a **key plus parameters**, never as rendered text. The
 * application is bilingual (he/en) and a notification written today has to read
 * correctly in whichever language the reader opens it in tomorrow; storing
 * rendered Hebrew would freeze it. The price is that a key must outlive its
 * notifications, which `src/lib/notifications.ts` handles by falling back rather
 * than throwing.
 */
import { sql } from "drizzle-orm";
import { check, index, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

import { users } from "./auth";

/**
 * Why a notification exists. A closed vocabulary, because the centre renders each
 * one with its own icon and link target.
 */
export const NOTIFICATION_KINDS = ["reminder_due", "overdue_digest", "task_assigned"] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

/**
 * A row in a user's inbox.
 *
 * `dedupe_key` is unique per user and is the pipeline's exactly-once guarantee:
 * the same reminder producing two delivery attempts still yields one inbox entry.
 * It is *not* partial, unlike the job's — a read notification stays read, and
 * re-delivering it should not create a second copy.
 *
 * `read_at` NULL means unread. There is no boolean: the instant is useful (the
 * centre shows "read yesterday") and the boolean is derivable.
 */
export const notifications = sqliteTable(
  "notifications",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    /** Dictionary key for the headline. Rendered in the reader's locale. */
    titleKey: text("title_key").notNull(),
    /** Optional second line. Null for a notification that is one sentence. */
    bodyKey: text("body_key"),
    /** Bounded JSON of `{name, when, ...}` the keys interpolate. Never a secret. */
    params: text("params").notNull().default("{}"),
    /** Where the centre links to, when there is somewhere to go. */
    subjectType: text("subject_type"),
    subjectId: text("subject_id"),
    /** Set when the notification mirrors a delivered email. */
    deliveryAttemptId: text("delivery_attempt_id"),
    /**
     * Stable identity for "this notification already exists", unique per user. It
     * is the pipeline's exactly-once guarantee: a reminder whose delivery runs
     * twice still leaves one row in the inbox.
     */
    dedupeKey: text("dedupe_key").notNull(),
    readAt: text("read_at"),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    check(
      "notifications_kind_chk",
      sql`${table.kind} in ('reminder_due','overdue_digest','task_assigned')`,
    ),
    check(
      "notifications_subject_chk",
      sql`${table.subjectType} is null OR ${table.subjectType} in ('event','task','project','asset')`,
    ),
    // The inbox: newest first, unread first is a sort in the query, not an index.
    index("notifications_user_idx").on(table.userId, table.createdAt),
    index("notifications_unread_idx").on(table.userId, table.readAt),
    uniqueIndex("notifications_dedupe_unique").on(table.userId, table.dedupeKey),
  ],
);

/**
 * One attempt to send one email.
 *
 * Append-only, like `job_runs`. `state` covers the case the roadmap insists on
 * keeping honest — "SMTP not configured" is `skipped`, not a failure: the app must
 * stay usable without email (`README.md`: "The application must remain usable
 * without OneDrive or SMTP configuration").
 *
 * `error` is sanitized by the mailer before it is written. A transport error can
 * quote the connection string, and this column is shown in the admin view.
 */
export const DELIVERY_STATES = ["sent", "failed", "skipped"] as const;
export type DeliveryState = (typeof DELIVERY_STATES)[number];

export const email_delivery_attempts = sqliteTable(
  "email_delivery_attempts",
  {
    id: text("id").primaryKey(),
    /** The job that produced this attempt; NULL for a manual or test send. */
    jobId: text("job_id"),
    /** The reminder it delivered. NULL for a notification with no email behind it. */
    reminderScheduleId: text("reminder_schedule_id"),
    recipient: text("recipient").notNull(),
    subject: text("subject").notNull(),
    state: text("state").notNull(),
    /** Sanitized transport message. Never a password, token or connection string. */
    error: text("error"),
    messageIds: text("message_ids"),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    check("delivery_state_chk", sql`${table.state} in ('sent','failed','skipped')`),
    index("delivery_created_idx").on(table.createdAt),
    index("delivery_reminder_idx").on(table.reminderScheduleId),
    // The admin view lists failures, most recent first.
    index("delivery_failure_idx").on(table.state, table.createdAt),
  ],
);

export type NotificationRow = typeof notifications.$inferSelect;
export type DeliveryAttemptRow = typeof email_delivery_attempts.$inferSelect;

/** How many delivery attempts the pipeline makes before giving up on a reminder. */
export const MAX_DELIVERY_ATTEMPTS = 3;

/**
 * How many overdue digests one task may produce. A daily reminder about the same
 * missed deadline, repeated forever, trains a person to ignore the inbox; the cap
 * is the documented policy (3F), not a tuning knob left implicit.
 */
export const OVERDUE_DIGEST_MAX_PER_TASK = 3;
