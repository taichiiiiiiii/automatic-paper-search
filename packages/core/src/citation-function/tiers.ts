/**
 * Display tiers of the citation FUNCTION (design 41 R2-78 / R2-79, #592).
 *
 * Each function on an edge's optional `citation` object was hand-judged on a
 * labelled set of 201 edges (R2-78, `citation-function-gold-v1.json`). The
 * owner rule maps the measured precision to how the viewer may show it:
 *
 * - `show`   (precision >= 0.85): draw it with its own colour AND line pattern,
 *   and name it in the tooltip / evidence panel;
 * - `hedged` (0.65 <= precision < 0.85): a lighter colour, a dashed line and a
 *   hedged wording 「…（推定）」;
 * - `hide`   (below 0.65, or not measured): draw the edge as the plain grey
 *   citation it is today and do not name the function.
 *
 * Display only: a tier never changes `relation`, confidence, the strong-edge
 * count, layout, sorting, search, exports or any publication check.
 *
 * Kept in its own file (not `index.ts`) so the table can be updated with the
 * measurement without touching the function/basis enums.
 */
import type { CitationFunction } from "./index.js";

export type CitationTier = "show" | "hedged" | "hide";

/** When the precisions below were measured (R2-78, PR #675). */
export const CITATION_TIER_MEASURED_AT = "2026-12-06";

/** Thresholds the tiers come from (owner decision recorded in design 41 R2-78). */
export const CITATION_TIER_SHOW_MIN = 0.85;
export const CITATION_TIER_HEDGED_MIN = 0.65;

export interface CitationTierRow {
  tier: CitationTier;
  /** Measured precision (unclear judgements count as wrong); `null` = not measured. */
  precision: number | null;
  /** Correct / judged on the labelled set (`null` = not measured). */
  correct: number | null;
  judged: number | null;
  /** Japanese display label; only `show` / `hedged` functions have one. */
  labelJa: string | null;
}

export const CITATION_FUNCTION_TIERS: Readonly<Record<CitationFunction, CitationTierRow>> = {
  surveyed: { tier: "show", precision: 1.0, correct: 30, judged: 30, labelJa: "概説で紹介" },
  builds_on: { tier: "show", precision: 0.95, correct: 19, judged: 20, labelJa: "手法を発展" },
  contrasts: { tier: "show", precision: 0.933, correct: 14, judged: 15, labelJa: "違いを指摘" },
  compares: {
    tier: "hedged",
    precision: 0.667,
    correct: 20,
    judged: 30,
    labelJa: "比較の対象（推定）",
  },
  follows_setup: { tier: "hide", precision: 0.6, correct: 18, judged: 30, labelJa: null },
  mentions: { tier: "hide", precision: 0.567, correct: 17, judged: 30, labelJa: null },
  uses_resource: { tier: "hide", precision: 0.533, correct: 16, judged: 30, labelJa: null },
  s2_result: { tier: "hide", precision: 0.25, correct: 4, judged: 16, labelJa: null },
  // No sentence to judge: never shown as a function.
  cited_only: { tier: "hide", precision: null, correct: null, judged: null, labelJa: null },
};

/** Tier of `fn`; anything unknown or absent is `hide`. */
export function citationTierOf(fn: string | null | undefined): CitationTier {
  if (typeof fn !== "string" || !Object.hasOwn(CITATION_FUNCTION_TIERS, fn)) return "hide";
  return CITATION_FUNCTION_TIERS[fn as CitationFunction].tier;
}

/** Japanese label of `fn` when its tier lets the viewer name it, else `null`. */
export function citationLabelJaOf(fn: string | null | undefined): string | null {
  if (citationTierOf(fn) === "hide") return null;
  return CITATION_FUNCTION_TIERS[fn as CitationFunction].labelJa;
}
