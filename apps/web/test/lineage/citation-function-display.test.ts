import {
  CITATION_BASES,
  CITATION_FUNCTION_TIERS,
  CITATION_FUNCTIONS,
} from "@paperpilot/core/citation-function";
import { describe, expect, it } from "vitest";
import { citationFunctionDisplay } from "../../lib/lineage/citation-function";

const HIDDEN = ["uses_resource", "mentions", "follows_setup", "s2_result", "cited_only"] as const;
const SHOWN = ["surveyed", "builds_on", "contrasts", "compares"] as const;

describe("R2-78b: citation function display reads core's tier table", () => {
  it("shows the measured-reliable functions plainly", () => {
    expect(citationFunctionDisplay({ function: "builds_on" })).toEqual({
      function: "builds_on",
      tier: "show",
      label: "手法を発展",
      dashed: false,
    });
    expect(citationFunctionDisplay({ function: "surveyed" })?.label).toBe("概説で紹介");
    expect(citationFunctionDisplay({ function: "contrasts" })?.label).toBe("違いを指摘");
  });

  it("hedges the middle tier (dashed, 「推定」)", () => {
    expect(citationFunctionDisplay({ function: "compares" })).toEqual({
      function: "compares",
      tier: "hedged",
      label: "比較の対象（推定）",
      dashed: true,
    });
  });

  it("never shows a hidden, unknown or malformed function", () => {
    for (const v of [
      { function: "uses_resource" },
      // Written to the data, but drawn as the plain 「引用」 (displayOverride).
      { function: "mentions" },
      { function: "follows_setup" },
      { function: "s2_result" },
      { function: "cited_only" },
      { function: "brand_new" },
      { function: "constructor" },
      { function: 3 },
      null,
      undefined,
      "builds_on",
    ]) {
      expect(citationFunctionDisplay(v)).toBeNull();
    }
  });

  it("follows the table for every function", () => {
    for (const fn of CITATION_FUNCTIONS) {
      const shown = citationFunctionDisplay({ function: fn }) !== null;
      expect(shown).toBe(CITATION_FUNCTION_TIERS[fn].tier !== "hide");
    }
  });
});

describe("#1008: a label with no citation sentence behind it (basis none) is the plain 「引用」", () => {
  // The object exactly as the pipeline writes it (#684): a `surveyed` whose
  // only ground is that the citing paper is a survey, and a `mentions` that
  // matched no cue.
  const CITED_SURVEY = { function: "surveyed", basis: "none", rule: "citing_survey" };
  const NO_CUE = { function: "mentions", basis: "none", rule: "context_no_cue" };

  it("returns null for a shown function when basis is none", () => {
    expect(citationFunctionDisplay(CITED_SURVEY)).toBeNull();
    for (const fn of SHOWN) {
      expect(citationFunctionDisplay({ ...CITED_SURVEY, function: fn }), fn).toBeNull();
    }
  });

  it("keeps a hidden function hidden when basis is none", () => {
    expect(citationFunctionDisplay(NO_CUE)).toBeNull();
    for (const fn of HIDDEN) {
      expect(citationFunctionDisplay({ ...NO_CUE, function: fn }), fn).toBeNull();
    }
  });

  it("reads exactly like today for every other basis, and for a missing one", () => {
    for (const basis of [...CITATION_BASES.filter((b) => b !== "none"), undefined]) {
      for (const fn of CITATION_FUNCTIONS) {
        const tag = `${fn}/${String(basis)}`;
        const withBasis = citationFunctionDisplay({ function: fn, basis, rule: "x" });
        // the display before #1008 (function only) — must be identical
        expect(withBasis, tag).toEqual(citationFunctionDisplay({ function: fn }));
        expect(withBasis !== null, tag).toBe(CITATION_FUNCTION_TIERS[fn].tier !== "hide");
      }
    }
    // the label the published themes show today (a quoted sentence behind it)
    expect(citationFunctionDisplay({ ...CITED_SURVEY, basis: "sentence" })).toEqual({
      function: "surveyed",
      tier: "show",
      label: "概説で紹介",
      dashed: false,
    });
  });

  it('only the exact string "none" hides: another, odd or non-string basis is not read', () => {
    for (const basis of ["NONE", "non", "none ", "", null, 0, false, {}]) {
      const tag = `basis=${JSON.stringify(basis) ?? String(basis)}`;
      expect(citationFunctionDisplay({ ...CITED_SURVEY, basis }), tag).toEqual(
        citationFunctionDisplay({ function: "surveyed" }),
      );
    }
  });

  it("still ignores basis when there is no readable function", () => {
    expect(citationFunctionDisplay({ basis: "none" })).toBeNull();
    expect(citationFunctionDisplay({ function: "brand_new", basis: "none" })).toBeNull();
    expect(citationFunctionDisplay({ function: "constructor", basis: "none" })).toBeNull();
    expect(citationFunctionDisplay({ function: 3, basis: "none" })).toBeNull();
    expect(citationFunctionDisplay(null)).toBeNull();
    expect(citationFunctionDisplay([{ function: "surveyed", basis: "none" }])).toBeNull();
  });
});
