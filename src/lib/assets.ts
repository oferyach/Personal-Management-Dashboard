import "server-only";
import { randomUUID } from "node:crypto";

import { and, asc, count, desc, eq, or, sql, type SQL } from "drizzle-orm";

import { MAX_PAGE_SIZE } from "@/lib/productivity";
import { getDb } from "@/db/client";
import {
  ASSET_STATUSES,
  assetFiles,
  assetMetadataExtracted,
  assetMetadataProvider,
  assetSources,
  assets,
} from "@/db/schema/assets";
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
    // One notice per rejection the reader can act on. All of these used to be
    // `invalid_input`, which reads as "you filled the form in wrong" when the file
    // itself is the problem — and gives no way to tell a format that is not
    // accepted from one that arrived truncated or over the ceiling.
    case "too_large":
      return new ActionError("asset_too_large", "asset_too_large");
    case "empty":
      return new ActionError("asset_empty", "asset_empty");
    case "unsupported":
      return new ActionError("asset_unsupported_format", "asset_unsupported_media");
    case "corrupt":
      return new ActionError("asset_corrupt", "asset_corrupt");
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

/** The `assets.kind` values the schema's `assets_kind_chk` admits. */
export type AssetKind = "image" | "video" | "other";

/** The `assets.status` values the schema's `assets_status_chk` admits. */
export type AssetStatus = "pending" | "indexed" | "failed" | "unsupported";

/** Columns a caller may sort by. Mapped, never interpolated — see `orderFor`. */
export type AssetSortBy = "created_at" | "updated_at" | "name" | "kind" | "status";

export interface AssetListQuery {
  kind?: AssetKind;
  status?: AssetStatus;
  /** Substring match on the display name and the original filename. */
  q?: string;
  /**
   * Inclusive `created_at` bounds as ISO instants. `assets.created_at` is stored
   * as ISO-8601 text, so a string comparison against another ISO instant is a
   * correct chronological comparison — no `julianday` round trip needed.
   */
  createdFrom?: string;
  createdBefore?: string;
  sortBy?: AssetSortBy;
  sortOrder?: "asc" | "desc";
  page?: number;
  pageSize?: number;
}

/** One row of a browse listing: enough to render a card without a second query. */
export interface AssetRecord {
  assetId: string;
  name: string;
  originalFilename: string;
  kind: AssetKind;
  status: AssetStatus;
  mimeType: string;
  byteSize: number;
  createdAt: string;
  updatedAt: string;
}

export interface AssetListPage {
  assets: AssetRecord[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

/**
 * Escapes the LIKE wildcards in a search term (same shape as the project and
 * task services), so a caller typing `%` matches a literal percent rather than
 * every row in the table.
 */
function likeTerm(raw: string): string {
  return raw.replace(/[%_/]/g, (ch) => `/${ch}`);
}

/**
 * Maps a requested sort column to a real column, defaulting to newest first.
 *
 * Written as a lookup rather than a dynamic `orderBy(sql.raw(...))` because the
 * column name comes from the query string: a whitelist is the only shape where a
 * typo cannot become injected SQL.
 */
function orderFor(sortBy: AssetSortBy, sortOrder: "asc" | "desc"): SQL {
  const column = {
    created_at: assets.createdAt,
    updated_at: assets.updatedAt,
    name: assets.name,
    kind: assets.kind,
    status: assets.status,
  }[sortBy];
  const direction = sortOrder === "asc" ? asc : desc;
  // The id tiebreaker is not optional. `created_at` is second-resolution text and
  // uploads in the same second are common, so without a stable final key two rows
  // can swap places between pages and one gets shown twice while another never
  // appears. This is also what `assets_owner_created_idx` was built for.
  return sql`${direction(column)}, ${asc(assets.id)}`;
}

/**
 * One page of the caller's own assets.
 *
 * The owner predicate is not optional and is not a parameter: phase 4B has no
 * share-membership table, so there is no second party whose assets this could
 * legitimately return, and the route's permission guard can only answer "may this
 * user browse assets at all". Filtering here is what makes ID guessing and page
 * walking dead ends rather than a way to read someone else's library — the same
 * reasoning that puts the owner check inside `assetBytesFor` rather than its route.
 */
export async function listAssets(
  user: AuthenticatedUser,
  {
    kind,
    status,
    q,
    createdFrom,
    createdBefore,
    sortBy = "created_at",
    sortOrder = "desc",
    page = 1,
    pageSize = 20,
  }: AssetListQuery = {},
): Promise<AssetListPage> {
  const predicates: SQL[] = [eq(assets.ownerUserId, user.id)];

  if (kind !== undefined) predicates.push(eq(assets.kind, kind));
  if (status !== undefined) predicates.push(eq(assets.status, status));

  // Both bounds are inclusive, which is what a "from – to" date range means to a
  // person filling in two pickers. Each is only applied when it is a well-formed
  // instant, so a caller cannot narrow the range to nothing by accident.
  const from = createdFrom === undefined ? null : Date.parse(createdFrom);
  if (from !== null && !Number.isNaN(from)) {
    predicates.push(sql`${assets.createdAt} >= ${new Date(from).toISOString()}`);
  }
  const before = createdBefore === undefined ? null : Date.parse(createdBefore);
  if (before !== null && !Number.isNaN(before)) {
    predicates.push(sql`${assets.createdAt} <= ${new Date(before).toISOString()}`);
  }

  const term = q?.trim();
  if (term !== undefined && term !== "") {
    const pattern = `%${likeTerm(term)}%`;
    // Both name fields are searched because the display name is derived from the
    // filename at upload and a user may have renamed either one since; searching
    // only `name` would make a rename lose the file.
    // `ESCAPE` is spelled in SQL rather than passed as an option: this drizzle
    // version's `like` takes two arguments, and the escape character has to reach
    // SQLite or `likeTerm`'s backslashes would be literal characters to match.
    const search = or(
      sql`${assets.name} LIKE ${pattern} ESCAPE '/'`,
      sql`${assets.originalFilename} LIKE ${pattern} ESCAPE '/'`,
    );
    if (search) predicates.push(search);
  }

  const where = and(...predicates);

  const totalRow = await getDb().select({ total: count() }).from(assets).where(where).get();
  const total = totalRow?.total ?? 0;
  const effectivePageSize = Math.min(Math.max(pageSize, 1), MAX_PAGE_SIZE);
  const effectivePage = Math.max(page, 1);

  const rows = await getDb()
    .select({
      assetId: assets.id,
      name: assets.name,
      originalFilename: assets.originalFilename,
      kind: assets.kind,
      status: assets.status,
      mimeType: assetFiles.mimeType,
      byteSize: assetFiles.byteSize,
      createdAt: assets.createdAt,
      updatedAt: assets.updatedAt,
    })
    .from(assets)
    .innerJoin(assetFiles, eq(assetFiles.assetId, assets.id))
    .where(where)
    .orderBy(orderFor(sortBy, sortOrder))
    .limit(effectivePageSize)
    .offset((effectivePage - 1) * effectivePageSize)
    .all();

  return {
    assets: rows as AssetRecord[],
    total,
    page: effectivePage,
    pageSize: effectivePageSize,
    totalPages: Math.ceil(total / effectivePageSize),
  };
}

/** One stored representation of an asset: the original, or a derived variant. */
export interface AssetFileRecord {
  kind: string;
  mimeType: string;
  byteSize: number;
}

/**
 * What the extractor read out of the file itself.
 *
 * `capturedAt` carries a `Z` suffix only when the file stated a UTC offset; an
 * EXIF timestamp with no offset is the camera's wall-clock time and the zone is
 * genuinely unknown, so this shape must not be read as an instant.
 */
export interface AssetExtractedMetadata {
  format: string | null;
  mimeType: string | null;
  byteSize: number | null;
  width: number | null;
  height: number | null;
  orientation: number | null;
  durationMs: number | null;
  capturedAt: string | null;
}

/** What a cloud provider reported about the item, kept apart from the above. */
export interface AssetProviderMetadata {
  sourceId: string;
  remoteName: string | null;
  remoteSizeBytes: number | null;
  remoteCreatedAt: string | null;
  remoteModifiedAt: string | null;
  category: string | null;
}

export interface AssetDetail {
  assetId: string;
  name: string;
  originalFilename: string;
  description: string | null;
  notes: string | null;
  kind: AssetKind;
  status: AssetStatus;
  createdAt: string;
  updatedAt: string;
  files: AssetFileRecord[];
  /**
   * Null when nothing has been extracted yet, and null when extraction ran and
   * found nothing. Those are different facts that this shape cannot tell apart;
   * `files` and `status` are what a client should branch on.
   */
  extracted: AssetExtractedMetadata | null;
  /** One entry per source. Empty for a local upload, which has no provider. */
  providers: AssetProviderMetadata[];
}

/**
 * The full record for one asset: the row, its stored representations, and the two
 * kinds of metadata kept side by side but never merged.
 *
 * Extracted and provider metadata stay separate because they have different
 * provenance and different trust. Extracted values were read from the caller's own
 * bytes and are always about the stored file; provider values describe an item at
 * somebody else's service and may disagree with the local copy. Collapsing them
 * into one "metadata" object would make a client choose between two sources of
 * truth on the server's behalf.
 *
 * Ownership is checked here, as it is in `assetBytesFor`, for the same reason: it
 * is a property of the row, and a route guard cannot consult the owner column.
 */
export async function assetDetailFor(
  user: AuthenticatedUser,
  assetId: string,
): Promise<AssetDetail | null> {
  const asset = getDb()
    .select()
    .from(assets)
    .where(and(eq(assets.id, assetId), eq(assets.ownerUserId, user.id)))
    .get();

  // Null rather than a thrown error: "not found" and "not yours" answer the same,
  // and the caller has no action to take either way.
  if (!asset) return null;

  const files = await getDb()
    .select({
      kind: assetFiles.kind,
      mimeType: assetFiles.mimeType,
      byteSize: assetFiles.byteSize,
    })
    .from(assetFiles)
    .where(eq(assetFiles.assetId, asset.id))
    .all();

  const extracted = getDb()
    .select({
      format: assetMetadataExtracted.format,
      mimeType: assetMetadataExtracted.mimeType,
      byteSize: assetMetadataExtracted.byteSize,
      width: assetMetadataExtracted.width,
      height: assetMetadataExtracted.height,
      orientation: assetMetadataExtracted.orientation,
      durationMs: assetMetadataExtracted.durationMs,
      capturedAt: assetMetadataExtracted.capturedAt,
    })
    .from(assetMetadataExtracted)
    .where(eq(assetMetadataExtracted.assetId, asset.id))
    .get();

  const providerRows = await getDb()
    .select({
      sourceId: assetMetadataProvider.sourceId,
      remoteName: assetMetadataProvider.remoteName,
      remoteSizeBytes: assetMetadataProvider.remoteSizeBytes,
      remoteCreatedAt: assetMetadataProvider.remoteCreatedAt,
      remoteModifiedAt: assetMetadataProvider.remoteModifiedAt,
      category: assetMetadataProvider.category,
    })
    .from(assetMetadataProvider)
    .innerJoin(assetSources, eq(assetSources.id, assetMetadataProvider.sourceId))
    .where(eq(assetSources.assetId, asset.id))
    .all();

  return {
    assetId: asset.id,
    name: asset.name,
    originalFilename: asset.originalFilename,
    description: asset.description,
    notes: asset.notes,
    kind: asset.kind as AssetKind,
    status: asset.status as AssetStatus,
    createdAt: asset.createdAt,
    updatedAt: asset.updatedAt,
    files: files.map((file) => ({
      kind: file.kind,
      mimeType: file.mimeType,
      byteSize: file.byteSize,
    })),
    extracted: extracted ?? null,
    providers: providerRows.map((row) => ({
      sourceId: row.sourceId,
      remoteName: row.remoteName,
      remoteSizeBytes: row.remoteSizeBytes,
      remoteCreatedAt: row.remoteCreatedAt,
      remoteModifiedAt: row.remoteModifiedAt,
      category: row.category,
    })),
  };
}

/** The derived representations a client may ask for. The original has its own
 * endpoint (`/api/v1/assets/[id]/file`) and is deliberately not one of them. */
export const DERIVED_VARIANT_KINDS = ["thumbnail", "preview", "video_preview"] as const;

export type DerivedVariantKind = (typeof DERIVED_VARIANT_KINDS)[number];

export interface AssetVariant {
  storagePath: string;
  mimeType: string;
  byteSize: number;
}

/**
 * Locates one derived representation of an asset the caller owns.
 *
 * Null covers three cases at once — no such asset, not yours, and no such variant
 * yet — because a client cannot act differently on any of them and a thumbnail job
 * that has not run is an ordinary state, not an error. Phase 4E has not generated
 * thumbnails, so null is the normal answer today.
 */
export async function assetVariantFor(
  user: AuthenticatedUser,
  assetId: string,
  kind: DerivedVariantKind,
): Promise<AssetVariant | null> {
  const row = getDb()
    .select({
      storagePath: assetFiles.storagePath,
      mimeType: assetFiles.mimeType,
      byteSize: assetFiles.byteSize,
    })
    .from(assetFiles)
    .innerJoin(assets, eq(assets.id, assetFiles.assetId))
    .where(and(eq(assets.id, assetId), eq(assets.ownerUserId, user.id), eq(assetFiles.kind, kind)))
    .get();

  if (!row) return null;
  return { storagePath: row.storagePath, mimeType: row.mimeType, byteSize: row.byteSize };
}

/**
 * Cap on the two free-text fields. They are stored as plain text and rendered on
 * one screen, so an unbounded paste would be a self-inflicted layout problem; the
 * limit is generous enough that no real note hits it.
 */
const MAX_TEXT_LENGTH = 4000;

export interface AssetDetailsUpdate {
  name?: string;
  description?: string | null;
  notes?: string | null;
  /**
   * Catalogue status. Editable because nothing else writes it yet: the indexing
   * service that moves `pending` to `indexed` or `failed` is a later phase, so
   * without this the column is a constant. See the note on `kind` below.
   */
  status?: AssetStatus;
}

/**
 * Edits the descriptive columns of one asset the caller owns.
 *
 * Only the keys present in `update` are written, so a form that renders one field
 * cannot blank the others.
 *
 * `kind` stays out of this on purpose. It is a property of the stored bytes, which
 * the store decides from their magic bytes at upload; a form that could set it would
 * let a PNG be described as a video. `status` is different — it is a claim about
 * cataloguing, and until an indexer exists the owner is the only party who can make
 * one, so the column would otherwise never change.
 *
 * Returns the updated row, or null when the asset is missing or belongs to someone
 * else — the same single answer as `assetDetailFor`, because the caller has no
 * action to take either way.
 */
export async function updateAssetDetails(
  user: AuthenticatedUser,
  assetId: string,
  update: AssetDetailsUpdate,
): Promise<AssetRecord | null> {
  const name = update.name === undefined ? undefined : update.name.trim();
  if (name !== undefined && (name === "" || name.length > MAX_NAME_LENGTH)) {
    throw new ActionError("invalid_input", "ASSET_NAME_OUT_OF_RANGE");
  }
  if (update.status !== undefined && !ASSET_STATUSES.includes(update.status)) {
    // Checked against the schema's own list rather than a copy here: the CHECK
    // constraint is the thing that would reject the write, and the message should
    // agree with it.
    throw new ActionError("invalid_input", "ASSET_STATUS_UNKNOWN");
  }
  for (const [value, label] of [
    [update.description, "description"],
    [update.notes, "notes"],
  ] as const) {
    if (typeof value === "string" && value.length > MAX_TEXT_LENGTH) {
      throw new ActionError("invalid_input", `ASSET_${label.toUpperCase()}_TOO_LONG`);
    }
  }

  const db = getDb();
  const owned = db
    .select({ id: assets.id })
    .from(assets)
    .where(and(eq(assets.id, assetId), eq(assets.ownerUserId, user.id)))
    .get();
  if (!owned) return null;

  const now = new Date().toISOString();
  db.update(assets)
    .set({
      ...(name === undefined ? {} : { name }),
      ...(update.description === undefined
        ? {}
        : { description: normalizeText(update.description) }),
      ...(update.notes === undefined ? {} : { notes: normalizeText(update.notes) }),
      ...(update.status === undefined ? {} : { status: update.status }),
      updatedAt: now,
    })
    .where(eq(assets.id, assetId))
    .run();

  recordAudit({
    action: "asset_updated",
    outcome: "success",
    actorUserId: user.id,
    sessionId: user.session.id,
    targetKind: "asset",
    targetId: assetId,
  });

  return assetRecordFor(user, assetId);
}

/** An empty string and NULL mean the same thing on screen; store one of them. */
function normalizeText(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * Deletes one asset record and its stored bytes.
 *
 * The bytes go first and the row second. Reversing that order would leave a
 * window where the row is gone but the file is not, which is exactly the leak the
 * schema comment forbids; the failure mode this order produces is a stored file
 * with no row, which nothing serves and a later sweep can collect.
 *
 * The database delete cascades to sources, files and metadata. Provider metadata
 * is removed with them: it describes an item at somebody else's service, and this
 * deployment does not delete anything there.
 */
export async function deleteAsset(user: AuthenticatedUser, assetId: string): Promise<boolean> {
  const db = getDb();
  const row = db
    .select({ id: assets.id, files: assetFiles.storagePath })
    .from(assets)
    .leftJoin(assetFiles, eq(assetFiles.assetId, assets.id))
    .where(and(eq(assets.id, assetId), eq(assets.ownerUserId, user.id)))
    .all();
  if (row.length === 0) return false;

  const paths = row.map((entry) => entry.files).filter((path): path is string => path !== null);
  for (const path of paths) {
    await removeStoredAsset(path);
  }

  db.delete(assets).where(eq(assets.id, assetId)).run();

  recordAudit({
    action: "asset_deleted",
    outcome: "success",
    actorUserId: user.id,
    sessionId: user.session.id,
    targetKind: "asset",
    targetId: assetId,
    detail: { removedFiles: paths.length },
  });

  return true;
}

/** One listing row for a freshly written asset, read back through the same join. */
function assetRecordFor(user: AuthenticatedUser, assetId: string): AssetRecord | null {
  const row = getDb()
    .select({
      assetId: assets.id,
      name: assets.name,
      originalFilename: assets.originalFilename,
      kind: assets.kind,
      status: assets.status,
      mimeType: assetFiles.mimeType,
      byteSize: assetFiles.byteSize,
      createdAt: assets.createdAt,
      updatedAt: assets.updatedAt,
    })
    .from(assets)
    .innerJoin(assetFiles, eq(assetFiles.assetId, assets.id))
    .where(
      and(eq(assets.id, assetId), eq(assets.ownerUserId, user.id), eq(assetFiles.kind, "original")),
    )
    .get();
  if (!row) return null;
  // Same cast the listing makes: the columns are plain text, and the service is
  // what upholds the value domains.
  return { ...row, kind: row.kind as AssetKind, status: row.status as AssetStatus };
}

/** Re-exported so the route does not reach into the media module for a list. */
export { ASSET_FORMATS };
