/**
 * Theme seed discovery — TS port of the orchestration layer in
 * `paperpilot/scripts/build_theme_lineage.py`: `_resolve_openalex_to_s2`,
 * `_apply_seed_filters`, `_openalex_search_per_keyword`,
 * `_discover_seeds_openalex_primary`, `_search_one_keyword_via_s2`,
 * `_top_up_via_openalex`, `discover_seeds`, `_is_survey`,
 * `_compute_seed_score`, `_rank_and_truncate`.
 *
 * Safety contracts: LIN-15 (seed-search failures record a subject
 * failure rather than collapsing to a plain empty seed set), LIN-20
 * (S2's own transient failures — non-200, malformed body — must not be
 * cached as a genuine empty answer), LIN-21 (S2 `/paper/batch`
 * `allow_none=true`: a `null` entry is an accepted non-match; a broken
 * non-null entry or a short page is a subject failure), LIN-27
 * (`fieldsOfStudy` API-level gate on the S2 search).
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { codepointCompare } from "@paperpilot/core";
import type { FetchLike } from "../../collect/http/requestWithRetry.js";
import {
  DEFAULT_DEADLINE_MULTIPLIER,
  type RequestWithRetryOptions,
  requestWithRetry,
} from "../../collect/http/requestWithRetry.js";
import { firstUnusable } from "../../collect/signals/payload.js";
import {
  type PacerGate,
  pacerGatedMs,
  processPacerGate,
  withPacerGate,
} from "../shared/pacerClient.js";
import { isSurveyLike, type SurveyPaperLike } from "../shared/surveyLike.js";
import {
  type BuildCompletenessLike,
  discoverSeedsViaOpenalex,
  logTitle,
  type OpenAlexDeps,
} from "./openalexFetch.js";
import { extractDoi, openalexShortId, type ThemePaper, workToPaperDict } from "./openalexWork.js";
import { s2PaperShape } from "./payloadShape.js";
import { mapS2PapersToOpenalex, S2_KEPT_EXTERNAL_IDS } from "./s2Expansion.js";
import {
  filterDenylistedSeeds,
  filterThemeBlacklist,
  filterTopicRelevantSeeds,
  type ThemeSeedLike,
} from "./seedFilters.js";
import { looksLikeDataset, TopicScope } from "./topicScope.js";
import { readVersionedCache, writeVersionedCache } from "./versionedCache.js";

// ---- S2 endpoints (seed discovery only; BFS over S2 is out of this
// port's scope — see the brief's "legacy S2-primary path" note) ----

const S2_FIELDS_SEARCH = "paperId,title,year,venue,citationCount,authors,abstract,externalIds";
const S2_SEARCH_URL = "https://api.semanticscholar.org/graph/v1/paper/search";
const S2_SEARCH_LIMIT = 50;
/** LIN-27: scope S2 search to AI/CS-adjacent fields so the topic filter
 * isn't the only thing standing between us and medical/biology papers
 * sharing generic theme words. */
const S2_FIELDS_OF_STUDY = "Computer Science,Mathematics,Linguistics";
const S2_BATCH_URL = "https://api.semanticscholar.org/graph/v1/paper/batch";
/** `/paper/batch` caps at 500 ids per call; cap our send to half of that
 * so even a wide OpenAlex page can never overflow. */
const S2_BATCH_MAX_IDS = 250;

export const SEARCH_CACHE_VERSION = "s2-search-cache-v1";

export interface DiscoverSeedsDeps extends OpenAlexDeps {
  fetchImpl: FetchLike;
  cacheDir: string;
  /** R2-14: S2 key (`x-api-key`) for the seed search, when configured. */
  s2ApiKey?: string | null;
  /** #742 PR2b: the global Pacer for the S2 search / batch requests.
   * Omitted = the process client (PAPERPILOT_PACER_URL/_TOKEN; none when
   * unset); `null` = off. */
  s2Gate?: PacerGate | null;
}

/** R2-14: retry budget of the S2 search when it stands in for a failed
 * OpenAlex search — the keyless pool 429s in bursts, so wait longer than
 * the default ~60 s (backoff 2..30 s, 6 retries, 150 s overall). */
const S2_FALLBACK_SEARCH_BUDGET = {
  overallDeadlineMs: 150_000,
  retry429: { maxRetries: 6, maxWaitMs: 30_000, giveUpIfHintAboveMs: 120_000 },
} as const;

interface HttpResponseLike {
  status: number;
  json(): Promise<unknown>;
}

async function s2Get(
  method: "GET" | "POST",
  url: string,
  options: {
    params?: Record<string, string | number>;
    jsonBody?: unknown;
    timeoutMs: number;
    budget?: Pick<RequestWithRetryOptions, "overallDeadlineMs" | "retry429">;
  },
  deps: DiscoverSeedsDeps,
): Promise<HttpResponseLike | null> {
  const headers: Record<string, string> = { "User-Agent": "PaperPilot/0.1" };
  if (deps.s2ApiKey) headers["x-api-key"] = deps.s2ApiKey;
  // #742 PR2b: every attempt takes a global S2 slot first (the same Pacer
  // as S2CitationSource). Env unset: `deps` itself, unchanged.
  const gate = deps.s2Gate === undefined ? processPacerGate() : deps.s2Gate;
  const gated = withPacerGate(deps, gate, "s2");
  const request = {
    method,
    url,
    params: options.params,
    jsonBody: options.jsonBody,
    headers,
    timeoutMs: options.timeoutMs,
    ...options.budget,
  };
  if (gated === deps) return (await requestWithRetry(request, deps)) as HttpResponseLike | null;
  // PR2c: the Pacer's waits are off the retry budget's clock, so a busy
  // Pacer can make this call take longer than the budget; say so.
  const realNow = deps.now ?? (() => performance.now());
  const startedAt = realNow();
  try {
    return (await requestWithRetry(request, gated)) as HttpResponseLike | null;
  } finally {
    const budgetMs =
      options.budget?.overallDeadlineMs ?? options.timeoutMs * DEFAULT_DEADLINE_MULTIPLIER;
    const tookMs = realNow() - startedAt;
    const waitedMs = pacerGatedMs(gated);
    if (waitedMs > 0 && tookMs > budgetMs) {
      deps.logger?.warn(
        `S2 seed search: global pacer waits (${(waitedMs / 1000).toFixed(1)} s) stretched the ${(budgetMs / 1000).toFixed(0)} s retry budget to ${(tookMs / 1000).toFixed(1)} s (${method} ${url.split("?")[0]})`,
      );
    }
  }
}

// ---- _resolve_openalex_to_s2 ----

/** POST OpenAlex DOIs to S2 `/paper/batch`; return S2-shape dicts.
 * Returns `[]` on error (never `null`) so callers fall through to
 * whatever S2 search managed to surface; the failure is recorded in
 * `completeness` (LIN-15/21) when one is supplied. */
export async function resolveOpenalexToS2(
  works: readonly Record<string, unknown>[],
  deps: DiscoverSeedsDeps,
  completeness?: BuildCompletenessLike | null,
): Promise<ThemePaper[]> {
  const ids: string[] = [];
  for (const work of works) {
    const doi = extractDoi(work);
    if (!doi) continue;
    ids.push(`DOI:${doi}`);
    if (ids.length >= S2_BATCH_MAX_IDS) break;
  }
  if (ids.length === 0) return [];

  const resp = await s2Get(
    "POST",
    S2_BATCH_URL,
    { params: { fields: S2_FIELDS_SEARCH }, jsonBody: { ids }, timeoutMs: 30_000 },
    deps,
  );
  if (resp === null || resp.status !== 200) {
    const status = resp ? resp.status : null;
    deps.logger?.warn(`S2 /paper/batch failed (status=${status}) — OpenAlex DOIs unresolved`);
    completeness?.subjectFailed(
      `s2 /paper/batch failed while resolving ${ids.length} OpenAlex DOI(s) (status=${status})`,
    );
    return [];
  }
  let data: unknown;
  try {
    data = await resp.json();
  } catch (exc) {
    deps.logger?.warn(`S2 /paper/batch JSON parse failed: ${String(exc)}`);
    completeness?.subjectFailed("s2 /paper/batch returned a malformed body");
    return [];
  }
  if (!Array.isArray(data)) {
    completeness?.subjectFailed("s2 /paper/batch returned a non-array body");
    return [];
  }
  if (data.length !== ids.length) {
    completeness?.subjectFailed(
      `s2 /paper/batch returned ${data.length} entries for ${ids.length} ids`,
    );
    return [];
  }
  const bad = firstUnusable(data, (e) => Boolean(s2PaperShape(e)), { allowNone: true });
  if (bad !== null) {
    const [index, item] = bad;
    completeness?.subjectFailed(
      `s2 /paper/batch returned a malformed entry at index ${index} (type=${typeOf(item)})`,
    );
    return [];
  }
  const resolved: ThemePaper[] = [];
  for (const entry of data) {
    if (entry !== null && typeof entry === "object" && !Array.isArray(entry)) {
      const e = entry as Record<string, unknown>;
      if (e.paperId && e.title) resolved.push(e as unknown as ThemePaper);
    }
  }
  return resolved;
}

function typeOf(value: unknown): string {
  if (value === null) return "NoneType";
  if (Array.isArray(value)) return "list";
  return typeof value;
}

// ---- _is_survey / _compute_seed_score / _rank_and_truncate (#209 Tier 1) ----

const SEED_VELOCITY_AGE_FLOOR_YEARS = 0.5;
const SURVEY_VELOCITY_PENALTY = 0.3;
/** R2-15: the shared survey test (`shared/surveyLike.ts`: publication
 * type, title incl. the #209 prefix/colon forms, abstract). */
export function isSurvey(paper: SurveyPaperLike): boolean {
  return isSurveyLike(paper);
}

export function computeSeedScore(
  paper: { title?: unknown; citationCount?: unknown; year?: unknown },
  currentYear: number,
): number {
  const cites = Number(paper.citationCount) || 0;
  const year = paper.year;
  let age: number;
  if (typeof year !== "number" || !Number.isInteger(year) || year > currentYear) {
    age = SEED_VELOCITY_AGE_FLOOR_YEARS;
  } else {
    age = Math.max(currentYear - year, SEED_VELOCITY_AGE_FLOOR_YEARS);
  }
  let score = (cites + 1) / age;
  if (isSurvey(paper)) score *= SURVEY_VELOCITY_PENALTY;
  return score;
}

/** `options.currentYear` defaults to the LOCAL wall-clock year
 * (`new Date().getFullYear()`), matching Python's `_rank_and_truncate`,
 * which reads local `datetime.now().year` — a different clock read
 * from `_run_bfs_and_descendants`'s own `datetime.now(timezone.utc).year`
 * (see `bfs.ts`'s `RunBfsOptions.currentYear`). Pass it explicitly for
 * deterministic tests/parity runs. */
export function rankAndTruncate<
  T extends { year?: unknown; title?: unknown; citationCount?: unknown },
>(
  papers: Iterable<T>,
  options: {
    topN: number;
    sinceYear: number | null;
    currentYear?: number;
    /** R2-2b: per-paper multiplier on the velocity score (topic role,
     * `TopicScope.seedWeight`). Omitted -> 1 for every paper. */
    weight?: (paper: T) => number;
    /** #573: one header plus one line per ranked candidate (velocity,
     * weight, score, kept or not). Logging only. */
    log?: (msg: string) => void;
  },
): T[] {
  let candidates = [...papers];
  if (options.sinceYear !== null) {
    candidates = candidates.filter(
      (p) =>
        typeof p.year === "number" &&
        Number.isInteger(p.year) &&
        (p.year as number) >= options.sinceYear!,
    );
  }
  const currentYear = options.currentYear ?? new Date().getFullYear();
  const weight = options.weight ?? (() => 1);
  const scored = candidates.map((p, i) => {
    const velocity = computeSeedScore(p, currentYear);
    const w = weight(p);
    return { p, i, velocity, w, score: velocity * w };
  });
  scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.i - b.i));
  const kept = scored.slice(0, options.topN);
  if (options.log) logSeedRank(options.log, scored, kept.length, options, currentYear);
  return kept.map((s) => s.p);
}

/** #573: the velocity ranking as the log sees it (at most candidates + 1
 * lines). With the on-demand pool (`rankLimit` = seeds x 4) every
 * candidate is usually kept, so a seed swap shows in the search lines
 * and the final-seed line rather than in `selected=`. */
function logSeedRank(
  log: (msg: string) => void,
  scored: readonly {
    p: { paperId?: unknown; title?: unknown };
    velocity: number;
    w: number;
    score: number;
  }[],
  keptCount: number,
  options: { topN: number; sinceYear: number | null },
  currentYear: number,
): void {
  log(
    `seed rank: ${scored.length} candidate(s), keep top ${options.topN} ` +
      `(since=${options.sinceYear ?? "-"}, year=${currentYear})`,
  );
  scored.forEach((s, r) => {
    log(
      `seed rank: #${r + 1} ${String(s.p.paperId ?? "?")} velocity=${s.velocity.toFixed(2)} ` +
        `weight=${s.w.toFixed(2)} score=${s.score.toFixed(2)} selected=${r < keptCount ? "yes" : "no"} ` +
        `title=${JSON.stringify(logTitle(s.p.title))}`,
    );
  });
}

// ---- _apply_seed_filters ----

/**
 * Denylist / topic-relevance / blacklist filters, then velocity ranking.
 * R2-2b: with a theme, each seed's velocity score is multiplied by its
 * topic-role weight (`TopicScope.seedWeight`), so a paper whose title is
 * about the theme outranks one that merely uses it as a method component
 * ("SuperGlue: ... With Graph Neural Networks") or mentions it only in
 * the abstract. `topicScope: null` disables the weighting.
 */
export function applySeedFilters<T extends ThemeSeedLike & { year?: unknown }>(
  byId: ReadonlyMap<string, T>,
  options: {
    theme: string | null;
    topN: number;
    sinceYear: number | null;
    topicScope?: TopicScope | null;
    /** #573: passed on to `rankAndTruncate`. */
    log?: (msg: string) => void;
  },
): T[] {
  let candidates = [...byId.values()];
  candidates = filterDenylistedSeeds(candidates);
  let scope: TopicScope | null = null;
  if (options.theme) {
    candidates = filterTopicRelevantSeeds(candidates, options.theme);
    candidates = filterThemeBlacklist(candidates, options.theme);
    scope =
      options.topicScope === undefined ? TopicScope.forTheme(options.theme) : options.topicScope;
  }
  return rankAndTruncate(candidates, {
    topN: options.topN,
    sinceYear: options.sinceYear,
    weight: scope ? (p) => scope.seedWeight(p) : undefined,
    log: options.log,
  });
}

/** #573: `deps.logger.info` as a `log` callback, or undefined when the
 * logger has no `info` (warn-only loggers get no extra lines). */
function infoLog(deps: OpenAlexDeps): ((msg: string) => void) | undefined {
  return deps.logger?.info ? (msg) => deps.logger?.info?.(msg) : undefined;
}

// ---- _openalex_search_per_keyword / _discover_seeds_openalex_primary ----

export async function openalexSearchPerKeyword(
  keywords: readonly string[],
  options: { topN: number; sinceYear: number | null },
  deps: OpenAlexDeps,
  completeness?: BuildCompletenessLike | null,
): Promise<Record<string, unknown>[]> {
  const byId = new Map<string, Record<string, unknown>>();
  for (const kw of keywords) {
    if (!kw || !kw.trim()) continue;
    const works = await discoverSeedsViaOpenalex(
      { query: kw, topN: options.topN, sinceYear: options.sinceYear, completeness },
      deps,
    );
    for (const work of works) {
      const wid = openalexShortId(work.id);
      if (wid && !byId.has(wid)) byId.set(wid, work);
    }
  }
  return [...byId.values()];
}

/**
 * R2-14: S2 `/paper/search` for a keyword whose OpenAlex search failed
 * (429 past the retry budget, deadline, 5xx, malformed page), with the
 * same filters: Computer Science field (`fieldsOfStudy`), `year=<since>-`,
 * then the usual seed filters. Each hit is mapped to its OpenAlex Work
 * (one batched DOI lookup) so seeds keep their usual `openalex:W…` ids;
 * hits OpenAlex cannot map (or all of them, when OpenAlex is still
 * refusing) keep their S2 ids. Returns `null` when S2 failed too.
 */
async function s2SeedFallback(
  keyword: string,
  sinceYear: number | null,
  deps: DiscoverSeedsDeps,
): Promise<ThemePaper[] | null> {
  const failures: string[] = [];
  const papers = await searchOneKeywordViaS2(
    { keyword, sinceYear, budget: S2_FALLBACK_SEARCH_BUDGET },
    deps,
    {
      subjectFailed: (r) => failures.push(r),
    },
  );
  if (failures.length > 0) return null;
  const usable = papers.filter(
    (p) => typeof p.paperId === "string" && /^[0-9a-f]{40}$/.test(p.paperId),
  );
  const normalised: ThemePaper[] = usable.map((p) => ({
    ...p,
    venue: typeof p.venue === "string" ? p.venue : "",
    abstract: typeof p.abstract === "string" ? p.abstract : "",
    citationCount: Number(p.citationCount) || 0,
    authors: Array.isArray(p.authors) ? p.authors : [],
    externalIds: Object.fromEntries(
      Object.entries((p.externalIds ?? {}) as Record<string, unknown>)
        .filter(
          ([k, v]) =>
            S2_KEPT_EXTERNAL_IDS.includes(k) && (typeof v === "string" || typeof v === "number"),
        )
        .map(([k, v]) => [k, String(v)]),
    ),
  }));
  const mapped = normalised.length > 0 ? await mapS2PapersToOpenalex(normalised, deps) : null;
  return normalised.map((p) => {
    const oa = mapped?.get(p.paperId);
    if (!oa) return p;
    return {
      ...oa,
      year: oa.year ?? p.year,
      abstract: oa.abstract || p.abstract,
      externalIds: { ...p.externalIds, ...oa.externalIds },
    };
  });
}

export async function discoverSeedsOpenalexPrimary(
  options: {
    keywords: readonly string[];
    topN: number;
    sinceYear: number | null;
    theme: string | null;
    topicScope?: TopicScope | null;
    /** R2-14: S2 search when an OpenAlex search fails (default true;
     * needs `deps.cacheDir`). */
    s2SearchFallback?: boolean;
    /** R2-17: how many ranked candidates to return (default `topN`). The
     * search itself still asks for `topN`-sized pages. */
    rankLimit?: number;
  },
  deps: OpenAlexDeps & { cacheDir?: string },
  completeness?: BuildCompletenessLike | null,
): Promise<ThemePaper[]> {
  const byId = new Map<string, ThemePaper>();
  const add = (paper: ThemePaper | null) => {
    if (paper !== null && !byId.has(paper.paperId)) byId.set(paper.paperId, paper);
  };
  const fallback = (options.s2SearchFallback ?? true) && typeof deps.cacheDir === "string";
  for (const kw of options.keywords) {
    if (!kw || !kw.trim()) continue;
    // The OpenAlex failure is held back: an S2 answer recovers the subject.
    const failures: string[] = [];
    const works = await discoverSeedsViaOpenalex(
      {
        query: kw,
        topN: options.topN,
        sinceYear: options.sinceYear,
        completeness: { subjectFailed: (r) => failures.push(r) },
      },
      deps,
    );
    for (const work of works) add(workToPaperDict(work));
    if (failures.length === 0) continue;
    const recovered = fallback
      ? await s2SeedFallback(kw, options.sinceYear, deps as DiscoverSeedsDeps)
      : null;
    if (recovered !== null) {
      deps.logger?.warn(
        `openalex seed search failed for ${JSON.stringify(kw)} (${failures.join("; ")}); ` +
          `using Semantic Scholar search instead: ${recovered.length} candidate(s), ` +
          `${recovered.filter((p) => p.paperId.startsWith("openalex:")).length} mapped to OpenAlex ids`,
      );
      for (const paper of recovered) add(paper);
      continue;
    }
    for (const reason of failures) completeness?.subjectFailed(reason);
  }
  return applySeedFilters(byId, {
    theme: options.theme,
    topN: options.rankLimit ?? options.topN,
    sinceYear: options.sinceYear,
    topicScope: options.topicScope,
    log: infoLog(deps),
  });
}

// ---- _search_one_keyword_via_s2 ----

function seedCachePath(keyword: string, sinceYear: number | null, cacheDir: string): string {
  const digest = createHash("sha1")
    .update(keyword.toLowerCase().trim(), "utf-8")
    .digest("hex")
    .slice(0, 12);
  const suffix = sinceYear !== null ? `y${sinceYear}` : "yany";
  return `${cacheDir}/search_${digest}_${suffix}.json`;
}

export async function searchOneKeywordViaS2(
  options: {
    keyword: string;
    sinceYear: number | null;
    /** R2-14: retry budget override (the fallback waits longer). */
    budget?: Pick<RequestWithRetryOptions, "overallDeadlineMs" | "retry429">;
  },
  deps: DiscoverSeedsDeps,
  completeness?: BuildCompletenessLike | null,
): Promise<ThemePaper[]> {
  const { keyword, sinceYear } = options;
  if (!keyword || !keyword.trim()) return [];
  const cachePath = seedCachePath(keyword, sinceYear, deps.cacheDir);
  if (existsSync(cachePath)) {
    // Unversioned files predate the outage/malformed-page split and may
    // hold an outage recorded as `[]`; they are misses (readVersionedCache
    // returns null for them, same as a missing file).
    const cached = readVersionedCache(cachePath, SEARCH_CACHE_VERSION);
    if (Array.isArray(cached) && firstUnusable(cached, (p) => Boolean(s2PaperShape(p))) === null) {
      const usable = cached.filter((p) => (p as Record<string, unknown>).title);
      if (usable.length > 0 || cached.length === 0) {
        // An empty cached list is a real "no results"; only a non-empty
        // list that yields nothing is corrupt (falls through below).
        return usable as ThemePaper[];
      }
    }
    // A truncated/malformed/wrong-version cache file, or a non-empty-but-
    // all-untitled one, is not "this keyword found nothing" — fall
    // through to the live search and let the write below replace it.
    deps.logger?.warn(`s2: discarding malformed seed cache for keyword ${JSON.stringify(keyword)}`);
  }

  const resp = await s2Get(
    "GET",
    S2_SEARCH_URL,
    {
      params: {
        query: keyword,
        fields: S2_FIELDS_SEARCH,
        limit: S2_SEARCH_LIMIT,
        fieldsOfStudy: S2_FIELDS_OF_STUDY,
        // R2-14: the same year window the OpenAlex search applies (the
        // cache path already keys on it; ranking filters it again).
        ...(sinceYear !== null ? { year: `${sinceYear}-` } : {}),
      },
      timeoutMs: 20_000,
      budget: options.budget,
    },
    deps,
  );
  if (resp === null || resp.status !== 200) {
    const status = resp ? resp.status : null;
    deps.logger?.warn(
      `s2: search failed for keyword ${JSON.stringify(keyword)} (status=${status}); not caching`,
    );
    completeness?.subjectFailed(
      `s2 seed search for ${JSON.stringify(keyword)} failed (status=${status})`,
    );
    return [];
  }
  let payload: unknown;
  try {
    payload = await resp.json();
  } catch {
    deps.logger?.warn(
      `s2: search returned a malformed body for keyword ${JSON.stringify(keyword)}; not caching`,
    );
    completeness?.subjectFailed(
      `s2 seed search for ${JSON.stringify(keyword)} returned a malformed body`,
    );
    return [];
  }
  const data =
    payload !== null && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>).data
      : undefined;
  if (!Array.isArray(data)) {
    completeness?.subjectFailed(
      `s2 seed search for ${JSON.stringify(keyword)} returned no data array`,
    );
    return [];
  }
  const bad = firstUnusable(data, (p) => Boolean(s2PaperShape(p)));
  if (bad !== null) {
    const [index] = bad;
    completeness?.subjectFailed(
      `s2 seed search for ${JSON.stringify(keyword)} returned a malformed entry at index ${index}`,
    );
    return [];
  }
  const items = (data as Record<string, unknown>[]).filter((p) => p.title);
  writeVersionedCache(cachePath, SEARCH_CACHE_VERSION, items);
  return items as unknown as ThemePaper[];
}

// ---- _top_up_via_openalex ----

export async function topUpViaOpenalex(
  byId: ReadonlyMap<string, ThemePaper>,
  options: { keywords: readonly string[]; topN: number; sinceYear: number | null },
  deps: DiscoverSeedsDeps,
  completeness?: {
    subjectFailures: readonly string[];
    supplementFailed(reason: string): void;
  } | null,
): Promise<Map<string, ThemePaper>> {
  if (!options.keywords.some((k) => k && k.trim())) return new Map(byId);
  deps.logger?.warn(
    `S2 yielded ${byId.size} seeds (target=${options.topN}); trying OpenAlex fallback (keywords=${JSON.stringify(options.keywords.filter((k) => k && k.trim()))})`,
  );
  const scratchFailures: string[] = [];
  const scratch: BuildCompletenessLike = { subjectFailed: (r) => scratchFailures.push(r) };
  let resolved: ThemePaper[];
  try {
    const works = await openalexSearchPerKeyword(options.keywords, options, deps, scratch);
    resolved = works.length > 0 ? await resolveOpenalexToS2(works, deps, scratch) : [];
  } finally {
    if (completeness) {
      for (const reason of scratchFailures) completeness.supplementFailed(reason);
    }
  }
  if (resolved.length === 0) return new Map(byId);
  const merged = new Map(byId);
  for (const paper of resolved) {
    if (paper.paperId && !merged.has(paper.paperId)) merged.set(paper.paperId, paper);
  }
  return merged;
}

// ---- discover_seeds (dispatcher) ----

export interface DiscoverSeedsCompleteness extends BuildCompletenessLike {
  readonly subjectFailures: readonly string[];
  supplementFailed(reason: string): void;
}

export async function discoverSeeds(
  options: {
    keywords: readonly string[];
    topN: number;
    sinceYear: number | null;
    useOpenalexFallback?: boolean;
    theme?: string | null;
    primarySource?: "s2" | "openalex";
    /** R2-2b seed weighting; default `TopicScope.forTheme(theme)`. */
    topicScope?: TopicScope | null;
    /** R2-17: return up to this many ranked candidates instead of `topN`
     * (the caller picks the final seeds: identity, survey cap, canonical
     * method seeds — `selectThemeSeeds`). */
    rankLimit?: number;
  },
  deps: DiscoverSeedsDeps,
  completeness?: DiscoverSeedsCompleteness | null,
): Promise<ThemePaper[]> {
  const {
    keywords,
    topN: searchTopN,
    sinceYear,
    useOpenalexFallback = true,
    theme = null,
    primarySource = "s2",
    topicScope,
    rankLimit,
  } = options;
  const topN = rankLimit ?? searchTopN;

  if (primarySource === "openalex") {
    return discoverSeedsOpenalexPrimary(
      { keywords, topN: searchTopN, sinceYear, theme, topicScope, rankLimit },
      deps,
      completeness,
    );
  }

  if (theme === null) {
    deps.logger?.warn(
      "discover_seeds called without theme= ; topic-relevance filter is bypassed and off-topic seeds may slip in (caller should pass the sanitised theme string)",
    );
  }

  const byId = new Map<string, ThemePaper>();
  for (const kw of keywords) {
    const papers = await searchOneKeywordViaS2({ keyword: kw, sinceYear }, deps, completeness);
    for (const paper of papers) {
      if (paper.paperId && !byId.has(paper.paperId)) byId.set(paper.paperId, paper);
    }
  }

  const primary = applySeedFilters(byId, {
    theme,
    topN,
    sinceYear,
    topicScope,
    log: infoLog(deps),
  });
  if (!useOpenalexFallback || primary.length >= topN) return primary;

  const augmented = await topUpViaOpenalex(byId, { keywords, topN, sinceYear }, deps, completeness);
  if (augmented.size === byId.size) return primary;
  const merged = applySeedFilters(augmented, {
    theme,
    topN,
    sinceYear,
    topicScope,
    log: infoLog(deps),
  });
  deps.logger?.warn(
    `OpenAlex fallback added ${merged.length - primary.length} new seeds (final=${merged.length})`,
  );
  return merged;
}

// ---- R2-17: method-paper seeds (ERROR_PATTERNS 10) ----

/** Surveys whose reference lists are mined for canonical method seeds. */
export const CANONICAL_SEED_SURVEY_SOURCES = 3;

/** R2-66 (#473): fewest keyword seeds with a known subfield before the
 * majority subfield is trusted to scope the canonical-seed step. */
export const SEED_SCOPE_MIN_KNOWN = 3;

export interface SeedScope {
  /** Majority `subfield` of the keyword seeds; null = not enough known. */
  subfield: string | null;
  known: number;
  total: number;
  /** Survey-like search hits NOT used as canonical sources because their
   * subfield differs (the entry point of the other sense of a field name). */
  excludedSurveys: string[];
  /** Canonical candidates skipped for the same reason. */
  excludedCanonical: number;
}

/**
 * R2-66 (#473): a field name with two senses ("State Space Models" in
 * ML and in statistics / control) gets keyword seeds from the ML side
 * (CS-field filter + since-year) but the canonical-seed step reads the
 * reference lists of ANY survey-like search hit, skipping since-year on
 * purpose (GCN 2016 for a 2018+ GNN lineage). One statistics survey then
 * drags its whole field in (45% of nodes off-topic). The rule: the
 * majority subfield of the keyword seeds scopes which surveys may act as
 * canonical sources and which canonical candidates are taken; a paper
 * with no subfield (older cache entries, S2-only records) is never
 * excluded. Field-agnostic: it follows whatever sense the search found.
 */
export function seedScopeOf(seeds: readonly { subfield?: string }[]): SeedScope {
  const counts = new Map<string, number>();
  let known = 0;
  for (const p of seeds) {
    if (!p.subfield) continue;
    known += 1;
    counts.set(p.subfield, (counts.get(p.subfield) ?? 0) + 1);
  }
  let subfield: string | null = null;
  if (known >= SEED_SCOPE_MIN_KNOWN) {
    const sorted = [...counts.entries()].sort(
      (a, b) => b[1] - a[1] || codepointCompare(a[0], b[0]),
    );
    subfield = sorted[0]?.[0] ?? null;
  }
  return { subfield, known, total: seeds.length, excludedSurveys: [], excludedCanonical: 0 };
}

/** True when `paper` may take part in the canonical-seed step under `scope`. */
export function inSeedScope(scope: SeedScope, paper: { subfield?: string }): boolean {
  return scope.subfield === null || !paper.subfield || paper.subfield === scope.subfield;
}
/** References read per survey (S2 lists, influential / most-cited first). */
export const CANONICAL_SEED_REFERENCE_LIMIT = 200;

function identityKey(p: ThemePaper): string {
  const arxiv = p.externalIds?.ArXiv;
  if (typeof arxiv === "string" && arxiv)
    return `arxiv:${arxiv.replace(/v\d+$/, "").toLowerCase()}`;
  const doi = p.externalIds?.DOI;
  if (typeof doi === "string" && doi) return `doi:${doi.toLowerCase()}`;
  return `title:${String(p.title)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()}`;
}

/**
 * Canonical method papers of a theme from its surveys' reference lists
 * (a survey of GNNs cites GCN, GraphSAGE, GAT, ChebNet, MPNN; one of MoE
 * cites Shazeer 2017, GShard, Switch, GLaM, Mixtral). A candidate must
 *  - not be a survey/review itself (shared `isSurveyLike`) nor a dataset /
 *    benchmark paper,
 *  - have an abstract and mention the theme (title or abstract,
 *    `TopicScope.isOnTopic`: theme, aliases, `_topic_terms`), and
 *  - pass `accept` (the caller's identity / dedup test).
 * Ranked by how many of the surveys cite it, then citation count (the
 * larger of OpenAlex's and Semantic Scholar's, `_s2_citation_count`), then
 * title — deterministic. `sinceYear` is deliberately NOT applied: it
 * bounds the theme SEARCH to recent work, while the canonical methods a
 * lineage starts from are older by nature.
 */
export function rankCanonicalMethodSeeds(
  refLists: readonly (readonly ThemePaper[])[],
  options: { scope: TopicScope; limit: number; accept?: (paper: ThemePaper) => boolean },
): ThemePaper[] {
  const byKey = new Map<string, { paper: ThemePaper; support: number }>();
  for (const list of refLists) {
    const seenHere = new Set<string>();
    for (const p of list) {
      if (!p || typeof p.title !== "string" || !p.title) continue;
      const key = identityKey(p);
      if (seenHere.has(key)) continue;
      seenHere.add(key);
      const hit = byKey.get(key);
      if (hit) {
        hit.support += 1;
        // Prefer the OpenAlex-mapped record (BFS-expandable id).
        if (!hit.paper.paperId.startsWith("openalex:") && p.paperId.startsWith("openalex:")) {
          hit.paper = p;
        }
      } else {
        byKey.set(key, { paper: p, support: 1 });
      }
    }
  }
  const candidates = [...byKey.values()].filter(({ paper }) => {
    if (!paper.abstract) return false;
    if (isSurveyLike(paper) || looksLikeDataset(paper)) return false;
    if (!options.scope.isOnTopic(paper)) return false;
    return true;
  });
  const cites = (p: ThemePaper): number =>
    Math.max(Number(p.citationCount) || 0, Number(p._s2_citation_count) || 0);
  candidates.sort(
    (a, b) =>
      b.support - a.support ||
      cites(b.paper) - cites(a.paper) ||
      codepointCompare(String(a.paper.title), String(b.paper.title)),
  );
  const out: ThemePaper[] = [];
  for (const { paper } of candidates) {
    if (out.length >= options.limit) break;
    if (options.accept && !options.accept(paper)) continue;
    out.push(paper);
  }
  return out;
}

/**
 * Pick the final seeds (R2-17, ERROR_PATTERNS 10). `ranked` = search
 * candidates in seed-score order; `canonical` = canonical method papers
 * from the surveys' references. A seed set made only of surveys produced
 * survey-centric reading lists (GNN: 7/13 review nodes; MoE: a star of
 * baseline_only edges around one survey), so:
 *  1. up to `canonicalSlots` canonical method papers come first;
 *  2. then non-survey search candidates in rank order (`preferred` ones);
 *  3. then the remaining canonical papers, then the other non-survey
 *     search candidates;
 *  4. surveys only while no method paper at all was found (`maxSurveys`,
 *     default 1), so a theme with nothing but surveys still builds.
 * `accept(selected, candidate)` is the caller's identity / dedup test.
 * The artifact contract still makes the highest-degree focus node the
 * root; with method papers as seeds a survey no longer is the only hub.
 */
export function selectThemeSeeds<T extends SurveyPaperLike & { paperId?: unknown }>(
  ranked: readonly T[],
  canonical: readonly T[],
  options: {
    topN: number;
    canonicalSlots: number;
    maxSurveys?: number;
    accept?: (selected: readonly T[], candidate: T) => boolean;
    /** Search candidates taken in step 2 (default: all). The builder
     * passes "title is about the theme" (`TopicScope.role === "subject"`),
     * so "SuperGlue: … With Graph Neural Networks" waits for step 3b. */
    preferred?: (candidate: T) => boolean;
  },
): T[] {
  const { topN, canonicalSlots } = options;
  const maxSurveys = options.maxSurveys ?? 1;
  const accept = options.accept ?? (() => true);
  const selected: T[] = [];
  const ids = new Set<unknown>();
  const take = (p: T): void => {
    if (selected.length >= topN || ids.has(p.paperId)) return;
    if (!accept(selected, p)) return;
    selected.push(p);
    ids.add(p.paperId);
  };
  const preferred = options.preferred ?? (() => true);
  for (const p of canonical.slice(0, Math.max(0, canonicalSlots))) take(p);
  for (const p of ranked) if (!isSurveyLike(p) && preferred(p)) take(p);
  for (const p of canonical) take(p);
  for (const p of ranked) if (!isSurveyLike(p)) take(p);
  if (selected.length === 0) {
    let surveys = 0;
    for (const p of ranked) {
      if (surveys >= maxSurveys) break;
      const before = selected.length;
      take(p);
      if (selected.length > before) surveys += 1;
    }
  }
  return selected;
}
