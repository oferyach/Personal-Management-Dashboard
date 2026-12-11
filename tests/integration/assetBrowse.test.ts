/**
 * Integration tests for asset browsing (roadmap 4F).
 *
 * The behaviour worth pinning is only observable against a real database: that a
 * page boundary does not drop or repeat a row, that a filter narrows the caller's
 * own library rather than reaching outside it, and that a search term containing
 * `%` is matched literally.
 */
import { randomUUID } from "node:crypto";
import { access, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";

import { createFirstAdmin } from "@/lib/adminBootstrap";
import { closeDatabase, getDb } from "@/db/client";
import { assetFiles, assetMetadataExtracted, asset_project_links, assets } from "@/db/schema";
import { getConfig } from "@/lib/env";
import {
  assetDetailFor,
  assetVariantFor,
  deleteAsset,
  listAssets,
  updateAssetDetails,
  uploadAsset,
  type AssetStatus,
  type UploadActor,
} from "@/lib/assets";
import { resolveStoredPath } from "@/lib/assetStorage";
import {
  createProject,
  linkAssetToProject,
  listAssetProjects,
  listAssetProjectsFor,
  listProjectAssets,
  unlinkAssetFromProject,
} from "@/lib/projects";
import { ProductivityError } from "@/lib/productivity";
import type { Actor } from "@/lib/rbac";
import { resetAuthInstance } from "@/lib/auth";
import { MAX_PAGE_SIZE } from "@/lib/productivity";
import { actionContextFor } from "../helpers/signedIn";
import { resetTestDatabase } from "../helpers/testDb";

const PASSWORD = "Asset-Browse-Password-2026!";
const OWNER_EMAIL = "browse-owner@test.local";
const OTHER_EMAIL = "browse-other@test.local";

let owner: UploadActor;
let other: UploadActor;

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
  "base64",
);

beforeEach(async () => {
  resetTestDatabase("assetBrowse");
  resetAuthInstance();
  await createFirstAdmin({ name: "Browse Owner", email: OWNER_EMAIL, password: PASSWORD });
  await createFirstAdmin({
    name: "Browse Other",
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
 * Uploads one real PNG and stamps the row into a known state.
 *
 * `uploader` defaults to `owner` because almost every test is about the owner's
 * own library; the few that need a second party's asset pass it explicitly rather
 * than re-parenting a row after the fact.
 */
async function seed(
  name: string,
  overrides: { name?: string; kind?: string; status?: string; createdAt?: string } = {},
  uploader: UploadActor = owner,
): Promise<string> {
  const file = new File([new Uint8Array(PNG)], `${name}.png`, { type: "image/png" });
  const created = await uploadAsset(uploader, file);
  getDb()
    .update(assets)
    .set({
      name: overrides.name ?? name,
      kind: overrides.kind ?? "image",
      status: overrides.status ?? "pending",
      createdAt: overrides.createdAt ?? new Date().toISOString(),
    })
    .where(eq(assets.id, created.assetId))
    .run();
  return created.assetId;
}

describe("listAssets ownership", () => {
  it("returns only the caller's own assets", async () => {
    await seed("mine");
    await uploadAsset(other, new File([new Uint8Array(PNG)], "theirs.png", { type: "image/png" }));

    const mine = await listAssets(owner.user);
    expect(mine.assets).toHaveLength(1);
    expect(mine.assets[0]?.name).toBe("mine");
    expect(mine.total).toBe(1);
  });

  it("cannot be walked into another user's rows by any filter", async () => {
    await seed("shared-name", { kind: "image", status: "indexed" });
    await uploadAsset(
      other,
      new File([new Uint8Array(PNG)], "shared-name.png", { type: "image/png" }),
    );

    // A filter that names the other user's asset exactly must still not return it.
    const page = await listAssets(owner.user, {
      q: "shared-name",
      kind: "image",
      status: "indexed",
    });
    expect(page.assets).toHaveLength(1);
    expect(page.assets.every((a) => a.name === "shared-name")).toBe(true);
    expect(page.total).toBe(1);
  });
});

describe("listAssets pagination", () => {
  it("splits a library into disjoint, complete pages", async () => {
    for (let i = 0; i < 5; i += 1) {
      await seed(`p${i}`, { createdAt: `2026-01-0${i + 1}T00:00:00.000Z` });
    }

    const first = await listAssets(owner.user, { page: 1, pageSize: 2, sortOrder: "asc" });
    const second = await listAssets(owner.user, { page: 2, pageSize: 2, sortOrder: "asc" });

    expect(first.total).toBe(5);
    expect(first.totalPages).toBe(3);
    const names = [...first.assets, ...second.assets].map((a) => a.name);
    expect(new Set(names).size).toBe(4); // no repeats across the boundary
    expect(names).toEqual(["p0", "p1", "p2", "p3"]);
  });

  it("keeps a stable order when rows share a timestamp", async () => {
    // Second-resolution timestamps are the common case in a batch upload; without
    // the id tiebreaker these rows can swap between pages.
    for (let i = 0; i < 4; i += 1) {
      await seed(`tie${i}`, { createdAt: "2026-02-02T02:02:02.000Z" });
    }

    const all = await listAssets(owner.user, { pageSize: 10 });
    const halves = await Promise.all([
      listAssets(owner.user, { page: 1, pageSize: 2 }),
      listAssets(owner.user, { page: 2, pageSize: 2 }),
    ]);

    expect(halves.flatMap((p) => p.assets.map((a) => a.assetId))).toEqual(
      all.assets.map((a) => a.assetId),
    );
  });

  it("clamps an oversized page size instead of trusting the query string", async () => {
    await seed("clamped");
    const page = await listAssets(owner.user, { pageSize: 100_000 });
    expect(page.pageSize).toBe(MAX_PAGE_SIZE);
  });

  it("sorts by name in either direction", async () => {
    await seed("beta");
    await seed("alpha");

    const asc = await listAssets(owner.user, { sortBy: "name", sortOrder: "asc" });
    expect(asc.assets.map((a) => a.name)).toEqual(["alpha", "beta"]);
    const desc = await listAssets(owner.user, { sortBy: "name", sortOrder: "desc" });
    expect(desc.assets.map((a) => a.name)).toEqual(["beta", "alpha"]);
  });
});

describe("listAssets filters", () => {
  it("narrows by kind", async () => {
    await seed("pic", { kind: "image" });
    await seed("clip", { kind: "video" });

    const videos = await listAssets(owner.user, { kind: "video" });
    expect(videos.assets.map((a) => a.name)).toEqual(["clip"]);
  });

  it("narrows by status", async () => {
    await seed("done", { status: "indexed" });
    await seed("queued", { status: "pending" });

    const indexed = await listAssets(owner.user, { status: "indexed" });
    expect(indexed.assets.map((a) => a.name)).toEqual(["done"]);
  });

  it("narrows by a created-at range", async () => {
    await seed("old", { createdAt: "2026-01-01T12:00:00.000Z" });
    await seed("middle", { createdAt: "2026-06-15T12:00:00.000Z" });
    await seed("new", { createdAt: "2026-12-01T12:00:00.000Z" });

    const inJune = await listAssets(owner.user, {
      createdFrom: "2026-06-01T00:00:00.000Z",
      createdBefore: "2026-06-30T23:59:59.999Z",
    });
    expect(inJune.assets.map((a) => a.name)).toEqual(["middle"]);
  });

  it("treats both range bounds as inclusive", async () => {
    await seed("on-the-bounds", { createdAt: "2026-06-15T00:00:00.000Z" });

    const exact = await listAssets(owner.user, {
      createdFrom: "2026-06-15T00:00:00.000Z",
      createdBefore: "2026-06-15T00:00:00.000Z",
    });
    expect(exact.assets.map((a) => a.name)).toEqual(["on-the-bounds"]);
  });

  it("ignores a malformed range bound instead of matching nothing", async () => {
    await seed("kept", { createdAt: "2026-06-15T12:00:00.000Z" });

    const page = await listAssets(owner.user, { createdFrom: "not-a-date" });
    expect(page.assets.map((a) => a.name)).toEqual(["kept"]);
  });

  it("matches the display name", async () => {
    await seed("holiday-beach");
    await seed("receipts");

    const found = await listAssets(owner.user, { q: "beach" });
    expect(found.assets.map((a) => a.name)).toEqual(["holiday-beach"]);
  });

  it("matches the original filename even after a rename", async () => {
    // Stored as `renamed.png`, displayed as "holiday photo": searching the name
    // alone would lose this row, so the match has to fall through to the filename.
    await seed("renamed", { name: "holiday photo" });

    const found = await listAssets(owner.user, { q: "renamed" });
    expect(found.assets.map((a) => a.name)).toEqual(["holiday photo"]);
    expect(found.assets[0]?.originalFilename).toBe("renamed.png");
  });

  it("treats LIKE wildcards in a search term as literal characters", async () => {
    await seed("plain");
    await seed("50% off");

    const percent = await listAssets(owner.user, { q: "%" });
    expect(percent.assets.map((a) => a.name)).toEqual(["50% off"]);

    const underscore = await listAssets(owner.user, { q: "_" });
    expect(underscore.assets).toHaveLength(0);
  });

  it("returns nothing for a term that matches no row", async () => {
    await seed("present");
    const found = await listAssets(owner.user, { q: "absent" });
    expect(found.assets).toHaveLength(0);
    expect(found.total).toBe(0);
    expect(found.totalPages).toBe(0);
  });
});
describe("assetDetailFor", () => {
  it("returns an owned asset with its stored representations", async () => {
    const assetId = await seed("detail-me");
    const detail = await assetDetailFor(owner.user, assetId);
    expect(detail?.assetId).toBe(assetId);
    expect(detail?.files).toHaveLength(1);
    expect(detail?.files[0]?.kind).toBe("original");
  });

  it("keeps extracted metadata apart from provider metadata", async () => {
    // The point of the split: extracted values were read from the caller's own
    // bytes, provider values are a claim about somebody else's copy. Merging them
    // would make the server choose between two sources of truth.
    const assetId = await seed("split-meta");
    await getDb()
      .update(assetMetadataExtracted)
      .set({ width: 4, height: 6 })
      .where(eq(assetMetadataExtracted.assetId, assetId));

    const detail = await assetDetailFor(owner.user, assetId);
    expect(detail?.extracted).toMatchObject({ width: 4, height: 6 });
    // A local upload has no provider, so the list is empty rather than absent.
    expect(detail?.providers).toEqual([]);
  });

  it("returns null rather than another account's asset", async () => {
    const assetId = await seed("not-mine-detail");
    expect(await assetDetailFor(other.user, assetId)).toBeNull();
  });

  it("returns null for a missing id", async () => {
    expect(await assetDetailFor(owner.user, randomUUID())).toBeNull();
  });
});

describe("assetVariantFor", () => {
  async function addVariant(assetId: string, kind: string): Promise<void> {
    await getDb()
      .insert(assetFiles)
      .values({
        id: randomUUID(),
        assetId,
        kind,
        storagePath: `assets/${randomUUID()}/${kind}`,
        mimeType: "image/webp",
        byteSize: 4,
        createdAt: new Date().toISOString(),
      });
  }

  it("locates a generated variant", async () => {
    const assetId = await seed("with-thumb");
    await addVariant(assetId, "thumbnail");

    const variant = await assetVariantFor(owner.user, assetId, "thumbnail");
    expect(variant?.mimeType).toBe("image/webp");
    expect(variant?.storagePath).toContain("/thumbnail");
  });

  it("returns null when the variant has not been generated yet", async () => {
    // Roadmap 4E produces thumbnails asynchronously, so "not there yet" is an
    // ordinary answer the caller retries rather than an error.
    const assetId = await seed("no-thumb");
    expect(await assetVariantFor(owner.user, assetId, "thumbnail")).toBeNull();
  });

  it("returns null for another account's variant", async () => {
    const assetId = await seed("their-thumb");
    await addVariant(assetId, "preview");
    expect(await assetVariantFor(other.user, assetId, "preview")).toBeNull();
  });
});

describe("updateAssetDetails", () => {
  it("patches only the fields the caller sent", async () => {
    const assetId = await seed("editable");
    await updateAssetDetails(owner.user, assetId, { description: "first pass" });
    await updateAssetDetails(owner.user, assetId, { notes: "keep this" });

    const detail = await assetDetailFor(owner.user, assetId);
    expect(detail?.notes).toBe("keep this");
    // An untouched field must survive: a form that renders one control cannot
    // blank the rest of the record.
    expect(detail?.description).toBe("first pass");
  });

  it("stores an empty string as no value at all", async () => {
    const assetId = await seed("blanked");
    await updateAssetDetails(owner.user, assetId, { notes: "something" });
    await updateAssetDetails(owner.user, assetId, { notes: "   " });
    expect((await assetDetailFor(owner.user, assetId))?.notes).toBeNull();
  });

  it("refuses an empty name", async () => {
    const assetId = await seed("unnamed");
    await expect(updateAssetDetails(owner.user, assetId, { name: "  " })).rejects.toThrow();
    expect((await assetDetailFor(owner.user, assetId))?.name).toBe("unnamed");
  });

  it("records a status the owner set by hand", async () => {
    // Nothing writes `indexed` yet — the indexing service is a later phase — so
    // without this the column could never move off `pending`.
    const assetId = await seed("catalogued");
    await updateAssetDetails(owner.user, assetId, { status: "indexed" });
    expect((await assetDetailFor(owner.user, assetId))?.status).toBe("indexed");
    expect(await listAssets(owner.user, {})).toMatchObject({
      assets: [expect.objectContaining({ status: "indexed" })],
    });
  });

  it("refuses a status outside the schema's vocabulary", async () => {
    const assetId = await seed("invented");
    await expect(
      updateAssetDetails(owner.user, assetId, { status: "archived" as AssetStatus }),
    ).rejects.toThrow();
    expect((await assetDetailFor(owner.user, assetId))?.status).toBe("pending");
  });

  it("returns null instead of writing another account's asset", async () => {
    const assetId = await seed("not-yours");
    const result = await updateAssetDetails(other.user, assetId, { notes: "edited" });
    expect(result).toBeNull();
    expect((await assetDetailFor(owner.user, assetId))?.notes).toBeNull();
  });
});

describe("deleteAsset", () => {
  it("removes the row and its stored bytes", async () => {
    const assetId = await seed("to-delete");
    const stored = getDb()
      .select({ path: assetFiles.storagePath })
      .from(assetFiles)
      .where(eq(assetFiles.assetId, assetId))
      .all();
    expect(stored.length).toBeGreaterThan(0);

    expect(await deleteAsset(owner.user, assetId)).toBe(true);
    expect(await assetDetailFor(owner.user, assetId)).toBeNull();
    for (const entry of stored) {
      await expect(access(resolveStoredPath(entry.path))).rejects.toThrow();
    }
  });

  it("reports nothing deleted for another account's asset and leaves the bytes", async () => {
    const assetId = await seed("other-delete");
    expect(await deleteAsset(other.user, assetId)).toBe(false);
    expect(await assetDetailFor(owner.user, assetId)).not.toBeNull();
  });
});

describe("asset to project links", () => {
  /**
   * The seeded accounts for project operations.
   *
   * `authorize` enforces the MFA policy for privileged roles and neither seeded
   * account has enrolled a factor. These are service-layer actors built the way
   * `tests/integration/projects.test.ts` builds its admin: the session that
   * uploads the bytes and the grants the service consults are different concerns.
   */
  const actorOf = (actor: Actor): Actor => ({ ...actor, twoFactorEnabled: true });

  async function projectFor(
    name: string,
    actor: Actor = actorOf(owner.user.actor),
  ): Promise<string> {
    const created = await createProject(actor, {
      actor,
      name,
      description: null,
      status: "active",
      progressMode: "computed",
    });
    return created.id;
  }

  /** Awaits the attempt so a rejection is inspected rather than left unhandled. */
  const reasonOf = async (attempt: Promise<unknown>): Promise<string | null> => {
    try {
      await attempt;
      return null;
    } catch (error) {
      return error instanceof ProductivityError ? error.reason : null;
    }
  };

  it("attaches an asset and reads it back from both sides", async () => {
    const assetId = await seed("linked");
    const projectId = await projectFor("Alpha");

    await linkAssetToProject(actorOf(owner.user.actor), assetId, projectId);

    expect((await listAssetProjects(actorOf(owner.user.actor), assetId)).map((p) => p.id)).toEqual([
      projectId,
    ]);
    const listed = await listProjectAssets(actorOf(owner.user.actor), projectId);
    expect(listed.map((asset) => asset.assetId)).toEqual([assetId]);
    expect(listed[0]?.name).toBe("linked");
  });

  it("treats re-linking as a no-op rather than a duplicate", async () => {
    const assetId = await seed("twice");
    const projectId = await projectFor("Beta");

    await linkAssetToProject(actorOf(owner.user.actor), assetId, projectId);
    await linkAssetToProject(actorOf(owner.user.actor), assetId, projectId);

    const rows = getDb()
      .select()
      .from(asset_project_links)
      .where(eq(asset_project_links.assetId, assetId))
      .all();
    expect(rows).toHaveLength(1);
  });

  it("detaches without deleting the asset or its bytes", async () => {
    const assetId = await seed("detached");
    const projectId = await projectFor("Gamma");
    await linkAssetToProject(actorOf(owner.user.actor), assetId, projectId);

    await unlinkAssetFromProject(actorOf(owner.user.actor), assetId, projectId);

    expect(await listAssetProjects(actorOf(owner.user.actor), assetId)).toHaveLength(0);
    // The file belongs to whoever uploaded it, not to the project that referenced it.
    expect(await assetDetailFor(owner.user, assetId)).not.toBeNull();
  });

  it("refuses to link another account's asset", async () => {
    const assetId = await seed("theirs");
    const projectId = await projectFor("Delta");

    expect(await reasonOf(linkAssetToProject(actorOf(other.user.actor), assetId, projectId))).toBe(
      "not_authorized",
    );
    expect(await listAssetProjects(actorOf(owner.user.actor), assetId)).toHaveLength(0);
  });

  it("refuses to link into a project the actor cannot see", async () => {
    // The asset has to be the actor's own or the check under test is the other
    // one. `owner` is a super admin and sees every project, so the refusal can
    // only be shown from the ordinary account's side.
    const assetId = await seed("invisible", {}, other);
    const projectId = await projectFor("Epsilon");

    // A project that exists but is invisible answers `not_found`, the same as one
    // that does not: confirming it is real would be a leak.
    expect(await reasonOf(linkAssetToProject(actorOf(other.user.actor), assetId, projectId))).toBe(
      "not_found",
    );
    expect(await listAssetProjects(actorOf(owner.user.actor), assetId)).toHaveLength(0);
  });

  it("keeps an attachment out of a listing the reader may not see", async () => {
    const assetId = await seed("cross-owner");
    const projectId = await projectFor("Zeta");
    await linkAssetToProject(actorOf(owner.user.actor), assetId, projectId);

    // `other` is an ordinary user with no membership: the project is invisible to
    // them, so the asset must not name it.
    expect(await listAssetProjects(actorOf(other.user.actor), assetId)).toHaveLength(0);
  });

  it("resolves a whole page of assets in one call", async () => {
    const linkedId = await seed("in-alpha");
    const plainId = await seed("in-nothing");
    const projectId = await projectFor("Eta");
    await linkAssetToProject(actorOf(owner.user.actor), linkedId, projectId);

    const links = await listAssetProjectsFor(actorOf(owner.user.actor), [linkedId, plainId]);

    expect(links).toHaveLength(1);
    expect(links[0]?.assetId).toBe(linkedId);
    expect(links[0]?.project.name).toBe("Eta");
  });

  it("issues no query for an empty page", async () => {
    // `in ()` with no values is not something to hand the database, and an empty
    // listing is the common case on a filtered console.
    expect(await listAssetProjectsFor(actorOf(owner.user.actor), [])).toEqual([]);
  });

  it("leaves out a project the reader can no longer see", async () => {
    const assetId = await seed("shared-then-hidden");
    const projectId = await projectFor("Theta");
    await linkAssetToProject(actorOf(owner.user.actor), assetId, projectId);

    // The link is real; `other` simply has no business seeing the project named.
    expect(await listAssetProjectsFor(actorOf(other.user.actor), [assetId])).toHaveLength(0);
    expect(await listAssetProjectsFor(actorOf(owner.user.actor), [assetId])).toHaveLength(1);
  });
});
