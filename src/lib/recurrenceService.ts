/**
 * Recurrence service (packet 2F) — the only module that touches
 * `event_recurrence_rules` and `event_occurrence_exceptions`.
 *
 * ADR-0002 decisions 1 and 2 decide the shape:
 *
 * - The database stores a *rule* plus the zone it is read in, never a list of
 *   occurrences. An occurrence is virtual: it exists only inside a window the
 *   caller asked for, so `listOccurrences` is the read path and there is nothing
 *   to keep in sync when a rule changes.
 * - A cancellation is a *row* (`event_occurrence_exceptions`), not a rewrite of
 *   the rule text, so "which occurrences did this account cancel" stays queryable
 *   and cancelling one occurrence cannot corrupt the series.
 *
 * Two invariants from `src/lib/events.ts` carry over: the actor's view predicate
 * is part of every query (a guessed id is `not_found`, never a leak), and stored
 * instants are UTC `Date.toISOString()` text.
 */
import { and, eq } from "drizzle-orm";
import { randomUUID } from "crypto";
import { getDb } from "@/db/client";
import { event_occurrence_exceptions, event_recurrence_rules } from "@/db/schema";
import { ProductivityError, parseQueryWindow, requireResourceId } from "./productivity";
import { type Actor, authorize, can } from "./rbac";
import { recordActivity } from "./activity";
import { visibleEventOrThrow } from "./events";
import {
  MAX_RECURRENCE_EXDATES,
  type Occurrence,
  expandSeries,
  singleOccurrence,
  parseRuleText,
  validateRule,
  parseWall,
  ruleText,
  wallTextOf,
  type SeriesRule,
} from "./recurrence";

/** One stored rule, in the shape the read API returns. */
export interface RecurrenceRuleRecord {
  eventId: string;
  /** Canonical `RRULE` value — exactly what `ruleText()` writes. */
  rule: string;
  timezone: string;
  createdAt: string;
  updatedAt: string;
}

/** One virtual occurrence, with the key a UI can key a list on. */
export interface OccurrenceRecord {
  /** `eventId@wallStart`: stable across repeated reads of the same window. */
  key: string;
  startAt: string;
  endAt: string;
  wallStart: string;
  wallEnd: string;
  shiftedMs: number;
}

export interface OccurrencePage {
  eventId: string;
  timezone: string;
  window: { from: string; to: string };
  /** The stored rule, or null when the event is a single occurrence. */
  recurrence: RecurrenceRuleRecord | null;
  status: "ok" | "invalid" | "truncated";
  occurrences: OccurrenceRecord[];
  /** Set when `status` is `"truncated"`. */
  dropped?: number;
  /** Set when `status` is `"invalid"`: why the series cannot be expanded. */
  reason?: string;
}

/**
 * The rule for one event, read in the zone the event actually uses.
 *
 * `event_recurrence_rules.timezone` is a copy required by ADR-0002 decision 1 —
 * a rule without the zone it is read in is meaningless — but the event row is
 * the single source of a zone, and `updateEvent` may change it without touching
 * this table. A copy that lags is repaired here, on the only path that reads it,
 * so a series is never expanded in a zone its event no longer uses.
 */
async function ruleOf(
  eventId: string,
  eventTimezone: string,
): Promise<RecurrenceRuleRecord | null> {
  const [row] = await getDb()
    .select()
    .from(event_recurrence_rules)
    .where(eq(event_recurrence_rules.eventId, eventId))
    .limit(1);
  if (row === undefined) return null;
  if (row.timezone !== eventTimezone) {
    await getDb()
      .update(event_recurrence_rules)
      .set({ timezone: eventTimezone })
      .where(eq(event_recurrence_rules.eventId, eventId));
  }
  return {
    eventId: row.eventId,
    rule: row.rule,
    timezone: eventTimezone,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Wall stamps cancelled for one event, ascending and canonical. */
async function exceptionWallsOf(eventId: string): Promise<string[]> {
  const rows = await getDb()
    .select({ wall: event_occurrence_exceptions.wall })
    .from(event_occurrence_exceptions)
    .where(eq(event_occurrence_exceptions.eventId, eventId))
    .orderBy(event_occurrence_exceptions.wall);
  return rows.map((row) => row.wall);
}

/**
 * Resolve the edit rights for one event the actor can see.
 *
 * Same order as `updateEvent`: an actor with no edit grant at all gets the real
 * 403 from `authorize`, and an actor who can see but not touch another account's
 * event gets `not_authorized` rather than a silent no-op.
 */
async function editableEventOrThrow(actor: Actor, eventId: unknown): Promise<EventRowLike> {
  const holdsAny = await can(actor, "calendar.edit.any");
  if (!holdsAny && !(await can(actor, "calendar.edit.own"))) {
    await authorize(actor, "calendar.edit.own");
  }
  const row = await visibleEventOrThrow(actor, eventId);
  if (row.ownerUserId !== actor.userId && !holdsAny) {
    throw new ProductivityError("not_authorized", "This event belongs to another account.");
  }
  return row;
}

/** The subset of an `events` row this service needs. */
interface EventRowLike {
  id: string;
  ownerUserId: string;
  startAt: string;
  endAt: string;
  timezone: string;
}

/**
 * Validate a rule the caller sent.
 *
 * A rule arrives as `RRULE` text — the same string the column stores — and is
 * accepted either as the property object the UI works with or in the canonical
 * spelling `ruleText()` produces, so a client cannot smuggle a property the engine
 * would ignore and `.ics` export (2.5) would then reinterpret. `EXDATE` is rejected
 * either way: cancellations are rows in `event_occurrence_exceptions`, which is
 * what keeps them queryable.
 */
function requireRuleText(value: unknown): string {
  const parsed = typeof value === "string" ? parseRuleText(value) : validateRule(value);
  if (!parsed.ok) {
    throw new ProductivityError(
      "invalid_recurrence",
      `Recurrence rule rejected: ${parsed.reason}.`,
    );
  }
  if (parsed.rule.exdates.length > 0) {
    throw new ProductivityError(
      "invalid_recurrence",
      "Cancelled occurrences are stored as exceptions, not as EXDATE in the rule.",
    );
  }
  return ruleText(parsed.rule);
}

/**
 * Store or replace one event's rule.
 *
 * The zone is copied from the event row rather than taken from the caller: one
 * event has one zone, and a rule read in a different zone than the anchor would
 * expand to instants the user never chose. Upsert on `event_id`, so two tabs
 * cannot create two rules for one series.
 */
export async function setRecurrence(
  actor: Actor,
  input: { actor: Actor; eventId: unknown; rule: unknown },
): Promise<RecurrenceRuleRecord> {
  const eventId = requireResourceId(input.eventId);
  const rule = requireRuleText(input.rule);
  const row = await editableEventOrThrow(actor, eventId);
  const now = new Date().toISOString();
  const [stored] = await getDb()
    .insert(event_recurrence_rules)
    .values({
      eventId,
      rule,
      timezone: row.timezone,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: event_recurrence_rules.eventId,
      set: { rule, timezone: row.timezone, updatedAt: now },
    })
    .returning({ eventId: event_recurrence_rules.eventId });
  if (stored === undefined) {
    throw new ProductivityError("not_found", "No such event.");
  }
  await recordActivity({
    actor,
    resourceType: "event",
    resourceId: eventId,
    action: "metadata_changed",
    detail: { rule },
  });
  const written = await ruleOf(eventId, row.timezone);
  if (written === null) {
    throw new ProductivityError("not_found", "No such event.");
  }
  return written;
}

/**
 * Read one event's stored rule. Read-only and visibility-scoped: an actor who
 * can see the event can see why it repeats, and an actor who cannot gets the
 * same `not_found` the event read gives.
 */
export async function getRecurrence(
  actor: Actor,
  input: { actor: Actor; eventId: unknown },
): Promise<RecurrenceRuleRecord | null> {
  const eventId = requireResourceId(input.eventId);
  const row = await visibleEventOrThrow(actor, eventId);
  return await ruleOf(eventId, row.timezone);
}

/** Remove a rule, turning the event back into a single occurrence. */
export async function clearRecurrence(
  actor: Actor,
  input: { actor: Actor; eventId: unknown },
): Promise<{ eventId: string; cleared: boolean }> {
  const eventId = requireResourceId(input.eventId);
  await editableEventOrThrow(actor, eventId);
  const rows = await getDb()
    .delete(event_recurrence_rules)
    .where(eq(event_recurrence_rules.eventId, eventId))
    .returning({ eventId: event_recurrence_rules.eventId });
  if (rows.length === 0) {
    throw new ProductivityError("not_found", "This event has no recurrence rule.");
  }
  await recordActivity({
    actor,
    resourceType: "event",
    resourceId: eventId,
    action: "metadata_changed",
    detail: { rule: null },
  });
  return { eventId, cleared: true };
}

/**
 * Cancel one occurrence of one event.
 *
 * The target is a wall stamp, not an instant: `19:00 Europe/Berlin` on a given
 * date is the same occurrence in every zone the caller might be sitting in, and
 * the DST fold that makes instants ambiguous never affects a wall stamp. The
 * stamp is canonicalised through `parseWall` so `2026-03-08T9:00:00` and
 * `2026-03-08T09:00:00` cannot become two rows for one occurrence. Idempotent:
 * cancelling twice returns the same row.
 */
export async function cancelOccurrence(
  actor: Actor,
  input: { actor: Actor; eventId: unknown; wall: unknown },
): Promise<{ eventId: string; wall: string; cancelled: true }> {
  const eventId = requireResourceId(input.eventId);
  const wall = parseWall(input.wall);
  if (wall === null) {
    throw new ProductivityError(
      "invalid_wall",
      "wall must be a local date and time as YYYY-MM-DDTHH:MM:SS.",
    );
  }
  await editableEventOrThrow(actor, eventId);
  await getDb()
    .insert(event_occurrence_exceptions)
    .values({
      id: randomUUID(),
      eventId,
      wall: wall.text,
      createdAt: new Date().toISOString(),
    })
    .onConflictDoNothing();
  await recordActivity({
    actor,
    resourceType: "event",
    resourceId: eventId,
    action: "metadata_changed",
    detail: { cancelled: wall.text },
  });
  return { eventId, wall: wall.text, cancelled: true };
}

/**
 * Restore a cancelled occurrence by deleting its exception row.
 *
 * This is the operation ADR-0002 decision 2 buys: nothing about the series was
 * rewritten when the occurrence was cancelled, so restoring it is a single
 * delete and the rest of the series is untouched by construction.
 */
export async function restoreOccurrence(
  actor: Actor,
  input: { actor: Actor; eventId: unknown; wall: unknown },
): Promise<{ eventId: string; wall: string; restored: true }> {
  const eventId = requireResourceId(input.eventId);
  const wall = parseWall(input.wall);
  if (wall === null) {
    throw new ProductivityError(
      "invalid_wall",
      "wall must be a local date and time as YYYY-MM-DDTHH:MM:SS.",
    );
  }
  await editableEventOrThrow(actor, eventId);
  const rows = await getDb()
    .delete(event_occurrence_exceptions)
    .where(
      and(
        eq(event_occurrence_exceptions.eventId, eventId),
        eq(event_occurrence_exceptions.wall, wall.text),
      ),
    )
    .returning({ wall: event_occurrence_exceptions.wall });
  if (rows.length === 0) {
    throw new ProductivityError("not_found", "This occurrence is not cancelled.");
  }
  await recordActivity({
    actor,
    resourceType: "event",
    resourceId: eventId,
    action: "metadata_changed",
    detail: { restored: wall.text },
  });
  return { eventId, wall: wall.text, restored: true };
}

/**
 * Expand one event's occurrences inside a window.
 *
 * The window is instants (`from`/`to`) because callers page through time, while
 * the series is expanded in wall space and resolved per occurrence — that is
 * what keeps a DST gap from shifting the whole rest of the series. Exceptions
 * are merged into the rule's `EXDATE` list before expansion, which is the same
 * wall-space mechanism the engine uses internally, so a cancelled occurrence is
 * absent from the page rather than flagged in it.
 *
 * A stored rule that no longer parses returns `status: "invalid"` with the
 * reason instead of throwing: the event itself is still real and still listable,
 * and a UI can show why its series is not drawn.
 */
export async function listOccurrences(
  actor: Actor,
  input: { actor: Actor; eventId: unknown; from: unknown; to: unknown },
): Promise<OccurrencePage> {
  const eventId = requireResourceId(input.eventId);
  const window = parseQueryWindow({ from: input.from, to: input.to });
  const row = await visibleEventOrThrow(actor, eventId);
  const stored = await ruleOf(eventId, row.timezone);
  const windowStart = Date.parse(window.from);
  const windowEnd = Date.parse(window.to);

  const page: OccurrencePage = {
    eventId,
    timezone: row.timezone,
    window: { from: window.from, to: window.to },
    recurrence: stored,
    status: "ok",
    occurrences: [],
  };

  const startMs = Date.parse(row.startAt);
  const endMs = Date.parse(row.endAt);
  if (Number.isNaN(startMs) || Number.isNaN(endMs)) {
    // A stored row this broken is a data fault, not a caller error.
    throw new ProductivityError("not_found", "No such event.");
  }

  if (stored === null) {
    const one = singleOccurrence(row.startAt, row.endAt, row.timezone);
    // Same rule the engine applies to a series: an occurrence counts when its
    // start instant falls inside the window, so an event that started before
    // the window is not repeated inside it.
    if (one !== null) {
      const startMs = Date.parse(one.startAt);
      if (startMs >= windowStart && startMs < windowEnd) {
        page.occurrences = [toRecord(eventId, one)];
      }
    }
    return page;
  }

  const parsed = parseRuleText(stored.rule);
  if (!parsed.ok) {
    return { ...page, status: "invalid", reason: parsed.reason };
  }
  const exceptions = await exceptionWallsOf(eventId);
  const exdates = [...new Set([...parsed.rule.exdates, ...exceptions])].sort();
  if (exdates.length > MAX_RECURRENCE_EXDATES) {
    return {
      ...page,
      status: "invalid",
      reason: `more than ${MAX_RECURRENCE_EXDATES} exceptions on one series`,
    };
  }
  const anchor = parseWall(wallTextOf(startMs, row.timezone));
  if (anchor === null) {
    return { ...page, status: "invalid", reason: "zone_unavailable" };
  }
  const expanded = expandSeries({
    anchor,
    durationMs: endMs - startMs,
    zone: row.timezone,
    rule: { ...parsed.rule, exdates } as SeriesRule,
    windowStart,
    windowEnd,
  });
  if (expanded.status === "invalid") {
    return { ...page, status: "invalid", reason: expanded.reason };
  }
  const occurrences = expanded.occurrences.map((occurrence) => toRecord(eventId, occurrence));
  const dropped = expanded.dropped ?? 0;
  if (dropped > 0) {
    return { ...page, status: "truncated", occurrences, dropped };
  }
  return { ...page, occurrences };
}

/** Stamp one occurrence with the key a list can be keyed on. */
function toRecord(eventId: string, occurrence: Occurrence): OccurrenceRecord {
  return {
    key: `${eventId}@${occurrence.wallStart}`,
    startAt: occurrence.startAt,
    endAt: occurrence.endAt,
    wallStart: occurrence.wallStart,
    wallEnd: occurrence.wallEnd,
    shiftedMs: occurrence.shiftedMs,
  };
}
