/**
 * Unit tests for the pure parts of the job engine and the reminder planner.
 *
 * The claim race, lease recovery and restart behaviour need a real database and
 * live in `tests/integration/jobs.test.ts`. What is tested here is the arithmetic
 * that a database cannot check: the retry ladder and the offset-to-UTC conversion,
 * including the daylight-saving cases the roadmap names explicitly.
 */
import { describe, expect, it } from "vitest";

import { backoffMs, canTransition } from "@/lib/jobs";
import {
  STANDARD_OFFSETS,
  fireAtForOffset,
  parseOffsetList,
  planRowsFor,
  standardOffsets,
} from "@/lib/reminders";
import { expandSeries } from "@/lib/recurrence";

describe("backoff ladder", () => {
  it("grows exponentially from the base", () => {
    // No jitter (random() === 0.5 is the midpoint, which cancels the spread).
    const at = (attempt: number) => backoffMs(attempt, () => 0.5);
    expect(at(1)).toBe(30_000);
    expect(at(2)).toBe(60_000);
    expect(at(3)).toBe(120_000);
    expect(at(4)).toBe(240_000);
  });

  it("caps at the maximum instead of growing without bound", () => {
    const at = (attempt: number) => backoffMs(attempt, () => 0.5);
    expect(at(30)).toBe(6 * 60 * 60 * 1000);
  });

  it("stays inside the jitter band on either side", () => {
    // Jitter exists so retrying workers do not synchronise on an outage. The
    // sequence is not specified, only its bounds — which is what these assert.
    const grown = 30_000;
    const low = backoffMs(1, () => 0);
    const high = backoffMs(1, () => 1);
    expect(low).toBe(grown * 0.8);
    expect(high).toBe(grown * 1.2);
    for (const random of [0, 0.25, 0.5, 0.75, 1]) {
      const value = backoffMs(3, () => random);
      expect(value).toBeGreaterThanOrEqual(120_000 * 0.8);
      expect(value).toBeLessThanOrEqual(120_000 * 1.2);
    }
  });

  it("never returns a negative delay for attempt zero", () => {
    // Attempt 0 means "no previous attempt"; the ladder still has to be a delay.
    expect(backoffMs(0, () => 0)).toBeGreaterThanOrEqual(0);
  });
});

describe("job state transitions", () => {
  it("allows the transitions the engine performs", () => {
    expect(canTransition("queued", "running")).toBe(true);
    expect(canTransition("running", "succeeded")).toBe(true);
    expect(canTransition("running", "queued")).toBe(true);
    expect(canTransition("failed", "queued")).toBe(true);
  });

  it("refuses to resurrect a finished job", () => {
    // `succeeded` and `cancelled` are terminal: a re-plan must not make a delivered
    // reminder pending again, and a cancelled one must stay cancelled.
    expect(canTransition("succeeded", "queued")).toBe(false);
    expect(canTransition("cancelled", "queued")).toBe(false);
    expect(canTransition("succeeded", "running")).toBe(false);
  });
});

describe("reminder offsets", () => {
  it("exposes the standard set the settings screen offers", () => {
    expect(standardOffsets()).toEqual([...STANDARD_OFFSETS]);
    expect(STANDARD_OFFSETS).toEqual([0, 15, 30, 60, 1440, 10080]);
  });

  it("parses a stored list, dropping junk rather than guessing", () => {
    expect(parseOffsetList("[0,15,60]")).toEqual([0, 15, 60]);
    expect(parseOffsetList('[0,"x",-5,99999]')).toEqual([-5, 0]);
    expect(parseOffsetList("not json")).toEqual([]);
    expect(parseOffsetList("[3,3,15]")).toEqual([3, 15]);
  });

  it("subtracts the offset from the stored instant", () => {
    // Instants are stored UTC, so this is a subtraction — the timezone is applied
    // when the item is *entered* and when it is *displayed*, never here.
    expect(fireAtForOffset("2026-06-01T12:00:00.000Z", 15)).toBe("2026-06-01T11:45:00.000Z");
    expect(fireAtForOffset("2026-06-01T12:00:00.000Z", 0)).toBe("2026-06-01T12:00:00.000Z");
    expect(fireAtForOffset("2026-03-01T00:00:00.000Z", 1440)).toBe("2026-02-28T00:00:00.000Z");
  });

  it("refuses an invalid instant instead of storing NaN", () => {
    expect(() => fireAtForOffset("not-a-date", 15)).toThrow();
  });

  it("refuses an offset outside the schema's bound", () => {
    expect(() => fireAtForOffset("2026-06-01T12:00:00.000Z", 99999)).toThrow();
  });
});

describe("reminder planning", () => {
  const base = { userId: "u1", subjectType: "event" as const, subjectId: "e1" };

  it("plans one row per offset that has not passed", () => {
    const rows = planRowsFor({
      ...base,
      startsAt: "2026-06-01T12:00:00.000Z",
      offsets: [0, 15],
      now: new Date("2026-06-01T11:00:00.000Z"),
    });
    expect(rows.map((row) => [row.offsetMinutes, row.fireAt])).toEqual([
      [0, "2026-06-01T12:00:00.000Z"],
      [15, "2026-06-01T11:45:00.000Z"],
    ]);
  });

  it("drops a reminder whose instant has already passed", () => {
    // Planning after the fact must not enqueue a reminder for a moment that is
    // gone: the worker would send it immediately, which is worse than silence.
    const rows = planRowsFor({
      ...base,
      startsAt: "2026-06-01T12:00:00.000Z",
      offsets: [90, 60],
      now: new Date("2026-06-01T10:45:00.000Z"),
    });
    // 90 minutes before is 10:30, already gone; 60 minutes before is 11:00, still ahead.
    expect(rows.map((row) => row.offsetMinutes)).toEqual([60]);
  });

  it("carries the occurrence key so a series can be re-planned per instance", () => {
    const rows = planRowsFor({
      ...base,
      occurrenceKey: "2026-06-01T09:00:00.000Z",
      startsAt: "2026-06-01T09:00:00.000Z",
      offsets: [15],
      now: new Date("2026-06-01T08:00:00.000Z"),
    });
    expect(rows[0]?.occurrenceKey).toBe("2026-06-01T09:00:00.000Z");
  });

  it("plans nothing for empty offsets", () => {
    expect(planRowsFor({ ...base, startsAt: "2026-06-01T12:00:00.000Z", offsets: [] })).toEqual([]);
  });
});

describe("reminder instants across a DST transition", () => {
  /**
   * The roadmap asks for DST-correct `fire_at`. The correctness does not live in
   * the offset arithmetic — that is a subtraction on a stored UTC instant — it
   * lives in the occurrence instants the planner is given, so that is what is
   * tested here: a daily 09:00 series across Asia/Jerusalem's spring-forward must
   * keep the *wall clock*, and the reminders follow those instants.
   */
  const TZ = "Asia/Jerusalem";

  function dailySeries(): ReturnType<typeof expandSeries> {
    return expandSeries({
      anchor: { ms: Date.parse("2026-03-25T09:00:00Z"), text: "2026-03-25T09:00:00" },
      durationMs: 60 * 60 * 1000,
      zone: TZ,
      rule: {
        freq: "DAILY",
        interval: 1,
        byDay: [],
        byMonth: [],
        byMonthDay: [],
        count: null,
        until: null,
        exdates: [],
      },
      windowStart: Date.parse("2026-03-25T00:00:00Z"),
      windowEnd: Date.parse("2026-03-31T00:00:00Z"),
    });
  }

  it("keeps 09:00 local on every day of the transition", () => {
    const expansion = dailySeries();
    expect(expansion.status).toBe("ok");
    const walls = expansion.occurrences.map((occurrence) => occurrence.wallStart.slice(11, 16));
    expect(walls).toEqual(["09:00", "09:00", "09:00", "09:00", "09:00", "09:00"]);
  });

  it("moves the instants by the hour the clocks change", () => {
    const expansion = dailySeries();
    const instants = expansion.occurrences.map((occurrence) => occurrence.startAt);
    // 2026-03-27 is the Israeli spring-forward. Before it the zone is UTC+2,
    // after it UTC+3, so the same wall clock is an hour later in UTC.
    expect(instants[0]).toBe("2026-03-25T07:00:00.000Z");
    expect(instants[2]).toBe("2026-03-27T06:00:00.000Z");
  });

  it("produces reminder instants that stay 15 minutes ahead of each occurrence", () => {
    const expansion = dailySeries();
    const transition = expansion.occurrences[2];
    expect(transition).toBeDefined();
    if (!transition) return;
    expect(fireAtForOffset(transition.startAt, 15)).toBe("2026-03-27T05:45:00.000Z");
  });
});
