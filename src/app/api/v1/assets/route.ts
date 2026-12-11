import { recordAudit } from "@/lib/audit";
import { apiErrorResponse } from "@/lib/api";
import { MAX_ASSET_BYTES } from "@/lib/assetMedia";
import { assetListParams, parseQuery, type AssetListParams } from "@/lib/assetsApi";
import { listAssets, uploadAsset } from "@/lib/assets";
import { API_ERRORS } from "@/lib/http";
import { consumeRateLimit } from "@/lib/rateLimit";
import { resolveApiUser } from "@/lib/requestAuth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Uploads per window. The auth ceiling is sized for attempts at a password; a
 * batch of photos is a different shape, so uploads get their own — otherwise one
 * legitimate import trips the login limit and locks the account out of nothing it
 * asked for.
 */
const UPLOAD_WINDOW_SEC = 60;
const UPLOAD_MAX_PER_WINDOW = 20;

/**
 * `GET /api/v1/assets` — one page of the caller's own asset library.
 *
 * Filters, sorting and paging are all decided here and applied in the service,
 * which adds the owner predicate. This route never widens the result: a filter is
 * a way to narrow a library, never to reach into another user's.
 *
 * Rows carry only display and index fields. Extracted and provider metadata is a
 * separate response shape on `/api/v1/assets/[id]`, because it is optional, can
 * be large, and a listing of a hundred cards does not need a hundred metadata
 * rows.
 */
export async function GET(request: Request): Promise<Response> {
  const actor = await resolveApiUser("assets.view.own");
  if (!actor.ok) return Response.json({ error: actor.code }, { status: actor.status });

  try {
    const params = parseQuery(request, assetListParams);
    const page = await listAssets(actor.user, toAssetListQuery(params));
    return Response.json({ data: page });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

/** Maps the wire shape onto the service's query type, dropping unset options. */
function toAssetListQuery(params: AssetListParams) {
  return {
    kind: params.kind,
    status: params.status,
    q: params.q,
    sortBy: params.sort,
    sortOrder: params.order,
    page: params.page,
    pageSize: params.pageSize,
  };
}

/**
 * `POST /api/v1/assets` — store one uploaded image.
 *
 * Accepts `multipart/form-data` with a single `file` field. `request.formData()`
 * is consumed here rather than streamed by hand: under the `MAX_ASSET_BYTES`
 * ceiling the platform's own buffering is cheaper than a hand-rolled parser, and
 * by the time the service sees the stream the bytes are known to be complete —
 * which is what lets validation look at a tail without guessing.
 *
 * The size check on `content-length` is a courtesy, not the limit: the header is
 * client-controlled and may be absent, so the authoritative enforcement stays in
 * the store's write path.
 */
export async function POST(request: Request): Promise<Response> {
  const actor = await resolveApiUser("assets.upload");
  if (!actor.ok) return Response.json({ error: actor.code }, { status: actor.status });
  const { user } = actor;

  const contentLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > MAX_ASSET_BYTES) {
    return Response.json({ error: "asset_too_large", maxBytes: MAX_ASSET_BYTES }, { status: 400 });
  }

  const decision = consumeRateLimit(`assets:upload:${user.id}`, {
    windowSec: UPLOAD_WINDOW_SEC,
    maxRequests: UPLOAD_MAX_PER_WINDOW,
  });
  if (!decision.allowed) {
    recordAudit({
      action: "rate_limited",
      outcome: "denied",
      actorUserId: user.id,
      sessionId: user.session.id,
      targetKind: "asset",
      detail: { scope: "assets.upload", count: decision.count },
    });
    return Response.json(
      { error: "too_many_uploads", retryAfterSec: decision.retryAfterSec },
      { status: 429, headers: { "Retry-After": String(decision.retryAfterSec) } },
    );
  }

  try {
    const formData = await request.formData().catch(() => null);
    const file = formData?.get("file");
    if (!(file instanceof File)) {
      throw API_ERRORS.badRequest("A multipart `file` field is required", { field: "file" });
    }

    const asset = await uploadAsset({ user, headers: request.headers }, file);
    return Response.json({ data: asset }, { status: 201 });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
