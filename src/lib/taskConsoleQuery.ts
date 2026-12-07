import type { TaskListOptions } from "@/lib/tasks";
import type { TaskPriority, TaskStatus } from "@/lib/productivity";

/**
 * Pure mapping from the task console's GET form fields to the options the list
 * service takes. Keeping it separate means the form and the service cannot drift
 * apart silently, and it is unit-testable without a database.
 *
 * Every value arriving from the URL is untrusted: an unknown token falls back to
 * "no filter" rather than being forwarded to the query builder.
 */

/** Exported so the form offers exactly what the mapper accepts. */
export const FILTER_STATUS_KEYS = [
  "todo",
  "in_progress",
  "done",
] as const satisfies readonly TaskStatus[];
export const FILTER_PRIORITY_KEYS = [
  "urgent",
  "high",
  "medium",
  "low",
] as const satisfies readonly TaskPriority[];
/** `unset` is its own bucket: rows without a due date sort and filter oddly. */
export const FILTER_DUE_KEYS = ["past", "today", "future", "unset"] as const;
/** Progress is stored as an integer 0-100 (CHECK-enforced). */
export const FILTER_PROGRESS_KEYS = ["none", "partial", "complete"] as const;
export const FILTER_SORT_KEYS = [
  "due_at",
  "created_at",
  "title",
  "priority",
  "status",
  "progress",
] as const;
export const FILTER_DIR_KEYS = ["asc", "desc"] as const;

export type TaskConsoleParams = {
  q?: string;
  status?: string;
  priority?: string;
  due?: string;
  progress?: string;
  sort?: string;
  dir?: string;
  page?: string;
};

/** What the page passes straight to `listTasks`. */
export type TaskConsoleQuery = Pick<
  TaskListOptions,
  | "search"
  | "status"
  | "priority"
  | "dueFrom"
  | "dueBefore"
  | "dueUnset"
  | "progressMin"
  | "progressMax"
  | "sortBy"
  | "sortOrder"
  | "page"
>;

/** The accepted tokens, so the screen can echo the filter it actually applied. */
export type TaskConsoleChoice = {
  search: string;
  status: TaskStatus | null;
  priority: TaskPriority | null;
  due: string | null;
  progress: string | null;
  sort: (typeof FILTER_SORT_KEYS)[number] | null;
  dir: (typeof FILTER_DIR_KEYS)[number] | null;
};

function oneOf<T extends string>(allowed: readonly T[], value: string | undefined): T | null {
  return allowed.includes(value as T) ? (value as T) : null;
}

function startOfLocalDay(now: Date): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

function addLocalDays(day: Date, count: number): Date {
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() + count);
}

/**
 * `now` is the clock reading used for the due-date buckets. The console renders
 * on the server, so "today" is the box's local calendar day; the instants go to
 * the service as ISO strings and are compared with `julianday`.
 */
export function buildTaskConsoleQuery(
  params: TaskConsoleParams,
  now: Date,
): { query: TaskConsoleQuery; choice: TaskConsoleChoice } {
  const choice: TaskConsoleChoice = {
    search: (params.q ?? "").trim(),
    status: oneOf(FILTER_STATUS_KEYS, params.status),
    priority: oneOf(FILTER_PRIORITY_KEYS, params.priority),
    due: oneOf(FILTER_DUE_KEYS, params.due),
    progress: oneOf(FILTER_PROGRESS_KEYS, params.progress),
    sort: oneOf(FILTER_SORT_KEYS, params.sort),
    dir: oneOf(FILTER_DIR_KEYS, params.dir),
  };

  const page = Number(params.page);
  const query: TaskConsoleQuery = {
    page: Number.isInteger(page) && page > 0 ? page : 1,
  };
  if (choice.search !== "") query.search = choice.search;
  if (choice.status !== null) query.status = choice.status;
  if (choice.priority !== null) query.priority = choice.priority;
  if (choice.sort !== null) query.sortBy = choice.sort;
  if (choice.dir !== null) query.sortOrder = choice.dir;

  const dayStart = startOfLocalDay(now);
  switch (choice.due) {
    case "past":
      query.dueBefore = dayStart.toISOString();
      break;
    case "today":
      query.dueFrom = dayStart.toISOString();
      query.dueBefore = addLocalDays(dayStart, 1).toISOString();
      break;
    case "future":
      query.dueFrom = addLocalDays(dayStart, 1).toISOString();
      break;
    case "unset":
      query.dueUnset = true;
      break;
  }

  switch (choice.progress) {
    case "none":
      query.progressMin = 0;
      query.progressMax = 0;
      break;
    case "partial":
      query.progressMin = 1;
      query.progressMax = 99;
      break;
    case "complete":
      query.progressMin = 100;
      query.progressMax = 100;
      break;
  }

  return { query, choice };
}
