import "server-only";

/**
 * `<input type="datetime-local">` submits wall-clock time with no offset
 * (`2026-11-29T16:46`). The service layer only accepts ISO-8601 instants, so the
 * user's stored timezone has to be applied here — on the server, never in page
 * script (spec §4: the forms work with JS disabled).
 *
 * Returns `""` for anything that is not a parseable wall-clock value, so the
 * caller can treat "no due date" and "bad due date" the same way and let the
 * service reject it.
 */
export function localInputToIso(local: unknown, timezone: string): string {
  if (typeof local !== "string" || local === "") return "";
  // Browsers submit either "2026-11-29T16:46" or "2026-11-29 16:46".
  const normalised = local.trim().replace(" ", "T");
  const [datePart, timePart] = normalised.split("T");
  if (!datePart || !timePart) return "";

  // Read the wall-clock value as if it were UTC, then shift by the zone's offset
  // at that moment. Sub-hour offsets are representable; the offset is sampled at
  // the naive instant, which is exact except within the transition hour itself.
  const naive = new Date(`${datePart}T${timePart}Z`);
  if (Number.isNaN(naive.getTime())) return "";

  let offsetMinutes = 0;
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      timeZoneName: "longOffset",
    }).formatToParts(naive);
    const label = parts.find((p) => p.type === "timeZoneName")?.value ?? "GMT";
    const matched = /^GMT([+-])(\d{2}):(\d{2})$/.exec(label);
    if (matched) {
      const sign = matched[1] === "-" ? -1 : 1;
      offsetMinutes = sign * (Number(matched[2]) * 60 + Number(matched[3]));
    }
  } catch {
    return "";
  }

  return new Date(naive.getTime() - offsetMinutes * 60_000).toISOString();
}

/** A number, within bounds, with no characters around it. */
function inRange(value: string, low: number, high: number): boolean {
  if (!/^\d+$/.test(value)) return false;
  const n = Number(value);
  return n >= low && n <= high;
}

/**
 * Whether a `YYYY-MM-DD` is a day that exists.
 *
 * `new Date("2026-02-31T00:00Z")` does not fail — it returns 3 March — so the only way to
 * tell the two apart is to read the day back off the parsed instant and compare.
 */
function isRealDate(text: string): boolean {
  const parsed = new Date(`${text}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return false;
  const pad = (n: number): string => String(n).padStart(2, "0");
  return (
    `${parsed.getUTCFullYear()}-${pad(parsed.getUTCMonth() + 1)}-${pad(parsed.getUTCDate())}` ===
    text
  );
}

/**
 * Reads one date-and-time field from a submitted form.
 *
 * Two shapes are accepted. The new one is the pair of selects `DateTimeField` renders —
 * `${name}__day`, `__month`, `__year` plus `__hour` and `__minute` — which is re-assembled
 * here into the same `YYYY-MM-DDTHH:mm` wall clock a `datetime-local` input would have
 * sent, and then handed to the same parser above. Accepting both means an action can be
 * migrated one form at a time instead of all at once.
 *
 * Returns `undefined` when the field was not part of the form at all, so a partial patch
 * cannot clear a value the caller never mentioned. An incomplete or unparseable
 * submission returns `""`, which the callers already treat as "no value" and the service
 * layer as invalid.
 */
export function readDateTimeField(
  formData: FormData,
  name: string,
  timezone: string,
): string | undefined {
  const pick = (part: string): string => {
    const raw = formData.get(`${name}__${part}`);
    return typeof raw === "string" ? raw.trim() : "";
  };

  if (formData.has(`${name}__day`)) {
    const day = pick("day");
    const month = pick("month");
    const year = pick("year");
    const hour = pick("hour");
    const minute = pick("minute");
    // Any empty part means the reader did not finish the field. Sending a half-filled
    // date would otherwise be padded into some arbitrary day.
    if (!day || !month || !year || !hour || !minute) return "";
    const pad = (n: string): string => n.padStart(2, "0");
    if (
      !inRange(year, 1, 9999) ||
      !inRange(month, 1, 12) ||
      !inRange(hour, 0, 23) ||
      !inRange(minute, 0, 59)
    ) {
      return "";
    }
    const composed = `${pad(year)}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}`;
    // Reject a calendar date that does not exist. A `<select>` offers 31 days in every
    // month, and JavaScript reads 31 February as 3 March rather than refusing it, so
    // without this check a typo becomes a different day with nothing to show for it.
    if (!isRealDate(composed.slice(0, 10))) return "";
    return localInputToIso(composed, timezone);
  }

  const legacy = formData.get(name);
  if (legacy === null) return undefined;
  return localInputToIso(wallTextToIsoShape(legacy), timezone);
}

/**
 * Rewrites `DD/MM/YYYY HH:mm` into the `YYYY-MM-DDTHH:mm` the parser above reads.
 *
 * The task grid is one row of a dense table, and five selects do not fit in a 62-pixel
 * cell, so that form keeps a single text field — which is only unambiguous if the order
 * is stated and never inherited from a browser locale. `DD/MM/YYYY` is the order used
 * everywhere else in the interface, so a reader who can read the column can read this.
 * Anything that is not that shape is passed through untouched for the native parser.
 */
function wallTextToIsoShape(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const matched = /^\s*(\d{1,2})\/(\d{1,2})\/(\d{4})[\sT]+(\d{1,2}):(\d{2})(?::\d{2})?\s*$/.exec(
    value,
  );
  if (!matched) return value;
  const [day = "", month = "", year = "", hour = "", minute = ""] = matched.slice(1);
  const pad = (n: string): string => n.padStart(2, "0");
  return `${pad(year)}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}`;
}
