/**
 * No `server-only` guard: `createNotification` is called from the worker process, which cannot resolve the Next-provided `server-only` package.
 */
import { randomUUID } from "node:crypto";

import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { getDb } from "@/db/client";
import { email_delivery_attempts, notifications, type NotificationKind } from "@/db/schema";
import { inWriteTransaction } from "@/lib/jobs";

/**
 * The in-app inbox (3H).
 *
 * Every function here takes a user id and puts it in the query. There is no
 * "current user" implicit in this module and no way to ask for someone else's
 * notifications: the ownership predicate is a parameter, not a lookup, which is
 * the same reasoning `listAssets` uses.
 *
 * The pipeline's exactly-once guarantee lives in `createNotification`'s dedupe
 * key. A reminder delivered twice produces two delivery attempts — that is the
 * honest record — and one inbox row.
 */

/** One page of an inbox. */
export interface NotificationListOptions {
  userId: string;
  /** `unread` filters on `read_at is null`; `all` is the default. */
  filter?: "all" | "unread" | "read";
  page?: number;
  pageSize?: number;
}

export interface NotificationRecord {
  id: string;
  kind: string;
  titleKey: string;
  bodyKey: string | null;
  params: Record<string, unknown>;
  subjectType: string | null;
  subjectId: string | null;
  readAt: string | null;
  createdAt: string;
}

export interface NotificationPage {
  items: NotificationRecord[];
  total: number;
  unread: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

/** Largest page the centre will serve, so a hand-edited `pageSize` cannot ask for everything. */
const MAX_PAGE_SIZE = 100;
const DEFAULT_PAGE_SIZE = 20;

function recordOf(row: typeof notifications.$inferSelect): NotificationRecord {
  let params: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(row.params);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      params = parsed as Record<string, unknown>;
    }
  } catch {
    // Unparseable parameters render as a message with no substitutions.
  }
  return {
    id: row.id,
    kind: row.kind,
    titleKey: row.titleKey,
    bodyKey: row.bodyKey,
    params,
    subjectType: row.subjectType,
    subjectId: row.subjectId,
    readAt: row.readAt,
    createdAt: row.createdAt,
  };
}

/** One page of one user's inbox, newest first. */
export function listNotifications(options: NotificationListOptions): NotificationPage {
  const db = getDb();
  const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, options.pageSize ?? DEFAULT_PAGE_SIZE));
  const page = Math.max(1, options.page ?? 1);

  const scope = [
    eq(notifications.userId, options.userId),
    options.filter === "unread"
      ? isNull(notifications.readAt)
      : options.filter === "read"
        ? sql`${notifications.readAt} is not null`
        : undefined,
  ].filter((clause): clause is NonNullable<typeof clause> => clause !== undefined);

  const total =
    db
      .select({ total: sql<number>`count(*)` })
      .from(notifications)
      .where(and(...scope))
      .get()?.total ?? 0;

  const unread =
    db
      .select({ total: sql<number>`count(*)` })
      .from(notifications)
      .where(and(eq(notifications.userId, options.userId), isNull(notifications.readAt)))
      .get()?.total ?? 0;

  const rows = db
    .select()
    .from(notifications)
    .where(and(...scope))
    .orderBy(desc(notifications.createdAt), desc(notifications.id))
    .limit(pageSize)
    .offset((page - 1) * pageSize)
    .all();

  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  return {
    items: rows.map(recordOf),
    total: Number(total),
    unread: Number(unread),
    page: Math.min(page, totalPages),
    pageSize,
    totalPages,
  };
}

export interface CreateNotificationInput {
  userId: string;
  kind: NotificationKind;
  titleKey: string;
  bodyKey?: string | null;
  params?: Record<string, unknown>;
  subjectType?: "event" | "task" | "project" | "asset" | null;
  subjectId?: string | null;
  /** Unique per user. Omit only for a notification that is meant to repeat. */
  dedupeKey?: string;
  deliveryAttemptId?: string | null;
}

/**
 * Adds one notification, or returns the existing row when the key is taken.
 *
 * The duplicate is not an error: the delivery pipeline may run twice for one
 * reminder, and the reader should see one message. `created: false` tells the
 * caller nothing happened so it does not, say, send a second email.
 */
export function createNotification(input: CreateNotificationInput): {
  id: string;
  created: boolean;
} {
  const db = getDb();
  const key = input.dedupeKey ?? `ad-hoc:${randomUUID()}`;

  const existing = db
    .select({ id: notifications.id })
    .from(notifications)
    .where(and(eq(notifications.userId, input.userId), eq(notifications.dedupeKey, key)))
    .get();
  if (existing) return { id: existing.id, created: false };

  const id = randomUUID();
  db.insert(notifications)
    .values({
      id,
      userId: input.userId,
      kind: input.kind,
      titleKey: input.titleKey,
      bodyKey: input.bodyKey ?? null,
      params: JSON.stringify(input.params ?? {}),
      subjectType: input.subjectType ?? null,
      subjectId: input.subjectId ?? null,
      deliveryAttemptId: input.deliveryAttemptId ?? null,
      dedupeKey: key,
      createdAt: new Date().toISOString(),
    })
    .run();

  return { id, created: true };
}

/** Marks one notification read. Returns false when it was not the caller's. */
export function markNotificationRead(userId: string, notificationId: string): boolean {
  const changed = getDb()
    .update(notifications)
    .set({ readAt: new Date().toISOString() })
    .where(
      and(
        eq(notifications.id, notificationId),
        eq(notifications.userId, userId),
        isNull(notifications.readAt),
      ),
    )
    .run();
  return changed.changes > 0;
}

/** Marks the whole inbox read. One statement, so a slow client cannot half-do it. */
export function markAllNotificationsRead(userId: string): number {
  const now = new Date().toISOString();
  const changed = getDb()
    .update(notifications)
    .set({ readAt: now })
    .where(and(eq(notifications.userId, userId), isNull(notifications.readAt)))
    .run();
  return changed.changes;
}

/**
 * Unread count for the sidebar badge.
 *
 * A dedicated count rather than `listNotifications().unread`: the shell renders on
 * every page, so it must not build a page of rows to learn one number. The
 * `(user_id, read_at)` index answers this directly.
 */
export function unreadCount(userId: string): number {
  const [row] = getDb()
    .select({ total: sql<number>`count(*)` })
    .from(notifications)
    .where(and(eq(notifications.userId, userId), isNull(notifications.readAt)))
    .all();
  return row?.total ?? 0;
}

/**
 * Deletes one notification.
 *
 * Scoped to the owner in the same statement, so guessing an id is not enough and
 * there is no read-then-delete window.
 */
export function deleteNotification(userId: string, notificationId: string): boolean {
  const changed = getDb()
    .delete(notifications)
    .where(and(eq(notifications.id, notificationId), eq(notifications.userId, userId)))
    .run();
  return changed.changes > 0;
}

/** Records a delivery attempt. Returns its id, for the notification mirror. */
export function recordDeliveryAttempt(input: {
  jobId?: string | null;
  reminderScheduleId?: string | null;
  recipient: string;
  subject: string;
  state: "sent" | "failed" | "skipped";
  error?: string | null;
  messageId?: string | null;
}): string {
  const id = randomUUID();
  getDb()
    .insert(email_delivery_attempts)
    .values({
      id,
      jobId: input.jobId ?? null,
      reminderScheduleId: input.reminderScheduleId ?? null,
      recipient: input.recipient,
      subject: input.subject,
      state: input.state,
      error: input.error?.slice(0, 300) ?? null,
      messageIds: input.messageId ?? null,
      createdAt: new Date().toISOString(),
    })
    .run();
  return id;
}

/** Failed deliveries, most recent first, for the admin view (3I). */
export function failedDeliveries(limit = 50): Array<{
  id: string;
  recipient: string;
  subject: string;
  error: string | null;
  createdAt: string;
}> {
  return getDb()
    .select({
      id: email_delivery_attempts.id,
      recipient: email_delivery_attempts.recipient,
      subject: email_delivery_attempts.subject,
      error: email_delivery_attempts.error,
      createdAt: email_delivery_attempts.createdAt,
    })
    .from(email_delivery_attempts)
    .where(eq(email_delivery_attempts.state, "failed"))
    .orderBy(desc(email_delivery_attempts.createdAt))
    .limit(limit)
    .all();
}

/**
 * Wraps a unit of delivery work in one write transaction.
 *
 * The attempt row and the inbox row are written together: a notification without
 * its attempt would make "was this sent?" unanswerable, and the reverse would put
 * a message in the inbox that no delivery record explains.
 */
export function inDeliveryTransaction<T>(work: () => T): T {
  return inWriteTransaction(work);
}
