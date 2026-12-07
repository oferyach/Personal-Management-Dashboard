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
