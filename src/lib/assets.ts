import "server-only";
import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";

import { getDb } from "@/db/client";
import { assetFiles, assetMetadataExtracted, assetSources, assets } from "@/db/schema/assets";
import { recordAudit } from "@/lib/audit";
import { METADATA_EXTRACTOR, extractImageMetadata } from "@/lib/assetMetadata";
import { ASSET_FORMATS, type AssetFormat } from "@/lib/assetMedia";
import {
  AssetStoreError,
  openStoredAsset,
  removeStoredAsset,
  storeUpload,
  type StoredAsset,
} from "@/lib/assetStorage";
import { ActionError } from "@/lib/actionError";
import type { AuthenticatedUser } from "@/lib/sessions";

/**
 * Phase 4B · the asset service.
 *
 * Sits between the HTTP layer and the blob store, and owns the three decisions
 * that must not be made by a route handler:
 *
 * - **What a name is.** `file.name` is client data, so it is only ever stored as
 *   display text: separators and control characters are stripped and the length
 *   is bounded by the schema's own check. The stored *path* never sees it, which
 *   is what makes traversal a non-issue rather than a defended-against one.
 * - **What dedupe means here.** Two uploads of identical bytes are two logical
 *   assets — possibly owned by different users — sharing one blob on disk. The
 *   lookup is on `asset_files.content_hash`, so a later change to the path scheme
 *   cannot silently start storing duplicates.
 * - **What happens when the database rejects an upload.** The bytes are already
 *   on disk by then, so a failed insert has to take the blob with it unless another
 *   row already shares it. Otherwise every failed upload leaks a file nothing can
 *   name, and the store grows without bound while the schema stays clean.
 */

/** The `assets.kind` value every allowed format maps to. */
const STORED_ASSET_KIND = "image";

/** Upload names are display text; 300 is the schema's own bound (`assets_name_chk`). */
const MAX_NAME_LENGTH = 300;

export interface UploadActor {
  user: AuthenticatedUser;
  headers: Headers;
}

export interface UploadedAsset {
  assetId: string;
  fileId: string;
  name: string;
  format: AssetFormat;
  mimeType: string;
  byteSize: number;
  contentHash: string;
  /** True when the bytes were already stored and this upload reused that blob. */
  deduplicated: boolean;
}

export interface AssetBytes {
  assetId: string;
  name: string;
  storagePath: string;
  mimeType: string;
  byteSize: number;
}

/**
 * Reduces an uploaded filename to display text.
 *
 * Stripping the directory part is not a security measure here — the name never
 * reaches a path — it stops `C:\Users\me\pic.png` from being shown as if the
 * uploader's filesystem were meaningful. Control characters go because they are
 * how a name smuggles a second line into a list.
 */
export function displayNameFor(fileName: string, extension: string): string {
  const base = fileName
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .split(/[/\\]/)
    .pop()
    ?.trim()
    .slice(0, MAX_NAME_LENGTH);
  return base && base.length > 0 ? base : `untitled.${extension}`;
}

/**
 * Describes a just-stored image, or null if it cannot be described.
 *
 * Going through `openStoredAsset` rather than the raw path keeps the path-traversal
 * check in one place: extraction is only ever pointed at a path the store has
 * already vouched for as inside the asset root.
 */
async function describeStoredAsset(relativePath: string) {
  try {
    const opened = await openStoredAsset(relativePath);
    return await extractImageMetadata(opened.absolutePath);
  } catch {
    // Missing blob, unreadable file, decoder that chokes. The upload is still
    // valid; only the description is absent, and an absent description is a null
    // column rather than a wrong one.
    return null;
  }
}

/** Maps a store failure onto the form/API vocabulary. */
function storeErrorToAction(error: unknown): unknown {
  if (!(error instanceof AssetStoreError)) return error;
  switch (error.reason) {
    case "too_large":
      return new ActionError("invalid_input", "asset_too_large");
    case "empty":
      return new ActionError("invalid_input", "asset_empty");
    case "unsupported":
      return new ActionError("invalid_input", "asset_unsupported_media");
    case "corrupt":
      return new ActionError("invalid_input", "asset_corrupt");
    default:
      return new ActionError("failed", "asset_store_failed");
  }
}

/**
 * Stores an uploaded file and records the rows describing it.
 *
 * The order is store-then-record, never the reverse: a row must not exist for
 * bytes that are not on disk, because the read path would then serve a 404 for an
 * asset the list still shows. The cost is the rollback in the `catch`, which is
 * the cheaper of the two failures.
 */
export async function uploadAsset(actor: UploadActor, file: File): Promise<UploadedAsset> {
  const now = new Date().toISOString();
  let stored: StoredAsset;
  try {
    stored = await storeUpload(file.stream());
  } catch (error) {
    throw storeErrorToAction(error);
  }

  const name = displayNameFor(file.name, stored.media.extension);

  try {
    const assetId = randomUUID();
    const fileId = randomUUID();

    // Describing the image happens before the transaction: it reads a file, and a
    // database write should not be held open across disk I/O. A failure here is
    // not a failure to upload — `describeStoredAsset` returns null rather than
    // throwing, so the asset is recorded without metadata instead of not at all.
    const described = await describeStoredAsset(stored.relativePath);

    getDb().transaction((db) => {
      db.insert(assets)
        .values({
          id: assetId,
          ownerUserId: actor.user.id,
          kind: STORED_ASSET_KIND,
          name,
          originalFilename: name,
          status: "pending",
          createdAt: now,
          updatedAt: now,
        })
        .run();

      if (described) {
        db.insert(assetMetadataExtracted)
          .values({
            id: randomUUID(),
            assetId,
            format: stored.media.format,
            mimeType: stored.media.mime,
            byteSize: stored.bytes,
            width: described.width,
            height: described.height,
            orientation: described.orientation,
            capturedAt: described.capturedAt,
            extractor: METADATA_EXTRACTOR,
            extractedAt: now,
          })
          .run();
      }

      db.insert(assetFiles)
        .values({
          id: fileId,
          assetId,
          kind: "original",
          storagePath: stored.relativePath,
          contentHash: stored.contentHash,
          mimeType: stored.media.mime,
          byteSize: stored.bytes,
          fileModifiedAt: now,
          createdAt: now,
        })
        .run();

      // A local upload still gets a source row: it is what says where these bytes
      // came from, and it keeps the provenance columns uniform across local and
      // provider assets instead of leaving local ones with a hole.
      db.insert(assetSources)
        .values({
          id: randomUUID(),
          assetId,
          provider: "local",
          remotePath: stored.relativePath,
          syncState: "synced",
          createdAt: now,
        })
        .run();
    });

    recordAudit({
      action: "asset_uploaded",
      outcome: "success",
      actorUserId: actor.user.id,
      targetKind: "asset",
      targetId: assetId,
      sessionId: actor.user.session.id,
      headers: actor.headers,
      detail: {
        format: stored.media.format,
        byteSize: stored.bytes,
        contentHash: stored.contentHash,
        deduplicated: stored.deduplicated,
      },
    });

    return {
      assetId,
      fileId,
      name,
      format: stored.media.format,
      mimeType: stored.media.mime,
      byteSize: stored.bytes,
      contentHash: stored.contentHash,
      deduplicated: stored.deduplicated,
    };
  } catch (error) {
    // The blob is on disk but no row claims it. Removing it is only safe because
    // nothing has been committed yet, so no other row can be pointing here — and
    // only when the store did not hand us a blob that already existed.
    if (!stored.deduplicated) {
      await removeStoredAsset(stored.relativePath).catch(() => undefined);
    }
    throw error;
  }
}

/**
 * Resolves the bytes of one asset for delivery.
 *
 * Ownership is checked here rather than in the route because it is a property of
 * the row, not of the request: the route's permission guard can only ask "may this
 * user download assets at all", and the answer to "may *this* user download
 * *this* asset" needs the owner column. Phase 4B has no share membership table, so
 * a non-owner is refused even with `assets.download`; `assets.view.shared` has
 * nothing to consult yet and is deliberately not honoured.
 */
export async function assetBytesFor(user: AuthenticatedUser, assetId: string): Promise<AssetBytes> {
  const row = getDb()
    .select({
      assetId: assets.id,
      ownerUserId: assets.ownerUserId,
      name: assets.name,
      storagePath: assetFiles.storagePath,
      mimeType: assetFiles.mimeType,
      byteSize: assetFiles.byteSize,
    })
    .from(assets)
    .innerJoin(assetFiles, eq(assetFiles.assetId, assets.id))
    .where(eq(assets.id, assetId))
    .get();

  if (!row || row.ownerUserId !== user.id) {
    // One answer for "missing" and "not yours": a distinct 403 here would confirm
    // that an asset exists under an ID the caller has no business probing.
    throw new ActionError("not_found");
  }

  return {
    assetId: row.assetId,
    name: row.name,
    storagePath: row.storagePath,
    mimeType: row.mimeType,
    byteSize: row.byteSize,
  };
}

/** Re-exported so the route does not reach into the media module for a list. */
export { ASSET_FORMATS };
