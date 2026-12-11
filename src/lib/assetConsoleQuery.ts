import type { AssetKind, AssetListQuery, AssetSortBy, AssetStatus } from "@/lib/assets";

/**
 * Pure mapping from the asset console's GET form fields to the options the list
 * service takes. Split out for the same reason `taskConsoleQuery` is: the form
 * and the service cannot drift apart silently, and the rules are unit-testable
 * without a database.
 *
 * Every value arriving from the URL is untrusted. An unknown `kind` or `sort`
 * token is dropped rather than forwarded, so a hand-edited address bar can only
 * ever produce "no filter" — never a column name or a literal that reaches SQL.
 */

/** The service's own vocabulary; the form offers exactly these and nothing else. */
export const FILTER_KIND_KEYS = ["image", "video", "other"] as const satisfies readonly AssetKind[];
export const FILTER_STATUS_KEYS = [
  "pending",
  "indexed",
  "failed",
  "unsupported",
] as const satisfies readonly AssetStatus[];
export const FILTER_SORT_KEYS = [
  "created_at",
  "updated_at",
  "name",
  "kind",
  "status",
] as const satisfies readonly AssetSortBy[];
export const FILTER_DIR_KEYS = ["asc", "desc"] as const;

export type AssetConsoleParams = {
  q?: string;
  kind?: string;
  status?: string;
  sort?: string;
  dir?: string;
  from?: string;
  to?: string;
  page?: string;
};

/** What the page passes straight to `listAssets`, plus the date range. */
export type AssetConsoleQuery = AssetListQuery & {
  createdFrom?: string;
  createdBefore?: string;
};

/** The accepted tokens, so the screen can echo the filter it actually applied. */
export type AssetConsoleChoice = {
  search: string;
  kind: AssetKind | null;
  status: AssetStatus | null;
  sort: (typeof FILTER_SORT_KEYS)[number] | null;
  dir: (typeof FILTER_DIR_KEYS)[number] | null;
  from: string | null;
  to: string | null;
};

/** The shape the two date inputs accept, kept as a pattern rather than a regex. */
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function oneOf<T extends string>(allowed: readonly T[], value: string | undefined): T | null {
  return allowed.includes(value as T) ? (value as T) : null;
}

/**
 * Reads a `<input type="date">` value and turns it into an instant, or returns
 * `null` when it is missing, malformed or impossible (2026-02-31 parses to
 * March 3 in JS, which would silently widen the range).
 *
 * The day boundary is the box's local calendar day, because that is what the
 * date picker showed the user.
 */
function dateBoundary(value: string | undefined): Date | null {
  if (value === undefined || value.trim() === "") return null;
  const match = DATE_PATTERN.exec(value.trim());
  if (match === null) return null;

  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  const parsed = new Date(year, month, day);

  // Reject overflow rather than guessing which day was meant.
  if (parsed.getFullYear() !== year || parsed.getMonth() !== month || parsed.getDate() !== day) {
    return null;
  }
  return parsed;
}

/**
 * Inclusive last instant of a local day. The service compares `created_at <=
 * createdBefore`, so an end date has to reach the end of its own day or the
 * last thing uploaded that morning would fall outside the range.
 */
function endOfLocalDay(day: Date): Date {
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1, 0, 0, 0, -1);
}

export function buildAssetConsoleQuery(params: AssetConsoleParams): {
  query: AssetConsoleQuery;
  choice: AssetConsoleChoice;
} {
  const from = dateBoundary(params.from);
  const to = dateBoundary(params.to);

  const choice: AssetConsoleChoice = {
    search: (params.q ?? "").trim(),
    kind: oneOf(FILTER_KIND_KEYS, params.kind),
    status: oneOf(FILTER_STATUS_KEYS, params.status),
    sort: oneOf(FILTER_SORT_KEYS, params.sort),
    dir: oneOf(FILTER_DIR_KEYS, params.dir),
    from: from === null ? null : params.from!.trim(),
    to: to === null ? null : params.to!.trim(),
  };

  const page = Number(params.page);
  const query: AssetConsoleQuery = {
    page: Number.isInteger(page) && page > 0 ? page : 1,
  };

  if (choice.search !== "") query.q = choice.search;
  if (choice.kind !== null) query.kind = choice.kind;
  if (choice.status !== null) query.status = choice.status;
  if (choice.sort !== null) query.sortBy = choice.sort;
  // Direction only means something next to a sort; a bare `?dir=asc` would
  // otherwise set a column on nothing.
  if (choice.sort !== null) query.sortOrder = choice.dir ?? "desc";

  // A pair whose ends are swapped would match nothing, which reads like an empty
  // library rather than a mistake — and keeping only the valid half would return
  // *more* than was asked for. Ignore the pair instead.
  const swapped = from !== null && to !== null && from.getTime() > to.getTime();
  if (!swapped) {
    if (from !== null) query.createdFrom = from.toISOString();
    if (to !== null) query.createdBefore = endOfLocalDay(to).toISOString();
  }

  return { query, choice };
}

/** How many of the filter fields actually narrow the listing. */
export function activeFilterCount(choice: AssetConsoleChoice): number {
  let count = 0;
  if (choice.search !== "") count += 1;
  if (choice.kind !== null) count += 1;
  if (choice.status !== null) count += 1;
  if (choice.from !== null) count += 1;
  if (choice.to !== null) count += 1;
  return count;
}

/**
 * Rebuilds the console address for one page of the current filter, used by the
 * pagination links. Every applied filter is carried, and so are the sort column
 * and direction even when unset, so a page link cannot silently change the
 * ordering the reader is looking at.
 */
export function consoleHref(choice: AssetConsoleChoice, page: number): string {
  const query = new URLSearchParams();
  if (choice.search !== "") query.set("q", choice.search);
  if (choice.kind !== null) query.set("kind", choice.kind);
  if (choice.status !== null) query.set("status", choice.status);
  if (choice.sort !== null) query.set("sort", choice.sort);
  if (choice.dir !== null) query.set("dir", choice.dir);
  if (choice.from !== null) query.set("from", choice.from);
  if (choice.to !== null) query.set("to", choice.to);
  if (page > 1) query.set("page", String(page));
  const suffix = query.toString();
  return suffix === "" ? "/assets" : `/assets?${suffix}`;
}
