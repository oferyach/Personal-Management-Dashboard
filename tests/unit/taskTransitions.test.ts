/**
 * Unit tests for task status transitions and progress rules (packet 2L).
 *
 * Tests the `validateTaskTransition` and `validateTaskProgress` functions
 * from `src/lib/productivity.ts`.
 */
import { describe, expect, it } from "vitest";

import {
  ProductivityError,
  TASK_PRIORITIES,
  TASK_STATUSES,
  validateTaskProgress,
  validateTaskTransition,
} from "@/lib/productivity";

describe("TASK_STATUSES", () => {
  it("contains exactly six statuses", () => {
    expect(TASK_STATUSES).toHaveLength(6);
  });

  it("includes all expected statuses", () => {
    expect(TASK_STATUSES).toContain("backlog");
    expect(TASK_STATUSES).toContain("todo");
    expect(TASK_STATUSES).toContain("in_progress");
    expect(TASK_STATUSES).toContain("review");
    expect(TASK_STATUSES).toContain("done");
    expect(TASK_STATUSES).toContain("cancelled");
  });
});

describe("TASK_PRIORITIES", () => {
  it("contains exactly four priorities", () => {
    expect(TASK_PRIORITIES).toHaveLength(4);
  });

  it("includes all expected priorities", () => {
    expect(TASK_PRIORITIES).toContain("low");
    expect(TASK_PRIORITIES).toContain("medium");
    expect(TASK_PRIORITIES).toContain("high");
    expect(TASK_PRIORITIES).toContain("urgent");
  });
});

describe("validateTaskTransition", () => {
  it("allows backlog → todo", () => {
    expect(() => validateTaskTransition("backlog", "todo", 0)).not.toThrow();
  });

  it("allows backlog → cancelled", () => {
    expect(() => validateTaskTransition("backlog", "cancelled", 0)).not.toThrow();
  });

  it("allows todo → in_progress", () => {
    expect(() => validateTaskTransition("todo", "in_progress", 0)).not.toThrow();
  });

  it("allows todo → backlog (send back)", () => {
    expect(() => validateTaskTransition("todo", "backlog", 0)).not.toThrow();
  });

  it("allows todo → cancelled", () => {
    expect(() => validateTaskTransition("todo", "cancelled", 0)).not.toThrow();
  });

  it("allows in_progress → review", () => {
    expect(() => validateTaskTransition("in_progress", "review", 80)).not.toThrow();
  });

  it("allows in_progress → todo (send back)", () => {
    expect(() => validateTaskTransition("in_progress", "todo", 50)).not.toThrow();
  });

  it("allows review → done", () => {
    expect(() => validateTaskTransition("review", "done", 100)).not.toThrow();
  });

  it("allows review → todo (send back)", () => {
    expect(() => validateTaskTransition("review", "todo", 60)).not.toThrow();
  });

  it("allows done → todo (reopen)", () => {
    expect(() => validateTaskTransition("done", "todo", 80)).not.toThrow();
  });

  it("rejects done → in_progress (cannot skip todo)", () => {
    expect(() => validateTaskTransition("done", "in_progress", 80)).toThrow(ProductivityError);
  });

  it("rejects done → review (cannot skip todo)", () => {
    expect(() => validateTaskTransition("done", "review", 80)).toThrow(ProductivityError);
  });

  it("rejects cancelled → anything (terminal state)", () => {
    for (const target of TASK_STATUSES) {
      if (target === "cancelled") continue;
      expect(() => validateTaskTransition("cancelled", target, 0)).toThrow(ProductivityError);
    }
  });

  it("rejects in_progress → done (must go through review)", () => {
    expect(() => validateTaskTransition("in_progress", "done", 100)).toThrow(ProductivityError);
  });

  it("rejects backlog → in_progress (must go through todo)", () => {
    expect(() => validateTaskTransition("backlog", "in_progress", 0)).toThrow(ProductivityError);
  });

  it("rejects review → in_progress (must go through todo)", () => {
    expect(() => validateTaskTransition("review", "in_progress", 80)).toThrow(ProductivityError);
  });

  it("rejects todo → done (must go through in_progress and review)", () => {
    expect(() => validateTaskTransition("todo", "done", 100)).toThrow(ProductivityError);
  });

  it("rejects done → cancelled (must cancel before done)", () => {
    expect(() => validateTaskTransition("done", "cancelled", 100)).toThrow(ProductivityError);
  });

  it("rejects cancelled → todo (cannot reopen a cancelled task)", () => {
    expect(() => validateTaskTransition("cancelled", "todo", 0)).toThrow(ProductivityError);
  });

  it("rejects same-status transition (no-op)", () => {
    for (const status of TASK_STATUSES) {
      expect(() => validateTaskTransition(status, status, 0)).toThrow(ProductivityError);
    }
  });

  it("rejects unknown status values", () => {
    expect(() =>
      validateTaskTransition("backlog", "invalid" as (typeof TASK_STATUSES)[number], 0),
    ).toThrow(ProductivityError);
  });
});

describe("validateTaskTransition progress rules", () => {
  it("requires progress 100 when completing (review → done)", () => {
    expect(() => validateTaskTransition("review", "done", 99)).toThrow(ProductivityError);
  });

  it("allows progress 100 when completing (review → done)", () => {
    expect(() => validateTaskTransition("review", "done", 100)).not.toThrow();
  });

  it("rejects reopening with progress 100 (done → todo)", () => {
    expect(() => validateTaskTransition("done", "todo", 100)).toThrow(ProductivityError);
  });

  it("allows reopening with progress below 100 (done → todo)", () => {
    expect(() => validateTaskTransition("done", "todo", 80)).not.toThrow();
  });

  it("allows reopening with progress 0 (done → todo)", () => {
    expect(() => validateTaskTransition("done", "todo", 0)).not.toThrow();
  });
});

describe("validateTaskProgress", () => {
  it("rejects negative progress", () => {
    expect(() => validateTaskProgress(-1, "backlog", "todo")).toThrow(ProductivityError);
  });

  it("rejects progress above 100", () => {
    expect(() => validateTaskProgress(101, "backlog", "todo")).toThrow(ProductivityError);
  });

  it("allows progress 0 for any non-done status", () => {
    for (const status of TASK_STATUSES) {
      if (status === "done") continue;
      expect(() => validateTaskProgress(0, status, status)).not.toThrow();
    }
  });

  it("allows progress 100 only for done status", () => {
    for (const status of TASK_STATUSES) {
      if (status === "done") {
        expect(() => validateTaskProgress(100, status, status)).not.toThrow();
      } else {
        expect(() => validateTaskProgress(100, status, status)).toThrow(ProductivityError);
      }
    }
  });

  it("rejects reopening with progress >= 100", () => {
    expect(() => validateTaskProgress(100, "done", "todo")).toThrow(ProductivityError);
    expect(() => validateTaskProgress(99, "done", "todo")).not.toThrow();
  });
});
