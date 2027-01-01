/**
 * R2-14: Semantic Scholar fallback for theme BFS expansion.
 *
 * OpenAlex has no `referenced_works` for many arXiv / NeurIPS records
 * (FlashAttention W4281758439 and its NeurIPS version W7133227460 both
 * list 0; Crossref, OpenCitations and DataCite have nothing either), so
 * an OpenAlex-only ancestor expansion stops at the seeds. Semantic
 * Scholar does have those reference lists (with citation contexts and
 * intents) and the generator already fetches them for relation
 * classification (`S2CitationSource`, cached in `s2_references.json`).
 *
 * {@link S2Expansion.expand} wraps the OpenAlex fetch (`fetchRelated`):
 *  - references: when OpenAlex returns fewer than `minOpenalexReferences`
 *    (default 3) parents, the citing paper's S2 reference list is used
 *    (the same in-run memo as relation classification, so no extra
 *    request when the pair lookups follow);
 *  - citations: when OpenAlex returns no citing paper (outage or empty),
 *    one page of S2 `/citations` is used;
 *  - a node whose id is not an OpenAlex id (an S2 paper kept under its S2
 *    id, see below) is expanded from S2 directly; the old `fetchRelated`
 *    S2 path is only the last resort for it.
 * The OpenAlex candidates come first; S2 adds the ones OpenAlex lacks.
 * Candidates then go through the BFS unchanged: abstract filter,
 * off-topic citation ceiling, title identity, topic gate, width limit.
 *
 * Node ids (contract v1 only requires a non-empty, unique graph-local id;
 * aliases are deduplicated later by `dedupNodesByStrongAlias`):
 *  - an S2 paper is mapped to its OpenAlex Work with ONE batched OpenAlex
 *    request per expansion (`filter=doi:…`, the DOI or the arXiv DataCite
 *    DOI `10.48550/arxiv.<id>`), so it gets the same `openalex:W…` id
 *    every other node has and is folded into an existing node when it is
 *    one; the OpenAlex record is used, with S2's abstract/venue/year
 *    filling gaps and S2's intents/isInfluential kept for ranking;
 *  - an S2 paper OpenAlex does not know (or when that lookup fails) keeps
 *    its 40-hex S2 paperId — the id scheme the S2-primary path and the
 *    deep/conference artifacts already use, which `fetchRelated`,
 *    `S2CitationSource` and the site's Semantic Scholar link understand.
 * The mapped candidate list is cached per node and kind in the lineage
 * cache dir (`s2expand_<kind>_<id>.json`, versioned) only when both S2 and
 * the OpenAlex mapping answered; a failure is never cached (LIN-20).
 *
 * Completeness (LIN-02): the OpenAlex fetch reports into a scratch
 * ledger; its attempt is always forwarded, its failure only when S2 did
 * not recover the list.
 */

import { createHash } from "node:crypto";
import { titlesDisagreeStrongly } from "@paperpilot/core/abstract-sanity";
import type { FetchLike } from "../../collect/http/requestWithRetry.js";
import { requestWithRetry } from "../../collect/http/requestWithRetry.js";
import { canonicalIntents } from "../classify/citationFunction.js";
import type { BuildCompletenessForExpansion } from "../shared/fetchRelated.js";
import {
  OPENALEX_WORKS_URL,
  type OpenAlexGet,
  splitByFoundationalPriority,
} from "./openalexFetch.js";
import {
  arxivIdFromWork,
  extractDoi,
  OPENALEX_PAPER_ID_PREFIX,
  type ThemePaper,
  workToPaperDict,
} from "./openalexWork.js";
import type { RawRef, S2CitationSource, S2EdgePaper } from "./s2Citations.js";
import { readVersionedCacheEntry, writeVersionedCache } from "./versionedCache.js";

export const S2_EXPANSION_CACHE_VERSION = "s2-expansion-cache-v1";
/** #533: a cached expansion older than this is fetched again, so newly
 * published citing papers are eventually picked up. */
export const S2_EXPANSION_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** OpenAlex reference lists shorter than this get the S2 fallback. */
export const DEFAULT_MIN_OPENALEX_REFERENCES = 3;
/** Cache file prefix of {@link S2Expansion.referencesForSeeding}. */
const SEED_REFERENCES_TAG = "s2seedrefs";
/** DOIs per OpenAlex `filter=doi:a|b|…` request. */
const OPENALEX_DOI_CHUNK = 40;
const S2_SHA = /^[0-9a-f]{40}$/;
/** S2 `externalIds` kept on a candidate (see {@link s2EdgeToPaper}). */
export const S2_KEPT_EXTERNAL_IDS: readonly string[] = ["DOI", "ArXiv", "MAG"];

export type ExpansionKind = "references" | "citations";

export interface OpenalexLookupDeps {
  fetchImpl: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  logger?: { warn: (msg: string) => void };
  email?: string | null;
}

export interface S2ExpansionOptions {
  source: S2CitationSource;
  /** OpenAlex access for the S2 -> OpenAlex id mapping; `null` keeps S2 ids. */
  openalex?: OpenalexLookupDeps | null;
  /** Where the mapped candidate lists are cached; `null` = no cache. */
  cacheDir?: string | null;
  /** Wall clock in epoch ms for the cache TTL (#533); tests inject it. */
  wallClockNow?: () => number;
  minOpenalexReferences?: number;
  logger?: { warn: (msg: string) => void };
  /** R2-35: ranked descendant search (see {@link S2Expansion.rankedCiters});
   * `null`/omitted = off. `candidates` = most-cited search hits verified
   * per build (default {@link DEFAULT_DESCENDANT_CANDIDATES}). */
  descendantSearch?: { candidates?: number } | null;
  /** R2-52: when Semantic Scholar cannot be reached for an expansion that
   * OpenAlex left short, wait and ask again instead of recording the
   * expansion as failed straight away (a keyless 429 storm is usually over
   * within a minute or two). `delaysMs` = the waits before each retry,
   * `budgetMs` = the most a whole build may spend waiting, so the
   * workflow's job cap is never at risk. `null`/omitted = no retry. */
  retry?: {
    delaysMs: readonly number[];
    budgetMs: number;
    sleep?: (ms: number) => Promise<void>;
  } | null;
}

/** R2-35: search hits whose reference lists are checked per build. */
export const DEFAULT_DESCENDANT_CANDIDATES = 16;

export interface S2ExpansionStats {
  /** Expansions (one node, one direction) answered by OpenAlex alone. */
  openalex: number;
  /** Expansions where S2 supplied candidates (fallback). */
  s2: number;
  /** Expansions where OpenAlex was short and S2 had nothing either. */
  neither: number;
  /** Of those, expansions where S2 could not be reached (recorded as a
   * failed expansion: the build is incomplete, not "nothing there"). */
  s2Unreachable: number;
  /** S2-supplied candidates: total, mapped to an OpenAlex id, kept as S2 ids. */
  s2Candidates: number;
  mappedToOpenalex: number;
  keptS2Ids: number;
  /** OpenAlex id-mapping requests that failed (S2 ids kept, nothing cached). */
  mappingFailed: number;
  cacheHits: number;
  /** #533: cache entries older than the TTL (fetched again). */
  cacheExpired: number;
  /** #533: entries written before `saved_at` existed; stamped on first read
   * and reused (counted in `cacheHits` too). */
  cacheLegacyStamped: number;
  /** R2-35: ranked descendant search — search hits checked, and
   * seed -> hit citations S2 confirmed (counted once per pair). */
  descendantCandidates: number;
  descendantCiters: number;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

function strings(v: unknown): string[] | null {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : null;
}

/** An S2 `citedPaper` / `citingPaper` as the BFS paper dict, keyed by
 * its S2 paperId; `null` when it has no S2 id or title. */
export function s2EdgeToPaper(
  entry: RawRef,
  paper: S2EdgePaper | null | undefined,
): ThemePaper | null {
  if (!paper) return null;
  const pid = str(paper.paperId);
  const title = str(paper.title);
  if (pid === null || !S2_SHA.test(pid) || title === null) return null;
  const externalIds: Record<string, string> = {};
  const ext = paper.externalIds && typeof paper.externalIds === "object" ? paper.externalIds : {};
  // Only the identifiers OpenAlex-derived papers carry too. S2 also lists
  // ACL / DBLP ids; an ACL id next to an arXiv id is two canonical
  // identities for one node, which `dedupNodesByStrongAlias` rejects.
  for (const key of S2_KEPT_EXTERNAL_IDS) {
    const v = ext[key];
    if (typeof v === "string" && v.trim()) externalIds[key] = v.trim();
    else if (typeof v === "number") externalIds[key] = String(v);
  }
  const authors = Array.isArray(paper.authors)
    ? paper.authors
        .map((a) => (a && typeof a === "object" ? str((a as Record<string, unknown>).name) : null))
        .filter((n): n is string => n !== null)
        .map((name) => ({ name }))
    : [];
  const year = typeof paper.year === "number" && Number.isInteger(paper.year) ? paper.year : null;
  return {
    paperId: pid,
    title,
    year,
    venue: str(paper.venue) ?? "",
    citationCount: Number(paper.citationCount) || 0,
    abstract: str(paper.abstract) ?? "",
    authors,
    externalIds,
    // #778: the fixed list, so a re-fetch in another S2 order is the same entry.
    _intents: canonicalIntents(strings(entry.intents)),
    _is_influential: typeof entry.isInfluential === "boolean" ? entry.isInfluential : null,
    _contexts: [],
  };
}

/** DOIs under which OpenAlex may know an S2 paper (lower-cased): its DOI
 * and the arXiv DataCite DOI. */
function doisOf(paper: ThemePaper): string[] {
  const out: string[] = [];
  const doi = str(paper.externalIds.DOI);
  if (doi) out.push(doi.toLowerCase());
  const arxiv = str(paper.externalIds.ArXiv);
  if (arxiv) out.push(`10.48550/arxiv.${arxiv.replace(/v\d+$/, "").toLowerCase()}`);
  return out;
}

/** The `filter=doi:…` requests {@link mapS2PapersToOpenalex} sends for
 * `papers`, in order, and the S2 ids behind each DOI (#1152: the seeds stage
 * reads them ahead, so both must build the same URLs). */
export function openalexDoiGets(papers: readonly ThemePaper[]): {
  byDoi: Map<string, string[]>;
  gets: OpenAlexGet[];
} {
  const byDoi = new Map<string, string[]>();
  for (const p of papers) {
    for (const doi of doisOf(p)) {
      const list = byDoi.get(doi) ?? [];
      if (!list.includes(p.paperId)) list.push(p.paperId);
      byDoi.set(doi, list);
    }
  }
  const dois = [...byDoi.keys()];
  const gets: OpenAlexGet[] = [];
  for (let i = 0; i < dois.length; i += OPENALEX_DOI_CHUNK) {
    const chunk = dois.slice(i, i + OPENALEX_DOI_CHUNK);
    // No `mailto`: OpenAlex ignores it since the polite pool was retired (#558).
    gets.push({
      url: OPENALEX_WORKS_URL,
      params: { filter: `doi:${chunk.join("|")}`, "per-page": 200 },
    });
  }
  return { byDoi, gets };
}

/**
 * Map S2 papers (keyed by S2 id) to OpenAlex paper dicts with one
 * `filter=doi:…` request per 40 DOIs. Returns `null` when any request
 * failed (callers keep the S2 ids and must not cache the result).
 */
export async function mapS2PapersToOpenalex(
  papers: readonly ThemePaper[],
  deps: OpenalexLookupDeps,
): Promise<Map<string, ThemePaper> | null> {
  const { byDoi, gets } = openalexDoiGets(papers);
  const out = new Map<string, ThemePaper>();
  for (const { url, params } of gets) {
    const resp = await requestWithRetry(
      {
        method: "GET",
        url,
        params,
        headers: { "User-Agent": "PaperPilot/0.1" },
        timeoutMs: 20_000,
        retry429: { maxRetries: 2, giveUpIfHintAboveMs: 60_000 },
      },
      deps,
    );
    if (resp === null || resp.status !== 200) {
      deps.logger?.warn(
        `s2 expansion: openalex DOI lookup failed (status=${resp ? resp.status : null}); keeping S2 ids`,
      );
      return null;
    }
    let body: unknown;
    try {
      body = await resp.json();
    } catch {
      return null;
    }
    const results =
      body && typeof body === "object" && !Array.isArray(body)
        ? (body as Record<string, unknown>).results
        : undefined;
    if (!Array.isArray(results)) return null;
    for (const work of results) {
      if (!work || typeof work !== "object") continue;
      const w = work as Record<string, unknown>;
      const paper = workToPaperDict(w);
      if (paper === null) continue;
      const keys = new Set<string>();
      const doi = extractDoi(w);
      if (doi) keys.add(doi.toLowerCase());
      const arxiv = arxivIdFromWork(w, { allowDataciteDoi: true });
      if (arxiv) keys.add(`10.48550/arxiv.${arxiv.toLowerCase()}`);
      for (const key of keys) {
        for (const s2Id of byDoi.get(key) ?? []) if (!out.has(s2Id)) out.set(s2Id, paper);
      }
    }
  }
  return out;
}

/** The OpenAlex record of an S2 paper, with S2 filling its gaps and
 * S2's edge signals (intents, isInfluential) kept.
 *
 * R2-34: OpenAlex occasionally merges/misattributes a Work's title —
 * `openalex:W3168867926` (arXiv 2106.09685, the original LoRA paper by
 * Hu et al.) carries OpenAlex's corrupted "LoRA Fine-Tuning of a 3B
 * Code LLM for Algorithmic Efficiency". When both sides resolve to
 * the SAME arXiv id (an identity anchor independent of either side's
 * own id/merge logic) but their titles plainly describe different
 * subjects ({@link titlesDisagreeStrongly} — checking against the
 * abstract alone does not catch this: the real LoRA abstract legitimately
 * mentions "LoRA", so word-overlap-with-abstract finds no contradiction
 * in EITHER title), S2's title is the trustworthy one and OpenAlex's
 * own Work record is the one that drifted — prefer S2's title and
 * record the override under `_title_override` so the swap stays
 * auditable, never silent. */
export function mergeMapped(oa: ThemePaper, s2: ThemePaper): ThemePaper {
  const sharedArxivId =
    typeof oa.externalIds.ArXiv === "string" &&
    oa.externalIds.ArXiv.length > 0 &&
    oa.externalIds.ArXiv === s2.externalIds.ArXiv;
  const titleOverride =
    sharedArxivId &&
    typeof oa.title === "string" &&
    typeof s2.title === "string" &&
    oa.title !== s2.title &&
    titlesDisagreeStrongly(oa.title, s2.title);
  return {
    ...oa,
    ...(titleOverride
      ? {
          title: s2.title,
          _title_override: { from: oa.title, to: s2.title, source: "semantic_scholar" },
        }
      : {}),
    year: oa.year ?? s2.year,
    venue: oa.venue || s2.venue,
    abstract: oa.abstract || s2.abstract,
    authors: oa.authors.length > 0 ? oa.authors : s2.authors,
    externalIds: { ...s2.externalIds, ...oa.externalIds },
    // R2-17: OpenAlex undercounts arXiv-only works (Shazeer 2017: 260 vs
    // thousands on S2); canonical seed ranking reads the larger count.
    ...(s2.citationCount > oa.citationCount ? { _s2_citation_count: s2.citationCount } : {}),
    // #778: fixed again here, so a cached `s2expand_*` entry written before
    // the order was fixed yields the same record as a fresh one.
    _intents: canonicalIntents(s2._intents),
    _is_influential: s2._is_influential ?? null,
    _contexts: [],
  };
}

/** Same work under two ids (an arXiv / DOI identity in common). */
function sameWork(a: ThemePaper, b: ThemePaper): boolean {
  const ax = (p: ThemePaper): string | null =>
    typeof p.externalIds?.ArXiv === "string" && p.externalIds.ArXiv
      ? p.externalIds.ArXiv.replace(/v\d+$/, "").toLowerCase()
      : null;
  const doi = (p: ThemePaper): string | null =>
    typeof p.externalIds?.DOI === "string" && p.externalIds.DOI
      ? p.externalIds.DOI.toLowerCase()
      : null;
  return (ax(a) !== null && ax(a) === ax(b)) || (doi(a) !== null && doi(a) === doi(b));
}

function isUsableCached(list: unknown): list is ThemePaper[] {
  return (
    Array.isArray(list) &&
    list.every(
      (p) =>
        p !== null &&
        typeof p === "object" &&
        typeof (p as Record<string, unknown>).paperId === "string" &&
        typeof (p as Record<string, unknown>).title === "string",
    )
  );
}

/** Rank S2 candidates like the BFS will (influential first, then by
 * citations), keep foundational-allowlist papers ahead of the cut. */
function rankAndCap(papers: ThemePaper[], limit: number): ThemePaper[] {
  const ranked = papers
    .map((p, i) => ({ p, i }))
    .sort((a, b) => {
      const fa = a.p._is_influential === true ? 0 : 1;
      const fb = b.p._is_influential === true ? 0 : 1;
      if (fa !== fb) return fa - fb;
      const d = b.p.citationCount - a.p.citationCount;
      return d !== 0 ? d : a.i - b.i;
    })
    .map(({ p }) => p);
  return splitByFoundationalPriority(ranked, limit);
}

/** The S2 entries of one list as BFS papers, ranked and cut to `limit`. */
function keptCandidates(raw: readonly RawRef[], kind: ExpansionKind, limit: number): ThemePaper[] {
  const seen = new Set<string>();
  const s2Papers: ThemePaper[] = [];
  for (const entry of raw) {
    const p = s2EdgeToPaper(entry, kind === "references" ? entry.citedPaper : entry.citingPaper);
    if (p === null || seen.has(p.paperId)) continue;
    seen.add(p.paperId);
    s2Papers.push(p);
  }
  return rankAndCap(s2Papers, limit);
}

/** Scratch completeness ledger: forwarded to the real one afterwards. */
class ScratchLedger implements BuildCompletenessForExpansion {
  attempted = 0;
  failed = 0;
  /** #618: always forwarded (the gate judges what reached the build). */
  readonly leftOut: string[] = [];
  expansionAttempted(): void {
    this.attempted += 1;
  }
  expansionFailed(): void {
    this.failed += 1;
  }
  idsLeftOut(shortIds: readonly string[]): void {
    this.leftOut.push(...shortIds);
  }
  forward(to: BuildCompletenessForExpansion | null | undefined, recovered: boolean): void {
    if (!to) return;
    for (let i = 0; i < this.attempted; i++) to.expansionAttempted();
    if (!recovered) for (let i = 0; i < this.failed; i++) to.expansionFailed();
    if (this.leftOut.length > 0) to.idsLeftOut?.(this.leftOut);
  }
}

export class S2Expansion {
  readonly stats: S2ExpansionStats = {
    openalex: 0,
    s2: 0,
    neither: 0,
    s2Unreachable: 0,
    s2Candidates: 0,
    mappedToOpenalex: 0,
    keptS2Ids: 0,
    mappingFailed: 0,
    cacheHits: 0,
    cacheExpired: 0,
    cacheLegacyStamped: 0,
    descendantCandidates: 0,
    descendantCiters: 0,
  };
  private readonly opts: S2ExpansionOptions;
  /** (id, kind) pairs already counted: the topic-gate prefetch and the
   * BFS ask for the same seed lists. */
  private readonly counted = new Set<string>();
  readonly minOpenalexReferences: number;

  /** R2-52: milliseconds this build has already spent waiting to retry. */
  private retryWaitedMs = 0;

  constructor(options: S2ExpansionOptions) {
    this.opts = options;
    this.minOpenalexReferences = options.minOpenalexReferences ?? DEFAULT_MIN_OPENALEX_REFERENCES;
  }

  /** R2-35: the ranked descendant search query (set once the seeds and
   * the theme's derived terms are known); `null` = no search. */
  private descendantQuery: { query: string; yearFrom: number | null } | null = null;
  private descendantPoolMemo: Promise<ThemePaper[] | null> | null = null;
  private readonly descendantPairs = new Set<string>();
  private descendantFailureRecorded = false;

  setDescendantQuery(query: string | null, yearFrom: number | null): void {
    this.descendantQuery = query && this.opts.descendantSearch ? { query, yearFrom } : null;
    this.descendantPoolMemo = null;
  }

  /**
   * Candidates for `paper` in direction `kind`: `primary` (the OpenAlex
   * `fetchRelated` call, given a scratch ledger) first, S2 when OpenAlex
   * is short (see module doc). Never throws for an S2 problem.
   */
  async expand(
    paper: ThemePaper,
    kind: ExpansionKind,
    limit: number,
    primary: (ledger: BuildCompletenessForExpansion) => Promise<ThemePaper[]>,
    completeness?: BuildCompletenessForExpansion | null,
  ): Promise<ThemePaper[]> {
    const got = await this.expandPrimary(paper, kind, limit, primary, completeness);
    if (kind !== "citations" || this.descendantQuery === null) return got;
    const have = new Set(got.map((p) => p.paperId));
    const ranked = (await this.rankedCiters(paper, completeness)).filter(
      (p) => !have.has(p.paperId),
    );
    return ranked.length === 0 ? got : [...got, ...ranked];
  }

  private async expandPrimary(
    paper: ThemePaper,
    kind: ExpansionKind,
    limit: number,
    primary: (ledger: BuildCompletenessForExpansion) => Promise<ThemePaper[]>,
    completeness?: BuildCompletenessForExpansion | null,
  ): Promise<ThemePaper[]> {
    const isOpenalex = paper.paperId.startsWith(OPENALEX_PAPER_ID_PREFIX);
    const key = `${kind}\u0000${paper.paperId}`;
    const first = !this.counted.has(key);
    this.counted.add(key);
    const count = (field: "openalex" | "s2" | "neither", candidates = 0) => {
      if (!first) return;
      this.stats[field] += 1;
      this.stats.s2Candidates += candidates;
    };
    if (!isOpenalex) {
      // An S2-id node: S2 first, the generic fetchRelated S2 path last.
      const fromS2 = await this.related(paper, kind, limit);
      if (fromS2 !== null) {
        count("s2", fromS2.length);
        return fromS2;
      }
      return primary(completeness ?? new ScratchLedger());
    }
    const scratch = new ScratchLedger();
    const got = await primary(scratch);
    const enough = kind === "references" ? this.minOpenalexReferences : 1;
    if (got.length >= enough) {
      scratch.forward(completeness, false);
      count("openalex");
      return got;
    }
    const fromS2 = await this.relatedPatiently(paper, kind, limit);
    const have = new Set(got.map((p) => p.paperId));
    const extra = (fromS2 ?? []).filter((p) => !have.has(p.paperId));
    if (extra.length === 0) {
      scratch.forward(completeness, false);
      count(got.length > 0 ? "openalex" : "neither");
      if (fromS2 === null && this.opts.source.lastListFailed && scratch.failed === 0) {
        // OpenAlex was short and the S2 supplement could not be reached:
        // the candidates S2 would have added are unknown, not absent. Record
        // it so the completeness gate refuses to replace a published graph
        // with the smaller one an S2 outage produces.
        if (first) this.stats.s2Unreachable += 1;
        completeness?.expansionFailed(`s2 ${kind} unreachable for ${paper.paperId}`);
        this.opts.logger?.warn(
          `s2 expansion: Semantic Scholar unreachable for ${paper.paperId} ${kind} ` +
            `(OpenAlex had ${got.length}); expansion recorded as failed`,
        );
      }
      return got;
    }
    scratch.forward(completeness, true);
    count("s2", extra.length);
    if (scratch.failed > 0) {
      this.opts.logger?.warn(
        `s2 expansion: openalex ${kind} for ${paper.paperId} failed; recovered ${extra.length} candidate(s) from Semantic Scholar`,
      );
    }
    return [...got, ...extra];
  }

  /**
   * R2-35: verified citing papers of `seed` among the theme's most-cited
   * papers. OpenAlex's `cites:` filter only sees citing works that carry
   * `referenced_works`, which arXiv-only and NeurIPS records lack (QLoRA:
   * 0 in both its arXiv and NeurIPS records), and S2's `/citations` lists
   * the newest citers first and stops at 10,000 — so neither ever returns
   * the most-cited direct descendants of a heavily cited seed (LoRA:
   * ~24k citers). One S2 bulk search per build (the theme phrase and its
   * acronyms, citation count descending, from the earliest seed year)
   * gives `candidates` hits, mapped to OpenAlex ids; each hit's S2
   * reference list (cached, shared with relation classification) decides
   * whether it cites `seed`. Hits then go through the BFS unchanged
   * (abstract filter, topic gate, width cut). An unreachable search or
   * reference list is recorded as a failed expansion (the build is
   * incomplete, not "nothing there").
   */
  async rankedCiters(
    seed: ThemePaper,
    completeness?: BuildCompletenessForExpansion | null,
  ): Promise<ThemePaper[]> {
    if (this.descendantQuery === null) return [];
    const pool = await this.descendantPool();
    const fail = (why: string): void => {
      if (!completeness) return;
      completeness.expansionFailed(`s2 descendant search: ${why}`);
      if (!this.descendantFailureRecorded) {
        this.descendantFailureRecorded = true;
        this.opts.logger?.warn(`s2 descendant search: ${why}; expansion recorded as failed`);
      }
    };
    if (pool === null) {
      fail("Semantic Scholar unreachable");
      return [];
    }
    const out: ThemePaper[] = [];
    let unreachable = 0;
    for (const cand of pool) {
      if (cand.paperId === seed.paperId || sameWork(cand, seed)) continue;
      const look = await this.opts.source.lookup(
        cand as unknown as Record<string, unknown>,
        seed as unknown as Record<string, unknown>,
      );
      if (look.kind === "no_s2_data") {
        if (look.reason === "fetch-failed") unreachable += 1;
        continue;
      }
      if (!look.signals.found) continue;
      const key = `${seed.paperId}\u0000${cand.paperId}`;
      if (!this.descendantPairs.has(key)) {
        this.descendantPairs.add(key);
        this.stats.descendantCiters += 1;
      }
      out.push({
        ...cand,
        _intents: canonicalIntents(look.signals.intents),
        _is_influential: look.signals.isInfluential,
        _contexts: [],
      });
    }
    if (unreachable > 0) fail(`${unreachable} reference list(s) unreachable for ${seed.paperId}`);
    return out;
  }

  /** The verified-later candidate pool of {@link rankedCiters} (memoised
   * per build, cached on disk when the OpenAlex mapping answered). */
  private descendantPool(): Promise<ThemePaper[] | null> {
    if (this.descendantPoolMemo === null) this.descendantPoolMemo = this.loadDescendantPool();
    return this.descendantPoolMemo;
  }

  private async loadDescendantPool(): Promise<ThemePaper[] | null> {
    const q = this.descendantQuery;
    if (q === null) return [];
    const k = this.opts.descendantSearch?.candidates ?? DEFAULT_DESCENDANT_CANDIDATES;
    const hash = createHash("sha256")
      .update(`${q.query}\u0000${q.yearFrom ?? ""}\u0000${k}`)
      .digest("hex")
      .slice(0, 16);
    const cachePath = this.cachePath(hash, "citations", "s2descsearch");
    const cached = this.readFresh(cachePath);
    if (cached !== null) {
      this.stats.descendantCandidates = cached.length;
      return cached;
    }
    const hits = await this.opts.source.searchByCitations(q.query, {
      yearFrom: q.yearFrom,
      limit: k,
    });
    if (hits === null) return null;
    const s2Papers: ThemePaper[] = [];
    const seen = new Set<string>();
    for (const hit of hits) {
      const p = s2EdgeToPaper({}, hit);
      if (p === null || seen.has(p.paperId)) continue;
      seen.add(p.paperId);
      s2Papers.push(p);
    }
    let mapped: Map<string, ThemePaper> | null = new Map();
    if (this.opts.openalex && s2Papers.length > 0) {
      mapped = await mapS2PapersToOpenalex(s2Papers, this.opts.openalex);
      if (mapped === null) this.stats.mappingFailed += 1;
    }
    const out: ThemePaper[] = [];
    const outIds = new Set<string>();
    for (const p of s2Papers) {
      const oa = mapped?.get(p.paperId);
      const candidate = oa ? mergeMapped(oa, p) : p;
      if (outIds.has(candidate.paperId)) continue;
      outIds.add(candidate.paperId);
      out.push(candidate);
    }
    this.stats.descendantCandidates = out.length;
    if (cachePath !== null && mapped !== null) {
      writeVersionedCache(cachePath, S2_EXPANSION_CACHE_VERSION, out, this.nowMs());
    }
    return out;
  }

  /** S2 candidates for `paper` (mapped to OpenAlex ids where possible),
   * or `null` when S2 has nothing / could not be reached. */
  /**
   * R2-52: {@link related}, asking again after a pause when Semantic Scholar
   * could not be reached (not when it answered "no such paper"). The waits
   * come out of a per-build budget; once spent, a failure is recorded as
   * before. Only an expansion that would otherwise be recorded as failed
   * pays for this.
   */
  private async relatedPatiently(
    paper: ThemePaper,
    kind: ExpansionKind,
    limit: number,
  ): Promise<ThemePaper[] | null> {
    let result = await this.related(paper, kind, limit);
    const retry = this.opts.retry;
    if (!retry) return result;
    const sleep = retry.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    for (const delay of retry.delaysMs) {
      if (result !== null || !this.opts.source.lastListFailed) break;
      if (this.retryWaitedMs + delay > retry.budgetMs) break;
      this.retryWaitedMs += delay;
      this.opts.logger?.warn(
        `s2 expansion: Semantic Scholar unreachable for ${paper.paperId} ${kind}; ` +
          `retrying in ${Math.round(delay / 1000)}s (${Math.round(this.retryWaitedMs / 1000)}s of ` +
          `${Math.round(retry.budgetMs / 1000)}s retry budget used)`,
      );
      await sleep(delay);
      this.opts.source.probeBreaker?.();
      if (kind === "references") {
        this.opts.source.forgetListFailure(paper as unknown as Record<string, unknown>);
      }
      result = await this.related(paper, kind, limit);
      if (result !== null) {
        this.opts.logger?.warn(
          `s2 expansion: recovered ${paper.paperId} ${kind} on retry (${result.length} candidate(s))`,
        );
      }
    }
    return result;
  }

  async related(
    paper: ThemePaper,
    kind: ExpansionKind,
    limit: number,
    cacheTag = "s2expand",
  ): Promise<ThemePaper[] | null> {
    const cachePath = this.cachePath(paper.paperId, kind, cacheTag);
    const cached = this.readFresh(cachePath);
    if (cached !== null) return cached;
    const asRecord = paper as unknown as Record<string, unknown>;
    const raw =
      kind === "references"
        ? await this.opts.source.referenceList(asRecord)
        : await this.opts.source.citationList(asRecord);
    if (raw === null) return null;
    const kept = keptCandidates(raw, kind, limit);
    let mapped: Map<string, ThemePaper> | null = new Map();
    if (this.opts.openalex && kept.length > 0) {
      mapped = await mapS2PapersToOpenalex(kept, this.opts.openalex);
      if (mapped === null) this.stats.mappingFailed += 1;
    }
    const out: ThemePaper[] = [];
    const outIds = new Set<string>();
    for (const p of kept) {
      const oa = mapped?.get(p.paperId);
      const candidate = oa ? mergeMapped(oa, p) : p;
      if (candidate.paperId === paper.paperId || outIds.has(candidate.paperId)) continue;
      outIds.add(candidate.paperId);
      out.push(candidate);
      if (oa) this.stats.mappedToOpenalex += 1;
      else this.stats.keptS2Ids += 1;
    }
    if (cachePath !== null && mapped !== null) {
      writeVersionedCache(cachePath, S2_EXPANSION_CACHE_VERSION, out, this.nowMs());
    }
    return out;
  }

  /**
   * R2-17: the S2 reference list of a survey, for canonical method-seed
   * mining (`discoverSeeds.ts::rankCanonicalMethodSeeds`). Same shape as
   * {@link related} (influential / most-cited first, mapped to OpenAlex ids
   * where possible) but up to `limit` entries and cached in its own file,
   * so the BFS expansion cache (capped at the BFS width) is untouched.
   * `null` when S2 has nothing / could not be reached.
   */
  referencesForSeeding(paper: ThemePaper, limit: number): Promise<ThemePaper[] | null> {
    return this.related(paper, "references", limit, SEED_REFERENCES_TAG);
  }

  /** #1152: {@link referencesForSeeding} would answer from its cache file
   * (no S2 request). Reads only: no counter, no stamp. */
  seedReferencesCached(paper: ThemePaper): boolean {
    const path = this.cachePath(paper.paperId, "references", SEED_REFERENCES_TAG);
    if (path === null) return false;
    const entry = readVersionedCacheEntry(path, S2_EXPANSION_CACHE_VERSION);
    if (entry === null || !isUsableCached(entry.data)) return false;
    return entry.savedAt === null || this.nowMs() - entry.savedAt <= S2_EXPANSION_CACHE_TTL_MS;
  }

  /** #1152: the OpenAlex id-mapping requests {@link referencesForSeeding}
   * sends once S2 answered `raw` (none without OpenAlex access). */
  seedMappingGets(raw: readonly RawRef[], limit: number): OpenAlexGet[] {
    if (!this.opts.openalex) return [];
    return openalexDoiGets(keptCandidates(raw, "references", limit)).gets;
  }

  private nowMs(): number {
    return (this.opts.wallClockNow ?? Date.now)();
  }

  /**
   * #533: the cached list at `cachePath`, or `null` for a miss. An entry
   * older than {@link S2_EXPANSION_CACHE_TTL_MS} counts as a miss (the file
   * is replaced only when the refetch succeeds, so a failed refetch keeps
   * the old data on disk). An entry without `saved_at` (written before the
   * stamp existed) is stamped now and reused: its 30 days start at the
   * first read, so the existing cache is not dropped all at once.
   */
  private readFresh(cachePath: string | null): ThemePaper[] | null {
    if (cachePath === null) return null;
    const entry = readVersionedCacheEntry(cachePath, S2_EXPANSION_CACHE_VERSION);
    if (entry === null || !isUsableCached(entry.data)) return null;
    const now = this.nowMs();
    if (entry.savedAt === null) {
      try {
        writeVersionedCache(cachePath, S2_EXPANSION_CACHE_VERSION, entry.data, now);
      } catch {
        // Read-only cache dir: reuse anyway; it is stamped on a later run.
      }
      this.stats.cacheLegacyStamped += 1;
    } else if (now - entry.savedAt > S2_EXPANSION_CACHE_TTL_MS) {
      this.stats.cacheExpired += 1;
      return null;
    }
    this.stats.cacheHits += 1;
    return entry.data;
  }

  private cachePath(id: string, kind: ExpansionKind, tag = "s2expand"): string | null {
    const dir = this.opts.cacheDir ?? null;
    if (dir === null) return null;
    return `${dir}/${tag}_${kind}_${id.replace(/[^A-Za-z0-9._-]/g, "_")}.json`;
  }

  /** `expansion sources: openalex=N s2=M …` (one line for the CI log). */
  summary(): string {
    const s = this.stats;
    return (
      `expansion sources: openalex=${s.openalex} s2=${s.s2} (neither=${s.neither}, ` +
      `s2 unreachable=${s.s2Unreachable}; ` +
      `s2 candidates=${s.s2Candidates}, mapped to openalex ids=${s.mappedToOpenalex}, ` +
      `kept s2 ids=${s.keptS2Ids}, id-mapping failures=${s.mappingFailed}, cache hits=${s.cacheHits}, ` +
      `expired=${s.cacheExpired}, legacy reused=${s.cacheLegacyStamped})` +
      (this.descendantQuery !== null
        ? `; ranked descendant search: candidates=${s.descendantCandidates}, verified seed citers=${s.descendantCiters}`
        : "")
    );
  }
}
