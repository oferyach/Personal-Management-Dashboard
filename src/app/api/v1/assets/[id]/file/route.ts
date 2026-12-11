import { apiErrorResponse } from "@/lib/api";
import { API_ERRORS } from "@/lib/http";
import { assetBytesFor } from "@/lib/assets";
import { AssetStoreError, openStoredAsset, readStreamFor } from "@/lib/assetStorage";
import { contentRangeFor, parseByteRange } from "@/lib/byteRange";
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
  request: Request,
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

    const headers: Record<string, string> = {
      // Per-user bytes: a shared cache would let one account serve another.
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    };

    const parsed = parseByteRange(request.headers.get("range"), opened.bytes);
    if (parsed.kind === "unsatisfiable") {
      // Returned rather than thrown: the enclosing catch turns anything thrown here
      // into an `apiErrorResponse`, which would replace this status with something
      // else. The total goes back in the header because that is what the spec asks
      // for, and it is the one number a client cannot otherwise learn about a file.
      return new Response(null, {
        status: 416,
        headers: { ...headers, "Content-Range": `bytes */${opened.bytes}` },
      });
    }

    const body =
      parsed.kind === "partial"
        ? readStreamFor(opened.absolutePath, parsed.range)
        : readStreamFor(opened.absolutePath);

    const responseHeaders = new Headers(headers);
    responseHeaders.set("Content-Type", asset.mimeType);
    responseHeaders.set(
      "Content-Disposition",
      // The name is display text, so anything that could end the header or start a
      // second one is replaced before it reaches `filename*`.
      `inline; filename*=UTF-8''${encodeURIComponent(asset.name.replace(/[\r\n"\\]/g, "_"))}`,
    );

    if (parsed.kind === "partial") {
      const { start, end } = parsed.range;
      responseHeaders.set("Content-Range", contentRangeFor(parsed.range, opened.bytes));
      responseHeaders.set("Content-Length", String(end - start + 1));
      responseHeaders.set("Accept-Ranges", "bytes");
      return new Response(body, { status: 206, headers: responseHeaders });
    }

    responseHeaders.set("Content-Length", String(opened.bytes));
    // Advertised because this endpoint can honour a range; claiming it while
    // ignoring the header would be worse than not mentioning it.
    responseHeaders.set("Accept-Ranges", "bytes");
    return new Response(body, { status: 200, headers: responseHeaders });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
