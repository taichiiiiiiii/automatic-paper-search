/**
 * R2-78b (design 41): how the web UI may show an edge's citation function
 * (`edge.citation.function`, R2-74). Every surface that shows one goes
 * through `citationFunctionDisplay`, which reads core's measured tier table
 * (`CITATION_FUNCTION_TIERS`) — the same table the pipeline uses to decide
 * which functions it writes at all.
 *
 * Today `parseArtifact` still drops `citation` (no surface draws functions
 * yet); this module is the one place the display PR plugs in, so a function
 * the table hides can never be shown by accident.
 *
 * Wording: design 41 R2-78 「表示の推奨と日本語の言い方」. A hedged function
 * says 「（推定）」 and is drawn dashed. The tier read here is the DISPLAY
 * tier (`displayOverride` included): `mentions` and `follows_setup` are
 * written to the data but drawn as the plain 「引用」.
 */
import {
  CITATION_FUNCTIONS,
  type CitationFunction,
  citationFunctionTier,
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
 * the UI must show the plain 「引用」 it shows today (no object, an unknown
 * function, or a function the tier table hides).
 */
export function citationFunctionDisplay(citation: unknown): CitationFunctionDisplay | null {
  if (typeof citation !== "object" || citation === null) return null;
  const fn = (citation as { function?: unknown }).function;
  if (typeof fn !== "string" || !KNOWN.has(fn)) return null;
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
