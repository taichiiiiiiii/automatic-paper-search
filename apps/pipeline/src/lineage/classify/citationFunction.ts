/**
 * R2-74 (#592, design 41): the citation detail (`citation`) of a lineage
 * edge — WHAT the citing paper does with the cited one, read from the
 * classifier result the edge already rests on (`classifyS2Pair`'s rule id),
 * instead of flattening it into the three v1 relations only.
 *
 * Display/audit data only. Nothing here may change `relation`, confidence,
 * rationale, provenance or any strong-edge decision: the function is
 * derived FROM the rule result and its own v1 mapping, and the serialiser
 * (`theme/edges.ts::makeEdge`) writes it only while the final edge still
 * has that relation and an S2-derived method (an LLM merge or a relation
 * guard downgrade drops it; fail closed).
 *
 * Licence (design 51 §3.3): no third-party text is added. The object holds
 * an enum, a rule id, S2's intents / isInfluential (ODC-BY data, already
 * attributed) and the sha256 of the ONE sentence the rationale already
 * quotes.
 */

import { createHash } from "node:crypto";
import {
  CITATION_INTENTS,
  type CitationBasis,
  type CitationDetail,
  type CitationFunction,
  type CitationIntent,
  relationForCitationFunction,
} from "@paperpilot/core/citation-function";
import type { ApiRelation, PairSignals, V1MappedRelation } from "./apiRelations.js";

export type { CitationDetail, CitationFunction } from "@paperpilot/core/citation-function";

/** Environment switch: `PAPERPILOT_CITATION_DETAIL=off` builds without the
 * field (rollback / the with-without comparison tests). Default on. */
export const CITATION_DETAIL_ENV = "PAPERPILOT_CITATION_DETAIL";

export function citationDetailEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env[CITATION_DETAIL_ENV] ?? "").trim().toLowerCase() !== "off";
}

/** Every rule id `classifyS2Pair` can return that does NOT come from a cue
 * phrase (the cue ones are `CUE_RULES`). */
export const NON_CUE_RULES: readonly string[] = [
  "intent_result",
  "intent_methodology_influential",
  "context_no_cue",
  "citing_survey",
  "s2_pair_missing",
  "s2_no_context",
];

/** The part of a rule result the function depends on. */
export interface CitationRuleInput {
  relation: ApiRelation;
  rule: string;
  cue: boolean;
  fromAbstract: boolean;
}

/**
 * The citation function of a rule result whose v1 mapping is `mapped`, or
 * `null` when the combination is not one the table (design §1.1) names —
 * then no detail is emitted (an unexpected combination never gets a label).
 */
export function citationFunctionFor(
  r: Pick<CitationRuleInput, "relation" | "rule">,
  mapped: V1MappedRelation,
): CitationFunction | null {
  if (mapped === "extends") {
    return r.relation === "builds_on" && (r.rule === "phrase_build" || r.rule === "abstract_build")
      ? "builds_on"
      : null;
  }
  if (mapped === "contrasts") {
    return r.relation === "compares_with" &&
      (r.rule === "phrase_contrast" || r.rule === "abstract_contrast")
      ? "contrasts"
      : null;
  }
  switch (r.rule) {
    case "citing_survey":
      return r.relation === "background" ? "surveyed" : null;
    case "phrase_usage":
    case "phrase_resource":
      return r.relation === "uses_resource" ? "uses_resource" : null;
    case "phrase_protocol":
      if (r.relation === "uses_resource") return "follows_setup";
      return r.relation === "compares_with" ? "compares" : null;
    case "phrase_compare":
    case "phrase_ablation":
    case "table_row":
      return r.relation === "compares_with" ? "compares" : null;
    case "phrase_contrast":
    case "abstract_contrast":
      // A contrast cue that does not clearly target the cited paper.
      return r.relation === "compares_with" ? "mentions" : null;
    case "intent_result":
      return r.relation === "compares_with" ? "s2_result" : null;
    case "intent_methodology_influential":
    case "context_no_cue":
      return r.relation === "background" ? "mentions" : null;
    default:
      // phrase_build / abstract_build on a non-extends edge (only a
      // synthetic downgrade builds that), s2_pair_missing / s2_no_context
      // (no edge), or a rule id this table does not know yet.
      return null;
  }
}

/** What the label rests on. `quoted` = the sentence text written into the
 * rationale (`null` when the rationale quotes none). */
export function citationBasisFor(
  r: Pick<CitationRuleInput, "rule" | "cue" | "fromAbstract">,
  quoted: string | null,
  source: "semantic_scholar" | "arxiv_html",
): CitationBasis {
  // S2's own intent decides the label; any quoted sentence has no cue.
  if (r.rule === "intent_result") return "s2_intent";
  if (quoted !== null) {
    if (source === "arxiv_html") return "arxiv_html_sentence";
    return r.fromAbstract ? "abstract_sentence" : "sentence";
  }
  return r.cue ? "sentence_unquotable" : "none";
}

/** S2 intents restricted to the documented values (lower-cased, deduplicated,
 * in S2's order); an unknown value is dropped, never an error. */
export function knownIntents(intents: readonly string[]): CitationIntent[] {
  const allowed: ReadonlySet<string> = new Set(CITATION_INTENTS);
  const out: CitationIntent[] = [];
  for (const raw of intents) {
    const i = String(raw).toLowerCase();
    if (allowed.has(i) && !out.includes(i as CitationIntent)) out.push(i as CitationIntent);
  }
  return out;
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * The `citation` object of a rule edge, or `null` (no label for this
 * combination). `quoted` must be the exact text inside the rationale's
 * `引用文: "…"` / `要旨: "…"` (after whitespace normalisation and the
 * `QUOTE_MAX_CHARS` truncation), so `quote_sha256` lets an auditor check
 * that the quote shown is the sentence the label rests on.
 */
export function citationDetailFor(
  r: CitationRuleInput,
  mapped: V1MappedRelation,
  signals: Pick<PairSignals, "intents" | "isInfluential">,
  quoted: string | null,
  source: "semantic_scholar" | "arxiv_html" = "semantic_scholar",
): CitationDetail | null {
  const fn = citationFunctionFor(r, mapped);
  if (fn === null || relationForCitationFunction(fn) !== mapped) return null;
  const basis = citationBasisFor(r, quoted, source);
  const detail: CitationDetail = {
    function: fn,
    basis,
    rule: r.rule,
    intents: knownIntents(signals.intents),
    influential: signals.isInfluential ?? null,
  };
  if (quoted !== null && basis !== "s2_intent") detail.quote_sha256 = sha256Hex(quoted);
  return detail;
}

/** The detail of an `api_citation` edge read from Semantic Scholar's
 * reference list of the citing paper (no sentence states the kind). */
export const S2_REFERENCE_LIST_CITATION: Readonly<CitationDetail> = Object.freeze({
  function: "cited_only",
  basis: "reference_list",
  rule: "api_citation",
});
