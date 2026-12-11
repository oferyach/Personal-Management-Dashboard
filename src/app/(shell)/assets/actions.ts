"use server";

import { redirect } from "next/navigation";

import { ActionError, type NoticeCode } from "@/lib/actionError";
import { mustAllow } from "@/lib/actionGuard";
import { deleteAsset, updateAssetDetails, uploadAsset } from "@/lib/assets";
import type { AssetStatus } from "@/lib/assets";
import { ASSET_STATUSES } from "@/db/schema/assets";
import { linkAssetToProject, unlinkAssetFromProject } from "@/lib/projects";
import { getLogger } from "@/lib/log";
import { actionContext, type ActionContext } from "@/lib/requestAuth";

/**
 * Server actions for the asset console (roadmap 4.4).
 *
 * Same contract as the other consoles: every mutation goes through `src/lib/assets.ts`,
 * which enforces RBAC, size and format limits and the owner predicate. The action
 * redirects back to `/assets` with `?done=` on success or `?notice=` on failure, so
 * the outcome survives the redirect and needs no client script.
 */
const ASSETS_PATH = "/assets";

const log = getLogger("assets.actions");

/**
 * Maps what the service throws onto a notice a reader can act on. Upload failures
 * already arrive as `ActionError` with a machine code naming the reason (too large,
 * unsupported media, empty, corrupt), so the notice stays generic while the code
 * shows in the LTR island instead of being flattened to one sentence.
 */
function noticeOf(error: unknown): { notice: NoticeCode; machineCode: string } {
  if (error instanceof ActionError) {
    return { notice: error.notice, machineCode: error.machineCode ?? error.message };
  }
  return { notice: "failed", machineCode: String(error) };
}

async function run(
  work: (ctx: ActionContext) => Promise<{ done: string; asset?: string } | { notice: NoticeCode }>,
): Promise<never> {
  let outcome: { done: string; asset?: string } | { notice: NoticeCode } = { notice: "failed" };
  try {
    const ctx = await actionContext();
    outcome = await work(ctx);
  } catch (error) {
    const mapped = noticeOf(error);
    // Every rejection is logged with its machine code, not only the unexpected
    // ones. The screen shows a reader-facing sentence, and the code is what says
    // which of the four upload rejections actually fired.
    log.warn("asset action rejected", { notice: mapped.notice, code: mapped.machineCode });
    if (mapped.notice === "failed") {
      log.error("asset action failed", { message: mapped.machineCode });
    }
    outcome = { notice: mapped.notice };
  }
  const query = new URLSearchParams();
  const asset = "asset" in outcome ? outcome.asset : undefined;
  if ("done" in outcome) query.set("done", outcome.done);
  if ("notice" in outcome) query.set("notice", outcome.notice);
  // A mutation that names an asset returns the reader to that asset's page; the
  // ones that do not (a deletion, a rejection) land on the listing.
  const target = asset === undefined ? ASSETS_PATH : `${ASSETS_PATH}/${asset}`;
  redirect(`${target}?${query.toString()}`);
}

/**
 * POST /assets — stores one uploaded file and records it.
 *
 * The form posts `multipart/form-data`; `formData.get()` hands the file back as a
 * `File`, which is exactly the shape `uploadAsset` takes. An empty input is a
 * rejected upload, not a silent no-op: the reader asked to upload something and
 * there was nothing, which deserves an answer.
 */
export async function uploadAssetAction(formData: FormData): Promise<never> {
  return run(async (ctx) => {
    await mustAllow(ctx, "assets.upload");

    const entry = formData.get("file");
    if (!(entry instanceof File) || entry.size === 0) {
      throw new ActionError("asset_missing", "MISSING_FILE");
    }

    const uploaded = await uploadAsset({ user: ctx.user, headers: ctx.headers }, entry);
    return { done: "assetUploaded", asset: uploaded.assetId };
  });
}

/**
 * POST /assets/[id] — edits the descriptive fields of one asset.
 *
 * The permission is `assets.edit.own`, and the service re-checks ownership inside
 * the write, so the guard here only answers "may this account edit assets at all".
 * Untouched fields are not submitted at all rather than submitted empty: the
 * service patches only the keys it is given, so an absent field cannot blank a
 * stored value.
 */
export async function updateAssetAction(formData: FormData): Promise<never> {
  return run(async (ctx) => {
    const assetId = requireAssetId(formData.get("assetId"));
    await mustAllow(ctx, "assets.edit.own");

    const update: Parameters<typeof updateAssetDetails>[2] = {};
    if (formData.has("name")) update.name = String(formData.get("name") ?? "");
    if (formData.has("description")) update.description = String(formData.get("description") ?? "");
    if (formData.has("notes")) update.notes = String(formData.get("notes") ?? "");
    // The select offers exactly the schema's vocabulary; anything else is a value
    // from a hand-edited form, and `updateAssetDetails` rejects it rather than
    // letting the CHECK constraint surface as a 500.
    const status = formData.has("status") ? String(formData.get("status") ?? "") : "";
    if (status !== "") {
      if (!(ASSET_STATUSES as readonly string[]).includes(status)) {
        throw new ActionError("invalid_input", "ASSET_STATUS_UNKNOWN");
      }
      update.status = status as AssetStatus;
    }

    const updated = await updateAssetDetails(ctx.user, assetId, update);
    if (!updated) throw new ActionError("not_found", "ASSET_NOT_OWNED");
    return { done: "assetUpdated", asset: assetId };
  });
}

/**
 * POST /assets/[id] with `intent=delete` — removes the record and its bytes.
 *
 * Deletion is destructive and irreversible, so it carries a confirmation checkbox
 * the form must submit with a known value. A stray submit cannot reach the storage
 * removal, and the reader has to say so deliberately.
 */
export async function deleteAssetAction(formData: FormData): Promise<never> {
  return run(async (ctx) => {
    const assetId = requireAssetId(formData.get("assetId"));
    await mustAllow(ctx, "assets.edit.own");

    if (formData.get("confirm") !== "delete") {
      throw new ActionError("invalid_input", "DELETE_CONFIRMATION_MISSING");
    }

    const removed = await deleteAsset(ctx.user, assetId);
    if (!removed) throw new ActionError("not_found", "ASSET_NOT_OWNED");
    return { done: "assetDeleted" };
  });
}

/** The asset the form was rendered for, as an opaque resource id. */
function requireAssetId(raw: unknown): string {
  const assetId = typeof raw === "string" ? raw.trim() : "";
  if (assetId === "") throw new ActionError("invalid_input", "MISSING_ASSET_ID");
  return assetId;
}

/**
 * POST /assets/[id] — attaches the asset to a project.
 *
 * Gated on `assets.edit.own`: linking changes the asset's description, not the
 * project. What the actor may do with the *project* is decided inside
 * `linkAssetToProject`, which checks membership there rather than trusting this
 * guard — the same split the task→project link uses.
 */
export async function linkAssetAction(formData: FormData): Promise<never> {
  return run(async (ctx) => {
    const assetId = requireAssetId(formData.get("assetId"));
    const projectId =
      typeof formData.get("projectId") === "string" ? String(formData.get("projectId")) : "";
    if (projectId === "") throw new ActionError("invalid_input", "MISSING_PROJECT_ID");
    await mustAllow(ctx, "assets.edit.own");

    await linkAssetToProject(ctx.user.actor, assetId, projectId);
    return { done: "assetLinked", asset: assetId };
  });
}

/**
 * POST /assets/[id] — detaches the asset from a project.
 *
 * Removing the link never removes the asset: the file belongs to whoever uploaded
 * it, and a project ending is not a reason to lose somebody's photo.
 */
export async function unlinkAssetAction(formData: FormData): Promise<never> {
  return run(async (ctx) => {
    const assetId = requireAssetId(formData.get("assetId"));
    const projectId =
      typeof formData.get("projectId") === "string" ? String(formData.get("projectId")) : "";
    if (projectId === "") throw new ActionError("invalid_input", "MISSING_PROJECT_ID");
    await mustAllow(ctx, "assets.edit.own");

    await unlinkAssetFromProject(ctx.user.actor, assetId, projectId);
    return { done: "assetUnlinked", asset: assetId };
  });
}
