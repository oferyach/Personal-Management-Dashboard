/**
 * Integration tests for the asset service (roadmap 4B).
 *
 * These run against a real database and a real filesystem, because the behaviour
 * worth pinning is only observable that way: that identical bytes land on one blob
 * behind two rows, that ownership is what stands between two users' images, and
 * that a refused upload leaves no row and no orphaned file behind.
 *
 * Uploads go to `getConfig().paths.dataDir`, derived from DATABASE_PATH and
 * therefore inside `.test-tmp` under test; `afterAll` removes what was written.
 */
import { createReadStream } from "node:fs";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import sharp from "sharp";
import { eq } from "drizzle-orm";

import { createFirstAdmin } from "@/lib/adminBootstrap";
import { closeDatabase, getDb } from "@/db/client";
import { assetFiles, assetMetadataExtracted, assets } from "@/db/schema";
import { getConfig } from "@/lib/env";
import { ActionError } from "@/lib/actionError";
import { assetBytesFor, displayNameFor, uploadAsset, type UploadActor } from "@/lib/assets";
import { METADATA_EXTRACTOR } from "@/lib/assetMetadata";
import { resolveStoredPath } from "@/lib/assetStorage";
import { resetAuthInstance } from "@/lib/auth";
import { actionContextFor } from "../helpers/signedIn";
import { resetTestDatabase } from "../helpers/testDb";

const PASSWORD = "Asset-Service-Password-2026!";
const OWNER_EMAIL = "asset-owner@test.local";
const OTHER_EMAIL = "asset-other@test.local";

let owner: UploadActor;
let other: UploadActor;

/** A real 1x1 PNG, so the accepted path exercises the real allowlist. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
  "base64",
);

function pngFile(name = "logo.png"): File {
  return new File([new Uint8Array(PNG)], name, { type: "image/png" });
}

beforeEach(async () => {
  resetTestDatabase("assetService");
  // The auth instance is built against one database file and caches what it needs
  // from it, so it has to be rebuilt before the first sign-up of the new test rather
  // than after: sign-ups made through the stale instance fail for no visible reason.
  resetAuthInstance();
  await createFirstAdmin({
    name: "Asset Owner",
    email: OWNER_EMAIL,
    password: PASSWORD,
  });
  await createFirstAdmin({
    name: "Asset Other",
    email: OTHER_EMAIL,
    password: PASSWORD,
    role: "user",
  });
  owner = await actionContextFor(OWNER_EMAIL, PASSWORD);
  other = await actionContextFor(OTHER_EMAIL, PASSWORD);
});

afterAll(async () => {
  closeDatabase();
  await rm(resolve(getConfig().paths.dataDir, "assets"), { recursive: true, force: true });
});

/**
 * The refusal a rejected upload carries, so a test asserts the reason rather than prose.
 *
 * Both halves are returned because they answer different questions: `notice` is what a
 * person is shown, `machineCode` is what separates one refusal from another.
 */
async function refusalOf(
  promise: Promise<unknown>,
): Promise<{ notice: string; machineCode?: string }> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ActionError) {
      return { notice: error.notice, machineCode: error.machineCode };
    }
    throw new Error(`expected an ActionError, got: ${String(error)}`);
  }
  throw new Error("expected the upload to be refused, but it succeeded");
}

/** The machine-readable reason a refused upload gives. */
async function reasonOf(promise: Promise<unknown>): Promise<string | undefined> {
  return (await refusalOf(promise)).machineCode;
}

describe("uploadAsset", () => {
  it("stores the bytes and records the rows describing them", async () => {
    const uploaded = await uploadAsset(owner, pngFile());

    const [asset] = await getDb().select().from(assets).where(eq(assets.id, uploaded.assetId));
    expect(asset).toBeDefined();
    expect(asset?.ownerUserId).toBe(owner.user.id);
    expect(asset?.name).toBe("logo.png");
    expect(asset?.kind).toBe("image");

    const [file] = await getDb()
      .select()
      .from(assetFiles)
      .where(eq(assetFiles.assetId, uploaded.assetId));
    expect(file?.contentHash).toBe(uploaded.contentHash);
    expect(file?.byteSize).toBe(PNG.byteLength);
    expect(file?.mimeType).toBe("image/png");
    // Relative to `dataDir/assets`: the root is part of how the store is mounted,
    // not part of what a row records.
    // Two sharding levels, then the whole hash: the prefix is only there to keep a
    // flat directory from accumulating every blob in one place.
    expect(file?.storagePath).toMatch(/^[0-9a-f]{2}\/[0-9a-f]{2}\/[0-9a-f]{64}\.png$/);

    // The bytes on disk are the bytes that were sent, at the path the row names.
    const chunks: Buffer[] = [];
    await pipeline(createReadStream(resolveStoredPath(file!.storagePath)), async function* (src) {
      for await (const chunk of src) chunks.push(chunk as Buffer);
    });
    expect(Buffer.concat(chunks).equals(PNG)).toBe(true);
  });

  it("gives a second upload of identical bytes its own row over one blob", async () => {
    const first = await uploadAsset(owner, pngFile("first.png"));
    const second = await uploadAsset(owner, pngFile("second.png"));

    expect(second.deduplicated).toBe(true);
    expect(second.contentHash).toBe(first.contentHash);
    expect(second.assetId).not.toBe(first.assetId);

    // Two logical assets, one blob: the display name belongs to the asset, so the
    // second keeps its own name without duplicating 68 bytes on disk.
    const rows = await getDb().select().from(assetFiles);
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((row) => row.storagePath)).size).toBe(1);
  });

  it("keeps different bodies on different blobs", async () => {
    const altered = Buffer.from(PNG);
    altered[altered.length - 1] = (altered[altered.length - 1] ?? 0) ^ 0xff;

    const first = await uploadAsset(owner, pngFile());
    const second = await uploadAsset(
      owner,
      new File([new Uint8Array(altered)], "alt.png", {
        type: "image/png",
      }),
    );

    expect(second.deduplicated).toBe(false);
    expect(second.contentHash).not.toBe(first.contentHash);
    const rows = await getDb().select().from(assetFiles);
    expect(new Set(rows.map((row) => row.storagePath)).size).toBe(2);
  });

  it("refuses an empty upload without recording anything", async () => {
    const empty = new File([new Uint8Array()], "empty.png", { type: "image/png" });
    const refusal = await refusalOf(uploadAsset(owner, empty));
    expect(refusal.machineCode).toBe("asset_empty");
    // The notice names the fact the reader can act on. It used to be the shared
    // `invalid_input`, which told someone who had just picked a file that the values
    // they typed were wrong.
    expect(refusal.notice).toBe("asset_empty");
    expect(await getDb().select().from(assets)).toHaveLength(0);
  });

  it("refuses bytes that are not an image, whatever the client claimed", async () => {
    // A PDF renamed .png with a matching Content-Type: both fields are client data.
    const disguised = new File([new Uint8Array(Buffer.from("%PDF-1.7\n", "ascii"))], "x.png", {
      type: "image/png",
    });
    expect(await reasonOf(uploadAsset(owner, disguised))).toBe("asset_unsupported_media");
    expect(await getDb().select().from(assets)).toHaveLength(0);
  });

  it("names each rejection on screen instead of one generic failure", async () => {
    // The machine code goes to the log; the notice is what the reader sees. Four
    // distinct files, four distinct sentences — otherwise a refused upload reads as
    // "the form is wrong" no matter what was actually wrong with the file.
    const cases: Array<[string, File, string]> = [
      ["empty", new File([new Uint8Array()], "e.png", { type: "image/png" }), "asset_empty"],
      [
        "disguised",
        new File([new Uint8Array(Buffer.from("%PDF-1.7\n", "ascii"))], "d.png", {
          type: "image/png",
        }),
        "asset_unsupported_format",
      ],
      [
        "truncated",
        new File([new Uint8Array(PNG.subarray(0, 20))], "t.png", { type: "image/png" }),
        "asset_corrupt",
      ],
    ];
    for (const [label, file, notice] of cases) {
      const refusal = await refusalOf(uploadAsset(owner, file));
      expect(refusal.notice, label).toBe(notice);
    }
  });

  it("refuses a truncated image rather than storing what cannot be opened", async () => {
    const truncated = new File([new Uint8Array(PNG.subarray(0, 20))], "cut.png", {
      type: "image/png",
    });
    expect(await reasonOf(uploadAsset(owner, truncated))).toBe("asset_corrupt");
    expect(await getDb().select().from(assets)).toHaveLength(0);
  });

  it("refuses a body over the ceiling", async () => {
    // 25 MiB of zeros: the ceiling is enforced while streaming, so this is refused
    // without the blob ever being written.
    const oversized = new File([new Uint8Array(25 * 1024 * 1024 + 1)], "huge.png", {
      type: "image/png",
    });
    expect(await reasonOf(uploadAsset(owner, oversized))).toBe("asset_too_large");
    expect(await getDb().select().from(assets)).toHaveLength(0);
  });

  it("shows an upload filename as display text only", async () => {
    // The name never reaches a path, so this is about what a user is shown, not
    // about defence: a directory prefix and a smuggled newline both go.
    const uploaded = await uploadAsset(
      owner,
      new File([new Uint8Array(PNG)], "C:\\Users\\me\\a\u0000b.png", { type: "image/png" }),
    );
    // Control characters come out; the rest of the name survives.
    expect(uploaded.name).toBe("ab.png");
  });

  it("names an upload that had no usable name", async () => {
    const uploaded = await uploadAsset(
      owner,
      new File([new Uint8Array(PNG)], "///", {
        type: "image/png",
      }),
    );
    expect(uploaded.name).toBe("untitled.png");
  });
});

describe("uploadAsset metadata extraction", () => {
  /** Reads the extracted-metadata row for an uploaded asset, if there is one. */
  async function metadataFor(assetId: string) {
    const [row] = await getDb()
      .select()
      .from(assetMetadataExtracted)
      .where(eq(assetMetadataExtracted.assetId, assetId));
    return row;
  }

  it("records dimensions, provenance and a timestamp for a PNG", async () => {
    const uploaded = await uploadAsset(owner, pngFile());
    const metadata = await metadataFor(uploaded.assetId);

    expect(metadata).toBeDefined();
    expect(metadata).toMatchObject({
      format: "png",
      mimeType: "image/png",
      byteSize: PNG.byteLength,
      width: 1,
      height: 1,
      extractor: METADATA_EXTRACTOR,
    });
    expect(metadata?.extractedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("leaves orientation and capture date null for a format that has no EXIF", async () => {
    // PNG has no EXIF block. The columns stay null instead of picking up 1 for
    // "normal" or the upload time for "captured".
    const uploaded = await uploadAsset(owner, pngFile());
    const metadata = await metadataFor(uploaded.assetId);

    expect(metadata?.orientation).toBeNull();
    expect(metadata?.capturedAt).toBeNull();
  });

  it("records orientation and capture date read from JPEG EXIF", async () => {
    const jpeg = await sharp({
      create: { width: 4, height: 3, channels: 3, background: { r: 5, g: 6, b: 7 } },
    })
      .withMetadata({
        orientation: 6,
        exif: { IFD0: { DateTime: "2024:03:04 05:06:07" } },
      })
      .jpeg()
      .toBuffer();

    const uploaded = await uploadAsset(
      owner,
      new File([new Uint8Array(jpeg)], "holiday.jpg", { type: "image/jpeg" }),
    );
    const metadata = await metadataFor(uploaded.assetId);

    expect(metadata).toMatchObject({
      format: "jpeg",
      mimeType: "image/jpeg",
      width: 4,
      height: 3,
      orientation: 6,
      // No `Z`: EXIF gives a wall-clock time with no zone, and inventing UTC would
      // misstate when the photo was taken.
      capturedAt: "2024-03-04T05:06:07",
    });
  });

  it("describes an asset whose name is not ASCII", async () => {
    // The name is display text only and never reaches a path, so extraction reads
    // the same bytes whatever the filename says.
    const uploaded = await uploadAsset(owner, pngFile("照片 🏔.png"));
    const metadata = await metadataFor(uploaded.assetId);

    expect(metadata).toMatchObject({ format: "png", width: 1, height: 1 });
  });

  it("refuses HEIC without recording anything", async () => {
    // The 4B allowlist rejects it before any decoding happens, so there is no row
    // to leave half-filled and no claim that the format is supported.
    const heic = Buffer.from("....ftheft...", "utf8");
    await expect(
      uploadAsset(owner, new File([new Uint8Array(heic)], "photo.heic", { type: "image/heic" })),
    ).rejects.toThrow();

    const rows = await getDb().select().from(assets);
    expect(rows).toHaveLength(0);
  });

  it("leaves no metadata row for media refused on inspection", async () => {
    // Bytes that open with a PNG signature but cannot be decoded are refused before
    // storage, so extraction never runs and no row can be left half-described.
    const lying = Buffer.concat([PNG.subarray(0, 8), Buffer.alloc(64, 0xff)]);
    await expect(
      uploadAsset(owner, new File([new Uint8Array(lying)], "lying.png", { type: "image/png" })),
    ).rejects.toThrow();

    expect(await getDb().select().from(assets)).toHaveLength(0);
  });
});

describe("displayNameFor", () => {
  it.each([
    ["logo.png", "png", "logo.png"],
    ["C:\\Users\\me\\pic.png", "png", "pic.png"],
    ["/tmp/pic.png", "png", "pic.png"],
    ["a\u0000b\u007fc.png", "png", "abc.png"],
    ["  spaced.png  ", "png", "spaced.png"],
    ["", "png", "untitled.png"],
    ["...", "png", "..."],
  ])("reduces %j to %j", (input, extension, expected) => {
    expect(displayNameFor(input, extension)).toBe(expected);
  });

  it("bounds the name to the schema's own limit", () => {
    expect(displayNameFor(`${"a".repeat(400)}.png`, "png")).toHaveLength(300);
  });
});

describe("assetBytesFor", () => {
  it("gives the owner the bytes and the metadata to serve them", async () => {
    const uploaded = await uploadAsset(owner, pngFile());
    const bytes = await assetBytesFor(owner.user, uploaded.assetId);

    expect(bytes.mimeType).toBe("image/png");
    expect(bytes.byteSize).toBe(PNG.byteLength);
    expect(bytes.name).toBe("logo.png");
    const chunks: Buffer[] = [];
    await pipeline(createReadStream(resolveStoredPath(bytes.storagePath)), async function* (src) {
      for await (const chunk of src) chunks.push(chunk as Buffer);
    });
    expect(Buffer.concat(chunks).equals(PNG)).toBe(true);
  });

  it("refuses another user's asset with the same answer as a missing one", async () => {
    const uploaded = await uploadAsset(owner, pngFile());
    // Ids are UUIDs and paths are content-addressed, so ownership is the only thing
    // between two users' blobs; a distinct "forbidden" would confirm the id exists.
    const mine = await refusalOf(assetBytesFor(other.user, uploaded.assetId));
    const missing = await refusalOf(
      assetBytesFor(other.user, "00000000-0000-4000-8000-000000000000"),
    );
    expect(mine.notice).toBe("not_found");
    // Same answer, including the code: a different one would confirm the id exists.
    expect(mine).toEqual(missing);
  });
});

describe("resolveStoredPath", () => {
  it("refuses a stored path that leaves the data directory", async () => {
    // A row whose storagePath was rewritten must not become a way to read arbitrary
    // files off the server.
    for (const attempt of ["../../etc/passwd", "../secrets", "assets/../../../package.json"]) {
      expect(() => resolveStoredPath(attempt)).toThrow(/escapes the asset root/);
    }
  });

  it("resolves a legitimate path inside the data directory", () => {
    const path = resolveStoredPath(`ab/ab${"0".repeat(60)}.png`);
    expect(path.startsWith(getConfig().paths.dataDir)).toBe(true);
  });
});
