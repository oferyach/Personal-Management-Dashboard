import { describe, expect, it } from "vitest";

import { readDateTimeField } from "@/lib/localInput";
import { composeLocalInput, wallParts } from "@/lib/dateFormat";

/**
 * Reading the datetime picker back.
 *
 * `DateTimeField` renders a single `DD/MM/YYYY HH:mm` text stamp, so the picker submits
 * that wall clock in the reader's zone. The server still accepts the `YYYY-MM-DDTHH:MM`
 * shape a native control would have sent and the legacy five-part shape
 * (`start__day` … `start__minute`) the old picker sent, and these tests cover every
 * seam: each shape must re-assemble into the same wall clock, and a half-filled or
 * absent field must not be padded into an arbitrary moment.
 */
const TZ = "Asia/Jerusalem";

function form(entries: [string, string][]): FormData {
  const data = new FormData();
  for (const [key, value] of entries) data.append(key, value);
  return data;
}

function parts(day: string, month: string, year: string, hour: string, minute: string) {
  return form([
    ["start__day", day],
    ["start__month", month],
    ["start__year", year],
    ["start__hour", hour],
    ["start__minute", minute],
  ]);
}

describe("readDateTimeField", () => {
  it("re-assembles a complete picker into the reader's wall clock", async () => {
    // 14:05 in Asia/Jerusalem in December is UTC+2, so 12:05Z.
    const iso = readDateTimeField(parts("14", "12", "2026", "14", "05"), "start", TZ);
    expect(new Date(iso as string).toISOString()).toBe("2026-12-14T12:05:00.000Z");
  });

  it("zero-pads single-digit parts instead of reading them as another field", () => {
    // Without padding this is 2026-3-4, which a parser may read as March 4 or April 3.
    const iso = readDateTimeField(parts("4", "3", "2026", "9", "5"), "start", TZ);
    const date = new Date(iso as string);
    expect(date.toISOString()).toMatch(/^2026-03-0[34]T/);
    expect(iso).toMatch(/T0[67]:05/);
  });

  it("keeps 24-hour hours, including midnight and midday", () => {
    const midnight = readDateTimeField(parts("14", "12", "2026", "00", "00"), "start", TZ);
    const midday = readDateTimeField(parts("14", "12", "2026", "12", "00"), "start", TZ);
    expect(new Date(midnight as string).toISOString()).toBe("2026-12-13T22:00:00.000Z");
    expect(new Date(midday as string).toISOString()).toBe("2026-12-14T10:00:00.000Z");
  });

  it("returns nothing for a half-filled field rather than guessing a day", () => {
    // Padding a missing day into "01" would invent a date the reader never chose.
    expect(
      readDateTimeField(
        form([
          ["start__day", "14"],
          ["start__month", "12"],
        ]),
        "start",
        TZ,
      ),
    ).toBe("");
    expect(readDateTimeField(parts("14", "12", "2026", "14", ""), "start", TZ)).toBe("");
  });

  it("distinguishes a field that was not submitted from one that was left empty", () => {
    // `undefined` means "not part of this patch", so a partial update cannot silently
    // clear a due date the caller never mentioned.
    expect(readDateTimeField(form([]), "start", TZ)).toBeUndefined();
    expect(readDateTimeField(parts("", "", "", "", ""), "start", TZ)).toBe("");
  });

  it("still accepts the value a datetime-local input would have sent", async () => {
    // The two shapes share one parser so actions can be migrated form by form.
    const viaPicker = readDateTimeField(parts("14", "12", "2026", "14", "05"), "start", TZ);
    const viaNative = readDateTimeField(form([["start", "2026-12-14T14:05"]]), "start", TZ);
    expect(viaPicker).toBe(viaNative);
  });

  it("refuses a calendar date that does not exist", () => {
    // JavaScript reads 31 February as 3 March rather than failing, so without a check the
    // picker turns a typo into a different day with nothing to show that it happened.
    expect(readDateTimeField(parts("31", "02", "2026", "10", "00"), "start", TZ)).toBe("");
    expect(readDateTimeField(parts("30", "02", "2026", "10", "00"), "start", TZ)).toBe("");
    // Month 13, not day 13: `parts` takes day first.
    expect(readDateTimeField(parts("14", "13", "2026", "10", "00"), "start", TZ)).toBe("");
    // A real 29 February still works: 2024 is a leap year.
    expect(readDateTimeField(parts("29", "02", "2024", "10", "00"), "start", TZ)).not.toBe("");
  });

  it("refuses an hour or minute outside the clock", () => {
    expect(readDateTimeField(parts("14", "12", "2026", "24", "00"), "start", TZ)).toBe("");
    expect(readDateTimeField(parts("14", "12", "2026", "10", "75"), "start", TZ)).toBe("");
  });
});

describe("the compact wall-clock field used by the task grid", () => {
  it("reads DD/MM/YYYY HH:mm and puts it in the reader's zone", () => {
    // 14:05 in Asia/Jerusalem in December is UTC+2. Read as MM/DD it would be 5 December.
    const iso = readDateTimeField(form([["due", "14/12/2026 14:05"]]), "due", TZ);
    expect(new Date(iso as string).toISOString()).toBe("2026-12-14T12:05:00.000Z");
  });

  it("zero-pads and ignores a trailing seconds field", () => {
    const iso = readDateTimeField(form([["due", "4/3/2026 9:05"]]), "due", TZ);
    expect(new Date(iso as string).toISOString()).toMatch(/^2026-03-0[34]T0[67]:05/);
    const withSeconds = readDateTimeField(form([["due", "14/12/2026 14:05:30"]]), "due", TZ);
    expect(new Date(withSeconds as string).toISOString()).toBe("2026-12-14T12:05:00.000Z");
  });

  it("does not read the American order as the same date", () => {
    // "05/12/2026" is 5 December here; if the order leaked it would be 12 May.
    const iso = readDateTimeField(form([["due", "05/12/2026 08:00"]]), "due", TZ);
    // 08:00 in Jerusalem is 06:00Z, still the 5th.
    expect(new Date(iso as string).getUTCMonth()).toBe(11);
    expect(new Date(iso as string).getUTCDate()).toBe(5);
  });

  it("leaves a value in another shape to the native parser", () => {
    const native = readDateTimeField(form([["due", "2026-12-14T14:05"]]), "due", TZ);
    expect(new Date(native as string).toISOString()).toBe("2026-12-14T12:05:00.000Z");
  });
});

describe("wallParts", () => {
  it("reads a datetime-local string as the wall clock it already is", () => {
    // `new Date("2026-12-14T09:00")` reads that as the *server's* local time, so a form
    // pre-filled from one would come back shifted by the server's offset from the reader's.
    expect(wallParts("2026-12-14T09:00")).toEqual({
      year: "2026",
      month: "12",
      day: "14",
      hour: "09",
      minute: "00",
    });
    expect(wallParts("2026-12-14 09:00")?.hour).toBe("09");
  });

  it("converts a real instant into the reader's zone instead", () => {
    const parts = wallParts("2026-12-14T07:00:00.000Z", "Asia/Jerusalem");
    expect(parts?.hour).toBe("09");
  });

  it("does not mistake an ISO instant for a wall clock", () => {
    // Both start with `YYYY-MM-DDTHH:mm`; only the missing `Z` makes it naive. Treating
    // the instant as naive would drop the zone and move the hour.
    const parts = wallParts("2026-12-14T07:00:00.000Z", "Asia/Jerusalem");
    expect(parts?.hour).not.toBe("07");
    expect(wallParts("2026-12-14T07:00:00.000+00:00", "Asia/Jerusalem")?.hour).toBe("09");
  });

  it("returns nothing for an empty value", () => {
    expect(wallParts(null)).toBeNull();
    expect(wallParts("")).toBeNull();
  });

  it("round-trips through composeLocalInput", () => {
    const parts = wallParts("2026-12-14T09:05", "UTC");
    expect(parts === null ? "" : composeLocalInput(parts)).toBe("2026-12-14T09:05");
  });
});
