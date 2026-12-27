import { CITATION_FUNCTIONS, citationFunctionTier } from "@paperpilot/core/citation-function";
import { describe, expect, it } from "vitest";
import {
  citationFunctionDisplay,
  citationReliabilityJa,
  roughFraction,
} from "../../lib/lineage/citation-function";
import {
  CITATION_LEGEND_ORDER,
  citationLegendKinds,
  citationLook,
  edgeDash,
  edgeLayer,
  edgeStyle,
  NOT_DOWNWARD_DASH,
} from "../../lib/lineage/edge-style";

const base = {
  confidence: 0.5,
  influential: false,
  selected: false,
  onMain: false,
  onPath: false,
  showMainPath: false,
  focusId: null,
  src: "a",
  dst: "b",
};

describe("edgeLayer (#459)", () => {
  it("draws plain citations under strong relations under the main path", () => {
    expect(edgeLayer("baseline_only", false)).toBe(0);
    expect(edgeLayer("extends", false)).toBe(1);
    expect(edgeLayer("contrasts", false)).toBe(1);
    expect(edgeLayer("baseline_only", true)).toBe(2);
  });
});

describe("edgeStyle (#459)", () => {
  it("draws a plain citation thin and faint, a strong relation darker", () => {
    const plain = edgeStyle({ ...base, relation: "baseline_only" });
    const strong = edgeStyle({ ...base, relation: "extends", confidence: 0.8 });
    expect(plain).toEqual({ width: 1, opacity: 0.28 });
    expect(strong.opacity).toBeGreaterThan(plain.opacity);
    expect(strong.width).toBeGreaterThan(plain.width);
  });

  it("keeps the S2 mark visible on a plain citation (#444) without making it a strong relation", () => {
    const marked = edgeStyle({ ...base, relation: "baseline_only", influential: true });
    const plain = edgeStyle({ ...base, relation: "baseline_only" });
    expect(marked.width).toBe(3);
    expect(marked.opacity).toBeGreaterThan(plain.opacity);
    expect(marked.opacity).toBeLessThan(0.9);
  });

  it("brings the edges of the pointed paper forward and fades the others", () => {
    const touching = edgeStyle({ ...base, relation: "baseline_only", focusId: "a" });
    const other = edgeStyle({ ...base, relation: "baseline_only", focusId: "z" });
    expect(touching.opacity).toBe(1);
    expect(touching.width).toBeGreaterThanOrEqual(2);
    expect(other.opacity).toBeLessThan(0.1);
    // a strong relation elsewhere is dimmed less than a plain one
    expect(edgeStyle({ ...base, relation: "extends", focusId: "z" }).opacity).toBeGreaterThan(
      other.opacity,
    );
  });

  it("selection and the main path always win", () => {
    expect(edgeStyle({ ...base, relation: "baseline_only", selected: true })).toEqual({
      width: 4,
      opacity: 1,
    });
    expect(edgeStyle({ ...base, relation: "extends", onMain: true, focusId: "z" })).toEqual({
      width: 5,
      opacity: 1,
    });
    expect(
      edgeStyle({ ...base, relation: "baseline_only", showMainPath: true }).opacity,
    ).toBeLessThan(0.28);
  });
});

import { edgeAnchors } from "../../lib/lineage/edge-style";

describe("edgeAnchors (#461)", () => {
  const W = 100;
  const H = 40;
  it("runs bottom-centre to top-centre when the citing card is lower", () => {
    const a = edgeAnchors({ x: 0, y: 0 }, { x: 200, y: 100 }, W, H);
    expect(a).toEqual({ x1: 50, y1: 40, x2: 250, y2: 100, notDownward: false });
  });
  it("joins top to bottom when the citing card is above", () => {
    const a = edgeAnchors({ x: 0, y: 100 }, { x: 200, y: 0 }, W, H);
    expect(a).toEqual({ x1: 50, y1: 100, x2: 250, y2: 40, notDownward: true });
  });
  it("joins the facing sides on one line", () => {
    expect(edgeAnchors({ x: 0, y: 0 }, { x: 200, y: 0 }, W, H)).toEqual({
      x1: 100,
      y1: 20,
      x2: 200,
      y2: 20,
      notDownward: true,
    });
    expect(edgeAnchors({ x: 200, y: 0 }, { x: 0, y: 0 }, W, H)).toEqual({
      x1: 200,
      y1: 20,
      x2: 100,
      y2: 20,
      notDownward: true,
    });
  });
});

describe("citation function tiers in the edge style (R2-79)", () => {
  const states = [
    {},
    { showMainPath: true },
    { focusId: "a" },
    { focusId: "z" },
    { selected: true },
    { onMain: true },
    { onPath: true },
    { influential: true },
  ];

  it("a hidden tier (or none) is drawn exactly like before", () => {
    for (const st of states) {
      for (const relation of ["baseline_only", "extends", "contrasts"]) {
        const before = edgeStyle({ ...base, ...st, relation });
        expect(edgeStyle({ ...base, ...st, relation, citationTier: "hide" })).toEqual(before);
      }
    }
  });

  it("a shown plain citation is wider and darker than a plain one, still under a strong relation", () => {
    const plain = edgeStyle({ ...base, relation: "baseline_only" });
    const shown = edgeStyle({ ...base, relation: "baseline_only", citationTier: "show" });
    const hedged = edgeStyle({ ...base, relation: "baseline_only", citationTier: "hedged" });
    const strong = edgeStyle({ ...base, relation: "extends", confidence: 0.8 });
    expect(shown).toEqual({ width: 2, opacity: 0.7 });
    expect(hedged).toEqual({ width: 1.5, opacity: 0.5 });
    expect(hedged.opacity).toBeGreaterThan(plain.opacity);
    expect(shown.opacity).toBeLessThan(strong.opacity);
    expect(edgeLayer("baseline_only", false)).toBe(0);
  });

  it("selection, path, main path and focus fading still win", () => {
    for (const st of [{ selected: true }, { onPath: true }, { onMain: true }]) {
      const tiered = edgeStyle({ ...base, ...st, relation: "baseline_only", citationTier: "show" });
      expect(tiered).toEqual(edgeStyle({ ...base, ...st, relation: "baseline_only" }));
    }
    const faded = edgeStyle({
      ...base,
      relation: "baseline_only",
      citationTier: "show",
      focusId: "z",
    });
    expect(faded.opacity).toBe(0.05);
  });

  it("keeps the S2 influential mark (thicker line)", () => {
    const marked = edgeStyle({
      ...base,
      relation: "baseline_only",
      influential: true,
      citationTier: "hedged",
    });
    expect(marked.width).toBe(3);
    expect(marked.opacity).toBe(0.55);
  });

  it("ignores a tier on a strong relation (builds_on / contrasts keep the relation look)", () => {
    const strong = edgeStyle({ ...base, relation: "extends" });
    expect(edgeStyle({ ...base, relation: "extends", citationTier: "show" })).toEqual(strong);
  });

  it("gives only surveyed and compares a look of their own, each with a pattern", () => {
    const look = (relation: string, fn: unknown) =>
      citationLook(relation, citationFunctionDisplay({ function: fn }));
    const surveyed = look("baseline_only", "surveyed");
    const compares = look("baseline_only", "compares");
    expect(surveyed?.strokeClass).toBe("stroke-[var(--rel-surveyed)]");
    expect(compares?.strokeClass).toBe("stroke-[var(--rel-compares)]");
    expect(surveyed?.dash).toBeTruthy();
    expect(compares?.dash).toBeTruthy();
    expect(new Set([surveyed?.dash, compares?.dash, NOT_DOWNWARD_DASH]).size).toBe(3);
    for (const fn of [
      "builds_on",
      "contrasts",
      "mentions",
      "uses_resource",
      "follows_setup",
      "s2_result",
      "cited_only",
      "bogus",
      undefined,
    ]) {
      expect(look("baseline_only", fn), String(fn)).toBeNull();
    }
    expect(look("extends", "surveyed")).toBeNull();
    expect(citationLook("baseline_only", null)).toBeNull();
  });

  it("keeps both cues on a not-downward edge with a look: the patterns alternate", () => {
    const surveyed = citationLook(
      "baseline_only",
      citationFunctionDisplay({ function: "surveyed" }),
    );
    const compares = citationLook(
      "baseline_only",
      citationFunctionDisplay({ function: "compares" }),
    );
    expect(edgeDash(surveyed, false)).toBe("0.1 4");
    expect(edgeDash(surveyed, true)).toBe(`0.1 4 ${NOT_DOWNWARD_DASH}`);
    expect(edgeDash(compares, false)).toBe("9 5");
    expect(edgeDash(compares, true)).toBe(`9 5 ${NOT_DOWNWARD_DASH}`);
    expect(edgeDash(null, true)).toBe(NOT_DOWNWARD_DASH);
    expect(edgeDash(null, false)).toBeUndefined();
    // every combination is a distinct pattern
    const all = [surveyed, compares, null].flatMap((l) => [edgeDash(l, true), edgeDash(l, false)]);
    expect(new Set(all).size).toBe(6);
  });

  it("lists the named kinds present in a theme, in legend order, only on a consistent relation", () => {
    expect(citationLegendKinds([])).toEqual([]);
    expect(
      citationLegendKinds([
        { relation: "baseline_only", citation: { function: "compares" } },
        { relation: "baseline_only", citation: { function: "mentions" } },
        { relation: "baseline_only", citation: { function: "follows_setup" } },
        { relation: "baseline_only" },
        { relation: "baseline_only", citation: { function: "surveyed" } },
        { relation: "baseline_only", citation: { function: "surveyed" } },
        // builds_on can only sit on extends (the parser's rule): not counted here
        { relation: "baseline_only", citation: { function: "builds_on" } },
        { relation: "contrasts", citation: { function: "contrasts" } },
      ]),
    ).toEqual(["surveyed", "contrasts", "compares"]);
  });

  it("#1008: a basis-none function gets no look and no legend row", () => {
    const none = { function: "surveyed", basis: "none", rule: "citing_survey" };
    expect(citationLook("baseline_only", citationFunctionDisplay(none))).toBeNull();
    // the published shape: 47 surveyed edges whose only ground is a survey
    expect(citationLegendKinds([{ relation: "baseline_only", citation: none }])).toEqual([]);
    expect(
      citationLegendKinds([
        { relation: "baseline_only", citation: none },
        {
          relation: "baseline_only",
          citation: { ...none, function: "compares", rule: "context_no_cue" },
        },
      ]),
    ).toEqual([]);
    // one surveyed edge with a sentence behind it keeps the row (the 5 published themes)
    expect(
      citationLegendKinds([
        { relation: "baseline_only", citation: none },
        {
          relation: "baseline_only",
          citation: { function: "compares", basis: "sentence", rule: "x" },
        },
      ]),
    ).toEqual(["compares"]);
    expect(
      citationLegendKinds([
        { relation: "baseline_only", citation: none },
        { relation: "baseline_only", citation: { ...none, basis: "sentence" } },
      ]),
    ).toEqual(["surveyed"]);
  });

  it("the legend order covers every function the display table does not hide", () => {
    const visible = CITATION_FUNCTIONS.filter((f) => citationFunctionTier(f) !== "hide");
    expect([...visible].sort()).toEqual([...CITATION_LEGEND_ORDER].sort());
  });

  it("words the reliability of a hedged function, no number for a shown one", () => {
    expect(citationReliabilityJa(citationFunctionDisplay({ function: "compares" }))).toBe(
      "おおむね 4 本に 3 本が正しい",
    );
    for (const fn of ["surveyed", "builds_on", "contrasts", "mentions", "cited_only", "bogus"]) {
      expect(citationReliabilityJa(citationFunctionDisplay({ function: fn })), fn).toBeNull();
    }
    expect(roughFraction(0.762)).toEqual({ right: 3, of: 4 });
    expect(roughFraction(0.667)).toEqual({ right: 2, of: 3 });
    expect(roughFraction(0.5)).toEqual({ right: 1, of: 2 });
    expect(roughFraction(1)).toBeNull();
  });
});
