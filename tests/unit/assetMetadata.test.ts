import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import sharp, { type Sharp } from "sharp";

import { extractImageMetadata, isDescribedFormat, parseExifCapturedAt } from "@/lib/assetMetadata";

type Tags = Record<string, { description?: string; value?: unknown } | undefined>;

describe("parseExifCapturedAt", () => {
  it("returns null when the file carries no date", () => {
    // The normal case for PNG and GIF: no EXIF block at all.
    expect(parseExifCapturedAt({})).toBeNull();
    expect(parseExifCapturedAt({ DateTime: undefined })).toBeNull();
  });

  it("reads a wall-clock date as a bare local timestamp, not UTC", () => {
    const tags: Tags = { DateTime: { value: ["2024:03:04 05:06:07"] } };
    // No `Z`: the file never said where it was, so appending one would claim UTC.
    expect(parseExifCapturedAt(tags)).toBe("2024-03-04T05:06:07");
  });

  it("prefers DateTimeOriginal over DateTime", () => {
    const tags: Tags = {
      DateTime: { value: ["2024:01:01 00:00:00"] },
      DateTimeOriginal: { value: ["2024:03:04 05:06:07"] },
    };
    expect(parseExifCapturedAt(tags)).toBe("2024-03-04T05:06:07");
  });

  it("applies an offset the file actually states", () => {
    const tags: Tags = {
      DateTimeOriginal: { value: ["2024:03:04 05:06:07"] },
      OffsetTimeOriginal: { value: ["+02:00"] },
    };
    expect(parseExifCapturedAt(tags)).toBe("2024-03-04T05:06:07+02:00");
  });

  it("treats a Z offset as UTC", () => {
    const tags: Tags = {
      DateTimeOriginal: { value: ["2024:03:04 05:06:07"] },
      OffsetTimeOriginal: { value: ["Z"] },
    };
    expect(parseExifCapturedAt(tags)).toBe("2024-03-04T05:06:07Z");
  });

  it("rejects dates that match the shape but are not moments", () => {
    // Regex alone would wave both of these through.
    expect(parseExifCapturedAt({ DateTime: { value: ["2024:02:31 05:06:07"] } })).toBeNull();
    expect(parseExifCapturedAt({ DateTime: { value: ["2024:13:04 05:06:07"] } })).toBeNull();
    expect(parseExifCapturedAt({ DateTime: { value: ["2024:03:04 25:06:07"] } })).toBeNull();
  });

  it("rejects malformed tag values", () => {
    for (const value of ["", "   ", "not a date", "2024-03-04", "03/04/2024 05:06"]) {
      expect(parseExifCapturedAt({ DateTime: { value: [value] } })).toBeNull();
    }
  });

  it("falls back to the local time when the offset itself is garbage", () => {
    const tags: Tags = {
      DateTimeOriginal: { value: ["2024:03:04 05:06:07"] },
      OffsetTimeOriginal: { value: ["nonsense"] },
    };
    expect(parseExifCapturedAt(tags)).toBe("2024-03-04T05:06:07");
  });
});

describe("isDescribedFormat", () => {
  it("accepts exactly the formats 4B allows uploads of", () => {
    for (const format of ["png", "jpeg", "gif", "webp"]) {
      expect(isDescribedFormat(format)).toBe(true);
    }
  });

  it("does not claim formats this build does not describe", () => {
    // HEIC is rejected at upload by the 4B allowlist. libvips here can in fact
    // decode HEIF, so the honest claim is that *this product* does not accept it,
    // not that the decoder cannot.
    for (const format of ["heic", "heif", "avif", "tiff", "bmp", "svg", "mp4"]) {
      expect(isDescribedFormat(format)).toBe(false);
    }
  });
});

describe("extractImageMetadata", () => {
  let dir: string;

  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  async function fixture(name: string, bytes: Buffer): Promise<string> {
    dir = dir ?? (await mkdtemp(path.join(tmpdir(), "asset-meta-")));
    const file = path.join(dir, name);
    await writeFile(file, bytes);
    return file;
  }

  const base = () =>
    sharp({
      create: { width: 7, height: 5, channels: 3, background: { r: 10, g: 20, b: 30 } },
    });

  it("reads dimensions for every format 4B accepts", async () => {
    const cases = [
      ["a.png", "png"],
      ["a.jpg", "jpeg"],
      ["a.webp", "webp"],
      ["a.gif", "gif"],
    ] as const;

    for (const [name, format] of cases) {
      const encoder =
        format === "png"
          ? base().png()
          : format === "jpeg"
            ? base().jpeg()
            : format === "webp"
              ? base().webp()
              : base().gif();
      const described = await extractImageMetadata(await fixture(name, await encoder.toBuffer()));
      expect(described, format).toMatchObject({ width: 7, height: 5 });
    }
  });

  it("reports no orientation and no capture date for formats without EXIF", async () => {
    // PNG, GIF and WebP-as-sharp-encodes-it carry no EXIF block, so both stay null
    // rather than becoming 1 ("normal") or the current time.
    for (const [name, encode] of [
      ["b.png", (s: Sharp) => s.png()],
      ["b.gif", (s: Sharp) => s.gif()],
    ] as const) {
      const described = await extractImageMetadata(
        await fixture(name, await encode(base()).toBuffer()),
      );
      expect(described).toMatchObject({ orientation: null, capturedAt: null });
    }
  });

  it("reads an EXIF orientation and capture date from a JPEG", async () => {
    const withExif = await base()
      .withMetadata({
        orientation: 6,
        exif: { IFD0: { DateTime: "2024:03:04 05:06:07" } },
      })
      .jpeg()
      .toBuffer();

    const described = await extractImageMetadata(await fixture("c.jpg", withExif));
    expect(described).toMatchObject({
      width: 7,
      height: 5,
      orientation: 6,
      capturedAt: "2024-03-04T05:06:07",
    });
  });

  it("returns null for a file that is not decodable", async () => {
    expect(await extractImageMetadata(await fixture("bad.png", Buffer.from("nope")))).toBeNull();
  });

  it("returns null for a path that does not exist", async () => {
    dir = dir ?? (await mkdtemp(path.join(tmpdir(), "asset-meta-")));
    expect(await extractImageMetadata(path.join(dir, "missing.png"))).toBeNull();
  });

  it("returns null for a truncated JPEG rather than half a description", async () => {
    const jpeg = await base().jpeg().toBuffer();
    // Header survives, body does not.
    expect(await extractImageMetadata(await fixture("trunc.jpg", jpeg.subarray(0, 40)))).toBeNull();
  });
});
