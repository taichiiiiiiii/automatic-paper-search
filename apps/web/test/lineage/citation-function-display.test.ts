import { CITATION_FUNCTION_TIERS, CITATION_FUNCTIONS } from "@paperpilot/core/citation-function";
import { describe, expect, it } from "vitest";
import { citationFunctionDisplay } from "../../lib/lineage/citation-function";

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
    expect(citationFunctionDisplay({ function: "follows_setup" })?.label).toBe(
      "設定にならう（推定）",
    );
    // mentions reads as the plain 「引用」 of today.
    expect(citationFunctionDisplay({ function: "mentions" })).toMatchObject({
      label: "引用",
      dashed: false,
    });
  });

  it("never shows a hidden, unknown or malformed function", () => {
    for (const v of [
      { function: "uses_resource" },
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
