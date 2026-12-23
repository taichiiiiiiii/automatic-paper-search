/**
 * OpenAlex-primary seed discovery + BFS traversal — TS port of the
 * OpenAlex-only network layer in `paperpilot/scripts/build_theme_lineage.py`
 * (`discover_seeds_via_openalex`, `_openalex_outcome`,
 * `_fetch_openalex_works_by_ids`, `_split_by_foundational_priority`,
 * `fetch_related_via_openalex`, `_attach_empty_intent_fields`, plus the
 * unarXive citation-context enrichment stubs).
 *
 * Safety contracts: LIN-20 (transient OpenAlex failures must never be
 * cached — this module never caches anything itself; it is the caller's
 * job, same as Python), LIN-28 (seed search is scoped to the Computer
 * Science field via `primary_topic.field.id:fields/17`).
 *
 * unarXive scope note: `enrichParentWithUnarxive`/`enrichChildWithUnarxive`
 * require a local DuckDB build of the unarXive 2022 corpus (see CLAUDE.md
 * "unarXive DuckDB アーティファクト"), which needs the `duckdb` native
 * dependency and is not part of this port. Both are ported as faithful
 * no-ops (always `_contexts: []`, i.e. "not built" per
 * `paperpilot.utils.unarxive.is_available()` returning `False`) — the
 * documented degrade path ("fetch_contexts() returns [] -> year/cite +
 * LLM fallback... build pipeline is not broken, Phase J is just inactive").
 */

import { OPENALEX_MAX_OR_VALUES } from "../../collect/http/openalexGate.js";
import type { FetchLike } from "../../collect/http/requestWithRetry.js";
import {
  type RequestWithRetryOptions,
  requestWithRetry,
} from "../../collect/http/requestWithRetry.js";
import type { ClassifyPaperLike } from "../../collect/llm/provider.js";
import { firstUnusable } from "../../collect/signals/payload.js";
import { isFoundationalAncestor } from "../classify/classify.js";
import { IncompleteFetchError } from "../fetch-state/completeness.js";
import {
  arxivIdFromWork,
  OPENALEX_PAPER_ID_PREFIX,
  openalexShortId,
  subfieldOf,
  type ThemePaper,
  workToPaperDict,
} from "./openalexWork.js";
import { openalexWorkShape } from "./payloadShape.js";

export const OPENALEX_WORKS_URL = "https://api.openalex.org/works";
export const OPENALEX_PER_PAGE_MAX = 200;
/** R2-19: ids per `filter=openalex:W1|W2|…` request — OpenAlex's OR-value
 * maximum, so a 200-reference expansion costs 2 list credits, not 4. */
export const OPENALEX_IDS_PER_BATCH = OPENALEX_MAX_OR_VALUES;
/** R2-19: the Work fields `workToPaperDict` / `openalexWorkShape` read
 * (`select=` trims the payload; the credit cost is per request). */
export const OPENALEX_WORK_SELECT = [
  "id",
  "title",
  "display_name",
  "publication_year",
  "created_date",
  "doi",
  "ids",
  "type",
  "cited_by_count",
  "abstract_inverted_index",
  "authorships",
  "primary_location",
  "locations",
  // R2-66 (#473): the subfield the seed-scope rule compares.
  "primary_topic",
].join(",");

/** Thrown instead of returning data when an OpenAlex result MUST NOT be
 * cached (mirrors `build_lineage.py::OpenAlexTransientError`). `partial`
 * carries whatever was successfully fetched before the failure — usable
 * for the current run, never persisted. */
export class OpenAlexTransientError extends IncompleteFetchError {
  readonly partial: ThemePaper[];
  constructor(message: string, partial: ThemePaper[] = []) {
    super(message);
    this.partial = partial;
  }
}

export interface OpenAlexDeps {
  fetchImpl: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** `info` is optional: #573 writes the seed-search candidates there;
   * a logger without it (warn-only) gets no extra lines. */
  logger?: { warn: (msg: string) => void; info?: (msg: string) => void };
  email?: string | null;
  /** #618: told the requested ids a readable 200 `filter=openalex:…` page
   * left out (merged, expansion or pulled works OpenAlex's list view omits).
   * `fetchRelated` records them with the relation so the theme build's
   * gate can refuse a build that silently loses a published node this way. */
  onLeftOut?: (shortIds: readonly string[]) => void;
}

interface HttpResponseLike {
  status: number;
  json(): Promise<unknown>;
}

/** R2-14: retry budget of the seed search. The default (3 x 20 s
 * deadline, three 429 retries) gave up after ~60 s when OpenAlex was
 * throttling, leaving a theme with 0 seeds (exit 4). The search is one
 * request per theme, so it may wait out a throttle: up to 6 retries
 * honouring `Retry-After` (capped at 60 s each) within 4 minutes, and no
 * waiting at all for a hint above 2 minutes (a daily quota) — the S2
 * search fallback (`discoverSeeds.ts`) takes over then. */
export const OPENALEX_SEARCH_DEADLINE_MS = 240_000;
export const OPENALEX_SEARCH_RETRY_429 = {
  maxRetries: 6,
  maxWaitMs: 60_000,
  giveUpIfHintAboveMs: 120_000,
  hintMarginMs: 250,
} as const;

function get(
  url: string,
  params: Record<string, string | number | boolean | undefined>,
  deps: OpenAlexDeps,
  budget?: Pick<RequestWithRetryOptions, "overallDeadlineMs" | "retry429">,
) {
  return requestWithRetry(
    {
      method: "GET",
      url,
      params,
      headers: { "User-Agent": "PaperPilot/0.1" },
      timeoutMs: 20_000,
      ...budget,
    },
    deps,
  );
}

/** Formerly added `mailto=<deps.email>`. OpenAlex retired the polite pool
 * and ignores `mailto` (#558), so the e-mail is no longer sent; the hook
 * stays so every OpenAlex query in this module still goes through one place.
 * No disk cache key depends on these params (this module caches nothing). */
function withEmail(
  params: Record<string, string | number | boolean | undefined>,
  _deps: OpenAlexDeps,
): Record<string, string | number | boolean | undefined> {
  return params;
}

export interface BuildCompletenessLike {
  subjectFailed(reason: string): void;
}

/** Search OpenAlex `/works` for the theme; return raw Work dicts.
 *
 * Returns `[]` on any error so callers degrade gracefully. That empty
 * list is ambiguous by design (also what a genuinely unmatched query
 * returns) — when `completeness` is supplied the failure is recorded
 * there so the caller can tell the two apart (LIN-15). */
export async function discoverSeedsViaOpenalex(
  options: {
    query: string;
    topN: number;
    sinceYear: number | null;
    completeness?: BuildCompletenessLike | null;
  },
  deps: OpenAlexDeps,
): Promise<Record<string, unknown>[]> {
  const { query, topN, sinceYear, completeness } = options;
  if (!query || !query.trim()) return [];
  const pageSize = Math.min(Math.max(topN * 3, 25), OPENALEX_PER_PAGE_MAX);

  const conceptFilter = "primary_topic.field.id:fields/17";
  const params = withEmail(
    {
      search: query,
      "per-page": pageSize,
      filter:
        sinceYear !== null
          ? `from_publication_date:${sinceYear}-01-01,${conceptFilter}`
          : conceptFilter,
    },
    deps,
  );

  const resp = (await get(OPENALEX_WORKS_URL, params, deps, {
    overallDeadlineMs: OPENALEX_SEARCH_DEADLINE_MS,
    retry429: OPENALEX_SEARCH_RETRY_429,
  })) as HttpResponseLike | null;
  if (resp === null || resp.status !== 200) {
    const status = resp ? resp.status : null;
    deps.logger?.warn(`openalex search failed (status=${status}) — fallback contributes 0 seeds`);
    completeness?.subjectFailed(
      `openalex seed search for ${JSON.stringify(query)} failed (status=${status})`,
    );
    return [];
  }
  let payload: unknown;
  try {
    payload = await resp.json();
  } catch (exc) {
    deps.logger?.warn(`openalex JSON parse failed: ${String(exc)}`);
    completeness?.subjectFailed(
      `openalex seed search for ${JSON.stringify(query)} returned a malformed body`,
    );
    return [];
  }
  const results =
    payload !== null && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>).results
      : undefined;
  if (!Array.isArray(results)) {
    completeness?.subjectFailed(
      `openalex seed search for ${JSON.stringify(query)} returned no results array`,
    );
    return [];
  }
  const bad = firstUnusable(results, (w) => openalexWorkShape(w) !== null);
  if (bad !== null) {
    const [index, item] = bad;
    completeness?.subjectFailed(
      `openalex seed search for ${JSON.stringify(query)} returned a result with no usable OpenAlex id at index ${index} (type=${typeOf(item)})`,
    );
    return [];
  }
  if (openalexSearchTimedOut(payload)) {
    deps.logger?.warn(openalexSearchTimedOutMessage(query, results.length));
  }
  logSeedSearch(query, pageSize, results as Record<string, unknown>[], deps);
  return results as Record<string, unknown>[];
}

/** #618 / #558 D6: OpenAlex stops a search after 5 s and answers 200 with
 * the works found so far and `meta.timed_out: true`. Logging only: the
 * partial page is still used as before. */
export function openalexSearchTimedOut(payload: unknown): boolean {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return false;
  const meta = (payload as Record<string, unknown>).meta;
  return (
    meta !== null &&
    typeof meta === "object" &&
    (meta as Record<string, unknown>).timed_out === true
  );
}

/** Longest query quoted in the timed-out warning (#618). */
export const TIMED_OUT_QUERY_MAX = 120;

/** The one WARN line for a timed-out search, shared by the theme seed
 * search and the collect search so both log the same `query=` key; the
 * query is cut like {@link logTitle}. */
export function openalexSearchTimedOutMessage(query: string, returned: number): string {
  return `openalex search timed out: query=${JSON.stringify(logTitle(query, TIMED_OUT_QUERY_MAX))} returned=${returned} (meta.timed_out; partial results used as-is)`;
}

/** Cut a title for a log line (#573). */
export function logTitle(title: unknown, max = 80): string {
  const t = typeof title === "string" ? title.replace(/\s+/g, " ").trim() : "";
  return t.length <= max ? t : `${t.slice(0, max - 1)}…`;
}

/** #573: the seed-search page as OpenAlex ranked it (relevance, no sort
 * override) — one header plus one line per work, at most `pageSize` + 1
 * lines. Ids are short (`W…`), so no URL, e-mail or key reaches the log.
 * Logging only: nothing here affects the returned works. */
function logSeedSearch(
  query: string,
  pageSize: number,
  results: readonly Record<string, unknown>[],
  deps: OpenAlexDeps,
): void {
  if (!deps.logger?.info) return;
  const log = (msg: string) => deps.logger?.info?.(msg);
  log(
    `seed search: query=${JSON.stringify(query)} per-page=${pageSize} returned=${results.length}`,
  );
  results.slice(0, pageSize).forEach((w, i) => {
    const year = typeof w.publication_year === "number" ? w.publication_year : null;
    const cites = typeof w.cited_by_count === "number" ? w.cited_by_count : null;
    const rel = typeof w.relevance_score === "number" ? w.relevance_score : null;
    log(
      `seed search: #${i + 1} ${openalexShortId(w.id) ?? "?"} year=${year} cites=${cites} ` +
        `relevance=${rel} title=${JSON.stringify(logTitle(w.title ?? w.display_name))}`,
    );
  });
}

function typeOf(value: unknown): string {
  if (value === null) return "NoneType";
  if (Array.isArray(value)) return "list";
  return typeof value;
}

/** The only status that is a permanent statement about the data: 410
 * Gone (deliberately removed Work). 404 is excluded on purpose (see
 * Python docstring — promises nothing about permanence). */
const OPENALEX_ABSENT_STATUSES: ReadonlySet<number> = new Set([410]);

export function openalexOutcome(resp: HttpResponseLike | null): "ok" | "absent" | "uncacheable" {
  if (resp === null) return "uncacheable";
  if (resp.status === 200) return "ok";
  if (OPENALEX_ABSENT_STATUSES.has(resp.status)) return "absent";
  return "uncacheable";
}

type Params = Record<string, string | number | boolean | undefined>;

/** #626: one GET this module sends, as data (`url` + `params` are what
 * `requestWithRetry` turns into the final URL). The prefetcher
 * (`openalexPrefetch.ts`) derives its URLs from these same builders, so it
 * can only ever ask for what the sequential code would ask for. */
export interface OpenAlexGet {
  url: string;
  params: Params;
}

function cleanShortIds(shortIds: readonly string[]): string[] {
  return shortIds.map((sid) => openalexShortId(sid)).filter((s): s is string => Boolean(s));
}

/** The chunk requests {@link fetchOpenAlexWorksByIds} sends, in order. */
export function worksByIdsGets(shortIds: readonly string[]): (OpenAlexGet & { ids: string[] })[] {
  const cleaned = cleanShortIds(shortIds);
  const out: (OpenAlexGet & { ids: string[] })[] = [];
  for (let i = 0; i < cleaned.length; i += OPENALEX_IDS_PER_BATCH) {
    const chunk = cleaned.slice(i, i + OPENALEX_IDS_PER_BATCH);
    out.push({
      url: OPENALEX_WORKS_URL,
      params: withEmail(
        {
          filter: `openalex:${chunk.join("|")}`,
          "per-page": chunk.length,
          select: OPENALEX_WORK_SELECT,
        },
        {} as OpenAlexDeps,
      ),
      ids: chunk,
    });
  }
  return out;
}

/** #618: how many ids a list in the by-ids log line shows. */
const BY_IDS_LOG_MAX_IDS = 20;

function idList(ids: readonly string[]): string {
  if (ids.length === 0) return "-";
  const shown = ids.slice(0, BY_IDS_LOG_MAX_IDS).join(",");
  const rest = ids.length - BY_IDS_LOG_MAX_IDS;
  return rest > 0 ? `${shown},(+${rest} more)` : shown;
}

/** #618 (logging only): compares the ids each readable 200 page was asked
 * for with the ids it returned, so a work OpenAlex silently left out (or
 * answered with a merged work under another id) shows up in the log.
 * Only chunks whose `results` were read are counted; failed/absent chunks
 * are already logged by their own line. `requested=` counts distinct ids,
 * `returned=` counts result rows as OpenAlex sent them. Nothing here changes what
 * {@link fetchOpenAlexWorksByIds} returns, throws or what callers cache. */
class ByIdsTally {
  private readonly requested = new Set<string>();
  private readonly returned = new Set<string>();
  private returnedCount = 0;

  add(chunk: readonly string[], works: readonly Record<string, unknown>[]): void {
    for (const id of chunk) this.requested.add(id);
    for (const work of works) {
      this.returnedCount += 1;
      const sid = openalexShortId(work.id);
      if (sid) this.returned.add(sid);
    }
  }

  /** Requested ids no readable page returned, in request order. */
  missingIds(): string[] {
    return [...this.requested].filter((id) => !this.returned.has(id));
  }

  log(deps: OpenAlexDeps): void {
    const missing = this.missingIds();
    const unrequested = [...this.returned].filter((id) => !this.requested.has(id));
    if (missing.length === 0 && unrequested.length === 0) return;
    deps.logger?.warn(
      `openalex by-ids missing: requested=${this.requested.size} returned=${this.returnedCount} ` +
        `missing=${missing.length} unrequested=${unrequested.length} ` +
        `ids=${idList(missing)} unrequested_ids=${idList(unrequested)}`,
    );
  }
}

/** Batch-fetch OpenAlex Works by short ID via `filter=openalex:W1|W2`.
 * Returns S2-shape paper dicts. Failed pages are dropped (graceful
 * degrade) unless ANY chunk fails, in which case this throws
 * `OpenAlexTransientError` carrying whatever did resolve as `.partial`
 * (LIN-20: a partial answer must never be cached as complete). */
export async function fetchOpenAlexWorksByIds(
  shortIds: readonly string[],
  deps: OpenAlexDeps,
): Promise<ThemePaper[]> {
  const cleaned = cleanShortIds(shortIds);
  if (cleaned.length === 0) return [];
  const results: ThemePaper[] = [];
  let chunks = 0;
  let failedChunks = 0;
  const tally = new ByIdsTally();
  for (const { url, params, ids: chunk } of worksByIdsGets(cleaned)) {
    chunks += 1;
    const resp = (await get(url, params, deps)) as HttpResponseLike | null;
    const outcome = openalexOutcome(resp);
    if (outcome !== "ok") {
      deps.logger?.warn(
        `openalex batch fetch ${outcome} (status=${resp ? resp.status : null}, chunk=${chunk.length} ids)`,
      );
      if (outcome === "uncacheable") failedChunks += 1;
      continue;
    }
    let payload: unknown;
    try {
      payload = await (resp as HttpResponseLike).json();
    } catch {
      failedChunks += 1;
      continue;
    }
    const works =
      payload !== null && typeof payload === "object" && !Array.isArray(payload)
        ? (payload as Record<string, unknown>).results
        : undefined;
    if (!Array.isArray(works)) {
      failedChunks += 1;
      continue;
    }
    if (firstUnusable(works, (w) => openalexWorkShape(w) !== null) !== null) {
      failedChunks += 1;
      continue;
    }
    for (const work of works) {
      const paper = workToPaperDict(work as Record<string, unknown>);
      if (paper !== null) results.push(paper);
    }
    tally.add(chunk, works as Record<string, unknown>[]);
  }
  tally.log(deps);
  const leftOut = tally.missingIds();
  if (leftOut.length > 0) deps.onLeftOut?.(leftOut);
  if (failedChunks > 0) {
    throw new OpenAlexTransientError(
      `openalex batch fetch lost ${failedChunks}/${chunks} chunk(s) (${cleaned.length} id(s) requested, ${results.length} resolved)`,
      results,
    );
  }
  return results;
}

/** Faithful no-op: unarXive requires a local DuckDB build this port
 * does not include. Mirrors `is_available() === False` -> always empty
 * contexts (downstream falls through to year/cite + LLM). See module
 * doc comment. */
export function enrichParentWithUnarxive(
  parent: ThemePaper,
  _options: { citingArxivId: string },
): ThemePaper {
  if (parent._contexts === undefined) parent._contexts = [];
  return parent;
}

/** Faithful no-op counterpart for the `citations` BFS direction. See
 * `enrichParentWithUnarxive`. */
export function enrichChildWithUnarxive(
  child: ThemePaper,
  _options: { citedOpenalexId: string },
): ThemePaper {
  if (child._contexts === undefined) child._contexts = [];
  return child;
}

/** Return at most `budget` papers, always keeping foundational-allowlist
 * matches first (#277 — OpenAlex's `referenced_works` ordering buries
 * famous ancestors below the width cut otherwise). */
export function splitByFoundationalPriority(
  papers: readonly ThemePaper[],
  budget: number,
): ThemePaper[] {
  const foundational: ThemePaper[] = [];
  const rest: ThemePaper[] = [];
  for (const p of papers) {
    if (isFoundationalAncestor(p as ClassifyPaperLike)) foundational.push(p);
    else rest.push(p);
  }
  const fill = Math.max(0, budget - foundational.length);
  return [...foundational, ...rest.slice(0, fill)];
}

/** Add the entry-level fields BFS callers rely on (`_intents`,
 * `_is_influential`, `_contexts`) when a data source (always OpenAlex,
 * here) doesn't provide them. */
export function attachEmptyIntentFields(paper: ThemePaper): ThemePaper {
  if (paper._intents === undefined) paper._intents = null;
  // Was `undefined as unknown as boolean` (a type-cast lie, not a real
  // value) — matched the sibling `_intents` line's INTENT (mirror
  // Python's `_is_influential=None`) but not its actual null assignment.
  // `undefined` serialized as JSON `null` under the old, permissive
  // `pyJsonDumps`, so this was silent; the stricter port (throws on a
  // bare `undefined`, since Python has no such value) now surfaces it
  // wherever a cached/serialized paper dict carries this field unset.
  if (paper._is_influential === undefined) paper._is_influential = null;
  if (paper._contexts === undefined) paper._contexts = [];
  return paper;
}

/**
 * R2-66 (#473): `primary_topic.subfield` for Works that reached the build
 * without one (the never-expiring relation cache predates the field, and
 * S2-sourced records never carry it). One `select=id,primary_topic`
 * request per 50 ids; best effort — a failed chunk leaves its ids unknown
 * (unknown is never excluded by the seed-scope rule).
 */
export async function fetchSubfieldsByIds(
  shortIds: readonly string[],
  deps: OpenAlexDeps,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const cleaned = [...new Set(shortIds.map((s) => openalexShortId(s)).filter(Boolean))] as string[];
  for (let i = 0; i < cleaned.length; i += OPENALEX_IDS_PER_BATCH) {
    const chunk = cleaned.slice(i, i + OPENALEX_IDS_PER_BATCH);
    const params = withEmail(
      {
        filter: `openalex:${chunk.join("|")}`,
        "per-page": chunk.length,
        select: "id,primary_topic",
      },
      deps,
    );
    let works: unknown;
    try {
      const resp = (await get(OPENALEX_WORKS_URL, params, deps)) as HttpResponseLike | null;
      if (openalexOutcome(resp) !== "ok") throw new Error(`status=${resp ? resp.status : null}`);
      const payload = (await (resp as HttpResponseLike).json()) as Record<string, unknown> | null;
      works = payload?.results;
    } catch (exc) {
      deps.logger?.warn(`subfield lookup skipped for ${chunk.length} id(s): ${String(exc)}`);
      continue;
    }
    if (!Array.isArray(works)) continue;
    for (const w of works) {
      if (!w || typeof w !== "object") continue;
      const id = openalexShortId((w as Record<string, unknown>).id ?? "");
      const sub = subfieldOf(w as Record<string, unknown>);
      if (id && sub) out.set(id, sub);
    }
  }
  return out;
}

/** #626: the first GET {@link fetchRelatedViaOpenalex} sends for
 * (`normalized`, `kind`, `limit`), or `null` when it sends none. */
export function relatedFirstGet(
  normalized: string,
  kind: string,
  limit: number,
): OpenAlexGet | null {
  if (kind === "references") {
    return {
      url: `${OPENALEX_WORKS_URL}/${normalized}`,
      params: withEmail(
        { select: "id,referenced_works,ids,primary_location,locations,doi" },
        {} as OpenAlexDeps,
      ),
    };
  }
  if (kind !== "citations") return null;
  const pageSize = Math.min(Math.max(1, limit), OPENALEX_PER_PAGE_MAX);
  return {
    url: OPENALEX_WORKS_URL,
    params: withEmail(
      {
        filter: `cites:${normalized}`,
        "per-page": pageSize,
        sort: "cited_by_count:desc",
        select: OPENALEX_WORK_SELECT,
      },
      {} as OpenAlexDeps,
    ),
  };
}

/** The referenced-work ids of a `references` work body, validated.
 * @throws {OpenAlexTransientError} exactly when
 * {@link fetchRelatedViaOpenalex} gives up before the batch fetch. */
export function parseReferencedWorks(
  payload: unknown,
  normalized: string,
): { refIds: string[]; payloadObj: Record<string, unknown> } {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    throw new OpenAlexTransientError(
      `openalex work fetch returned a non-object body (id=${normalized})`,
    );
  }
  const payloadObj = payload as Record<string, unknown>;
  if (!("referenced_works" in payloadObj)) {
    throw new OpenAlexTransientError(
      `openalex work response omitted referenced_works (id=${normalized}, keys=${Object.keys(payloadObj).sort().slice(0, 5)})`,
    );
  }
  let refUrls = payloadObj.referenced_works;
  if (refUrls === null || refUrls === undefined) {
    refUrls = [];
  } else if (!Array.isArray(refUrls)) {
    throw new OpenAlexTransientError(`openalex referenced_works is not a list (id=${normalized})`);
  }
  const badRef = firstUnusable(refUrls as unknown[], (u) => Boolean(openalexShortId(u)));
  if (badRef !== null) {
    const [index, item] = badRef;
    throw new OpenAlexTransientError(
      `openalex referenced_works has a malformed entry at index ${index} (id=${normalized}, type=${typeOf(item)})`,
    );
  }
  const refIds = (refUrls as unknown[])
    .map((u) => openalexShortId(u))
    .filter((s): s is string => Boolean(s));
  return { refIds, payloadObj };
}

/** The reference ids whose Works are batch-fetched (the first 200). */
export function wideReferenceIds(refIds: readonly string[]): string[] {
  return refIds.slice(0, Math.min(refIds.length, OPENALEX_PER_PAGE_MAX));
}

/** OpenAlex BFS — return parent/child papers for a given Work. Mirrors
 * the contract of `build_lineage.fetch_related` so callers can dispatch
 * by paperId prefix. `kind` is `"references"` (parents) or `"citations"`
 * (children, sorted by cited_by_count desc). */
export async function fetchRelatedViaOpenalex(
  openalexShortIdInput: string,
  kind: string,
  limit: number,
  deps: OpenAlexDeps,
): Promise<ThemePaper[]> {
  const normalized = openalexShortId(openalexShortIdInput);
  if (normalized === null) return [];
  const pageSize = Math.min(Math.max(1, limit), OPENALEX_PER_PAGE_MAX);

  if (kind === "references") {
    const first = relatedFirstGet(normalized, kind, limit) as OpenAlexGet;
    const resp = (await get(first.url, first.params, deps)) as HttpResponseLike | null;
    const outcome = openalexOutcome(resp);
    if (outcome === "uncacheable") {
      throw new OpenAlexTransientError(
        `openalex work fetch failed (id=${normalized}, status=${resp ? resp.status : null})`,
      );
    }
    if (outcome === "absent") {
      deps.logger?.warn(
        `openalex work is absent (id=${normalized}, status=${resp ? resp.status : null}); treating as empty`,
      );
      return [];
    }
    let payload: unknown;
    try {
      payload = await (resp as HttpResponseLike).json();
    } catch {
      throw new OpenAlexTransientError(
        `openalex work fetch returned a malformed body (id=${normalized})`,
      );
    }
    const { refIds, payloadObj } = parseReferencedWorks(payload, normalized);
    const focalArxiv = arxivIdFromWork(payloadObj);
    let incomplete: OpenAlexTransientError | null = null;
    let wideParents: ThemePaper[];
    try {
      wideParents = await fetchOpenAlexWorksByIds(wideReferenceIds(refIds), deps);
    } catch (exc) {
      if (exc instanceof OpenAlexTransientError) {
        incomplete = exc;
        wideParents = exc.partial;
      } else {
        throw exc;
      }
    }
    const parents = splitByFoundationalPriority(wideParents, pageSize);
    const enriched = parents.map((p) => attachEmptyIntentFields(p));
    if (focalArxiv) {
      for (const p of enriched) enrichParentWithUnarxive(p, { citingArxivId: focalArxiv });
    }
    if (incomplete !== null) {
      throw new OpenAlexTransientError(incomplete.message, enriched);
    }
    return enriched;
  }

  if (kind !== "citations") {
    // Defensive: mirrors Python's fallthrough `return []` for an
    // unrecognised `kind` reaching this point at runtime (e.g. via an
    // un-narrowed caller) despite the TS literal-union type.
    return [];
  }
  const first = relatedFirstGet(normalized, kind, limit) as OpenAlexGet;
  const resp = (await get(first.url, first.params, deps)) as HttpResponseLike | null;
  const outcome = openalexOutcome(resp);
  if (outcome === "uncacheable") {
    throw new OpenAlexTransientError(
      `openalex cites query failed (id=${normalized}, status=${resp ? resp.status : null})`,
    );
  }
  if (outcome === "absent") {
    deps.logger?.warn(
      `openalex work is absent (id=${normalized}, status=${resp ? resp.status : null}); treating as empty`,
    );
    return [];
  }
  let payload: unknown;
  try {
    payload = await (resp as HttpResponseLike).json();
  } catch {
    throw new OpenAlexTransientError(
      `openalex cites query returned a malformed body (id=${normalized})`,
    );
  }
  const results =
    payload !== null && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>).results
      : undefined;
  if (!Array.isArray(results)) {
    throw new OpenAlexTransientError(
      `openalex cites query returned no results array (id=${normalized})`,
    );
  }
  const badChild = firstUnusable(results, (w) => openalexWorkShape(w) !== null);
  if (badChild !== null) {
    const [index, item] = badChild;
    throw new OpenAlexTransientError(
      `openalex cites query returned a malformed Work at index ${index} (id=${normalized}, type=${typeOf(item)})`,
    );
  }
  const children: ThemePaper[] = [];
  const focalPaperId = `${OPENALEX_PAPER_ID_PREFIX}${normalized}`;
  for (const work of results) {
    const paper = workToPaperDict(work as Record<string, unknown>);
    if (paper === null) continue;
    attachEmptyIntentFields(paper);
    enrichChildWithUnarxive(paper, { citedOpenalexId: focalPaperId });
    children.push(paper);
  }
  return children;
}
