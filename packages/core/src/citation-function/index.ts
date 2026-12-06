/**
 * Citation detail of a lineage edge (design 41 R2-74, Issue #592).
 *
 * The optional edge object `citation` says what the citing paper does with
 * the cited one (its citation FUNCTION), what that label rests on (`basis`)
 * and which classifier rule produced it. It is display/audit data only: it
 * never changes `relation`, confidence, the strong-relation count or any
 * publication check. The pipeline (producer) and the web viewer (consumer,
 * later PR) share these values; the JSON schema
 * (`schemas/lineage-artifact-v1.schema.json`, `$defs.citationDetail`) pins
 * the same enums.
 *
 * The display tiers (and which functions the pipeline writes at all) are
 * the measured table in `./tiers.ts` (design 41 R2-78b), re-exported here.
 */

export * from "./tiers.js";

/** Value of `meta.citation_detail_version` on a file whose builder can emit `citation`. */
export const CITATION_DETAIL_VERSION = "citation-function-v1";

export const CITATION_FUNCTIONS = [
  "builds_on",
  "contrasts",
  "uses_resource",
  "follows_setup",
  "compares",
  "mentions",
  "surveyed",
  "s2_result",
  "cited_only",
] as const;
export type CitationFunction = (typeof CITATION_FUNCTIONS)[number];

export const CITATION_BASES = [
  "sentence",
  "abstract_sentence",
  "arxiv_html_sentence",
  "sentence_unquotable",
  "s2_intent",
  "reference_list",
  "none",
] as const;
export type CitationBasis = (typeof CITATION_BASES)[number];

/** Bases whose label rests on a quoted sentence: `quote_sha256` is required. */
export const QUOTED_CITATION_BASES: ReadonlySet<CitationBasis> = new Set([
  "sentence",
  "abstract_sentence",
  "arxiv_html_sentence",
]);

/** The S2 citation intents S2 documents; any other value is dropped. */
export const CITATION_INTENTS = ["background", "methodology", "result"] as const;
export type CitationIntent = (typeof CITATION_INTENTS)[number];

export interface CitationDetail {
  function: CitationFunction;
  basis: CitationBasis;
  /** Classifier rule id (audit/debug; not displayed). */
  rule: string;
  /** S2 intents of the pair (known values only, deduplicated). */
  intents?: CitationIntent[];
  /** S2 `isInfluential` (`null` = unknown). */
  influential?: boolean | null;
  /** sha256 (hex) of the quoted sentence exactly as written in the rationale. */
  quote_sha256?: string;
}

/** The only v1 relation an edge carrying `fn` may have. */
export type CitationRelation = "extends" | "contrasts" | "baseline_only";

export function relationForCitationFunction(fn: CitationFunction): CitationRelation {
  if (fn === "builds_on") return "extends";
  if (fn === "contrasts") return "contrasts";
  return "baseline_only";
}

const FUNCTION_SET: ReadonlySet<string> = new Set(CITATION_FUNCTIONS);
const BASIS_SET: ReadonlySet<string> = new Set(CITATION_BASES);
const INTENT_SET: ReadonlySet<string> = new Set(CITATION_INTENTS);
const RULE_RE = /^[a-z0-9_]{1,64}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const KEYS: ReadonlySet<string> = new Set([
  "function",
  "basis",
  "rule",
  "intents",
  "influential",
  "quote_sha256",
]);

/**
 * Why `value` is not a valid `citation` object for an edge with `relation`
 * (the schema's `citationDetail` + the edge-level function/relation if/then),
 * or `null` when it is.
 */
export function citationDetailProblem(value: unknown, relation: unknown): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return "object required";
  }
  const v = value as Record<string, unknown>;
  for (const k of Object.keys(v)) if (!KEYS.has(k)) return `unknown key ${k}`;
  if (typeof v.function !== "string" || !FUNCTION_SET.has(v.function)) return "unknown function";
  if (typeof v.basis !== "string" || !BASIS_SET.has(v.basis)) return "unknown basis";
  if (typeof v.rule !== "string" || !RULE_RE.test(v.rule)) return "invalid rule id";
  if (v.intents !== undefined) {
    if (!Array.isArray(v.intents)) return "intents must be an array";
    if (v.intents.some((i) => typeof i !== "string" || !INTENT_SET.has(i))) {
      return "unknown intent";
    }
    if (new Set(v.intents).size !== v.intents.length) return "duplicate intent";
  }
  if (v.influential !== undefined && v.influential !== null && typeof v.influential !== "boolean") {
    return "influential must be boolean or null";
  }
  if (
    v.quote_sha256 !== undefined &&
    (typeof v.quote_sha256 !== "string" || !SHA_RE.test(v.quote_sha256))
  ) {
    return "invalid quote_sha256";
  }
  if (QUOTED_CITATION_BASES.has(v.basis as CitationBasis) && v.quote_sha256 === undefined) {
    return "quote_sha256 required for a sentence basis";
  }
  if (relationForCitationFunction(v.function as CitationFunction) !== relation) {
    return `function ${v.function} cannot sit on relation ${String(relation)}`;
  }
  return null;
}
