import { readFile } from "node:fs/promises";
import ExifReader from "exifreader";
import sharp from "sharp";

import type { AssetFormat } from "./assetMedia";

/**
 * Phase 4C: describe an image without changing it.
 *
 * Every value here is *read*, never derived or defaulted. A field the file does
 * not carry stays null in the database rather than becoming a plausible guess —
 * the whole point of the column is that it can be trusted to say only what the
 * bytes say.
 *
 * ## Why extraction never fails an upload
 *
 * 4B already proved the bytes are one of the four allowed formats. Decoding them
 * a second time can still fail (a truncated JPEG that happens to have valid
 * markers, a codec this libvips build lacks), and an asset the user cannot see
 * is worse than an asset with no dimensions. So every decode is best-effort:
 * `null` means "we looked and could not tell", and the upload succeeds anyway.
 *
 * ## The capture-time problem
 *
 * EXIF records a *wall-clock* time with no timezone. `DateTimeOriginal` says
 * `2024:03:04 05:06:07` and nothing about where. A camera in Berlin and one in
 * Tokyo produce the same string for the same instant.
 *
 * This project stores timestamps elsewhere as ISO-8601 UTC, so the tempting move
 * is to append `Z`. That would be inventing: it would silently claim the photo
 * was taken at 05:06 UTC. So `capturedAt` is:
 *
 * - `...Z` — the file carried an explicit offset (`OffsetTimeOriginal`), and it is
 *   applied rather than assumed;
 * - bare `YYYY-MM-DDTHH:MM:SS` — no offset in the file, so the value is the
 *   camera's local time and the zone is unknown. It is *not* UTC, and consumers
 *   must not treat it as such;
 * - `null` — no capture date in the file at all, which is the normal case for
 *   PNG and GIF, since neither format has EXIF.
 */

/** Provenance for the `extractor` column: which toolchain produced these values. */
export const METADATA_EXTRACTOR = `sharp/${sharp.versions.sharp}`;

/** EXIF orientation is 1-8; anything else is a corrupt tag, not an orientation. */
const ORIENTATION_MIN = 1;
const ORIENTATION_MAX = 8;

/** `2024:03:04 05:06:07`, the only datetime shape EXIF permits (tag 0x0132/0x9003). */
const EXIF_DATETIME = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/;

/** `+02:00` / `-0500` / `Z`, as carried by EXIF OffsetTime tags. */
const EXIF_OFFSET = /^([+-])(\d{2}):?(\d{2})$/;

export interface ExtractedImageMetadata {
  width: number | null;
  height: number | null;
  /** EXIF orientation tag, 1-8, or null when the format has no EXIF. */
  orientation: number | null;
  /** ISO-8601; `Z`-suffixed only when the file stated an offset. See the note above. */
  capturedAt: string | null;
}

function positiveInt(value: number | undefined): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

/**
 * Rejects the dates a regex alone would wave through.
 *
 * `2024:02:31` and `2024:13:01` match the EXIF shape but are not moments, and
 * storing them would put an unparseable value in a timestamp column. Building a
 * Date and comparing the parts back is the cheapest way to ask "is this real?".
 */
function toIsoDatetime(
  year: string,
  month: string,
  day: string,
  hour: string,
  minute: string,
  second: string,
): string | null {
  const iso = `${year}-${month}-${day}T${hour}:${minute}:${second}`;
  // Parsed as UTC purely to ask "does this calendar time exist?". Whether the
  // question is asked in UTC or local time cannot change the answer, and doing it
  // in UTC keeps the result independent of the server's timezone.
  const parsed = new Date(`${iso}Z`);
  if (Number.isNaN(parsed.getTime())) return null;
  // A real instant echoes the parts it was given; an impossible one rolls over.
  const echoes =
    parsed.getUTCFullYear() === Number(year) &&
    parsed.getUTCMonth() + 1 === Number(month) &&
    parsed.getUTCDate() === Number(day) &&
    parsed.getUTCHours() === Number(hour) &&
    parsed.getUTCMinutes() === Number(minute) &&
    parsed.getUTCSeconds() === Number(second);
  return echoes ? iso : null;
}

/** First tag of `names` that is present, as a single string. */
function tagText(
  tags: Record<string, { description?: string; value?: unknown } | undefined>,
  names: string[],
): string | null {
  for (const name of names) {
    const tag = tags[name];
    if (!tag) continue;
    const raw = Array.isArray(tag.value) ? tag.value[0] : tag.value;
    if (typeof raw === "string" && raw.trim().length > 0) return raw.trim();
    if (typeof tag.description === "string" && tag.description.trim().length > 0) {
      return tag.description.trim();
    }
  }
  return null;
}

/**
 * Reads the capture time out of a decoded EXIF block.
 *
 * Exported because the rules above are the part worth testing in isolation:
 * a missing date, an impossible date, and a date with no offset each have to
 * produce a different answer, and none of them are obvious from the call site.
 */
export function parseExifCapturedAt(
  tags: Record<string, { description?: string; value?: unknown } | undefined>,
): string | null {
  const raw = tagText(tags, ["DateTimeOriginal", "DateTimeDigitized", "DateTime"]);
  if (!raw) return null;

  const match = EXIF_DATETIME.exec(raw);
  if (!match) return null;
  const parts = match.slice(1);
  if (parts.some((part) => part === undefined)) return null;
  const local = toIsoDatetime(...(parts as [string, string, string, string, string, string]));
  if (!local) return null;

  // An offset, when the file has one, is applied. When it does not, none is
  // invented and the value stays a bare local time.
  const offset = tagText(tags, ["OffsetTimeOriginal", "OffsetTimeDigitized", "OffsetTime"]);
  if (!offset || offset === "Z" || offset === "z") return offset ? `${local}Z` : local;

  const parsedOffset = EXIF_OFFSET.exec(offset);
  if (!parsedOffset) return local;
  const offsetHours = Number(parsedOffset[2]);
  const offsetMinutes = Number(parsedOffset[3]);
  if (offsetHours > 23 || offsetMinutes > 59) return local;
  return `${local}${parsedOffset[1]}${parsedOffset[2]}:${parsedOffset[3]}`;
}

/** Reads EXIF out of a decoded image, tolerating files that have none or a broken block. */
function exifTagsFor(
  buffer: Buffer,
): Record<string, { description?: string; value?: unknown } | undefined> {
  try {
    return ExifReader.load(buffer, { expanded: false }) as Record<
      string,
      { description?: string; value?: unknown } | undefined
    >;
  } catch {
    // "Invalid image format" and friends: a JPEG whose APP1 is truncated, or a
    // file whose EXIF block does not parse. No date is better than a made-up one.
    return {};
  }
}

/**
 * Reads geometry, orientation and capture time from an image on disk.
 *
 * `source` is a filesystem path: 4B streamed the upload to disk already, and the
 * file is read exactly once here so the geometry and the EXIF block are
 * guaranteed to come from the same bytes. Returns null when it cannot be read.
 */
export async function extractImageMetadata(source: string): Promise<ExtractedImageMetadata | null> {
  let bytes: Buffer;
  try {
    bytes = await readFile(source);
  } catch {
    return null;
  }

  let width: number | null;
  let height: number | null;
  let orientation: number | null;
  try {
    const metadata = await sharp(bytes, {
      limitInputPixels: 64_000_000,
      failOn: "none",
    }).metadata();

    width = positiveInt(metadata.width);
    height = positiveInt(metadata.height);

    const orientationRaw = metadata.orientation;
    orientation =
      typeof orientationRaw === "number" &&
      Number.isInteger(orientationRaw) &&
      orientationRaw >= ORIENTATION_MIN &&
      orientationRaw <= ORIENTATION_MAX
        ? orientationRaw
        : null;
  } catch {
    return null;
  }

  // EXIF only exists in JPEG and WebP among the formats 4B accepts; PNG and GIF
  // have no APP1 segment, so this reads as "no tags" and every field stays null.
  const capturedAt = parseExifCapturedAt(exifTagsFor(bytes));

  if (width === null && height === null && orientation === null && capturedAt === null) {
    return null;
  }
  return { width, height, orientation, capturedAt };
}

/**
 * Whether `format` is one this module can describe.
 *
 * The upload allowlist in 4B is the real gate; this exists so the metadata path
 * fails the same way for a format that slips through another route (a future
 * provider sync, a scan-mode import) instead of writing a row it cannot fill.
 */
export function isDescribedFormat(format: string): format is AssetFormat {
  return format === "png" || format === "jpeg" || format === "gif" || format === "webp";
}
