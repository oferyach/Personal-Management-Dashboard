/**
 * Integration tests for the asset metadata tables (phase 4A).
 *
 * These tests exercise the schema as SQLite enforces it: text identifiers,
 * provenance separation, the unique indexes that carry the invariants, and
 * cascade behaviour. Anything the schema cannot express (cross-table owner
 * agreement, filesystem bytes) is deliberately out of scope here and belongs
 * to the service layer.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { createFirstAdmin } from "@/lib/adminBootstrap";
import { closeDatabase, getDb } from "@/db/client";
import {
  assetFiles,
  assetMetadataExtracted,
  assetMetadataProvider,
  assetSources,
  assets,
  collectionItems,
  collections,
} from "@/db/schema";
import { resetAuthInstance } from "@/lib/auth";
import { resetTestDatabase } from "../helpers/testDb";

const PASSWORD = "Asset-Schema-Password-2026!";
let adminUserId: string;
let otherUserId: string;

/** Timestamps are written by the caller, never defaulted by the database. */
const now = () => new Date().toISOString();

beforeEach(async () => {
  resetTestDatabase("assetSchema");
  const admin = await createFirstAdmin({
    name: "Asset Schema Test Admin",
    email: "asset-schema-admin@test.local",
    password: PASSWORD,
  });
  adminUserId = admin.id;
  const other = await createFirstAdmin({
    name: "Other User",
    email: "asset-other@test.local",
    password: PASSWORD,
    role: "user",
  });
  otherUserId = other.id;
  resetAuthInstance();
});

afterAll(() => {
  closeDatabase();
});

/** Insert an asset and return its generated id. */
async function makeAsset(
  ownerUserId: string,
  overrides: Partial<typeof assets.$inferInsert> = {},
): Promise<string> {
  const id = `asset-${crypto.randomUUID()}`;
  await getDb()
    .insert(assets)
    .values({
      id,
      ownerUserId,
      name: "Test asset",
      originalFilename: "test.jpg",
      kind: "image",
      createdAt: now(),
      updatedAt: now(),
      ...overrides,
    });
  return id;
}

describe("asset identifier and timestamp conventions", () => {
  it("uses text primary keys and ISO text timestamps like the rest of the schema", async () => {
    const assetId = await makeAsset(adminUserId);
    const [asset] = (await getDb()
      .select()
      .from(assets)
      .limit(1)) as (typeof assets.$inferSelect)[];

    expect(asset!.id).toBe(assetId);
    // round-trips as a plain string, no integer coercion
    expect(typeof asset!.createdAt).toBe("string");
    expect(asset!.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(asset!.status).toBe("pending");
    expect(asset!.kind).toBe("image");
  });

  it("leaves timestamps the caller does not supply unset rather than inventing them", async () => {
    const assetId = await makeAsset(adminUserId);
    await getDb()
      .insert(assetSources)
      .values({
        id: `source-${crypto.randomUUID()}`,
        assetId,
        provider: "local",
        remotePath: "uploads/test.jpg",
        createdAt: now(),
      });

    const [source] = (await getDb()
      .select()
      .from(assetSources)) as (typeof assetSources.$inferSelect)[];

    expect(source!.lastSyncedAt).toBeNull();
    // accountId/remoteId are absent for a local source; the schema must not
    // fill them with a placeholder.
    expect(source!.accountId).toBeNull();
    expect(source!.remoteId).toBeNull();
  });
});

describe("asset metadata provenance", () => {
  it("keeps extracted and provider metadata in separate rows", async () => {
    const assetId = await makeAsset(adminUserId);
    const sourceId = `source-${crypto.randomUUID()}`;
    await getDb().insert(assetSources).values({
      id: sourceId,
      assetId,
      provider: "onedrive",
      accountId: "account-1",
      remoteId: "item-1",
      remotePath: "/Photos/holiday.jpg",
      syncState: "synced",
      lastSyncedAt: now(),
      createdAt: now(),
    });

    await getDb()
      .insert(assetMetadataExtracted)
      .values({
        id: `meta-${crypto.randomUUID()}`,
        assetId,
        format: "jpeg",
        width: 4032,
        height: 3024,
        extractor: "test/1.0",
        extractedAt: now(),
      });
    await getDb()
      .insert(assetMetadataProvider)
      .values({
        id: `pmeta-${crypto.randomUUID()}`,
        sourceId,
        remoteName: "holiday.jpg",
        remoteSizeBytes: 2_048_000,
        remoteETag: "etag-1",
        fetchedAt: now(),
      });

    const extracted = (await getDb()
      .select()
      .from(assetMetadataExtracted)) as (typeof assetMetadataExtracted.$inferSelect)[];
    const provider = (await getDb()
      .select()
      .from(assetMetadataProvider)) as (typeof assetMetadataProvider.$inferSelect)[];

    expect(extracted).toHaveLength(1);
    expect(provider).toHaveLength(1);
    // The file says 4032x3024; the provider says 2 MB. Neither overwrites the
    // other and neither is merged into the asset row.
    expect(extracted[0]!.width).toBe(4032);
    expect(provider[0]!.remoteSizeBytes).toBe(2_048_000);
    // Neither table carries the other's fields: there is no merged column set
    // to read a wrong-provenance value out of.
    expect(Object.keys(extracted[0]!)).not.toContain("remoteName");
    expect(Object.keys(provider[0]!)).not.toContain("width");
  });

  it("allows extracted metadata columns to stay unknown", async () => {
    const assetId = await makeAsset(adminUserId);
    await getDb()
      .insert(assetMetadataExtracted)
      .values({ id: `meta-${crypto.randomUUID()}`, assetId });

    const [row] = (await getDb()
      .select()
      .from(assetMetadataExtracted)) as (typeof assetMetadataExtracted.$inferSelect)[];

    expect(row!.width).toBeNull();
    expect(row!.capturedAt).toBeNull();
    expect(row!.extractor).toBeNull();
  });

  it("rejects a provider source that carries a remote id without an account", async () => {
    const assetId = await makeAsset(adminUserId);
    await expect(
      getDb()
        .insert(assetSources)
        .values({
          id: `source-${crypto.randomUUID()}`,
          assetId,
          provider: "onedrive",
          accountId: null,
          remoteId: "item-orphan",
          createdAt: now(),
        }),
    ).rejects.toThrow();
  });
});

describe("asset unique invariants", () => {
  it("rejects a second original file for the same asset", async () => {
    const assetId = await makeAsset(adminUserId);
    const insert = (kind: string, path: string) =>
      getDb()
        .insert(assetFiles)
        .values({
          id: `file-${crypto.randomUUID()}`,
          assetId,
          kind,
          storagePath: path,
          createdAt: now(),
        });

    await insert("original", "originals/test.jpg");
    await expect(insert("thumbnail", "thumbnails/test.jpg")).resolves.toMatchObject({ changes: 1 });
    await expect(insert("original", "originals/other.jpg")).rejects.toThrow();
  });

  it("rejects a second extracted-metadata row for the same asset", async () => {
    const assetId = await makeAsset(adminUserId);
    const insert = () =>
      getDb()
        .insert(assetMetadataExtracted)
        .values({
          id: `meta-${crypto.randomUUID()}`,
          assetId,
        });

    await insert();
    await expect(insert()).rejects.toThrow();
  });

  it("rejects the same provider item being attached to two assets", async () => {
    const first = await makeAsset(adminUserId);
    const second = await makeAsset(adminUserId);
    const insert = (assetId: string) =>
      getDb()
        .insert(assetSources)
        .values({
          id: `source-${crypto.randomUUID()}`,
          assetId,
          provider: "onedrive",
          accountId: "account-1",
          remoteId: "same-remote-item",
          createdAt: now(),
        });

    await insert(first);
    await expect(insert(second)).rejects.toThrow();
  });

  it("allows two local uploads with no remote identity", async () => {
    const first = await makeAsset(adminUserId);
    const second = await makeAsset(adminUserId);
    const insert = (assetId: string) =>
      getDb()
        .insert(assetSources)
        .values({
          id: `source-${crypto.randomUUID()}`,
          assetId,
          provider: "local",
          remotePath: `uploads/${crypto.randomUUID()}.jpg`,
          createdAt: now(),
        });

    await insert(first);
    await expect(insert(second)).resolves.toMatchObject({ changes: 1 });
  });

  it("allows the same collection name under different owners", async () => {
    const insert = (ownerUserId: string) =>
      getDb()
        .insert(collections)
        .values({
          id: `collection-${crypto.randomUUID()}`,
          ownerUserId,
          name: "Trips",
          createdAt: now(),
          updatedAt: now(),
        });

    await insert(adminUserId);
    await expect(insert(otherUserId)).resolves.toMatchObject({ changes: 1 });
    // ...but not twice for one owner.
    await expect(insert(adminUserId)).rejects.toThrow();
  });

  it("rejects an empty collection name", async () => {
    await expect(
      getDb()
        .insert(collections)
        .values({
          id: `collection-${crypto.randomUUID()}`,
          ownerUserId: adminUserId,
          name: "",
          createdAt: now(),
          updatedAt: now(),
        }),
    ).rejects.toThrow();
  });
});

describe("asset cascade behaviour", () => {
  it("removes dependent rows when an asset is deleted", async () => {
    const assetId = await makeAsset(adminUserId);
    const sourceId = `source-${crypto.randomUUID()}`;
    await getDb().insert(assetSources).values({
      id: sourceId,
      assetId,
      provider: "onedrive",
      accountId: "account-1",
      remoteId: "item-1",
      createdAt: now(),
    });
    await getDb()
      .insert(assetFiles)
      .values({
        id: `file-${crypto.randomUUID()}`,
        assetId,
        kind: "original",
        storagePath: "originals/test.jpg",
        createdAt: now(),
      });
    await getDb()
      .insert(assetMetadataExtracted)
      .values({
        id: `meta-${crypto.randomUUID()}`,
        assetId,
        format: "jpeg",
      });
    await getDb()
      .insert(assetMetadataProvider)
      .values({
        id: `pmeta-${crypto.randomUUID()}`,
        sourceId,
        remoteName: "test.jpg",
      });

    await getDb().delete(assets);

    // Deleting metadata rows is not deleting the bytes on disk; that is a
    // storage operation, asserted separately in phase 4J.
    expect(await getDb().select().from(assetSources)).toHaveLength(0);
    expect(await getDb().select().from(assetFiles)).toHaveLength(0);
    expect(await getDb().select().from(assetMetadataExtracted)).toHaveLength(0);
    expect(await getDb().select().from(assetMetadataProvider)).toHaveLength(0);
  });

  it("removes memberships when a collection is deleted but keeps the assets", async () => {
    const assetId = await makeAsset(adminUserId);
    const collectionId = `collection-${crypto.randomUUID()}`;
    await getDb().insert(collections).values({
      id: collectionId,
      ownerUserId: adminUserId,
      name: "Trips",
      createdAt: now(),
      updatedAt: now(),
    });
    await getDb()
      .insert(collectionItems)
      .values({
        id: `item-${crypto.randomUUID()}`,
        collectionId,
        assetId,
        addedAt: now(),
      });

    await getDb().delete(collections);

    expect(await getDb().select().from(collectionItems)).toHaveLength(0);
    // Deleting a collection must never take the asset with it.
    expect(await getDb().select().from(assets)).toHaveLength(1);
  });

  it("rejects a membership pointing at a missing asset", async () => {
    const collectionId = `collection-${crypto.randomUUID()}`;
    await getDb().insert(collections).values({
      id: collectionId,
      ownerUserId: adminUserId,
      name: "Trips",
      createdAt: now(),
      updatedAt: now(),
    });

    await expect(
      getDb()
        .insert(collectionItems)
        .values({
          id: `item-${crypto.randomUUID()}`,
          collectionId,
          assetId: "asset-that-does-not-exist",
          addedAt: now(),
        }),
    ).rejects.toThrow();
  });
});
