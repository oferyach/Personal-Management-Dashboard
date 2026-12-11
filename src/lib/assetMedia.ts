import "server-only";
import { createHash } from "node:crypto";

/**
 * Phase 4B · the media allowlist for `assets`.
 *
 * What is checked here is deliberately what can be checked without an image
 * decoder, which the packet does not pull in:
 *
 * 1. the magic bytes of an allowed format (an extension or a `Content-Type` is
 *    client data and proves nothing);
 * 2. a per-format integrity marker, which is what actually rejects the zero-byte
 *    and truncated inputs — a truncated JPEG still opens with `FF D8 FF`, so the
 *    sniff alone would accept it;
 * 3. a byte ceiling, so an upload cannot be unbounded.
 *
 * What is *not* claimed: pixel-level validation of a crafted file whose header
 * and trailer are intact. That needs a decoder, and the packet's rejection list
 * is stated in terms of empty, wrong-format and oversized uploads.
 *
 * Video and audio are **not** in the allowlist. Streaming playback with `Range`
 * support is a separate concern (the packet requires a media type for playback
 * but does not settle a container allowlist), and admitting a container here
 * without the range/codec work would create assets that can be stored but never
 * played. `POST /api/v1/assets` refuses anything outside this list with a
 * 400 naming the accepted formats, rather than accepting a file it would then
 * refuse to serve.
 */

/**
 * Uploadable file formats and the MIME type each is served with.
 *
 * This is a *format* list, not the schema's `assets.kind` (`image`/`video`/
 * `other`): every format here maps to `image`, and the mapping lives in the
 * service so the two vocabularies stay distinguishable.
 */
export const ASSET_MIME = {
  png: "image/png",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
} as const;

export type AssetFormat = keyof typeof ASSET_MIME;

export const ASSET_FORMATS = Object.keys(ASSET_MIME) as AssetFormat[];

/** Extension a stored blob gets for its format. Never taken from the upload. */
export const ASSET_EXTENSION: Record<AssetFormat, string> = {
  png: "png",
  jpeg: "jpg",
  gif: "gif",
  webp: "webp",
};

/**
 * 25 MiB per asset. A ceiling exists so that a bounded store stays bounded and
 * so that a runaway client cannot fill the data directory; the value is a policy
 * knob, not a format limit, and is documented here rather than in the spec.
 */
export const MAX_ASSET_BYTES = 25 * 1024 * 1024;

export type MediaRejectReason = "empty" | "too_large" | "unsupported" | "corrupt";

export interface MediaInspection {
  format: AssetFormat;
  mime: string;
  extension: string;
  bytes: number;
  contentHash: string;
}

/** Bytes read from the end of a file; every integrity marker fits inside this. */
export const TAIL_BYTES = 16;
/** Bytes read from the start; longer than any allowed format's header needs. */
export const HEAD_BYTES = 32;

/**
 * The two windows of a file a validator needs, plus its length.
 *
 * The store streams uploads to disk rather than holding them, so validation runs
 * against windows read back from the file instead of a whole in-memory buffer.
 * A window is only what it could read: for a file shorter than `HEAD_BYTES`
 * `head` *is* the whole file, and `tail` overlaps `head`.
 */
export interface MediaWindow {
  head: Uint8Array;
  tail: Uint8Array;
  /** Total length of the file in bytes. */
  bytes: number;
}

/** Longest prefix any allowed format needs, so a short buffer is not a format. */
const MIN_HEADER_BYTES = {
  png: 24,
  gif: 13,
  webp: 16,
  jpeg: 4,
} as const satisfies Record<AssetFormat, number>;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const RIFF_MAGIC = [0x52, 0x49, 0x46, 0x46] as const;
const JPEG_MAGIC = [0xff, 0xd8, 0xff] as const;

function startsWith(bytes: Uint8Array, magic: readonly number[]): boolean {
  for (let index = 0; index < magic.length; index += 1) {
    if (bytes[index] !== magic[index]) return false;
  }
  return true;
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  let out = "";
  for (let index = offset; index < offset + length && index < bytes.length; index += 1) {
    out += String.fromCharCode(bytes[index] as number);
  }
  return out;
}

/**
 * Per-format integrity tail. Each of these is a fixed marker the format requires
 * to be present at (or bounding) the end of a well-formed file, so a truncated
 * or half-written upload fails here rather than being stored as an asset that
 * cannot be displayed.
 */
function hasIntegrityTail(format: AssetFormat, window: MediaWindow): boolean {
  const tail = window.tail;
  switch (format) {
    // PNG's last chunk is IEND: 4-byte length, the type, then its CRC.
    case "png":
      return tail.length >= 12 && ascii(tail, tail.length - 8, 4) === "IEND";
    // GIF files end with the 0x3B trailer.
    case "gif":
      return (tail[tail.length - 1] as number) === 0x3b;
    // JPEG ends with the EOI marker.
    case "jpeg":
      return (
        (tail[tail.length - 2] as number) === 0xff && (tail[tail.length - 1] as number) === 0xd9
      );
    case "webp": {
      const head = window.head;
      // RIFF layout is `RIFF`, the uint32 size field at offset 4, then the `WEBP`
      // fourcc at offset 8. The size field covers everything after itself, so a
      // file whose declared size disagrees with its length was truncated or
      // appended to.
      const declared =
        (head[4] as number) |
        ((head[5] as number) << 8) |
        ((head[6] as number) << 16) |
        ((head[7] as number) << 24);
      return declared === window.bytes - 8;
    }
  }
}

function matchesKind(bytes: Uint8Array, format: AssetFormat): boolean {
  switch (format) {
    case "png":
      return startsWith(bytes, PNG_SIGNATURE);
    case "gif":
      // `GIF87a` and `GIF89a` are the only two version strings in the wild.
      return ascii(bytes, 0, 6) === "GIF87a" || ascii(bytes, 0, 6) === "GIF89a";
    case "webp":
      return startsWith(bytes, RIFF_MAGIC) && ascii(bytes, 8, 4) === "WEBP";
    case "jpeg":
      return startsWith(bytes, JPEG_MAGIC);
  }
}

/**
 * SHA-256 of the stored bytes, hex-encoded: the identity a dedupe key is built
 * from and the integrity record for the blob. `node:crypto` is already a runtime
 * dependency (it is what the other lib modules use for ids), so there is no
 * reason to reach for a weaker in-house digest whose collisions would silently
 * point two rows at each other's bytes.
 *
 * Takes a reader rather than a buffer because the store streams: hashing a
 * 25 MiB upload in memory would make the store's own ceiling meaningless.
 */
export function createStreamHash(): { update(bytes: Uint8Array): void; digest(): string } {
  const hash = createHash("sha256");
  return {
    update(bytes: Uint8Array) {
      hash.update(bytes);
    },
    digest: () => hash.digest("hex"),
  };
}

/**
 * Decides whether a stored file is an allowed, intact asset of one format, and
 * returns the metadata the row is written with.
 *
 * The reason is reported separately from the failure so the caller can name what
 * was wrong: `unsupported` blames the format, `corrupt` blames a file that
 * opened as a known format and then did not finish.
 */
export function inspectMedia(window: MediaWindow): {
  inspection?: MediaInspection;
  reason?: MediaRejectReason;
} {
  if (window.bytes === 0) return { reason: "empty" };
  if (window.bytes > MAX_ASSET_BYTES) return { reason: "too_large" };

  const head = window.head;
  for (const format of ASSET_FORMATS) {
    if (!matchesKind(head, format)) continue;
    // The signature has already named the format, so a body too short to hold that
    // format's header is a file that opened as a known format and did not finish.
    // Reporting it as `unsupported` would send the caller looking for a decoder it
    // already has, instead of telling the user the upload was cut short.
    if (head.length < MIN_HEADER_BYTES[format]) return { reason: "corrupt" };
    if (!hasIntegrityTail(format, window)) return { reason: "corrupt" };
    return {
      inspection: {
        format,
        mime: ASSET_MIME[format],
        extension: ASSET_EXTENSION[format],
        bytes: window.bytes,
        // Filled in by the caller from the streamed hash; the inspection only
        // owns the fields that can be decided from the windows alone.
        contentHash: "",
      },
    };
  }

  return { reason: "unsupported" };
}
