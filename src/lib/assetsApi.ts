import "server-only";

import { z } from "zod";

import { parseQuery } from "@/lib/eventsApi";

/**
 * Wire shapes for browsing `/api/v1/assets` (packet 4F).
 *
 * The same division as the other wire modules: this file owns *shape* — known
 * enum values, bounded strings, numbers coerced out of query strings — and
 * `src/lib/assets.ts` owns what the values mean and who may see the rows. An
 * unknown `sort` value is therefore a 400 from here rather than a silent
 * fallback, and a filter that names someone else's asset is a 404 from there.
 *
 * `parseQuery` is shared with the events module rather than reimplemented: query
 * parsing is transport, and two copies would eventually disagree about what an
 * unparseable page number means on the wire.
 */

/** Mirrors `assets_kind_chk`. */
export const ASSET_KINDS = ["image", "video", "other"] as const;

/** Mirrors `assets_status_chk`. */
export const ASSET_STATUSES = ["pending", "indexed", "failed", "unsupported"] as const;

/** Mirrors the `orderFor` whitelist in the asset service. */
export const ASSET_SORT_COLUMNS = ["created_at", "updated_at", "name", "kind", "status"] as const;

/**
 * `GET /api/v1/assets`.
 *
 * Deliberately *not* strict about unknown keys, unlike the body schemas: a browse
 * URL accumulates cache-busters, analytics tags and future additions, and
 * rejecting the whole page because of a stray `_=1730000000` is worse than
 * ignoring a parameter the server does not have an opinion about.
 *
 * `q` is capped at 200 characters. It becomes a `LIKE` pattern, so the bound is
 * about the cost of the query rather than the width of an input box.
 */
export const assetListParams = z.object({
  kind: z.enum(ASSET_KINDS).optional(),
  status: z.enum(ASSET_STATUSES).optional(),
  q: z.string().max(200).optional(),
  sort: z.enum(ASSET_SORT_COLUMNS).optional(),
  order: z.enum(["asc", "desc"]).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).optional(),
});

export type AssetListParams = z.infer<typeof assetListParams>;

export { parseQuery };
