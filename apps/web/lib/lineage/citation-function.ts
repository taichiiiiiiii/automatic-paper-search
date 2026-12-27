/**
 * R2-78b (design 41): how the web UI may show an edge's citation function
 * (`edge.citation.function`, R2-74). Every surface that shows one goes
 * through `citationFunctionDisplay`, which reads core's measured tier table
 * (`CITATION_FUNCTION_TIERS`) — the same table the pipeline uses to decide
 * which functions it writes at all.
 *
 * This module is the one gate for the tree line, its tooltip, the evidence
 * panel and the reading-guide legend (all through `edge-style.ts`), so a
 * function the table hides can never be shown by accident on one of them.
 * The filters, counts and CSV/BibTeX exports read `relation`, not `citation`,
 * and are not affected by anything here.
 *
 * Wording: design 41 R2-78 「表示の推奨と日本語の言い方」. A hedged function
 * says 「（推定）」 and is drawn dashed. The tier read here is the DISPLAY
 * tier (`displayOverride` included): `mentions` and `follows_setup` are
 * written to the data but drawn as the plain 「引用」.
 *
 * #1008 (owner decision on #684): a label that rests on no citation sentence
 * (`basis: "none"` — no quoted context identifies the cited paper; the
 * function comes from the citing paper being a survey or from no cue at
 * all) is the plain 「引用」 whatever its function. In the published data that
 * is 618 edges, of which the 47 `surveyed` ones would else say 「概説で紹介」.
 * Display only: the file, its exports and `relation` keep the function as
 * written. Every other basis, and a missing one, reads as before.
 */
import {
  CITATION_FUNCTION_TIERS,
  CITATION_FUNCTIONS,
  type CitationFunction,
  citationFunctionTier,
  estimatedPrecision,
} from "@paperpilot/core/citation-function";

export interface CitationFunctionDisplay {
  function: CitationFunction;
  tier: "show" | "hedged";
  label: string;
  dashed: boolean;
}

const LABELS: Record<CitationFunction, string> = {
  surveyed: "概説で紹介",
  builds_on: "手法を発展",
  contrasts: "違いを指摘",
  compares: "比較の対象",
  follows_setup: "設定にならう",
  uses_resource: "手法・データを利用",
  mentions: "引用",
  s2_result: "引用",
  cited_only: "引用",
};

const KNOWN: ReadonlySet<string> = new Set(CITATION_FUNCTIONS);

/**
 * The display of a raw `citation` value from a lineage file, or `null` when
 * the UI must show the plain 「引用」 (no object, an unknown function, a
 * function the tier table hides, or — #1008 — `basis: "none"`).
 */
export function citationFunctionDisplay(citation: unknown): CitationFunctionDisplay | null {
  if (typeof citation !== "object" || citation === null) return null;
  const c = citation as { function?: unknown; basis?: unknown };
  const fn = c.function;
  if (typeof fn !== "string" || !KNOWN.has(fn)) return null;
  // #1008: no citation sentence behind the label → the plain 「引用」,
  // whatever the function (the exact string only; any other basis is not read).
  if (c.basis === "none") return null;
  const tier = citationFunctionTier(fn);
  if (tier === "hide") return null;
  const f = fn as CitationFunction;
  const hedged = tier === "hedged";
  return {
    function: f,
    tier,
    label: hedged ? `${LABELS[f]}（推定）` : LABELS[f],
    dashed: hedged,
  };
}

/**
 * R2-79: a reader-facing word for how often a HEDGED function is right, e.g.
 * 「おおむね 4 本に 3 本が正しい」, from the table's conservative estimate
 * (`estimatedPrecision`: correct / judged). A shown function gets no number
 * (printing 「1.00」 would claim more than a 30-edge sample can), and neither
 * does a hidden one: `null`.
 */
export function citationReliabilityJa(display: CitationFunctionDisplay | null): string | null {
  if (display === null || display.tier !== "hedged") return null;
  const p = estimatedPrecision(CITATION_FUNCTION_TIERS[display.function]);
  if (p === null) return null;
  const f = roughFraction(p);
  return f === null ? null : `おおむね ${f.of} 本に ${f.right} 本が正しい`;
}

/** The simplest `right / of` (of = 2..10) within 0.04 of `p`, or `null`. */
export function roughFraction(p: number): { right: number; of: number } | null {
  for (let of = 2; of <= 10; of++) {
    const right = Math.round(p * of);
    if (right > 0 && right < of && Math.abs(right / of - p) <= 0.04) return { right, of };
  }
  return null;
}
