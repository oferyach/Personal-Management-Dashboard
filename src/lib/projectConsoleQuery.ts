import type { ProjectListOptions } from "@/lib/projects";
import { PROJECT_STATUSES } from "@/db/schema";

/**
 * Pure mapping from the project console's GET form fields to the options
 * `listProjects` takes. Keeping it separate means the no-JavaScript filter form
 * and the service cannot drift apart silently, and it is unit-testable without
 * a database (the same role `src/lib/taskConsoleQuery.ts` plays for tasks).
 *
 * Every value arriving from the URL is untrusted: an unknown token falls back
 * to "no filter" rather than being forwarded to the query builder.
 */

/** The status buckets the form offers, straight from the schema's enum. */
export const FILTER_STATUS_KEYS = PROJECT_STATUSES;
export const FILTER_SORT_KEYS = ["name", "status", "target_at", "created_at"] as const;
export const FILTER_DIR_KEYS = ["asc", "desc"] as const;

export type ProjectConsoleParams = {
  q?: string;
  status?: string;
  sort?: string;
  dir?: string;
  page?: string;
};

/** What the page passes straight to `listProjects`. */
export type ProjectConsoleQuery = Pick<
  ProjectListOptions,
  "search" | "status" | "sortBy" | "sortOrder" | "page"
>;

/** The accepted tokens, so the screen can echo the filter it actually applied. */
export type ProjectConsoleChoice = {
  search: string;
  status: (typeof FILTER_STATUS_KEYS)[number] | null;
  sort: (typeof FILTER_SORT_KEYS)[number] | null;
  dir: (typeof FILTER_DIR_KEYS)[number] | null;
  page: number;
};

function oneOf<T extends string>(allowed: readonly T[], value: string | undefined): T | null {
  return allowed.includes(value as T) ? (value as T) : null;
}

/**
 * A page number is clamped, not rejected: `listProjects` reports `totalPages`,
 * and the page shell needs a number to decide whether to offer "next". A
 * non-integer or non-positive page reads as page 1, exactly as the task console
 * does.
 */
function pageOf(raw: string | undefined): number {
  const page = Number(raw);
  return Number.isInteger(page) && page > 0 ? page : 1;
}

export function buildProjectConsoleQuery(params: ProjectConsoleParams): {
  query: ProjectConsoleQuery;
  choice: ProjectConsoleChoice;
} {
  const choice: ProjectConsoleChoice = {
    search: (params.q ?? "").trim(),
    status: oneOf(FILTER_STATUS_KEYS, params.status),
    sort: oneOf(FILTER_SORT_KEYS, params.sort),
    dir: oneOf(FILTER_DIR_KEYS, params.dir),
    page: pageOf(params.page),
  };

  const query: ProjectConsoleQuery = { page: choice.page };
  if (choice.search !== "") query.search = choice.search;
  if (choice.status !== null) query.status = choice.status;
  if (choice.sort !== null) query.sortBy = choice.sort;
  if (choice.dir !== null) query.sortOrder = choice.dir;

  return { query, choice };
}

/**
 * How many filters the address actually applies. The shell prints "no filters"
 * rather than an empty row of selects, so the count has to agree with what the
 * mapper kept.
 */
export function activeFilterCount(choice: ProjectConsoleChoice): number {
  let count = 0;
  if (choice.search !== "") count += 1;
  if (choice.status !== null) count += 1;
  if (choice.sort !== null) count += 1;
  if (choice.dir !== null) count += 1;
  return count;
}

/**
 * Rebuilds the console address for one page of the current filter, used by the
 * pagination links. Sort and direction are carried even when unset so a page
 * link cannot silently change the ordering the reader is looking at.
 */
export function consoleHref(choice: ProjectConsoleChoice, page: number): string {
  const query = new URLSearchParams();
  if (choice.search !== "") query.set("q", choice.search);
  if (choice.status !== null) query.set("status", choice.status);
  if (choice.sort !== null) query.set("sort", choice.sort);
  if (choice.dir !== null) query.set("dir", choice.dir);
  if (page > 1) query.set("page", String(page));
  const suffix = query.toString();
  return suffix === "" ? "/projects" : `/projects?${suffix}`;
}
