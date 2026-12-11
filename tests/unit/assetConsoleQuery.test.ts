import { describe, expect, it } from "vitest";
import {
  buildAssetConsoleQuery,
  FILTER_DIR_KEYS,
  FILTER_KIND_KEYS,
  FILTER_SORT_KEYS,
  FILTER_STATUS_KEYS,
} from "@/lib/assetConsoleQuery";

describe("asset console query", () => {
  it("defaults to page one with no filters", () => {
    const { query, choice } = buildAssetConsoleQuery({});
    expect(query.page).toBe(1);
    expect(query.q).toBeUndefined();
    expect(query.kind).toBeUndefined();
    expect(query.sortBy).toBeUndefined();
    expect(choice).toMatchObject({ search: "", kind: null, status: null, sort: null });
  });

  it("passes a recognized kind and status through", () => {
    const { query } = buildAssetConsoleQuery({ kind: "video", status: "indexed" });
    expect(query.kind).toBe("video");
    expect(query.status).toBe("indexed");
  });

  it("drops an unknown kind rather than forwarding it", () => {
    const { query, choice } = buildAssetConsoleQuery({ kind: "audio" });
    expect(query.kind).toBeUndefined();
    expect(choice.kind).toBeNull();
  });

  it("drops an unknown status", () => {
    const { query } = buildAssetConsoleQuery({ status: "ready?" });
    expect(query.status).toBeUndefined();
  });

  it("drops an unknown sort token", () => {
    const { query } = buildAssetConsoleQuery({ sort: "sha256" });
    expect(query.sortBy).toBeUndefined();
  });

  it("sorts descending by default once a column is chosen", () => {
    const { query } = buildAssetConsoleQuery({ sort: "name" });
    expect(query.sortBy).toBe("name");
    expect(query.sortOrder).toBe("desc");
  });

  it("ignores a direction with no sort column", () => {
    const { query } = buildAssetConsoleQuery({ dir: "asc" });
    expect(query.sortOrder).toBeUndefined();
  });

  it("trims the search term and drops an empty one", () => {
    expect(buildAssetConsoleQuery({ q: "  photo  " }).query.q).toBe("photo");
    expect(buildAssetConsoleQuery({ q: "   " }).query.q).toBeUndefined();
  });

  it("reads a valid page number and rejects nonsense", () => {
    expect(buildAssetConsoleQuery({ page: "3" }).query.page).toBe(3);
    expect(buildAssetConsoleQuery({ page: "0" }).query.page).toBe(1);
    expect(buildAssetConsoleQuery({ page: "-2" }).query.page).toBe(1);
    expect(buildAssetConsoleQuery({ page: "1.5" }).query.page).toBe(1);
    expect(buildAssetConsoleQuery({ page: "abc" }).query.page).toBe(1);
  });

  it("treats an end date as the whole day", () => {
    const { query } = buildAssetConsoleQuery({ to: "2026-05-10" });
    // The service compares `created_at <= createdBefore`, so the bound has to
    // reach the end of the chosen day.
    expect(query.createdBefore).toBe(new Date(2026, 4, 11, 0, 0, 0, -1).toISOString());
    expect(query.createdFrom).toBeUndefined();
  });

  it("reads a from/to range", () => {
    const { query } = buildAssetConsoleQuery({ from: "2026-05-01", to: "2026-05-31" });
    expect(new Date(query.createdFrom!).getTime()).toBeLessThan(
      new Date(query.createdBefore!).getTime(),
    );
    expect(new Date(query.createdBefore!).getDate()).toBe(31);
  });

  it("ignores a range whose ends are swapped", () => {
    const { query } = buildAssetConsoleQuery({ from: "2026-05-31", to: "2026-05-01" });
    expect(query.createdFrom).toBeUndefined();
    expect(query.createdBefore).toBeUndefined();
  });

  it("rejects an impossible calendar date instead of rolling it over", () => {
    const { query, choice } = buildAssetConsoleQuery({ from: "2026-02-31" });
    expect(query.createdFrom).toBeUndefined();
    expect(choice.from).toBeNull();
  });

  it("rejects malformed dates", () => {
    for (const value of ["2026-5-1", "10/05/2026", "not-a-date", "2026-13-01"]) {
      expect(buildAssetConsoleQuery({ from: value }).query.createdFrom).toBeUndefined();
    }
  });

  it("exposes exactly the tokens the form offers", () => {
    expect(FILTER_KIND_KEYS).toEqual(["image", "video", "other"]);
    expect(FILTER_STATUS_KEYS).toEqual(["pending", "indexed", "failed", "unsupported"]);
    expect(FILTER_SORT_KEYS).toContain("created_at");
    expect(FILTER_DIR_KEYS).toEqual(["asc", "desc"]);
  });
});
