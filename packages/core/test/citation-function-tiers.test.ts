import { describe, expect, it } from "vitest";
import { CITATION_FUNCTIONS } from "../src/citation-function/index.js";
import {
  CITATION_FUNCTION_TIERS,
  CITATION_TIER_HEDGED_MIN,
  CITATION_TIER_MEASURED_AT,
  CITATION_TIER_SHOW_MIN,
  citationLabelJaOf,
  citationTierOf,
} from "../src/citation-function/tiers.js";

describe("citation function display tiers (R2-78 / R2-79)", () => {
  it("covers every function of the closed enum and nothing else", () => {
    expect(Object.keys(CITATION_FUNCTION_TIERS).sort()).toEqual([...CITATION_FUNCTIONS].sort());
  });

  it("derives each tier from the measured precision and the owner thresholds", () => {
    for (const [fn, row] of Object.entries(CITATION_FUNCTION_TIERS)) {
      if (row.precision === null) {
        expect(row.tier, fn).toBe("hide");
        continue;
      }
      // precision is rounded to 3 places from correct/judged
      expect(row.precision, fn).toBeCloseTo((row.correct ?? 0) / (row.judged ?? 1), 3);
      const expected =
        row.precision >= CITATION_TIER_SHOW_MIN
          ? "show"
          : row.precision >= CITATION_TIER_HEDGED_MIN
            ? "hedged"
            : "hide";
      expect(row.tier, fn).toBe(expected);
    }
  });

  it("pins the R2-78 measurement", () => {
    const tiers = Object.fromEntries(
      Object.entries(CITATION_FUNCTION_TIERS).map(([fn, row]) => [fn, row.tier]),
    );
    expect(tiers).toEqual({
      surveyed: "show",
      builds_on: "show",
      contrasts: "show",
      compares: "hedged",
      follows_setup: "hide",
      mentions: "hide",
      uses_resource: "hide",
      s2_result: "hide",
      cited_only: "hide",
    });
    expect(CITATION_TIER_MEASURED_AT).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("labels only shown/hedged functions; the hedged one says 推定", () => {
    expect(citationLabelJaOf("surveyed")).toBe("概説で紹介");
    expect(citationLabelJaOf("builds_on")).toBe("手法を発展");
    expect(citationLabelJaOf("contrasts")).toBe("違いを指摘");
    expect(citationLabelJaOf("compares")).toBe("比較の対象（推定）");
    for (const fn of ["mentions", "uses_resource", "follows_setup", "s2_result", "cited_only"]) {
      expect(citationLabelJaOf(fn)).toBeNull();
    }
  });

  it("treats unknown or absent functions as hidden", () => {
    expect(citationTierOf(undefined)).toBe("hide");
    expect(citationTierOf(null)).toBe("hide");
    expect(citationTierOf("toString")).toBe("hide");
    expect(citationTierOf("constructor")).toBe("hide");
    expect(citationLabelJaOf("nope")).toBeNull();
  });
});
