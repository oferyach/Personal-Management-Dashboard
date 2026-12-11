import "server-only";
import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { getConfig } from "@/lib/env";
import {
  HEAD_BYTES,
  MAX_ASSET_BYTES,
  TAIL_BYTES,
  createStreamHash,
  inspectMedia,
  type MediaInspection,
  type MediaWindow,
} from "@/lib/assetMedia";

/**
 * Phase 4B · the bounded blob store behind `assets`.
 *
 * Two properties this file exists to guarantee:
 *
 * **Bounded.** An upload is streamed to a partial file in fixed chunks and the
 * running total is checked as it goes, so a client that keeps sending past the
 * ceiling is cut off after one chunk rather than after being fully buffered. The
 * ceiling (`MAX_ASSET_BYTES`) is enforced while reading, not after.
 *
 * **Contained.** The stored path is derived only from the content hash and an
 * extension chosen from the allowlist — never from the upload's filename, which
 * is client data. A name like `../../../../etc/passwd` therefore has no way to
 * reach the filesystem, because it is never part of one. Reads resolve through
 * `resolveStoredPath`, which re-checks containment as a second line of defence
 * against a row whose path was written by something else.
 *
 * Writes are partial-then-rename: the bytes land in `partial/` under a unique
 * name and are moved into place only once validated, so a rejected or
 * interrupted upload leaves no asset that a row could point at, and every exit
 * path removes the partial file.
 */

export type AssetStoreReason = "empty" | "too_large" | "unsupported" | "corrupt" | "io";

export class AssetStoreError extends Error {
  readonly reason: AssetStoreReason;

  constructor(reason: AssetStoreReason, message?: string) {
    super(message ?? reason);
    this.name = "AssetStoreError";
    this.reason = reason;
  }
}

export interface StoredAsset {
  /** Path relative to the asset root; what the `assets.path` column holds. */
  relativePath: string;
  bytes: number;
  contentHash: string;
  /** True when an identical blob was already stored and this upload reused it. */
  deduplicated: boolean;
  media: MediaInspection;
}

export interface OpenedAsset {
  absolutePath: string;
  bytes: number;
}

function assetRoot(): string {
  return path.join(getConfig().paths.dataDir, "assets");
}

function partialRoot(): string {
  return path.join(assetRoot(), "partial");
}

/**
 * `<root>/<hh>/<ll>/<hash>.<ext>` — sharded so no single directory accumulates
 * the whole library, and named by content so two uploads of one file are one
 * file. Both segments come from the hash, so the path cannot carry a separator,
 * a dot-dot, or a NUL from anything the uploader sent.
 */
export function storedRelativePath(contentHash: string, extension: string): string {
  return path.posix.join(
    contentHash.slice(0, 2),
    contentHash.slice(2, 4),
    `${contentHash}.${extension}`,
  );
}

/**
 * Resolves a stored relative path and proves it stays inside the asset root.
 *
 * The check is on the resolved absolute path, not on the string: `..` segments
 * are collapsed by `resolve`, so testing the input would let
 * `a/../../etc/passwd` through while `resolve` had already left the root.
 */
export function resolveStoredPath(relativePath: string): string {
  const root = assetRoot();
  const absolute = path.resolve(root, relativePath);
  const inside = absolute === root || absolute.startsWith(root + path.sep);
  if (!inside) {
    throw new AssetStoreError("io", "stored asset path escapes the asset root");
  }
  return absolute;
}

/**
 * Reads just the head and tail of a stored file — the only parts validation
 * looks at. Both windows come from one open handle, and for a file short enough
 * to fit in `HEAD_BYTES` the tail is that same read rather than a second one.
 */
async function readWindows(absolutePath: string, bytes: number): Promise<MediaWindow> {
  const handle = await open(absolutePath, "r");
  try {
    const headLength = Math.min(HEAD_BYTES, bytes);
    const tailLength = Math.min(TAIL_BYTES, bytes);
    const headTailOffset = Math.max(0, bytes - tailLength);
    const head = Buffer.alloc(headLength);
    if (headLength > 0) await handle.read(head, 0, headLength, 0);

    // When the file fits inside the head window the tail is already in `head`.
    const tail =
      headTailOffset < headLength
        ? head.subarray(headTailOffset)
        : await (() => {
            // Read into a buffer of the exact window length rather than
            // `readFile({position})`: the handle type has no positioned read, and
            // a buffer sized by the window cannot return more than the window.
            const buffer = Buffer.alloc(tailLength);
            return handle.read(buffer, 0, tailLength, headTailOffset).then(() => buffer);
          })();

    return { head, tail, bytes };
  } finally {
    await handle.close();
  }
}
/**
 * Streams an upload into `partial/` and validates what landed.
 *
 * The size ceiling is checked inside the transform, before the chunk is written,
 * so the write stream never sees more than `MAX_ASSET_BYTES` bytes and the hash
 * never sees more either. Throwing from a `pipeline` transform tears down both
 * ends, which is what stops the client's socket rather than draining it.
 */
export async function storeUpload(stream: ReadableStream<Uint8Array>): Promise<StoredAsset> {
  const partialDir = partialRoot();
  await mkdir(partialDir, { recursive: true, mode: 0o700 });
  const partialPath = path.join(partialDir, `${randomUUID()}.part`);

  const hasher = createStreamHash();
  let total = 0;
  try {
    await pipeline(
      Readable.fromWeb(stream as import("node:stream/web").ReadableStream<Uint8Array>),
      async function* (source: AsyncIterable<Uint8Array>) {
        for await (const chunk of source) {
          total += chunk.byteLength;
          if (total > MAX_ASSET_BYTES) throw new AssetStoreError("too_large");
          hasher.update(chunk);
          yield chunk;
        }
      },
      createWriteStream(partialPath, { mode: 0o600 }),
    );
  } catch (error) {
    // Every exit from here removes the partial: a rejected upload must not leave
    // a file that a later run could mistake for a committed asset.
    await rm(partialPath, { force: true });
    if (error instanceof AssetStoreError) throw error;
    throw new AssetStoreError("io", error instanceof Error ? error.message : "upload failed");
  }

  if (total === 0) {
    await rm(partialPath, { force: true });
    throw new AssetStoreError("empty");
  }

  const contentHash = hasher.digest();
  const { head, tail } = await readWindows(partialPath, total);
  const inspected = inspectMedia({ head, tail, bytes: total });
  if (!inspected.inspection) {
    await rm(partialPath, { force: true });
    throw new AssetStoreError(inspected.reason as AssetStoreReason);
  }

  const media: MediaInspection = { ...inspected.inspection, contentHash };
  const relativePath = storedRelativePath(contentHash, media.extension);
  const finalPath = resolveStoredPath(relativePath);

  // The path is the hash, so an existing file at it *is* the same bytes: keep it
  // and drop the copy just written rather than storing the blob twice.
  const existing = await exists(finalPath);
  if (existing) {
    await rm(partialPath, { force: true });
    return { relativePath, bytes: total, contentHash, deduplicated: true, media };
  }

  await mkdir(path.dirname(finalPath), { recursive: true, mode: 0o700 });
  try {
    // Same-filesystem rename: atomic, so a row is never written against a path
    // that is only half there.
    await rename(partialPath, finalPath);
  } catch (error) {
    await rm(partialPath, { force: true });
    throw new AssetStoreError("io", error instanceof Error ? error.message : "commit failed");
  }

  return { relativePath, bytes: total, contentHash, deduplicated: false, media };
}

/** Opens a stored asset for delivery, after proving its path is inside the root. */
export async function openStoredAsset(relativePath: string): Promise<OpenedAsset> {
  const absolutePath = resolveStoredPath(relativePath);
  let info;
  try {
    info = await stat(absolutePath);
  } catch {
    throw new AssetStoreError("io", "stored asset is missing");
  }
  return { absolutePath, bytes: info.size };
}

/**
 * Creates a readable stream over a stored asset for a response body.
 *
 * `start`/`end` are inclusive byte offsets and produce a stream over that window
 * only. They exist for `Range` responses, where a video player seeks by asking for
 * a middle chunk rather than downloading from the beginning; passing no options
 * streams the whole file, as before.
 */
export function readStreamFor(
  absolutePath: string,
  options: { start?: number; end?: number } = {},
): ReadableStream<Uint8Array> {
  const { start = 0, end } = options;
  const range: { start?: number; end?: number } = {};
  if (start > 0) range.start = start;
  if (end !== undefined) range.end = end;
  return Readable.toWeb(createReadStream(absolutePath, range)) as ReadableStream<Uint8Array>;
}

/**
 * Deletes a stored blob. Called after the row is gone, so the failure mode is an
 * orphaned file rather than a row pointing at nothing.
 */
export async function removeStoredAsset(relativePath: string): Promise<void> {
  await rm(resolveStoredPath(relativePath), { force: true });
}

async function exists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}
