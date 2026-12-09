import { apiErrorResponse } from "@/lib/api";
import { API_ERRORS } from "@/lib/http";
import { assetBytesFor } from "@/lib/assets";
import { AssetStoreError, openStoredAsset, readStreamFor } from "@/lib/assetStorage";
import { resolveApiUser } from "@/lib/requestAuth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * `GET /api/v1/assets/[id]/file` — stream the stored bytes of one asset.
 *
 * This is the only endpoint that serves asset bytes, so it is the only place the
 * path question is answered at request time: the row holds a *relative* path and
 * `openStoredAsset` re-resolves it inside the asset root before opening. Reusing
 * the stored value unchecked would mean trusting the write path, and a read
 * endpoint should not depend on the correctness of a different code path.
 *
 * Bytes are streamed, not buffered: a 10 MiB image multiplied by concurrent
 * readers is the kind of spike a listing page causes for free.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const actor = await resolveApiUser("assets.download");
  if (!actor.ok) return Response.json({ error: actor.code }, { status: actor.status });
  const { user } = actor;

  const { id } = await params;

  let asset;
  try {
    asset = await assetBytesFor(user, id);
  } catch {
    // "No such asset" and "not yours" answer identically, and both are 404 here:
    // `ActionError("not_found")` alone would surface as a 400 through
    // `apiErrorResponse`, which is a lie about what the caller can fix.
    throw API_ERRORS.notFound("Asset not found");
  }

  try {
    let opened;
    try {
      opened = await openStoredAsset(asset.storagePath);
    } catch (error) {
      if (error instanceof AssetStoreError) {
        // A row whose bytes are gone is a data problem the caller cannot act on,
        // and a 500 would only confirm the file was expected to exist. 404 says
        // what the caller can observe; the reason goes to the server log.
        console.error("stored asset unavailable", {
          assetId: asset.assetId,
          path: asset.storagePath,
          reason: error.reason,
        });
        throw API_ERRORS.notFound("Asset not found");
      }
      throw error;
    }

    return new Response(readStreamFor(opened.absolutePath), {
      status: 200,
      headers: {
        "Content-Type": asset.mimeType,
        "Content-Length": String(opened.bytes),
        // The name is display text, so anything that could end the header or
        // start a second one is replaced before it reaches `filename*`.
        "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(
          asset.name.replace(/[\r\n"\\]/g, "_"),
        )}`,
        // Per-user bytes: a shared cache would let one account serve another.
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
