/**
 * The one date renderer for the whole app.
 *
 * There used to be eight private copies of `formatInstant` — one per page plus one in
 * the mail templates — and they had drifted: some printed the year and some did not,
 * some asked for a two-digit hour and some for a bare one, and the calendar page
 * passed no time zone at all, so its times were rendered in the *server's* zone while
 * every other screen used the reader's. A date that means one instant has to look the
 * same everywhere, so the variants are gone and this module is the only formatter.
 *
 * Dates are always `DD/MM/YYYY` and times always 24-hour. Both are deliberate and
 * both are assembled by hand from `formatToParts` rather than left to a locale:
 * passing `locale: "en-US"` to order month before day, or letting the browser choose
 * an AM/PM clock, would put the display back at the mercy of somebody else's
 * settings. The reader's own zone is still respected — that is a fact about them,
 * not a formatting convention.
 */

/** Fields every renderer here needs, in the zone the reader asked for. */
type Zone = string | null | undefined;

interface WallClockParts {
  day: string;
  month: string;
  year: string;
  hour: string;
  minute: string;
}

function partsOf(value: string | Date, timeZone: Zone): WallClockParts | null {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const options: Intl.DateTimeFormatOptions = {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    // `h23` rather than `h24`: midnight reads 00:00, not 24:00.
    hourCycle: "h23",
  };
  if (timeZone) options.timeZone = timeZone;
  const found = new Intl.DateTimeFormat("en-GB", options).formatToParts(date);
  const pick = (type: Intl.DateTimeFormatPartTypes): string =>
    found.find((part) => part.type === type)?.value ?? "";
  return {
    day: pick("day"),
    month: pick("month"),
    year: pick("year"),
    hour: pick("hour"),
    minute: pick("minute"),
  };
}

/**
 * `14/12/2026`, or `""` when there is nothing to show.
 *
 * An unreadable value renders as nothing rather than as the raw ISO string: the raw
 * string is what the machine island beside it already shows, and repeating it in the
 * human column is noise that also breaks the column's alignment.
 */
export function formatDate(iso: string | Date | null | undefined, timeZone?: Zone): string {
  if (iso === null || iso === undefined || iso === "") return "";
  const parts = partsOf(iso, timeZone);
  return parts === null ? "" : `${parts.day}/${parts.month}/${parts.year}`;
}

/** `08:05`, or `""` when there is nothing to show. */
export function formatTime(iso: string | Date | null | undefined, timeZone?: Zone): string {
  if (iso === null || iso === undefined || iso === "") return "";
  const parts = partsOf(iso, timeZone);
  return parts === null ? "" : `${parts.hour}:${parts.minute}`;
}

/** `14/12/2026, 08:05` in the reader's zone. */
export function formatInstant(iso: string | Date | null | undefined, timeZone?: Zone): string {
  const date = formatDate(iso, timeZone);
  if (date === "") return "";
  return `${date}, ${formatTime(iso, timeZone)}`;
}

/**
 * `14/12/2026 09:05` in the reader's zone — the same date and time as {@link formatInstant},
 * space-separated instead of comma.
 *
 * This is the editable format of the task grid's due cell, a dense table where the popup
 * `DateTimeField` renders does not fit. It is deliberately the exact shape
 * `wallTextToIsoShape` (localInput.ts) parses back, so what the reader sees in the field is
 * what the server re-reads: 24-hour, DD/MM/YYYY, in the reader's zone.
 */
export function formatWallText(iso: string | Date | null | undefined, timeZone?: Zone): string {
  const date = formatDate(iso, timeZone);
  if (date === "") return "";
  return `${date} ${formatTime(iso, timeZone)}`;
}

/**
 * The same two renderings for a `Date` that is *already* in the caller's zone.
 *
 * The calendar grid formats in the browser, where the instant has no stored time zone
 * to convert from — it is a wall clock the reader picked. Converting one of these
 * through `toISOString` would shift it by the offset and show the wrong hour, so the
 * client helpers take the parts straight from the `Date` with no zone argument.
 */
export function clockOf(date: Date): string {
  const parts = partsOf(date, null);
  return parts === null ? "" : `${parts.hour}:${parts.minute}`;
}

/** `14/12/2026` from a `Date` already in the caller's zone. */
export function dayOf(date: Date): string {
  const parts = partsOf(date, null);
  return parts === null ? "" : `${parts.day}/${parts.month}/${parts.year}`;
}

/**
 * The `value` a `datetime-local` input requires: the wall clock in `timeZone`, as
 * `YYYY-MM-DDTHH:mm` with no offset. Kept here because the display format and the
 * input format are two views of the same instant and drifting apart is how a form
 * comes back pre-filled with the wrong hour.
 */
export function toLocalInputValue(iso: string | Date | null | undefined, timeZone?: Zone): string {
  const parts = wallParts(iso, timeZone);
  return parts === null ? "" : composeLocalInput(parts);
}

/** One wall clock, split for a form that must be picked field by field. */
export interface WallParts {
  year: string;
  month: string;
  day: string;
  hour: string;
  minute: string;
}

/**
 * The wall clock behind an instant, in `timeZone`, as five strings.
 *
 * Exists so a form can be drawn as separate pickers. `<input type="datetime-local">`
 * would be one control, but its clock format is the browser's to decide — it has no
 * attribute for 24-hour — so a reader on an AM/PM system gets an AM/PM system, and the
 * hour they meant is wrong half the time.
 */
export function wallParts(
  value: string | Date | null | undefined,
  timeZone?: Zone,
): WallParts | null {
  if (value === null || value === undefined || value === "") return null;
  // A `datetime-local` string carries no offset, and `new Date` reads one as *the
  // server's* local time — so a form pre-filled from such a string would come back
  // shifted by the server's offset from the reader's. Read it as the wall clock it
  // already is, field by field, and there is no instant to convert.
  if (typeof value === "string") {
    // Anchored to the whole string: `2026-12-14T07:00:00.000Z` also *starts* with that
    // shape, and reading it as naive would drop the Z and shift the hour.
    const naive = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::\d{2}(\.\d+)?)?$/.exec(
      value.trim(),
    );
    if (naive !== null) {
      return {
        year: naive[1] ?? "",
        month: naive[2] ?? "",
        day: naive[3] ?? "",
        hour: naive[4] ?? "",
        minute: naive[5] ?? "",
      };
    }
  }
  const parts = partsOf(value, timeZone);
  return parts === null ? null : { ...parts };
}

/**
 * Re-assembles what {@link wallParts} split, back into the `YYYY-MM-DDTHH:mm` string the
 * service layer's wall-clock parser expects. Zero-padding matters: a month read back as
 * `3` rather than `03` is a different, and silently wrong, date.
 */
export function composeLocalInput(parts: WallParts): string {
  const pad = (n: string): string => n.padStart(2, "0");
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}T${pad(parts.hour)}:${pad(parts.minute)}`;
}

/** Every hour of a 24-hour day, zero-padded. */
export const HOURS_24 = Array.from({ length: 24 }, (_, h) => String(h).padStart(2, "0"));

/** Every minute of an hour, zero-padded. */
export const MINUTES_60 = Array.from({ length: 60 }, (_, m) => String(m).padStart(2, "0"));
