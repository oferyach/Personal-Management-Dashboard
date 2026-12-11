import { describe, expect, it } from "vitest";

import { isNoticeCode, isProductivityError, noticeForProductivityError } from "@/lib/actionError";
import { ProductivityError, type ProductivityErrorReason } from "@/lib/productivity";
import { en } from "@/i18n/dictionaries/en";
import { he } from "@/i18n/dictionaries/he";

/**
 * The action layer used to catch only `ActionError`. The services throw
 * `ProductivityError`, which is a plain `Error` with a `reason`, so every rejected
 * input — a stale edit, a name clash, a bad reminder offset — escaped into the
 * generic handler and reached the reader as "the action failed" with the reason
 * discarded. These tests pin the mapping that replaced it.
 */
describe("noticeForProductivityError", () => {
  it("maps a rejection the reader can act on to its own notice", () => {
    for (const [reason, notice] of [
      ["not_found", "not_found"],
      ["not_authorized", "forbidden"],
      ["version_conflict", "version_conflict"],
      ["duplicate_project", "duplicate_project"],
      ["member_is_owner", "member_is_owner"],
      ["invalid_reminder", "invalid_reminder"],
    ] as const) {
      const mapped = noticeForProductivityError(new ProductivityError(reason, "no"));
      expect(mapped.notice, reason).toBe(notice);
      expect(mapped.machineCode, reason).toBe(reason);
    }
  });

  it("falls back to invalid_input for a reason the page cannot act on", () => {
    const mapped = noticeForProductivityError(
      new ProductivityError("invalid_instant", "bad instant"),
    );
    expect(mapped.notice).toBe("invalid_input");
    // The reason survives for the log even when the screen message is generic.
    expect(mapped.machineCode).toBe("invalid_instant");
  });

  it("does not assume an error object at all", () => {
    expect(noticeForProductivityError(undefined).notice).toBe("invalid_input");
    expect(noticeForProductivityError("a string").machineCode).toBe("action_failed");
  });
});

describe("isProductivityError", () => {
  it("recognises a ProductivityError by name, without importing the module", () => {
    expect(isProductivityError(new ProductivityError("invalid_wall", "no"))).toBe(true);
  });

  it("does not mistake an ActionError or an ordinary error for one", () => {
    // An ActionError must keep taking the ActionError branch: it carries a notice
    // already, and remapping it would lose the code the action chose.
    const actionError = new Error("invalid_input");
    actionError.name = "ActionError";
    expect(isProductivityError(actionError)).toBe(false);
    expect(isProductivityError(new TypeError("boom"))).toBe(false);
    expect(isProductivityError(null)).toBe(false);
    expect(isProductivityError(undefined)).toBe(false);
  });
});

describe("notice vocabulary", () => {
  it("has copy for every notice the services can produce, in both languages", () => {
    // A code with no dictionary entry falls back to the generic "the action failed",
    // which is exactly how a fixed validation error looks like a broken action.
    const reasons: ProductivityErrorReason[] = [
      "not_found",
      "not_authorized",
      "version_conflict",
      "duplicate_project",
      "member_is_owner",
      "invalid_reminder",
      "invalid_instant",
    ];
    // `NOTICES` is wider than the dictionary types: it also holds the `?done=` codes,
    // which live in `doneNotices`. Read both as records, the way `Feedback` does.
    const englishNotices = en.notices as Record<string, string>;
    const hebrewNotices = he.notices as Record<string, string>;
    for (const reason of reasons) {
      const { notice } = noticeForProductivityError(new ProductivityError(reason, "no"));
      expect(englishNotices[notice], `en.notices.${notice}`).toBeTruthy();
      expect(hebrewNotices[notice], `he.notices.${notice}`).toBeTruthy();
    }
  });

  it("keeps the two dictionaries in step", () => {
    // A key added to one language only renders in English and is invisible in the
    // other; the sets are compared rather than spot-checked because the drift is
    // silent and the two files are edited in different passes.
    expect(Object.keys(he.notices).sort()).toEqual(Object.keys(en.notices).sort());
    expect(isNoticeCode("invalid_reminder")).toBe(true);
    expect(isNoticeCode("not_a_notice")).toBe(false);
  });
});
