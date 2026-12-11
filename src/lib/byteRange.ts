import "server-only";

/**
 * `Range` request handling for stored asset bytes (roadmap 4F).
 *
 * Video and audio players do not download a file to play it: they request a
 * window of bytes, then move that window as the user seeks. Without this, every
 * seek is a full re-download and a paused preview still costs the whole asset.
 *
 * Only the single-range case is implemented. Multi-range (`bytes=0-1,5-6`) is
 * rare, is what amplification attacks aim at, and answering it with the whole
 * entity is both valid and cheap.
 */

export interface ByteRange {
  /** Inclusive start offset. */
  start: number;
  /** Inclusive end offset. */
  end: number;
}

export type ParsedRange =
  /** No usable `Range` header: serve the whole entity with 200. */
  | { kind: "whole" }
  /** A well-formed window the caller can be served. */
  | { kind: "partial"; range: ByteRange }
  /** Well-formed but outside the file: 416, and the total is reported back. */
  | { kind: "unsatisfiable" };

/**
 * Parses a `Range` header against a known total size.
 *
 * The header is client input and every field is re-checked against the file rather
 * than trusted: a negative, fractional or absurd offset becomes `whole`, so a
 * malformed header can never produce a negative `Content-Length` or a stream
 * positioned past the end of the file.
 */
export function parseByteRange(header: string | null, total: number): ParsedRange {
  if (!header) return { kind: "whole" };

  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return { kind: "whole" };

  const [, rawStart, rawEnd] = match;
  // `bytes=-` carries neither bound; there is nothing to honour.
  if (rawStart === "" && rawEnd === "") return { kind: "whole" };

  // Suffix form: the last N bytes.
  if (rawStart === "") {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: "whole" };
    const start = Math.max(total - suffix, 0);
    return { kind: "partial", range: { start, end: total - 1 } };
  }

  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start >= total) return { kind: "unsatisfiable" };

  const end = rawEnd === "" ? total - 1 : Math.min(Number(rawEnd), total - 1);
  // An open-ended or reversed window both collapse onto "to the end of the file";
  // an end that precedes the start is not a window and gets the whole entity.
  if (!Number.isSafeInteger(end) || end < start) return { kind: "whole" };

  return { kind: "partial", range: { start, end } };
}

/** `Content-Range` for a satisfied partial response. */
export function contentRangeFor(range: ByteRange, total: number): string {
  return `bytes ${range.start}-${range.end}/${total}`;
}
