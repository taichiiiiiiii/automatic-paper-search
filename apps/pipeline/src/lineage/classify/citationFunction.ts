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
 *
 * #778: `canonicalIntents` below is the one exception in reach — a pure
 * order fix for S2's intents that the builders also call where they read
 * the intents (ingest, the heuristic evidence hash). It changes no value
 * that is written, only the order of a list.
 */

import { createHash } from "node:crypto";
import {
  CITATION_INTENTS,
  type CitationBasis,
  type CitationDetail,
  type CitationFunction,
  type CitationIntent,
  relationForCitationFunction,
  writeCitationFunction,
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
  /** The sentence the rule result rests on (`classifyS2Pair`'s `evidence`).
   * `undefined` = not given (no R2-78b sentence check); `null` = no sentence. */
  evidence?: string | null;
}

// ---------------------------------------------------------------------------
// R2-78b (#673 follow-up): sentence checks on the weak functions.
//
// The gold set (design 41 R2-78) found error TYPES that the one sentence the
// label rests on already shows. Each check below only ever REMOVES a label
// (the edge keeps its relation, confidence, rationale and provenance; it just
// carries no `citation`): when the sentence contradicts the function, no
// label is better than a wrong one. Never applied to `builds_on`,
// `contrasts`, `surveyed` (shown; measured ≥ 0.93) or `cited_only`.
// ---------------------------------------------------------------------------

/** The citing paper as the actor ("we", "our", "this paper"). */
const ACTOR = /(?<![\w-])(we|our|ours|us|this\s+(paper|work|study))(?![\w-])/i;

/** A use stated as NOT happening ("we are unable to use", "have not used"). */
const NEGATED_USE =
  /\b(unable\s+to|could\s+not|couldn't|cannot|can\s+not|can't|did\s+not|didn't|do\s+not|don't|does\s+not|doesn't|have\s+not|haven't|has\s+not|hasn't|without)\s+(?:(?:yet|been|directly|also|being)\s+)?(use|uses|used|using|adopt|adopted|adopting|apply|applied|applying|employ|employed|employing|utili[sz]e|utili[sz]ed|utili[sz]ing|follow|followed|following)\b/i;

const NEGATED_FOLLOW =
  /\b(unable\s+to|could\s+not|couldn't|cannot|can\s+not|can't|did\s+not|didn't|do\s+not|don't|does\s+not|doesn't|have\s+not|haven't|has\s+not|hasn't|without)\s+(?:(?:yet|been|directly|also|being|strictly)\s+)?(follow|followed|following)\b/i;

/** A similarity remark whose usage verb belongs to the cited work ("similar
 * to NeRF-W, which also uses a latent code"; "inspired by KiloNeRF, which
 * uses similar insights"). */
const SIMILAR_WHICH_USES =
  /\b(similar(?:ly)?\s+to|similar\s+in\s+spirit\s+to|(?:closely\s+)?inspired\s+by|akin\s+to|reminiscent\s+of|in\s+the\s+spirit\s+of)\b[^.;]*\b(which|that|who)\s+(?:also\s+)?(uses?|used|employs?|adopts?|utili[sz]es?|leverages?)\b/i;

/** "We compare … to S4D": the sentence is a comparison, not a use. */
const WE_COMPARE = /\bwe\s+(?:\w+ly\s+)?compare\b/i;

/** An agentless use ("experiments are conducted on X", "X is used"): the
 * citing paper may be the unnamed actor, so the label stays. */
const PASSIVE_USE =
  /\b(is|are|was|were|been)\s+(?:\w+ly\s+)?(used|adopted|employed|utili[sz]ed|based|built|trained|evaluated|conducted|implemented)\b/i;

/** What an experimental SETUP is made of. A follows-setup sentence without
 * one of these follows a method or a component, not a setup. */
const SETUP_NOUN =
  /\b(settings?|setups?|protocols?|splits?|evaluat\w*|benchmarks?|datasets?|data\s*loaders?|hyper-?parameters?|learning\s+rates?|schedul\w*|epochs?|batch(?:es)?|optimi[sz]ers?|train\w*|resolution|shots?|seeds?|metrics?|pre-?process\w*|procedures?|pipelines?|configurations?|defaults?|resiz\w*|crop\w*|sampl\w*|render\w*|experiments?|tests?|test\s+set|validation|warm-?up|weight\s+decay|dropout|iterations?|steps?|augment\w*|measur\w*|latency|hardware|devices?|runs?|codebase|code)\b/i;

/** An agentless setup statement ("Following X, …", "hyperparameters taken
 * from X", "the dataloaders are borrowed from X"). */
const AGENTLESS_SETUP =
  /\b(following|borrowed\s+from|taken\s+from|adopted\s+from|as\s+(?:is\s+)?(?:done|used)\s+in|same\s+as|identical\s+to|follows?\s+(?:the\s+)?(?:setup|setting|protocol|procedure)s?)\b/i;

/** "Instead of the plateau scheduler used in [9], we use …": the citing
 * paper departs from the cited setup. */
const INSTEAD_OF = /\binstead\s+of\b/i;

/** A "state of the art" claim. On its own it names a benchmark (often the
 * cited paper's dataset), not a compared method. */
const SOTA = /\bstate[\s-]of[\s-]the[\s-]art\b/i;
/** An explicit comparison verb that keeps a SOTA sentence a comparison. */
const EXPLICIT_COMPARISON =
  /\b(outperform\w*|surpass\w*|superior\s+to|inferior\s+to|\w+er\s+than|worse\s+than|compar(?:e|ed|es|ing|ison|able)\b|competitive\s+with|on\s+par\s+with|baselines?|exceed\w*|beat\w*|versus|vs\.?|improv\w*\s+(?:\w+\s+){0,2}over)\b/i;

/** A comparison reported by somebody else ("Mip-NeRF 360 showed that …"). */
const REPORTED_FINDING =
  /\b(showed|shows|demonstrated|demonstrates|reported|reports|found|observed)\s+that\b/i;
/** …but the citing paper's own table or figure "shows that" is its own result. */
const OWN_EXHIBIT =
  /\b(table|tab\.|figure|fig\.|experiments?|results?|evaluations?|ablations?)\s*[\dIVX]*[a-z]?\s*(?:\(\w\))?\s+(shows?|showed|demonstrates?|demonstrated|reports?|reported)\s+that\b/i;

/** Signs that a "mentions" sentence states a stronger relation the rule
 * could not tie to the cited paper: the citing paper acts on something, or
 * the sentence contrasts or compares. */
const MENTION_ACTS =
  /\bwe\s+(?:\w+ly\s+)?(apply|applied|use|used|adopt|adopted|employ|employed|utili[sz]e|utili[sz]ed|leverage|leveraged|train|trained|resize|resized|follow|followed|draw|drew|build|built|extend|extended|compare|compared|evaluate|evaluated|borrow|borrowed|inherit|inherited|combine|combined|modify|modified)\b/i;
const MENTION_CONTRASTS =
  /\b(unlike|instead\s+of|in\s+contrast\s+(?:to|with)|as\s+opposed\s+to|differ(?:s|ent)?\s+from)\b/i;
const MENTION_COMPARES =
  /\b(outperform\w*|surpass\w*|better\s+than|worse\s+than|improve\w*\b[^.;]{0,40}\b(?:upon|over)|performance\s+gains?)\b/i;
const MENTION_INSPIRED = /\b(draw|drew|draws|take|took|takes)\s+inspiration\b/i;

/** S2's `result` intent is kept only when the sentence speaks of results. */
const RESULT_WORD = /\bresults?\b/i;

/**
 * Why the sentence `evidence` rules out the function `fn` (a stable reason
 * id, used by the tests and design 41 R2-78b), or `null` when it does not.
 * Only the weak functions are checked; a missing sentence (`null`) only
 * matters for `s2_result`, whose label otherwise rests on S2's intent alone.
 */
export function citationFunctionVeto(
  fn: CitationFunction,
  evidence: string | null,
  rule: string,
): string | null {
  if (fn === "s2_result") {
    if (evidence === null || !RESULT_WORD.test(evidence)) return "s2_result_without_results";
    return null;
  }
  if (evidence === null) return null;
  // NFKC folds the ligatures S2 contexts carry ("speciﬁcally" → "specifically").
  const s = evidence.normalize("NFKC").replace(/\bet\s+al\./g, "et al");
  switch (fn) {
    case "uses_resource":
      if (NEGATED_USE.test(s)) return "negated_use";
      if (SIMILAR_WHICH_USES.test(s)) return "similarity_remark";
      if (WE_COMPARE.test(s)) return "states_comparison";
      if (!ACTOR.test(s) && !PASSIVE_USE.test(s)) return "no_actor";
      return null;
    case "follows_setup":
      // Only a negated FOLLOW: "did not use dropout" is a stated deviation
      // inside a followed setup (judged correct), not a negation of it.
      if (NEGATED_FOLLOW.test(s)) return "negated_use";
      if (INSTEAD_OF.test(s)) return "departs_from_setup";
      if (!SETUP_NOUN.test(s)) return "method_not_setup";
      if (!ACTOR.test(s) && !AGENTLESS_SETUP.test(s)) return "no_actor";
      return null;
    case "compares":
      if (rule === "table_row") return null;
      if (SOTA.test(s) && !EXPLICIT_COMPARISON.test(s)) return "sota_claim_only";
      if (!ACTOR.test(s) && REPORTED_FINDING.test(s) && !OWN_EXHIBIT.test(s)) {
        return "reported_finding";
      }
      return null;
    case "mentions":
      if (MENTION_ACTS.test(s)) return "mention_states_use";
      if (MENTION_CONTRASTS.test(s)) return "mention_states_contrast";
      if (MENTION_COMPARES.test(s)) return "mention_states_comparison";
      if (MENTION_INSPIRED.test(s)) return "mention_states_inspiration";
      return null;
    default:
      return null;
  }
}

/**
 * The citation function of a rule result whose v1 mapping is `mapped`, or
 * `null` when the combination is not one the table (design §1.1) names —
 * then no detail is emitted (an unexpected combination never gets a label).
 * When the result's sentence is given (`evidence` not `undefined`), the
 * R2-78b sentence checks may remove a weak label (`citationFunctionVeto`).
 */
export function citationFunctionFor(
  r: Pick<CitationRuleInput, "relation" | "rule" | "evidence">,
  mapped: V1MappedRelation,
): CitationFunction | null {
  const fn = tableFunctionFor(r, mapped);
  if (fn === null || r.evidence === undefined) return fn;
  return citationFunctionVeto(fn, r.evidence, r.rule) === null ? fn : null;
}

/** The design §1.1 table alone (rule id × relation × v1 mapping). */
export function tableFunctionFor(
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

/**
 * S2's citation intents as a fixed list (#778): every value once, as a
 * string, in ascending order. `null` — also for `undefined` or anything
 * that is not a list — and `[]` stay apart (an OpenAlex-expanded paper has
 * no S2 intents, an S2 reference without intents has an empty list),
 * because both are hashed and written.
 *
 * Semantic Scholar returns the same intents in a different order on every
 * request, so a rebuild moved `citation.intents` and the heuristic
 * evidence sha256 with nothing else having changed. Only the ORDER is
 * fixed here: no rule reads it (every classifier builds a Set), and no
 * label, confidence, quote, prompt or cache key changes.
 */
export function canonicalIntents(intents: readonly string[]): string[];
export function canonicalIntents(intents: unknown): string[] | null;
export function canonicalIntents(intents: unknown): string[] | null {
  if (!Array.isArray(intents)) return null;
  return [...new Set(intents.map((i) => String(i)))].sort();
}

/** S2 intents restricted to the documented values (lower-cased, deduplicated,
 * in ascending order — #778); an unknown value is dropped, never an error. */
export function knownIntents(intents: readonly string[]): CitationIntent[] {
  const allowed: ReadonlySet<string> = new Set(CITATION_INTENTS);
  return canonicalIntents(intents.map((raw) => String(raw).toLowerCase())).filter(
    (i): i is CitationIntent => allowed.has(i),
  );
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
  // R2-78b: a function measured below the hedge threshold is not written into
  // the public data at all (core `CITATION_FUNCTION_TIERS`, `write: false`).
  if (!writeCitationFunction(fn)) return null;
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
