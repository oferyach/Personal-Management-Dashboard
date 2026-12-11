/**
 * Unit tests for `Range` parsing over stored asset bytes (roadmap 4F).
 *
 * Every case here is a case where a wrong answer would either corrupt a response a
 * media player is mid-way through or hand back more bytes than the client asked
 * for, so the header is treated as hostile input throughout.
 */
import { describe, expect, it } from "vitest";

import { contentRangeFor, parseByteRange } from "@/lib/byteRange";

describe("parseByteRange", () => {
  it("serves the whole entity when there is no header", () => {
    expect(parseByteRange(null, 100)).toEqual({ kind: "whole" });
    expect(parseByteRange("", 100)).toEqual({ kind: "whole" });
  });

  it("reads an open-ended range as running to the end of the file", () => {
    expect(parseByteRange("bytes=50-", 100)).toEqual({
      kind: "partial",
      range: { start: 50, end: 99 },
    });
  });

  it("reads a closed range and clamps an end past the file", () => {
    expect(parseByteRange("bytes=10-19", 100)).toEqual({
      kind: "partial",
      range: { start: 10, end: 19 },
    });
    expect(parseByteRange("bytes=90-500", 100)).toEqual({
      kind: "partial",
      range: { start: 90, end: 99 },
    });
  });

  it("reads the suffix form as the last N bytes", () => {
    expect(parseByteRange("bytes=-30", 100)).toEqual({
      kind: "partial",
      range: { start: 70, end: 99 },
    });
  });

  it("clamps a suffix longer than the file onto the beginning", () => {
    expect(parseByteRange("bytes=-500", 100)).toEqual({
      kind: "partial",
      range: { start: 0, end: 99 },
    });
  });

  it("reports an unsatisfiable range, which is the one starting past the end", () => {
    expect(parseByteRange("bytes=100-", 100).kind).toBe("unsatisfiable");
    expect(parseByteRange("bytes=9999-", 100).kind).toBe("unsatisfiable");
  });

  it("treats an empty file as unsatisfiable for any range", () => {
    expect(parseByteRange("bytes=0-", 0).kind).toBe("unsatisfiable");
  });

  it("falls back to the whole entity for a malformed or unsupported header", () => {
    // Each of these would produce a nonsense stream or a negative length if the
    // values were passed through unchecked.
    for (const header of [
      "bytes=abc-def",
      "bytes=-",
      "bytes=10-5",
      "items=0-1",
      "bytes=0-1,5-6",
      "bytes=1.5-2.5",
      "bytes=-0",
    ]) {
      expect(parseByteRange(header, 100), header).toEqual({ kind: "whole" });
    }
  });

  it("ignores a multi-range request rather than trying to honour it", () => {
    // Multi-range is valid HTTP but rare, and it is the shape an amplification
    // attack uses; the whole entity is a legal answer.
    expect(parseByteRange("bytes=0-10,20-30", 100)).toEqual({ kind: "whole" });
  });
});

describe("contentRangeFor", () => {
  it("reports inclusive offsets and the total", () => {
    expect(contentRangeFor({ start: 10, end: 19 }, 100)).toBe("bytes 10-19/100");
  });
});
