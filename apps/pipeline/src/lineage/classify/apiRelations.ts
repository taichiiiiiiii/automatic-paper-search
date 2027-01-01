/**
 * API-based relation classification (design 41 D6, design 43). Written
 * for the R2-9 evaluation (rule sets v1/v2); R2-10 made rule set v2 the
 * production classifier of theme lineages, and since R2-16 production
 * uses rule set v3 (per-sentence target matching, negative cues; see the
 * v3 section) through `classifyS2Pair` / `v1RelationFor` below, used by
 * `../theme/s2Relations.ts`. v1/v2 stay unchanged for the evaluation. The
 * evaluation entry point `../eval/apiRelations.ts` re-exports this module.
 * Maps the public citation signals Semantic Scholar exposes
 * for one citing->cited pair — `intents`, `contexts` (the citing paper's
 * sentences around the citation marker) and `isInfluential` — plus shared
 * authorship onto a SIMPLIFIED, evidence-backed taxonomy:
 *
 *   builds_on         B inherits A's method (extend / build on / follow /
 *                     based on / S2 methodology intent / S2 influential)
 *   compares_with     B measures itself against A, or positions itself
 *                     against it (outperform / compared with / baseline /
 *                     unlike / S2 result intent)
 *   uses_resource     B uses A's dataset / benchmark / code / optimizer
 *   background        B mentions A only as related work (S2 background
 *                     intent, no stronger signal)
 *   cites_unspecified B cites A, but no API gives a type (no S2 record,
 *                     contexts elided, no intents)
 *
 * Pure functions only; the network side lives in `../theme/s2Citations.ts`
 * (production) and `../eval/apiRelationsCli.ts` (evaluation).
 * See docs/design/43-api-based-relation-evaluation.md.
 */

import type { ClassifyPaperLike } from "../../collect/llm/provider.js";
import { isSurveyLikeTitle } from "../shared/surveyLike.js";
import { citationTargetCount } from "./citationCount.js";
import {
  type CitedIdentity,
  citedIdentity,
  citingSelfNames,
  contrastNamesOtherWork,
  cueInsideName,
  cueTargetsCited,
  foldText,
  isCueTarget,
  isQuotable,
  isStrongTarget,
  isUsableContext,
  mentionsAny,
  namedOnlyInAuthorYearGroup,
  namedOnlyInMarkerGroup,
  namesCitedPaper,
  ownVariantOf,
  pickQuote,
  pre505RulesActive,
  type SentenceTarget,
  sentenceTarget,
  spanMentionsCited,
  withoutOtherNames,
  withPre505Rules,
} from "./citedTarget.js";

export { citationTargetCount };

export const API_RELATIONS = [
  "builds_on",
  "compares_with",
  "uses_resource",
  "background",
  "cites_unspecified",
] as const;
export type ApiRelation = (typeof API_RELATIONS)[number];

/** Signals for ONE citing->cited pair, as returned by the S2 Graph API
 * `/paper/{citing}/references` endpoint (plus author overlap). */
export interface PairSignals {
  /** The pair was found in S2's reference list of the citing paper. */
  found: boolean;
  intents: readonly string[];
  contexts: readonly string[];
  isInfluential: boolean | null;
  /** Citing and cited share at least one S2 author id. */
  sharedAuthors?: boolean;
  /** Title of the citing paper (v2: surveys only ever give background). */
  citingTitle?: string;
  /** R2-15: the citing paper is a survey/review per the full
   * `isSurveyLike` test (publication type, title, abstract). When
   * omitted, the title-only test on `citingTitle` decides. */
  citingSurvey?: boolean;
  /** R2-16: the cited paper (title / authors / year), used to tell which
   * context sentences are about it (`citedTarget.ts`). Omitted = every
   * sentence is judged by its citation-marker count alone. */
  cited?: ClassifyPaperLike;
  /** R2-23: the citing paper's abstract. A build / contrast cue in one of
   * its sentences that names the cited paper in words ("we propose …
   * SwinIR … based on the Swin Transformer") is evidence when the
   * citation contexts carry no strong cue (rule `abstract_build` /
   * `abstract_contrast`). */
  citingAbstract?: string | null;
}

export interface ApiClassification {
  relation: ApiRelation;
  /** Which rule fired (stable id, used in reports and provenance). */
  rule: string;
  /** Rule-level confidence (a fixed prior per rule, not a probability). */
  confidence: number;
  /** The context sentence that triggered a phrase rule, if any. */
  evidence: string | null;
  /** True when the phrase rule found a contrast cue ("unlike", "in contrast"). */
  contrast: boolean;
  /** R2-16 (rule set v3): how the evidence sentence refers to the cited
   * paper; `null` when there is no evidence sentence. */
  target?: SentenceTarget | null;
}

// Phrase rules are applied per context sentence. A sentence often cites
// several works ("[3, 7, 12]"), so phrase evidence is still noisy; the
// confidence priors below are calibrated on the R2-9 hand check.
const BUILD_PATTERNS: readonly RegExp[] = [
  /\bbuil(d|ds|t|ding)\s+(up)?on\b/i,
  /\b(we|our\s+\w+|this\s+\w+)\s+(further\s+)?(extend|extends|generali[sz]e|generali[sz]es|adapt|adapts|modify|modifies)\b/i,
  /\b(extension|generali[sz]ation|variant|modification)\s+of\b/i,
  /\bfollow(ing)?\s+(the\s+)?(\[|\(|[A-Z][\w-]+\s+et\s+al|[A-Z][\w-]+\s*[[(])/,
  /\b(we|our\s+\w+)\s+follows?\b/i,
  /\b(our|this|the\s+proposed)\s+(\w+\s+){0,3}(is|are)\s+(largely\s+|mainly\s+)?based\s+on\b/i,
  /\binspired\s+by\b/i,
  /\b(we|our\s+\w+)\s+(adopt|adopts|borrow|borrows|reuse|reuses)\b/i,
  /\b(we|our\s+\w+)\s+(use|uses|employ|employs)\s+(the\s+|a\s+)?([\w-]+\s+){0,3}(architecture|model|layer|layers|module|backbone|encoder|decoder|mechanism|block|blocks|operator)\b/i,
];

const CONTRAST_PATTERNS: readonly RegExp[] = [
  /\bunlike\b/i,
  /\bin\s+contrast\s+(to|with)\b/i,
  /\bdiffer(s|ent)?\s+from\b/i,
  /\bas\s+opposed\s+to\b/i,
];

const COMPARE_PATTERNS: readonly RegExp[] = [
  /\boutperform(s|ed|ing)?\b/i,
  /\bsurpass(es|ed|ing)?\b/i,
  /\bsuperior\s+to\b/i,
  /\bbetter\s+than\b/i,
  // R2-28: up to 4 words between ("comparing the proposed ARMA layer with").
  /\bcompar(e|ed|es|ing|ison)\s+(\w+\s+){0,4}(to|with|against)\b/i,
  /\bbaselines?\b/i,
  /\bstate[\s-]of[\s-]the[\s-]art\b/i,
  /\bcompetitive\s+(with|to)\b/i,
  /\bimprove(s|d|ment|ments)?\s+(\w+\s+){0,2}over\b/i,
];

const RESOURCE_NOUN =
  /\b(dataset|datasets|data\s+set|benchmark|benchmarks|corpus|corpora|code|codebase|implementation|library|toolkit|optimi[sz]er|initiali[sz]ation|pre-?trained|checkpoints?|splits?)\b/i;
const RESOURCE_VERB =
  /\b(use|uses|used|using|utili[sz]e[sd]?|adopt(ed)?|employ(ed)?|train(ed)?\s+on|evaluat(e|ed|ing)\s+on|available|provided|released|from)\b/i;

function cleanContexts(contexts: readonly string[]): string[] {
  return contexts.filter((c) => typeof c === "string" && c.trim().length > 0);
}

function firstMatch(contexts: readonly string[], patterns: readonly RegExp[]): string | null {
  for (const ctx of contexts) {
    if (patterns.some((p) => p.test(ctx))) return ctx.trim();
  }
  return null;
}

function resourceMatch(contexts: readonly string[]): string | null {
  for (const ctx of contexts) {
    if (RESOURCE_NOUN.test(ctx) && RESOURCE_VERB.test(ctx)) return ctx.trim();
  }
  return null;
}

/**
 * Classify one pair from API signals only. Priority:
 *   1. phrase rules on S2 contexts: build > contrast > compare > resource
 *   2. S2 intents: methodology > result > background
 *   3. isInfluential (Valenzuela et al. 2015: "used or extended")
 *   4. shared authors (self-citation lineage)
 *   5. background when S2 has contexts but nothing fired, else unspecified
 */
export function classifyApiRelation(s: PairSignals): ApiClassification {
  const none = (rule: string): ApiClassification => ({
    relation: "cites_unspecified",
    rule,
    confidence: 0.3,
    evidence: null,
    contrast: false,
  });
  if (!s.found) return none("s2_pair_missing");

  const contexts = cleanContexts(s.contexts);
  const intents = new Set(s.intents.map((i) => i.toLowerCase()));

  const build = firstMatch(contexts, BUILD_PATTERNS);
  if (build) {
    return {
      relation: "builds_on",
      rule: "phrase_build",
      confidence: 0.8,
      evidence: build,
      contrast: false,
    };
  }
  const contrast = firstMatch(contexts, CONTRAST_PATTERNS);
  if (contrast) {
    return {
      relation: "compares_with",
      rule: "phrase_contrast",
      confidence: 0.7,
      evidence: contrast,
      contrast: true,
    };
  }
  const compare = firstMatch(contexts, COMPARE_PATTERNS);
  if (compare) {
    return {
      relation: "compares_with",
      rule: "phrase_compare",
      confidence: 0.75,
      evidence: compare,
      contrast: false,
    };
  }
  const resource = resourceMatch(contexts);
  if (resource) {
    return {
      relation: "uses_resource",
      rule: "phrase_resource",
      confidence: 0.7,
      evidence: resource,
      contrast: false,
    };
  }
  if (intents.has("methodology")) {
    return {
      relation: "builds_on",
      rule: "intent_methodology",
      confidence: 0.65,
      evidence: contexts[0]?.trim() ?? null,
      contrast: false,
    };
  }
  if (intents.has("result")) {
    return {
      relation: "compares_with",
      rule: "intent_result",
      confidence: 0.65,
      evidence: contexts[0]?.trim() ?? null,
      contrast: false,
    };
  }
  if (s.isInfluential === true) {
    return {
      relation: "builds_on",
      rule: "influential",
      confidence: 0.55,
      evidence: contexts[0]?.trim() ?? null,
      contrast: false,
    };
  }
  if (s.sharedAuthors === true) {
    return {
      relation: "builds_on",
      rule: "shared_authors",
      confidence: 0.5,
      evidence: null,
      contrast: false,
    };
  }
  if (intents.has("background")) {
    return {
      relation: "background",
      rule: "intent_background",
      confidence: 0.6,
      evidence: contexts[0]?.trim() ?? null,
      contrast: false,
    };
  }
  if (contexts.length > 0) {
    return {
      relation: "background",
      rule: "context_no_cue",
      confidence: 0.45,
      evidence: contexts[0]?.trim() ?? null,
      contrast: false,
    };
  }
  return none("s2_no_context");
}

// ---------------------------------------------------------------- v2

// v2 = v1 revised after the R2-9 hand check (docs/design/43 §4). v1's
// weak rules (S2 methodology intent alone, isInfluential alone, shared
// authors) and the comparison phrases on multi-citation sentences mostly
// fired on plain related-work mentions; v2 demotes them to `background`,
// requires a first-person subject for comparison/contrast phrases, treats
// survey citing papers as background-only, and checks resource use
// within one clause. v2 was validated on a separate hold-out sample.

const FIRST_PERSON = /\b(we|our|ours|this\s+(paper|work))\b/i;
const RESOURCE_CLAUSE: readonly RegExp[] = [
  /\b(use|uses|used|using|adopt|adopts|adopted|employ|employs|employed|utili[sz]e[sd]?|train(ed)?\s+on|evaluat\w*\s+(on|with)|pre-?trained\s+on|initiali[sz]ed\s+(with|from|by)|transfer\w*\s+\w+\s+to|regulari[sz]e\w*\s+\w+\s+with)\b[^.;:]{0,70}\b(datasets?|benchmarks?|corpus|corpora|code|codebase|implementation|library|toolkit|optimi[sz]er|framework|weights|splits?|initiali[sz]ation|smoothing|augmentation|regulari[sz]ation)\b/i,
  /\b(datasets?|benchmarks?|corpus|corpora|code|codebase|implementation|optimi[sz]er|framework|weights|splits?)\b[^.;:]{0,40}\b(is|are|was|were)\s+(used|adopted|employed)\b/i,
];
/** A results-table row flattened into a sentence: many decimal numbers. */
const TABLE_ROW = /(\d+\.\d+[^\d]+){4,}/;

function firstMatchWhere(
  contexts: readonly string[],
  patterns: readonly RegExp[],
  extra: (ctx: string) => boolean,
): string | null {
  for (const ctx of contexts) {
    if (patterns.some((p) => p.test(ctx)) && extra(ctx)) return ctx.trim();
  }
  return null;
}

/**
 * v2 rule set (recommended). Priority:
 *   0. S2 has no record of the pair -> cites_unspecified
 *   1. citing paper is a survey/review -> background
 *   2. build phrase -> builds_on
 *   3. resource verb + resource noun in one clause -> uses_resource
 *   4. first-person comparison / contrast phrase, or a results-table row -> compares_with
 *   5. S2 result intent -> compares_with
 *   6. S2 methodology intent AND isInfluential -> builds_on (weak)
 *   7. any context -> background; no context -> cites_unspecified
 */
export function classifyApiRelationV2(s: PairSignals): ApiClassification {
  const mk = (
    relation: ApiClassification["relation"],
    rule: string,
    confidence: number,
    evidence: string | null,
    contrast = false,
  ): ApiClassification => ({ relation, rule, confidence, evidence, contrast });
  if (!s.found) return mk("cites_unspecified", "s2_pair_missing", 0.3, null);
  const contexts = cleanContexts(s.contexts);
  const intents = new Set(s.intents.map((i) => i.toLowerCase()));
  const first = contexts[0]?.trim() ?? null;

  if (s.citingSurvey ?? isSurveyLikeTitle(s.citingTitle)) {
    return mk("background", "citing_survey", 0.8, first);
  }
  const build = firstMatch(contexts, BUILD_PATTERNS);
  if (build) return mk("builds_on", "phrase_build", 0.8, build);
  const resource = firstMatch(contexts, RESOURCE_CLAUSE);
  if (resource) return mk("uses_resource", "phrase_resource", 0.7, resource);
  const fp = (c: string) => FIRST_PERSON.test(c);
  const contrast = firstMatchWhere(contexts, CONTRAST_PATTERNS, fp);
  if (contrast) return mk("compares_with", "phrase_contrast", 0.7, contrast, true);
  const compare = firstMatchWhere(contexts, COMPARE_PATTERNS, fp);
  if (compare) return mk("compares_with", "phrase_compare", 0.75, compare);
  const table = contexts.find((c) => TABLE_ROW.test(c));
  if (table) return mk("compares_with", "table_row", 0.65, table.trim());
  if (intents.has("result")) return mk("compares_with", "intent_result", 0.6, first);
  if (intents.has("methodology") && s.isInfluential === true) {
    return mk("builds_on", "intent_methodology_influential", 0.5, first);
  }
  if (contexts.length > 0) return mk("background", "context_no_cue", 0.6, first);
  return mk("cites_unspecified", "s2_no_context", 0.3, null);
}

// ---------------------------------------------------------------- v3 (R2-16)

// v3 = v2 revised after the second review of the published lineages
// (ERROR_PATTERNS 2/3/4/7). Changes, all per context sentence:
//  - a sentence counts only when it is usable evidence (not a bibliography
//    line, not a bare marker list, >= 40 chars) and its cue can be about
//    the cited paper (`citedTarget.ts`): it names the cited paper (short
//    title, acronym, first-author "et al.", or the inferred reference
//    marker) or cites at most two works; a sentence citing three or more
//    works without singling out the cited one is background at most;
//  - a build cue needs a first-person subject ("our architecture is
//    adapted from Swin Transformer [28]", "we build on [16]"), so "Built
//    upon the success of ViT, many efforts…" or "a concurrent work [82]
//    proposed … based on [56]" do not make an extends edge; "adapted from
//    / built upon / based on / extends" is now recognised in the passive
//    too, and outranks the S2 intents (Swin -> Video Swin);
//  - negative cues: an experimental protocol ("we follow [30, 47] and
//    train … 80k iterations", "following [1], we use 4x3 views", "same
//    setting as"), "for (a) fair comparison", an ablation ("we also try …
//    in [11]") and comparison words (outperform / surpass / compared with)
//    make the sentence a comparison / resource use, never builds_on;
//  - a comparison cue counts without a first-person subject when the
//    sentence names the cited paper ("outperforming PVT-Small [34]");
//  - a contrast cue gives `contrast: true` only when the sentence targets
//    the cited paper unambiguously (named, or the only work it cites);
//  - the weak "methodology intent + influential" rule needs a sentence
//    that names / singles out the cited paper (R2-22: and gives background
//    only — intent + influential + a name is not a build claim);
//  - the evidence of every rule is the sentence that triggered it; the
//    intent / background rules quote the best sentence about the cited
//    paper (`pickQuote`) or none.

/** The citing paper as the subject of a build cue: we / our / us, a
 * sentence opening with "(In) this paper/work", or "this/the proposed
 * model/method/…". Not "this work" as an object ("Concurrent work extends
 * this work to …" is about other papers). */
const FIRST_PERSON_BUILD: readonly RegExp[] = [
  // R2-23: not inside a hyphenated word ("us-ing" from a PDF line break).
  /(?<![\w-])(we|our|ours|us)(?![\w-])/i,
  /^(in\s+)?this\s+(paper|work)\b/i,
  /\b(this|the\s+proposed)\s+(model|method|approach|architecture|design|framework)\b/i,
];

const ADAPT_PATTERNS: readonly RegExp[] = [
  /\b(is|are|was|were)\s+(largely\s+|mainly\s+|directly\s+|partly\s+)?(adapted|derived|built|extended|developed|modified)\s+(from|upon|on)\b/i,
  /\badapt(s|ed|ing)?\s+from\b/i,
  /\b(spatiotemporal\s+|temporal\s+)?adaptation\s+of\b/i,
  /\bbased\s+on\b/i,
  /\bextend(s|ed|ing)?\b/i,
  // R2-21: the citing method generalises the cited one ("… GCN [21] and
  // DCNN [3] on graphs as particular instances of our approach", "our
  // framework subsumes …"). Only "of OUR …": "our work is a particular
  // instance of MoNet" says the opposite and does not match.
  /\b(particular|special)\s+(instances?|cases?)\s+of\s+(our|the\s+proposed)\b/i,
  /\b(we|our\s+\w+)\s+(subsume|subsumes|generali[sz]e|generali[sz]es)\b/i,
  // R2-21: "we use the “mean” variant of GraphSAGE [16]" (quoted words
  // allowed between the verb and variant/version).
  /\b(we|our\s+\w+)\s+(use|uses|employ|employs|adopt|adopts)\s+(the\s+|a\s+)?([\w"“”'‘’-]+\s+){0,3}(variant|version)\s+of\b/i,
  // R2-22: "Motivated by the Swin Transformer's [19] success, we propose
  // Swin-Unet" (with the first-person subject `classifySentence` requires).
  /\bmotivated\s+by\s+(the\s+)?[^.;,]{0,40}\b(success|design|idea)\b/i,
  // R2-22: "Following [39], we place the MoEs on every other layer" (V-MoE
  // <- GShard). BUILD_PATTERNS' "follow(ing) [x]" is case-sensitive, so a
  // sentence-initial "Following [x], we …" never matched; protocol
  // sentences ("Following [1], we use 4x3 views") are caught first.
  /^\s*following\s+(\[\d|\(?[A-Z][\w-]+(\s+et\s+al\.?|\s*\[\d))[^,]{0,60},\s*(we|our)\b/i,
];

const PROTOCOL_PATTERNS: readonly RegExp[] = [
  /\bfollow(s|ed|ing)?\b[^.;]{0,80}\b(train(ing)?|schedul\w*|settings?|setup|protocols?|iterations?|epochs?|batch(\s+size)?|views?|crops?|evaluat\w*|learning\s+rate|lr|optimi[sz]\w*|augmentations?|hyper-?parameters?|recipes?|implementation\s+details?|inference|pre-?process\w*|splits?|metrics?|resolution|report\w*|results?|accuracy)\b/i,
  /\b(train(ing|ed)?|evaluat\w*|inference|schedul\w*|settings?|protocols?|test(ing|ed)?)\b[^.;]{0,60}\bfollow(s|ed|ing)?\b/i,
  /\b(same|identical|similar)\s+(training\s+|experimental\s+|evaluation\s+)?(settings?|setup|protocols?|configurations?|recipes?|hyper-?parameters?)\s+(as|to|with|of)\b/i,
  /\bmatching\s+the\s+[\w-]+\s+used\s+(by|in)\b/i,
  /\bresults?\s+(are|is|were)\s+(copied|taken|borrowed|reported)\s+from\b/i,
  // R2-22: copying a model size / configuration (Longformer: "a large (30
  // layers, 512 hidden size) model as in Child et al. (2019)").
  /\b(models?|sizes?|layers?|hidden|dimensions?|heads?|configurations?|depth|width)\b[^.;]{0,60}\bas\s+in\s+(\[|\(|[A-Z])/,
  // R2-22: taking the setup wholesale (Hash Layers: "We use the
  // architecture, data …, and hyperparameters directly from [10]").
  /\bhyper-?parameters?\b[^.;]{0,40}\b(directly\s+)?from\b/i,
  /\b(sampl\w*|subsampl\w*)\b[^.;]{0,80}\bfollow(s|ed|ing)?\b/i,
  // R2-23 (more contexts per pair surface more setup sentences):
  // copying an architecture for the experiments ("We use the same
  // architecture as Kipf & Welling (2017)"),
  /\b(same|identical)\s+([\w-]+\s+){0,2}(architectures?|models?|networks?|backbones?|configurations?)\s+(as|to)\b/i,
  // a per-dataset setup line ("PPI and Reddit: We use the mean pooling
  // architecture proposed by Hamilton et al."),
  /^[•·*\s-]*[A-Z][\w-]*(\s*(,|and|&)\s*[A-Z][\w-]*){0,4}\s*:\s*we\s+(use|adopt|employ)\b/i,
  // a training-recipe item adopted ("We adopt learning rate warmup [16]"),
  /\b(adopt\w*|use[sd]?|using|apply|applies|applied|employ\w*)\b[^.;]{0,40}\b(warm-?up|learning\s+rates?|lr\s+schedul\w*|epochs?|batch\s+sizes?|weight\s+decay|dropout|label[\s-]smoothing|data\s+augmentations?)\b/i,
  // following someone's analysis / measurement procedure ("we follow
  // Brown et al. (2020) and include all adjectives … manual labeling",
  // "we measure the runtime … following [20]"),
  /\bfollow(s|ed|ing)?\b[^.;]{0,120}\b(analys[ie]s|annotat\w*|label(l)?ing|measur\w*|runtime|latency|throughput)\b/i,
  /\b(analys[ie]s|annotat\w*|label(l)?ing|measur\w*|runtime|latency|throughput)\b[^.;]{0,120}\bfollow(s|ed|ing)?\b/i,
  // an analysis that starts from other models ("Based on … DeiT [69] and
  // Swin [44], we systematically analyze …"), a design merely similar to
  // others ("We use fewer blocks … similar to MobileNetV3 [26] and LeViT").
  /\bbased\s+on\b[^.;]{0,100},\s*we\s+(\w+\s+)?(analy[sz]e|study|investigate|evaluate|compare|measure|examine|benchmark)\b/i,
  /\bwe\s+use\b[^.;]{0,100}\bsimilar\s+to\b/i,
  // R2-24 (replaces a context-LLM downgrade, Hash Layers <- BASE Layers):
  // taking another work's experimental setup or code base for the
  // experiments ("we adopt the BASE Layer setup [10] and code base").
  /\b(adopt\w*|use[sd]?|using|reus\w*|borrow\w*)\b[^.;]{0,60}\b(set-?ups?|code\s*-?bases?|experimental\s+settings?)\b/i,
];
const FAIR_COMPARISON =
  /\b(for|to\s+make)\s+(a\s+)?fair(er)?\s+comparisons?\b|\bfair(ly)?\s+compar\w*/i;
const ABLATION_PATTERNS: readonly RegExp[] = [
  /\b(we|also)\s+(also\s+)?(try|tried|experiment(ed)?\s+with|test(ed)?|replace[ds]?)\b/i,
  /\bablat\w*/i,
];

/** Classification of one context sentence (null = no cue about the cited paper). */
interface SentenceCandidate {
  relation: ApiRelation;
  rule: string;
  confidence: number;
  contrast: boolean;
  sentence: string;
  target: SentenceTarget;
  /** R2-31: a targeted scope contrast that reads as a build-on
   * ({@link isScopeBuild}); resolved per pair. */
  scopeBuild?: boolean;
  /** #588 type 5: the scope sentence's object is what the while-clause
   * names ({@link scopeSharesObject}); without it the pair is not a build-on. */
  scopeShared?: boolean;
  /** #1123: a targeted contrast that states no difference of method from the
   * cited paper ({@link onlyEvaluationDataDiffers}, {@link onlyInabilityStated},
   * {@link onlyObservationDiffers}, {@link contrastPartyUncited}), or a
   * contrast with another, named work ({@link contrastNamesOtherWork}). */
  notMethod?: boolean;
}

const anyMatch = (patterns: readonly RegExp[], s: string) => patterns.some((p) => p.test(s));

/** R2-23: v3 contrast cues: v1/v2's plus "While X uses …, our … allows …"
 * (Shazeer et al. <- Eigen et al.) — a sentence-initial "while"/"whereas"
 * clause about the cited work answered by a first-person clause. A
 * concessive "While X has been successful, we …" also matches; the
 * contrast still needs the cited paper inside the "while" clause and a
 * single target (`cueTargetsCited`, `isStrongTarget`). */
const CONTRAST_PATTERNS_V3: readonly RegExp[] = [
  ...CONTRAST_PATTERNS,
  /^\s*(while|whereas)\b[^,;]{0,200},\s*(we|our)\b/i,
];

/** R2-31: the scope-contrast form of {@link CONTRAST_PATTERNS_V3} ("While
 * X …, our …"); group 1 = the first-person main clause. */
const WHILE_OUR = /^\s*(?:while|whereas)\b[^,;]{0,200},\s*((?:we|our)\b.*)$/i;
/** R2-31: the main clause presents the citing method as its own
 * application / version of what the cited work does ("our convolutional
 * application of the MoE allows …", Shazeer et al. <- Eigen et al.). */
const OWN_APPLICATION =
  /^our\s+(?:[\w-]+\s+){0,2}(?:application|use|usage|version|variant|instantiation|extension|generali[sz]ation|adaptation)\s+of\b/i;
/** R2-31: a replacement cue keeps a scope contrast a contrast. */
const REPLACE_CUE = /\binstead\s+of\b|\brather\s+than\b|\breplac(e|es|ed|ing)\b/i;

/** R2-40: the concessive “While X …, we / our …” contrast is about X only
 * when the cited paper is inside the while-clause (“While a common practice
 * involves SDEs, we adopt CPS [40]” does not contrast CPS). */
function whileClauseCites(sentence: string, id: CitedIdentity): boolean {
  const m = WHILE_OUR.exec(sentence);
  if (m === null) return false;
  const clause = sentence.slice(0, sentence.length - (m[1] ?? "").length);
  return spanMentionsCited(clause, sentence, id);
}

/** R2-31: a "While X …, our <own application> of …" sentence: the only
 * contrast cue is the concessive while/whereas (no unlike / in contrast /
 * differ from / as opposed to, no replacement), and the first-person main
 * clause applies the same thing the cited work uses. Such a sentence
 * states a difference of scope inside a shared approach — a build-on, not
 * a contrast — unless another sentence of the pair contrasts or compares
 * explicitly (decided per pair in {@link classifyApiRelationV3}). */
function isScopeBuild(sentence: string): boolean {
  if (anyMatch(CONTRAST_PATTERNS, sentence) || REPLACE_CUE.test(sentence)) return false;
  const m = WHILE_OUR.exec(sentence);
  return m !== null && OWN_APPLICATION.test(m[1] ?? "");
}

/** #588 type 5: function words ignored when comparing the object of “our
 * <application> of …” with the while-clause. */
const SCOPE_STOPWORDS = new Set([
  "a",
  "an",
  "the",
  "this",
  "that",
  "these",
  "those",
  "its",
  "their",
  "his",
  "her",
  "our",
  "we",
  "it",
  "of",
  "and",
  "or",
  "to",
  "in",
  "on",
  "for",
  "with",
  "at",
  "by",
  "from",
  "as",
  "is",
  "are",
  "was",
  "were",
  "be",
  "et",
  "al",
  "while",
  "whereas",
]);

/** Lower-case word stems (plural “s” / “es” dropped; hyphenated words stay whole). */
function scopeStems(text: string): string[] {
  return (
    foldText(text)
      .toLowerCase()
      .match(/[a-z0-9]+(?:-[a-z0-9]+)*/g) ?? []
  )
    .filter((w) => !SCOPE_STOPWORDS.has(w))
    .map((w) =>
      /(?:ss|x|ch|sh)es$/.test(w)
        ? w.slice(0, -2)
        : w.length > 3 && w.endsWith("s") && !w.endsWith("ss")
          ? w.slice(0, -1)
          : w,
    );
}

/** #588 type 5 (design 41 R2-31 narrowed): the scope build-on reads only
 * when “our <application> of <object>” applies the SAME thing the
 * while-clause says the cited work uses — one of the first three content
 * words of the object shares a stem with the while-clause (Shazeer et al. <-
 * Eigen et al.: “uses two stacked MoEs … our convolutional application of
 * the MoE”). “While X uses sinusoidal encodings, our use of rotary
 * embeddings …” contrasts two different things and is not a build-on. */
function scopeSharesObject(sentence: string): boolean {
  const m = WHILE_OUR.exec(sentence);
  if (m === null) return false;
  const main = m[1] ?? "";
  const clause = sentence.slice(0, sentence.length - main.length);
  const own = OWN_APPLICATION.exec(main);
  if (own === null) return false;
  const object = scopeStems(main.slice(own[0].length)).slice(0, 3);
  const inClause = new Set(scopeStems(clause));
  return object.some((w) => inClause.has(w));
}

/** R2-23: v3's first-person test; not inside a hyphenated word ("us-ing"). */
const FIRST_PERSON_V3 = /(?<![\w-])(we|our|ours|this\s+(paper|work))(?![\w-])/i;

/** R2-23: the R2-21 generalisation cue names the cited paper BEFORE the
 * cue ("GCN [26] … as particular instances of our approach"). */
const INSTANCE_OF_OURS =
  /\b(particular|special)\s+(instances?|cases?)\s+of\s+(our|the\s+proposed)\b/i;

/** R2-23: the citing paper proposing its own method as a baseline. */
const OWN_BASELINE =
  /\b(?:we|this\s+(?:paper|work))\s+(?:propose|present|introduce|establish)s?\s+(?:an?\s+)?(?:[\w-]+\s+){0,2}baselines?\b/gi;

// ---------------------------------------------------------------- R2-40 strong cues only

// R2-40 (design 41 D-R2-40): a rule-based build-on (`extends`) needs a
// STRONG cue that governs the cited paper — build on / upon, built on top
// of, extend X, extension / variant / version / adaptation / modification /
// instantiation / application of X, adapted / derived from X, generalise /
// subsume X, improve upon X, “X as a particular instance of ours”, “our
// modified X”. A weak adoption cue (adopt / use / employ / leverage /
// utilise / borrow / reuse, follow(ing), based on, inspired by, motivated
// by) never yields builds_on any more: on CVPR 2025 / ICLR 2025 (and before
// that ICML / NeurIPS 2025) most weak-cue `extends` were usage of an
// encoder, a head, a loss, a setting or a released model, and patching
// field by field did not converge (R2-38, R2-39). Such a sentence becomes
// `uses_resource` (rule `phrase_usage`, baseline_only).
// On top of a strong cue, R2-38's usage objects and R2-39's cue-target
// attribution still apply (`usageReason`, `citedTarget.ts::cueGovernor`):
// “built on top of the X library”, “these extended experiments”, “builds
// upon a pre-trained LLM model [53]”, “build on recent studies (A; B)”,
// “build upon … backbones studied on ImageNet” (a dataset paper) are usage.

/** Strong (methodological) build cues: they keep builds_on unless their
 * own object is a resource. */
const STRONG_BUILD_CUES: readonly RegExp[] = [
  /\bbuil(?:d|ds|t|ding)\s+(?:up)?on\b/i,
  /\bbuil(?:d|ds|t|ding)\s+on\s+top\s+of\b/i,
  /\bextend(?:s|ed|ing)?\b/i,
  /\bextension\s+of\b/i,
  // R2-40: the bare noun “generalization” is a capability, not a cue.
  /\bgenerali[sz](?:e|es|ed|ing)\b/i,
  /\bgenerali[sz]ation\s+of\b/i,
  /\bsubsume[sd]?\b/i,
  /\bimprov(?:e|es|ed|ing)\s+(?:up)?on\b/i,
  // R2-40: not before a gerund (“with the key modification of adopting a
  // DPT head [37]”).
  /\b(?:variant|version|adaptation|modification|instantiation|application)\s+of\b(?!\s+\w+ing\b)/i,
  /\b(?:adapted|derived)\s+from\b/i,
  /\badapt(?:s|ing)?\s+from\b/i,
  /\b(?:particular|special)\s+(?:instances?|cases?)\s+of\s+(?:our|the\s+proposed)\b/i,
];

/** Weak adoption cues: they make a sentence about the cited paper usage
 * (`phrase_usage`), never a build-on. */
const WEAK_BUILD_CUES: readonly RegExp[] = [
  /\b(?:we|our\s+\w+)\s+(?:also\s+)?(?:adopt|adopts|borrow|borrows|reuse|reuses|use|uses|employ|employs|leverage|leverages|utili[sz]e|utili[sz]es|modify|modifies|adapt|adapts)\b/i,
  /\bfollow(?:s|ed|ing)?\b/i,
  /\bbased\s+on\b/i,
  /\binspired\s+by\b/i,
  /\bmotivated\s+by\b/i,
];

/** Nouns of things a paper uses rather than builds on: evaluation assets,
 * protocols, metrics, code and tools, prompts and judges, configurations. */
const USAGE_NOUN = new RegExp(
  "\\b(?:" +
    [
      "benchmarks?",
      "datasets?",
      "data\\s+sets?",
      "databases?",
      "corpus",
      "corpora",
      "suites?",
      "testbeds?",
      "environments?",
      "simulators?",
      "gyms?",
      "tasks?",
      "metrics?",
      "macro-?f1",
      "micro-?f1",
      "f1",
      "bleu(?:-\\d)?",
      "rouge(?:-\\w+)?",
      "accuracy",
      "scores?",
      "scoring",
      "calculations?",
      "evaluations?",
      "protocols?",
      "set-?ups?",
      "settings?",
      "configurations?",
      "configs?",
      "hyper-?parameters?",
      "experiments?",
      "annotations?",
      "labels?",
      "label(?:l)?ing",
      "difficulty",
      "levels",
      "toolkits?",
      "toolbox(?:es)?",
      "librar(?:y|ies)",
      "code\\s*-?bases?",
      "code",
      "implementations?",
      "packages?",
      "repositor(?:y|ies)",
      "apis?",
      "prompts?",
      "prompting",
      "templates?",
      "formats?",
      "judges?",
      "rubrics?",
      "splits?",
      "checkpoints?",
      "weights",
      "tokeni[sz]ers?",
      "probing",
      "probes?",
      // R2-39: what an analysis / training recipe takes over ("Our analyses
      // are based on …", "inspired by analogous practices in …", "we reuse
      // their training data").
      "analys[ie]s",
      "practices?",
      "recipes?",
      // R2-55: “we build on the notations of DPO”: shared notation, not the method.
      "notations?",
      "terminology",
      "(?:training|evaluation|test|pre-?training|fine-?tuning|rl)\\s+data",
    ].join("|") +
    ")\\b",
  "i",
);

/** A cited work introduced as a resource in an apposition right after its
 * marker: "Embench [54], a benchmark designed for …", "V-IRL (Yang et al.,
 * 2024a), a real-world navigation task". */
const APPOSITIVE_RESOURCE =
  /[\])]\s*,\s*(?:a|an|the)\s+(?:[\w-]+\s+){0,4}(?:benchmarks?|datasets?|tasks?|environments?|suites?|testbeds?|simulators?|toolkits?|librar(?:y|ies)|metrics?|corpus)\b/i;

/** R2-42: a sentence introducing a new evaluation resource as an extended
 * version of an existing one (the “extended version of” cue is about data). */
const INTRODUCED_RESOURCE =
  /\bwe\s+(?:introduce|construct|curate|create|collect|present|release|propose)\s+[^,.;]{1,60},\s+an?\s+(?:extended|augmented|enriched|enhanced|new|revised)?\s*(?:version|variant|extension|split|subset)\s+of\b[^.]{0,120}\b(?:evaluation|benchmark|dataset|annotations?|split)\b|\b(?:evaluation|benchmark|dataset)\b[^.]{0,80}\bwe\s+(?:introduce|construct|curate|create|collect|present|release)\s+[^,.;]{1,60},\s+an?\s+(?:extended|augmented|enriched|enhanced|new|revised)?\s*(?:version|variant|extension|split|subset)\s+of\b/i;

/** R2-46: the sentence says what the experiments were run on / with. */
const EXPERIMENT_TOOL =
  /\b(?:experiments?|evaluations?|results?)\s+(?:were|are|was|is)\s+(?:all\s+)?(?:conducted|performed|carried\s+out|run|implemented)\s+(?:using|with|on|based\s+on)\b|\b(?:we|I)\s+(?:conduct|perform|run|carry\s+out)\s+(?:all\s+|our\s+(?:main\s+)?)?(?:experiments?|evaluations?)\s+(?:using|with|on|based\s+on)\b|\bthe\s+(?:model|backbone|network|architecture)\s+(?:we|that\s+we)\s+(?:ex-?periment|evaluate|use|employ)\s+with\b|\bconduct\s+(?:our\s+)?experiments?\s+based\s+on\b|\b(?:we|I)\s+(?:use|employ|adopt|utili[sz]e)\s+[^,.;]{1,60}\s+as\s+(?:our|the)\s+(?:backbone|base|baseline|base\s+model|backbone\s+model|model)\b/i;

/** #505: a backbone the citing paper chooses (“we choose NeRF++ (…), a
 * variant of NeRF, as the StyleNeRF backbone”) is a tool, like R2-46's. */
const CHOSEN_BACKBONE =
  /\b(?:we|I)\s+(?:choose|chose|select|selected|pick|picked)\s+[^.;]{1,80}?\s+as\s+(?:our|the)\s+(?:[\w-]+\s+){0,2}?(?:backbone|base\s+model|backbone\s+model|base\s+network|base\s+architecture)\b/i;

/** A first-person extension/build verb (“we extend … with”) keeps a sentence a build-on. */
const FIRST_PERSON_EXTEND =
  /\b(?:we|our\s+(?:method|model|approach|work|framework))\s+(?:\w+\s+){0,2}(?:extend|extends|build|builds|generali[sz]e|generali[sz]es|improve|improves)\b/i;

/** R2-42: “Different from the above baselines, X is …”: a contrast between
 * baselines in a baseline list, not between the citing paper and X. */
const BASELINE_LIST_CONTRAST =
  /\b(?:different\s+from|unlike|in\s+contrast\s+to|compared\s+to)\s+(?:all\s+)?the\s+(?:above|other|previous|preceding|aforementioned|remaining)\s+(?:baselines?|methods?|approaches|models?)\b/i;

/** #455: “While baselines like A-Mem and MemoryOS exhibit performance
 * fluctuations …, our framework maintains a stable advantage”: a contrast
 * about measured results with a baseline list, not about the method. */
const RESULT_CONTRAST = /\b(?:while|whereas)\s+(?:the\s+)?base-?lines?\b/i;

/** #586: “a variant of the T5 encoder-decoder model”: a variant of a named model. */
const VARIANT_OF_NAMED_MODEL =
  /\b(?:[Vv]ariant|[Vv]ersion|[Aa]daptation)\s+of\s+(?:the\s+)?[A-Z][\w-]*(?:\s+[\w-]+){0,2}?\s+(?:model|architecture|network)\b/;

/** #586: “While we confirm Sanh et al.'s finding that …, we also find …”: the
 * citing paper agrees with the cited finding; “while” is not a contrast. */
const CONFIRM_WHILE =
  /\b(?:while|whereas|although)\s+we\s+(?:also\s+|can\s+)?(?:confirm|replicate|reproduce|corroborate|verify|agree|echo|support)\b/i;

/** #586: “While previous works like MaPLe have shown the best results with 9
 * prompt layers, we observe … all 12 layers”: two values of one setting
 * (layers, tokens, epochs, …) are a hyper-parameter comparison, not a
 * different method. */
function comparesSettingValues(sentence: string): boolean {
  const byUnit = new Map<string, Set<string>>();
  for (const m of sentence.matchAll(
    /\b(\d+)\s+(?:[\w-]+\s+){0,2}?(layers?|tokens?|epochs?|steps?|shots?|heads?|blocks?|iterations?)\b/gi,
  )) {
    const unit = (m[2] ?? "").toLowerCase().replace(/s$/, "");
    const set = byUnit.get(unit) ?? new Set<string>();
    set.add(m[1] ?? "");
    byUnit.set(unit, set);
  }
  return [...byUnit.values()].some((set) => set.size >= 2);
}

/** #588 type 2: “We also show a diagonal variant of S4-LegS called S4D-Inv
 * introduced in (Gu et al., 2022b) …, but is still worse”: the citing paper
 * shows / compares / evaluates an EXISTING variant (text right before the
 * cue) — an experimental baseline. Not “we use / employ the … variant of X”:
 * R2-21 keeps that a build cue (DiffPool ← GraphSAGE, audited). */
const USING_EXISTING_VARIANT =
  /\b(?:we|I)\s+(?:also\s+|then\s+|first\s+|further\s+)?(?:consider|considers|considered|show|shows|showed|evaluate|evaluates|evaluated|test|tests|tested|compare|compares|compared|include|includes|included|report|reports|reported|benchmark|benchmarked)\s+(?:the|a|an|one|two|three|several|both)\s+(?:[^\s,;.]+\s+){0,3}$/i;
/** #588 type 2: an adjective that makes the variant the citing paper's own change. */
const OWN_CHANGE_ADJ =
  /\b(?:modified|customi[sz]ed|adapted|improved|enhanced|extended|refined|new|novel|own|proposed|simplified|generali[sz]ed)\s+(?:[^\s,;.]+\s+){0,2}$/i;
/** #588 type 2: “the extended S6 layer used by Mamba”: “extended” is an
 * adjective describing a component of another work (text after the cue). */
const DESCRIBED_EXTENDED =
  /^\s+(?:[\w-]+\s+){1,3}(?:used|introduced|proposed|presented|described)\s+(?:by|in)\b/i;
/** #588 type 6: “a generalization of NeRFs [25] and similar methods [23]”:
 * the cited paper is one member of a class the citing method generalises. */
const CLASS_GENERALIZATION =
  /\bgenerali[sz]ation\s+of\s+[^.;,]{0,60}?\band\s+(?:other\s+)?(?:similar|related|other)\s+(?:methods|works|approaches|models|representations)\b(?:\s*\[[\d,\s–-]+\])?/i;
/** #588 type 3: the contrast is about an experimental setting (“differs from
 * Liu et al. (2021)'s tuned setting”), not about the method. */
const SETTING_CONTRAST =
  /\b(?:differs?\s+from|different\s+from|unlike|in\s+contrast\s+to|as\s+opposed\s+to)\s+[^.;,]{0,60}?(?:'s|’s)\s+(?:[\w-]+\s+)?(?:settings?|set-?ups?|configurations?|protocols?)\b/i;
/** #710: a training-schedule / hyperparameter noun is the SUBJECT of the
 * contrast (“this schedule slightly differs from (Kim et al., 2016)”, “our
 * learning rate schedule differs from …”). Only a determiner + up to two
 * modifiers before the setting noun, and at most a short prepositional phrase
 * between it and the verb (“the learning rate in our experiments differs
 * from”), so “our schedule-free method differs from …” is not caught.
 * Temperature, weight decay and warm-up are NOT setting nouns here: in KD and
 * optimizer work they are often the method itself (“our adaptive temperature
 * differs from Hinton et al.”, “we decouple weight decay”). Groups 1-2
 * (determiner, modifiers) feed `DESIGN_MODIFIER_710`. */
const SETTING_SUBJECT_CONTRAST =
  /\b(this|that|these|the|our|its|their)\s+((?:[\w-]+\s+){0,2}?)(?:schedules?|learning[\s-]rates?|hyper-?parameters?(?:\s+(?:settings?|values?|choices?))?|batch[\s-]sizes?|(?:training|experimental|optimi[sz]ation|hyper-?parameter)\s+(?:settings?|set-?ups?|configurations?|recipes?)|number\s+of\s+(?:training\s+)?(?:epochs|steps|iterations))\s+(?:(?:in|of|for|used\s+(?:in|by|for)|we\s+(?:use|used|adopt|adopted))\s+(?:[\w-]+\s+){0,3}?)?(?:(?:slightly|somewhat|also|thus|therefore)\s+)?(?:differs?|deviates?|(?:is|are)\s+(?:slightly\s+|somewhat\s+)?different)\s+from\b/i;
/** #710: the contrast is about where a hyperparameter is optimal (“unlike
 * DKD, where optimal performance is achieved at α = 1 [50], RLD generally
 * prefers larger α values”), not about the method. */
const HYPERPARAM_OPTIMUM_CONTRAST =
  /\b(?:unlike|in\s+contrast\s+to|as\s+opposed\s+to|different\s+from)\b[^.;]{0,80}?\b(?:where|whose|for\s+which|in\s+which|which)\b[^.;]{0,40}?\b(?:optimal|best|peak)\b[^.;]{0,40}?\b(?:achieved|obtained|reached|attained|found|observed)\s+(?:at|with|when|for)\s+[^\s,;.=]{1,10}\s*=\s*\d/i;
/** #710: a method noun says the difference IS about the method (“… because
 * we propose a new curriculum-based distillation method”, “… our approach
 * removes the balancing weight”): the two #710 setting rules do not apply. */
const METHOD_NOUN_710 =
  /\b(?:methods?|approach(?:es)?|loss(?:es)?|architectures?|algorithms?|frameworks?|objectives?|formulations?|mechanisms?|techniques?|(?<!\bfor\s+(?:the|our|a|each)\s+(?:teacher|student)[\s-])models?|networks?|strateg(?:y|ies)|schemes?|designs?|paradigms?)\b/i;
/** #710: a design modifier on the setting noun makes it the method (“our
 * learnable / adaptive / curriculum schedule”, “the proposed learning
 * rate”): `SETTING_SUBJECT_CONTRAST` does not apply. */
const DESIGN_MODIFIER_710 =
  /\b(?:learnable|adaptive|dynamic|curriculum|instance-wise|predicted|proposed)\b|^our\s+new\b/i;
/** #710: optimizer / schedule-design cues (“the learning rate of our optimizer
 * … adapts per layer”, “we decouple it”, “which restarts the learning rate”)
 * say the setting IS the contribution: neither #710 rule applies. */
const SETTING_DESIGN_CUE_710 =
  /\b(?:optimi[sz]ers?|decoupl\w*|propos\w*|adapt\w*|anneal\w*|restart\w*)\b/i;

/** #710: a setting difference (not a method contrast), see the rules above. */
function settingDifference710(flat: string): boolean {
  if (METHOD_NOUN_710.test(flat) || SETTING_DESIGN_CUE_710.test(flat)) return false;
  const subj = SETTING_SUBJECT_CONTRAST.exec(flat);
  if (subj && !DESIGN_MODIFIER_710.test(`${subj[1]} ${subj[2]}`)) return true;
  return HYPERPARAM_OPTIMUM_CONTRAST.test(flat);
}

/** #588 type 3: the citing method admits it needs MORE data (“our method
 * requires more training data”): a data-requirement comparison. */
const DATA_REQUIREMENT =
  /\b(?:our\s+(?:[\w-]+\s+)?(?:method|model|approach|framework|system)|we)\s+(?:still\s+|also\s+)?(?:requires?|needs?)\s+(?:much\s+|significantly\s+|considerably\s+)?(?:more|additional)\s+(?:[\w-]+\s+){0,2}?(?:data|supervision|annotations?|labels?|views?|images?|samples?|examples?|inputs?)\b/i;
/** #588 type 3: the contrast is about what is visualised (“Unlike NeRF that
 * visualizes the expected ray termination distance, we use the median”). */
const VISUAL_CONTRAST =
  /\b(?:unlike|in\s+contrast\s+to|as\s+opposed\s+to|different\s+from)\b[^.;]{0,80}?\bvisuali[sz](?:e|es|ed|ing|ations?)\b/i;
/** #588 (D8:A, R2-73c): the difference is in how evaluation results are
 * REPORTED (“We use the non-normalized HellaSwag evaluation results …, which
 * differs from those in [9]”): a comparison of reported numbers, not of the
 * method. Kept narrow so method contrasts about scores, metrics or how
 * something is computed stay strong (Opus review of #664):
 * (a) a RESULT / NUMBER noun (results, numbers, accuracy, values — never bare
 *     scores or metrics) … differ(s) / different from those / the ones / the
 *     results (numbers, values) REPORTED in|by, or in [n];
 * (b) differ(s) / different from X in how (the) results / numbers are
 *     reported / evaluated / measured (not computed / calculated), or
 *     because of / due to the evaluation / reporting protocol / convention
 *     (not a bare “in the evaluation setup”). */
const REPORTING_CONTRAST =
  /\b(?:results?|numbers?|accurac(?:y|ies)|values?)\b[^.;]{0,60}?\b(?:differs?|different)\s+from\s+(?:those|the\s+ones|the\s+(?:results?|numbers?|values?))\s+(?:reported\s+(?:in|by)\b|in\s*\[\d)|\b(?:differs?|different)\s+from\b[^.;]{0,80}?\b(?:in\s+how\s+(?:the\s+)?(?:results?|numbers?)\s+(?:are|were|is|was)\s+(?:reported|measured|evaluated)\b|(?:because\s+of|due\s+to)\s+(?:the|its|their|our)\s+(?:evaluation|reporting)\s+(?:protocols?|conventions?)\b)/i;
/** #588 type 4: the main clause adopts something the cited paper introduced
 * (“our Omni Mamba leverages the selection mechanism introduced in Mamba”). */
const ADOPTED_FROM =
  /\b(?:leverages?|leveraged|leveraging|adopts?|adopted|adopting|employs?|employed|employing|utili[sz]es?|utili[sz]ed|utili[sz]ing|inherits?|inherited|borrows?|borrowed|uses?|used|using)\b[^.;]{0,80}?\b(?:introduced|proposed|presented|developed)\s+(?:in|by)\b/i;
const CONTRAST_OPENER =
  /\b(?:in\s+contrast\s+(?:to|with)|unlike|as\s+opposed\s+to|different\s+from)\b/i;

/** #1123: things a paper is evaluated on. Not “training data”: that can be
 * the method itself. Nor a bare “split”: it can be a part of the network
 * (“our channel split”), so it needs a data word right before it. */
const EVALUATION_ASSET =
  "(?:data\\s?sets?|benchmarks?|corpus|corpora|(?:(?:data(?:\\s?set)?|train(?:ing)?|test|val(?:idation)?|dev(?:elopment)?|evaluation)[\\s/-]+)+splits?|(?:test|validation|evaluation|development|dev)\\s+(?:sets?|data|protocols?|metrics?))";
/** #1123: “the freebase part of our data set is built by ourselves, different
 * from the ones in X”: the evaluation asset is the subject of the contrast,
 * and what it differs from is another asset. */
const EVALUATION_ASSET_DIFFERS = new RegExp(
  `\\b(?:our|the|this|these)\\s+(?:[\\w-]+\\s+){0,3}?${EVALUATION_ASSET}(?:\\s+(?:we\\s+use|used\\s+here))?` +
    "(?:,|\\s+(?:is|are|was|were)\\b(?:[^.;:,]{0,40},)?)?\\s+(?:(?:slightly|somewhat|also|thus|therefore)\\s+)?" +
    `(?:differs?|different)\\s+from\\s+(?:the\\s+ones?|those|that|the\\s+(?:[\\w-]+\\s+){0,2}?${EVALUATION_ASSET})\\b`,
  "i",
);
/** #1123: “the evaluation results cannot be compared directly”, “we cannot
 * compare our results”. */
const NOT_COMPARABLE =
  /\b(?:(?:cannot|can\s+not|could\s+not|should\s+not)\s+(?:be\s+)?(?:directly\s+|fairly\s+)?compared?|not\s+(?:be\s+)?(?:directly\s+|strictly\s+)?(?:comparable|compared))\b/i;
/** #1123: where another clause may begin. */
const CLAUSE_BREAK =
  /[,;:]|\.\s+(?=\S)|\b(?:and|so|as|because|since|in\s+that|by\s+(?=\w+ing\b))\b/i;
/** #1123: words that say, or may say, that something else differs too. */
const OTHER_DIFFERENCE = /\b(?:while|whereas|instead|rather|but|however|moreover|also)\b/i;

/**
 * #1123: the only difference the sentence states is the data set, benchmark or
 * evaluation condition (TransR ← TransH: “Since the freebase part of our data
 * set is built by ourselves, different from the ones in (Wang et al. 2014), the
 * evaluation results cannot be compared directly …”). Not when the sentence
 * says more: a method noun, a second contrast, a first-person clause, or any
 * further clause, before or after, that is not itself about the results being
 * incomparable (“… in that entities are projected, so the results are not
 * comparable”).
 */
function onlyEvaluationDataDiffers(flat: string): boolean {
  const text = flat.replace(/\([^()]*\)|\[[^[\]]*\]/g, " ");
  const m = EVALUATION_ASSET_DIFFERS.exec(text);
  if (m === null || METHOD_NOUN_710.test(text)) return false;
  const rest = text.slice(m.index + m[0].length);
  const others = `${text.slice(0, m.index)} ${rest.replace(/\bwe\s+(?=(?:cannot|can\s+not|could\s+not)\b)/gi, " ")}`;
  if (anyMatch(CONTRAST_PATTERNS, others) || OTHER_DIFFERENCE.test(others)) return false;
  if (/\bwe\b/i.test(others)) return false;
  // A connective that opens the sentence (“Since the … of our data set …”) is
  // not a clause of its own; the first piece of `rest` ends the object.
  const before = text.slice(0, m.index).split(CLAUSE_BREAK).slice(0, -1);
  const after = rest.split(CLAUSE_BREAK).slice(1);
  return [...before, ...after].every((c) => !/\p{L}/u.test(c) || NOT_COMPARABLE.test(c));
}

/** #1123: “While we do not have the computational resources … to run the full
 * experiment from X, we believe that this is a promising result”: group 1 =
 * what the authors could not do, group 2 = the main clause. */
const WHILE_UNABLE =
  /^\s*(?:while|whereas)\s+we\s+(?:(?:do|did)\s+not\s+have|lack(?:ed)?|cannot|can\s+not|could\s+not|(?:are|were)\s+(?:unable|not\s+able)\s+to)\b([^,;]{0,200}),\s*(we\b.*)$/i;
const RUN_AN_EXPERIMENT =
  /\b(?:run|re-?run|reproduce|replicate|repeat|perform|conduct|carry\s+out)\s+(?:[\w-]+\s+){0,4}?(?:experiments?|evaluations?|stud(?:y|ies)|results?)\b/i;
/** #1123: the main clause only says what the authors think of their results
 * (“this is a promising result”, “our first findings”). */
const OPINION_ON_RESULTS =
  /^we\s+(?:still\s+|nevertheless\s+)?(?:believe|think|expect|hope)\s+(?:that\s+)?(?:this|these|our|the)\s+(?:(?:is|are)\s+)?(?:(?:a|an|the|our)\s+)?(?:(?!(?:gives?|yields?|achieves?|produces?|gets?|reaches|improves?|has|have)\b)[\w-]+\s+){0,2}?(?:results?|findings?|experiments?|evaluations?|evidence|conclusions?)\b/i;
/** #1123: what follows is what the results say, which can be about the method
 * (“… this result shows that sharing weights is enough”). */
const RESULTS_SAY =
  /\b(?:show(?:s|n|ed|ing)?|suggest\w*|indicat\w*|demonstrat\w*|prov(?:e|es|ed|ing)|confirm\w*|reveal\w*|impl(?:y|ies|ied|ying)|support\w*|means?|establish\w*|illustrat\w*|highlight\w*|validat\w*|favou?r\w*|justif\w*|that|due\s+to|because|by\s+\w+ing)\b/i;

/**
 * #1123: the sentence states only that the authors could not run an experiment
 * of the cited paper, and what they think of their own results. No difference
 * of method is stated.
 */
function onlyInabilityStated(flat: string): boolean {
  const m = WHILE_UNABLE.exec(flat);
  if (m === null || !RUN_AN_EXPERIMENT.test(m[1] ?? "")) return false;
  const main = m[2] ?? "";
  const opinion = OPINION_ON_RESULTS.exec(main);
  if (opinion === null || anyMatch(CONTRAST_PATTERNS, flat) || REPLACE_CUE.test(flat)) return false;
  const rest = main.slice(opinion[0].length);
  return !/\b(?:we|our|ours)\b/i.test(rest) && !RESULTS_SAY.test(rest);
}

/** Index of the first comma outside brackets, or -1. */
function topLevelComma(text: string): number {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "(" || ch === "[") depth += 1;
    else if ((ch === ")" || ch === "]") && depth > 0) depth -= 1;
    else if (ch === "," && depth === 0) return i;
  }
  return -1;
}

/**
 * #588 type 4: “In contrast to previous LTI SSMs, our Omni Mamba leverages
 * the selection mechanism introduced in Mamba [27]”: the contrast phrase
 * (cue up to its comma) does not refer to the cited paper, and the
 * first-person main clause ADOPTS what the cited paper introduced. The
 * cited paper is on the agreeing side, so this is not a contrast with it.
 */
function contrastAimedElsewhere(sentence: string, id: CitedIdentity): boolean {
  const m = CONTRAST_OPENER.exec(sentence);
  if (m === null) return false;
  const rest = sentence.slice(m.index);
  const comma = topLevelComma(rest);
  if (comma < 0) return false;
  if (spanMentionsCited(rest.slice(0, comma), sentence, id)) return false;
  const main = rest.slice(comma + 1).trim();
  if (!/^(?:we|our)\b/i.test(main)) return false;
  const a = ADOPTED_FROM.exec(main);
  if (a === null) return false;
  const after = main.slice(a.index + a[0].length, a.index + a[0].length + 60);
  return spanMentionsCited(after, sentence, id);
}

/** #1123: “<cue> <party>, we / our …”, the parts of a sentence whose only
 * contrast cue opens a clause; `null` for any other sentence. `main` runs to
 * the end of its clause, `rest` to the end of the text. */
function openedContrast(
  flat: string,
): { before: string; party: string; main: string; rest: string } | null {
  const cues = CONTRAST_PATTERNS.flatMap((p) => [...flat.matchAll(new RegExp(p.source, "gi"))]);
  const m = CONTRAST_OPENER.exec(flat);
  if (m === null || cues.length !== 1) return null;
  const before = flat.slice(0, m.index);
  if (!/(?:^|[.;:]\s)[^\p{L}]*(?:\p{L}+,\s+)?$/u.test(before)) return null;
  const tail = flat.slice(m.index + m[0].length);
  const comma = topLevelComma(tail);
  if (comma < 0) return null;
  const rest = tail.slice(comma + 1).trim();
  if (!/^(?:we|our)\b/i.test(rest)) return null;
  const stop = rest.search(/[.;](?:\s|$)/);
  return {
    before,
    party: tail.slice(0, comma),
    main: stop >= 0 ? rest.slice(0, stop) : rest,
    rest,
  };
}

/** #1123: a described kind of work, in the plural (“self-rewarding methods
 * that …”). Not other works in general or works the text already spoke of
 * (“previous works”, “such clipping methods”): the cited paper can be one. */
const KIND_OF_WORK =
  /^\s*(?:(?!(?:the|all|most|many|some|several|such|previous|prior|existing|earlier|related|past|recent|other|current|traditional|conventional|standard|common|typical|vanilla|original|classic(?:al)?)\b)[\w-]+\s+){1,4}?(?:methods|approaches|works|techniques|algorithms|frameworks|strategies)\b/i;
/** #1123: a part the citing method takes, with its citation right after it:
 * “from the clip-high trick (Yu et al., 2025)”. The noun has to be a part of a
 * method: “from the feature map [12]” does not say what [12] is cited for. */
const TAKEN_PART =
  /\b(?:from|using|via|following|adopt\w*|borrow\w*|tak(?:e|es|ing))\s+the\s+(?:[\w-]+\s+){0,4}?(?:tricks?|techniques?|mechanisms?|modules?|schemes?|strateg(?:y|ies)|loss(?:es)?|objectives?|regulari[sz](?:er|ation)|bonus|optimi[sz]er|algorithms?|procedure|recipe|formulation|parameteri[sz]ation)\s*(?:\([^()]*\)|\[[^\][]*\])/gi;
/** #1123: the main clause says what is not done, done instead, changed or
 * compared: that can be the cited work's way. */
const NOT_THE_CITED_WAY =
  /n['’]t\b|\b(?:not|no|never|neither|nor|none|cannot|without|instead|rather|than|while|whereas|but|however|although|though|despite|yet|replac\w*|avoid\w*|remov\w*|drop\w*|discard\w*|eliminat\w*|omit\w*|skip\w*|abandon\w*|bypass\w*|circumvent\w*|forgo\w*|relax\w*|simplif\w*|reduc\w*|modif\w*|chang\w*|improv\w*|overcom\w*|address\w*|differ\w*|contrast\w*|contrary|compar\w*|outperform\w*|free\s+(?:from|of)|depart(?:s|ed|ing|ures?)?|away\s+from|(?<!standard\s)deviat\w*|dispens\w*\s+with|do(?:es|ing)?\s+away)\b/i;

/**
 * #1123 (RLPR ← DAPO): “In contrast to self-rewarding methods …, our approach
 * builds …, yielding … from the clip-high trick (Yu et al., 2025)”. The party
 * of the contrast is a described kind of work without a citation
 * ({@link KIND_OF_WORK}); the cited paper is the source of a part the citing
 * method takes ({@link TAKEN_PART}). Both have to be said: authors often cite
 * the contrasted work at the end of the sentence (“In contrast to two-stage
 * detectors, our network predicts all boxes in a single pass [3]”). Stays a
 * contrast when the party may be the cited work all the same (a name, a word
 * of its title, or its title is unknown), and when the main clause says what
 * is not done or done differently (“… instead of using the clip-high trick”).
 */
function contrastPartyUncited(flat: string, id: CitedIdentity): boolean {
  const p = openedContrast(flat);
  if (p === null || !id.title) return false;
  if (citationTargetCount(p.before) > 0 || spanMentionsCited(p.before, flat, id)) return false;
  if (citationTargetCount(p.party) > 0 || spanMentionsCited(p.party, flat, id)) return false;
  if (/\p{Lu}/u.test(p.party) || !KIND_OF_WORK.test(p.party)) return false;
  const title = new Set(scopeStems(id.title));
  if (scopeStems(p.party).some((w) => title.has(w))) return false;
  if (NOT_THE_CITED_WAY.test(p.rest)) return false;
  return [...p.main.matchAll(TAKEN_PART)].some((m) => spanMentionsCited(m[0], flat, id));
}

/** #1178: “we directly leverage a 2D CNN-based feature generator, i.e., …”: the
 * citing method takes a thing and then says which one. Group 1 = the words up
 * to the apposition. */
const TAKEN_THING =
  /^(we\s+(?:(?:directly|simply|instead|also)\s+)?(?:leverage|use|adopt|employ|utili[sz]e)\s+(?:an?|the)\s+[^,;:()[\]]{1,80}),\s+(?:i\.e\.|namely),?\s+((?:the\s+)?\p{L}[\p{L}\p{N}-]*(?:\s+\p{L}[\p{L}\p{N}-]*){0,2}\s*(?:\([^()]*\)|\[[^\][]*\]))/iu;
/** #1178: the thing taken is then changed: that can be the contrast. */
const THEN_CHANGED =
  /\b(?:but|however|instead|although|though|while|whereas|unlike|except|replac\w*|modif\w*|chang\w*|improv\w*|extend\w*)\b/i;

/**
 * #1178 (Efficient Geometry-aware 3D GANs ← StyleGAN2): “unlike most existing
 * 3D GANs, we directly leverage a 2D CNN-based feature generator, i.e.,
 * StyleGAN2 [29], removing …”. The cited paper is by name the thing the citing
 * method uses ({@link TAKEN_THING}), and the party of the contrast neither
 * cites nor names it. Stays a contrast when the clause before the name says
 * that something is not used or done differently, or when the rest changes what
 * was taken.
 */
function contrastedUserTakesCited(flat: string, id: CitedIdentity): boolean {
  const p = openedContrast(flat);
  if (p === null) return false;
  if (citationTargetCount(p.party) > 0 || spanMentionsCited(p.party, flat, id)) return false;
  const m = TAKEN_THING.exec(p.rest);
  if (m === null || !spanMentionsCited(m[2] as string, flat, id)) return false;
  if (NOT_THE_CITED_WAY.test((m[1] as string).replace(/^we\s+instead\b/i, "we"))) return false;
  return !THEN_CHANGED.test(p.rest.slice(m[0].length));
}

/** #1123: “we observe …”, “we find …”; group 1 = what is observed. */
const WE_OBSERVE =
  /^we\s+(?:(?:do|did)\s+not\s+)?(?:(?:also|still|generally|consistently|empirically|only)\s+)?(?:observed?|noticed?|find|found)\b(.*)$/is;
/** #1123: what is observed is a measured effect: “no significant CoT length
 * growth”, “a drop in accuracy”, “that the length … stays the same”. */
const OBSERVED_EFFECT =
  /^\s*(?:(?:no|little|an?)\s+(?:[\w-]+\s+){0,4}?(?:growth|increase|decrease|drop|decline|change|difference|degradation|gain|gap|correlation)\b|that\s+the\s+(?:[\w-]+\s+){0,2}?(?:length|accuracy|performance|number|rate|error|entropy|score|gap|size|quality|diversity|variance)\s+(?:[\w-]+\s+){0,6}?(?:stays?|remains?|grows?|increases?|decreases?)\b)/i;
/** #1123: the observation is about, or leads to, something the authors do. */
const OBSERVED_CHOICE =
  /\b(?:we|our|so|thus|therefore|hence|which|but|while|whereas|by|via|when|if|with|without|from|after|using|uses?|used|appl(?:y|ies|ied|ying)|adopt\w*|employ\w*|replac\w*|remov\w*|add(?:s|ed|ing)?|dropp(?:ed|ing)|fr(?:eez|oz)\w*|shar(?:e|es|ed|ing)|skip\w*|omit\w*|(?:un)?necessary|redundant|enough|suffic\w*)\b/i;

/**
 * #1123 (d1 ← DeepSeek-R1): “Unlike AR models like DeepSeek R1 [17], we observe
 * no significant CoT length growth post-RL training”: what differs is what was
 * measured, not the method. Only for a measured effect ({@link
 * OBSERVED_EFFECT}): “we find that a cold-start stage can be skipped” and “we
 * observe only partial states” state a method or a setting. Stays a contrast
 * when the clause may also state a method (a method noun, a choice) or is not
 * the last one.
 */
function onlyObservationDiffers(flat: string, id: CitedIdentity): boolean {
  const p = openedContrast(flat);
  if (p === null || !spanMentionsCited(p.party, flat, id)) return false;
  if (/\p{L}/u.test(p.rest.slice(p.main.length))) return false;
  const what = WE_OBSERVE.exec(p.main)?.[1] ?? "";
  return OBSERVED_EFFECT.test(what) && !OBSERVED_CHOICE.test(what) && !METHOD_NOUN_710.test(what);
}

/** #1178: a family name as the head of a contrast's party, after its expansion
 * or not: “GAN”, “Generative Adversarial Nets (GAN)”. */
const familyHead = (name: string): string => `(?:(?:[\\p{L}-]+\\s+){1,5}\\(${name}\\)|${name})`;

/**
 * #1178: the contrast cue at `at` of an abstract sentence is about other works
 * than the cited paper, which the sentence names only by the name of its
 * family ({@link CitedIdentity.familyNames}):
 *  - “Unlike the original GAN that …” (Stacked GAN ← DCGAN): the work that
 *    gave the family its name;
 *  - “Unlike existing GAN-based methods that generate videos …” (Temporal GAN
 *    ← Wasserstein GAN): a part of the family, and what those works are about
 *    (“videos”) is found neither in the cited title nor in its abstract.
 * A whole family (“Unlike GANs, …”, “Unlike existing GAN-based methods, …”)
 * has the cited paper in it and stays a contrast, as does a party with
 * another name of the cited paper, or one whose subject cannot be checked.
 */
function contrastWithFamilyOnly(text: string, at: number, cue: string, id: CitedIdentity): boolean {
  const names = id.familyNames ?? [];
  if (names.length === 0 || !anyMatch(CONTRAST_PATTERNS, cue)) return false;
  const tail = foldText(text.slice(at + cue.length));
  const comma = topLevelComma(tail);
  if (comma < 0) return false;
  const party = tail.slice(0, comma);
  const own = { ...id, aliases: id.aliases.filter((a) => !names.includes(a)), marker: null };
  if (namesCitedPaper(party, own)) return false;
  return names.some((name) => {
    const head = familyHead(name);
    if (
      new RegExp(
        `^\\s+(?:the\\s+)?(?:original|vanilla)\\s+${head}(?:\\s+(?:model|framework|formulation|architecture))?(?:\\s+(?:that|which)\\b.*)?$`,
        "isu",
      ).test(party)
    ) {
      return true;
    }
    const kind = new RegExp(
      `^\\s+(?:(?:the|most|many|all)\\s+)?(?:(?:existing|previous|prior|recent|other|current|earlier)\\s+)?${head}(?:-based)?\\s+(?:methods|models|approaches|works|techniques|frameworks)\\s+(?:that|which)\\s+(?:can\\s+)?(?:generate|synthesi[sz]e|produce|create|render|reconstruct|restore|edit|manipulate|colori[sz]e|animate|translate)\\s+(.*)$`,
      "isu",
    ).exec(party)?.[1];
    if (kind === undefined || !id.title || !id.abstract || /(?:…|\.{3})$/.test(id.abstract)) {
      return false;
    }
    const about = scopeStems(
      (kind.split(/\b(?:with|by|using|via|from|through|in|on)\b/i)[0] ?? "").replace(/-/g, " "),
    );
    const cited = new Set(scopeStems(`${id.title} ${id.abstract}`.replace(/-/g, " ")));
    return about.length > 0 && !about.some((w) => cited.has(w));
  });
}

/**
 * #588 type 2: every strong build cue of the sentence is descriptive — an
 * existing variant the citing paper shows or compares, or “the extended X
 * layer used by Y”. None of them says the citing paper builds on the cited one.
 */
function descriptiveBuildCues(text: string): boolean {
  let any = false;
  for (const p of STRONG_BUILD_CUES) {
    const re = new RegExp(p.source, p.flags.includes("g") ? p.flags : `${p.flags}g`);
    for (const m of text.matchAll(re)) {
      any = true;
      const at = m.index ?? 0;
      const cue = m[0];
      const before = text.slice(Math.max(0, at - 80), at);
      const after = text.slice(at + cue.length, at + cue.length + 80);
      const variant = /^(?:variant|version)\s+of$/i.test(cue);
      // “We employ a modified version of GRPO” is the citing paper's own change.
      if (variant && USING_EXISTING_VARIANT.test(before) && !OWN_CHANGE_ADJ.test(before)) continue;
      if (
        /^extended$/i.test(cue) &&
        /\b(?:the|an?)\s+$/i.test(before) &&
        DESCRIBED_EXTENDED.test(after)
      )
        continue;
      return false;
    }
  }
  return any;
}

/** #455: “we extended the length of the original CoT annotations”: the thing
 * changed is a quantity of the setup, not the cited method. */
const QUANTITY_CHANGE =
  /\b(?:we|I)\s+(?:\w+\s+){0,2}extend(?:ed|s)?\s+the\s+(?:length|size|number|amount|range|depth|width)\s+of\b/i;

/** #1123: a comparison with what people do in general, up to the verb:
 * “similar to how one would …”, “just as one might …”. */
const AS_ONE_WOULD =
  /\b(?:(?:similar(?:ly)?|analogous(?:ly)?|akin)\s+to\s+(?:how|the\s+way)|(?:just|much)\s+(?:as|like\s+how)|in\s+the\s+same\s+way\s+(?:as|that))\s+(?:one|you)\s+(?:(?:would|might|could|can|may)\s+)?$/i;
/** #1123: a quantity as the whole object of “extend”: “the context length
 * during …”, “the training schedule (X)”. Not “the context length method of X”
 * nor “the depth of / in ResNet”: that can be the cited work. */
const QUANTITY_OBJECT =
  /^\s+(?:the\s+)?(?:[\w-]+\s+){0,2}?(?:length|size|number|amount|range|depth|width|window|resolution|duration|budget|horizon|schedule)(?=\s*(?:[,.;([]|$)|\s+(?:during|at|after|when)\b)/i;

/**
 * #1123 (Retrofitted Recurrence ← Llama 3): “We view post training … with
 * recurrence as a simple addition …, similar to how one would extend the
 * context length during the later stages of pretraining (X)”. The verb stands
 * in a comparison with a common practice ({@link AS_ONE_WOULD}) and what is
 * extended is a quantity ({@link QUANTITY_OBJECT}), so this “extend” does not
 * say that the citing paper builds on X. Only this cue is dropped: another
 * build cue of the sentence still counts.
 */
function extendsInAnalogy(text: string, at: number, cue: string): boolean {
  return (
    /^extend/i.test(cue) &&
    AS_ONE_WOULD.test(text.slice(Math.max(0, at - 80), at)) &&
    QUANTITY_OBJECT.test(text.slice(at + cue.length, at + cue.length + 120))
  );
}

/** R2-56: “We count all the trainable parameters …, unlike LoRA paper which
 * count only LoRA specific parameters”: the contrast is about how a quantity
 * is counted or reported (an evaluation convention), not about the method. */
const MEASUREMENT_CONTRAST =
  /\b(?:we|I)\s+(?:also\s+|all\s+)?(?:count|report|measure|compute|calculate)\b[^.;]{0,100}\b(?:parameters?|FLOPs?|memory|latency|throughput)\b/i;

/** "Following / Inspired by / Based on X, we calculate …": the adopted
 * thing is a measurement or analysis procedure. */
const USAGE_ACTION =
  /^\s*(?:following|inspired\s+by|based\s+on|motivated\s+by|similar(?:ly)?\s+to|as\s+in)\b[^.;]{0,160}?,\s*we\s+(?:also\s+|first\s+|then\s+)?(?:calculate|compute|measure|evaluate|report|label|annotate|score|test|find|quantify|assess|estimate|benchmark)\b/i;

/** R2-39: the object is a released model / checkpoint ("based on the
 * DeepSeek R1-Distill Qwen-14B model", "RLVR-trained models released by
 * …", "LLaDA-8B-Instruct"); R2-40: also of a strong cue ("Our visual
 * generation architecture builds upon a pre-trained LLM model [53]"). */
const RELEASED_MODEL =
  /\b\d+(?:\.\d+)?\s?[BM]\b|-(?:Instruct|Base|Chat|Distill)\b|\b(?:released|pre-?trained|open-?sourced?|distilled|[\w-]*-?trained)\s+(?:[\w-]+\s+){0,2}(?:models?|checkpoints?|weights|LLMs?)\b|\bmodels?\s+(?:released|trained|provided)\s+by\b/;

/** R2-40: what a strong cue builds on is a finding of other studies, not
 * a method ("We build on recent studies (Darcet et al., 2023; Kang et al.,
 * 2025a) which identify sink tokens"). */
const FINDING_NOUN = /\b(?:studies|findings|observations)\b/i;

/** R2-40: “the ViT-large version of X”, “the 7B variant of X”. */
const SIZE_VERSION =
  /\b(?:large|base|small|tiny|huge|giant|mini|[\w-]+-(?:[LBSHG]|large|base|small|huge))\s+(?:version|variant)\s+of\b|\b\d+(?:\.\d+)?\s?[BM]\s+(?:version|variant)\s+of\b/i;

/** R2-39: a sentence opening "Following / Inspired by / Based on / Building
 * on X, …" whose main clause takes over a resource or a standard setup
 * ("Inspired by DeepSeek-R1-Zero [2], we design our prompt template",
 * "Inspired by DAPO …, in all experiments of this work, we omit the KL
 * term", "Building on … GRPO [7] …, we adhere to the standard GRPO
 * framework"). */
const MAIN_CLAUSE_OPENER =
  /(?:^|[:;)]\s+|\.\s+(?=[A-Z]))\s*(?:following|inspired\s+by|based\s+on|motivated\s+by|buil(?:t|ding)\s+(?:up)?on)\b/i;
const MAIN_CLAUSE_STOCK = /\b(?:standard|official|default|vanilla|original)\b/i;

/** The first ~12 words after the first comma outside brackets. */
function mainClauseHead(text: string): string | null {
  let depth = 0;
  for (let i = 0; i < text.length && i < 260; i++) {
    const ch = text[i];
    if (ch === "(" || ch === "[") depth += 1;
    else if ((ch === ")" || ch === "]") && depth > 0) depth -= 1;
    else if (ch === "," && depth === 0) {
      return text
        .slice(i + 1)
        .split(/[.;]\s/)[0]!
        .trim()
        .split(/\s+/)
        .slice(0, 12)
        .join(" ");
    }
  }
  return null;
}

/** R2-38: the cited paper is a benchmark / dataset / toolkit by its title. */
const RESOURCE_TITLE =
  /\b(?:benchmarks?|benchmarking|datasets?|data\s?sets?|databases?|corpus|suite|toolkit|toolbox|library|gym|arena|leaderboard|testbed|simulator)\b|\b[A-Z][\w-]*Bench\b|\bBench\b/;
export function isResourceTitle(title: string | null | undefined): boolean {
  return typeof title === "string" && RESOURCE_TITLE.test(title);
}

/** The few words after a cue match (its object), cut at the clause end or
 * a relative / purpose clause. */
function objectWindow(text: string, end: number): string {
  // R2-39: a quoted literal ("the “ <think> … </answer> ” template") is one word.
  const tail = text
    .slice(end, end + 160)
    .replace(/[“"][^”"]{0,80}[”"]/g, "QUOTED")
    .slice(0, 90);
  // R2-42: a comma between coordinate adjectives is not the clause end
  // (“build upon high-quality, human-verified tasks from X”).
  const flat = tail.replace(/^(\s*[\w-]+),(?=\s+[\w-]+(?:,\s+[\w-]+)?\s+[\w-]+)/, "$1");
  const stop = flat.search(/[,;:.]|\b(?:who|which|that|where|while|whereas|because|since|but)\b/i);
  return (stop >= 0 ? flat.slice(0, stop) : flat).trim().split(/\s+/).slice(0, 9).join(" ");
}

/** The few words before a cue match in its clause (the subject of a
 * passive cue: "the separation gap experiment is extended to …", "an
 * instruction-following format based on previous works"). */
function subjectWindow(text: string, start: number): string {
  const head = text.slice(Math.max(0, start - 90), start);
  const cut = Math.max(...[",", ";", ":", ".", "("].map((c) => head.lastIndexOf(c)));
  return head
    .slice(cut + 1)
    .replace(/\b(?:is|are|was|were|been|be)\s*$/i, "")
    .trim()
    .split(/\s+/)
    .slice(-4)
    .join(" ");
}

interface CueSpan {
  cue: string;
  object: string;
  subject: string;
  /** R2-39: the rest of the clause after the cue. */
  rest: string;
}

function cueObjects(text: string, cues: readonly RegExp[]): CueSpan[] {
  const out: CueSpan[] = [];
  for (const p of cues) {
    const re = new RegExp(p.source, p.flags.includes("g") ? p.flags : `${p.flags}g`);
    for (const m of text.matchAll(re)) {
      const at = m.index ?? 0;
      out.push({
        cue: m[0],
        object: objectWindow(text, at + m[0].length),
        subject: subjectWindow(text, at),
        rest: text.slice(at + m[0].length, at + m[0].length + 160),
      });
    }
  }
  return out;
}

/** The cue is about a resource: its object, or (for a passive / "X based
 * on" cue) its subject, is a resource / protocol noun. */
function resourceCue(c: CueSpan): boolean {
  return (
    USAGE_NOUN.test(c.object) || (!/^we\b|\bwe$/i.test(c.subject) && USAGE_NOUN.test(c.subject))
  );
}

/** Pair-level facts for the usage test. */
interface UsageFacts {
  /** R2-38: the cited paper is a benchmark / dataset / toolkit by its
   * title (R2-40: also under a strong cue — “build upon the well-established
   * feature backbones studied on ImageNet [10, 69]”). */
  citedResource: boolean;
}

/**
 * R2-38 / R2-40: why a sentence with a strong build cue on the cited paper
 * states usage, not inheritance (`null` = it is a build-on).
 */
export function usageReason(sentence: string, facts: UsageFacts): string | null {
  const text = sentence.replace(/\bet\s+al\./g, "et al");
  if (USAGE_ACTION.test(text)) return "measurement";
  if (APPOSITIVE_RESOURCE.test(text)) return "resource_apposition";
  // R2-42: “we introduce X-DIFF, an extended version of ReasonSeg [2]” builds a
  // new evaluation set on the cited paper's dataset, not on its method.
  if (INTRODUCED_RESOURCE.test(text)) return "introduced_resource";
  // R2-46: “Our main experiments were conducted using StableDiffusion [51],
  // which is a popular variant of latent diffusion models [51]”: the cited
  // paper's model is the tool the experiments run on, described in passing.
  if (
    (EXPERIMENT_TOOL.test(text) || (!pre505RulesActive() && CHOSEN_BACKBONE.test(text))) &&
    !FIRST_PERSON_EXTEND.test(text)
  )
    return "experiment_tool";
  const opener = MAIN_CLAUSE_OPENER.exec(text);
  if (opener !== null) {
    const head = mainClauseHead(text.slice(opener.index + opener[0].length));
    if (head !== null && (USAGE_NOUN.test(head) || MAIN_CLAUSE_STOCK.test(head))) {
      return "main_clause_usage";
    }
  }
  // Every strong cue's own object (or passive subject) is a resource
  // (“inspired by the Embench [54] prompting format”, “built on top of the X
  // library”, “these extended experiments”), a released model or a finding.
  // R2-40: a size version of a released model (“we use the ViT-large
  // version of DepthAnythingV2 [38]”).
  if (SIZE_VERSION.test(text)) return "released_model";
  const strong = cueObjects(text, STRONG_BUILD_CUES);
  if (strong.length > 0) {
    if (strong.every(resourceCue)) return "resource_object";
    if (strong.every((c) => resourceCue(c) || RELEASED_MODEL.test(c.object)))
      return "released_model";
    if (strong.every((c) => resourceCue(c) || FINDING_NOUN.test(c.object))) return "finding";
  }
  if (facts.citedResource) return "cited_resource";
  return null;
}

/** R2-23: per-pair facts `classifySentence` needs beyond the cited identity. */
interface SentenceOpts {
  /** The citing paper's own names (`citingSelfNames`): a sentence about
   * them is first-person in effect. */
  self: readonly string[];
  /** `abstract`: a sentence of the citing paper's abstract — it has no
   * citation markers, so it must name the cited paper in words, and only
   * build / contrast cues count. */
  source: "context" | "abstract";
  /** R2-38: pair facts for the usage test (omitted = none apply). */
  usage?: UsageFacts;
}

const NO_USAGE_FACTS: UsageFacts = { citedResource: false };

const CONTEXT_OPTS: SentenceOpts = { self: [], source: "context" };

function classifySentence(
  raw: string,
  id: CitedIdentity,
  opts: SentenceOpts = CONTEXT_OPTS,
): SentenceCandidate | null {
  const sentence = raw.replace(/\s+/g, " ").trim();
  const target = sentenceTarget(sentence, id);
  if (!isCueTarget(target)) return null;
  if (opts.source === "abstract" && !namesCitedPaper(sentence, id)) return null;
  const strong = isStrongTarget(target);
  const mk = (
    relation: ApiRelation,
    rule: string,
    confidence: number,
    contrast = false,
  ): SentenceCandidate => ({ relation, rule, confidence, contrast, sentence, target });
  if (!isUsableContext(sentence)) {
    // A flattened results-table row naming the cited paper is still a
    // comparison; it is never quoted (see `isQuotable`).
    return strong && TABLE_ROW.test(sentence) ? mk("compares_with", "table_row", 0.65) : null;
  }
  // R2-23: the citing method's own name as the subject ("These merits make
  // Swin Transformer suitable …") counts as first person.
  // Not for build cues: the own name is often the object there ("Weight-
  // update sharding … based on XLA … a special case for GShard", "while
  // RegNet [44] …, the Swin Transformer is manually adapted from …").
  const self = mentionsAny(sentence, opts.self);
  const fp = FIRST_PERSON_V3.test(sentence) || self;
  const fpBuild = anyMatch(FIRST_PERSON_BUILD, sentence);
  // Negative cues first: a protocol / fair-comparison / ablation sentence
  // is never builds_on, whatever build word it also contains.
  // R2-23: "et al." must not end the protocol patterns' clause scan ("we
  // follow Brown et al. (2020) and include … our analysis …").
  if (anyMatch(PROTOCOL_PATTERNS, sentence.replace(/\bet\s+al\./g, "et al"))) {
    return FAIR_COMPARISON.test(sentence) || anyMatch(COMPARE_PATTERNS, sentence)
      ? mk("compares_with", "phrase_protocol", 0.7)
      : mk("uses_resource", "phrase_protocol", 0.7);
  }
  if (FAIR_COMPARISON.test(sentence)) return mk("compares_with", "phrase_compare", 0.7);
  if (fp && anyMatch(ABLATION_PATTERNS, sentence)) {
    return mk("compares_with", "phrase_ablation", 0.65);
  }
  // R2-23: "we propose a strong baseline model SwinIR … based on the Swin
  // Transformer" offers the citing method as a baseline for others; that
  // "baseline" is not a comparison with the cited paper.
  const compare = anyMatch(COMPARE_PATTERNS, sentence.replace(OWN_BASELINE, " ")) && (fp || strong);
  const scope = opts.source === "abstract" ? "phrase" : "clause";
  // A build-on is possible only for a first-person sentence that singles
  // the cited paper out (R2-22: not through a marker shared with other
  // works, “[8, 15]”).
  const buildable =
    !compare && fpBuild && target !== "pair" && !namedOnlyInMarkerGroup(sentence, id);
  // R2-40: only a strong cue that governs the cited paper (R2-23 / R2-39:
  // its name or marker is what the cue's object cites, not another work's,
  // not a section of the citing paper, not a third-party subject) builds on.
  // The strong cue narrows the R2-23 build test (a build cue governing the
  // cited paper), it never widens it: “over a version of FlashAttention-2
  // optimized for …” or “the 3rd version of BFCL” stay what they were.
  const buildCues = [...ADAPT_PATTERNS, ...BUILD_PATTERNS];
  // #1085: “a variant of Faster R-CNN from [39]” is not about R-CNN [11]: the
  // cue must still govern the cited paper once the longer names the contexts
  // give to other works are taken out. No weak label becomes strong; a pair
  // that loses a strong label may get the other strong one from its other
  // evidence (the abstract, a scope build).
  const own = withoutOtherNames(sentence, id);
  // #1092: nor is “Federated Extended MNIST” about extending anything.
  // #1123: “Unlike the original DenseNets, we avoid … because … [30]” does not
  // contrast [30].
  const skipCue = (text: string, at: number, cue: string): boolean =>
    cueInsideName(text, at, cue) ||
    contrastNamesOtherWork(text, at, cue, id) ||
    extendsInAnalogy(text, at, cue) ||
    (opts.source === "abstract" && contrastWithFamilyOnly(text, at, cue, id));
  const governs = (
    cues: readonly RegExp[],
    exempt: readonly RegExp[] = [],
    skip: typeof skipCue = skipCue,
  ): boolean =>
    cueTargetsCited(sentence, id, cues, exempt, scope, skip) &&
    (own === sentence ||
      (isStrongTarget(sentenceTarget(own, id)) &&
        cueTargetsCited(own, id, cues, exempt, scope, skip)));
  // #455: extending a quantity of the setup is not building on the cited method.
  if (buildable && QUANTITY_CHANGE.test(sentence)) {
    return opts.source === "abstract" ? null : mk("uses_resource", "phrase_usage", 0.7);
  }
  // #586: “a variant of the T5 encoder-decoder model (Raffel et al., 2020;
  // Lester et al., 2021)”: the variant is of a named model that the group's
  // other work introduced; the cited paper is only co-cited, so this is usage.
  // (Guards read the folded text: S2 contexts carry ligatures, “ﬁnd”, “conﬁrm”.)
  const folded = foldText(sentence);
  if (buildable && VARIANT_OF_NAMED_MODEL.test(folded) && namedOnlyInAuthorYearGroup(folded, id)) {
    return opts.source === "abstract" ? null : mk("uses_resource", "phrase_usage", 0.7);
  }
  const ownVariant = ownVariantOf(sentence, id);
  // The usage tests below see every build cue, also those `governs` drops
  // (#1085, #1092): a sentence they already read as usage must not fall
  // through to the contrast rules and come out strong.
  if (
    buildable &&
    (ownVariant ||
      [buildCues, STRONG_BUILD_CUES].every((cues) =>
        cueTargetsCited(sentence, id, cues, [INSTANCE_OF_OURS], scope),
      ))
  ) {
    // #588 type 2: every strong cue describes an existing variant (“we use
    // the “mean” variant of X”, “the extended S6 layer used by Mamba”) or a
    // variant of the citing paper's own model (“a … variant of the VGAE
    // model”). #588 type 6: “a generalization of NeRFs [25] and similar
    // methods”: the cited paper is one member of a generalised class, and no
    // other strong cue governs it.
    if (
      descriptiveBuildCues(folded) ||
      (CLASS_GENERALIZATION.test(folded) &&
        !cueTargetsCited(
          folded.replace(CLASS_GENERALIZATION, " "),
          id,
          STRONG_BUILD_CUES,
          [INSTANCE_OF_OURS],
          scope,
        ))
    ) {
      return opts.source === "abstract" ? null : mk("uses_resource", "phrase_usage", 0.7);
    }
    // R2-38: building on a benchmark / tool / protocol / released model is usage.
    if (usageReason(sentence, opts.usage ?? NO_USAGE_FACTS) !== null) {
      return opts.source === "abstract" ? null : mk("uses_resource", "phrase_usage", 0.7);
    }
    if (
      ownVariant ||
      (governs(buildCues, [INSTANCE_OF_OURS]) && governs(STRONG_BUILD_CUES, [INSTANCE_OF_OURS]))
    ) {
      return opts.source === "abstract"
        ? mk("builds_on", "abstract_build", 0.75)
        : mk("builds_on", "phrase_build", 0.8);
    }
  }
  // R2-40: a weak adoption cue (adopt / use / follow / based on / inspired
  // by …) on the cited paper is usage — unless the sentence also contrasts
  // or compares (below).
  const weakUsage =
    buildable && opts.source !== "abstract" && governs([...WEAK_BUILD_CUES, ...buildCues]);
  if (anyMatch(RESOURCE_CLAUSE, sentence)) return mk("uses_resource", "phrase_resource", 0.7);
  // R2-42: a contrast among the listed baselines is a comparison, never a
  // targeted contrast of the citing paper.
  if (strong && BASELINE_LIST_CONTRAST.test(sentence)) {
    return mk("compares_with", "phrase_compare", 0.7);
  }
  // #455: a contrast opened by “While baselines …” is about results.
  if (strong && RESULT_CONTRAST.test(sentence) && anyMatch(CONTRAST_PATTERNS_V3, sentence)) {
    return mk("compares_with", "phrase_compare", 0.7);
  }
  // R2-56: a contrast about how a quantity is counted is a comparison.
  if (strong && MEASUREMENT_CONTRAST.test(sentence) && anyMatch(CONTRAST_PATTERNS_V3, sentence)) {
    return mk("compares_with", "phrase_compare", 0.7);
  }
  // #586: agreeing with a cited finding, and comparing two values of one
  // setting, are comparisons, not a different method.
  if (strong && anyMatch(CONTRAST_PATTERNS_V3, sentence)) {
    if (CONFIRM_WHILE.test(folded) || comparesSettingValues(folded)) {
      return mk("compares_with", "phrase_compare", 0.7);
    }
    // #588 type 3: a contrast about an experimental setting, a data
    // requirement or what is visualised is a comparison, not a different method.
    const flat = folded.replace(/\bet\s+al\./g, "et al");
    if (SETTING_CONTRAST.test(flat) || DATA_REQUIREMENT.test(flat) || VISUAL_CONTRAST.test(flat)) {
      return mk("compares_with", "phrase_compare", 0.7);
    }
    // #588 (D8:A): a difference in how evaluation results are reported.
    if (REPORTING_CONTRAST.test(flat)) return mk("compares_with", "phrase_compare", 0.7);
    // #710: a training-schedule / hyperparameter difference (the setting noun
    // is the subject, or where a hyperparameter is optimal), with no method
    // noun, design modifier or optimizer/schedule-design cue in the sentence,
    // is a comparison of settings, not a method contrast.
    if (settingDifference710(flat)) return mk("compares_with", "phrase_compare", 0.7);
  }
  if (fp && anyMatch(CONTRAST_PATTERNS_V3, sentence)) {
    // R2-23: a targeted contrast also needs the cue to govern the cited
    // paper, and not through a marker group shared with other works
    // ("Unlike CNN backbone networks [53, 21], … our PVT …").
    const aimed =
      strong &&
      !namedOnlyInMarkerGroup(sentence, id) &&
      // #588 type 4: the contrast is with a third group; the cited paper is
      // what the main clause adopts.
      !contrastAimedElsewhere(sentence, id);
    const targeted = aimed && (governs(CONTRAST_PATTERNS) || whileClauseCites(sentence, id));
    // #1123: only the name of another work ({@link contrastNamesOtherWork})
    // took the contrast away.
    const lostToName = aimed && !targeted && governs(CONTRAST_PATTERNS, [], cueInsideName);
    // #1123: only the data / evaluation or an observation differs, only an
    // inability is stated, or the contrast is with a kind of work that the
    // cited paper is not. `phrase_compare` also keeps the scope build-on off.
    const plain = folded.replace(/\bet\s+al\./g, "et al");
    if (
      targeted &&
      (onlyEvaluationDataDiffers(plain) ||
        onlyInabilityStated(plain) ||
        onlyObservationDiffers(plain, id) ||
        contrastPartyUncited(plain, id) ||
        contrastedUserTakesCited(plain, id))
    ) {
      return { ...mk("compares_with", "phrase_compare", 0.7), notMethod: true };
    }
    if (opts.source === "abstract") {
      return targeted ? mk("compares_with", "abstract_contrast", 0.7, true) : null;
    }
    const cand = {
      ...mk("compares_with", "phrase_contrast", 0.7, targeted),
      notMethod: lostToName,
    };
    return targeted && isScopeBuild(sentence)
      ? { ...cand, scopeBuild: true, scopeShared: scopeSharesObject(sentence) }
      : cand;
  }
  if (compare) return mk("compares_with", "phrase_compare", 0.75);
  if (weakUsage) return mk("uses_resource", "phrase_usage", 0.7);
  if (strong && TABLE_ROW.test(sentence)) return mk("compares_with", "table_row", 0.65);
  return null;
}

/** Sentences of an abstract (simple split on sentence-final punctuation). */
export function abstractSentences(abstract: string | null | undefined): string[] {
  if (typeof abstract !== "string") return [];
  return abstract
    .replace(/\s+/g, " ")
    .split(/(?<=[.!?])\s+(?=[A-Z(“"])/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** Rank of a sentence candidate across the pair's sentences. */
function candidateRank(c: SentenceCandidate): number {
  if (c.relation === "builds_on") return 4;
  if (c.contrast) return 3;
  if (c.relation === "compares_with") return 2;
  return 1;
}

/**
 * v3 rule set (production since R2-16). Priority:
 *   0. S2 has no record of the pair -> cites_unspecified
 *   1. citing paper is a survey/review -> background
 *   2. per-sentence cues on sentences about the cited paper (see above):
 *      builds_on > contrast > comparison > resource / protocol
 *   3. S2 result intent -> compares_with
 *   4. S2 methodology intent AND isInfluential AND a sentence that names /
 *      singles out the cited paper -> background (rule id
 *      `intent_methodology_influential`; builds_on until R2-22)
 *   5. any context -> background; no context -> cites_unspecified
 * R2-22: builds_on comes only from a build cue in a sentence about the
 * cited paper (design 41 D5) — not from S2's intent/influential flags, not
 * from a marker shared with other works ("[8, 15]"), and never from a
 * copied setup ("model as in Child et al.", "hyperparameters directly
 * from [10]", "subsample … following Hamilton et al.").
 */
export function classifyApiRelationV3(s: PairSignals): ApiClassification {
  const now = classifyV3Rules(s);
  // #505: the narrowed names and cues may only take strong relations away.
  // When today's answer is strong, return the pre-#505 answer: either the
  // same strong relation (with its original rule and evidence) or, when a
  // narrowed sentence opened another path (the abstract fallback, the
  // scope-build override), the weaker pre-#505 one.
  const strongNow = v1Label(now);
  if (strongNow !== "extends" && strongNow !== "contrasts") return now;
  // A strong answer is always the pre-#505 one (label, rule and evidence).
  // The checks downstream (quotable, namedInWords in classifyS2Pair) use the
  // narrowed names, so they can only be stricter than before #505: they may
  // drop or downgrade a strong edge, never add one.
  return withPre505Rules(() => classifyV3Rules(s));
}

function v1Label(r: ApiClassification): V1MappedRelation | null {
  return v1RelationFor(r.relation, {
    contrast: r.contrast,
    targetsCited: r.target != null && isStrongTarget(r.target),
  });
}

function classifyV3Rules(s: PairSignals): ApiClassification {
  const id = citedIdentity(s.cited, s.contexts);
  const quote = (): { evidence: string | null; target: SentenceTarget | null } => {
    const q = pickQuote(s.contexts, id);
    return { evidence: q, target: q === null ? null : sentenceTarget(q, id) };
  };
  const mk = (
    relation: ApiRelation,
    rule: string,
    confidence: number,
    ev: { evidence: string | null; target: SentenceTarget | null },
    contrast = false,
  ): ApiClassification => ({ relation, rule, confidence, contrast, ...ev });
  if (!s.found)
    return mk("cites_unspecified", "s2_pair_missing", 0.3, { evidence: null, target: null });
  const contexts = cleanContexts(s.contexts);
  const intents = new Set(s.intents.map((i) => i.toLowerCase()));

  if (s.citingSurvey ?? isSurveyLikeTitle(s.citingTitle)) {
    return mk("background", "citing_survey", 0.8, quote());
  }
  const sentenceOpts: SentenceOpts = {
    self: citingSelfNames(s.citingTitle, id),
    source: "context",
    usage: {
      citedResource: isResourceTitle(typeof s.cited?.title === "string" ? s.cited.title : null),
    },
  };
  let best: SentenceCandidate | null = null;
  const cands: SentenceCandidate[] = [];
  for (const c of contexts) {
    const cand = classifySentence(c, id, sentenceOpts);
    if (cand !== null) cands.push(cand);
    if (cand !== null && (best === null || candidateRank(cand) > candidateRank(best))) best = cand;
  }
  // R2-31: build-on beats a scope contrast. When the strongest sentence is
  // a "While X …, our <application> of …" scope contrast, the pair builds
  // on the cited work — unless another sentence about it contrasts
  // explicitly (unlike / in contrast / differ from) or makes a comparison
  // the claim (outperform / compared with / fair comparison).
  // #588 type 5: the promotion needs the scope sentence to apply the same
  // thing the while-clause names; otherwise (“While X uses A, our use of B
  // …”) the pair is neither a build-on nor — to keep the change strict
  // (a strong answer may only become non-strong) — a targeted contrast: it
  // becomes an untargeted comparison, and the abstract is not consulted.
  let scopeDemoted = false;
  if (
    best?.scopeBuild === true &&
    !cands.some(
      (c) =>
        c.scopeBuild !== true &&
        ((c.relation === "compares_with" && c.contrast) || c.rule === "phrase_compare"),
    )
  ) {
    // #1123: a contrast lost to another name (“Unlike DenseNets, … [7]”) also
    // stops the promotion, but is no reason to read the scope sentence as a
    // contrast: the pair is weak, unless the abstract contrasts (below).
    if (cands.some((c) => c.notMethod === true)) {
      best = { ...best, relation: "compares_with", rule: "phrase_compare", contrast: false };
    } else if (best.scopeShared === true) {
      best = { ...best, relation: "builds_on", rule: "phrase_build", contrast: false };
    } else {
      best = { ...best, relation: "compares_with", rule: "phrase_compare", contrast: false };
      scopeDemoted = true;
    }
  }
  // R2-23: no strong cue in the citation contexts — the citing paper's own
  // abstract may state it ("we propose … SwinIR … based on the Swin
  // Transformer", "We build on the recent Vision Transformer (ViT)"). Only
  // a build or a targeted contrast cue on a sentence that names the cited
  // paper in words counts (the abstract has no citation markers).
  if (!scopeDemoted && (best === null || candidateRank(best) < 3)) {
    const abs: SentenceOpts = { ...sentenceOpts, source: "abstract" };
    // #1123: a pair that lost a contrast here was `contrasts` before, which
    // `relationGuard` may have published as weak. The abstract may still give
    // it a contrast, not an `extends`: no weak published label becomes strong.
    const lostContrast = cands.some((c) => c.notMethod === true);
    for (const sent of abstractSentences(s.citingAbstract)) {
      const cand = classifySentence(sent, id, abs);
      if (cand === null || candidateRank(cand) < 3) continue;
      if (lostContrast && !cand.contrast) continue;
      if (best === null || candidateRank(cand) > candidateRank(best)) best = cand;
    }
  }
  if (best !== null) {
    return mk(
      best.relation,
      best.rule,
      best.confidence,
      { evidence: best.sentence, target: best.target },
      best.contrast,
    );
  }
  if (intents.has("result")) return mk("compares_with", "intent_result", 0.6, quote());
  // R2-22: S2's methodology intent + isInfluential on a sentence that names
  // the cited paper is NOT builds_on any more. On the published lineages it
  // fired on related-work lists, limitation remarks and copied setups
  // (Performer <- Sparse Transformer / Reformer / Longformer, FlashAttention
  // <- Longformer / SMYRF); a build claim needs a build cue in the sentence
  // (design 41 D5), which the per-sentence rules above already look for.
  // The rule id stays so reports and the LLM routing still see the signal.
  if (intents.has("methodology") && s.isInfluential === true) {
    const q = quote();
    if (q.target !== null && isStrongTarget(q.target)) {
      return mk("background", "intent_methodology_influential", 0.6, q);
    }
  }
  if (contexts.length > 0) return mk("background", "context_no_cue", 0.6, quote());
  return mk("cites_unspecified", "s2_no_context", 0.3, { evidence: null, target: null });
}

export const RULESETS = {
  v1: classifyApiRelation,
  v2: classifyApiRelationV2,
  v3: classifyApiRelationV3,
} as const;

// ---------------------------------------------------------------- production (R2-10)

/** Rules whose evidence is a cue phrase (or a flattened results-table
 * row) in one context sentence. Such a sentence often cites several works
 * at once ("[3, 7, 12]"), so whether the cue is about THIS cited paper is
 * the main error source of the rules (design 43 §4.3) — these edges are
 * the ones the context LLM is asked about. */
export const CUE_RULES: ReadonlySet<string> = new Set([
  "phrase_build",
  "phrase_usage",
  "phrase_resource",
  "phrase_contrast",
  "phrase_compare",
  "phrase_protocol",
  "phrase_ablation",
  "table_row",
  "abstract_build",
  "abstract_contrast",
]);

/** R2-23: rules whose evidence sentence comes from the citing paper's
 * abstract, not from a Semantic Scholar citation context. */
export const ABSTRACT_RULES: ReadonlySet<string> = new Set(["abstract_build", "abstract_contrast"]);

/** Production view of one classification (design 41 D6; rule set v3
 * since R2-16). */
export interface S2RuleResult extends ApiClassification {
  /** A cue phrase / table row fired (see {@link CUE_RULES}). */
  cue: boolean;
  /** S2 marked the citation as influential. */
  influential: boolean;
  /** The evidence sentence refers to the cited paper unambiguously — it
   * names it (title stem, acronym, first author, inferred reference
   * marker) or cites exactly one work — so its cue can only be about the
   * cited paper. Gate for `contrasts`. */
  singleTarget: boolean;
  /** The evidence sentence may be shown as the quote: usable evidence
   * that identifies the cited paper (`citedTarget.ts::isQuotable`). */
  quotable: boolean;
  /** R2-22: the evidence sentence names the cited paper in words (title
   * stem, acronym, author, method name), not only by a reference marker. */
  namedInWords: boolean;
  /** R2-23: the evidence sentence is from the citing paper's abstract
   * ({@link ABSTRACT_RULES}), not a citation context. */
  fromAbstract: boolean;
  /** #1123: where the cue stands in `evidence` ({@link evidenceCueSpan}). */
  cueSpan: { start: number; end: number } | null;
}

/** Rule set v3 plus the routing facts production needs. */
export function classifyS2Pair(s: PairSignals): S2RuleResult {
  const base = classifyApiRelationV3(s);
  const id = citedIdentity(s.cited, s.contexts);
  return {
    ...base,
    cue: CUE_RULES.has(base.rule),
    influential: s.isInfluential === true,
    singleTarget: base.target != null && isStrongTarget(base.target),
    quotable: isQuotable(base.evidence, id),
    namedInWords: namesCitedPaper(base.evidence, id),
    fromAbstract: ABSTRACT_RULES.has(base.rule),
    cueSpan: base.evidence === null ? null : evidenceCueSpan(base.rule, base.evidence, id),
  };
}

/** #1123: the cue words of the rules a strong relation can rest on. The other
 * rules only give weak lines, whose quote has to show the cited paper more
 * than the cue: it is cut at its end as before. */
const RULE_CUES: Readonly<Record<string, readonly RegExp[]>> = {
  phrase_build: STRONG_BUILD_CUES,
  abstract_build: STRONG_BUILD_CUES,
  phrase_contrast: CONTRAST_PATTERNS,
  abstract_contrast: CONTRAST_PATTERNS,
};

/**
 * #1123: where the cue of a rule result stands in `sentence` (UTF-16 offsets),
 * for a quote that has to be shortened: the first cue that is about the cited
 * paper, else the first one; `null` when the rule has no cue word there.
 * Display only, no relation reads it.
 */
export function evidenceCueSpan(
  rule: string,
  sentence: string,
  id: CitedIdentity,
): { start: number; end: number } | null {
  const hits = (RULE_CUES[rule] ?? [])
    .flatMap((cue) =>
      [...sentence.matchAll(new RegExp(cue.source, `${cue.flags}g`))].map((m) => ({
        cue,
        start: m.index,
        end: m.index + m[0].length,
      })),
    )
    .sort((a, b) => a.start - b.start);
  const own = hits.find((h) =>
    cueTargetsCited(sentence, id, [h.cue], [], "clause", (_s, at) => at !== h.start),
  );
  const hit = own ?? hits[0];
  return hit ? { start: hit.start, end: hit.end } : null;
}

/** The v1 artifact relations an API classification can map to. */
export type V1MappedRelation = "extends" | "contrasts" | "baseline_only";

/**
 * Map a simplified relation onto the v1 artifact enum (design 43 §9 案 A):
 *   builds_on -> extends
 *   compares_with -> contrasts only for a contrast cue that clearly targets
 *     the cited paper (`targetsCited`), otherwise baseline_only
 *   uses_resource / background -> baseline_only
 *   cites_unspecified -> null (the caller keeps its year/citation
 *     heuristic, which the D3 gate counts as unclassified)
 */
export function v1RelationFor(
  relation: ApiRelation,
  opts: { contrast: boolean; targetsCited: boolean },
): V1MappedRelation | null {
  switch (relation) {
    case "builds_on":
      return "extends";
    case "compares_with":
      return opts.contrast && opts.targetsCited ? "contrasts" : "baseline_only";
    case "uses_resource":
    case "background":
      return "baseline_only";
    default:
      return null;
  }
}

/** Project the 7-way LLM relation enum (relation-prompt-v2) onto the
 * simplified taxonomy. `baseline_only` ("compared against / background /
 * dataset, no intellectual inheritance") cannot be split without the
 * sentence, so it maps to the coarse `not_inherit` bucket used for the
 * binary agreement; `contrasts` maps to compares_with. */
export function llmToSimplified(rel: string): ApiRelation | "not_inherit" | null {
  switch (rel) {
    case "supersedes":
    case "successor":
    case "extends":
    case "ablation":
      return "builds_on";
    case "contrasts":
      return "compares_with";
    case "baseline_only":
      return "not_inherit";
    default:
      return null;
  }
}

/** Coarse inherit / not-inherit / unknown projection shared by both sides. */
export function coarse(
  rel: ApiRelation | "not_inherit" | null,
): "inherit" | "not_inherit" | "unknown" {
  if (rel === "builds_on") return "inherit";
  if (rel === "cites_unspecified" || rel === null) return "unknown";
  return "not_inherit";
}

/** Count `(row, col)` pairs into a nested record. */
export function confusion<T>(
  items: readonly T[],
  row: (t: T) => string,
  col: (t: T) => string,
): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  for (const it of items) {
    const r = row(it);
    const c = col(it);
    out[r] ??= {};
    out[r][c] = (out[r][c] ?? 0) + 1;
  }
  return out;
}
