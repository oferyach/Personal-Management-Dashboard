import { apiErrorResponse } from "@/lib/api";
import { assetDetailFor } from "@/lib/assets";
import { API_ERRORS } from "@/lib/http";
import { resolveApiUser } from "@/lib/requestAuth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * `GET /api/v1/assets/[id]` — one asset with its files and both metadata kinds.
 *
 * Extracted and provider metadata are returned as separate keys rather than merged
 * (see `assetDetailFor`): they describe different things and a client that shows
 * "taken on 3 March" needs to know whether that came from the file or from a
 * provider's record of it.
 *
 * A missing asset and someone else's asset both answer 404, matching the download
 * route. A distinct 403 would confirm the ID exists, which is the thing being kept
 * quiet.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const actor = await resolveApiUser("assets.view.own");
  if (!actor.ok) return Response.json({ error: actor.code }, { status: actor.status });
  const { user } = actor;

  try {
    const { id } = await params;
    const detail = await assetDetailFor(user, id);
    if (!detail) throw API_ERRORS.notFound("Asset not found");
    return Response.json({ data: detail });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
