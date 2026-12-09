/**
 * Unit tests for the media allowlist (roadmap 4B).
 *
 * `inspectMedia` is the whole gate between "a client said this is an image" and
 * "these bytes are an image", so what is pinned here is what it must refuse:
 * empty, oversized, wrong-format and truncated inputs. Synthetic buffers are
 * enough for that because the function's claims are exactly about magic bytes and
 * integrity markers — a decoder is not involved, and a test that needed one would
 * be testing the library rather than this policy.
 *
 * Storage, dedupe and ownership live in `tests/integration/assetUpload.test.ts`,
 * where a real database and a real filesystem exist.
 */
import { describe, expect, it } from "vitest";

import { inspectMedia, MAX_ASSET_BYTES, type MediaWindow } from "@/lib/assetMedia";

/** A real 1x1 PNG, so at least one accepted case is genuinely an image. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
  "base64",
);

/** Builds the window `inspectMedia` would read from a file of these bytes. */
function windowOf(body: Buffer): MediaWindow {
  return {
    head: body.subarray(0, Math.min(32, body.length)),
    tail: body.subarray(Math.max(0, body.length - 16)),
    bytes: body.length,
  };
}

/** A JPEG-shaped body: SOI, a few payload bytes, EOI. */
function jpegLike(): Buffer {
  return Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x01, 0x02, 0xff, 0xd9]);
}

function gifLike(): Buffer {
  // Padded past the 13 bytes a GIF header must occupy before its kind is checked.
  return Buffer.concat([Buffer.from("GIF89a", "ascii"), Buffer.from([0, 0, 0, 0, 0, 0, 0, 0x3b])]);
}

function webpLike(): Buffer {
  // RIFF declares the size of everything after the 8-byte header, so the header
  // has to be built from the payload length or the file is (correctly) corrupt.
  const payload = Buffer.from("WEBPVP8 ", "ascii");
  const size = Buffer.alloc(4);
  size.writeUIntLE(payload.length, 0, 4);
  return Buffer.concat([Buffer.from("RIFF", "ascii"), size, payload]);
}

describe("inspectMedia", () => {
  it("accepts a real PNG and reports the format it is served as", () => {
    const result = inspectMedia(windowOf(PNG));
    expect(result.reason).toBeUndefined();
    expect(result.inspection?.format).toBe("png");
    expect(result.inspection?.mime).toBe("image/png");
    expect(result.inspection?.extension).toBe("png");
    expect(result.inspection?.bytes).toBe(PNG.byteLength);
  });

  it.each([
    ["jpeg", jpegLike()],
    ["gif", gifLike()],
    ["webp", webpLike()],
  ])("accepts a well-formed %s", (format, body) => {
    const result = inspectMedia(windowOf(body as Buffer));
    expect(result.inspection?.format).toBe(format);
  });

  it("refuses an empty upload before looking at its bytes", () => {
    expect(inspectMedia(windowOf(Buffer.alloc(0)))).toEqual({ reason: "empty" });
  });

  it("refuses a body over the ceiling on size alone", () => {
    // The window describes the file rather than holding it: a 25 MiB buffer in a
    // unit test would make the test the problem it is checking for.
    const result = inspectMedia({ head: PNG, tail: PNG, bytes: MAX_ASSET_BYTES + 1 });
    expect(result).toEqual({ reason: "too_large" });
  });

  it("accepts exactly the ceiling and refuses one byte past it", () => {
    const window: MediaWindow = { head: PNG, tail: PNG, bytes: MAX_ASSET_BYTES };
    expect(inspectMedia(window).reason).toBeUndefined();
    expect(inspectMedia({ ...window, bytes: MAX_ASSET_BYTES + 1 }).reason).toBe("too_large");
  });

  it("refuses bytes that match no allowed format", () => {
    // A PDF renamed .png: the extension and any Content-Type said image/png.
    const pdf = Buffer.from("%PDF-1.7\n", "ascii");
    expect(inspectMedia(windowOf(pdf))).toEqual({ reason: "unsupported" });
  });

  it("refuses a truncated JPEG that still opens with its magic bytes", () => {
    // The case a header sniff cannot catch, and the reason the tail is read.
    const truncated = jpegLike().subarray(0, 5);
    expect(inspectMedia(windowOf(truncated))).toEqual({ reason: "corrupt" });
  });

  it("refuses a PNG whose IEND chunk is missing", () => {
    const truncated = PNG.subarray(0, PNG.byteLength - 12);
    expect(inspectMedia(windowOf(truncated))).toEqual({ reason: "corrupt" });
  });

  it("refuses a WebP whose declared RIFF size disagrees with its length", () => {
    // Guards the offset as well as the check: reading the `WEBP` fourcc at offset 8
    // instead of the size field at offset 4 rejects every real WebP.
    const lying = webpLike();
    lying.writeUIntLE(999, 4, 4);
    expect(inspectMedia(windowOf(lying))).toEqual({ reason: "corrupt" });
  });

  it("refuses a body too short to be any format's header", () => {
    expect(inspectMedia(windowOf(Buffer.from([0x89, 0x50, 0x4e, 0x47])))).toEqual({
      reason: "unsupported",
    });
  });

  it("calls a cut-short PNG corrupt rather than unsupported", () => {
    // The whole signature is present, so the format is known: only the body is
    // missing. `unsupported` would name a decoder that was never in question.
    const cutShort = PNG.subarray(0, 20);
    expect(inspectMedia(windowOf(cutShort))).toEqual({ reason: "corrupt" });
  });
});
