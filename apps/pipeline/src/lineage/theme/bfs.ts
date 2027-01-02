/**
 * BFS ancestor/descendant traversal + cross-node edges — TS port of
 * `paperpilot/scripts/build_theme_lineage.py`'s `_BFSResult`,
 * `_run_bfs_and_descendants`, `_add_cross_node_edges`.
 */

import { codepointCompare } from "@paperpilot/core";
import type {
  ClassifyPaperLike,
  LLMProvider,
  RelationClassification,
} from "../../collect/llm/provider.js";
import {
  type DerivedEdge,
  deriveRelation,
  isAcronymVersionIncrement,
  isFoundationalAncestor,
  isVersionIncrement,
  titleVersionEdge,
  titleVersionOf,
} from "../classify/classify.js";
import type { BuildCompletenessForExpansion } from "../shared/fetchRelated.js";
import { type FetchRelatedDeps, fetchRelated, relationCacheHit } from "../shared/fetchRelated.js";
import type { ThemeGraphNode } from "../shared/node.js";
import type { ArxivBackground, BackgroundRead, ProvisionalCounts } from "./arxivBackground.js";
import { type CrossrefReferenceSource, listsPaper } from "./crossrefReferences.js";
import {
  findReprintFolds,
  isReprintPair,
  REPRINT_RULE,
  type SHORT_TITLE_RULE,
  type SHORT_TITLE_SOLO_RULE,
  TitleIdentity,
  type VERSIONED_TITLE_RULE,
} from "./dedup.js";
import {
  type CitationListSource,
  citationDetailStats,
  demoteLowInformationEdge,
  isTrending,
  makeEdge,
  type ThemeEdge,
} from "./edges.js";
import {
  type ClassicCandidate,
  type OutsideReferenceTally,
  recordOutsideReference,
  requiredLineageRefs,
  selectClassicCandidates,
} from "./influentialClassics.js";
import type { NearThresholdGate, NearThresholdLog } from "./nearThreshold.js";
import { toThemeNode } from "./node.js";
import { classifyWithoutLlm } from "./noLlmRelation.js";
import type { ThemePaper } from "./openalexWork.js";
import { guardRelation } from "./relationGuard.js";
import { hasGateText } from "./s2AbstractFallback.js";
import { S2_READ_AHEAD_PRIORITY_EARLY } from "./s2Citations.js";
import type { S2Expansion } from "./s2Expansion.js";
import {
  deriveS2Relation,
  resolvePendingContext,
  type S2LookupOutcome,
  type S2RelationContext,
} from "./s2Relations.js";
import { filterOffTopicRefs } from "./seedFilters.js";
import {
  prepareTopicGate,
  type TopicEmbedder,
  type TopicGateMeta,
  type TopicRelevance,
} from "./topicEmbedding.js";
import type { TopicScope } from "./topicScope.js";

type Paper = ThemePaper;

/** One recorded fold: `merged` (the candidate's own ID) became `survivor`.
 * R2-70 (#498) versioned-title rule; #706 short-title rule and its
 * single-author form (#1081); republication rule (#1081). */
export interface VersionMerge {
  rule:
    | typeof VERSIONED_TITLE_RULE
    | typeof SHORT_TITLE_RULE
    | typeof SHORT_TITLE_SOLO_RULE
    | typeof REPRINT_RULE;
  survivor: string;
  merged: string;
  survivor_title: string;
  merged_title: string;
}

/** Cross-node lookup (#54) only checks for in-graph hits, so 100 refs
 * is more than enough to surface any cohort-internal citation. */
const CROSS_NODE_LIMIT = 100;

function citationCountOf(p: Record<string, unknown>): number {
  return Number(p.citationCount) || 0;
}

/** R2-35: the larger of OpenAlex's count and S2's (`_s2_citation_count`,
 * set by `s2Expansion.ts::mergeMapped` when S2's is larger). */
function bestCitationCount(p: Record<string, unknown>): number {
  return Math.max(citationCountOf(p), Number(p._s2_citation_count) || 0);
}

function sortByCitationDesc<T extends Record<string, unknown>>(
  items: T[],
  countOf: (p: Record<string, unknown>) => number = citationCountOf,
): T[] {
  // Stable sort (both V8's Array#sort and Python's list.sort are stable),
  // so ties preserve their original relative order — same as Python's
  // `list.sort(key=..., reverse=True)`.
  return items
    .map((item, i) => ({ item, i }))
    .sort((a, b) => {
      const diff = countOf(b.item) - countOf(a.item);
      return diff !== 0 ? diff : a.i - b.i;
    })
    .map(({ item }) => item);
}

export interface BFSResult {
  nodes: Map<string, ThemeGraphNode>;
  edges: ThemeEdge[];
  seedIds: string[];
  classifyAttempted: number;
  classifySucceeded: number;
  /** R2-2b: LLM `classifyRelation` calls made / calls that returned
   * nothing usable (null). A null makes `deriveRelation` keep its
   * heuristic, which this module then demotes to `citation_heuristic`. */
  llmCalls: number;
  llmUnusable: number;
  /** R2-24 (no-LLM mode): pairs emitted as `api_citation`, and pairs left
   * as `citation_heuristic` because S2 could not be reached this run. */
  apiCitations: number;
  s2Unreachable: number;
  /** R2-2b: candidates the topic gate kept out of the graph, and the
   * ones it let in only because >= `minSupport` on-topic nodes link to
   * them (deferred pass). Both 0 when no `topicScope` is given. */
  topicRejected: number;
  topicAdmittedBySupport: number;
  /** R2-2d: provisional admissions, to be confirmed by
   * {@link confirmSupportAdmissions} after the cross-node pass — nodes
   * admitted by support in the deferred pass, and citing papers whose
   * title is not about the theme but that mention it elsewhere. Plus the
   * IDs admitted because they match the theme (seeds included): the
   * nodes that may lend support. */
  provisional: Set<string>;
  onTopicIds: Set<string>;
  /** R2-2d: candidates the BFS identified as another ID of a node already
   * in the graph (same title, preprint vs venue version) and folded into it. */
  titleMerged: number;
  /** R2-70 (#498) / #706: candidates folded by the versioned-title or
   * short-title fallback rule (no shared stable ID), with both IDs
   * (`meta.version_merges`). */
  versionMerges: VersionMerge[];
  /** #1081: complete author lists by node id (nodes keep only the first 5),
   * for {@link isReprintPair}. */
  authorsById: Map<string, unknown>;
  /** R2-11: how the topic gate judged candidates (`meta.topic_gate`);
   * `null` when the gate is off / no scope. */
  topicGate: TopicGateMeta | null;
  /** R2-30: how each non-seed node entered the graph (path, gate verdict,
   * embedding z, anchor seed). Empty when no `topicScope` is given. Used
   * by the post-cross-node weak-entry check and the admission log. */
  admissions: Map<string, NodeAdmission>;
  /** R2-11 embedding scores of the depth-1 pool (`null` under the
   * term-only rule / without a gate). R2-77: the influential-classics
   * pass scores its candidates with the same pool statistics. */
  relevance?: TopicRelevance | null;
}

/** R2-30: how one node got past the topic gate. */
export interface NodeAdmission {
  /** `reference` = a reference of an expanded node (ancestor step),
   * `citing` = a paper citing a seed (descendants pass), `support` =
   * the deferred co-citation pass, `classic` = R2-77 influential classic
   * ({@link addInfluentialClassics}). */
  path: "reference" | "citing" | "support" | "classic";
  /** The gate's verdict (`TopicScope.admits` / `admitsDescendant`). */
  why: string;
  /** Embedding z-score, `null` under the term-only rule. */
  z: number | null;
  /** The node it was first seen from. */
  anchor: string;
  /** Title about the theme, or an abstract about it
   * (`TopicScope.abstractIsAboutTheme`), judged on the FULL abstract at
   * admission time (graph nodes keep only a short abstract). Omitted =
   * judge from the node. */
  aboutTheme?: boolean;
}

/** R2-30: the paper itself is about the theme (title subject, or an
 * abstract whose first sentence / two mentions name it), as opposed to
 * mentioning it in passing. */
function aboutTheme(scope: TopicScope, p: Paper | ThemeGraphNode): boolean {
  return scope.role(p) === "subject" || scope.abstractIsAboutTheme(p);
}

/** #810: reports `z` against each admit/reject threshold of one decision. */
function noteNearThreshold(
  log: NearThresholdLog | undefined,
  gate: NearThresholdGate,
  id: string,
  z: number | null | undefined,
  scope: TopicScope,
  thresholds: () => number[],
  admit: boolean,
): void {
  if (log === undefined || typeof z !== "number") return;
  // A verdict changes only at a breakpoint: skip re-deciding far from all of them.
  if (!log.isNear(z, scope.zBreakpoints())) return;
  for (const t of thresholds()) log.record(gate, id, z, t, admit);
}

export interface RunBfsOptions {
  /** #810: near-threshold gate decisions are reported here. */
  nearThreshold?: NearThresholdLog;
  depth: number;
  width: number;
  maxSeedCite: number;
  provider: LLMProvider | null;
  llmStrict: string;
  /** Overrides `new Date().getUTCFullYear()` for deterministic tests (#68 trending badge). */
  currentYear?: number;
  /** R2-2b admission gate. `null`/omitted = admit every candidate (the
   * pre-R2-2b behaviour, kept for library callers and old tests). */
  topicScope?: TopicScope | null;
  /** R2-10 (design 41 D6): classify edges from Semantic Scholar citation
   * evidence first. `null`/omitted = the pre-R2-10 path only. */
  s2Relations?: S2RelationContext | null;
  /** R2-11 (design 41 D7): embedding relevance for the topic gate. With
   * an embedder the seeds' references/citations are prefetched once
   * (the same cached `fetchRelated` calls the BFS makes) and embedded as
   * the z-score pool; on any failure the term-only rule applies.
   * `null`/omitted = term-only rule. */
  topicEmbedder?: TopicEmbedder | null;
  /** R2-14: Semantic Scholar fallback for expansion when OpenAlex has
   * (almost) no references / no citing papers (`s2Expansion.ts`).
   * `null`/omitted = OpenAlex (`fetchRelated`) only. */
  s2Expansion?: S2Expansion | null;
  /** R2-24 (design 41): no-LLM mode. Pairs no citing sentence classifies
   * become `api_citation` baseline_only edges when the Semantic Scholar
   * lookup answered (see {@link classifyPair}) instead of year/citation
   * guesses. `false`/omitted = the LLM-mode / legacy behaviour. */
  apiCitations?: boolean;
  /** #560: fills `_gate_abstract` (Semantic Scholar) on candidates that
   * have no abstract; used only by the admission filters / topic gate.
   * `null`/omitted = such candidates are dropped as before. */
  abstractFallback?: ((papers: Paper[]) => Promise<void>) | null;
  /** #644: called once with every topic-gate pool candidate that has no
   * gate text, after all pool lists are read and before the first
   * `abstractFallback` call, so the fallback's S2 answers can be read
   * ahead in one batch (`S2AbstractPrefetch`). Must not change any paper.
   * `null`/omitted = no read-ahead (the fallback asks per list). */
  abstractPrefetch?: ((papers: Paper[]) => Promise<void>) | null;
  /** #668: told when a pass ends (log marks for the run's time table).
   * Must not change anything. `null`/omitted = no marks. */
  onPhase?: ((phase: "ancestors" | "descendants", nodes: number, edges: number) => void) | null;
  /** #1037: hand every seed's predicted descendant pairs to the S2
   * read-ahead right after the topic-gate pool is scored (before the
   * ancestors walk) instead of when each seed's descendants turn comes
   * ({@link predictDescendantChildren}). Only buffers answers: nothing
   * the walk decides reads it. `false`/omitted = off (the CLI default). */
  s2EarlyDescendants?: boolean;
}

/** Counts LLM calls / unusable answers around a provider. */
interface LlmCounter {
  calls: number;
  unusable: number;
  classify?: (a: ClassifyPaperLike, b: ClassifyPaperLike) => Promise<RelationClassification | null>;
  /** R2-24: no-LLM mode (`api_citation` edges) and its counters. */
  apiCitations: boolean;
  apiCitationEdges: number;
  s2Unreachable: number;
}

function llmCounter(provider: LLMProvider | null, apiCitations = false): LlmCounter {
  const counter: LlmCounter = {
    calls: 0,
    unusable: 0,
    // An LLM provider and the no-LLM mode never run together.
    apiCitations: apiCitations && provider === null,
    apiCitationEdges: 0,
    s2Unreachable: 0,
  };
  if (provider) {
    counter.classify = async (a, b) => {
      counter.calls += 1;
      const result = await provider.classifyRelation(a, b);
      if (result === null) counter.unusable += 1;
      return result;
    };
  }
  return counter;
}

/** `deriveRelation` + the R2-2b demotion of `year_cite` guesses + the
 * R2-2d survey/dataset `contrasts` guard.
 *
 * Order (R2-13):
 *  1. an explicit version increment (`FlashAttention` -> `FlashAttention-2`)
 *     is `title_version` supersedes, before anything else — S2 intents or
 *     the foundational allowlist would otherwise turn a new version of a
 *     work into a plain `extends`;
 *  2. with `s2`, Semantic Scholar evidence decides (R2-10) — now also when
 *     the cited paper is on the foundational allowlist: the allowlist was
 *     added because OpenAlex references carry no citation intents, so where
 *     S2 does have the citation sentences they say more than "a canonical
 *     paper was cited" (a downstream paper that cites FlashAttention as
 *     motivation is not an `extends` of it);
 *  3. pairs S2 has nothing on fall through to `deriveRelation` (allowlist,
 *     abstract LLM, heuristic). */
async function classifyPair(
  intentRecord: Record<string, unknown>,
  parent: Record<string, unknown>,
  child: Record<string, unknown>,
  counter: LlmCounter,
  llmStrict: string,
  s2: S2RelationContext | null = null,
  listSource?: CitationListSource,
): Promise<DerivedEdge | null> {
  if (isVersionIncrement(parent as ClassifyPaperLike, child as ClassifyPaperLike)) {
    return guardRelation(
      titleVersionEdge(parent as ClassifyPaperLike, child as ClassifyPaperLike),
      parent,
      child,
    );
  }
  const outcome: { lookup?: S2LookupOutcome } = {};
  if (s2 !== null) {
    // #1206: no-LLM only; the page is read beside the walk (arxivBackground.ts).
    const queue = counter.apiCitations ? (s2.arxivBackground ?? null) : null;
    const queued: { read?: BackgroundRead<DerivedEdge> } = {};
    // As they are now: later steps may change a node record in place.
    const [from, to] = queue === null ? [parent, child] : [{ ...parent }, { ...child }];
    const fromS2 = await deriveS2Relation(
      from,
      to,
      s2,
      (usable) => {
        counter.calls += 1;
        if (!usable) counter.unusable += 1;
      },
      outcome,
      queue === null
        ? undefined
        : (page) => {
            queued.read = queue.add(page);
          },
    );
    if (queue !== null && queued.read !== undefined) {
      return besideTheWalk(queue, queued.read, fromS2, {
        intentRecord,
        parent: from,
        child: to,
        counter,
        outcome,
        listSource,
      });
    }
    if (fromS2 !== null) return guardRelation(fromS2, parent, child);
  }
  if (counter.apiCitations) {
    return classifyWithoutLlm(
      intentRecord,
      parent,
      child,
      counter,
      s2 === null ? null : outcome,
      listSource,
    );
  }
  const cls = await deriveRelation(intentRecord as ClassifyPaperLike, {
    parent: parent as ClassifyPaperLike,
    child: child as ClassifyPaperLike,
    classifyRelation: counter.classify,
    strictMode: llmStrict as "off" | "ambiguous" | "all",
  });
  return cls === null
    ? null
    : guardRelation(demoteLowInformationEdge(cls, parent, child), parent, child);
}

/** #1206: classifications whose arXiv page is still being read, with where
 * the page's relation goes ({@link pushEdge}). */
const awaitingPage = new WeakMap<DerivedEdge, { place?: (strong: DerivedEdge) => void }>();

/**
 * #1206: {@link classifyPair} for a pair whose arXiv page is queued: what the
 * pair is when the page says nothing, or the page's own relation when the walk
 * has to wait for it (no edge otherwise, or the queue says so).
 */
async function besideTheWalk(
  queue: ArxivBackground<DerivedEdge>,
  read: BackgroundRead<DerivedEdge>,
  fromS2: DerivedEdge | null,
  pair: {
    intentRecord: Record<string, unknown>;
    parent: Record<string, unknown>;
    child: Record<string, unknown>;
    counter: LlmCounter;
    outcome: { lookup?: S2LookupOutcome };
    listSource?: CitationListSource;
  },
): Promise<DerivedEdge | null> {
  const { parent, child, counter } = pair;
  const counted: ProvisionalCounts = { apiCitationEdges: 0, s2Unreachable: 0 };
  const plain =
    fromS2 !== null
      ? guardRelation(fromS2, parent, child)
      : await classifyWithoutLlm(
          pair.intentRecord,
          parent,
          child,
          counted,
          pair.outcome,
          pair.listSource,
        );
  if (plain === null || queue.mustWait()) {
    const strong = await queue.wait(read);
    if (strong !== null) return guardRelation(strong, parent, child);
  }
  counter.apiCitationEdges += counted.apiCitationEdges;
  counter.s2Unreachable += counted.s2Unreachable;
  if (plain === null) return null;
  // A copy: the key must belong to this pair alone.
  const edge = { ...plain };
  const late: { place?: (strong: DerivedEdge) => void } = {};
  awaitingPage.set(edge, late);
  queue.onStrong({
    read,
    apply: (strong) => {
      queue.provisional.apiCitationEdges += counted.apiCitationEdges;
      queue.provisional.s2Unreachable += counted.s2Unreachable;
      late.place?.(guardRelation(strong, parent, child));
    },
  });
  return edge;
}

/** {@link makeEdge} into `edges`. #1206: when the pair's arXiv page is still
 * being read, its strong relation takes this edge's place once the walk is done
 * (such a relation carries its own evidence: no field of `options`' records is
 * read then). */
function pushEdge(
  edges: ThemeEdge[],
  cls: DerivedEdge,
  options: Parameters<typeof makeEdge>[1],
): void {
  const edge = makeEdge(cls, options);
  edges.push(edge);
  const late = awaitingPage.get(cls);
  if (late === undefined) return;
  late.place = (strong) => {
    // Gone when a later record of one work was folded into the earlier one.
    const at = edges.indexOf(edge);
    if (edge.citation !== undefined) citationDetailStats.written -= 1;
    if (at >= 0) edges[at] = makeEdge(strong, options);
  };
}

/** The edges in `edges` that still carry `pair`'s deferred rule result. */
function deferredEdgeIndices(
  edges: readonly ThemeEdge[],
  pair: { srcId: string; dstId: string; ruleEdge: DerivedEdge },
): number[] {
  const sha = pair.ruleEdge.evidence?.sha256;
  const out: number[] = [];
  edges.forEach((e, i) => {
    if (e.src !== pair.srcId || e.dst !== pair.dstId) return;
    const prov = e.provenance as {
      evidence?: { sha256?: unknown };
      classification?: { method?: unknown };
    };
    if (prov.classification?.method !== "s2_context_rule") return;
    if (prov.evidence?.sha256 !== sha) return;
    out.push(i);
  });
  return out;
}

/**
 * R2-20: resolve the context-LLM pairs deferred during the BFS / cross-node
 * pass (`S2RelationContext.batchSize > 1`) with batched requests, and
 * replace each pair's provisional rule edge in `edges` (in place) by the
 * final one, through the same relation guard as `classifyPair`. Pairs
 * whose edge is gone are not asked. Returns how many edges changed.
 */
export async function applyDeferredS2Relations(
  edges: ThemeEdge[],
  s2: S2RelationContext | null,
  provider: LLMProvider | null,
): Promise<number> {
  if (s2 === null || (s2.pending?.length ?? 0) === 0) return 0;
  const results = await resolvePendingContext(
    s2,
    (pair) => deferredEdgeIndices(edges, pair).length > 0,
  );
  let changed = 0;
  for (const { pair, edge } of results) {
    if (edge === pair.ruleEdge) continue;
    const guarded = guardRelation(edge, pair.parent, pair.child);
    for (const i of deferredEdgeIndices(edges, pair)) {
      edges[i] = makeEdge(guarded, {
        srcId: pair.srcId,
        dstId: pair.dstId,
        parent: pair.parent,
        child: pair.child,
        intentRecord: pair.parent,
        provider,
      });
      changed += 1;
    }
  }
  return changed;
}

/** A candidate the topic gate turned away, with every on-topic admitted
 * node that linked to it — admitted later if that reaches `minSupport`. */
interface PendingCandidate {
  paper: Paper;
  /** anchor id -> direction ("parent": candidate is cited by anchor;
   * "child": candidate cites anchor) and the anchor paper. */
  links: Map<string, { direction: "parent" | "child"; anchor: Paper }>;
}

/** BFS ancestor traversal up to `depth` hops, then a 1-hop descendants
 * pass from each seed (#55).
 *
 * BFS direction conventions:
 *  - ancestors: parent (cited, carries intents) -> current (citing)
 *  - descendants: seed (older, focus) -> child (newer, carries intents)
 *
 * R2-2b topic gate (only with `options.topicScope`): a candidate joins
 * the graph only if it mentions the theme (title/abstract/TL;DR), is on
 * the foundational allowlist, or — in a deferred pass after the BFS —
 * at least `minSupport` distinct already-admitted on-topic nodes link to
 * it. Support-admitted nodes get their edges but are not expanded
 * further, so they cannot open a new off-topic neighbourhood. The gate
 * runs before the width cut, so on-topic candidates fill the width.
 *
 * R2-2d: a newer paper citing a seed (descendants pass) joins when its
 * title is about the theme, provisionally when it mentions the theme only
 * in its abstract or as a tool, and never otherwise
 * (`TopicScope.admitsDescendant`; no co-citation support, no allowlist).
 * Provisional and support admissions are confirmed by
 * {@link confirmSupportAdmissions} after the cross-node pass. A candidate with the same title as a
 * node already in (or pending for) the graph is folded into that node
 * (`TitleIdentity`), so one work never appears twice.
 *
 * R2-11 (design 41 D7): by default neither the allowlist nor support
 * admits on its own and there are no provisional citing papers; with
 * `options.topicEmbedder` each candidate also gets an embedding z-score
 * (`topicEmbedding.ts`) and `TopicScope.admits` applies the
 * embedding+terms rule. `BFSResult.topicGate` records which rule ran.
 */
export async function runBfsAndDescendants(
  seeds: readonly Paper[],
  options: RunBfsOptions,
  deps: FetchRelatedDeps,
  completeness?: BuildCompletenessForExpansion | null,
): Promise<BFSResult> {
  const { depth, width, maxSeedCite, provider, llmStrict } = options;
  const s2 = options.s2Relations ?? null;
  const scope = options.topicScope ?? null;
  const currentYear = options.currentYear ?? new Date().getUTCFullYear();
  const counter = llmCounter(provider, options.apiCitations ?? false);
  const expansion = options.s2Expansion ?? null;
  /** `fetchRelated`, with the R2-14 S2 fallback when configured. */
  const relatedRaw = (
    paper: Paper,
    kind: "references" | "citations",
    limit: number,
    ledger: BuildCompletenessForExpansion | null | undefined,
  ): Promise<Paper[]> =>
    expansion === null
      ? fetchRelated(paper.paperId, kind, limit, deps, ledger)
      : expansion.expand(
          paper,
          kind,
          limit,
          (l) => fetchRelated(paper.paperId, kind, limit, deps, l),
          ledger,
        );
  const abstractFallback = options.abstractFallback ?? null;
  /** `relatedRaw`, then the #560 abstract fallback for candidates without one. */
  const related = async (
    paper: Paper,
    kind: "references" | "citations",
    limit: number,
    ledger: BuildCompletenessForExpansion | null | undefined,
  ): Promise<Paper[]> => {
    const got = await relatedRaw(paper, kind, limit, ledger);
    if (abstractFallback !== null) await abstractFallback(got.filter((p) => !hasGateText(p)));
    return got;
  };

  const nodes = new Map<string, ThemeGraphNode>();
  const edges: ThemeEdge[] = [];

  const seedIds: string[] = [];
  const frontier: [Paper, number][] = [];
  const titles = new TitleIdentity();
  let titleMerged = 0;
  const versionMerges: VersionMerge[] = [];
  const authorsById = new Map<string, unknown>();
  const addNode = (paper: Paper, flags: { focus?: boolean; trending: boolean }): void => {
    nodes.set(paper.paperId, toThemeNode(paper, flags));
    authorsById.set(paper.paperId, paper.authors);
  };
  /** Admitted nodes that may lend support (on-topic seeds + nodes
   * admitted because they match the theme). */
  const onTopic = new Set<string>();
  for (const seed of seeds) {
    const sid = seed.paperId;
    addNode(seed, { focus: true, trending: isTrending(seed, currentYear) });
    seedIds.push(sid);
    titles.register(sid, seed);
    frontier.push([seed, 0]);
    if (scope === null || scope.isOnTopic(seed)) onTopic.add(sid);
  }

  // #669: the seeds are the first citing papers whose S2 reference lists
  // the walk reads (ancestor pass); fetch them in the S2 lane's idle time.
  const readAhead = (papers: readonly Record<string, unknown>[], priority: number): void => {
    s2?.source.readAhead?.(papers, priority);
  };
  if (depth > 0) readAhead(seeds as unknown as Record<string, unknown>[], 0);

  // R2-11: embedding z-scores over the depth-1 pool (all seeds, their
  // references and citing papers), computed once before any admission.
  const descWidth = Math.max(Math.floor(width / 2), 4);
  let relevance: Awaited<ReturnType<typeof prepareTopicGate>>["relevance"] = null;
  let topicGate: TopicGateMeta | null = null;
  /** #1037: each seed's pool citations list (the descendants pass reads
   * the same `related(seed, "citations", descWidth * 4)` list later). */
  const poolCitations: { seed: Paper; list: Paper[] }[] = [];
  if (scope?.options.gate) {
    const embedder = options.topicEmbedder ?? null;
    const pool: Paper[] = [];
    if (embedder !== null) {
      const poolLists = seeds.flatMap((seed) =>
        (
          [
            ["references", width * 4],
            ["citations", descWidth * 4],
          ] as const
        ).map(([kind, limit]) => ({ seed, kind, limit })),
      );
      // #626: the pool's OpenAlex lists are known now; read them ahead
      // while the S2 abstract fallback below waits out its 429s.
      const prefetch =
        deps.openalexPrefetch?.start(
          "topic-gate pool",
          poolLists.map(({ seed, kind, limit }) => ({ paperId: seed.paperId, kind, limit })),
          deps,
        ) ?? null;
      // #644: read every pool list first (OpenAlex order unchanged), then
      // let the S2 abstract read-ahead ask for all their missing abstracts
      // at once, then run the per-list fallback and fill the pool in the
      // original order. The fallback never touches OpenAlex, and each
      // list's fallback still runs after the previous list's, so every
      // paper is in the same state when it is filtered.
      const lists: (Paper[] | null)[] = [];
      try {
        for (const { seed, kind, limit } of poolLists) {
          try {
            // No completeness ledger here: the BFS call below records it.
            lists.push(await relatedRaw(seed, kind, limit, null));
          } catch {
            // The BFS fetch below retries and records the failure.
            lists.push(null);
          }
        }
      } finally {
        prefetch?.close();
      }
      const abstractPrefetch = options.abstractPrefetch ?? null;
      if (abstractFallback !== null && abstractPrefetch !== null) {
        await abstractPrefetch(lists.flatMap((got) => (got ?? []).filter((p) => !hasGateText(p))));
      }
      poolLists.forEach(({ seed, kind }, i) => {
        const got = lists[i];
        if (kind === "citations" && got !== undefined && got !== null)
          poolCitations.push({ seed, list: got });
      });
      for (const got of lists) {
        if (got === null) continue;
        try {
          if (abstractFallback !== null) await abstractFallback(got.filter((p) => !hasGateText(p)));
          pool.push(...got.filter((p) => hasGateText(p)));
        } catch {
          // As before #644 (the fallback never throws; kept for parity).
        }
      }
    }
    ({ relevance, meta: topicGate } = await prepareTopicGate({
      scope,
      seeds,
      pool,
      embedder,
      logger: deps.logger,
    }));
    deps.logger?.warn(
      `topic gate: method=${topicGate.method} pool=${topicGate.pool_size}` +
        (topicGate.fallback_reason ? ` (fallback: ${topicGate.fallback_reason})` : ""),
    );
  }

  // #1037: the descendants pass's citing papers, predicted from the pool
  // lists now (pure: no counter, log, fold record or request), handed to
  // the S2 read-ahead at the early priority so their reference lists can
  // be fetched in the ancestors walk's arXiv waits. A wrong guess costs
  // only an unused read-ahead answer (counted, never cached); the pass
  // itself still asks for exactly what it asked for before.
  if (options.s2EarlyDescendants === true && s2 !== null && poolCitations.length > 0) {
    const early: Paper[] = [];
    for (const { seed, list } of poolCitations) {
      early.push(
        ...predictDescendantChildren(seed, list, {
          maxSeedCite,
          descWidth,
          scope,
          relevance,
          nodes,
          titles,
        }),
      );
    }
    readAhead(early as unknown as Record<string, unknown>[], S2_READ_AHEAD_PRIORITY_EARLY);
  }

  let classifyAttempted = 0;
  let classifySucceeded = 0;
  const pending = new Map<string, PendingCandidate>();
  const provisional = new Set<string>();
  const admissions = new Map<string, NodeAdmission>();

  const recordFold = (
    p: Paper,
    match: { id: string; rule: "title" | VersionMerge["rule"] },
    survivorTitle: unknown,
  ) => {
    titleMerged += 1;
    if (match.rule !== "title" && !versionMerges.some((m) => m.merged === p.paperId)) {
      versionMerges.push({
        rule: match.rule,
        survivor: match.id,
        merged: p.paperId,
        survivor_title: String(survivorTitle ?? ""),
        merged_title: p.title,
      });
    }
  };

  /** `p` under the ID of the graph (or pending) node it is another record
   * of, else `p` unchanged. */
  const foldKnown = (p: Paper): Paper => {
    if (!p.paperId || nodes.has(p.paperId) || pending.has(p.paperId)) return p;
    const match = titles.resolveWithRule(p);
    const hit = match?.id ?? null;
    if (hit === null || !(nodes.has(hit) || pending.has(hit))) return p;
    recordFold(p, match!, nodes.get(hit)?.title ?? pending.get(hit)?.paper.title);
    return { ...p, paperId: hit };
  };

  /** Fold a candidate that is another ID of a node already in (or pending
   * for) the graph into that node, and drop repeats within one list. */
  const canonicalise = (list: Paper[], selfId: string): Paper[] => {
    const out: Paper[] = [];
    const seen = new Set<string>();
    for (const p of list) {
      const paper = foldKnown(p);
      if (!paper.paperId || paper.paperId === selfId || seen.has(paper.paperId)) continue;
      seen.add(paper.paperId);
      out.push(paper);
    }
    return out;
  };

  /** #506: run the gate over one canonicalised list, folding the
   * duplicates `canonicalise` cannot see — two records of one work in the
   * SAME fetched list, neither in the graph yet. A list-local index holds
   * only the candidates this list's gate admitted, so the kept ID is
   * always an admitted one, and a record the gate rejected (even one it
   * parked in `pending`) never absorbs a later record: that one is gated
   * under its own ID and relevance. Same rules as the cross-list fold
   * (TitleIdentity: title, then the R2-70 versioned title, then the #706
   * short-title rule). */
  const admitList = (list: Paper[], keep: (p: Paper) => boolean): Paper[] => {
    const local = new TitleIdentity();
    const kept = new Map<string, Paper>();
    const out: Paper[] = [];
    for (const p of list) {
      if (!nodes.has(p.paperId) && !pending.has(p.paperId)) {
        const match = local.resolveWithRule(p);
        if (match !== null) {
          recordFold(p, match, kept.get(match.id)?.title);
          continue;
        }
      }
      if (!keep(p)) continue;
      local.register(p.paperId, p);
      kept.set(p.paperId, p);
      out.push(p);
    }
    return out;
  };

  /** Gate one candidate seen from `anchor`. Returns true when it may be
   * used now (already in the graph, or admitted). */
  const gate = (candidate: Paper, anchor: Paper, direction: "parent" | "child"): boolean => {
    const cid = candidate.paperId;
    if (scope === null || nodes.has(cid)) return true;
    let entry = pending.get(cid);
    if (onTopic.has(anchor.paperId)) {
      if (!entry) {
        entry = { paper: candidate, links: new Map() };
        pending.set(cid, entry);
        titles.register(cid, candidate);
      }
      if (!entry.links.has(anchor.paperId)) {
        entry.links.set(anchor.paperId, { direction, anchor });
      }
    }
    // Support is only granted in the deferred pass, so that a candidate's
    // edges are created exactly once, from every supporting anchor.
    const why = scope.admits(candidate, 0, relevance?.z(cid));
    noteNearThreshold(
      options.nearThreshold,
      direction === "parent" ? "reference" : "citing",
      cid,
      relevance?.z(cid),
      scope,
      () => scope.admitThresholds(candidate, 0),
      why !== null,
    );
    if (why === null) return false;
    pending.delete(cid);
    titles.register(cid, candidate);
    if (why === "topic" || why === "embedding") onTopic.add(cid);
    admissions.set(cid, {
      path: direction === "parent" ? "reference" : "citing",
      why,
      z: relevance?.z(cid) ?? null,
      anchor: anchor.paperId,
      aboutTheme: aboutTheme(scope, candidate),
    });
    return true;
  };

  let descendantsRejected = 0;
  /** Descendants pass (R2-2d): a theme title admits; a theme mention
   * only in the abstract / as a tool admits provisionally. */
  const gateDescendant = (candidate: Paper, seed: Paper): boolean => {
    const cid = candidate.paperId;
    if (scope === null || nodes.has(cid)) return true;
    const why = scope.admitsDescendant(candidate, relevance?.z(cid));
    noteNearThreshold(
      options.nearThreshold,
      "descendant",
      cid,
      relevance?.z(cid),
      scope,
      () => scope.descendantThresholds(candidate),
      why !== null,
    );
    if (why === null) {
      descendantsRejected += 1;
      return false;
    }
    pending.delete(cid);
    titles.register(cid, candidate);
    if (why === "topic") onTopic.add(cid);
    else provisional.add(cid);
    admissions.set(cid, {
      path: "citing",
      why,
      z: relevance?.z(cid) ?? null,
      anchor: seed.paperId,
      aboutTheme: aboutTheme(scope, candidate),
    });
    return true;
  };

  const visited = new Set<string>(seedIds);
  while (frontier.length > 0) {
    const [current, currentDepth] = frontier.shift()!;
    if (currentDepth >= depth) continue;

    // #778 (2): one log line per expansion with what it added and the step
    // each other candidate fell to. A rebuild whose ancestor count differs
    // by one node can then be read back to the expansion that differed
    // (live OpenAlex / S2 answers, or a time-dependent path) instead of
    // leaving the difference unexplained.
    const droppedAt = new Map<string, string>();
    const noteDrop = (before: Paper[], after: Paper[], step: string): Paper[] => {
      const kept = new Set(after.map((p) => p.paperId));
      for (const p of before) {
        const id = p.paperId;
        if (id && !kept.has(id) && !droppedAt.has(id)) droppedAt.set(id, step);
      }
      return after;
    };
    let allParents = await related(current, "references", width * 4, completeness);
    const fetched = allParents.length;
    allParents = noteDrop(
      allParents,
      allParents.filter((p) => hasGateText(p)),
      "no-gate-text",
    );
    allParents = noteDrop(allParents, filterOffTopicRefs(allParents, { maxSeedCite }), "off-topic");
    allParents = noteDrop(
      allParents,
      canonicalise(allParents, current.paperId),
      "folded-or-repeat",
    );
    if (relevance !== null) await relevance.ensure(allParents);
    allParents = noteDrop(
      allParents,
      admitList(allParents, (p) => gate(p, current, "parent")),
      "gate",
    );
    // A gated-out candidate may still be parked for the support pass
    // (`pending`); the line says "gate", the pass's own logs say the rest.

    const influential = allParents.filter((p) => p._is_influential !== false);
    const nonInfluential = allParents.filter((p) => p._is_influential === false);
    const ranked = [...sortByCitationDesc(influential), ...sortByCitationDesc(nonInfluential)];
    const foundationalParents = ranked.filter((p) =>
      isFoundationalAncestor(p as ClassifyPaperLike),
    );
    const nonFoundational = ranked.filter((p) => !isFoundationalAncestor(p as ClassifyPaperLike));
    const fill = Math.max(0, width - foundationalParents.length);
    const parents = [...foundationalParents, ...nonFoundational.slice(0, fill)];
    noteDrop(allParents, parents, "width");
    const added: string[] = [];

    for (const parent of parents) {
      const pid = parent.paperId;
      if (!pid) continue;
      if (!nodes.has(pid)) {
        addNode(parent, { trending: isTrending(parent, currentYear) });
        titles.register(pid, parent);
        added.push(pid);
      }
      classifyAttempted += 1;
      const cls = await classifyPair(parent, parent, current, counter, llmStrict, s2);
      if (cls !== null) {
        classifySucceeded += 1;
        pushEdge(edges, cls, {
          srcId: pid,
          dstId: current.paperId,
          parent,
          child: current,
          intentRecord: parent,
          provider,
        });
      }
      if (!visited.has(pid)) {
        visited.add(pid);
        // R2-35: a node admitted on the embedding alone is not expanded
        // (depth >= 2 only): nothing in its text names the theme, so its
        // references are another field's neighbourhood.
        const embeddingOnly = admissions.get(pid)?.why === "embedding";
        if (scope === null || scope.options.expandEmbeddingOnly || !embeddingOnly) {
          frontier.push([parent, currentDepth + 1]);
          // #669: it will be the citing paper of its own references.
          if (currentDepth + 1 < depth)
            readAhead([parent as unknown as Record<string, unknown>], 0);
        }
      }
    }
    deps.logger?.info?.(
      `ancestors expansion: ${current.paperId} (depth ${currentDepth}) fetched=${fetched}` +
        ` added=[${added.join(",")}]` +
        ` dropped=${[...droppedAt].map(([id, step]) => `${id}:${step}`).join(",") || "-"}`,
    );
  }

  options.onPhase?.("ancestors", nodes.size, edges.length);

  // #55: descendants direction.
  // #669: the nodes so far are the cross-node pass's first citing papers
  // (same records, same order); read them ahead when the lane is idle.
  readAhead(crossNodeCitingRecords(nodes), 1);
  let descAdded = 0;
  for (const seed of seeds) {
    const sid = seed.paperId;
    let allChildren = await related(seed, "citations", descWidth * 4, completeness);
    allChildren = allChildren.filter((c) => hasGateText(c));
    allChildren = filterOffTopicRefs(allChildren, { maxSeedCite });
    allChildren = canonicalise(allChildren, sid);
    if (relevance !== null) await relevance.ensure(allChildren);
    allChildren = admitList(allChildren, (c) => c.paperId === sid || gateDescendant(c, seed));
    const influential = allChildren.filter((c) => c._is_influential !== false);
    const nonInfluential = allChildren.filter((c) => c._is_influential === false);
    // R2-35: rank citing papers by the larger of OpenAlex's and Semantic
    // Scholar's count — OpenAlex undercounts arXiv-only works (QLoRA: 500
    // vs ~6,000), which pushed the most-cited descendants below the cut.
    const children = [
      ...sortByCitationDesc(influential, bestCitationCount),
      ...sortByCitationDesc(nonInfluential, bestCitationCount),
    ].slice(0, descWidth);
    // #669: each child is the citing paper of its pair with the seed.
    readAhead(
      children.filter((c) => c.paperId && c.paperId !== sid) as unknown as Record<
        string,
        unknown
      >[],
      0,
    );

    for (const child of children) {
      const cid = child.paperId;
      if (!cid || cid === sid) continue;
      if (!nodes.has(cid)) {
        addNode(child, { trending: isTrending(child, currentYear) });
        titles.register(cid, child);
      }
      const cls = await classifyPair(child, seed, child, counter, llmStrict, s2);
      if (cls === null) continue;
      if (edges.some((e) => e.src === sid && e.dst === cid)) continue;
      pushEdge(edges, cls, {
        srcId: sid,
        dstId: cid,
        parent: seed,
        child,
        intentRecord: child,
        provider,
      });
      descAdded += 1;
    }
  }
  if (descAdded > 0) {
    deps.logger?.warn(`descendants pass added ${descAdded} edges (seed -> newer citing papers)`);
  }
  options.onPhase?.("descendants", nodes.size, edges.length);

  // R2-2b deferred pass: candidates without a theme match that enough
  // on-topic nodes link to. Iterated in first-seen order (deterministic).
  let topicAdmittedBySupport = 0;
  let topicRejected = 0;
  if (scope !== null) {
    for (const [cid, entry] of pending) {
      if (nodes.has(cid)) continue;
      const why = scope.admits(entry.paper, entry.links.size, relevance?.z(cid));
      noteNearThreshold(
        options.nearThreshold,
        "support",
        cid,
        relevance?.z(cid),
        scope,
        () => scope.admitThresholds(entry.paper, entry.links.size),
        why !== null,
      );
      if (why === null) {
        topicRejected += 1;
        continue;
      }
      addNode(entry.paper, { trending: isTrending(entry.paper, currentYear) });
      provisional.add(cid);
      topicAdmittedBySupport += 1;
      admissions.set(cid, {
        path: "support",
        why: "support",
        z: relevance?.z(cid) ?? null,
        anchor: [...entry.links.keys()][0] ?? "",
      });
      for (const { direction, anchor } of entry.links.values()) {
        const [parent, child] =
          direction === "parent" ? [entry.paper, anchor] : [anchor, entry.paper];
        if (direction === "parent") classifyAttempted += 1;
        const cls = await classifyPair(entry.paper, parent, child, counter, llmStrict, s2);
        if (cls === null) continue;
        if (direction === "parent") classifySucceeded += 1;
        if (edges.some((e) => e.src === parent.paperId && e.dst === child.paperId)) continue;
        pushEdge(edges, cls, {
          srcId: parent.paperId,
          dstId: child.paperId,
          parent,
          child,
          intentRecord: entry.paper,
          provider,
        });
      }
    }
    topicRejected += descendantsRejected;
    deps.logger?.warn(
      `topic gate: kept ${topicRejected} off-topic candidate(s) out (${descendantsRejected} citing paper(s) whose title is not about the theme); ` +
        (scope.options.minSupport > 0
          ? `admitted ${topicAdmittedBySupport} by support (>= ${scope.options.minSupport} on-topic links, confirmed after the cross-node pass)`
          : "support admission off"),
    );
    if (topicGate !== null && relevance !== null && relevance.unscored > 0) {
      topicGate = { ...topicGate, unscored: relevance.unscored };
    }
  }
  titleMerged += foldReprints({
    nodes,
    edges,
    authorsById,
    seedIds: new Set(seedIds),
    onTopic,
    provisional,
    versionMerges,
    logger: deps.logger,
  });

  if (titleMerged > 0) {
    // #706: per-rule counts (versioned-title and short-title folds).
    const ruleCounts = new Map<string, number>();
    for (const m of versionMerges) ruleCounts.set(m.rule, (ruleCounts.get(m.rule) ?? 0) + 1);
    const byRule = [...ruleCounts.entries()].map(([rule, n]) => `${n} by ${rule}`).join(", ");
    deps.logger?.warn(
      `title identity: folded ${titleMerged} duplicate-ID candidate(s) into existing nodes` +
        (byRule ? ` (${byRule})` : ""),
    );
  }

  return {
    nodes,
    edges,
    seedIds,
    classifyAttempted,
    classifySucceeded,
    llmCalls: counter.calls,
    llmUnusable: counter.unusable,
    apiCitations: counter.apiCitationEdges,
    s2Unreachable: counter.s2Unreachable,
    topicRejected,
    topicAdmittedBySupport,
    provisional,
    onTopicIds: onTopic,
    titleMerged,
    versionMerges,
    authorsById,
    topicGate,
    admissions,
    relevance,
  };
}

/**
 * #1081: folds a republication (the 2020 CACM record of "Generative
 * Adversarial Networks") into the node of the earlier version, once the BFS
 * has admitted every node. The survivor keeps its own id, year, venue, DOI
 * and abstract, and shows the larger of the two citation counts (as R2-36
 * does for two sources of one count).
 *
 * The later record's edges are removed, not re-pointed (their evidence binds
 * its id). The cross-node pass, which runs next, reads the citing papers'
 * reference lists again and builds the citations of the later record as new
 * edges of the survivor (`versionMerges`, #1085). What the republished text
 * itself cites stays out: a 2014 paper does not cite 2018 work.
 *
 * Mutates its arguments; returns the number of folds.
 */
function foldReprints(ctx: {
  nodes: Map<string, ThemeGraphNode>;
  edges: ThemeEdge[];
  authorsById: ReadonlyMap<string, unknown>;
  seedIds: ReadonlySet<string>;
  onTopic: Set<string>;
  provisional: Set<string>;
  versionMerges: VersionMerge[];
  logger?: FetchRelatedDeps["logger"];
}): number {
  const { nodes, edges, onTopic, provisional, versionMerges, logger } = ctx;
  const papers = new Map(
    [...nodes].map(([id, n]) => [id, { ...n, authors: ctx.authorsById.get(id) ?? n.authors }]),
  );
  const { folds, kept } = findReprintFolds(papers, ctx.seedIds);
  for (const { survivor, merged } of kept) {
    logger?.warn(`republication: ${merged} is a later record of ${survivor}, kept (it is a seed)`);
  }
  for (const { survivor, merged } of folds) {
    const [to, from] = [nodes.get(survivor)!, nodes.get(merged)!];
    const [own, later] = [Number(to.citation_count) || 0, Number(from.citation_count) || 0];
    to.citation_count = Math.max(own, later);
    // The source belongs to the count that is shown (absent = OpenAlex).
    if (later > own) {
      if (from.citation_count_source === undefined) delete to.citation_count_source;
      else to.citation_count_source = from.citation_count_source;
    }
    nodes.delete(merged);
    const before = edges.length;
    edges.splice(0, before, ...edges.filter((e) => e.src !== merged && e.dst !== merged));
    if (onTopic.delete(merged)) {
      onTopic.add(survivor);
      provisional.delete(survivor);
    }
    provisional.delete(merged);
    // A record folded into `merged` earlier now belongs to the survivor.
    for (const m of versionMerges) if (m.survivor === merged) m.survivor = survivor;
    versionMerges.push({
      rule: REPRINT_RULE,
      survivor,
      merged,
      survivor_title: String(to.title ?? ""),
      merged_title: String(from.title ?? ""),
    });
    logger?.warn(
      `republication: folded ${merged} (${from.year}) into ${survivor} (${to.year}); removed ${before - edges.length} edge(s) of the later record`,
    );
  }
  return folds.length;
}

/**
 * R2-2d second stage of support admission, run after the cross-node pass
 * has linked in-graph citations: a provisional node (support-admitted
 * reference, or a citing paper that names the theme only in its abstract)
 * stays only if at least `minSupport` distinct on-topic NON-seed nodes
 * link to it.
 * At the CI depth of 1 the deferred pass only ever sees seeds citing a
 * candidate, and two seeds citing the same generic paper (an init
 * scheme, a dataset) says nothing about the theme; on-topic papers
 * beyond the seeds citing it does. Mutates `nodes`; returns the
 * remaining edges and the dropped IDs.
 */
export function confirmSupportAdmissions(
  nodes: Map<string, ThemeGraphNode>,
  edges: readonly ThemeEdge[],
  options: {
    seedIds: ReadonlySet<string>;
    provisional: ReadonlySet<string>;
    onTopicIds: ReadonlySet<string>;
    minSupport: number;
  },
): { edges: ThemeEdge[]; dropped: string[] } {
  const { seedIds, provisional, onTopicIds, minSupport } = options;
  const lenders = (id: string): number => {
    const set = new Set<string>();
    for (const e of edges) {
      const other = e.src === id ? e.dst : e.dst === id ? e.src : null;
      if (other === null || other === id) continue;
      if (seedIds.has(other) || provisional.has(other) || !onTopicIds.has(other)) continue;
      set.add(other);
    }
    return set.size;
  };
  const dropped = [...provisional].filter(
    (id) => nodes.has(id) && !seedIds.has(id) && lenders(id) < minSupport,
  );
  if (dropped.length === 0) return { edges: [...edges], dropped };
  const gone = new Set(dropped);
  for (const id of dropped) nodes.delete(id);
  return { edges: edges.filter((e) => !gone.has(e.src) && !gone.has(e.dst)), dropped };
}

/** R2-30: relations that state a lineage claim (policy `strong_relations`). */
const WEAK_ENTRY_STRONG_RELATIONS: ReadonlySet<string> = new Set([
  "extends",
  "successor",
  "supersedes",
  "contrasts",
]);
/** R2-30: classification methods that carry no quoted cue: a reference-list
 * hit, a year/citation guess, or the allowlist's canonical-paper default. */
const WEAK_ENTRY_NON_CUE_METHODS: ReadonlySet<string> = new Set([
  "api_citation",
  "citation_heuristic",
  "year_cite",
  "foundational_allowlist",
]);

function edgeMethod(e: ThemeEdge): string {
  const cls = (e.provenance as Record<string, unknown> | null)?.classification;
  const m = cls && typeof cls === "object" ? (cls as Record<string, unknown>).method : null;
  return typeof m === "string" ? m : "";
}

/** One node the weak-entry check turned away, and why. */
export interface WeakEntryDrop {
  id: string;
  /** `single-link` = about the theme, but fewer than two in-graph links;
   * `uncorroborated` = theme mentioned in passing, no corroborated
   * non-seed neighbour. */
  rule: "single-link" | "uncorroborated";
  z: number | null;
}

/**
 * R2-30 (design 42): corroboration for nodes the topic gate let in on a
 * WEAK match, run after the cross-node pass (the only point at which a
 * node's links beyond its entry seed are known; at CI depth 1 every node
 * entered through a seed).
 *
 * A node is weak when the gate admitted it on a theme-term match with an
 * embedding score below `zHi`: the term alone said "related". (Under the
 * term-only fallback no z exists and the check does not run.) Such a node needs evidence beyond the one
 * citation that brought it in, scaled to how much the paper itself is
 * about the theme:
 *  - about the theme (title `TopicScope.role === "subject"`, or an
 *    abstract that names it in its first sentence / twice,
 *    `abstractIsAboutTheme`): at least two distinct in-graph neighbours
 *    that are not themselves passing-mention weak nodes, or the
 *    corroboration below — one paper citing
 *    one seed once (a radar activity-recognition model built on a ViT
 *    block) is a user of the theme, not part of its lineage;
 *  - theme mentioned only in passing: at least one corroborated NON-seed
 *    neighbour — a node admitted with z >= zHi, a weak node that passes
 *    on its own, or (transitively) another passing-mention node
 *    corroborated this way. Seed links do not count: a general paper cited
 *    by a seed for a side remark (DeepSeek-V3.2's sparse attention in a
 *    FlashAttention paper) or citing two seeds (a continual-learning gate
 *    citing two MoE papers) says nothing about the theme — the R2-2d rule
 *    for support admissions, applied to them.
 * Either way an edge that states a lineage claim backed by a quoted cue
 * (extends/successor/supersedes/contrasts, not `api_citation`/heuristic/
 * allowlist) is enough on its own. Seeds, support admissions (confirmed
 * by {@link confirmSupportAdmissions}) and nodes admitted with
 * z >= zHi are never checked. Iterates to a fixed point (a drop can take
 * a neighbour's second link). Mutates `nodes`.
 */
export function confirmWeakAdmissions(
  nodes: Map<string, ThemeGraphNode>,
  edges: readonly ThemeEdge[],
  options: {
    seedIds: ReadonlySet<string>;
    admissions: ReadonlyMap<string, NodeAdmission>;
    scope: TopicScope;
  },
): { edges: ThemeEdge[]; dropped: WeakEntryDrop[] } {
  const { seedIds, admissions, scope } = options;
  const zHi = scope.options.zHi;
  /** "title" = about the theme (title or abstract); "abstract" = mentions
   * it only in passing. */
  const weak = new Map<string, "title" | "abstract">();
  for (const [id, node] of nodes) {
    if (seedIds.has(id)) continue;
    const a = admissions.get(id);
    if (a === undefined || a.path === "support" || a.why === "support") continue;
    // Only when the embedding gate scored the node: under the term-only
    // fallback (`meta.topic_gate.method = "terms"`) z is unknown and the
    // check stays off rather than treating every node as weak.
    if (a.z === null || a.z >= zHi) continue;
    weak.set(id, (a.aboutTheme ?? aboutTheme(scope, node)) ? "title" : "abstract");
  }
  /** Non-weak non-seed nodes: self-evidently on topic (z >= zHi), or
   * nodes the gate did not record (kept only if their title is about
   * the theme). Support admissions never lend (R2-2d). */
  const strongLender = (id: string): boolean => {
    if (seedIds.has(id) || weak.has(id)) return false;
    const a = admissions.get(id);
    if (a !== undefined) return a.why !== "support";
    const node = nodes.get(id);
    return node !== undefined && scope.role(node) === "subject";
  };
  let live = [...edges];
  const dropped: WeakEntryDrop[] = [];
  for (let changed = true; changed; ) {
    changed = false;
    const neighbours = new Map<string, Set<string>>();
    const cue = new Set<string>();
    for (const e of live) {
      if (e.src === e.dst || !nodes.has(e.src) || !nodes.has(e.dst)) continue;
      const isCue =
        WEAK_ENTRY_STRONG_RELATIONS.has(e.relation) &&
        !WEAK_ENTRY_NON_CUE_METHODS.has(edgeMethod(e));
      for (const [self, other] of [
        [e.src, e.dst],
        [e.dst, e.src],
      ] as const) {
        if (!neighbours.has(self)) neighbours.set(self, new Set());
        neighbours.get(self)!.add(other);
        if (isCue) cue.add(self);
      }
    }
    const nb = (id: string): string[] => [...(neighbours.get(id) ?? [])];
    // Weak nodes that pass on their own: a quoted lineage cue, or (title
    // about the theme) two or more in-graph links not counting
    // abstract-only weak nodes (they vouch for nothing until vouched for,
    // so weak nodes cannot hold each other up).
    const passes = (id: string): boolean =>
      cue.has(id) ||
      (weak.get(id) === "title" && nb(id).filter((x) => weak.get(x) !== "abstract").length >= 2);
    // Corroboration spreads from self-evidently on-topic NON-seed nodes
    // through weak nodes that are themselves corroborated (CayleyNets,
    // whose title the term list misses, still vouches for the ARMA graph
    // filter it cites); never through seeds alone. It also satisfies a
    // node about the theme: that kind is never held to more than a
    // passing mention.
    const lenders = new Set<string>();
    for (const id of nodes.keys()) {
      if (strongLender(id) || (weak.has(id) && passes(id))) lenders.add(id);
    }
    for (let grew = true; grew; ) {
      grew = false;
      for (const id of weak.keys()) {
        if (lenders.has(id) || !nodes.has(id)) continue;
        if (nb(id).some((x) => lenders.has(x))) {
          lenders.add(id);
          grew = true;
        }
      }
    }
    const gone = new Set<string>();
    for (const [id, kind] of weak) {
      if (!nodes.has(id) || passes(id)) continue;
      if (nb(id).length === 0) continue; // edgeless nodes: pruneEdgelessNodes' job
      if (lenders.has(id)) continue;
      gone.add(id);
      dropped.push({
        id,
        rule: kind === "title" ? "single-link" : "uncorroborated",
        z: admissions.get(id)?.z ?? null,
      });
    }
    if (gone.size > 0) {
      changed = true;
      for (const id of gone) {
        nodes.delete(id);
        weak.delete(id);
      }
      live = live.filter((e) => !gone.has(e.src) && !gone.has(e.dst));
    }
  }
  return { edges: live, dropped };
}

/** One node {@link confirmPreSeedEmbeddingAdmissions} turned away. */
export interface PreSeedDrop {
  id: string;
  year: number;
  z: number | null;
}

/**
 * R2-35 (design 41): papers from well before the theme that never name it.
 * A node the gate admitted on the embedding alone (`why === "embedding"`:
 * z >= zHi, no theme term — derived acronyms included — in its title or
 * abstract) whose year is more than `scope.options.preSeedYears` before
 * the earliest seed is kept only when an edge to a lexically anchored node
 * (a seed, a term match, anything that is not itself such a candidate)
 * states a lineage claim backed by a quoted cue
 * (extends/successor/supersedes/contrasts, not `api_citation`/heuristic/
 * allowlist). Background citations do not count, however many: a classic
 * of a neighbouring field (an optimizer, 2013-16 speaker adaptation of
 * DNN acoustic models in a LoRA theme) is cited as background by many
 * on-topic papers — the reason co-citation support is off (doc 42) — and
 * the embedding rates it close because it shares the theme's vocabulary
 * ("low-rank", "adaptation"). Candidates never vouch for each other.
 * Run after the cross-node pass. Mutates `nodes`.
 */
export function confirmPreSeedEmbeddingAdmissions(
  nodes: Map<string, ThemeGraphNode>,
  edges: readonly ThemeEdge[],
  options: {
    seedIds: ReadonlySet<string>;
    admissions: ReadonlyMap<string, NodeAdmission>;
    scope: TopicScope;
  },
): { edges: ThemeEdge[]; dropped: PreSeedDrop[] } {
  const { seedIds, admissions, scope } = options;
  const gap = scope.options.preSeedYears;
  if (gap === null || !Number.isFinite(gap)) return { edges: [...edges], dropped: [] };
  const seedYears = [...seedIds]
    .map((id) => yearOf(nodes.get(id)))
    .filter((y): y is number => y !== null);
  if (seedYears.length === 0) return { edges: [...edges], dropped: [] };
  const cutoff = Math.min(...seedYears) - gap;
  const candidates = new Map<string, number>();
  for (const [id, node] of nodes) {
    if (seedIds.has(id)) continue;
    const a = admissions.get(id);
    if (a === undefined || a.why !== "embedding") continue;
    const year = yearOf(node);
    if (year === null || year >= cutoff) continue;
    if (scope.isOnTopic(node)) continue; // a term the admission-time text lacked
    candidates.set(id, year);
  }
  if (candidates.size === 0) return { edges: [...edges], dropped: [] };
  const held = new Set<string>();
  for (const e of edges) {
    if (!WEAK_ENTRY_STRONG_RELATIONS.has(e.relation)) continue;
    if (WEAK_ENTRY_NON_CUE_METHODS.has(edgeMethod(e))) continue;
    for (const [self, other] of [
      [e.src, e.dst],
      [e.dst, e.src],
    ] as const) {
      if (candidates.has(self) && nodes.has(other) && !candidates.has(other)) held.add(self);
    }
  }
  const dropped: PreSeedDrop[] = [];
  for (const [id, year] of candidates) {
    if (held.has(id)) continue;
    nodes.delete(id);
    dropped.push({ id, year, z: admissions.get(id)?.z ?? null });
  }
  if (dropped.length === 0) return { edges: [...edges], dropped };
  const gone = new Set(dropped.map((d) => d.id));
  return { edges: edges.filter((e) => !gone.has(e.src) && !gone.has(e.dst)), dropped };
}

export interface AddCrossNodeEdgesOptions {
  seedIds?: ReadonlySet<string>;
  cohortMinYear?: number | null;
  provider: LLMProvider | null;
  strictMode: string;
  /** R2-10: see {@link RunBfsOptions.s2Relations}. */
  s2Relations?: S2RelationContext | null;
  /** R2-24: see {@link RunBfsOptions.apiCitations}. */
  apiCitations?: boolean;
  /** R2-24: incremented with this pass's `api_citation` edges and pairs
   * whose S2 lookup failed (no-LLM mode only). */
  apiStats?: { apiCitations: number; s2Unreachable: number };
  /** R2-28: Crossref reference lists for citing nodes that neither
   * OpenAlex nor S2 has a list for (`null`/omitted = off). */
  crossref?: CrossrefReferenceSource | null;
  /** R2-77: when given, every OpenAlex reference of a graph node that is
   * NOT in the graph is tallied here (with the citing node), for
   * {@link addInfluentialClassics}. Observation only: the pass adds the
   * same edges either way. */
  outsideReferences?: OutsideReferenceTally | null;
  /** R2-77: when given, counts what the pass read (log only; the pass
   * adds the same edges either way). */
  stats?: CrossNodeStats | null;
  /** #1085: records the BFS folded into a graph node by an explicit fallback
   * rule (`BFSResult.versionMerges`). A reference to the folded record's id
   * is a citation of the node it was folded into. */
  versionMerges?:
    | readonly (Pick<VersionMerge, "merged" | "survivor"> & Partial<Pick<VersionMerge, "rule">>)[]
    | null;
}

/** R2-77: what one cross-node walk read. `failed` = citing nodes whose
 * OpenAlex/S2 reference list could not be read completely (thrown or
 * partial): their references are missing from the edges AND from the
 * outside-reference tally. */
export interface CrossNodeStats {
  /** Reference lists asked for through `fetchRelated`. */
  lists: number;
  /** ...of which were not in the relation cache (= network requests). */
  uncached: number;
  failed: number;
  /** In-graph pairs handed to the classifier (S2 lookups when S2
   * relations are on). */
  pairs: number;
}

export function emptyCrossNodeStats(): CrossNodeStats {
  return { lists: 0, uncached: 0, failed: 0, pairs: 0 };
}

/** A graph node as the paper dict the classifiers take (`paperId` = id). */
function nodeAsPaper(id: string, node: ThemeGraphNode | undefined): Paper {
  return { ...(node as unknown as Record<string, unknown>), paperId: id } as unknown as Paper;
}

/** #1081: a reference to a republished record, described as the node it was
 * folded into. The two are years apart, so the later record's year and DOI
 * must not reach the edge's sentence or the citation lookup. */
function asSurvivor(ref: Paper, node: ThemeGraphNode): Paper {
  return {
    ...ref,
    title: node.title,
    year: node.year,
    venue: node.venue,
    citationCount: node.citation_count,
    abstract: node.short_abstract ?? "",
    externalIds: {
      ...(node.arxiv_id ? { ArXiv: node.arxiv_id } : {}),
      ...(node.doi ? { DOI: node.doi } : {}),
    },
  } as Paper;
}

/** #669: the records the cross-node pass looks each node up with, in its
 * order (an OpenAlex node as stored; an S2-id node as `nodeAsPaper`). */
/**
 * #1037: the citing papers the descendants pass will most likely look up
 * for `seed`, in its order, from the seed's pool citations list — the
 * pass's own steps (gate text, off-topic filter, fold onto a known node,
 * repeats, list-local title fold, the descendant gate, influential first by
 * the larger citation count, `descWidth`) with the state known before the
 * ancestors walk (`nodes` = the seeds). Pure: it records nothing (no fold
 * count, no near-threshold note, no gate observer, no pending entry). It
 * can differ from the pass where the walk changes that state (a child
 * folded onto or equal to an ancestor node): such a guess is only an
 * unused read-ahead answer.
 */
export function predictDescendantChildren(
  seed: Paper,
  list: readonly Paper[],
  ctx: {
    maxSeedCite: number;
    descWidth: number;
    scope: TopicScope | null;
    relevance: Pick<TopicRelevance, "z"> | null;
    nodes: ReadonlyMap<string, unknown>;
    titles: TitleIdentity;
  },
): Paper[] {
  const sid = seed.paperId;
  const { nodes, titles, scope, relevance } = ctx;
  let all = list.filter((c) => hasGateText(c));
  all = filterOffTopicRefs(all, { maxSeedCite: ctx.maxSeedCite });
  const seen = new Set<string>();
  const canon: Paper[] = [];
  for (const p of all) {
    let paper = p;
    if (p.paperId && !nodes.has(p.paperId)) {
      const hit = titles.resolveWithRule(p)?.id ?? null;
      if (hit !== null && nodes.has(hit)) paper = { ...p, paperId: hit };
    }
    if (!paper.paperId || paper.paperId === sid || seen.has(paper.paperId)) continue;
    seen.add(paper.paperId);
    canon.push(paper);
  }
  const local = new TitleIdentity();
  const kept: Paper[] = [];
  for (const c of canon) {
    if (!nodes.has(c.paperId) && local.resolveWithRule(c) !== null) continue;
    const admitted =
      scope === null ||
      nodes.has(c.paperId) ||
      scope.predictsDescendant(c, relevance?.z(c.paperId)) !== null;
    if (!admitted) continue;
    local.register(c.paperId, c);
    kept.push(c);
  }
  const influential = kept.filter((c) => c._is_influential !== false);
  const nonInfluential = kept.filter((c) => c._is_influential === false);
  return [
    ...sortByCitationDesc(influential, bestCitationCount),
    ...sortByCitationDesc(nonInfluential, bestCitationCount),
  ]
    .slice(0, ctx.descWidth)
    .filter((c) => c.paperId && c.paperId !== sid);
}

function crossNodeCitingRecords(
  nodes: ReadonlyMap<string, ThemeGraphNode>,
  ids: readonly string[] = [...nodes.keys()],
): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const id of ids) {
    const node = nodes.get(id);
    if (node === undefined) continue;
    out.push(
      id.startsWith("openalex:")
        ? (node as unknown as Record<string, unknown>)
        : (nodeAsPaper(id, node) as unknown as Record<string, unknown>),
    );
  }
  return out;
}

function yearOf(node: ThemeGraphNode | undefined): number | null {
  const y = node?.year;
  return typeof y === "number" && Number.isInteger(y) ? y : null;
}

export interface AddInfluentialClassicsOptions {
  /** #810: near-threshold gate decisions are reported here. */
  nearThreshold?: NearThresholdLog;
  /** Filled by {@link addCrossNodeEdges} (`outsideReferences`). */
  tally: OutsideReferenceTally;
  scope: TopicScope;
  /** The BFS pool's embedding scores (`BFSResult.relevance`). */
  relevance: TopicRelevance | null;
  maxSeedCite: number;
  /** `BFSResult.admissions`; a classic is recorded with `path: "classic"`. */
  admissions: Map<string, NodeAdmission>;
  currentYear: number;
  provider: LLMProvider | null;
  strictMode: string;
  s2Relations?: S2RelationContext | null;
  apiCitations?: boolean;
  apiStats?: { apiCitations: number; s2Unreachable: number };
  minRefs?: number;
  minShare?: number;
  denylistPath?: string;
  ceilingExemptPath?: string;
  logger?: { warn: (msg: string) => void; info?: (msg: string) => void };
  /** Citing nodes whose reference list the tallying cross-node pass could
   * not read (`CrossNodeStats.failed`): the counts are then a lower bound
   * and a WARN says so. Admission is unchanged. */
  tallyFailures?: number;
  /** R2-76 (#672): graph nodes the build's dataset exclusion will remove
   * (`datasetExclusions`, seeds never included). They count neither as
   * citers nor toward the node count of the admission bar, i.e. the bar
   * is applied to the graph as it is published. Omitted = none. */
  datasetNodeIds?: ReadonlySet<string> | null;
  /** #689: arXiv HTML pages the citing-node -> classic pairs may FETCH
   * (pages already parsed this run or cached pairs stay free). Default 0:
   * those pairs keep their S2 contexts (or stay plain citations) and never
   * wait for the 15 s arXiv pacer; `Infinity` = the build's source as is.
   * The CLI reads `PAPERPILOT_CLASSICS_ARXIV_MAX_FETCHES`. */
  arxivMaxFetches?: number;
  /** #1081: see {@link BFSResult.authorsById}. */
  authorsById?: ReadonlyMap<string, unknown> | null;
  /** #1085: see {@link AddCrossNodeEdgesOptions.versionMerges}. */
  versionMerges?: AddCrossNodeEdgesOptions["versionMerges"];
  /** What the classics' own cross-node walk needs (the build's network
   * deps). Absent/null = no walk: only the edges from the citing nodes. */
  crossNode?: {
    deps: FetchRelatedDeps;
    completeness?: BuildCompletenessForExpansion | null;
    crossref?: CrossrefReferenceSource | null;
  } | null;
}

export interface InfluentialClassicsResult {
  admitted: { id: string; refs: number }[];
  /** Edges from the graph nodes that cite an admitted classic. */
  edgesAdded: number;
  /** Edges the classics' own cross-node walk added (a classic citing
   * another classic or an older graph node). */
  walkEdges: number;
  /** What that walk read; `null` when it did not run. */
  walk: CrossNodeStats | null;
  /** arXiv HTML pages fetched during the whole pass (network requests;
   * only the citing-node -> classic pairs can ask, the walk skips it). */
  arxivFetches: number;
  /** #689: citing-node -> classic pairs whose arXiv page was not fetched
   * because of {@link AddInfluentialClassicsOptions.arxivMaxFetches}
   * (with a finite cap > 0; with 0 HTML is not asked at all). */
  arxivCapSkips: number;
}

/** R2-77: the tally and node count as the published graph will see them:
 * citers the dataset exclusion removes are dropped (entries left with no
 * citer too). The same map when nothing is excluded. */
export function tallyWithoutCiters(
  tally: OutsideReferenceTally,
  drop: ReadonlySet<string> | null | undefined,
): OutsideReferenceTally {
  if (drop === null || drop === undefined || drop.size === 0) return tally;
  const out: OutsideReferenceTally = new Map();
  for (const [id, { paper, citers }] of tally) {
    const kept = new Set([...citers].filter((c) => !drop.has(c)));
    if (kept.size > 0) out.set(id, { paper, citers: kept });
  }
  return out;
}

/** #689: a view of the build's arXiv HTML source that fetches at most
 * `cap` new pages (pages parsed this run and cached pairs stay free; a
 * refused pair answers `budget`, like the source's own run budget). */
function cappedArxivHtml(
  html: NonNullable<S2RelationContext["arxivHtml"]>,
  cap: number,
  onSkip: () => void,
): NonNullable<S2RelationContext["arxivHtml"]> {
  let fetched = 0;
  const view = Object.create(html) as NonNullable<S2RelationContext["arxivHtml"]>;
  view.contexts = async (arxivId, cited) => {
    if (html.needsFetch(arxivId, cited)) {
      if (fetched >= cap) {
        onSkip();
        return { kind: "none", reason: "budget" };
      }
      fetched += 1;
    }
    return html.contexts(arxivId, cited);
  };
  return view;
}

/** #1081: the same candidates, with the earlier version of a republished
 * work moved in front of the later one. A later record is left out only when
 * the earlier one is a node, so the earlier one is judged first; when the gate
 * keeps it out, the later one can still enter. */
function earlierVersionFirst(candidates: readonly ClassicCandidate[]): ClassicCandidate[] {
  const papers = new Map(candidates.map((c) => [c.paper.paperId, c.paper]));
  const out = [...candidates];
  const at = (id: string) => out.findIndex((c) => c.paper.paperId === id);
  for (const { survivor, merged } of findReprintFolds(papers, new Set()).folds) {
    const [from, to] = [at(survivor), at(merged)];
    if (from > to) out.splice(to, 0, ...out.splice(from, 1));
  }
  return out;
}

/**
 * R2-77 (#674): admit the field's influential classics that the #209
 * citation ceiling kept out (see `influentialClassics.ts` for the
 * criterion). Run right after the cross-node pass. Each admitted paper
 * gets an edge from every graph node that cites it, classified like any
 * other pair. Then (with `crossNode`) the cross-node walk runs with the
 * admitted classics as the citing papers, so edges among the classics and
 * from a classic to older graph nodes exist too. Mutates `nodes`, `edges`
 * and `admissions`; adds nothing (and makes no request) when no candidate
 * qualifies. Without an active topic gate nothing is admitted.
 */
export async function addInfluentialClassics(
  nodes: Map<string, ThemeGraphNode>,
  edges: ThemeEdge[],
  options: AddInfluentialClassicsOptions,
): Promise<InfluentialClassicsResult> {
  const { scope, relevance, admissions, provider, strictMode } = options;
  const result: InfluentialClassicsResult = {
    admitted: [],
    edgesAdded: 0,
    walkEdges: 0,
    walk: null,
    arxivFetches: 0,
    arxivCapSkips: 0,
  };
  const admitted = result.admitted;
  if (!scope.options.gate) return result;
  if ((options.tallyFailures ?? 0) > 0) {
    options.logger?.warn(
      `influential classics: reference counts incomplete: ${options.tallyFailures} graph node(s) whose reference list failed in the cross-node pass are not counted (admission unchanged)`,
    );
  }
  // R2-77 (#677 review): count on the graph as published, without the
  // dataset papers the build removes afterwards.
  const dropped = options.datasetNodeIds ?? null;
  let nodeCount = nodes.size;
  if (dropped !== null) for (const id of dropped) if (nodes.has(id)) nodeCount -= 1;
  const tally = tallyWithoutCiters(options.tally, dropped);
  const nearMiss: ClassicCandidate[] = [];
  const candidates = selectClassicCandidates(tally, {
    nodeCount,
    maxSeedCite: options.maxSeedCite,
    minRefs: options.minRefs,
    minShare: options.minShare,
    denylistPath: options.denylistPath,
    ceilingExemptPath: options.ceilingExemptPath,
    nearMiss,
  });
  if (nearMiss.length > 0) {
    const need = requiredLineageRefs(nodeCount, options.minRefs, options.minShare);
    for (const { paper, citers } of nearMiss) {
      options.logger?.info?.(
        `influential classics: near-threshold candidate ${paper.paperId} (refs from lineage=${citers.length}, need ${need} of ${nodeCount}) ${JSON.stringify(String(paper.title ?? "").slice(0, 80))}`,
      );
    }
  }
  if (candidates.length === 0) return result;
  let edgesAdded = 0;
  const counter = llmCounter(provider, options.apiCitations ?? false);
  const s2 = options.s2Relations ?? null;
  const html = s2?.arxivHtml ?? null;
  // #689: the citing-node -> classic pairs read arXiv HTML only up to
  // `arxivMaxFetches` new pages (default none): run 47642802294 spent
  // ~5 min of its classics step behind the 15 s arXiv pacer for them.
  const cap = Math.max(0, options.arxivMaxFetches ?? 0);
  const capped =
    html === null || cap === Number.POSITIVE_INFINITY
      ? html
      : cap === 0
        ? null
        : cappedArxivHtml(html, cap, () => {
            result.arxivCapSkips += 1;
          });
  // #1206: the pages counted here are this pass's own, so with any allowed the
  // pages queued before are finished first and the pairs wait, as they did.
  const ownPages = capped !== null && (s2?.arxivBackground ?? null) !== null;
  const pairS2: S2RelationContext | null =
    s2 !== null && (capped !== html || ownPages)
      ? { ...s2, arxivHtml: capped, arxivBackground: null }
      : s2;
  let fetchesBefore = capped?.stats.fetches ?? 0;
  try {
    if (ownPages) {
      await s2?.arxivBackground?.drain();
      fetchesBefore = capped?.stats.fetches ?? 0;
    }
    const titles = new TitleIdentity();
    for (const [id, node] of nodes) titles.register(id, node as unknown as Record<string, unknown>);
    if (relevance !== null) await relevance.ensure(candidates.map((c) => c.paper));
    const existing = new Set(edges.map((e) => `${e.src}\u0000${e.dst}`));
    // #1081: every author of each node, the classics admitted below included
    // (a node keeps five; the republication rule compares all of them).
    const authorsById = new Map(options.authorsById ?? []);
    for (const { paper, citers } of earlierVersionFirst(candidates)) {
      const id = paper.paperId;
      if (nodes.has(id)) continue;
      const refs = citers.length;
      // #706: resolveWithRule (not resolve) so a versioned-title or
      // short-title twin never becomes a second node here either. The
      // candidate is discarded, not merged into the graph, so this is
      // logged only — nothing lands in `meta.version_merges`.
      const twin = titles.resolveWithRule(paper);
      if (twin !== null) {
        options.logger?.info?.(
          `topic gate: influential classic candidate ${id} is another record of ${twin.id} (refs from lineage=${refs}, rule=${twin.rule})`,
        );
        continue;
      }
      // #1081: nor does a later republication of a node. (An earlier record
      // of a node is admitted as before; the build then logs the pair.)
      const original = [...nodes].find(
        ([nid, n]) =>
          Number(n.year) < Number(paper.year) &&
          isReprintPair({ ...n, authors: authorsById.get(nid) ?? n.authors }, paper),
      );
      if (original !== undefined) {
        options.logger?.info?.(
          `topic gate: influential classic candidate ${id} is another record of ${original[0]} (refs from lineage=${refs}, rule=${REPRINT_RULE})`,
        );
        continue;
      }
      const z = relevance?.z(id) ?? null;
      const why = scope.admits(paper, 0, z);
      noteNearThreshold(
        options.nearThreshold,
        "influential-classic",
        id,
        z,
        scope,
        () => scope.admitThresholds(paper, 0),
        why !== null,
      );
      if (why === null) {
        options.logger?.info?.(
          `topic gate: influential classic candidate ${id} kept out by the gate (refs from lineage=${refs}, z=${z === null ? "-" : z.toFixed(2)})`,
        );
        continue;
      }
      nodes.set(id, toThemeNode(paper, { trending: isTrending(paper, options.currentYear) }));
      titles.register(id, paper);
      authorsById.set(id, paper.authors);
      // #676: the walk below reads this classic's S2 reference list; queue
      // it now (a later pass) so the read-ahead can fetch it in the arXiv
      // waits of the citing-node pairs. A no-op when the read-ahead is off
      // or closed.
      if (options.crossNode) s2?.source.readAhead?.(crossNodeCitingRecords(nodes, [id]), 1);
      admissions.set(id, {
        path: "classic",
        why,
        z,
        anchor: citers[0] ?? "",
        aboutTheme: aboutTheme(scope, paper),
      });
      admitted.push({ id, refs });
      options.logger?.warn(
        `topic gate: admitted influential classic ${id} (refs from lineage=${refs}, z=${z === null ? "-" : z.toFixed(2)}, ${why}) ${JSON.stringify(String(paper.title ?? "").slice(0, 80))}`,
      );
      for (const citingId of citers) {
        const citingNode = nodes.get(citingId);
        if (citingNode === undefined) continue;
        const edgeKey = `${id}\u0000${citingId}`;
        if (existing.has(edgeKey)) continue;
        const cls = await classifyPair(
          paper,
          paper,
          citingNode as unknown as Record<string, unknown>,
          counter,
          strictMode,
          pairS2,
        );
        if (cls === null) continue;
        pushEdge(edges, cls, {
          srcId: id,
          dstId: citingId,
          parent: paper,
          child: citingNode as unknown as Record<string, unknown>,
          intentRecord: paper,
          provider,
        });
        existing.add(edgeKey);
        edgesAdded += 1;
      }
    }
    result.edgesAdded = edgesAdded;
    // The classics' own reference lists: the cross-node walk with them as
    // the citing papers (the first pass ran before they were nodes). In
    // admission order, which is deterministic (refs desc, then id; the
    // earlier version of a republished pair first).
    if (admitted.length > 0 && options.crossNode) {
      const walk = emptyCrossNodeStats();
      const nodeIds = new Set(nodes.keys());
      const walkTitles = new TitleIdentity();
      for (const [id, n] of nodes) walkTitles.register(id, n as unknown as Record<string, unknown>);
      // #677 review: no arXiv HTML for pairs a classic cites (keeps the
      // cold run short; such a pair keeps its S2 contexts or stays a plain
      // citation). Same context otherwise, deferred pairs included.
      const walkS2: S2RelationContext | null =
        pairS2 !== null && pairS2.arxivHtml !== null && pairS2.arxivHtml !== undefined
          ? { ...pairS2, arxivHtml: null }
          : pairS2;
      // #676: the classics' S2 reference lists, now the current pass (queued
      // at admission; see above).
      s2?.source.readAhead?.(
        crossNodeCitingRecords(
          nodes,
          admitted.map((a) => a.id),
        ),
        0,
      );
      try {
        result.walkEdges = await crossNodeWalk(
          admitted.map((a) => a.id),
          {
            nodes,
            edges,
            options: {
              provider,
              strictMode,
              s2Relations: walkS2,
              crossref: options.crossNode.crossref ?? null,
              stats: walk,
              versionMerges: options.versionMerges ?? null,
            },
            counter,
            deps: options.crossNode.deps,
            completeness: options.crossNode.completeness ?? null,
            existing,
            nodeIds,
            titles: walkTitles,
            // The build's cross-node pass anchors every node (no seed /
            // cohort restriction); the same here.
            isAnchor: () => true,
          },
        );
      } finally {
        // `pending` is created lazily on the context: hand a list the copy
        // created back to the build's context (R2-20 batching).
        if (s2 !== null && walkS2 !== null && walkS2 !== s2 && walkS2.pending !== s2.pending) {
          s2.pending = walkS2.pending;
        }
      }
      result.walk = walk;
    }
  } finally {
    // The same for the citing-node pairs' copy (when the walk did not run).
    if (s2 !== null && pairS2 !== null && pairS2 !== s2 && pairS2.pending !== undefined) {
      s2.pending ??= pairS2.pending;
    }
    result.edgesAdded = edgesAdded;
    result.arxivFetches = (capped?.stats.fetches ?? 0) - fetchesBefore;
    if (options.apiStats) {
      options.apiStats.apiCitations += counter.apiCitationEdges;
      options.apiStats.s2Unreachable += counter.s2Unreachable;
    }
  }
  return result;
}

/** Find citation links between nodes already in the graph (#54/#55).
 * Returns the number of edges added; mutates `edges` in place.
 *
 * R2-13: a citing node whose OpenAlex reference list is empty (OpenAlex
 * has no `referenced_works` for many arXiv-only records, e.g. all three
 * FlashAttention papers) is also checked against its Semantic Scholar
 * reference list (`s2Relations.source`, cached in `s2_references.json`):
 * every other in-graph node that is not newer than it is looked up there,
 * seed-to-seed pairs included, and each pair S2 confirms is classified
 * like any other pair. Without `s2Relations` nothing changes. */
export async function addCrossNodeEdges(
  nodes: ReadonlyMap<string, ThemeGraphNode>,
  edges: ThemeEdge[],
  options: AddCrossNodeEdgesOptions,
  deps: FetchRelatedDeps,
  completeness?: BuildCompletenessForExpansion | null,
): Promise<number> {
  const counter = llmCounter(options.provider, options.apiCitations ?? false);
  try {
    return await crossNodePass(nodes, edges, options, counter, deps, completeness);
  } finally {
    if (options.apiStats) {
      options.apiStats.apiCitations += counter.apiCitationEdges;
      options.apiStats.s2Unreachable += counter.s2Unreachable;
    }
  }
}

async function crossNodePass(
  nodes: ReadonlyMap<string, ThemeGraphNode>,
  edges: ThemeEdge[],
  options: AddCrossNodeEdgesOptions,
  counter: LlmCounter,
  deps: FetchRelatedDeps,
  completeness?: BuildCompletenessForExpansion | null,
): Promise<number> {
  const { cohortMinYear = null } = options;
  const seedIds = options.seedIds ?? new Set<string>();
  const existing = new Set(edges.map((e) => `${e.src}\u0000${e.dst}`));
  const nodeIds = new Set(nodes.keys());
  const titles = new TitleIdentity();
  for (const [id, node] of nodes) titles.register(id, node as unknown as Record<string, unknown>);

  const isAnchor = (nid: string): boolean => {
    if (seedIds.has(nid)) return true;
    if (cohortMinYear === null) return true;
    const year = nodes.get(nid)?.year;
    return typeof year === "number" && Number.isInteger(year) && year >= cohortMinYear;
  };

  const citingIds = [...nodeIds];
  // #669: and their S2 reference lists, in the same order.
  options.s2Relations?.source.readAhead?.(crossNodeCitingRecords(nodes), 0);
  // #626: every list this pass reads is known now; read them ahead (same
  // requests, same order of consumption, see openalexPrefetch.ts).
  const prefetch =
    deps.openalexPrefetch?.start(
      "cross-node",
      citingIds.map((id) => ({
        paperId: id,
        kind: "references" as const,
        limit: CROSS_NODE_LIMIT,
      })),
      deps,
    ) ?? null;
  try {
    return await crossNodeWalk(citingIds, {
      nodes,
      edges,
      options,
      counter,
      deps,
      completeness,
      existing,
      nodeIds,
      titles,
      isAnchor,
    });
  } finally {
    prefetch?.close();
  }
}

async function crossNodeWalk(
  citingIds: readonly string[],
  ctx: {
    nodes: ReadonlyMap<string, ThemeGraphNode>;
    edges: ThemeEdge[];
    options: AddCrossNodeEdgesOptions;
    counter: LlmCounter;
    deps: FetchRelatedDeps;
    completeness?: BuildCompletenessForExpansion | null;
    existing: Set<string>;
    nodeIds: ReadonlySet<string>;
    titles: TitleIdentity;
    isAnchor: (nid: string) => boolean;
  },
): Promise<number> {
  const {
    nodes,
    edges,
    options,
    counter,
    deps,
    completeness,
    existing,
    nodeIds,
    titles,
    isAnchor,
  } = ctx;
  const { provider, strictMode } = options;
  const stats = options.stats ?? null;
  const foldedInto = new Map((options.versionMerges ?? []).map((m) => [m.merged, m.survivor]));
  /** Nodes that took in a republication: every folded reference to them is
   * described as the node (`asSurvivor`). */
  const republished = new Set(
    (options.versionMerges ?? []).filter((m) => m.rule === REPRINT_RULE).map((m) => m.survivor),
  );
  /** Classifies one in-graph citation and adds its edge. */
  const addPair = async (ref: Paper, citingId: string): Promise<number> => {
    const citingNode = nodes.get(citingId);
    if (stats !== null) stats.pairs += 1;
    const cls = await classifyPair(
      ref,
      ref,
      citingNode as unknown as Record<string, unknown>,
      counter,
      strictMode,
      options.s2Relations ?? null,
    );
    if (cls === null) return 0;
    pushEdge(edges, cls, {
      srcId: ref.paperId,
      dstId: citingId,
      parent: ref,
      child: citingNode as unknown as Record<string, unknown>,
      intentRecord: ref,
      provider,
    });
    existing.add(`${ref.paperId}\u0000${citingId}`);
    return 1;
  };
  // #1089: citations of a folded record, held until every direct citation
  // is known (see the end of this function).
  const rewired: { ref: Paper; citingId: string; mergedId: string }[] = [];
  let added = 0;
  for (const citingId of citingIds) {
    // R2-14: a node kept under its S2 id (S2 expansion fallback) is
    // checked against its S2 reference list, like an OpenAlex node with
    // no references — never through `fetchRelated`'s slow S2 path.
    if (options.s2Relations && !citingId.startsWith("openalex:")) {
      added += await addS2AndCrossrefEdges(citingId, {
        nodes,
        edges,
        existing,
        isAnchor,
        counter,
        strictMode,
        provider,
        s2: options.s2Relations,
        crossref: options.crossref ?? null,
      });
      continue;
    }
    let refs: Paper[];
    // R2-77: with `stats`, note whether this list is read completely (a
    // partial OpenAlex list is returned, not thrown, and reported through
    // the completeness ledger). Without `stats` the ledger is passed as is.
    let listFailed = false;
    let ledger = completeness;
    if (stats !== null) {
      stats.lists += 1;
      if (!relationCacheHit(deps.cacheDir, citingId, "references")) stats.uncached += 1;
      ledger = {
        expansionAttempted: () => completeness?.expansionAttempted(),
        expansionFailed: (reason?: string | null) => {
          listFailed = true;
          completeness?.expansionFailed(reason);
        },
        idsLeftOut: (ids: readonly string[]) => completeness?.idsLeftOut?.(ids),
      };
    }
    try {
      refs = await fetchRelated(citingId, "references", CROSS_NODE_LIMIT, deps, ledger);
    } catch (exc) {
      deps.logger?.warn(`cross-node: fetch_related failed for ${citingId}: ${String(exc)}`);
      if (stats !== null) stats.failed += 1;
      continue;
    }
    if (stats !== null && listFailed) stats.failed += 1;
    if (refs.length === 0 && options.s2Relations) {
      added += await addS2AndCrossrefEdges(citingId, {
        nodes,
        edges,
        existing,
        isAnchor,
        counter,
        strictMode,
        provider,
        s2: options.s2Relations,
        crossref: options.crossref ?? null,
      });
      continue;
    }
    for (const rawRef of refs) {
      // R2-2d: another ID of an in-graph work (preprint vs venue version).
      const byTitle = nodeIds.has(rawRef.paperId) ? null : titles.resolve(rawRef);
      // #1085: else the id of a record the BFS already folded into a node by
      // the versioned / short-title rules, which `resolve` (title only) does
      // not answer. Nothing new is judged the same paper here.
      const folded =
        byTitle === null && !nodeIds.has(rawRef.paperId)
          ? (foldedInto.get(rawRef.paperId) ?? null)
          : null;
      const alias = byTitle ?? (folded !== null && nodeIds.has(folded) ? folded : null);
      const ref = alias === null ? rawRef : { ...rawRef, paperId: alias };
      const refId = ref.paperId;
      if (!nodeIds.has(refId)) {
        if (options.outsideReferences)
          recordOutsideReference(options.outsideReferences, ref, citingId);
        continue;
      }
      if (refId === citingId) continue; // S2 self-loop anomaly
      if (!(isAnchor(citingId) || isAnchor(refId))) continue;
      const edgeKey = `${refId}\u0000${citingId}`;
      if (existing.has(edgeKey)) continue;
      if (byTitle === null && alias !== null) {
        rewired.push({
          ref: republished.has(alias) ? asSurvivor(ref, nodes.get(alias)!) : ref,
          citingId,
          mergedId: rawRef.paperId,
        });
        continue;
      }
      added += await addPair(ref, citingId);
    }
  }
  // #1085: the folded record can be a later version than the node, so the
  // citation is kept only where it cannot contradict the graph: never
  // against an existing edge, never to a node newer than the citing paper
  // (the same guards as the S2 / Crossref lists). #1089: "existing" = the
  // edges that need no rewiring, all known by now, so the result does not
  // depend on which paper was read first. Two rewired citations in opposite
  // directions are both added; `dropReversedEdges` keeps one, as it does for
  // two direct ones. The sort fixes which record speaks for a pair that was
  // cited through two folded ids.
  const direct = new Set(existing);
  rewired.sort(
    (a, b) =>
      codepointCompare(a.citingId, b.citingId) ||
      codepointCompare(a.ref.paperId, b.ref.paperId) ||
      codepointCompare(a.mergedId, b.mergedId),
  );
  for (const { ref, citingId } of rewired) {
    const refYear = yearOf(nodes.get(ref.paperId));
    const citingYear = yearOf(nodes.get(citingId));
    if (existing.has(`${ref.paperId}\u0000${citingId}`)) continue;
    if (direct.has(`${citingId}\u0000${ref.paperId}`)) continue;
    if (refYear !== null && citingYear !== null && refYear > citingYear) continue;
    added += await addPair(ref, citingId);
  }
  return added;
}

/** R2-13: in-graph references of `citingId` from its Semantic Scholar
 * reference list (used when OpenAlex has none). Returns edges added. */
async function addS2ReferenceEdges(
  citingId: string,
  ctx: {
    nodes: ReadonlyMap<string, ThemeGraphNode>;
    edges: ThemeEdge[];
    existing: Set<string>;
    isAnchor: (id: string) => boolean;
    counter: LlmCounter;
    strictMode: string;
    provider: LLMProvider | null;
    s2: S2RelationContext;
  },
): Promise<number> {
  const citingNode = ctx.nodes.get(citingId);
  const citing = nodeAsPaper(citingId, citingNode);
  const citingYear = yearOf(citingNode);
  let added = 0;
  for (const [refId, refNode] of ctx.nodes) {
    if (refId === citingId) continue;
    const refYear = yearOf(refNode);
    // A paper cannot cite a newer one (preprint dates aside): skip the
    // lookup rather than store a guaranteed miss.
    if (citingYear !== null && refYear !== null && refYear > citingYear) continue;
    if (!(ctx.isAnchor(citingId) || ctx.isAnchor(refId))) continue;
    const edgeKey = `${refId}\u0000${citingId}`;
    if (ctx.existing.has(edgeKey) || ctx.existing.has(`${citingId}\u0000${refId}`)) continue;
    const ref = nodeAsPaper(refId, refNode);
    const lookup = await ctx.s2.source.lookup(citing, ref);
    if (lookup.kind === "no_s2_data") return added; // whole list unavailable
    if (!lookup.signals.found) continue; // S2: citing does not cite ref
    const cls = await classifyPair(ref, ref, citing, ctx.counter, ctx.strictMode, ctx.s2);
    if (cls === null) continue;
    pushEdge(ctx.edges, cls, {
      srcId: refId,
      dstId: citingId,
      parent: ref,
      child: citing,
      intentRecord: ref,
      provider: ctx.provider,
    });
    ctx.existing.add(edgeKey);
    added += 1;
  }
  return added;
}

/** R2-13 S2 reference edges, then (R2-28) Crossref's list when neither
 * OpenAlex nor S2 has one (publisher-withheld): it restores the citations
 * (not their kind). */
async function addS2AndCrossrefEdges(
  citingId: string,
  ctx: Parameters<typeof addS2ReferenceEdges>[1] & { crossref: CrossrefReferenceSource | null },
): Promise<number> {
  let added = await addS2ReferenceEdges(citingId, ctx);
  const missing = ctx.s2.source.referenceListMissing?.(
    nodeAsPaper(citingId, ctx.nodes.get(citingId)) as unknown as Record<string, unknown>,
  );
  if (ctx.crossref && missing) {
    added += await addCrossrefReferenceEdges(citingId, { ...ctx, crossref: ctx.crossref });
  }
  return added;
}

/** R2-28: in-graph references of `citingId` from its Crossref reference
 * list (OpenAlex and S2 have none). Returns edges added. */
async function addCrossrefReferenceEdges(
  citingId: string,
  ctx: {
    nodes: ReadonlyMap<string, ThemeGraphNode>;
    edges: ThemeEdge[];
    existing: Set<string>;
    isAnchor: (id: string) => boolean;
    counter: LlmCounter;
    strictMode: string;
    provider: LLMProvider | null;
    s2: S2RelationContext;
    crossref: CrossrefReferenceSource;
  },
): Promise<number> {
  const citingNode = ctx.nodes.get(citingId);
  const citing = nodeAsPaper(citingId, citingNode);
  const doi = typeof citingNode?.doi === "string" ? citingNode.doi : null;
  if (!doi) return 0;
  const refs = await ctx.crossref.references(doi);
  if (refs === null) return 0;
  const citingYear = yearOf(citingNode);
  let added = 0;
  for (const [refId, refNode] of ctx.nodes) {
    if (refId === citingId) continue;
    const refYear = yearOf(refNode);
    if (citingYear !== null && refYear !== null && refYear > citingYear) continue;
    if (!(ctx.isAnchor(citingId) || ctx.isAnchor(refId))) continue;
    const edgeKey = `${refId}\u0000${citingId}`;
    if (ctx.existing.has(edgeKey) || ctx.existing.has(`${citingId}\u0000${refId}`)) continue;
    const ref = nodeAsPaper(refId, refNode);
    if (!listsPaper(refs, ref as unknown as Record<string, unknown>)) continue;
    const cls = await classifyPair(
      ref,
      ref,
      citing,
      ctx.counter,
      ctx.strictMode,
      ctx.s2,
      "crossref",
    );
    if (cls === null) continue;
    pushEdge(ctx.edges, cls, {
      srcId: refId,
      dstId: citingId,
      parent: ref,
      child: citing,
      intentRecord: ref,
      provider: ctx.provider,
    });
    ctx.existing.add(edgeKey);
    ctx.crossref.stats.pairsAdded += 1;
    added += 1;
  }
  return added;
}

/**
 * R2-13: link explicit versions of the same work that the citation data
 * left unconnected. For every node whose title is version N of a work
 * ("FlashAttention-3: …"), the in-graph node with the nearest LOWER
 * version of the same title family ("FlashAttention-2", else the
 * unnumbered "FlashAttention") gets a `title_version` supersedes edge to
 * it — only when both years are known and the newer version is not
 * older, and only when no edge already joins the two in either direction
 * (a citation-backed pair was already classified by `classifyPair`).
 * Only the nearest predecessor is linked, so a family becomes a chain
 * (v1 -> v2 -> v3), not a clique. Same family = same lower-cased short
 * title (before the colon) after stripping a trailing `-N`/` N`/` vN`
 * (`isVersionIncrement`: base >= 4 chars, version <= 20), so "GPT-4" or
 * "YOLOv4" style names are never matched by this rule. These edges carry
 * confidence 0.6 and say in the rationale that the citation is missing.
 * Mutates `edges`; returns the number added.
 */
export function addVersionFamilyEdges(
  nodes: ReadonlyMap<string, ThemeGraphNode>,
  edges: ThemeEdge[],
): number {
  const linked = new Set<string>();
  for (const e of edges) {
    linked.add(`${e.src}\u0000${e.dst}`);
    linked.add(`${e.dst}\u0000${e.src}`);
  }
  const versions = new Map<string, { base: string; version: number | null; year: number }>();
  for (const [id, node] of nodes) {
    const v = titleVersionOf(node as unknown as ClassifyPaperLike);
    const year = yearOf(node);
    if (v !== null && year !== null) versions.set(id, { ...v, year });
  }
  let added = 0;
  for (const [childId, child] of [...versions].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (child.version === null) continue;
    let best: string | null = null;
    let bestVersion = -1;
    for (const [parentId, parent] of versions) {
      if (parentId === childId || parent.base !== child.base) continue;
      if (parent.year > child.year) continue;
      const childNode = nodes.get(childId);
      const parentNode = nodes.get(parentId);
      if (
        !isVersionIncrement(
          parentNode as unknown as ClassifyPaperLike,
          childNode as unknown as ClassifyPaperLike,
        )
      ) {
        continue;
      }
      const pv = parent.version ?? 1;
      if (pv > bestVersion || (pv === bestVersion && best !== null && parentId < best)) {
        best = parentId;
        bestVersion = pv;
      }
    }
    if (best === null || linked.has(`${best}\u0000${childId}`)) continue;
    const parent = nodeAsPaper(best, nodes.get(best));
    const childPaper = nodeAsPaper(childId, nodes.get(childId));
    const cls = titleVersionEdge(
      parent as unknown as ClassifyPaperLike,
      childPaper as unknown as ClassifyPaperLike,
      { citationBacked: false },
    );
    edges.push(
      makeEdge(cls, {
        srcId: best,
        dstId: childId,
        parent,
        child: childPaper,
        intentRecord: parent,
        provider: null,
      }),
    );
    linked.add(`${best}\u0000${childId}`);
    linked.add(`${childId}\u0000${best}`);
    added += 1;
  }
  // R2-17: acronym versions ("Pyramid Vision Transformer" -> "PVT v2"),
  // which share no title stem with their predecessor.
  const ids = [...nodes.keys()].sort(codepointCompare);
  for (const childId of ids) {
    const childNode = nodes.get(childId);
    const childYear = yearOf(childNode);
    if (childYear === null) continue;
    for (const parentId of ids) {
      if (parentId === childId || linked.has(`${parentId}\u0000${childId}`)) continue;
      const parentNode = nodes.get(parentId);
      const parentYear = yearOf(parentNode);
      if (parentYear === null || parentYear > childYear) continue;
      if (
        !isAcronymVersionIncrement(
          parentNode as unknown as ClassifyPaperLike,
          childNode as unknown as ClassifyPaperLike,
        )
      ) {
        continue;
      }
      const parent = nodeAsPaper(parentId, parentNode);
      const childPaper = nodeAsPaper(childId, childNode);
      edges.push(
        makeEdge(
          titleVersionEdge(
            parent as unknown as ClassifyPaperLike,
            childPaper as unknown as ClassifyPaperLike,
            { citationBacked: false },
          ),
          {
            srcId: parentId,
            dstId: childId,
            parent,
            child: childPaper,
            intentRecord: parent,
            provider: null,
          },
        ),
      );
      linked.add(`${parentId}\u0000${childId}`);
      linked.add(`${childId}\u0000${parentId}`);
      added += 1;
      break;
    }
  }
  return added;
}

/** One edge removed by {@link dropReversedEdges}. */
export interface DroppedReverseEdge {
  src: string;
  dst: string;
  relation: string;
  reason: "two_cycle_year_inverted" | "two_cycle_tie";
}

function isTitleVersion(e: ThemeEdge): boolean {
  const cls = (e.provenance as { classification?: { method?: unknown } } | null)?.classification;
  return cls?.method === "title_version";
}

/**
 * R2-17 (ERROR_PATTERNS 6): resolve 2-cycles A -> B and B -> A. They come
 * from revised preprints: S2's record of PVT is a later arXiv revision
 * that cites PVTv2 ("we recently propose PVTv2"), so PVT v2 -> PVT
 * (baseline_only) sits next to PVT -> PVT v2. Edges point cited -> citing,
 * so the direction consistent with the years is src.year <= dst.year.
 * For each pair:
 *  - a `title_version` edge wins (it is the explicit version order);
 *  - else the edge whose citing side is older than its cited side by at
 *    least a year is dropped (the older paper cannot really cite the newer);
 *  - else (same year / unknown years) the higher-confidence edge stays,
 *    then the one whose src sorts first — deterministic.
 * A lone year-inverted edge (no reverse) is kept — usually the arXiv
 * version of the cited paper predates its venue year (a 2019 review citing
 * the arXiv version of a 2020 survey) — and only counted for the log.
 * Returns the remaining edges (input order) and what was dropped.
 */
export function dropReversedEdges(
  nodes: ReadonlyMap<string, { year?: unknown }>,
  edges: readonly ThemeEdge[],
): { edges: ThemeEdge[]; dropped: DroppedReverseEdge[]; loneInverted: number } {
  const year = (id: string): number | null => {
    const y = nodes.get(id)?.year;
    return typeof y === "number" && Number.isInteger(y) ? y : null;
  };
  const inverted = (e: ThemeEdge): boolean => {
    const ys = year(e.src);
    const yd = year(e.dst);
    return ys !== null && yd !== null && yd < ys;
  };
  const byPair = new Map<string, ThemeEdge[]>();
  for (const e of edges) {
    const key = `${e.src}\u0000${e.dst}`;
    const list = byPair.get(key);
    if (list) list.push(e);
    else byPair.set(key, [e]);
  }
  const drop = new Set<ThemeEdge>();
  const dropped: DroppedReverseEdge[] = [];
  const seen = new Set<string>();
  let loneInverted = 0;
  for (const [key, forward] of byPair) {
    if (seen.has(key)) continue;
    seen.add(key);
    const [a, b] = key.split("\u0000") as [string, string];
    const reverseKey = `${b}\u0000${a}`;
    const backward = byPair.get(reverseKey);
    if (!backward || a === b) {
      if (forward.some(inverted)) loneInverted += 1;
      continue;
    }
    seen.add(reverseKey);
    const fwd = forward[0]!;
    const bwd = backward[0]!;
    let loser: ThemeEdge[];
    let reason: DroppedReverseEdge["reason"] = "two_cycle_year_inverted";
    if (forward.some(isTitleVersion) !== backward.some(isTitleVersion)) {
      loser = forward.some(isTitleVersion) ? backward : forward;
    } else if (inverted(fwd) !== inverted(bwd)) {
      loser = inverted(fwd) ? forward : backward;
    } else {
      reason = "two_cycle_tie";
      const cf = Math.max(...forward.map((e) => Number(e.confidence) || 0));
      const cb = Math.max(...backward.map((e) => Number(e.confidence) || 0));
      if (cf !== cb) loser = cf > cb ? backward : forward;
      else loser = codepointCompare(a, b) <= 0 ? backward : forward;
    }
    for (const e of loser) {
      drop.add(e);
      dropped.push({ src: e.src, dst: e.dst, relation: String(e.relation), reason });
    }
  }
  return { edges: edges.filter((e) => !drop.has(e)), dropped, loneInverted };
}
