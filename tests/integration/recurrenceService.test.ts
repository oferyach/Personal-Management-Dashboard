import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";

import { closeDatabase, getDb } from "@/db/client";
import { event_recurrence_rules } from "@/db/schema";
import { createFirstAdmin } from "@/lib/adminBootstrap";
import { ProductivityError } from "@/lib/productivity";
import { resetAuthInstance } from "@/lib/auth";
import { addParticipant, createEvent, updateEvent } from "@/lib/events";
import { activityForResource } from "@/lib/activity";
import { type Actor } from "@/lib/rbac";
import {
  cancelOccurrence,
  clearRecurrence,
  getRecurrence,
  listOccurrences,
  restoreOccurrence,
  setRecurrence,
} from "@/lib/recurrenceService";
import { resetTestDatabase } from "../helpers/testDb";

/**
 * Packet 2F integration half: the recurrence service against real seeded roles.
 * The engine's own tests prove the wall/instant sandwich; these tests prove the
 * service around it — that a rule is stored once per event, that a cancellation
 * is a wall stamp rather than an instant, that a broken stored rule is reported
 * rather than thrown, and that who may change a series is the resolver's call.
 */

const PASSWORD = "Recurrence-Service-Password-2026!";

function actorFor(user: { id: string; role: Actor["role"] }): Actor {
  return {
    userId: user.id,
    role: user.role,
    twoFactorEnabled: true,
    sessionFresh: true,
  };
}

/** Returns the machine-readable reason, or null when the call succeeded. */
async function reasonOf(promise: Promise<unknown>): Promise<string | null> {
  try {
    await promise;
    return null;
  } catch (error) {
    expect(error, String(error)).toBeInstanceOf(ProductivityError);
    return (error as ProductivityError).reason;
  }
}

const WALLS = (page: { occurrences: { wallStart: string }[] }): string[] =>
  page.occurrences.map((occurrence) => occurrence.wallStart);

const STARTS = (page: { occurrences: { startAt: string }[] }): string[] =>
  page.occurrences.map((occurrence) => occurrence.startAt);

let host: Actor;
let mate: Actor;
let stranger: Actor;
let weeklyId = "";
let dstId = "";
let plainId = "";
let boundedId = "";

beforeAll(async () => {
  resetTestDatabase("recurrence-service");
  resetAuthInstance();

  const owning = await createFirstAdmin({
    name: "Event Host",
    email: "recurrence-host@example.internal",
    password: PASSWORD,
    role: "user",
  });
  const invited = await createFirstAdmin({
    name: "Invited Mate",
    email: "recurrence-mate@example.internal",
    password: PASSWORD,
    role: "user",
  });
  const outsider = await createFirstAdmin({
    name: "Total Stranger",
    email: "recurrence-stranger@example.internal",
    password: PASSWORD,
    role: "user",
  });

  host = actorFor(owning);
  mate = actorFor(invited);
  stranger = actorFor(outsider);

  // 09:00 Berlin on 2026-11-25 is 08:00Z; Berlin stays +01:00 through December,
  // so this series has no transition inside it.
  weeklyId = (
    await createEvent(host, {
      actor: host,
      title: "Weekly sync",
      description: "Recurring standup",
      start: "2026-11-25T08:00:00.000Z",
      end: "2026-11-25T09:00:00.000Z",
      timezone: "Europe/Berlin",
    })
  ).id;
  // Asia/Jerusalem springs forward on 2026-03-27: +02:00 before, +03:00 after.
  dstId = (
    await createEvent(host, {
      actor: host,
      title: "Morning block",
      description: "Across the transition",
      start: "2026-03-26T07:00:00.000Z",
      end: "2026-03-26T10:00:00.000Z",
      timezone: "Asia/Jerusalem",
    })
  ).id;
  plainId = (
    await createEvent(host, {
      actor: host,
      title: "One-off",
      description: "No rule",
      start: "2026-11-25T08:00:00.000Z",
      end: "2026-11-25T09:00:00.000Z",
      timezone: "Europe/Berlin",
    })
  ).id;
  boundedId = (
    await createEvent(host, {
      actor: host,
      title: "Daily habit",
      description: "Long series",
      start: "2026-01-01T08:00:00.000Z",
      end: "2026-01-01T09:00:00.000Z",
      timezone: "UTC",
    })
  ).id;
  // The mate attends the weekly event, so they can see it and may not change
  // its series. The stranger never hears of it, so for them the event does not
  // exist at all — the same split the 2B reads make.
  await addParticipant(host, { actor: host, eventId: weeklyId, userId: mate.userId });
});

afterAll(async () => {
  await closeDatabase();
});

describe("setRecurrence / getRecurrence", () => {
  it("stores one canonical rule per event and replaces it on the next call", async () => {
    const first = await setRecurrence(host, {
      actor: host,
      eventId: weeklyId,
      rule: { freq: "WEEKLY", count: 4 },
    });
    expect(first.rule).to.equal("FREQ=WEEKLY;COUNT=4");
    expect(first.timezone).to.equal("Europe/Berlin");

    const second = await setRecurrence(host, {
      actor: host,
      eventId: weeklyId,
      rule: { freq: "WEEKLY", interval: 2, count: 3 },
    });
    expect(second.rule).to.equal("FREQ=WEEKLY;INTERVAL=2;COUNT=3");

    const rows = await getDb()
      .select()
      .from(event_recurrence_rules)
      .where(eq(event_recurrence_rules.eventId, weeklyId));
    expect(rows.length).to.equal(1);
    expect((await getRecurrence(host, { actor: host, eventId: weeklyId }))?.rule).to.equal(
      "FREQ=WEEKLY;INTERVAL=2;COUNT=3",
    );

    await setRecurrence(host, {
      actor: host,
      eventId: weeklyId,
      rule: { freq: "WEEKLY", count: 4 },
    });
  });

  it("rejects a rule the engine will not accept, with the engine's reason", async () => {
    expect(
      await reasonOf(
        setRecurrence(host, { actor: host, eventId: weeklyId, rule: { freq: "HOURLY", count: 4 } }),
      ),
    ).to.equal("invalid_recurrence");
    expect(
      await reasonOf(
        setRecurrence(host, {
          actor: host,
          eventId: weeklyId,
          rule: { freq: "DAILY", count: 4, bySetPos: [-1] },
        }),
      ),
    ).to.equal("invalid_recurrence");
    // `EXDATE` in the text is the smuggling attempt: cancellations are rows.
    expect(
      await reasonOf(
        setRecurrence(host, {
          actor: host,
          eventId: weeklyId,
          rule: "FREQ=DAILY;COUNT=4;EXDATE=20261202T090000",
        }),
      ),
    ).to.equal("invalid_recurrence");
    // A rejected rule leaves the stored one alone...
    expect((await getRecurrence(host, { actor: host, eventId: weeklyId }))?.rule).to.equal(
      "FREQ=WEEKLY;COUNT=4",
    );
    // ...and an event nobody gave a rule has none.
    const untouched = await createEvent(host, {
      actor: host,
      title: "Never expanded",
      description: "No series",
      start: "2026-03-01T08:00:00.000Z",
      end: "2026-03-01T09:00:00.000Z",
      timezone: "UTC",
    });
    expect(await getRecurrence(host, { actor: host, eventId: untouched.id })).to.equal(null);
  });

  it("refuses an actor who may not change the event", async () => {
    expect(
      await reasonOf(
        setRecurrence(mate, { actor: mate, eventId: weeklyId, rule: { freq: "DAILY", count: 2 } }),
      ),
    ).to.equal("not_authorized");
    // The stranger cannot see the event at all, so it is not theirs to report on.
    expect(
      await reasonOf(
        setRecurrence(stranger, {
          actor: stranger,
          eventId: weeklyId,
          rule: { freq: "DAILY", count: 2 },
        }),
      ),
    ).to.equal("not_found");
    expect(
      await reasonOf(
        setRecurrence(host, {
          actor: host,
          eventId: "00000000-0000-0000-0000-000000000000",
          rule: { freq: "DAILY", count: 2 },
        }),
      ),
    ).to.equal("not_found");
  });
});

describe("listOccurrences", () => {
  it("expands a weekly series inside a window in wall space", async () => {
    await setRecurrence(host, {
      actor: host,
      eventId: weeklyId,
      rule: { freq: "WEEKLY", count: 4 },
    });
    const page = await listOccurrences(host, {
      actor: host,
      eventId: weeklyId,
      from: "2026-11-24T00:00:00.000Z",
      to: "2026-12-10T00:00:00.000Z",
    });
    expect(page.status).to.equal("ok");
    expect(page.timezone).to.equal("Europe/Berlin");
    // 09:00 Berlin every week; the instants are 08:00Z because Berlin is +01:00.
    expect(WALLS(page)).to.deep.equal([
      "2026-11-25T09:00:00",
      "2026-12-02T09:00:00",
      "2026-12-09T09:00:00",
    ]);
    expect(STARTS(page)).to.deep.equal([
      "2026-11-25T08:00:00.000Z",
      "2026-12-02T08:00:00.000Z",
      "2026-12-09T08:00:00.000Z",
    ]);
    expect(page.occurrences[0]!.key).to.equal(`${weeklyId}@2026-11-25T09:00:00`);
  });

  it("keeps the local clock time across a DST transition while the instants drift", async () => {
    await setRecurrence(host, { actor: host, eventId: dstId, rule: { freq: "DAILY", count: 3 } });
    const page = await listOccurrences(host, {
      actor: host,
      eventId: dstId,
      from: "2026-03-26T00:00:00.000Z",
      to: "2026-03-29T00:00:00.000Z",
    });
    expect(WALLS(page)).to.deep.equal([
      "2026-03-26T09:00:00",
      "2026-03-27T09:00:00",
      "2026-03-28T09:00:00",
    ]);
    // Asia/Jerusalem is +02:00 before 2026-03-27 and +03:00 after, so the gap
    // between the first two instants is 23h, not 24h.
    expect(STARTS(page)).to.deep.equal([
      "2026-03-26T07:00:00.000Z",
      "2026-03-27T06:00:00.000Z",
      "2026-03-28T06:00:00.000Z",
    ]);
    const dstStarts = STARTS(page);
    expect(Date.parse(dstStarts[1]!) - Date.parse(dstStarts[0]!)).to.equal(23 * 3600_000);
  });

  it("refuses a window wider than the day limit rather than expanding forever", async () => {
    // The engine's own occurrence cap (MAX_SERIES_OCCURRENCES) is looser than
    // the service's window limit (MAX_QUERY_WINDOW_DAYS days), so through this
    // service a coarse series is bounded by the window first. A wider window
    // is refused outright instead of being quietly narrowed.
    expect(
      await reasonOf(
        listOccurrences(host, {
          actor: host,
          eventId: boundedId,
          from: "2026-01-01T00:00:00.000Z",
          to: "2027-01-15T00:00:00.000Z",
        }),
      ),
    ).to.equal("window_too_large");
  });

  it("accepts a rule with no COUNT or UNTIL and bounds it by the window", async () => {
    await setRecurrence(host, { actor: host, eventId: weeklyId, rule: { freq: "DAILY" } });
    const page = await listOccurrences(host, {
      actor: host,
      eventId: weeklyId,
      from: "2026-11-24T00:00:00.000Z",
      to: "2026-12-10T00:00:00.000Z",
    });
    expect(page.status).to.equal("ok");
    expect(page.occurrences.length).to.equal(15);
    await clearRecurrence(host, { actor: host, eventId: weeklyId });
  });

  it("reports a stored rule that no longer validates rather than throwing", async () => {
    // Written straight into the table: the CHECK allows `FREQ=*;COUNT=0`, so this
    // is what a read has to survive — a row no writer would produce, e.g. after
    // a hand edit or a restored dump. The rule stays visible to its owner; only
    // the expansion refuses it.
    const corruptId = (
      await createEvent(host, {
        actor: host,
        title: "Corrupted series",
        description: "Row written behind the service's back",
        start: "2026-11-25T08:00:00.000Z",
        end: "2026-11-25T09:00:00.000Z",
        timezone: "Europe/Berlin",
      })
    ).id;
    await getDb().insert(event_recurrence_rules).values({
      eventId: corruptId,
      rule: "FREQ=WEEKLY;COUNT=0",
      timezone: "Europe/Berlin",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const page = await listOccurrences(host, {
      actor: host,
      eventId: corruptId,
      from: "2026-11-24T00:00:00.000Z",
      to: "2026-12-10T00:00:00.000Z",
    });
    expect(page.status).to.equal("invalid");
    expect(page.reason).to.equal("rule_bound");
    expect(page.occurrences).to.deep.equal([]);
    expect((await getRecurrence(host, { actor: host, eventId: corruptId }))?.rule).to.equal(
      "FREQ=WEEKLY;COUNT=0",
    );
    await clearRecurrence(host, { actor: host, eventId: corruptId });
  });

  it("returns the single occurrence of an event with no rule, and none outside its window", async () => {
    const inside = await listOccurrences(host, {
      actor: host,
      eventId: plainId,
      from: "2026-11-24T00:00:00.000Z",
      to: "2026-12-10T00:00:00.000Z",
    });
    expect(inside.recurrence).to.equal(null);
    expect(STARTS(inside)).to.deep.equal(["2026-11-25T08:00:00.000Z"]);

    const outside = await listOccurrences(host, {
      actor: host,
      eventId: plainId,
      from: "2026-12-24T00:00:00.000Z",
      to: "2026-12-28T00:00:00.000Z",
    });
    expect(outside.occurrences).to.deep.equal([]);
  });
});

describe("cancelOccurrence / restoreOccurrence", () => {
  it("cancels one occurrence by its wall stamp and restores it", async () => {
    await setRecurrence(host, {
      actor: host,
      eventId: weeklyId,
      rule: { freq: "WEEKLY", count: 4 },
    });
    const cancelled = await cancelOccurrence(host, {
      actor: host,
      eventId: weeklyId,
      wall: "2026-12-02T09:00:00",
    });
    expect(cancelled.wall).to.equal("2026-12-02T09:00:00");

    const page = await listOccurrences(host, {
      actor: host,
      eventId: weeklyId,
      from: "2026-11-24T00:00:00.000Z",
      to: "2026-12-10T00:00:00.000Z",
    });
    expect(WALLS(page)).to.deep.equal(["2026-11-25T09:00:00", "2026-12-09T09:00:00"]);

    // Idempotent: the same stamp twice is one row.
    await cancelOccurrence(host, { actor: host, eventId: weeklyId, wall: "2026-12-02T09:00:00" });
    const restored = await restoreOccurrence(host, {
      actor: host,
      eventId: weeklyId,
      wall: "2026-12-02T09:00:00",
    });
    expect(restored.restored).to.equal(true);
    const again = await listOccurrences(host, {
      actor: host,
      eventId: weeklyId,
      from: "2026-11-24T00:00:00.000Z",
      to: "2026-12-10T00:00:00.000Z",
    });
    expect(WALLS(again)).to.deep.equal([
      "2026-11-25T09:00:00",
      "2026-12-02T09:00:00",
      "2026-12-09T09:00:00",
    ]);
  });

  it("cancels the wall the user points at, not the instant it happens to be", async () => {
    // The 2026-12-02 occurrence is 09:00 Berlin, which is 08:00 in UTC. Cancelling
    // the UTC stamp must therefore leave the series alone: a wall stamp means
    // "this date and time on the calendar", which is what a person means.
    await cancelOccurrence(host, { actor: host, eventId: weeklyId, wall: "2026-12-02T08:00:00" });
    const page = await listOccurrences(host, {
      actor: host,
      eventId: weeklyId,
      from: "2026-11-24T00:00:00.000Z",
      to: "2026-12-10T00:00:00.000Z",
    });
    expect(WALLS(page)).to.deep.equal([
      "2026-11-25T09:00:00",
      "2026-12-02T09:00:00",
      "2026-12-09T09:00:00",
    ]);
    await restoreOccurrence(host, { actor: host, eventId: weeklyId, wall: "2026-12-02T08:00:00" });
    expect(
      await reasonOf(
        restoreOccurrence(host, { actor: host, eventId: weeklyId, wall: "2026-12-02T08:00:00" }),
      ),
    ).to.equal("not_found");
  });

  it("refuses an actor who may not change the event, and a stamp that is not a wall clock", async () => {
    expect(
      await reasonOf(
        cancelOccurrence(mate, { actor: mate, eventId: weeklyId, wall: "2026-12-02T09:00:00" }),
      ),
    ).to.equal("not_authorized");
    expect(
      await reasonOf(
        cancelOccurrence(stranger, {
          actor: stranger,
          eventId: weeklyId,
          wall: "2026-12-02T09:00:00",
        }),
      ),
    ).to.equal("not_found");
    expect(
      await reasonOf(
        cancelOccurrence(host, { actor: host, eventId: weeklyId, wall: "2026-12-02T09:00:00Z" }),
      ),
    ).to.equal("invalid_wall");
    expect(
      await reasonOf(
        cancelOccurrence(host, { actor: host, eventId: weeklyId, wall: "2026-12-02 09:00" }),
      ),
    ).to.equal("invalid_wall");
  });

  it("clears a rule once and leaves the event as a single occurrence", async () => {
    const cleared = await clearRecurrence(host, { actor: host, eventId: weeklyId });
    expect(cleared.cleared).to.equal(true);
    expect(await getRecurrence(host, { actor: host, eventId: weeklyId })).to.equal(null);
    expect(await reasonOf(clearRecurrence(host, { actor: host, eventId: weeklyId }))).to.equal(
      "not_found",
    );

    const page = await listOccurrences(host, {
      actor: host,
      eventId: weeklyId,
      from: "2026-11-24T00:00:00.000Z",
      to: "2026-12-10T00:00:00.000Z",
    });
    expect(STARTS(page)).to.deep.equal(["2026-11-25T08:00:00.000Z"]);
  });

  it("records the series changes in the event's activity", async () => {
    const entries = await activityForResource(host, {
      resourceType: "event",
      resourceId: weeklyId,
    });
    const actions = entries.map((entry) => entry.action);
    expect(actions).toContain("metadata_changed");
  });
});
/* ------------------------------------------------------------------ F-01: the rule's zone copy */

describe("a rule's zone copy against an event timezone change", () => {
  it("leaves the copy stale on write and repairs it on the next read", async () => {
    const created = await createEvent(host, {
      actor: host,
      title: "Zone moves",
      description: "The rule copy must follow the row",
      start: "2026-11-25T08:00:00.000Z",
      end: "2026-11-25T09:00:00.000Z",
      timezone: "Europe/Berlin",
    });
    const id = created.id;
    await setRecurrence(host, {
      actor: host,
      eventId: id,
      rule: "FREQ=WEEKLY",
    });

    const rawZone = async (): Promise<string> =>
      (
        await getDb()
          .select({ timezone: event_recurrence_rules.timezone })
          .from(event_recurrence_rules)
          .where(eq(event_recurrence_rules.eventId, id))
          .limit(1)
      )[0]!.timezone;

    expect(await rawZone()).to.equal("Europe/Berlin");

    await updateEvent(host, {
      actor: host,
      eventId: id,
      expectedUpdatedAt: created.updatedAt,
      timezone: "Asia/Jerusalem",
    });

    // `updateEvent` does not touch the recurrence table: the event row is the
    // source of a zone, and the copy is allowed to lag between writes.
    expect(await rawZone()).to.equal("Europe/Berlin");

    // The first read repairs it, in place, and reports the event's zone.
    const rule = await getRecurrence(host, { actor: host, eventId: id });
    expect(rule?.timezone).to.equal("Asia/Jerusalem");
    expect(await rawZone()).to.equal("Asia/Jerusalem");

    // And expansion reads the repaired zone: 08:00Z is 10:00 in Jerusalem in
    // November, not the 09:00 it was in Berlin.
    const page = await listOccurrences(host, {
      actor: host,
      eventId: id,
      from: "2026-11-24T00:00:00.000Z",
      to: "2026-12-10T00:00:00.000Z",
    });
    expect(WALLS(page)).to.deep.equal([
      "2026-11-25T10:00:00",
      "2026-12-02T10:00:00",
      "2026-12-09T10:00:00",
    ]);
  });
});

/* ------------------------------------------------------------------ F-03: the cap is defensive */

describe("the occurrence cap behind a service window", () => {
  it("expands a full-year daily series without truncating", async () => {
    const id = (
      await createEvent(host, {
        actor: host,
        title: "Year of days",
        description: "Widest window the service allows",
        start: "2026-01-01T08:00:00.000Z",
        end: "2026-01-01T09:00:00.000Z",
        timezone: "UTC",
      })
    ).id;
    await setRecurrence(host, {
      actor: host,
      eventId: id,
      rule: "FREQ=DAILY",
    });

    // MAX_QUERY_WINDOW_DAYS (366) is below MAX_SERIES_OCCURRENCES (730), so a
    // legal window can never be dense enough to reach the cap: `truncated` is
    // defensive here, and the cap itself is proven at engine level (2E).
    const page = await listOccurrences(host, {
      actor: host,
      eventId: id,
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-12-31T00:00:00.000Z",
    });
    expect(page.status).to.equal("ok");
    expect(page.dropped).toBeUndefined();
    expect(page.occurrences.length).to.equal(364);
  });
});
