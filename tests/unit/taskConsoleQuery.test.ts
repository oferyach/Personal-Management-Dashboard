/**
 * Unit tests for the task console's URL-form → list-query mapping. No database:
 * the point is that untrusted tokens become "no filter" and that the bucket
 * controls become the right instants and progress bounds.
 */
import { describe, expect, it } from "vitest";

import { buildTaskConsoleQuery } from "@/lib/taskConsoleQuery";

const NOON = new Date(2026, 0, 15, 12, 30, 0);

describe("buildTaskConsoleQuery — token handling", () => {
  it("ignores an empty form", () => {
    const { query, choice } = buildTaskConsoleQuery({}, NOON);
    expect(query).toEqual({ page: 1 });
    expect(choice).toEqual({
      search: "",
      status: null,
      priority: null,
      due: null,
      progress: null,
      sort: null,
      dir: null,
    });
  });

  it("rejects unknown tokens instead of forwarding them", () => {
    const { query, choice } = buildTaskConsoleQuery(
      {
        status: 'done"; DROP TABLE tasks; --',
        priority: "URGENT",
        due: "yesterday",
        progress: "almost",
        sort: "description",
        dir: "ASC",
      },
      NOON,
    );
    expect(query).toEqual({ page: 1 });
    expect(choice.status).toBeNull();
    expect(choice.priority).toBeNull();
    expect(choice.due).toBeNull();
    expect(choice.progress).toBeNull();
    expect(choice.sort).toBeNull();
    expect(choice.dir).toBeNull();
  });

  it("keeps accepted tokens and passes them through", () => {
    const { query } = buildTaskConsoleQuery(
      { status: "in_progress", priority: "urgent", sort: "progress", dir: "desc", page: "3" },
      NOON,
    );
    expect(query).toEqual({
      page: 3,
      status: "in_progress",
      priority: "urgent",
      sortBy: "progress",
      sortOrder: "desc",
    });
  });

  it("trims the search term and drops a whitespace-only one", () => {
    expect(buildTaskConsoleQuery({ q: "  invoice 100% ok  " }, NOON).query.search).toBe(
      "invoice 100% ok",
    );
    expect(buildTaskConsoleQuery({ q: "   " }, NOON).query).toEqual({ page: 1 });
  });

  it("clamps a nonsense page back to 1", () => {
    for (const bad of ["0", "-4", "1.5", "abc", ""]) {
      expect(buildTaskConsoleQuery({ page: bad }, NOON).query.page).toBe(1);
    }
    expect(buildTaskConsoleQuery({ page: "2" }, NOON).query.page).toBe(2);
  });
});

describe("buildTaskConsoleQuery — due-date buckets", () => {
  it("puts everything before the local day in `past`", () => {
    const { query } = buildTaskConsoleQuery({ due: "past" }, NOON);
    expect(query).toEqual({ page: 1, dueBefore: new Date(2026, 0, 15).toISOString() });
  });

  it("bounds `today` to the local calendar day", () => {
    const { query } = buildTaskConsoleQuery({ due: "today" }, NOON);
    expect(query).toEqual({
      page: 1,
      dueFrom: new Date(2026, 0, 15).toISOString(),
      dueBefore: new Date(2026, 0, 16).toISOString(),
    });
  });

  it("starts `future` at the next local midnight", () => {
    const { query } = buildTaskConsoleQuery({ due: "future" }, NOON);
    expect(query).toEqual({ page: 1, dueFrom: new Date(2026, 0, 16).toISOString() });
  });

  it("asks for rows without a due date for `unset`", () => {
    expect(buildTaskConsoleQuery({ due: "unset" }, NOON).query).toEqual({
      page: 1,
      dueUnset: true,
    });
  });

  it("crosses a month and a year boundary by calendar day", () => {
    expect(
      buildTaskConsoleQuery({ due: "today" }, new Date(2026, 10, 30, 1, 0)).query.dueBefore,
    ).toBe(new Date(2026, 11, 1).toISOString());
    expect(
      buildTaskConsoleQuery({ due: "today" }, new Date(2026, 11, 31, 23, 59)).query.dueBefore,
    ).toBe(new Date(2027, 0, 1).toISOString());
  });
});

describe("buildTaskConsoleQuery — progress buckets", () => {
  it("maps the three buckets onto inclusive bounds", () => {
    expect(buildTaskConsoleQuery({ progress: "none" }, NOON).query).toEqual({
      page: 1,
      progressMin: 0,
      progressMax: 0,
    });
    expect(buildTaskConsoleQuery({ progress: "partial" }, NOON).query).toEqual({
      page: 1,
      progressMin: 1,
      progressMax: 99,
    });
    expect(buildTaskConsoleQuery({ progress: "complete" }, NOON).query).toEqual({
      page: 1,
      progressMin: 100,
      progressMax: 100,
    });
  });
});
