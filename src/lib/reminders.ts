/**
 * No `server-only` guard: the planner runs inside the worker process, which has no Next.js runtime to provide that package.
 */
import { randomUUID } from "node:crypto";

import { and, eq, inArray, lt, sql } from "drizzle-orm";
import { getDb } from "@/db/client";
import { reminder_schedules, type ReminderSubject } from "@/db/schema";
import { inWriteTransaction } from "@/lib/jobs";

/**
 * Reminder planning (3E).
 *
 * The one idea that makes this module simple: **items store UTC instants**. An
 * event's `start_at` is an instant, a task's `due_at` is an instant, so a reminder
 * is `instant - offset` and nothing more. Timezones enter when a person types a
 * local time (`src/lib/localInput.ts`) and when an instant is displayed — never
 * here. That is why the DST correctness the roadmap demands is a property of the
 * occurrence instants (`src/lib/recurrence.ts`) rather than of this arithmetic,
 * and the tests say so rather than pretending otherwise.
 *
 * Planning is *replace*, not merge: re-planning an item cancels its pending rows
 * and inserts the current set. Merging would leave a reminder behind for an offset
 * the person just removed, and a cancelled row must stay cancelled.
 */

/** The offsets the settings screen offers: at the time, and before it. */
/** Re-exported so the planner stays the one place that lists the standard offsets. */
export { STANDARD_OFFSETS } from "@/lib/reminderOptions";
import { STANDARD_OFFSETS } from "@/lib/reminderOptions";

/** Widest offset the schema admits, in minutes (one week). */
export const MAX_OFFSET_MINUTES = 10080;

export function standardOffsets(): number[] {
  return [...STANDARD_OFFSETS];
}

/**
 * Reads a stored offset list.
 *
 * Anything unparseable yields an empty list rather than a default: a preference
 * that cannot be read should produce no reminders, and silently substituting the
 * standard set would send email somebody never asked for.
 */
export function parseOffsetList(raw: unknown): number[] {
  let value: unknown;
  try {
    value = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  const seen = new Set<number>();
  for (const entry of value) {
    if (typeof entry !== "number" || !Number.isFinite(entry)) continue;
    const minutes = Math.trunc(entry);
    if (Math.abs(minutes) > MAX_OFFSET_MINUTES) continue;
    seen.add(minutes);
  }
  return [...seen].sort((a, b) => a - b);
}

/**
 * The instant a reminder for `offsetMinutes` before `instantIso` fires.
 *
 * Negative offsets mean "after the item", which is how an overdue notice is
 * expressed without a second code path.
 */
export function fireAtForOffset(instantIso: string, offsetMinutes: number): string {
  const instant = Date.parse(instantIso);
  if (Number.isNaN(instant)) throw new Error("reminder: instant is not a valid date");
  if (!Number.isFinite(offsetMinutes) || Math.abs(offsetMinutes) > MAX_OFFSET_MINUTES) {
    throw new Error(`reminder: offset ${offsetMinutes} is out of range`);
  }
  return new Date(instant - offsetMinutes * 60_000).toISOString();
}

/** A stored reminder row. */
export type ReminderRow = typeof reminder_schedules.$inferSelect;

/** A reminder row before it is written. */
export interface PlannedReminder {
  id: string;
  userId: string;
  subjectType: ReminderSubject;
  subjectId: string;
  occurrenceKey: string | null;
  fireAt: string;
  offsetMinutes: number;
  createdAt: string;
  updatedAt: string;
}

export interface PlanInput {
  userId: string;
  subjectType: ReminderSubject;
  subjectId: string;
  /** Occurrence identity for a recurring event; null for a one-time item. */
  occurrenceKey?: string | null;
  /** The item's start or due instant, UTC. */
  startsAt: string;
  offsets: number[];
  /** Defaults to now. A parameter so the "already passed" rule is testable. */
  now?: Date;
}

/**
 * The rows one item should have, ignoring what it already has.
 *
 * A reminder whose instant is in the past is dropped. Sending it would mean
 * planning a minute late and delivering immediately, which for "15 minutes before
 * your meeting" is worse than not sending it at all.
 */
export function planRowsFor(input: PlanInput): PlannedReminder[] {
  const now = (input.now ?? new Date()).toISOString();
  const rows: PlannedReminder[] = [];
  for (const offset of input.offsets) {
    let fireAt: string;
    try {
      fireAt = fireAtForOffset(input.startsAt, offset);
    } catch {
      continue;
    }
    if (fireAt < now) continue;
    const stamp = new Date().toISOString();
    rows.push({
      id: randomUUID(),
      userId: input.userId,
      subjectType: input.subjectType,
      subjectId: input.subjectId,
      occurrenceKey: input.occurrenceKey ?? null,
      fireAt,
      offsetMinutes: offset,
      createdAt: stamp,
      updatedAt: stamp,
    });
  }
  return rows;
}

/**
 * Replaces the pending reminders for one item (or one occurrence of it).
 *
 * Cancel-then-insert rather than delete: a cancelled row is the record that a
 * reminder used to exist and was withdrawn, which is what makes "editing an event
 * cancels its reminders" observable in the database instead of only in behaviour.
 *
 * Insertion runs inside one write transaction with the cancellation, so a crash
 * cannot leave an item with neither its old nor its new reminders.
 */
export function replaceReminders(input: PlanInput): number {
  const rows = planRowsFor(input);
  const now = new Date().toISOString();

  inWriteTransaction(() => {
    const db = getDb();
    const scope = [
      eq(reminder_schedules.userId, input.userId),
      eq(reminder_schedules.subjectType, input.subjectType),
      eq(reminder_schedules.subjectId, input.subjectId),
      input.occurrenceKey
        ? eq(reminder_schedules.occurrenceKey, input.occurrenceKey)
        : sql`${reminder_schedules.occurrenceKey} is null`,
      eq(reminder_schedules.status, "pending"),
    ];
    db.update(reminder_schedules)
      .set({ status: "cancelled", cancelledAt: now, updatedAt: now })
      .where(and(...scope))
      .run();

    for (const row of rows) {
      db.insert(reminder_schedules)
        .values({ ...row, status: "pending" })
        .run();
    }
  });

  return rows.length;
}

/**
 * Cancels every pending reminder for an item.
 *
 * Called when the item is edited or deleted. An occurrence key narrows it to one
 * instance of a series.
 *
 * Without a key this cancels **all** occurrences, not only the rows whose key is
 * null. That distinction is not cosmetic: `planEventHorizon` stamps every event
 * reminder with the occurrence's start instant, so a no-key cancel that filtered on
 * `occurrence_key is null` would match nothing and leave a deleted event's
 * reminders pending forever. For a task the two are the same, because a task has no
 * occurrences.
 */
export function cancelReminders(
  subjectType: ReminderSubject,
  subjectId: string,
  occurrenceKey?: string | null,
): number {
  const db = getDb();
  const now = new Date().toISOString();
  const changed = db
    .update(reminder_schedules)
    .set({ status: "cancelled", cancelledAt: now, updatedAt: now })
    .where(
      and(
        eq(reminder_schedules.subjectType, subjectType),
        eq(reminder_schedules.subjectId, subjectId),
        occurrenceKey ? eq(reminder_schedules.occurrenceKey, occurrenceKey) : undefined,
        eq(reminder_schedules.status, "pending"),
      ),
    )
    .run();
  return changed.changes;
}

/** A pending reminder the due scan has picked up. */
export interface DueReminder {
  id: string;
  userId: string;
  subjectType: string;
  subjectId: string;
  fireAt: string;
}

/** Pending reminders that are due, oldest first, up to `limit`. */
export function dueReminders(now = new Date(), limit = 100): DueReminder[] {
  const rows = getDb()
    .select({
      id: reminder_schedules.id,
      userId: reminder_schedules.userId,
      subjectType: reminder_schedules.subjectType,
      subjectId: reminder_schedules.subjectId,
      fireAt: reminder_schedules.fireAt,
    })
    .from(reminder_schedules)
    .where(
      and(
        eq(reminder_schedules.status, "pending"),
        lt(reminder_schedules.fireAt, now.toISOString()),
      ),
    )
    .orderBy(reminder_schedules.fireAt, reminder_schedules.id)
    .limit(limit)
    .all();
  return rows;
}

/**
 * Marks a reminder as handed to the queue.
 *
 * `pending` → `sent` happens when the delivery job is *enqueued*, not when the
 * email leaves. That is the point: the reminder is durably represented by the job
 * now, so a crash between the two cannot produce a second one.
 */
export function markReminderSent(reminderId: string, jobId: string): boolean {
  const now = new Date().toISOString();
  const changed = getDb()
    .update(reminder_schedules)
    .set({ status: "sent", jobId, sentAt: now, updatedAt: now })
    .where(and(eq(reminder_schedules.id, reminderId), eq(reminder_schedules.status, "pending")))
    .run();
  return changed.changes > 0;
}

/** Reminders by id, for the delivery handler. */
export function remindersById(ids: readonly string[]): DueReminder[] {
  if (ids.length === 0) return [];
  return getDb()
    .select({
      id: reminder_schedules.id,
      userId: reminder_schedules.userId,
      subjectType: reminder_schedules.subjectType,
      subjectId: reminder_schedules.subjectId,
      fireAt: reminder_schedules.fireAt,
    })
    .from(reminder_schedules)
    .where(inArray(reminder_schedules.id, [...ids]))
    .all();
}

/**
 * Pending-reminder count per subject, for the "upcoming reminders" panel.
 *
 * The centre shows what is going to happen, not only what happened, so this reads
 * forward rather than at the inbox.
 */
export function upcomingReminders(userId: string, now = new Date(), limit = 20): ReminderRow[] {
  const rows = getDb()
    .select()
    .from(reminder_schedules)
    .where(
      and(
        eq(reminder_schedules.userId, userId),
        eq(reminder_schedules.status, "pending"),
        sql`${reminder_schedules.fireAt} >= ${now.toISOString()}`,
      ),
    )
    .orderBy(reminder_schedules.fireAt)
    .limit(limit)
    .all();
  return rows;
}

import {
  event_occurrence_exceptions,
  events,
  event_recurrence_rules,
  tasks,
  user_preferences,
} from "@/db/schema";
import { expandSeries, parseRuleText, type WallClock } from "@/lib/recurrence";

/**
 * Recurring reminders and the overdue policy (3F).
 *
 * The horizon is the design. A recurring event does not get one reminder row per
 * occurrence forever; the planner materialises a bounded window ahead — a month,
 * by default — and extends it on the next run. Extending is idempotent because
 * `replaceReminders` cancels pending rows per *occurrence* before inserting, so
 * re-planning an occurrence already covered changes nothing.
 *
 * The overdue policy, stated plainly because `README.md` §11 asks for it to be
 * documented: **an overdue event gets no reminder** (a meeting that started an
 * hour ago is not helped by an email about it), and **an overdue task produces at
 * most `OVERDUE_DIGEST_MAX_PER_TASK` digests**, one per day. An endless daily
 * reminder about the same missed deadline trains a person to ignore the inbox,
 * which defeats the feature.
 */

/** Days ahead the planner materialises. Bounded, and re-planned on every run. */
export const HORIZON_DAYS = 30;

/** The wall-clock anchor of a series, as `expandSeries` takes it. */
function wallFromInstant(iso: string): WallClock | null {
  const text = iso.slice(0, 19);
  const ms = Date.parse(`${text}Z`);
  if (Number.isNaN(ms)) return null;
  return { ms, text };
}

/**
 * The series' cancelled occurrences, as wall stamps.
 *
 * Read from the exceptions table rather than the rule text: ADR-0002 stores a
 * cancellation per wall stamp, and a series expanded without them would remind
 * somebody about the instance they deleted.
 */
function exdatesOf(eventId: string): string[] {
  return getDb()
    .select({ wall: event_occurrence_exceptions.wall })
    .from(event_occurrence_exceptions)
    .where(eq(event_occurrence_exceptions.eventId, eventId))
    .all()
    .map((row) => row.wall)
    .sort();
}

/**
 * Plans one recurring event's occurrences inside the horizon.
 *
 * Each occurrence gets its own reminders, keyed by its start instant, which is
 * what lets an edit to a single instance cancel that instance and leave the rest
 * of the series alone.
 */
export function planEventHorizon(
  userId: string,
  eventId: string,
  offsets: number[],
  now = new Date(),
): number {
  const db = getDb();
  const event = db
    .select({ startAt: events.startAt, timezone: events.timezone })
    .from(events)
    .where(eq(events.id, eventId))
    .get();
  if (!event) return 0;
  // No offsets means "remind me about nothing", which is not the same as "do nothing".
  // Returning early here left the rows a previous planning pass had already stored, so
  // muting an event cancelled nothing and it kept firing — the one thing the flag exists
  // to prevent. Cancelling is the whole of the work in that case.
  if (offsets.length === 0) {
    cancelReminders("event", eventId);
    return 0;
  }

  const windowStart = now.getTime();
  const windowEnd = windowStart + HORIZON_DAYS * 24 * 60 * 60 * 1000;
  const anchor = wallFromInstant(event.startAt);
  if (!anchor) return 0;

  // A single occurrence is the degenerate series: no rule row, one reminder set.
  const hasRule = db
    .select({ id: event_recurrence_rules.eventId })
    .from(event_recurrence_rules)
    .where(eq(event_recurrence_rules.eventId, eventId))
    .get();
  if (!hasRule) {
    return replaceReminders({
      userId,
      subjectType: "event",
      subjectId: eventId,
      occurrenceKey: event.startAt,
      startsAt: event.startAt,
      offsets,
      now,
    });
  }

  const ruleRow = db
    .select({ rule: event_recurrence_rules.rule })
    .from(event_recurrence_rules)
    .where(eq(event_recurrence_rules.eventId, eventId))
    .get();
  if (!ruleRow) return 0;

  // The stored text is canonical (the column only ever holds what `ruleText`
  // wrote), so a rejection here is a hand-edited row and is not planned.
  const parsed = parseRuleText(ruleRow.rule);
  if (!parsed.ok) return 0;

  const expansion = expandSeries({
    anchor,
    durationMs: 60 * 60 * 1000,
    zone: event.timezone,
    rule: { ...parsed.rule, exdates: exdatesOf(eventId) },
    windowStart,
    windowEnd,
  });
  if (expansion.status === "invalid") return 0;

  let planned = 0;
  for (const occurrence of expansion.occurrences) {
    planned += replaceReminders({
      userId,
      subjectType: "event",
      subjectId: eventId,
      occurrenceKey: occurrence.startAt,
      startsAt: occurrence.startAt,
      offsets,
      now,
    });
  }
  return planned;
}

/**
 * Which offsets one item should be reminded at.
 *
 * Three states, not two. An explicit mute wins over everything, so turning the profile
 * defaults on later cannot start notifying about something the owner silenced on
 * purpose; a stored offset overrides the profile; and no stored offset follows it.
 * The mute is a column of its own because `reminder_minutes` NULL already means
 * "follow my default" and 0 is a real answer ("at the time"), leaving no value in
 * that column able to mean "none".
 */
export function offsetsFor(
  reminderMinutes: number | null,
  reminderDisabled: boolean,
  fallback: () => number[],
): number[] {
  if (reminderDisabled) return [];
  return reminderMinutes !== null ? [reminderMinutes] : fallback();
}

/**
 * Plans one task's reminders.
 *
 * A task carries its own `reminder_minutes`; when it is null the owner's default
 * list is used, which is the precedence `README.md` §11 asks for — per-item
 * overrides win, and the user preference is the fallback.
 */
export function planTask(userId: string, taskId: string, now = new Date()): number {
  const db = getDb();
  const task = db
    .select({
      dueAt: tasks.dueAt,
      reminderMinutes: tasks.reminderMinutes,
      reminderDisabled: tasks.reminderDisabled,
      status: tasks.status,
    })
    .from(tasks)
    .where(and(eq(tasks.id, taskId), eq(tasks.ownerUserId, userId)))
    .get();
  if (!task || !task.dueAt) return 0;
  // A completed or cancelled task has nothing to be reminded about.
  if (task.status === "done" || task.status === "cancelled") {
    cancelReminders("task", taskId);
    return 0;
  }

  const offsets = offsetsFor(task.reminderMinutes, task.reminderDisabled, () =>
    defaultOffsetsFor(userId, "task"),
  );
  return replaceReminders({
    userId,
    subjectType: "task",
    subjectId: taskId,
    occurrenceKey: null,
    startsAt: task.dueAt,
    offsets,
    now,
  });
}

/** The owner's stored offset list for one subject kind. */
export function defaultOffsetsFor(userId: string, kind: "task" | "event"): number[] {
  const row = getDb()
    .select({
      task: user_preferences.defaultTaskReminderOffsets,
      calendar: user_preferences.defaultCalendarReminderOffsets,
    })
    .from(user_preferences)
    .where(eq(user_preferences.userId, userId))
    .get();
  if (!row) return [];
  return parseOffsetList(kind === "task" ? row.task : row.calendar);
}

/**
 * Re-plans everything one user owns, for the scheduled `reminder.plan` job.
 *
 * Only items inside the horizon are considered: planning the whole history of a
 * long-running installation would be work nobody asked for and nothing would use.
 */
export function planForUser(userId: string, now = new Date()): number {
  const db = getDb();
  const horizon = new Date(now.getTime() + HORIZON_DAYS * 24 * 60 * 60 * 1000).toISOString();
  let planned = 0;

  const upcoming = db
    .select({
      id: events.id,
      reminderMinutes: events.reminderMinutes,
      reminderDisabled: events.reminderDisabled,
    })
    .from(events)
    .where(and(eq(events.ownerUserId, userId), lt(events.startAt, horizon)))
    .all();
  for (const event of upcoming) {
    // The item's own offset wins, exactly as `planTask` does for tasks. Without this
    // the per-event column would be stored and never read.
    const offsets = offsetsFor(event.reminderMinutes, event.reminderDisabled, () =>
      defaultOffsetsFor(userId, "event"),
    );
    planned += planEventHorizon(userId, event.id, offsets, now);
  }

  const dueTasks = db
    .select({ id: tasks.id })
    .from(tasks)
    .where(
      and(eq(tasks.ownerUserId, userId), sql`${tasks.dueAt} is not null`, lt(tasks.dueAt, horizon)),
    )
    .all();
  for (const task of dueTasks) {
    planned += planTask(userId, task.id, now);
  }

  return planned;
}
