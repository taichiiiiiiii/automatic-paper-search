import { describe, expect, it } from "vitest";
import {
  CITATION_FUNCTION_TIER_ORDER,
  CITATION_FUNCTION_TIERS,
  CITATION_FUNCTION_TIERS_AS_OF,
  CITATION_FUNCTIONS,
  CITATION_TIER_MEASURED_AT,
  type CitationFunctionMeasure,
  citationFunctionTier,
  citationTierOf,
  estimatedPrecision,
  HEDGE_AT,
  measuredCitationFunctionTier,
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

  it("write follows the measured tier; the display tier is the measured one unless a documented override lowers it", () => {
    const rank = (t: string) => CITATION_FUNCTION_TIER_ORDER.indexOf(t as never);
    for (const fn of CITATION_FUNCTIONS) {
      const t = CITATION_FUNCTION_TIERS[fn];
      const measured = tierForPrecision(t);
      expect(measuredCitationFunctionTier(fn)).toBe(measured);
      // Hidden by measurement => not written. cited_only is not a sentence
      // reading (nothing to measure) and is the only measured-hidden-but-written one.
      expect(t.write).toBe(measured !== "hide" || t.published.n === 0);
      expect(writeCitationFunction(fn)).toBe(t.write);
      expect(t.tier).toBe(t.displayOverride?.tier ?? measured);
      if (t.displayOverride !== null) {
        // An override only lowers the tier, and always says why.
        expect(rank(t.displayOverride.tier)).toBeGreaterThan(rank(measured));
        expect(t.displayOverride.reason.length).toBeGreaterThan(20);
      }
    }
  });

  it("the table: display tier, measured tier, write, override (design 41 R2-78b)", () => {
    const table = Object.fromEntries(
      CITATION_FUNCTIONS.map((f) => {
        const t = CITATION_FUNCTION_TIERS[f];
        return [f, [t.tier, measuredCitationFunctionTier(f), t.write, t.displayOverride !== null]];
      }),
    );
    expect(table).toEqual({
      surveyed: ["show", "show", true, false],
      builds_on: ["show", "show", true, false],
      contrasts: ["show", "show", true, false],
      compares: ["hedged", "hedged", true, false],
      // Fresh sample 4/4 (too few) / 7/12 = 0.58: drawn as the plain 「引用」,
      // still written (a non-claim, like cited_only).
      follows_setup: ["hide", "hedged", true, true],
      mentions: ["hide", "hedged", true, true],
      uses_resource: ["hide", "hide", false, false],
      s2_result: ["hide", "hide", false, false],
      cited_only: ["hide", "hide", true, false],
    });
  });

  it("records the fresh (unseen, single-judge) sample", () => {
    const fresh = Object.fromEntries(
      CITATION_FUNCTIONS.filter((f) => CITATION_FUNCTION_TIERS[f].fresh !== null).map((f) => [
        f,
        CITATION_FUNCTION_TIERS[f].fresh,
      ]),
    );
    expect(fresh).toEqual({
      compares: { correct: 10, n: 12 },
      follows_setup: { correct: 4, n: 4 },
      mentions: { correct: 7, n: 12 },
    });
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
      follows_setup: "hide",
      mentions: "hide",
      uses_resource: "hide",
      s2_result: "hide",
      cited_only: "hide",
    });
    expect(citationFunctionTier("brand_new")).toBe("hide");
    expect(citationFunctionTier("constructor")).toBe("hide");
  });

  it("viewer helpers (R2-79): citationTierOf is the display tier and accepts an absent function", () => {
    for (const fn of CITATION_FUNCTIONS) expect(citationTierOf(fn)).toBe(citationFunctionTier(fn));
    expect(citationTierOf(undefined)).toBe("hide");
    expect(citationTierOf(null)).toBe("hide");
    expect(citationTierOf("toString")).toBe("hide");
    expect(CITATION_TIER_MEASURED_AT).toBe(CITATION_FUNCTION_TIERS_AS_OF);
  });
});
