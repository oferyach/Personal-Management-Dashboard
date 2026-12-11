import { apiErrorResponse } from "@/lib/api";
import { API_ERRORS } from "@/lib/http";
import { assetVariantFor, DERIVED_VARIANT_KINDS, type DerivedVariantKind } from "@/lib/assets";
import { AssetStoreError, openStoredAsset, readStreamFor } from "@/lib/assetStorage";
import { contentRangeFor, parseByteRange } from "@/lib/byteRange";
import { resolveApiUser } from "@/lib/requestAuth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * `GET /api/v1/assets/[id]/variant/[kind]` — a derived representation.
 *
 * The original is served by `/api/v1/assets/[id]/file` and is deliberately not
 * reachable through here: that endpoint is the one place the stored path is
 * re-resolved and re-opened, and keeping two routes able to serve the original
 * would mean two places to keep correct.
 *
 * `Range` is honoured for the same reason it is on the original — a preview that a
 * player seeks through is the common case — and a variant that has not been
 * generated yet answers 404. That is an ordinary state, not a fault: thumbnails are
 * produced by a job (roadmap 4E), so "not there yet" is expected and the caller
 * retries rather than reports an error.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string; kind: string }> },
): Promise<Response> {
  const actor = await resolveApiUser("assets.download");
  if (!actor.ok) return Response.json({ error: actor.code }, { status: actor.status });
  const { user } = actor;

  try {
    const { id, kind } = await params;
    if (!isVariantKind(kind)) throw API_ERRORS.notFound("Asset not found");

    const variant = await assetVariantFor(user, id, kind);
    // One answer for "no such asset", "not yours" and "variant not generated":
    // none of them is something the caller can act on, and distinguishing them
    // would confirm which asset IDs exist.
    if (!variant) throw API_ERRORS.notFound("Asset not found");

    let opened;
    try {
      opened = await openStoredAsset(variant.storagePath);
    } catch (error) {
      if (error instanceof AssetStoreError) {
        console.error("stored variant unavailable", {
          assetId: id,
          kind,
          path: variant.storagePath,
          reason: error.reason,
        });
        throw API_ERRORS.notFound("Asset not found");
      }
      throw error;
    }

    const headers: Record<string, string> = {
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      // Derived bytes are immutable for a given asset, but still per-user, so the
      // cache key must never be shared across accounts.
      "Accept-Ranges": "bytes",
    };

    const parsed = parseByteRange(request.headers.get("range"), opened.bytes);
    if (parsed.kind === "unsatisfiable") {
      return new Response(null, {
        status: 416,
        headers: { ...headers, "Content-Range": `bytes */${opened.bytes}` },
      });
    }

    const responseHeaders = new Headers(headers);
    responseHeaders.set("Content-Type", variant.mimeType);

    const body =
      parsed.kind === "partial"
        ? readStreamFor(opened.absolutePath, parsed.range)
        : readStreamFor(opened.absolutePath);

    if (parsed.kind === "partial") {
      const { start, end } = parsed.range;
      responseHeaders.set("Content-Range", contentRangeFor(parsed.range, opened.bytes));
      responseHeaders.set("Content-Length", String(end - start + 1));
      return new Response(body, { status: 206, headers: responseHeaders });
    }

    responseHeaders.set("Content-Length", String(opened.bytes));
    return new Response(body, { status: 200, headers: responseHeaders });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

/** Narrows a path segment to the derived kinds, rejecting the original and anything else. */
function isVariantKind(kind: string): kind is DerivedVariantKind {
  return (DERIVED_VARIANT_KINDS as readonly string[]).includes(kind);
}
