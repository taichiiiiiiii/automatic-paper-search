import { describe, expect, it } from "vitest";
import {
  CITATION_FUNCTION_TIERS,
  CITATION_FUNCTION_TIERS_AS_OF,
  CITATION_FUNCTIONS,
  type CitationFunctionMeasure,
  citationFunctionTier,
  estimatedPrecision,
  HEDGE_AT,
  SHOW_AT,
  tierForPrecision,
  writeCitationFunction,
} from "../src/citation-function/index.js";

const m = (
  correct: number,
  n: number,
  tunedInSample = false,
  full: { correct: number; n: number } | null = null,
): CitationFunctionMeasure => ({
  published: { correct, n },
  replayed: { correct, n },
  full,
  tunedInSample,
});

describe("citation-function tier table (design 41 R2-78b)", () => {
  it("has one entry per function, dated", () => {
    expect(Object.keys(CITATION_FUNCTION_TIERS).sort()).toEqual([...CITATION_FUNCTIONS].sort());
    expect(CITATION_FUNCTION_TIERS_AS_OF).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("derives each tier from its numbers; writes everything that is not hidden by measurement", () => {
    for (const fn of CITATION_FUNCTIONS) {
      const t = CITATION_FUNCTION_TIERS[fn];
      expect(t.tier).toBe(tierForPrecision(t));
      // Hidden by measurement => not written. cited_only is not a sentence
      // reading (nothing to measure) and is the only hidden-but-written one.
      expect(t.write).toBe(t.tier !== "hide" || t.published.n === 0);
      expect(writeCitationFunction(fn)).toBe(t.write);
    }
  });

  it("decision rule: thresholds, in-sample margin, minimum sample, conservative estimate", () => {
    expect(SHOW_AT).toBe(0.85);
    expect(HEDGE_AT).toBe(0.65);
    expect(tierForPrecision(m(17, 20))).toBe("show"); // 0.85
    expect(tierForPrecision(m(17, 20, true))).toBe("hedged"); // within the margin
    expect(tierForPrecision(m(13, 20))).toBe("hedged"); // 0.65
    expect(tierForPrecision(m(13, 20, true))).toBe("hide"); // 0.65 < 0.70
    expect(tierForPrecision(m(12, 20))).toBe("hide");
    expect(tierForPrecision(m(4, 4))).toBe("hide"); // too few to say
    // The lower of the replayed and full-set numbers counts.
    expect(estimatedPrecision(m(19, 20, false, { correct: 14, n: 20 }))).toBe(0.7);
  });

  it("current tiers", () => {
    const tiers = Object.fromEntries(CITATION_FUNCTIONS.map((f) => [f, citationFunctionTier(f)]));
    expect(tiers).toEqual({
      builds_on: "show",
      contrasts: "show",
      surveyed: "show",
      compares: "hedged",
      follows_setup: "hedged",
      mentions: "hedged",
      uses_resource: "hide",
      s2_result: "hide",
      cited_only: "hide",
    });
    expect(citationFunctionTier("brand_new")).toBe("hide");
    expect(citationFunctionTier("constructor")).toBe("hide");
  });
});
