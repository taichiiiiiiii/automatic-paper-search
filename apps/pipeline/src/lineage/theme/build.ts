/**
 * Theme-to-family-tree pipeline orchestration — TS port of
 * `paperpilot/scripts/build_theme_lineage.py`'s `ZeroEdgeBuildError`,
 * `_log_classify_summary`, `_pick_root_seed`, `build_theme_lineage`.
 *
 * Pipeline:
 *  1. Sanitise the theme, derive the slug.
 *  2. (skipped: keyword-expansion LLM call — the raw theme is the single
 *     search keyword, matching the Python original's current behaviour.)
 *  3. Discover seeds (`discoverSeeds.ts`), merge theme-alias seeds.
 *  4. Resolve focus identity from exact strong aliases (`identity.ts`).
 *  5. BFS ancestors/descendants (`bfs.ts`), cross-node edges.
 *  6. GitHub stars enrichment (`github.ts`).
 *  7. Final strong-alias node dedup (`dedup.ts`).
 *  8. Drop degenerate-rationale edges, log the classify summary.
 *  9. Prune non-focus nodes no surviving edge touches (`pruneEdgelessNodes`).
 * 10. Serialize lineage-artifact-v1 in graph-ID/wire-key order, validate,
 *     run the completeness gates, then atomically replace the output.
 *
 * Per CLAUDE.md absolute rule §14: this is the sole writer of
 * `docs/themes/<slug>/lineage.json`; the slug is the only thing spliced
 * into the output path (via `themeLineagePath`), and the raw `--theme`
 * string never reaches a `Path`.
 */

import { codepointCompare, pyFloat, pyIsoformat, pyJsonDumps } from "@paperpilot/core";
import { CITATION_DETAIL_VERSION } from "@paperpilot/core/citation-function";
import type { CliPhase } from "@paperpilot/core/run-timing";
import type { FetchLike } from "../../collect/http/requestWithRetry.js";
import type { LLMProvider } from "../../collect/llm/provider.js";
import type { GitHubApiDeps } from "../../collect/signals/githubApi.js";
import { atomicWriteText } from "../../collect/state/atomic.js";
import { citationDetailEnabled } from "../classify/citationFunction.js";
import type { DerivedEdge } from "../classify/classify.js";
import { isPaperId, LINEAGE_ARTIFACT_VERSION, validateLineageArtifact } from "../contract/v1.js";
import {
  BuildCompleteness,
  focusIds,
  IncompleteBuildError,
  themeIncompleteGateBlocks,
} from "../fetch-state/completeness.js";
import { FallbackProvider, type LabelledUsage, usageOf } from "../llm/fallback.js";
import { fetchRelated } from "../shared/fetchRelated.js";
import { ArxivBackground } from "./arxivBackground.js";
import {
  ArxivHtmlContextSource,
  type ArxivHtmlStats,
  type FetchTextLike,
  priorityArxivIdsFromLineage,
} from "./arxivHtmlSource.js";
import type { ArxivPacer } from "./arxivPacer.js";
import {
  addCrossNodeEdges,
  addInfluentialClassics,
  addVersionFamilyEdges,
  applyDeferredS2Relations,
  type CrossNodeStats,
  confirmPreSeedEmbeddingAdmissions,
  confirmSupportAdmissions,
  confirmWeakAdmissions,
  dropReversedEdges,
  emptyCrossNodeStats,
  runBfsAndDescendants,
} from "./bfs.js";
import {
  type CachedClassifyProviderDeps,
  ThemeCachedClassifyProvider,
  type ThemeProducerIdentity,
  wrapProviderWithThemeCache,
} from "./cachedClassifyProvider.js";
import { DegradedClassificationError, evidenceClassifiedRate } from "./classificationGate.js";
import { CrossrefReferenceSource } from "./crossrefReferences.js";
import {
  datasetExclusionEnabled,
  datasetExclusions,
  intentionalDatasetExclusion,
} from "./datasetPapers.js";
import { DblpVenueSource } from "./dblpVenues.js";
import { dedupNodesByStrongAlias, dropEdgesOfMergedNodes, findSamePaperPairs } from "./dedup.js";
import {
  CANONICAL_SEED_REFERENCE_LIMIT,
  CANONICAL_SEED_SURVEY_SOURCES,
  type DiscoverSeedsCompleteness,
  discoverSeeds,
  inSeedScope,
  isSurvey,
  rankCanonicalMethodSeeds,
  seedScopeOf,
  selectThemeSeeds,
} from "./discoverSeeds.js";
import type { ThemeEdge } from "./edges.js";
import {
  CLASSIFICATION_SCHEMA_VERSION,
  citationDetailStats,
  filterEdgesByRationale,
  PRODUCER_NAME,
  PRODUCER_VERSION,
  PROMPT_VERSION,
  resetCitationDetailStats,
} from "./edges.js";
import { enrichGithubStars } from "./github.js";
import {
  type IdentityAliasIndex,
  loadIdentityAliases,
  resolveAndDedupSeeds,
  resolveSeedPaperId,
} from "./identity.js";
import type { OutsideReferenceTally } from "./influentialClassics.js";
import { pruneLowImpactLeaves } from "./lowImpact.js";
import { NearThresholdLog } from "./nearThreshold.js";
import { publicationTypeOf } from "./node.js";
import { suspectMergedRecords } from "./nodeIdentityGuard.js";
import { fetchSubfieldsByIds } from "./openalexFetch.js";
import type { OpenAlexPrefetcher } from "./openalexPrefetch.js";
import type { ThemePaper } from "./openalexWork.js";
import { RegressionRefusedError } from "./publishGuard.js";
import {
  chronologyInversions,
  correctProceedingsYears,
  type DblpYearEntry,
  mergeSuspects,
} from "./recordChronology.js";
import { arxivRequestRows, type RunTimingCollector, type TimingProbe } from "./runTiming.js";
import {
  fallbackRateLimitTelemetryLine,
  newFallbackRateLimitTelemetry,
  S2AbstractPrefetch,
  type S2AbstractStats,
  supplementAbstracts,
} from "./s2AbstractFallback.js";
import { applyS2CitationCounts, type S2CountRetryOptions } from "./s2CitationCounts.js";
import { identifiersOf, S2CitationSource } from "./s2Citations.js";
import { S2Expansion, type S2ExpansionOptions } from "./s2Expansion.js";
import { contextLlmSummary, newS2RelationStats, type S2RelationContext } from "./s2Relations.js";
import { aliasesFor } from "./seedFilters.js";
import { startSeedsOverlap } from "./seedsOverlap.js";
import { sanitizeTheme, themeLineagePath, themeSlug } from "./slug.js";
import type { TopicEmbedder } from "./topicEmbedding.js";
import {
  pickTopicalRoot,
  type TopicPaperLike,
  TopicScope,
  type TopicScopeOptions,
} from "./topicScope.js";

/** R2-17: candidates ranked per requested seed before the final pick. */
export const SEED_POOL_FACTOR = 4;

/** Every full-method logger this pipeline's sub-modules ask for, built
 * once from whatever subset the caller supplies (missing methods
 * default to no-ops) so one logger object can be handed to every
 * sub-module regardless of which methods its own deps type requires. */
interface FullLogger {
  warn: (msg: string) => void;
  info: (msg: string) => void;
  debug: (msg: string) => void;
}

/** Raised instead of publishing when the caller opted out of 0-edge
 * results via `buildThemeLineage({..., allowEdgeless: false})`. See
 * the Python docstring (same name) for why this is opt-in, not
 * automatic: a structurally empty edge set is not itself evidence of
 * an outage. Raised BEFORE the atomic replace, like the completeness
 * gates, so the previously published artifact (if any) is untouched. */
export class ZeroEdgeBuildError extends Error {}

/**
 * Non-mutating JSON-safe view of `edge` for `pyJsonDumps`: `conf`/
 * `confidence` are a Python `float` in the source (p4-followups #24), so
 * an exactly-1.0/0.0 value must serialize as `1.0`/`0.0`, not `1`/`0`.
 * Applied only right before serialization (the duplicate-elimination
 * byte-comparison below, and the final write) — not at `ThemeEdge`
 * construction (`edges.ts::makeEdge`) or anywhere `edge.confidence` is
 * still read as a plain `number` (arithmetic, `typeof` checks,
 * `validateLineageArtifact`), since `PyFloat` has no numeric coercion.
 */
export function edgeForJson(edge: ThemeEdge): Record<string, unknown> {
  return { ...edge, conf: pyFloat(edge.conf), confidence: pyFloat(edge.confidence) };
}

export interface LogClassifySummaryDeps {
  logger?: { info?: (msg: string) => void; warn: (msg: string) => void };
}

/** Emit the post-build classification-failure-rate summary + the three
 * distinct degraded-data warnings (#45). `llmEnabled` picks the cause the
 * high-failure warning names (#564): with no LLM provider a "failed"
 * classification means no citation evidence could be fetched, so blaming
 * an LLM quota would mislead. Omitted = enabled (the old wording). */
export function logClassifySummary(
  classifyAttempted: number,
  classifySucceeded: number,
  options: { hasExtraNodes: boolean; hasEdges: boolean; llmEnabled?: boolean },
  deps: LogClassifySummaryDeps = {},
): void {
  const classifyFailed = classifyAttempted - classifySucceeded;
  const failRate = classifyAttempted ? classifyFailed / classifyAttempted : 0.0;
  deps.logger?.info?.(
    `classify summary: attempted=${classifyAttempted}, success=${classifySucceeded}, failed=${classifyFailed} (${(failRate * 100).toFixed(1)}% failure)`,
  );
  if (classifyAttempted && failRate > 0.3) {
    deps.logger?.warn(
      options.llmEnabled === false
        ? `high unclassified rate (${(failRate * 100).toFixed(1)}%) with the LLM disabled — citation evidence ` +
            "could not be fetched for most pairs; see the s2 citations summary (403/429/failed) and re-run once the source recovers"
        : `high LLM failure rate (${(failRate * 100).toFixed(1)}%) — likely Groq RPM/daily quota; consider re-running after quota resets`,
    );
  }
  if (classifyAttempted === 0 && options.hasExtraNodes) {
    deps.logger?.warn(
      "no classify calls attempted — every parent was filtered out (non-influential per S2). Theme may be too narrow.",
    );
  }
  if (!options.hasEdges) {
    deps.logger?.warn(
      "produced 0 edges — data quality is degraded. A direct library call still publishes this (a lone seed, " +
        "every parent filtered, or a genuinely empty theme are all valid facts); the CLI refuses to publish an " +
        "edgeless artifact (exit 3, nothing written; any previously published lineage.json is left untouched). See issue #45.",
    );
  }
}

/**
 * Drop every non-focus node that no edge touches (R2: the lineage
 * quality audit's `orphan_node_count` must be 0 for a publicly eligible
 * lineage). Focus/seed nodes — and therefore the root, which is always
 * picked among them — are kept even when edge-less, so a lone-seed or
 * genuinely edge-less theme still publishes its seeds. Order of the
 * surviving nodes is preserved. `clusters` is always `[]` for themes and
 * `meta.seeds` lists only focus ids, so nothing else references a pruned
 * node; edges are not touched.
 */
/** R2-35: S2 bulk-search query for the ranked descendant search: the
 * theme phrase and its aliases as quoted phrases (punctuation spaced out)
 * plus the derived acronyms, OR-ed. */
export function descendantSearchQuery(scope: TopicScope): string {
  const parts: string[] = [];
  for (const phrase of scope.definingPhrases) {
    const clean = phrase
      .normalize("NFKC")
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
    if (clean) parts.push(clean.includes(" ") ? `"${clean}"` : clean);
  }
  parts.push(...scope.derivedTerms);
  return [...new Set(parts)].join(" | ");
}

export function pruneEdgelessNodes<T extends { id: string; is_focus?: boolean }>(
  nodes: readonly T[],
  edges: readonly { src: string; dst: string }[],
): T[] {
  const touched = new Set<string>();
  for (const edge of edges) {
    touched.add(edge.src);
    touched.add(edge.dst);
  }
  return nodes.filter((node) => node.is_focus === true || touched.has(node.id));
}

/** Pick degree-desc / graph-ID-asc; never use input-order fallback.
 *
 * R2-2b: with `topical`, the root is instead the most central seed among
 * those whose main subject is the theme (`pickTopicalRoot`: topic role
 * first, then edges to on-topic nodes, then all edges, then graph ID).
 * Raw degree alone rewarded the seed that dragged in the largest
 * off-topic neighbourhood — SuperGlue (GNNs as a component of feature
 * matching) became the GNN root through its SLAM/SfM/ScanNet references. */
export function pickRootSeed(
  seedIds: readonly string[],
  cleanedEdges: readonly ThemeEdge[],
  topical?: { scope: TopicScope; papers: ReadonlyMap<string, TopicPaperLike> },
): string | null {
  if (seedIds.length === 0) return null;
  if (topical) return pickTopicalRoot(seedIds, cleanedEdges, topical.papers, topical.scope);
  const edgeCount = new Map<string, number>();
  for (const e of cleanedEdges) {
    edgeCount.set(e.src, (edgeCount.get(e.src) ?? 0) + 1);
    edgeCount.set(e.dst, (edgeCount.get(e.dst) ?? 0) + 1);
  }
  let best: string | null = null;
  let bestKey: [number, string] | null = null;
  for (const nid of new Set(seedIds)) {
    const key: [number, string] = [-(edgeCount.get(nid) ?? 0), nid];
    if (
      bestKey === null ||
      key[0] < bestKey[0] ||
      (key[0] === bestKey[0] && codepointCompare(key[1], bestKey[1]) < 0)
    ) {
      best = nid;
      bestKey = key;
    }
  }
  return best;
}

export interface BuildThemeLineageOptions {
  theme: string;
  depth: number;
  seedsCount: number;
  width: number;
  sinceYear: number | null;
  /** Override output path (bypasses the `themeSlug()` gate — do not use
   * with untrusted input; CI/test only, matching the Python `--output`). */
  output?: string | null;
  useOpenalexFallback?: boolean;
  llmStrict?: "off" | "ambiguous" | "all";
  primarySource?: "s2" | "openalex";
  allowIncomplete?: boolean;
  /** #916: skip only the #618 left-out gate (`--allow-left-out`); the
   * expansion gate still refuses a build that lost published content to a
   * failed fetch. `allowIncomplete` skips both. */
  allowLeftOut?: boolean;
  /** When `false`, a 0-edge result throws `ZeroEdgeBuildError` instead of
   * being written. Defaults to `true` (today's library-caller default). */
  allowEdgeless?: boolean;
  /** R2-2b topic-scope tunables (seed weighting, root choice, BFS
   * admission gate); omitted fields take `DEFAULT_TOPIC_SCOPE_OPTIONS`.
   * `{ gate: false }` turns the BFS admission gate off. */
  topicScope?: Partial<TopicScopeOptions>;
  /** R2-11 (design 41 D7): use `deps.topicEmbedder` for the embedding
   * topic gate (default true; false = term-only rule). Ignored when the
   * gate is off or no embedder is injected. */
  topicEmbedding?: boolean;
  /**
   * R2-6 (design 41 D3): minimum share of edges whose relation is backed
   * by real evidence — LLM, S2 intents, citation context, … (see
   * `classificationGate.ts`; only year/citation guesses are
   * unclassified). Below it, `DegradedClassificationError` is thrown
   * BEFORE the write, like the completeness gates. `null`/omitted
   * disables the gate (library callers and older tests); the CLI always
   * passes a threshold. Provider-agnostic: applies whatever `llmStrict` is.
   */
  minClassifiedRate?: number | null;
  /**
   * R2-20: citation-context pairs per LLM request (batched after the BFS,
   * see `s2Relations.ts`). Default {@link DEFAULT_CONTEXT_BATCH_SIZE};
   * 1 asks each pair inline (pre-R2-20 behaviour).
   */
  contextBatchSize?: number;
  /**
   * R2-24 (design 41): `"off"` = no LLM at all — `llmStrict` is treated
   * as `"off"` (no provider is built, so no LLM key is needed), the
   * context LLM never confirms/downgrades the rule claims, and pairs no
   * citing sentence classifies become `api_citation` baseline_only edges
   * when Semantic Scholar answered for them (`bfs.ts::classifyPair`).
   * `"on"`/omitted = the LLM path as configured by `llmStrict` (library
   * default, unchanged); the theme CLI defaults to `"off"`.
   */
  lineageLlm?: "on" | "off";
  /**
   * R2-37: last check before the write. Receives the exact bytes about to
   * be written; a non-null answer aborts with `RegressionRefusedError`
   * (nothing written). The theme CLI uses it to refuse replacing a
   * published theme with a blocked or much smaller build
   * (`publishGuard.ts`). Omitted = no check (library callers).
   */
  publishGuard?: ((text: string, outPath: string) => string | null) | null;
  /**
   * R2-76 (design 41): drop non-focus dataset / benchmark papers
   * (`datasetPapers.ts`) and their edges before publication. Omitted =
   * on unless `PAPERPILOT_EXCLUDE_DATASET_PAPERS=off`.
   */
  excludeDatasetPapers?: boolean;
}

/** R2-20: default pairs per citation-context request. */
export const DEFAULT_CONTEXT_BATCH_SIZE = 6;

/** All injected dependencies for one `buildThemeLineage` call. Not a
 * naive `extends` of each sub-module's deps type: `OpenAlexDeps`/
 * `FetchRelatedDeps`'s `now` is a MONOTONIC clock (`() => number`, for
 * HTTP-retry backoff timing) while `EnrichGithubStarsDeps`'s `now` is a
 * WALL clock (`() => Date`, for cache TTL / `generated_at`) — same field
 * name, deliberately different meaning in Python too
 * (`time.monotonic()` vs `datetime.now(timezone.utc)`). Kept as two
 * separate fields here (`monotonicNow`, `wallClockNow`) and mapped onto
 * each sub-module's own `now` parameter name at its call site below,
 * rather than forcing one field to serve both contracts. */
export interface BuildThemeLineageDeps {
  fetchImpl: FetchLike;
  cacheDir: string;
  sleep: (ms: number) => Promise<void>;
  monotonicNow?: () => number;
  wallClockNow?: () => Date;
  logger?: {
    warn?: (msg: string) => void;
    info?: (msg: string) => void;
    debug?: (msg: string) => void;
  };
  /** OpenAlex polite-pool email. */
  email?: string | null;
  /** #626: OpenAlex read-ahead for the topic-gate pool and the cross-node
   * pass; it must sit under the gate that wraps `fetchImpl`
   * (`openalexPrefetch.ts`). `null`/absent = no read-ahead. */
  openalexPrefetch?: OpenAlexPrefetcher | null;
  /** #644: read the topic-gate pool's missing S2 abstracts ahead in one
   * batch (`S2AbstractPrefetch`). Only used when the #560 fallback runs
   * (S2 citations with a key). `true` = on; absent/false = off (library
   * callers); the CLI turns it on unless PAPERPILOT_S2_ABSTRACT_PREFETCH=off. */
  s2AbstractPrefetch?: boolean;
  /** #1152: read the seeds stage's surveys ahead of the walk
   * (`seedsOverlap.ts`). Needs `openalexPrefetch` and the S2 read-ahead. */
  seedsOverlap?: boolean;
  /** R2-77 (#674): admit influential classics the citation ceiling kept
   * out (`influentialClassics.ts`, `bfs.ts::addInfluentialClassics`).
   * `true` = on; absent/false = off (library callers); the CLI turns it on
   * unless PAPERPILOT_INFLUENTIAL_CLASSICS=off. */
  influentialClassics?: boolean;
  /** #689: arXiv HTML pages the classics' citing-node pairs may fetch
   * (default 0; see `bfs.ts::addInfluentialClassics`). */
  influentialClassicsArxivMaxFetches?: number;
  docsRoot: string;
  identityAliasesPath: string;
  /** Only required when `llmStrict !== "off"`. */
  buildProvider?: () => {
    provider: LLMProvider;
    rateDelay: number;
    /** R2-20: provider for the citation-context prompt (cheaper model first). */
    contextProvider?: LLMProvider;
  };
  classificationCachePath?: string | null;
  cachedClassifyProviderDeps?: Omit<CachedClassifyProviderDeps, "cachePath" | "now">;
  githubCachePath: string;
  githubToken?: string | null;
  curatedGithubMap?: Record<string, string>;
  githubApiDeps?: GitHubApiDeps;
  /**
   * R2-10 (design 41 D6): classify edges from Semantic Scholar citation
   * contexts first. Omitted/null = the pre-R2-10 path (library callers and
   * offline fixtures); the CLI enables it. `cachePath` is
   * `lineage-cache/s2_references.json`.
   */
  s2Citations?: {
    cachePath: string | null;
    apiKey?: string | null;
    minIntervalMs?: number | null;
    /** #669: read the BFS / cross-node citing papers' S2 reference lists
     * ahead in the walk's idle time (same answers to the walk). Keyed runs
     * only. The CLI enables it (`PAPERPILOT_S2_READAHEAD=off` disables);
     * omitted = off. */
    readAhead?: boolean;
    /** #1037: also hand every seed's predicted descendant pairs to the
     * read-ahead before the ancestors walk (`RunBfsOptions.s2EarlyDescendants`).
     * Needs `readAhead`. The CLI sets it from
     * `PAPERPILOT_S2_READAHEAD_EARLY_DESCENDANTS` (default off, never
     * offline); omitted = off. */
    earlyDescendants?: boolean;
    /** Defaults to `fetchImpl` / `sleep` above. */
    fetchImpl?: FetchLike;
  } | null;
  /** R2-11: embedder for the topic gate (`topicEmbedding.ts`); omitted =
   * term-only rule (library callers and tests). */
  topicEmbedder?: TopicEmbedder | null;
  /** #570: where the build's time goes (stages + source counters), for the
   * CLI's result JSON. Observation only. */
  timing?: RunTimingCollector | null;
  /** #570: counters kept outside the build (OpenAlex gate, embedder). */
  timingProbes?: readonly TimingProbe[];
  /** #810: where near-threshold gate decisions go (default: stderr). */
  nearThreshold?: NearThresholdLog;
  /**
   * R2-28: arXiv HTML citation contexts for pairs whose S2 contexts are
   * empty / missing (`arxivHtmlSource.ts`; needs `s2Citations`). Omitted /
   * null = off (the CLI enables it with `PAPERPILOT_ARXIV_HTML=on`).
   */
  arxivHtml?: {
    cachePath: string | null;
    fetchText: FetchTextLike;
    maxFetches?: number;
    crawlDelayMs?: number;
    contact?: string | null;
    /** #605: the process-wide arxiv.org pacer (`processArxivPacer()`);
     * omitted = a private one from `sleep` / `monotonicNow`. */
    pacer?: ArxivPacer | null;
    /** #605: request the seeds' pages in idle pacer slots while the
     * topic gate and the first BFS level run (the lineage is unchanged,
     * see `ArxivHtmlContextSource.prefetch`). Default off (the CLI turns
     * it on; `PAPERPILOT_ARXIV_HTML_PREFETCH=off` disables it). */
    prefetchSeeds?: boolean;
    /** #1206: read the pages beside the walk instead of inside it
     * (`arxivBackground.ts`; same pages, order, spacing and lineage; no-LLM
     * builds only). Default off (the CLI turns it on;
     * `PAPERPILOT_ARXIV_BACKGROUND=off` disables it). */
    background?: boolean;
    /** #702 (#605 D6a): called once at the end of the build with a snapshot
     * of the run's arXiv HTML stats. The CLI records `budgetSkips > 0` as
     * `arxiv_html_truncated` in `--result-json` so theme-on-demand.yml can
     * dispatch one background budget-40 rebuild. Never touches the lineage. */
    onStats?: (stats: ArxivHtmlStats) => void;
  } | null;
  /** R2-28: Crossref reference lists for publisher-withheld S2 lists
   * (`crossrefReferences.ts`; needs `s2Citations`). Null/omitted = off. */
  crossref?: {
    cachePath: string | null;
    mailto: string | null;
    maxRequests?: number;
    fetchImpl?: FetchLike;
  } | null;
  /** R2-35: ranked descendant search — the theme's most-cited papers from
   * one S2 bulk search, kept as citing papers of each seed they cite
   * (`s2Expansion.ts::rankedCiters`; needs `s2Citations`). Null/omitted =
   * off (the CLI enables it with `PAPERPILOT_S2_DESCENDANT_SEARCH=on`). */
  s2DescendantSearch?: { candidates?: number } | null;
  /** R2-52: see `S2ExpansionOptions.retry`. */
  s2ExpansionRetry?: S2ExpansionOptions["retry"];
  /** R2-28: DBLP SPARQL venue correction of preprint-venue nodes
   * (`dblpVenues.ts`). Null/omitted = off. */
  dblpVenues?: {
    cachePath: string | null;
    maxQueries?: number;
    contact?: string | null;
    fetchImpl?: FetchLike;
  } | null;
  /** R2-36: publish max(OpenAlex, Semantic Scholar) `citation_count`
   * (`s2CitationCounts.ts`; one cached `/paper/batch` per 250 nodes).
   * Null/omitted = OpenAlex counts only. */
  s2CitationCounts?: {
    cachePath: string | null;
    apiKey?: string | null;
    fetchImpl?: FetchLike;
    /** #562: refetch a failed `/paper/batch` chunk once (the CLI passes
     * `S2_COUNT_RETRY`); null/omitted = no retry. */
    retry?: S2CountRetryOptions | null;
  } | null;
}

function fullLogger(partial?: BuildThemeLineageDeps["logger"]): FullLogger {
  return {
    warn: partial?.warn ?? (() => {}),
    info: partial?.info ?? (() => {}),
    debug: partial?.debug ?? (() => {}),
  };
}

/** Run the full theme-to-family-tree pipeline; return the output path. */
export async function buildThemeLineage(
  options: BuildThemeLineageOptions,
  deps: BuildThemeLineageDeps,
): Promise<string> {
  const nearThreshold = deps.nearThreshold ?? new NearThresholdLog();
  try {
    return await buildThemeLineageLogged(options, deps, nearThreshold);
  } finally {
    // #810: also after a refused build, whose decisions are already logged.
    nearThreshold.summary();
  }
}

async function buildThemeLineageLogged(
  options: BuildThemeLineageOptions,
  deps: BuildThemeLineageDeps,
  nearThreshold: NearThresholdLog,
): Promise<string> {
  const {
    theme,
    depth,
    seedsCount,
    width,
    sinceYear,
    output = null,
    useOpenalexFallback = true,
    llmStrict: requestedLlmStrict = "off",
    lineageLlm = "on",
    primarySource = "s2",
    allowIncomplete = false,
    allowLeftOut = false,
    allowEdgeless = true,
    excludeDatasetPapers = datasetExclusionEnabled(),
    topicScope: topicScopeOptions = {},
    topicEmbedding = true,
    minClassifiedRate = null,
    contextBatchSize = DEFAULT_CONTEXT_BATCH_SIZE,
  } = options;

  // R2-24: the no-LLM mode overrides any `llmStrict`.
  const noLlm = lineageLlm === "off";
  const llmStrict = noLlm ? "off" : requestedLlmStrict;
  const sanitised = sanitizeTheme(theme);
  const slug = themeSlug(sanitised);
  const wallClockNow = deps.wallClockNow ?? (() => new Date());
  deps.timing?.start();
  const logger = fullLogger(deps.logger);
  resetCitationDetailStats();

  // The deps shape every network-touching sub-module (discoverSeeds,
  // fetchRelated, the BFS) actually asks for — monotonic `now` for HTTP
  // backoff timing, never the wall clock. See `BuildThemeLineageDeps`'s
  // doc comment for why these are two separate fields upstream.
  const netDeps = {
    fetchImpl: deps.fetchImpl,
    cacheDir: deps.cacheDir,
    sleep: deps.sleep,
    now: deps.monotonicNow,
    logger,
    email: deps.email,
    // R2-14: the S2 seed-search fallback uses the S2 key when there is one.
    s2ApiKey: deps.s2Citations?.apiKey ?? null,
    openalexPrefetch: deps.openalexPrefetch ?? null,
  };

  let provider: LLMProvider | null = null;
  let contextProvider: LLMProvider | null = null;
  let innerProviderForSummary: LLMProvider | null = null;
  let innerContextProvider: LLMProvider | null = null;
  if (llmStrict !== "off") {
    if (!deps.buildProvider) {
      throw new Error("buildThemeLineage: deps.buildProvider is required when llmStrict !== 'off'");
    }
    const { provider: innerProvider, contextProvider: innerCtx } = deps.buildProvider();
    innerProviderForSummary = innerProvider;
    innerContextProvider = innerCtx ?? null;
    const identityInfo: ThemeProducerIdentity = {
      producerName: PRODUCER_NAME,
      producerVersion: PRODUCER_VERSION,
      promptVersion: PROMPT_VERSION,
      classificationSchemaVersion: CLASSIFICATION_SCHEMA_VERSION,
    };
    const cacheDeps: CachedClassifyProviderDeps = {
      cachePath: deps.classificationCachePath ?? null,
      now: wallClockNow,
      ...deps.cachedClassifyProviderDeps,
    };
    const wrapped = wrapProviderWithThemeCache(innerProvider, identityInfo, cacheDeps);
    provider = wrapped.provider;
    // R2-20: the context chain shares the same in-memory cache.
    contextProvider =
      innerContextProvider === null
        ? null
        : new ThemeCachedClassifyProvider(
            innerContextProvider,
            wrapped.cache,
            identityInfo,
            cacheDeps,
          );
  }
  /** Usage of every provider instance (context-only members included once). */
  const allUsage = (): LabelledUsage[] => {
    const main = usageOf(innerProviderForSummary);
    if (!(innerContextProvider instanceof FallbackProvider)) return main;
    const mainMembers =
      innerProviderForSummary instanceof FallbackProvider
        ? innerProviderForSummary.members
        : [innerProviderForSummary];
    const extra = innerContextProvider.members.filter((m) => !mainMembers.includes(m));
    return [...extra.flatMap((m) => usageOf(m)), ...main];
  };

  const keywords = [sanitised];
  let topicScope = TopicScope.forTheme(sanitised, topicScopeOptions);

  const completeness: DiscoverSeedsCompleteness & BuildCompleteness =
    new BuildCompleteness() as unknown as DiscoverSeedsCompleteness & BuildCompleteness;

  // R2-17: rank a wider pool, then pick the seeds (identity, survey cap,
  // canonical method papers from the surveys' references) below.
  const seedPool = seedsCount * SEED_POOL_FACTOR;
  let seeds = await discoverSeeds(
    {
      keywords,
      topN: seedsCount,
      sinceYear,
      useOpenalexFallback,
      theme: sanitised,
      primarySource,
      topicScope,
      rankLimit: seedPool,
    },
    netDeps,
    completeness,
  );

  const aliases = aliasesFor(sanitised);
  if (aliases.length > 0) {
    const mergedById = new Map<string, ThemePaper>();
    for (const s of seeds) if (s.paperId) mergedById.set(s.paperId, s);
    for (const altKw of aliases) {
      const aliasLedger = new BuildCompleteness();
      const altSeeds = await discoverSeeds(
        {
          keywords: [altKw],
          topN: seedsCount,
          sinceYear,
          useOpenalexFallback,
          theme: sanitised,
          primarySource,
          topicScope,
          rankLimit: seedPool,
        },
        netDeps,
        aliasLedger as unknown as DiscoverSeedsCompleteness,
      );
      for (const reason of aliasLedger.subjectFailures)
        completeness.supplementFailed(`alias ${JSON.stringify(altKw)}: ${reason}`);
      for (const reason of aliasLedger.supplementFailures)
        completeness.supplementFailed(`alias ${JSON.stringify(altKw)}: ${reason}`);
      completeness.expansionsAttempted += aliasLedger.expansionsAttempted;
      completeness.expansionsFailed += aliasLedger.expansionsFailed;
      for (const s of altSeeds) {
        const pid = s.paperId;
        if (pid && !mergedById.has(pid)) mergedById.set(pid, s);
      }
    }
    // R2-2b: citation count weighted by topic role, so an alias search
    // cannot re-promote a seed that only uses the theme as a component.
    const weighted = (p: ThemePaper): number =>
      (Number(p.citationCount) || 0) * topicScope.seedWeight(p);
    const ranked = [...mergedById.values()].sort((a, b) => weighted(b) - weighted(a));
    seeds = ranked.slice(0, seedPool);
  }

  const aliasIndex: IdentityAliasIndex = loadIdentityAliases(deps.identityAliasesPath);

  // R2-10: Semantic Scholar citation evidence first (design 41 D6).
  const s2Source =
    deps.s2Citations == null
      ? null
      : new S2CitationSource(deps.s2Citations.cachePath, {
          fetchImpl: deps.s2Citations.fetchImpl ?? deps.fetchImpl,
          sleep: deps.sleep,
          now: wallClockNow,
          monotonicNow: deps.monotonicNow,
          apiKey: deps.s2Citations.apiKey ?? null,
          minIntervalMs: deps.s2Citations.minIntervalMs ?? null,
          logger,
        });
  // #669: keyed runs only (keyless S2 sheds most requests; reading ahead
  // there would mostly add 429s and long backoffs).
  if (s2Source !== null && deps.s2Citations?.readAhead === true && deps.s2Citations.apiKey) {
    s2Source.startReadAhead();
  }
  // R2-28: arXiv HTML contexts where S2 has none (opt-in).
  const arxivHtml =
    s2Source === null || deps.arxivHtml == null
      ? null
      : new ArxivHtmlContextSource(deps.arxivHtml.cachePath, {
          fetchText: deps.arxivHtml.fetchText,
          sleep: deps.sleep,
          now: wallClockNow,
          monotonicNow: deps.monotonicNow,
          contact: deps.arxivHtml.contact ?? null,
          maxFetches: deps.arxivHtml.maxFetches,
          crawlDelayMs: deps.arxivHtml.crawlDelayMs,
          pacer: deps.arxivHtml.pacer ?? null,
          // #669: the S2 read-ahead sends while the walk waits for arXiv
          // (#1206: with the pages read beside the walk, only while it does).
          onDemandWait: (ms) => {
            if (arxivBackground === null || arxivBackground.walkWaiting) s2Source.noteWalkIdle(ms);
          },
          // #527: keep the budget for pages that backed a strong edge last time.
          priorityIds: priorityArxivIdsFromLineage(
            output !== null ? output : themeLineagePath(deps.docsRoot, slug),
          ),
          logger,
        });
  // #1206: read the pages beside the walk (no-LLM builds: with a model the
  // page decides whether it is asked).
  const arxivBackground: ArxivBackground<DerivedEdge> | null =
    s2Source !== null && arxivHtml !== null && deps.arxivHtml?.background === true && noLlm
      ? new ArxivBackground<DerivedEdge>({
          clock: deps.monotonicNow ?? Date.now,
          onWait: () => s2Source.noteWalkIdle(arxivHtml.slotWaitMs()),
          mustWait: () => s2Source.breakerOpen,
        })
      : null;
  const stopArxivBackground = (): void => {
    if (arxivBackground === null) return;
    arxivBackground.close();
    arxivHtml?.abandon();
  };
  const crossref =
    s2Source === null || deps.crossref == null
      ? null
      : new CrossrefReferenceSource(deps.crossref.cachePath, {
          fetchImpl: deps.crossref.fetchImpl ?? deps.fetchImpl,
          sleep: deps.sleep,
          mailto: deps.crossref.mailto,
          now: wallClockNow,
          monotonicNow: deps.monotonicNow,
          maxRequests: deps.crossref.maxRequests,
          logger,
        });
  const s2Relations: S2RelationContext | null =
    s2Source === null
      ? null
      : {
          source: s2Source,
          provider,
          stats: newS2RelationStats(),
          contextProvider: contextProvider ?? provider,
          batchSize: contextBatchSize,
          arxivHtml,
          arxivBackground,
        };
  // #570: read when the CLI writes the result, also after a failed build.
  if (s2Source !== null) {
    deps.timing?.addProbe(() => {
      const ra = s2Source.readAheadStats;
      return {
        s2_requests: s2Source.stats.requests,
        s2_429: s2Source.stats.rateLimited,
        s2_readahead_429: ra.wasted429,
        s2_pace_wait_ms: s2Source.time.paceWaitMs,
        s2_backoff_429_ms: s2Source.time.backoff429Ms,
        s2_backoff_other_ms: s2Source.time.backoffOtherMs,
        s2_http_ms: s2Source.time.httpMs,
        s2_walk_ms: s2Source.walkMs,
        // #1037: hit / miss / unused of the read-ahead (only when it ran).
        ...(s2Source.readAheadActive
          ? {
              s2_readahead_used: ra.used,
              s2_readahead_missed: ra.preempted,
              s2_readahead_unused: ra.wasted + ra.aborted,
              s2_readahead_extra: ra.wastedRequests,
              s2_readahead_early_used: ra.earlyUsed,
            }
          : {}),
      };
    });
  }
  if (arxivHtml !== null) {
    const arxivClock = deps.monotonicNow ?? Date.now;
    deps.timing?.addArxivRows((elapsedMs) =>
      arxivRequestRows(arxivHtml.requestTimes, arxivClock(), elapsedMs),
    );
    deps.timing?.addProbe((elapsedMs) => {
      const last = arxivHtml.lastRequestAt;
      return {
        arxiv_pages: arxivHtml.stats.fetches,
        arxiv_http_ms: arxivHtml.time.httpMs,
        // #1206: what the walk stood still for, in both orders.
        arxiv_blocked_ms: arxivBackground?.blockedMs ?? arxivHtml.time.demandBlockedMs,
        arxiv_pacer_wait_ms: arxivHtml.time.demandPacerWaitMs,
        // #1037: when the last arXiv request was sent, ms since the first
        // build's start (the origin of `phases_ms`); read on this source's
        // clock as "how long ago", so the two clocks need not agree.
        ...(last !== null && elapsedMs !== undefined
          ? { arxiv_last_request_ms: Math.max(0, elapsedMs - (arxivClock() - last)) }
          : {}),
      };
    });
  }
  // R2-14: the same S2 reference lists fill in expansion where OpenAlex
  // has (almost) no references / citing papers.
  const s2Expansion =
    s2Source === null
      ? null
      : new S2Expansion({
          source: s2Source,
          openalex: netDeps,
          cacheDir: deps.cacheDir,
          logger,
          descendantSearch: deps.s2DescendantSearch ?? null,
          // R2-52: ask S2 again for an expansion it could not answer (the
          // CLI enables it; library callers and tests default to none).
          retry: deps.s2ExpansionRetry ?? null,
        });

  // R2-17 (ERROR_PATTERNS 10): seeds = canonical method papers cited by
  // the theme's surveys + non-survey search hits; a survey only when no
  // method paper exists. Only candidates with a canonical identity can be
  // focus nodes (`resolveAndDedupSeeds`), so the pick tests each one.
  const resolvable = (p: ThemePaper): boolean => {
    try {
      return resolveSeedPaperId(p, aliasIndex)[0] !== null;
    } catch {
      return false;
    }
  };
  const acceptSeed = (selected: readonly ThemePaper[], candidate: ThemePaper): boolean => {
    if (!resolvable(candidate)) return false;
    try {
      return resolveAndDedupSeeds([...selected, candidate], aliasIndex)[0].length > selected.length;
    } catch {
      return false;
    }
  };
  // R2-66 (#473): surveys from the other sense of the field name must not
  // seed the canonical step. Cached / S2-sourced records lack `subfield`,
  // so it is looked up for the few papers the rule has to judge.
  const seedScope = seedScopeOf(seeds.filter((p) => !isSurvey(p)));
  const backfillSubfields = async (papers: readonly ThemePaper[]): Promise<void> => {
    if (seedScope.subfield === null) return;
    const missing = papers.filter((p) => !p.subfield && p.paperId.startsWith("openalex:"));
    if (missing.length === 0) return;
    const found = await fetchSubfieldsByIds(
      missing.map((p) => p.paperId.slice("openalex:".length)),
      netDeps,
    );
    for (const p of missing) {
      const sub = found.get(p.paperId.slice("openalex:".length));
      if (sub) p.subfield = sub;
    }
  };
  const surveyCandidates = seeds.filter((p) => isSurvey(p));
  await backfillSubfields(surveyCandidates);
  const surveySources: ThemePaper[] = [];
  for (const p of surveyCandidates) {
    if (!inSeedScope(seedScope, p)) {
      seedScope.excludedSurveys.push(p.paperId);
      continue;
    }
    if (surveySources.length < CANONICAL_SEED_SURVEY_SOURCES) surveySources.push(p);
  }
  const refLists: ThemePaper[][] = [];
  // Same limit as the BFS, which shares this (limit-agnostic) cache.
  const surveyRelatedLimit = width * 4;
  // #1152: the loop below is the walk; this only has its answers ready.
  const overlap =
    deps.seedsOverlap === true && s2Source !== null && s2Expansion !== null
      ? startSeedsOverlap(surveySources, {
          source: s2Source,
          expansion: s2Expansion,
          prefetcher: deps.openalexPrefetch ?? null,
          seedingLimit: CANONICAL_SEED_REFERENCE_LIMIT,
          relatedLimit: surveyRelatedLimit,
          cacheDir: deps.cacheDir,
          logger,
        })
      : null;
  let surveysRead = false;
  try {
    for (const survey of surveySources) {
      const lists: ThemePaper[] = [];
      if (s2Expansion !== null) {
        lists.push(
          ...((await s2Expansion.referencesForSeeding(survey, CANONICAL_SEED_REFERENCE_LIMIT)) ??
            []),
        );
      }
      if (survey.paperId.startsWith("openalex:")) {
        try {
          lists.push(
            ...(await fetchRelated(
              survey.paperId,
              "references",
              surveyRelatedLimit,
              netDeps,
              null,
            )),
          );
        } catch (exc) {
          logger.warn(
            `canonical seeds: references of ${survey.paperId} unavailable: ${String(exc)}`,
          );
        }
      }
      refLists.push(lists);
    }
    surveysRead = true;
  } finally {
    overlap?.close();
    // A failed build sends nothing more to S2 either.
    if (!surveysRead) s2Source?.closeReadAhead();
  }
  const seedIdsSoFar = new Set(seeds.map((p) => p.paperId));
  // Look up the subfield of the candidates the scoped selection will judge
  // (the leading ones by support / citations) before selecting.
  await backfillSubfields(
    rankCanonicalMethodSeeds(refLists, {
      scope: topicScope,
      limit: seedsCount * 3,
      accept: (p) => p.paperId.startsWith("openalex:") && !seedIdsSoFar.has(p.paperId),
    }),
  );
  const canonical = rankCanonicalMethodSeeds(refLists, {
    scope: topicScope,
    limit: seedsCount,
    // BFS-expandable OpenAlex ids only (an S2-id seed would expand through
    // the slow S2 path), with a canonical identity.
    accept: (p) => {
      if (!p.paperId.startsWith("openalex:") || seedIdsSoFar.has(p.paperId) || !resolvable(p))
        return false;
      if (!inSeedScope(seedScope, p)) {
        seedScope.excludedCanonical += 1;
        return false;
      }
      return true;
    },
  });
  if (seedScope.subfield !== null) {
    logger.warn(
      `seed scope: majority subfield ${JSON.stringify(seedScope.subfield)} ` +
        `(${seedScope.known}/${seedScope.total} keyword seeds known); ` +
        `excluded ${seedScope.excludedSurveys.length} survey source(s) and ` +
        `${seedScope.excludedCanonical} canonical candidate(s)`,
    );
  }
  const pickedSeeds = selectThemeSeeds(seeds, canonical, {
    topN: seedsCount,
    canonicalSlots: Math.ceil(seedsCount / 2),
    accept: acceptSeed,
    preferred: (p) => topicScope.role(p) === "subject",
  });
  const canonicalIds = new Set(canonical.map((p) => p.paperId));
  logger.warn(
    `seeds: picked ${pickedSeeds.length}/${seedsCount} from ${seeds.length} ranked candidate(s) and ` +
      `${canonical.length} canonical method paper(s) cited by ${surveySources.length} survey(s): ` +
      pickedSeeds
        .map(
          (p) =>
            `${canonicalIds.has(p.paperId) ? "canonical" : isSurvey(p) ? "survey" : "search"}:${p.paperId}`,
        )
        .join(", "),
  );
  const [resolvedSeeds, seedByGraphId] = resolveAndDedupSeeds(pickedSeeds, aliasIndex);
  seeds = resolvedSeeds;
  // #573: the seeds the BFS starts from, after alias merge, selection and
  // identity dedup — compare this line across rebuilds to see a seed swap.
  logger.info(
    `seeds: final ${seeds.length}/${seedsCount}: ${seeds.map((p) => p.paperId).join(", ")}`,
  );

  // R2-35: acronyms the seeds define for the theme phrase ("Low-Rank
  // Adaptation (LoRA)") count as theme terms from here on (gate, roles,
  // weak-entry checks); the embedding query text is unchanged.
  const derivedAcronyms = topicScope.deriveAcronyms(seeds);
  if (derivedAcronyms.length > 0) {
    topicScope = topicScope.withDerivedTerms(derivedAcronyms);
    logger.warn(`topic terms: derived acronym(s) from the seeds: ${derivedAcronyms.join(", ")}`);
  }
  if (s2Expansion !== null && deps.s2DescendantSearch) {
    const query = descendantSearchQuery(topicScope);
    const seedYears = seeds
      .map((p) => p.year)
      .filter((y): y is number => typeof y === "number" && Number.isInteger(y));
    const yearFrom = seedYears.length > 0 ? Math.min(...seedYears) : null;
    s2Expansion.setDescendantQuery(query, yearFrom);
    logger.info?.(`s2 descendant search: query=${JSON.stringify(query)} from=${yearFrom ?? "-"}`);
  }

  const maxSeedCite = seeds.reduce((max, s) => Math.max(max, Number(s.citationCount) || 0), 0);

  // #560: S2 abstracts for candidates OpenAlex has none for -- gate only,
  // keyed runs only (keyless S2 would just burn the 429 budget).
  const s2AbstractKey = deps.s2Citations?.apiKey ?? null;
  const abstractStats: S2AbstractStats = {
    asked: 0,
    filled: 0,
    titleMismatch: 0,
    notFound: 0,
    failedChunks: 0,
  };
  const abstractTried = new Set<string>();
  // #612: the fallback's own 429s (the citation source's line cannot see them).
  const abstractTelemetry = newFallbackRateLimitTelemetry();
  deps.timing?.addProbe(() => ({
    s2_fallback_429: abstractTelemetry.count,
    s2_fallback_wait_ms: abstractTelemetry.waitedMs,
  }));
  const abstractPrefetchStore = deps.s2AbstractPrefetch === true ? new S2AbstractPrefetch() : null;
  const abstractFallback =
    s2Source !== null && s2AbstractKey
      ? async (papers: ThemePaper[]): Promise<void> => {
          await supplementAbstracts(
            papers,
            {
              fetchImpl: deps.s2Citations?.fetchImpl ?? deps.fetchImpl,
              sleep: deps.sleep,
              pace: () => s2Source.paceWithGap(),
              apiKey: s2AbstractKey,
              logger,
              telemetry: abstractTelemetry,
              prefetched: abstractPrefetchStore,
            },
            abstractTried,
            abstractStats,
          );
        }
      : null;
  // #644: the topic-gate pool's missing abstracts in one batch ahead of
  // the per-list fallback (same pacer, key and telemetry; see
  // S2AbstractPrefetch for why the fallback sees the same answers).
  const abstractPrefetch =
    abstractFallback !== null && abstractPrefetchStore !== null && s2Source !== null
      ? async (papers: ThemePaper[]): Promise<void> => {
          await abstractPrefetchStore.prefetch(
            papers,
            {
              fetchImpl: deps.s2Citations?.fetchImpl ?? deps.fetchImpl,
              sleep: deps.sleep,
              pace: () => s2Source.paceWithGap(),
              apiKey: s2AbstractKey,
              logger,
              telemetry: abstractTelemetry,
            },
            abstractTried,
            abstractStats,
          );
        }
      : null;

  // #605: the seeds' own pages are the first ones the BFS asks for (each
  // seed is the citing paper of its references); request them in the
  // arXiv slots the topic gate and the S2 lookups would leave idle. Only
  // ids already on the seed records: no extra S2 request is made for it.
  if (arxivHtml !== null && deps.arxivHtml?.prefetchSeeds === true) {
    const queued = arxivHtml.prefetch(
      seeds.map((p) => identifiersOf(p).arxiv).filter((a): a is string => a !== null),
    );
    if (queued > 0) logger.info?.(`arxiv html: prefetching ${queued} seed page(s)`);
  }
  // #668: one mark per pass, with the S2 / arXiv counters so far (the
  // Actions timestamps give the times; `s2 time` / `arxiv html time` at
  // the end give the waits). Log only.
  const phaseMark = (phase: string, nodeCount: number, edgeCount: number): void => {
    deps.timing?.mark(phase.replaceAll("-", "_") as CliPhase);
    const parts = [`phase: ${phase} done (nodes=${nodeCount} edges=${edgeCount})`];
    if (s2Source !== null) {
      const st = s2Source.stats;
      parts.push(`s2 requests=${st.requests} 429=${st.rateLimited}`);
    }
    if (arxivHtml !== null) parts.push(`arxiv fetches=${arxivHtml.stats.fetches}`);
    logger.info?.(parts.join("; "));
  };
  let bfsResult: Awaited<ReturnType<typeof runBfsAndDescendants>>;
  let bfsDone = false;
  deps.timing?.mark("seeds");
  try {
    bfsResult = await runBfsAndDescendants(
      seeds,
      // Python's `_run_bfs_and_descendants` stamps `datetime.now(timezone.utc).year`
      // directly (a DIFFERENT clock read from `_rank_and_truncate`'s local
      // `datetime.now().year` inside seed discovery/ranking, which is not
      // plumbed here — see that function's own doc comment).
      {
        depth,
        width,
        maxSeedCite,
        provider,
        llmStrict,
        currentYear: wallClockNow().getUTCFullYear(),
        topicScope,
        nearThreshold,
        s2Relations,
        topicEmbedder: topicEmbedding ? (deps.topicEmbedder ?? null) : null,
        s2Expansion,
        apiCitations: noLlm,
        abstractFallback,
        abstractPrefetch,
        onPhase: phaseMark,
        // #1037: off unless the CLI switch is on (and the read-ahead runs).
        s2EarlyDescendants:
          deps.s2Citations?.readAhead === true && deps.s2Citations.earlyDescendants === true,
      },
      netDeps,
      completeness,
    );
    bfsDone = true;
  } finally {
    // Later pages are requested on demand only; buffered answers stay.
    arxivHtml?.stopPrefetch();
    // #669: the read-ahead lives until the cross-node pass ends.
    if (!bfsDone) {
      s2Source?.closeReadAhead();
      stopArxivBackground();
    }
  }
  if (s2Expansion !== null) logger.info?.(s2Expansion.summary());
  if (abstractFallback !== null) {
    logger.info?.(
      `s2 abstract fallback (gate only): asked=${abstractStats.asked} filled=${abstractStats.filled} ` +
        `title-mismatch=${abstractStats.titleMismatch} not-found=${abstractStats.notFound} failed-chunks=${abstractStats.failedChunks}`,
    );
    logger.info?.(fallbackRateLimitTelemetryLine(abstractTelemetry));
    if (abstractPrefetchStore !== null) logger.info?.(abstractPrefetchStore.summaryLine());
  }
  let nodes = bfsResult.nodes;
  let edges: ThemeEdge[] = bfsResult.edges;
  let seedIds = bfsResult.seedIds;
  const { classifyAttempted, classifySucceeded } = bfsResult;
  if (provider !== null && bfsResult.llmCalls > 0 && bfsResult.llmUnusable > 0) {
    logger.warn(
      `LLM classifier returned nothing usable for ${bfsResult.llmUnusable}/${bfsResult.llmCalls} BFS pair(s); ` +
        "those pairs keep only their heuristic signal and year/citation guesses are emitted as " +
        "citation_heuristic successor edges (confidence 0.4), never as contrasts",
    );
  }

  const apiStats = { apiCitations: bfsResult.apiCitations, s2Unreachable: bfsResult.s2Unreachable };
  // R2-77: the cross-node pass reads every node's reference list; with the
  // influential-classics pass on it also tallies the out-of-graph ones.
  const classicsOn = deps.influentialClassics === true && topicScope.options.gate;
  const outsideReferences: OutsideReferenceTally | null = classicsOn ? new Map() : null;
  const crossStats: CrossNodeStats | null = classicsOn ? emptyCrossNodeStats() : null;
  let walkDone = false;
  try {
    const crossAdded = await addCrossNodeEdges(
      nodes,
      edges,
      {
        provider,
        strictMode: llmStrict,
        s2Relations,
        apiCitations: noLlm,
        apiStats,
        crossref,
        outsideReferences,
        stats: crossStats,
        versionMerges: bfsResult.versionMerges,
      },
      netDeps,
      completeness,
    );
    if (crossAdded > 0) {
      logger.warn(`cross-node pass added ${crossAdded} edges (in-graph citations not seen by BFS)`);
    }
    phaseMark("cross-node", nodes.size, edges.length);
    // #676 x R2-77: the classics pass is the second cross-node pass (the
    // classics' own reference lists), so it runs while the S2 read-ahead is
    // still open and queues those lists like the first pass does; the
    // read-ahead closes only after both passes, even when one throws.
    if (outsideReferences !== null) {
      // R2-77 (#677 review): the admission bar counts the graph as it is
      // published, i.e. without the dataset papers R2-76 removes below.
      const datasetNodeIds = excludeDatasetPapers
        ? new Set(
            datasetExclusions(nodes.values(), {
              focusIds: new Set(seedIds),
              publicationTypeOf: (n) => publicationTypeOf(n),
            }).excluded.map((x) => x.id),
          )
        : null;
      const classics = await addInfluentialClassics(nodes, edges, {
        tally: outsideReferences,
        scope: topicScope,
        nearThreshold,
        relevance: bfsResult.relevance ?? null,
        maxSeedCite,
        admissions: bfsResult.admissions,
        currentYear: wallClockNow().getUTCFullYear(),
        provider,
        strictMode: llmStrict,
        s2Relations,
        apiCitations: noLlm,
        apiStats,
        logger,
        tallyFailures: crossStats?.failed ?? 0,
        datasetNodeIds,
        arxivMaxFetches: deps.influentialClassicsArxivMaxFetches ?? 0,
        authorsById: bfsResult.authorsById,
        versionMerges: bfsResult.versionMerges,
        crossNode: { deps: netDeps, completeness, crossref },
      });
      deps.timing?.mark("influential_classics");
      if (classics.admitted.length > 0) {
        const w = classics.walk;
        logger.warn(
          `influential classics: admitted ${classics.admitted.length} paper(s) the citation ceiling kept out, ` +
            `${classics.edgesAdded} edge(s) from citing nodes + ${classics.walkEdges} from the classics' own references ` +
            // `uncached` is approximate: a list read ahead or cached by the
            // first pass in this run still counts as a request here.
            `(extra requests: ~${w?.uncached ?? 0} reference list(s) of ${w?.lists ?? 0} not cached, ` +
            `${w?.failed ?? 0} failed, ${w?.pairs ?? 0} pair(s) classified, ` +
            `${classics.arxivFetches} arXiv HTML page(s) fetched` +
            (classics.arxivCapSkips > 0
              ? `, ${classics.arxivCapSkips} over the classics' cap`
              : "") +
            "; none for pairs a classic cites)",
        );
        // #668: its own time mark, only when it did work (no classic = the
        // same log as without the pass).
        phaseMark("influential-classics", nodes.size, edges.length);
      }
    }
    walkDone = true;
  } finally {
    s2Source?.closeReadAhead();
    if (!walkDone) stopArxivBackground();
  }
  if (arxivBackground !== null) {
    // #1206: nothing above reads a relation; everything below may.
    await arxivBackground.settle();
    apiStats.apiCitations -= arxivBackground.provisional.apiCitationEdges;
    apiStats.s2Unreachable -= arxivBackground.provisional.s2Unreachable;
    phaseMark("arxiv-wait", nodes.size, edges.length);
    const b = arxivBackground;
    logger.info?.(
      `arxiv html background: pairs=${b.stats.queued} waited=${b.stats.waited} ` +
        `replaced=${b.stats.replaced} walk_blocked_s=${(b.blockedMs / 1000).toFixed(1)}`,
    );
  }
  const readAheadLine = s2Source?.readAheadSummary() ?? null;
  if (readAheadLine !== null) logger.info?.(readAheadLine);
  // R2-20: batched context-LLM answers for the pairs deferred above.
  const deferredChanged = await applyDeferredS2Relations(edges, s2Relations, provider);
  if (deferredChanged > 0) {
    logger.info?.(`context-llm: ${deferredChanged} deferred edge(s) refined by batched answers`);
  }
  // R2-13: explicit versions of one work (FlashAttention -> -2 -> -3)
  // that no citation in the data connects.
  const versionAdded = addVersionFamilyEdges(nodes, edges);
  if (versionAdded > 0) {
    logger.warn(
      `version-family pass added ${versionAdded} title_version edge(s) between explicit versions with no citation in the data`,
    );
  }
  if (s2Source !== null && s2Relations !== null) {
    // Persist before any gate can fail the build: the next run reuses it.
    s2Source.flush();
    const st = s2Relations.stats;
    logger.info?.(s2Source.summary());
    logger.info?.(s2Source.rateLimitTelemetryLine());
    logger.info?.(s2Source.timeLine());
    const forbidden = s2Source.forbiddenWarning();
    if (forbidden !== null) logger.warn(forbidden);
    logger.info?.(
      `s2 relations summary: rule=${st.rule}, context-llm asked=${st.llmAsked} answered=${st.llmAnswered}, ` +
        `left to the abstract/heuristic path: cites_unspecified=${st.unspecified} no-s2-data=${st.noS2Data}`,
    );
    logger.info?.(contextLlmSummary(st));
    // R2-74 (#592): edges whose citation detail was dropped because the
    // final relation/method no longer matched the rule's own result.
    logger.info?.(
      `citation detail: written=${citationDetailStats.written}, dropped=${citationDetailStats.dropped}`,
    );
  }
  if (arxivHtml !== null) {
    arxivHtml.flush();
    logger.info?.(arxivHtml.summary());
    logger.info?.(arxivHtml.timeLine());
    // #702 (#605 D6a): hand the run's counters to the CLI's result JSON.
    deps.arxivHtml?.onStats?.({ ...arxivHtml.stats });
  }
  if (crossref !== null) {
    crossref.flush();
    logger.info?.(crossref.summary());
  }
  if (noLlm) {
    // R2-24: one line saying what the no-LLM mode did with the pairs no
    // citing sentence classified (`s2_unreachable` pairs stay year/citation
    // guesses, which the D3 gate counts as unclassified).
    logger.info?.(
      `lineage-llm: off (API evidence only) — api_citation=${apiStats.apiCitations}, ` +
        `s2_unreachable=${apiStats.s2Unreachable}${s2Relations === null ? ", S2 relations disabled" : ""}`,
    );
  }

  // R2-2d: provisional admissions (co-citation support, abstract-only
  // citing papers) need on-topic NON-seed papers linking to them, which
  // only the cross-node pass can reveal at depth 1.
  if (topicScope.options.gate && bfsResult.provisional.size > 0) {
    const confirmed = confirmSupportAdmissions(nodes, edges, {
      seedIds: new Set(seedIds),
      provisional: bfsResult.provisional,
      onTopicIds: bfsResult.onTopicIds,
      minSupport: topicScope.options.minSupport,
    });
    edges = confirmed.edges;
    if (confirmed.dropped.length > 0) {
      logger.warn(
        `topic gate: dropped ${confirmed.dropped.length}/${bfsResult.provisional.size} provisional node(s) with < ${topicScope.options.minSupport} on-topic non-seed links after the cross-node pass`,
      );
    }
  }

  // R2-30: nodes admitted on a weak topic match need corroboration beyond
  // the single citation that brought them in (known only after the
  // cross-node pass).
  if (topicScope.options.gate && topicScope.options.weakEntryCheck) {
    const beforeWeak = [...nodes.keys()];
    const weak = confirmWeakAdmissions(nodes, edges, {
      seedIds: new Set(seedIds),
      admissions: bfsResult.admissions,
      scope: topicScope,
    });
    edges = weak.edges;
    // #810: the same admissions the check above holds against z >= zHi.
    for (const id of beforeWeak) {
      const a = bfsResult.admissions.get(id);
      if (seedIds.includes(id) || a === undefined || a.z === null) continue;
      if (a.path === "support" || a.why === "support") continue;
      const { zHi } = topicScope.options;
      // z >= zHi is exempt from the check (`confirmWeakAdmissions`).
      const check = a.z >= zHi ? "exempt" : "checked";
      nearThreshold.record("weak-entry", id, a.z, zHi, nodes.has(id), check);
    }
    for (const d of weak.dropped) {
      logger.warn(
        `topic gate: dropped weak-entry node ${d.id} (${d.rule}, z=${d.z === null ? "-" : d.z.toFixed(2)})`,
      );
    }
  }

  // R2-35: embedding-only admissions from well before the earliest seed
  // need a quoted lineage cue from an anchored node.
  if (topicScope.options.gate && topicScope.options.preSeedYears !== null) {
    const pre = confirmPreSeedEmbeddingAdmissions(nodes, edges, {
      seedIds: new Set(seedIds),
      admissions: bfsResult.admissions,
      scope: topicScope,
    });
    edges = pre.edges;
    for (const d of pre.dropped) {
      logger.warn(
        `topic gate: dropped pre-seed embedding-only node ${d.id} (${d.year}, z=${d.z === null ? "-" : d.z.toFixed(2)}; no quoted lineage cue)`,
      );
    }
  }

  // R2-45: niche low-impact leaves (nobody in the graph cites them, < 30
  // citations, at least a year old, no lineage relation) are not lineage.
  {
    const low = pruneLowImpactLeaves(nodes, edges, {
      seedIds: new Set(seedIds),
      currentYear: wallClockNow().getUTCFullYear(),
    });
    edges = low.edges;
    if (low.dropped.length > 0) {
      logger.info(
        `low-impact leaves: dropped ${low.dropped.length} node(s) (< 30 citations, cited by no node of the graph, no lineage relation)`,
      );
      for (const d of low.dropped) {
        logger.info(`low-impact leaf: dropped ${d.id} (${d.year}, ${d.citations} citations)`);
      }
    }
  }

  // R2-28: preprint-venue nodes that DBLP has as a conference / journal
  // paper show that venue (opt-in).
  const dblpYears: Record<string, DblpYearEntry | undefined> = {};
  if (deps.dblpVenues != null) {
    const dblp = new DblpVenueSource(deps.dblpVenues.cachePath, {
      fetchImpl: deps.dblpVenues.fetchImpl ?? deps.fetchImpl,
      sleep: deps.sleep,
      now: wallClockNow,
      monotonicNow: deps.monotonicNow,
      contact: deps.dblpVenues.contact ?? null,
      maxQueries: deps.dblpVenues.maxQueries,
      logger,
    });
    await dblp.correctVenues(nodes);
    dblp.flush();
    logger.info?.(dblp.summary());
    for (const id of nodes.keys()) dblpYears[id] = dblp.entryFor(id);
  }

  // R2-31: a proceedings paper OpenAlex dates one year off (Gori et al.,
  // IJCNN 2005 shown as 2006) takes the DBLP / IEEE-DOI conference year.
  const yearCorrections = correctProceedingsYears(
    nodes as unknown as Map<string, Record<string, unknown> & { id: string }>,
    edges,
    { dblp: dblpYears },
  );
  for (const c of yearCorrections) {
    logger.warn(
      `year correction: ${c.id} ${c.from} -> ${c.to} (${c.source}) ${JSON.stringify(c.title)}`,
    );
  }

  await enrichGithubStars(nodes, {
    cachePath: deps.githubCachePath,
    githubToken: deps.githubToken,
    curated: deps.curatedGithubMap,
    apiDeps: deps.githubApiDeps,
    now: wallClockNow,
    logger,
  });

  // R2-36: OpenAlex records can be corrupted or split (LoRA 2,510 vs S2
  // 24,206), so a node publishes the larger of the two counts. Before the
  // alias dedup, which keeps the higher-count record of a duplicate pair.
  if (deps.s2CitationCounts) {
    await applyS2CitationCounts(nodes, {
      cachePath: deps.s2CitationCounts.cachePath,
      apiKey: deps.s2CitationCounts.apiKey ?? deps.s2Citations?.apiKey ?? null,
      fetchImpl: deps.s2CitationCounts.fetchImpl ?? deps.fetchImpl,
      sleep: deps.sleep,
      now: wallClockNow,
      logger,
      // #562: share the S2 pacer with the other S2 stages (one request per
      // interval across all endpoints); without S2 relations the module keeps
      // its own interval.
      ...(s2Source !== null ? { pace: () => s2Source.pace() } : {}),
      retry: deps.s2CitationCounts.retry ?? null,
    });
  }

  const [dedupedNodes, nodeRemap, dedupedSeedByGraphId] = dedupNodesByStrongAlias(
    nodes,
    seedByGraphId,
    aliasIndex,
  );
  nodes = dedupedNodes;
  if (nodeRemap.size > 0) {
    // R2-48: a node merged away by a shared strong alias takes its edges
    // with it (their evidence hash binds the removed id) instead of
    // aborting the whole build.
    const merged = dropEdgesOfMergedNodes(edges, nodeRemap);
    edges = merged.edges;
    if (merged.dropped.length > 0) {
      logger.warn(
        `strong-alias dedup: ${nodeRemap.size} duplicate node(s) merged; dropped ${merged.dropped.length} edge(s) bound to the removed ids`,
      );
    }
    seedIds = [...new Set(seedIds.map((sid) => nodeRemap.get(sid) ?? sid))].sort(codepointCompare);
  }

  // R2-17: 2-cycles from revised preprints (PVT <-> PVT v2) keep only the
  // direction consistent with the years.
  const reversed = dropReversedEdges(nodes, edges);
  edges = reversed.edges;
  for (const d of reversed.dropped) {
    logger.warn(`reversed edge: dropped ${d.src} -> ${d.dst} (${d.relation}; ${d.reason})`);
  }
  if (reversed.loneInverted > 0) {
    logger.info(
      `reversed edge: kept ${reversed.loneInverted} year-inverted edge(s) with no reverse edge (preprint vs venue year)`,
    );
  }

  // R2-22: mis-merged bibliographic records (an OpenAlex slide-deck record
  // carrying ChebNet's citations). Dropped non-focus nodes take their edges
  // with them; flagged ones stay and are listed in meta for the audit.
  // R2-31: plus mixed records whose in-graph citers predate them
  // (W4322614756: a 2025 title cited by 2021 GNN papers).
  const suspects = mergeSuspects(
    suspectMergedRecords(nodes.values() as Iterable<Record<string, unknown> & { id: string }>, {
      focusIds: new Set(seedIds),
      currentYear: wallClockNow().getUTCFullYear(),
    }),
    chronologyInversions(
      nodes as unknown as Map<string, Record<string, unknown> & { id: string }>,
      edges,
      { focusIds: new Set(seedIds) },
    ),
  );
  const droppedRecords = new Set(suspects.filter((s) => s.action === "dropped").map((s) => s.id));
  if (droppedRecords.size > 0) {
    for (const id of droppedRecords) nodes.delete(id);
    edges = edges.filter((e) => !droppedRecords.has(e.src) && !droppedRecords.has(e.dst));
  }
  for (const s of suspects) {
    logger.warn(
      `suspect record: ${s.action} ${s.id} (${s.reasons.join(", ")}) ${JSON.stringify(s.title)}`,
    );
  }

  // R2-76 (design 41): a method lineage holds no dataset / benchmark
  // papers (ADE20K, SYNTHIA, COCO-Stuff in Semantic Segmentation). They
  // take their edges with them; nodes left without edges are pruned below.
  const datasetExcluded = excludeDatasetPapers
    ? datasetExclusions(nodes.values(), {
        focusIds: new Set(seedIds),
        publicationTypeOf: (n) => publicationTypeOf(n),
      })
    : { excluded: [], keptFocus: [] };
  if (datasetExcluded.excluded.length > 0) {
    const gone = new Set(datasetExcluded.excluded.map((x) => x.id));
    for (const id of gone) nodes.delete(id);
    edges = edges.filter((e) => !gone.has(e.src) && !gone.has(e.dst));
  }
  const excludedDatasetIds = new Set(datasetExcluded.excluded.map((x) => x.id));
  for (const x of datasetExcluded.excluded) {
    logger.warn(`topic gate: excluded dataset/benchmark paper ${x.id} (${x.reason})`);
  }
  for (const x of datasetExcluded.keptFocus) {
    logger.warn(
      `topic gate: kept dataset/benchmark-like seed ${x.id} (${x.reason}; seeds are never removed)`,
    );
  }

  const cleanedEdges = filterEdgesByRationale(edges);

  logClassifySummary(
    classifyAttempted,
    classifySucceeded,
    {
      hasExtraNodes: nodes.size > seedIds.length,
      hasEdges: cleanedEdges.length > 0,
      llmEnabled: provider !== null,
    },
    { logger },
  );
  // No LLM calls happen after this point: report the provider's own
  // rate-limit accounting (calls / 429s / waits / breaker) next to it.
  const usage = innerProviderForSummary?.usageSummary?.();
  if (usage) logger.info?.(usage);
  // R2-20: the context-model member(s) that only the context chain holds.
  for (const u of allUsage()) {
    if (u.summary && !(usage ?? "").includes(u.summary)) logger.info?.(u.summary);
  }

  // Wire aliases + deterministic duplicate elimination/order.
  const edgeGroups = new Map<string, ThemeEdge[]>();
  const groupKeys: [string, string, string][] = [];
  for (const edge of cleanedEdges) {
    if (
      !(
        typeof edge.relation === "string" &&
        typeof edge.confidence === "number" &&
        edge.provenance !== null &&
        typeof edge.provenance === "object"
      )
    ) {
      throw new RangeError("legacy or incomplete theme edge cannot be serialized");
    }
    const key = `${edge.src}\u0000${edge.dst}\u0000${edge.relation}`;
    const list = edgeGroups.get(key);
    if (list) {
      list.push(edge);
    } else {
      edgeGroups.set(key, [edge]);
      groupKeys.push([edge.src, edge.dst, edge.relation]);
    }
  }
  groupKeys.sort(
    (a, b) =>
      codepointCompare(a[0], b[0]) || codepointCompare(a[1], b[1]) || codepointCompare(a[2], b[2]),
  );
  const orderedEdges = groupKeys.map(([src, dst, relation]) => {
    const group = edgeGroups.get(`${src}\u0000${dst}\u0000${relation}`)!;
    const best = pickEdgeWinner(group);
    return best;
  });

  const focusIdSet = new Set(seedIds);
  for (const node of nodes.values()) {
    // Unlike `toNode`'s own conditional-omit behaviour (only sets the key
    // when true), this final pass ALWAYS sets `is_focus` explicitly —
    // matching Python's `node["is_focus"] = node["id"] in focus_ids`,
    // which runs unconditionally over every node here.
    node.is_focus = focusIdSet.has(node.id);
    delete (node as Record<string, unknown>).seed_paper_id;
    if (node.is_focus) {
      const seedPaperId = dedupedSeedByGraphId.get(node.id);
      if (!isPaperId(seedPaperId)) {
        throw new RangeError(`theme focus node ${JSON.stringify(node.id)} lacks canonical seed`);
      }
      node.seed_paper_id = seedPaperId;
    }
  }
  const orderedNodes = pruneEdgelessNodes(
    [...nodes.values()].sort((a, b) => codepointCompare(a.id, b.id)),
    orderedEdges,
  );

  // R2-30: one line per kept non-focus node saying how it entered the
  // graph and which edges hold it there (the audit's "why is this here").
  for (const node of orderedNodes) {
    if (node.is_focus === true) continue;
    const a = bfsResult.admissions.get(node.id);
    const incident = orderedEdges
      .filter((e) => e.src === node.id || e.dst === node.id)
      .map((e) => {
        const m = (e.provenance as Record<string, Record<string, unknown>>).classification?.method;
        return `${e.relation}/${String(m)}`;
      });
    logger.info?.(
      `topic gate: node ${node.id} entered=${a ? `${a.path}/${a.why}` : "unknown"} ` +
        `z=${a?.z == null ? "-" : a.z.toFixed(2)} edges=${incident.length} [${incident.join(",")}] ` +
        JSON.stringify(String(node.title ?? "").slice(0, 80)),
    );
  }

  const sortedFocus = [...focusIdSet].sort(codepointCompare);
  const topicalRoot = pickRootSeed(sortedFocus, orderedEdges, {
    scope: topicScope,
    papers: nodes as ReadonlyMap<string, TopicPaperLike>,
  });
  // R2-13: the artifact contract (`contract/v1.ts` root_deterministic, and
  // the web parser) requires the highest-degree focus node as root. The
  // R2-2b topical rule can pick another seed (a foundational seed ranks
  // first: FlashAttention over the better-connected FlashAttention-2 once
  // the versions are linked), which made the build throw. Keep the
  // contract's root and log the disagreement.
  const rootId = pickRootSeed(sortedFocus, orderedEdges);
  if (topicalRoot !== rootId) {
    logger.warn(
      `root: topical choice ${topicalRoot} differs from the contract's highest-degree focus ${rootId}; using ${rootId}`,
    );
  }

  const provenanceBreakdown: Record<string, number> = {};
  for (const e of orderedEdges) {
    const method = (e.provenance as Record<string, Record<string, unknown>>).classification
      ?.method as string;
    provenanceBreakdown[method] = (provenanceBreakdown[method] ?? 0) + 1;
  }

  const canonicalSeedIds = seedIds.filter((id) => canonicalIds.has(id)).sort(codepointCompare);
  // R2-70: a fold into a candidate that was later dropped (provisional /
  // pending) names no published node; report only survivors that ship,
  // under their final (alias-deduplicated) ID.
  const publishedIds = new Set(orderedNodes.map((n) => n.id));
  // #1081: what the folds left. Logged here; the release check refuses the
  // certain ones (`dataOnlyCheckCli.ts`).
  const samePaper = findSamePaperPairs(orderedNodes);
  for (const [kind, pairs] of Object.entries(samePaper)) {
    for (const p of pairs) {
      logger.warn(
        `same paper (${kind}): ${p.a} and ${p.b} ${JSON.stringify(p.title.slice(0, 80))} (${p.evidence})`,
      );
    }
  }
  const versionMerges = bfsResult.versionMerges
    .map((m) => ({ ...m, survivor: nodeRemap.get(m.survivor) ?? m.survivor }))
    .filter((m) => publishedIds.has(m.survivor));
  const payload = {
    schema_version: LINEAGE_ARTIFACT_VERSION,
    root: rootId,
    nodes: orderedNodes,
    edges: orderedEdges,
    clusters: [] as unknown[],
    meta: {
      kind: "theme",
      generator: PRODUCER_NAME,
      source: "build_theme_lineage.py",
      theme: sanitised,
      slug,
      keywords,
      seeds: seedIds,
      depth,
      since_year: sinceYear,
      // Python's `_iso_z` is `isoformat().replace("+00:00", "Z")`, which
      // (unlike `Date.toISOString()`) omits `.000` for a whole-second
      // clock — use `pyIsoformat` for byte-identical output.
      generated_at: pyIsoformat(wallClockNow()).replace("+00:00", "Z"),
      provenance_breakdown: provenanceBreakdown,
      completeness: completeness.asMeta(),
      // R2-11 (design 41 D7): which topic rule admitted the nodes.
      ...(bfsResult.topicGate !== null ? { topic_gate: bfsResult.topicGate } : {}),
      // R2-17: seeds taken from the theme surveys' reference lists (canonical
      // method papers). Their titles often omit the theme words (GraphSAGE:
      // "Inductive Representation Learning on Large Graphs"), so the
      // seed-topic audit accepts them on this provenance instead.
      ...(canonicalSeedIds.length > 0 ? { canonical_seeds: canonicalSeedIds } : {}),
      // R2-66 (#473): which sense of the field name the seeds follow; the
      // page notes it when the other sense was excluded.
      ...(seedScope.subfield !== null
        ? {
            seed_scope: {
              subfield: seedScope.subfield,
              excluded_surveys: seedScope.excludedSurveys,
              excluded_canonical: seedScope.excludedCanonical,
            },
          }
        : {}),
      // R2-70 (#498): preprint / renamed venue version folded by the
      // explicit fallback rule (no shared stable ID); both IDs kept.
      ...(versionMerges.length > 0 ? { version_merges: versionMerges } : {}),
      // R2-22: records the identity guard dropped or flagged.
      ...(suspects.length > 0 ? { suspect_records: suspects } : {}),
      // R2-76: dataset / benchmark papers excluded from the lineage.
      ...(datasetExcluded.excluded.length > 0
        ? {
            excluded_dataset_papers: datasetExcluded.excluded.map((x) => ({
              id: x.id,
              reason: x.reason,
            })),
          }
        : {}),
      // R2-31: one-year proceedings dating slips corrected from DBLP / the DOI.
      ...(yearCorrections.length > 0 ? { year_corrections: yearCorrections } : {}),
      // R2-24: built without any LLM (API evidence only).
      ...(noLlm ? { lineage_llm: "off" } : {}),
      // R2-74 (#592): this build could emit the optional edge `citation`
      // (Semantic Scholar relations on), so an edge without it has no
      // detail rather than coming from an older builder. Builds without S2
      // (e.g. the OpenAlex-only Python parity fixture) stay byte-identical.
      ...(s2Relations !== null && citationDetailEnabled()
        ? { citation_detail_version: CITATION_DETAIL_VERSION }
        : {}),
    },
  };

  for (const node of orderedNodes) {
    if (node.is_focus === true && !isPaperId(node.seed_paper_id)) {
      throw new RangeError(`theme focus node ${JSON.stringify(node.id)} lacks canonical seed`);
    }
  }
  const issues = validateLineageArtifact(payload, { kind: "theme" });
  if (issues.length > 0) {
    const detail = issues
      .slice(0, 8)
      .map((issue) => `${issue.code}:${issue.path}`)
      .join("; ");
    throw new RangeError(`generated theme violates ${LINEAGE_ARTIFACT_VERSION}: ${detail}`);
  }

  const outPath = output !== null ? output : themeLineagePath(deps.docsRoot, slug);

  if (completeness.supplementFailures.length > 0 && focusIds(orderedNodes).size === 0) {
    for (const reason of completeness.supplementFailures) {
      completeness.subjectFailed(
        `no focus paper survived; supplementary failure promoted: ${reason}`,
      );
    }
    completeness.supplementFailures.length = 0;
  }
  if (!completeness.subjectComplete) {
    throw new IncompleteBuildError(completeness.subjectGateMessage());
  }
  {
    const blocked = themeIncompleteGateBlocks(
      completeness,
      {
        newNodeCount: orderedNodes.length,
        newEdgeCount: orderedEdges.length,
        publishedPath: outPath,
        newNodes: orderedNodes,
        newEdges: orderedEdges,
        // R2-76: published dataset/benchmark papers are gone on purpose:
        // those the rule flags on the published node itself, and those this
        // build excluded (meta.excluded_dataset_papers) — the OpenAlex
        // type=dataset signal is not in the published node, so without the
        // second test such a node would be counted as lost (exit 4).
        ...(excludeDatasetPapers
          ? {
              isIntentionalExclusion: intentionalDatasetExclusion(excludedDatasetIds),
            }
          : {}),
      },
      { allowIncomplete, allowLeftOut },
    );
    if (blocked) throw new IncompleteBuildError(blocked);
  }

  if (!allowEdgeless && orderedEdges.length === 0) {
    throw new ZeroEdgeBuildError(
      `0 edges produced for theme ${JSON.stringify(sanitised)} (slug ${JSON.stringify(slug)}) over ${orderedNodes.length} node(s); refusing to write ${outPath}`,
    );
  }

  // R2-6 (design 41 D3): refuse to publish a lineage whose relations are
  // mostly year/citation guesses (no evidence source answered).
  const classifiedRate = evidenceClassifiedRate(provenanceBreakdown);
  logger.info(
    `evidence-classified rate: ${classifiedRate.ratio === null ? "n/a" : `${(classifiedRate.ratio * 100).toFixed(1)}%`} ` +
      `(classified=${classifiedRate.classified}/${classifiedRate.total}, ` +
      `citation-only (api_citation)=${classifiedRate.referenceOnly}, year/citation guesses=${classifiedRate.guessed})` +
      (minClassifiedRate !== null
        ? `, threshold=${(minClassifiedRate * 100).toFixed(1)}%`
        : ", gate disabled"),
  );
  if (
    minClassifiedRate !== null &&
    classifiedRate.ratio !== null &&
    classifiedRate.ratio < minClassifiedRate
  ) {
    throw new DegradedClassificationError(sanitised, classifiedRate, minClassifiedRate, allUsage());
  }

  // `payload` itself keeps plain-number edge confidence (already validated
  // above, and read again below by `expansionGateBlocks`); only the bytes
  // written to disk need the float marker (p4-followups #24).
  const payloadForJson = { ...payload, edges: orderedEdges.map(edgeForJson) };
  const text = `${pyJsonDumps(payloadForJson, { ensureAscii: false, indent: 2 })}\n`;
  const refusal = options.publishGuard?.(text, outPath) ?? null;
  if (refusal !== null) throw new RegressionRefusedError(refusal);
  atomicWriteText(outPath, text);
  logger.warn(
    `wrote ${outPath} (nodes=${orderedNodes.length} edges=${orderedEdges.length} root=${rootId})`,
  );
  return outPath;
}

/**
 * Among duplicate edges (same src / dst / relation) the smallest canonical
 * JSON wins. #592: the comparison ignores the optional `citation` detail
 * (a `citation` key sorts before `conf`, so it would otherwise make the
 * labelled duplicate win and change the published confidence / rationale /
 * provenance); the winner keeps its own detail.
 */
export function pickEdgeWinner<T extends Parameters<typeof edgeForJson>[0]>(
  group: readonly T[],
): T {
  const rank = (edge: T): string => {
    const { citation: _citation, ...rest } = edgeForJson(edge) as Record<string, unknown>;
    return pyJsonDumps(rest, { ensureAscii: false, sortKeys: true, separators: [",", ":"] });
  };
  let best = group[0]!;
  let bestJson = rank(best);
  for (const candidate of group.slice(1)) {
    const candidateJson = rank(candidate);
    if (codepointCompare(candidateJson, bestJson) < 0) {
      best = candidate;
      bestJson = candidateJson;
    }
  }
  return best;
}
