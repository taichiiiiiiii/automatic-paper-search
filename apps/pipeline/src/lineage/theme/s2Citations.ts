/**
 * Semantic Scholar citation signals for theme-lineage edges (design 41 D6,
 * R2-10). For one citing->cited pair this returns what S2's
 * `/paper/{citing}/references` knows about the citation: the sentences in
 * which the citing paper cites the other one (`contexts`), S2's citation
 * `intents` and `isInfluential`. Rule set v2 (`../classify/apiRelations.ts`)
 * turns those into a relation; see `./s2Relations.ts`.
 *
 * Theme graphs come from OpenAlex, so the citing paper is looked up in S2
 * by the identifiers the generator already has, in this order: an S2
 * paper id (40-hex `paperId`), `ARXIV:<id>`, `DOI:<doi>`, `MAG:<id>`, then
 * an exact (normalised) title match via `/paper/search/match`. The cited
 * paper is matched inside the reference list by S2 id, DOI, arXiv id or
 * normalised title (no request).
 *
 * Network: <= 1 request per `minIntervalMs` (1.1 s without a key — the
 * shared pool 429s often — 1.25 s with `PAPERPILOT_S2_API_KEY`, sent as
 * `x-api-key`; the key allows 1 request/s across ALL endpoints, #555). The
 * other S2 stages of a theme build (expansion, abstract fallback, the
 * `/paper/batch` citation counts since #562) share this pacer via `pace()`. 429 and 5xx are retried
 * with the server's `Retry-After` or exponential backoff (2 s .. 60 s, 6
 * attempts); a pair whose citing paper could not be fetched counts as
 * "no S2 data" for this run and is never cached.
 *
 * Persistent cache `data/state/lineage-cache/s2_references.json`
 * (promoted by regen-themes.yml with classifications.json):
 *
 *   { "schema_version": "s2-references-cache-v1",
 *     "entries": {
 *       "<citing graph id, e.g. openalex:W…>": {
 *         "s2": "ARXIV:2010.11929" | null,      // S2 lookup id; null = S2 has no such paper
 *         "fetched_at": "2026-10-10T00:00:00Z",  // oldest data in the entry
 *         "pairs": {
 *           "<cited graph id>": {"i": [intents], "c": [contexts], "f": isInfluential}
 *                               | null           // S2's reference list lacks this paper
 *         } } } }
 *
 * Only pairs the generator actually asked about are stored (a full
 * reference list is ~40 KB per paper), contexts are capped at 12 x 400
 * characters (4 before R2-23: a pair stored with 4 contexts and no `x: 1`
 * flag is refetched once, see `maybeTruncated`), and entries expire after 90 days (14 days for "S2 has no
 * such paper"). A lookup for a pair the entry does not hold refetches the
 * citing paper once per run and adds the pair.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { FetchLike, HttpResponseLike } from "../../collect/http/requestWithRetry.js";
import { rateLimitHintMs } from "../../collect/http/requestWithRetry.js";
import { atomicWriteText } from "../../collect/state/atomic.js";
import type { PairSignals } from "../classify/apiRelations.js";
import { canonicalIntents } from "../classify/citationFunction.js";
import { type PacerGate, processPacerGate } from "../shared/pacerClient.js";
import { LANE_READ_AHEAD, LANE_WALK, S2Lane } from "./s2Lane.js";
import type { S2FetchTrace, S2RefStore } from "./s2RefStore.js";

export const S2_REFERENCES_SCHEMA = "s2-references-cache-v1";
export const S2_REFERENCES_FILENAME = "s2_references.json";
export const S2_REFERENCES_TTL_DAYS = 90;
export const S2_NOT_FOUND_TTL_DAYS = 14;
/** Fields of each reference / citation. The bibliographic fields beyond
 * what relation classification needs (abstract, venue, citationCount,
 * authors) let the same fetched list serve as BFS expansion candidates
 * (R2-14, `./s2Expansion.ts`) without a second request. */
export const S2_REFERENCE_FIELDS =
  "contexts,intents,isInfluential,externalIds,title,year,abstract,venue,citationCount,authors";
const S2_GRAPH = "https://api.semanticscholar.org/graph/v1";
/** R2-35: fields of a ranked (bulk) search hit. */
export const S2_SEARCH_FIELDS =
  "paperId,externalIds,title,year,abstract,venue,citationCount,authors";
const PAGE_LIMIT = 1000;
const MAX_PAGES = 10;
/** #1161: what one reference-list request asks for. A stored answer to
 * another request is not used. */
export const S2_REFERENCES_REQUEST = `${S2_REFERENCE_FIELDS}|limit=${PAGE_LIMIT}|pages=${MAX_PAGES}`;
/** Citing papers are fetched for expansion only: one page is plenty. */
const CITATION_PAGES = 1;
const MAX_CONTEXTS = 12;
/** R2-23: the cap before R2-23. A stored pair with this many contexts and
 * no `x` flag may have been cut short and is refetched once. */
const LEGACY_MAX_CONTEXTS = 4;
const MAX_CONTEXT_CHARS = 400;
export const S2_KEYLESS_INTERVAL_MS = 1100;
// #555: the key allows 1 request/s across all endpoints; 1.0 s exactly trips
// 429 whenever two requests land within a second, so keep a margin.
export const S2_KEYED_INTERVAL_MS = 1250;
const DEFAULT_MAX_ATTEMPTS = 6;
/** Attempts per S2 request. CI jobs that can afford to wait out the shared
 * keyless pool's 429 bursts raise it (`PAPERPILOT_S2_MAX_ATTEMPTS`, 1..20). */
export function s2MaxAttempts(env: Record<string, string | undefined> = process.env): number {
  const n = Number.parseInt(env.PAPERPILOT_S2_MAX_ATTEMPTS ?? "", 10);
  return Number.isInteger(n) && n >= 1 && n <= 20 ? n : DEFAULT_MAX_ATTEMPTS;
}
const MAX_ATTEMPTS = s2MaxAttempts();
const ATTEMPTS_OVERRIDDEN = (() => {
  const n = Number.parseInt(process.env.PAPERPILOT_S2_MAX_ATTEMPTS ?? "", 10);
  return Number.isInteger(n) && n >= 1 && n <= 20;
})();
/** #570: with a key, 429 is S2 shedding load, not our pace. A probe on the
 * CI runner (20 requests per spacing, run 45421474119) showed 65 % / 40 % /
 * 55 % 429 at 1.25 / 2.5 / 5 s spacing: widening the gap does not help, so
 * waiting 2→60 s between tries only burns time. Keyed requests retry after
 * the shared pacer's gap alone, with more attempts to compensate. */
export const S2_KEYED_MAX_ATTEMPTS = 12;
/** S2's terms require exponential backoff for keyed use (docs/design/44,
 * 51 E1), so a keyed 429 still backs off exponentially, but from 1 s and
 * capped at 8 s instead of 2→60 s. The 12 attempts count 429s only; other
 * failures (5xx, network) keep the old 6-attempt budget and 2→60 s waits. */
export const S2_KEYED_429_BACKOFF_BASE_MS = 1000;
export const S2_KEYED_429_BACKOFF_MAX_MS = 8000;

/** R2-69: consecutive give-ups (every attempt 429/5xx) that open the
 * breaker. Each keyless give-up costs >= 2 min of backoff (2+4+8+16+32+60 s; keyed 429s: ~1 min, #570); on a
 * throttled day the keyless pool gave up 17 times in one RAG upgrade and
 * the job hit its 60-min cap. */
export const S2_BREAKER_GIVE_UPS = 3;
/** While open, requests fail at once (the pair is `fetch-failed`, which
 * R2-68 hands to arXiv HTML); after this cool-down one request probes. */
export const S2_BREAKER_COOLDOWN_MS = 10 * 60 * 1000;
const BACKOFF_BASE_MS = 2000;
const BACKOFF_MAX_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** One stored pair: intents, contexts, isInfluential. `x: 1` (R2-23) marks
 * a pair with {@link LEGACY_MAX_CONTEXTS} or more contexts stored under
 * the R2-23 cap ({@link MAX_CONTEXTS}), i.e. not cut at the old cap. */
export interface StoredPair {
  i: string[];
  c: string[];
  f: boolean | null;
  x?: 1;
}

export interface CitingEntry {
  s2: string | null;
  fetched_at: string;
  pairs: Record<string, StoredPair | null>;
  /** R2-28: the citing paper's arXiv id per S2 `externalIds` (null = S2
   * lists none); absent = not looked up yet. */
  ax?: string | null;
  /** R2-28: how many references S2 returned when the list was fetched
   * (0 = the publisher withholds the list); absent in older entries. */
  n?: number;
}

export interface S2ReferencesCacheFile {
  schema_version: string;
  entries: Record<string, CitingEntry>;
}

/** What S2 says about one pair. `no_s2_data`: the citing paper is not in
 * S2 (or could not be fetched this run) — the caller keeps its non-S2
 * classification path for the pair. */
export type PairLookup =
  | { kind: "pair"; signals: PairSignals }
  | { kind: "no_s2_data"; reason: "no-id" | "citing-not-in-s2" | "fetch-failed" };

export interface S2CitationDeps {
  fetchImpl: FetchLike;
  sleep: (ms: number) => Promise<void>;
  /** Wall clock for `fetched_at` / TTL. */
  now?: () => Date;
  /** Monotonic ms clock for pacing (defaults to `Date.now`). */
  monotonicNow?: () => number;
  apiKey?: string | null;
  /** Overrides the pacing interval (e.g. a key with a higher limit). */
  minIntervalMs?: number | null;
  logger?: { warn: (msg: string) => void };
  /** #742: the global Pacer (design 56 §1.5), asked after this source's own
   * spacing, before each send. Omitted = the process client configured by
   * PAPERPILOT_PACER_URL/_TOKEN (none when unset); `null` = off. */
  globalPacer?: PacerGate | null;
  /** #1161: reference lists fetched ahead at night, asked before S2 by
   * {@link S2CitationSource.lookup}. Omitted / null = off. */
  refStore?: S2RefStore | null;
}

export interface S2CitationStats {
  requests: number;
  rateLimited: number;
  retries: number;
  citingFetched: number;
  citingNotInS2: number;
  citingFailed: number;
  lookups: number;
  cacheHits: number;
  pairsFound: number;
  pairsMissing: number;
  /** R2-14: `/citations` lists fetched / failed for expansion. */
  citationListsFetched: number;
  citationListsFailed: number;
  /** R2-23: stored pairs refetched because the old 4-context cap may have
   * cut them short. */
  contextRefreshes: number;
  /** R2-35: ranked bulk searches answered ({@link S2CitationSource.searchByCitations}). */
  rankedSearches: number;
  /** #564: 403 answers (invalid key or a temporary block). Counted only;
   * handling is unchanged: no retry, no breaker, the request fails as
   * unreachable (`TransientS2Error`), never as "no such paper". */
  forbidden: number;
}

/** #612: what each 429 looked like, to tell "S2 sheds load" from "our
 * real spacing is tighter than the pacer interval". Only numbers: never a
 * header value, URL or key. */
export interface S2RateLimitTelemetry {
  /** 429 answers seen by {@link S2CitationSource} (same as `rateLimited`). */
  count: number;
  /** 429 answers that carried a `Retry-After` header (parseable or not). */
  retryAfterPresent: number;
  /** Largest parseable `Retry-After`, seconds; `null` when none parsed. */
  retryAfterMaxS: number | null;
  /** Real ms between the previous S2 send on the shared pacer and the send
   * that got a 429 (none for a 429 on the run's first send). */
  gapsBefore429Ms: number[];
}

/** #668: where the time of {@link S2CitationSource}'s requests went (ms).
 * Log only: no decision reads it. `paceWaitMs` includes the waits of the
 * other S2 callers that share the pacer (`pace()`). */
export interface S2TimeTelemetry {
  /** Waits for the shared pacer's gap before a send. */
  paceWaitMs: number;
  /** Backoff sleeps after a 429 (`backoff429Ms`) or a 5xx / network error. */
  backoff429Ms: number;
  backoffOtherMs: number;
  /** From send to response headers (`fetchImpl` resolving or throwing). */
  httpMs: number;
}

/** #668: `pace_wait_s=… backoff_429_s=… backoff_other_s=… http_s=…`. */
export function s2TimeFields(t: S2TimeTelemetry): string {
  const s = (ms: number) => (Math.round(ms / 100) / 10).toFixed(1);
  return (
    `pace_wait_s=${s(t.paceWaitMs)} backoff_429_s=${s(t.backoff429Ms)} ` +
    `backoff_other_s=${s(t.backoffOtherMs)} http_s=${s(t.httpMs)}`
  );
}

/** `Retry-After` as seconds: delta-seconds or an HTTP date (relative to
 * `nowMs`). `null` when unparseable. */
function retryAfterSeconds(raw: string, nowMs: number): number | null {
  const t = raw.trim();
  if (/^\d+(\.\d+)?$/.test(t)) return Number(t);
  // Only the RFC 9110 IMF-fixdate form: `Date.parse` alone accepts loose
  // strings such as "-1" or "120 seconds" as unrelated dates.
  if (!/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(t)) return null;
  const at = Date.parse(t);
  return Number.isNaN(at) ? null : Math.max(0, (at - nowMs) / 1000);
}

/** #612: record one 429 answer in `t` (count, `Retry-After` presence and
 * seconds, the real gap since the previous send). Shared by
 * {@link S2CitationSource} and the #560 abstract fallback so both lines mean
 * the same thing. Reads only the header's presence and its parsed number. */
export function recordRateLimited(
  t: S2RateLimitTelemetry,
  resp: Pick<HttpResponseLike, "headers">,
  gapMs: number | null,
  nowMs: number,
): void {
  t.count += 1;
  if (gapMs !== null) t.gapsBefore429Ms.push(gapMs);
  const raw = resp.headers?.get("retry-after") ?? null;
  if (raw === null) return;
  t.retryAfterPresent += 1;
  const secs = retryAfterSeconds(raw, nowMs);
  if (secs !== null && (t.retryAfterMaxS === null || secs > t.retryAfterMaxS)) {
    t.retryAfterMaxS = secs;
  }
}

/** #612: `count=… retry_after_present=… retry_after_max_s=…
 * gap_before_429_ms_min/median=…` for `t` (numbers only). */
export function rateLimitTelemetryFields(t: S2RateLimitTelemetry): string {
  const gaps = [...t.gapsBefore429Ms].sort((a, b) => a - b);
  let gapTxt = "-/-";
  if (gaps.length > 0) {
    const mid = Math.floor(gaps.length / 2);
    const median =
      gaps.length % 2 === 1
        ? (gaps[mid] as number)
        : ((gaps[mid - 1] as number) + (gaps[mid] as number)) / 2;
    gapTxt = `${Math.round(gaps[0] as number)}/${Math.round(median)}`;
  }
  const maxS = t.retryAfterMaxS === null ? "-" : String(Math.round(t.retryAfterMaxS * 100) / 100);
  return (
    `count=${t.count} retry_after_present=${t.retryAfterPresent} ` +
    `retry_after_max_s=${maxS} gap_before_429_ms_min/median=${gapTxt}`
  );
}

type PaperLike = Record<string, unknown>;

/** The paper inside one `/references` (`citedPaper`) or `/citations`
 * (`citingPaper`) entry. */
export interface S2EdgePaper {
  paperId?: unknown;
  title?: unknown;
  externalIds?: Record<string, unknown> | null;
  year?: unknown;
  abstract?: unknown;
  venue?: unknown;
  citationCount?: unknown;
  authors?: unknown;
}

/** One entry of `/paper/{id}/references` or `/paper/{id}/citations`. */
export interface RawRef {
  contexts?: unknown;
  intents?: unknown;
  isInfluential?: unknown;
  citedPaper?: S2EdgePaper | null;
  citingPaper?: S2EdgePaper | null;
}

const S2_SHA = /^[0-9a-f]{40}$/;

export function normTitle(t: unknown): string {
  return typeof t === "string"
    ? t
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim()
    : "";
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

function aliasOf(paper: PaperLike, ns: string): string | null {
  const aliases = paper.aliases;
  if (!Array.isArray(aliases)) return null;
  for (const a of aliases) {
    if (Array.isArray(a) && a[0] === ns && typeof a[1] === "string") return a[1];
  }
  return null;
}

/** The graph id of a paper dict (BFS `paperId`) or a graph node (`id`). */
export function graphIdOf(paper: PaperLike): string | null {
  return str(paper.paperId) ?? str(paper.id);
}

/** DOI / arXiv / MAG / S2 identifiers of a paper dict or graph node. */
export function identifiersOf(paper: PaperLike): {
  s2: string | null;
  arxiv: string | null;
  doi: string | null;
  mag: string | null;
} {
  const ext = (
    paper.externalIds && typeof paper.externalIds === "object" ? paper.externalIds : {}
  ) as Record<string, unknown>;
  const gid = graphIdOf(paper);
  const arxivRaw = str(ext.ArXiv) ?? str(paper.arxiv_id) ?? aliasOf(paper, "arxiv");
  const doiRaw = str(ext.DOI) ?? str(paper.doi) ?? aliasOf(paper, "doi");
  return {
    s2: gid !== null && S2_SHA.test(gid) ? gid : null,
    arxiv: arxivRaw ? arxivRaw.replace(/^arxiv:/i, "").replace(/v\d+$/, "") : null,
    doi: doiRaw ? doiRaw.replace(/^https?:\/\/(dx\.)?doi\.org\//i, "").toLowerCase() : null,
    mag: str(ext.MAG) ?? (typeof ext.MAG === "number" ? String(ext.MAG) : null),
  };
}

/** S2 path ids to try for a citing paper, best first. */
export function lookupIdsOf(paper: PaperLike): string[] {
  const ids = identifiersOf(paper);
  const out: string[] = [];
  if (ids.s2) out.push(ids.s2);
  if (ids.arxiv) out.push(`ARXIV:${ids.arxiv}`);
  if (ids.doi) out.push(`DOI:${ids.doi}`);
  if (ids.mag) out.push(`MAG:${ids.mag}`);
  return out;
}

/** Find `cited` in a citing paper's S2 reference list. */
export function findReference(refs: readonly RawRef[], cited: PaperLike): RawRef | null {
  const ids = identifiersOf(cited);
  const title = normTitle(cited.title);
  const byField = (pred: (r: RawRef) => boolean) => refs.find(pred) ?? null;
  const ext = (r: RawRef, k: string): string | null => {
    const v = r.citedPaper?.externalIds?.[k];
    return typeof v === "string" ? v : null;
  };
  return (
    (ids.s2 ? byField((r) => r.citedPaper?.paperId === ids.s2) : null) ??
    (ids.doi ? byField((r) => ext(r, "DOI")?.toLowerCase() === ids.doi) : null) ??
    (ids.arxiv ? byField((r) => ext(r, "ArXiv")?.replace(/v\d+$/, "") === ids.arxiv) : null) ??
    (title.length >= 8 ? byField((r) => normTitle(r.citedPaper?.title) === title) : null)
  );
}

function compact(ref: RawRef): StoredPair {
  const strings = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  const c = strings(ref.contexts)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, MAX_CONTEXTS)
    .map((s) => Array.from(s).slice(0, MAX_CONTEXT_CHARS).join(""));
  return {
    // #778: the fixed list. S2's order differs per request, and the stored
    // pair is what `citation.intents` is written from.
    i: canonicalIntents(strings(ref.intents)),
    c,
    f: typeof ref.isInfluential === "boolean" ? ref.isInfluential : null,
    ...(c.length >= LEGACY_MAX_CONTEXTS ? { x: 1 as const } : {}),
  };
}

/** R2-23: a stored pair that may have been cut at the pre-R2-23 cap of
 * {@link LEGACY_MAX_CONTEXTS} contexts (S2 often has 5–20 per pair; the
 * build / contrast sentence was often among the dropped ones). */
export function maybeTruncated(pair: StoredPair | null | undefined): boolean {
  return pair != null && pair.c.length >= LEGACY_MAX_CONTEXTS && pair.x !== 1;
}

function signalsOf(pair: StoredPair | null): PairSignals {
  return pair === null
    ? { found: false, intents: [], contexts: [], isInfluential: null }
    : { found: true, intents: pair.i, contexts: pair.c, isInfluential: pair.f };
}

function isoZ(d: Date): string {
  return `${d.toISOString().slice(0, 19)}Z`;
}

function isEntry(x: unknown): x is CitingEntry {
  if (x === null || typeof x !== "object" || Array.isArray(x)) return false;
  const e = x as Record<string, unknown>;
  return (
    (e.s2 === null || typeof e.s2 === "string") &&
    typeof e.fetched_at === "string" &&
    e.pairs !== null &&
    typeof e.pairs === "object" &&
    !Array.isArray(e.pairs)
  );
}

/** Read the cache file; any problem is an empty cache (never a crash). */
export function readS2ReferencesCache(path: string | null): Record<string, CitingEntry> {
  if (path === null || !existsSync(path)) return {};
  try {
    const raw = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
    if (raw.schema_version !== S2_REFERENCES_SCHEMA) return {};
    const entries = raw.entries as Record<string, unknown>;
    const out: Record<string, CitingEntry> = {};
    for (const [k, v] of Object.entries(entries ?? {})) if (isEntry(v)) out[k] = v;
    return out;
  } catch {
    return {};
  }
}

/** One line per entry, keys sorted: small diffs in git. */
export function serializeS2ReferencesCache(entries: Record<string, CitingEntry>): string {
  const keys = Object.keys(entries).sort();
  const lines = keys.map((k, idx) => {
    const e = entries[k] as CitingEntry;
    const pairs = Object.fromEntries(
      Object.keys(e.pairs)
        .sort()
        .map((p) => [p, e.pairs[p]]),
    );
    const body = JSON.stringify({
      s2: e.s2,
      fetched_at: e.fetched_at,
      pairs,
      ...(e.ax !== undefined ? { ax: e.ax } : {}),
      ...(e.n !== undefined ? { n: e.n } : {}),
    });
    return `    ${JSON.stringify(k)}: ${body}${idx < keys.length - 1 ? "," : ""}`;
  });
  return (
    `{\n  "schema_version": ${JSON.stringify(S2_REFERENCES_SCHEMA)},\n  "entries": {\n` +
    `${lines.join("\n")}${lines.length ? "\n" : ""}  }\n}\n`
  );
}

class TransientS2Error extends Error {}

/** #669: a read-ahead request stopped because the walk must decide (the
 * breaker is open) or the read-ahead was closed. Never reaches the walk. */
class ReadAheadAbort extends Error {}

/** #1037: an early job that has not sent yet steps back into the queue
 * because a job of the running passes (priority 0/1) may start. */
class ReadAheadYield extends Error {}

/** #669: how one request sequence treats shared state: the walk applies
 * each change at once; the read-ahead records them (and how many requests
 * it sent / whether it gave up) for the moment the walk takes the answer. */
interface S2Mode {
  effect: (fx: () => void) => void;
  readAhead: boolean;
  job?: ReadAheadJob;
  requests?: number;
  /** 429 answers this read-ahead sequence got (for `read_ahead_429`). */
  rateLimited?: number;
  gaveUp?: boolean;
  /** #1161: filled in by `fetchCiting` for the night-time filler. */
  trace?: S2FetchTrace;
}
const LIVE: S2Mode = { effect: (fx) => fx(), readAhead: false };

type Attempt =
  | { kind: "body"; body: Record<string, unknown> }
  | { kind: "none" }
  | { kind: "malformed" }
  | { kind: "network"; error: unknown }
  | { kind: "status"; resp: HttpResponseLike; gapMs: number | null };

/** `storedAt` (#1161): the answer came from the store, fetched from S2 then. */
type CitingFetch = { s2: string; refs: RawRef[]; storedAt?: string } | "not-found" | "failed";

/** #669: one citing paper's reference list fetched ahead of the walk. */
interface ReadAheadJob {
  ck: string;
  citing: PaperLike;
  /** What `fetchCiting` reads from the paper: its S2 lookup ids and title. */
  signature: string;
  priority: number;
  seq: number;
  state: "queued" | "running" | "done";
  /** The walk is waiting for this job: it no longer needs an idle window. */
  urgent?: boolean;
  /** #1152: told the answer as soon as it is here, before the walk takes it
   * (`null` = S2 has no list). Must only read it. */
  onAnswer?: (refs: readonly RawRef[] | null) => void;
  /** #1037: queued as an early descendant job
   * ({@link S2_READ_AHEAD_PRIORITY_EARLY}); kept when a later call raises
   * its priority (for `earlyUsed`). */
  queuedEarly?: boolean;
  /** #1037: started while still at the early priority: its answer is held
   * in the early buffer (`bufferedEarly`), never in the passes' buffer. */
  startedEarly?: boolean;
  /** The timer of the backoff sleep this job is in (if any). Unref'd while
   * nobody waits for the job; ref'd once the walk does, or Node would
   * drain the event loop and exit 0 mid-build (run 47642802294). */
  sleepTimer?: { ref?: () => unknown; unref?: () => unknown } | null;
  /** `null` = aborted (nothing recorded; the walk fetches it itself). */
  result?: Promise<ReadAheadValue>;
  /** The settled `result` (set before `result` resolves). */
  value?: ReadAheadValue;
}

type ReadAheadValue = { got: CitingFetch; effects: Array<() => void>; mode: S2Mode } | null;

/** #669: counters of the read-ahead (one log line; no decision reads them). */
export interface S2ReadAheadStats {
  queued: number;
  used: number;
  /** Fetched but never taken (or taken when the walk had to decide itself). */
  wasted: number;
  /** The walk reached a job before it started and fetched it itself. */
  preempted: number;
  aborted: number;
  /** Queued, never started, dropped at close. */
  dropped: number;
  /** Requests the read-ahead sent; `wastedRequests` of them were not used
   * (never taken, dropped by the walk, or aborted mid-retry), so the
   * network sees the serial run's requests plus exactly `wastedRequests`. */
  requests: number;
  wastedRequests: number;
  /** 429 answers to those unused requests (`read_ahead_429`): S2's 429s =
   * `stats.rateLimited` + this. */
  wasted429: number;
  /** #1037: jobs queued at {@link S2_READ_AHEAD_PRIORITY_EARLY} (the
   * descendants' pairs handed over before the ancestors walk) and how many
   * of them the walk used. Zero unless the early switch is on. */
  earlyQueued: number;
  earlyUsed: number;
}

/** #669: what `fetchCiting` reads from a citing paper. Two records with the
 * same signature get the same requests and the same answer. */
function citingSignature(citing: PaperLike): string {
  return JSON.stringify([lookupIdsOf(citing), str(citing.title)]);
}

/** #1037: `true` only when `PAPERPILOT_S2_READAHEAD_EARLY_DESCENDANTS` is
 * `on`/`1`/`true`/`yes` (default OFF). The CLI also requires the read-ahead
 * itself and never turns it on in an offline capture / replay
 * (`s2EarlyDescendantsForRun`). */
export const S2_READ_AHEAD_EARLY_ENV = "PAPERPILOT_S2_READAHEAD_EARLY_DESCENDANTS";
export function s2ReadAheadEarlyEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const v = (env[S2_READ_AHEAD_EARLY_ENV] ?? "").trim().toLowerCase();
  return v === "on" || v === "1" || v === "true" || v === "yes";
}

/**
 * #1037: read-ahead priorities. The walk's own S2 requests always go first
 * (the lane, {@link S2Lane}); among read-ahead jobs a lower number starts
 * first and a job never jumps a queued job of a lower number:
 *  - 0: the pass now running (the ancestors walk's citing papers, then each
 *    seed's descendants when that seed's turn comes);
 *  - 1: a later pass (cross-node);
 *  - 2 (`EARLY`): the descendants' pairs handed over at the start, before
 *    the ancestors walk ran. Held in a buffer of their own (at most
 *    `maxBuffered` answers), so they never take room from priorities 0/1;
 *    the first early job that gives up is dropped (the walk asks for it
 *    itself) and no further early job starts, so an early job can never
 *    hold up the read-ahead with a give-up waiting to be taken.
 * A running job is not interrupted by a lower-number job (one send at a
 * time, as before); the walk never waits for an early job unless it asks
 * for that very paper.
 */
export const S2_READ_AHEAD_PRIORITY_EARLY = 2;

/** #669: `false` when `PAPERPILOT_S2_READAHEAD` is `off`/`0`/`false`/`no`. */
export function s2ReadAheadEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const v = (env.PAPERPILOT_S2_READAHEAD ?? "").trim().toLowerCase();
  return !(v === "off" || v === "0" || v === "false" || v === "no");
}

/** #669: a read-ahead send must leave at least this much of a known idle
 * window of the walk (an arXiv pacer wait, a walk backoff sleep), so it is
 * usually answered before the walk's next S2 request and leaves that
 * request's pacer slot (the gap is 1.25 s) where it was. Not a guarantee:
 * when S2 answers the read-ahead more slowly than the margin, or the walk
 * comes back before the announced window ends, the walk's next send waits
 * for that one read-ahead request (one in flight at a time, then the gap). */
export const S2_READ_AHEAD_MARGIN_MS = 2_000;

/** Read-ahead results kept at most (bounds the requests a run can waste). */
export const S2_READ_AHEAD_MAX_BUFFERED = 6;

export class S2CitationSource {
  private readonly cachePath: string | null;
  private readonly deps: S2CitationDeps;
  private readonly entries: Record<string, CitingEntry>;
  private readonly dirty = new Set<string>();
  /** Full reference lists fetched this run (null = failed this run). */
  private readonly memo = new Map<string, RawRef[] | null>();
  /** #1161: lists in `memo` that came from the store (no abstracts). */
  private readonly memoStored = new Set<string>();
  private readonly interval: number;
  /** #742: the global Pacer, or `null` (off: the default without env). */
  private readonly gate: PacerGate | null;
  private lastRequestAt: number | null = null;
  /** #612: 429 telemetry (see {@link S2RateLimitTelemetry}). */
  readonly rateLimitTelemetry: S2RateLimitTelemetry = {
    count: 0,
    retryAfterPresent: 0,
    retryAfterMaxS: null,
    gapsBefore429Ms: [],
  };
  /** #669: every S2 send of this source holds this lane. */
  private readonly lane = new S2Lane();
  /** #669: the reference-list read-ahead (off until {@link startReadAhead}). */
  private ra: {
    jobs: Map<string, ReadAheadJob>;
    closed: boolean;
    running: boolean;
    seq: number;
    /** Answers of priority 0/1 jobs waiting to be taken. */
    buffered: number;
    /** #1037: answers of early jobs waiting to be taken. */
    bufferedEarly: number;
    /** #1037: an early job gave up: no further early job starts. */
    earlyStopped: boolean;
    giveUpPending: boolean;
    wake: (() => void) | null;
    maxBuffered: number;
    /** Backoff sleeps of running jobs; close (or the breaker) ends them. */
    sleepers: Set<() => void>;
  } | null = null;
  readonly readAheadStats: S2ReadAheadStats = {
    queued: 0,
    used: 0,
    wasted: 0,
    preempted: 0,
    aborted: 0,
    dropped: 0,
    requests: 0,
    wastedRequests: 0,
    wasted429: 0,
    earlyQueued: 0,
    earlyUsed: 0,
  };
  /** #669: the walk is known not to send to S2 before this (monotonic ms). */
  private walkIdleUntil = Number.NEGATIVE_INFINITY;
  private idleWaiters: Array<() => void> = [];
  /** #1152: the walk is fetching a reference list itself. */
  private walkFetching = false;
  /** #668: time spent pacing, backing off and waiting for S2 (log only). */
  readonly time: S2TimeTelemetry = {
    paceWaitMs: 0,
    backoff429Ms: 0,
    backoffOtherMs: 0,
    httpMs: 0,
  };
  /** #669: pacer waits, HTTP and backoff sleeps of the S2 read-ahead (ms),
   * which runs beside the walk; kept out of {@link time} (`read_ahead_s`). */
  readAheadTimeMs = 0;
  /** R2-69 circuit breaker state. */
  private consecutiveGiveUps = 0;
  private breakerOpenUntil: number | null = null;
  /** R2-69: times the breaker opened / requests it refused this run. */
  readonly breaker = { trips: 0, refused: 0 };
  readonly stats: S2CitationStats = {
    requests: 0,
    rateLimited: 0,
    retries: 0,
    citingFetched: 0,
    citingNotInS2: 0,
    citingFailed: 0,
    lookups: 0,
    cacheHits: 0,
    pairsFound: 0,
    pairsMissing: 0,
    citationListsFetched: 0,
    citationListsFailed: 0,
    rankedSearches: 0,
    forbidden: 0,
    contextRefreshes: 0,
  };

  constructor(cachePath: string | null, deps: S2CitationDeps) {
    this.cachePath = cachePath;
    this.deps = deps;
    this.entries = readS2ReferencesCache(cachePath);
    this.interval =
      deps.minIntervalMs ?? (deps.apiKey ? S2_KEYED_INTERVAL_MS : S2_KEYLESS_INTERVAL_MS);
    this.gate = deps.globalPacer === undefined ? processPacerGate() : deps.globalPacer;
  }

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  private fresh(entry: CitingEntry): boolean {
    const at = Date.parse(entry.fetched_at);
    if (Number.isNaN(at)) return false;
    const ttl = (entry.s2 === null ? S2_NOT_FOUND_TTL_DAYS : S2_REFERENCES_TTL_DAYS) * DAY_MS;
    return this.now().getTime() - at < ttl;
  }

  /** S2's signals for `cited` as referenced by `citing`. */
  async lookup(citing: PaperLike, cited: PaperLike): Promise<PairLookup> {
    this.stats.lookups += 1;
    const ck = graphIdOf(citing);
    const dk = graphIdOf(cited);
    if (ck === null || dk === null) return { kind: "no_s2_data", reason: "no-id" };
    let entry = this.entries[ck];
    if (entry && !this.fresh(entry)) entry = undefined;
    if (entry) {
      if (entry.s2 === null) return { kind: "no_s2_data", reason: "citing-not-in-s2" };
      if (Object.hasOwn(entry.pairs, dk)) {
        const stored = entry.pairs[dk] ?? null;
        if (!maybeTruncated(stored)) {
          this.stats.cacheHits += 1;
          return { kind: "pair", signals: signalsOf(stored) };
        }
        // R2-23: stored under the old 4-context cap — refetch the citing
        // paper once (shared by its other pairs this run); keep the stored
        // contexts if S2 cannot be reached.
        const refreshed = await this.refsFor(ck, citing, entry);
        if (typeof refreshed === "string") {
          this.stats.cacheHits += 1;
          return { kind: "pair", signals: signalsOf(stored) };
        }
        const ref = findReference(refreshed.refs, cited);
        // Not found again: keep the stored contexts, marked as checked so
        // later runs do not refetch for it.
        const pair = ref === null ? { ...(stored as StoredPair), x: 1 as const } : compact(ref);
        refreshed.entry.pairs[dk] = pair;
        this.dirty.add(ck);
        this.stats.contextRefreshes += 1;
        return { kind: "pair", signals: signalsOf(pair) };
      }
    }
    const loaded = await this.refsFor(ck, citing, entry);
    if (loaded === "not-found") return { kind: "no_s2_data", reason: "citing-not-in-s2" };
    if (loaded === "failed") return { kind: "no_s2_data", reason: "fetch-failed" };
    const { refs } = loaded;
    entry = loaded.entry;
    const ref = findReference(refs, cited);
    const pair = ref === null ? null : compact(ref);
    entry.pairs[dk] = pair;
    this.dirty.add(ck);
    if (pair === null) this.stats.pairsMissing += 1;
    else this.stats.pairsFound += 1;
    return { kind: "pair", signals: signalsOf(pair) };
  }

  /**
   * R2-28: the citing paper's arXiv id, for the arXiv HTML context source:
   * its own identifiers, else the S2 lookup id (`ARXIV:…`), else S2
   * `externalIds` of the looked-up record (one request per paper, stored
   * as `ax` in the cache entry). `null` = none known / S2 unreachable.
   * Only asks S2 for a paper whose references were already looked up.
   */
  async arxivIdOf(citing: PaperLike): Promise<string | null> {
    const own = identifiersOf(citing).arxiv;
    if (own) return own;
    const ck = graphIdOf(citing);
    if (ck === null) return null;
    const entry = this.entries[ck];
    if (!entry || entry.s2 === null) return null;
    if (entry.s2.startsWith("ARXIV:")) return entry.s2.slice(6).replace(/v\d+$/, "");
    if (entry.ax !== undefined) return entry.ax;
    try {
      const body = await this.getJson(
        `${S2_GRAPH}/paper/${encodeURI(entry.s2)}?fields=externalIds`,
      );
      const ext = body?.externalIds as Record<string, unknown> | undefined;
      const ax = typeof ext?.ArXiv === "string" ? ext.ArXiv.replace(/v\d+$/, "") : null;
      entry.ax = ax;
      this.dirty.add(ck);
      return ax;
    } catch (exc) {
      if (!(exc instanceof TransientS2Error)) throw exc;
      this.deps.logger?.warn(`s2 citations: arXiv id of ${ck}: ${exc.message}`);
      return null;
    }
  }

  /**
   * R2-28: S2 has no usable reference list for `citing` — it does not know
   * the paper, or the publisher withholds the list (S2 returned 0
   * references; for entries cached before the count was stored: >= 3
   * looked-up pairs, none listed). Cache only, no request.
   */
  referenceListMissing(citing: PaperLike): boolean {
    const ck = graphIdOf(citing);
    if (ck === null) return false;
    const entry = this.entries[ck];
    if (!entry || !this.fresh(entry)) return false;
    if (entry.s2 === null) return true;
    if (entry.n !== undefined) return entry.n === 0;
    const pairs = Object.values(entry.pairs);
    return pairs.length >= 3 && pairs.every((p) => p === null);
  }

  /** The full S2 reference list of `citing` (fetched once per run and
   * shared with {@link lookup}). `null` = S2 has no such paper or could
   * not be reached this run. R2-14: BFS expansion fallback. */
  async referenceList(citing: PaperLike): Promise<RawRef[] | null> {
    this.lastListFailed = false;
    const ck = graphIdOf(citing);
    if (ck === null) return null;
    let entry = this.entries[ck];
    if (entry && !this.fresh(entry)) entry = undefined;
    // #1161: the callers read abstracts, which the store does not keep.
    const loaded = await this.refsFor(ck, citing, entry, true);
    this.lastListFailed = loaded === "failed";
    return typeof loaded === "string" ? null : loaded.refs;
  }

  /**
   * R2-52: forget that fetching `citing`'s reference list failed this run,
   * so the next {@link referenceList} asks S2 again instead of replaying the
   * memoised failure. A no-op when the list was fetched or never asked for.
   */
  /** R2-69: let the next request through as a probe even while the
   * breaker cools down. The S2 expansion's patient retry (R2-52) calls this
   * after its own 45-90 s pause, so a deliberate retry is never refused;
   * one more give-up re-opens the breaker at once. */
  probeBreaker(): void {
    if (this.breakerOpenUntil === null) return;
    this.breakerOpenUntil = null;
    this.consecutiveGiveUps = S2_BREAKER_GIVE_UPS - 1;
  }

  forgetListFailure(citing: PaperLike): void {
    const ck = graphIdOf(citing);
    if (ck !== null && this.memo.get(ck) === null) this.memo.delete(ck);
  }

  /**
   * Whether the last {@link referenceList} / {@link citationList} returned
   * `null` because S2 could not be reached (as opposed to "S2 has no such
   * paper"). Callers that use the list to SUPPLEMENT another source must
   * report the first as an incomplete fetch, not as an empty answer.
   */
  lastListFailed = false;

  /** One page (up to 1000) of S2's citing papers of `cited`, or `null`
   * when S2 has no such paper / could not be reached. Not cached here:
   * the expansion layer caches what it keeps. R2-14. */
  async citationList(cited: PaperLike): Promise<RawRef[] | null> {
    this.lastListFailed = false;
    const ck = graphIdOf(cited);
    if (ck === null) return null;
    const entry = this.entries[ck];
    const known = entry && this.fresh(entry) ? entry.s2 : undefined;
    if (known === null) return null; // S2 has no such paper (recently checked)
    try {
      const ids = known ? [known] : lookupIdsOf(cited);
      for (const id of ids) {
        const list = await this.fetchList(id, "citations", CITATION_PAGES);
        if (list !== null) {
          this.stats.citationListsFetched += 1;
          return list;
        }
      }
      const title = str(cited.title);
      if (!known && title) {
        const matched = await this.matchTitle(title);
        if (matched !== null) {
          const list = await this.fetchList(matched, "citations", CITATION_PAGES);
          if (list !== null) {
            this.stats.citationListsFetched += 1;
            return list;
          }
        }
      }
      return null;
    } catch (exc) {
      if (!(exc instanceof TransientS2Error)) throw exc;
      this.stats.citationListsFailed += 1;
      this.lastListFailed = true;
      this.deps.logger?.warn(`s2 citations: ${exc.message}`);
      return null;
    }
  }

  /**
   * R2-35: the most-cited papers matching `query` (S2 bulk search syntax,
   * e.g. `"low rank adaptation" | LoRA`), published in `yearFrom` or
   * later, citation count descending — up to `limit`. S2's `/citations`
   * lists the NEWEST citing papers first and stops at 10,000, so for a
   * seed with tens of thousands of citers the most-cited descendants
   * (QLoRA for LoRA) are never on it; this ranked search is how they are
   * found (callers verify the citation through {@link lookup}). `null` =
   * S2 could not be reached ({@link lastListFailed} set); `[]` = nothing.
   */
  async searchByCitations(
    query: string,
    opts: { yearFrom?: number | null; limit: number },
  ): Promise<S2EdgePaper[] | null> {
    this.lastListFailed = false;
    const year =
      typeof opts.yearFrom === "number" && Number.isInteger(opts.yearFrom)
        ? `&year=${opts.yearFrom}-`
        : "";
    const url =
      `${S2_GRAPH}/paper/search/bulk?query=${encodeURIComponent(query)}` +
      `&sort=citationCount:desc&fields=${S2_SEARCH_FIELDS}${year}`;
    try {
      const body = await this.getJson(url);
      const data = body === null ? [] : body.data;
      if (!Array.isArray(data)) return [];
      this.stats.rankedSearches += 1;
      return data
        .filter((p): p is S2EdgePaper => p !== null && typeof p === "object")
        .slice(0, Math.max(0, opts.limit));
    } catch (exc) {
      if (!(exc instanceof TransientS2Error)) throw exc;
      this.lastListFailed = true;
      this.deps.logger?.warn(`s2 citations: ranked search: ${exc.message}`);
      return null;
    }
  }

  /**
   * R2-32: the most-cited papers S2 lists for one conference edition
   * (`/paper/search/bulk?venue=…&year=…`, citation count descending, one
   * page of up to 1000) — how a conference lineage ranks the catalog papers
   * of the edition. `null` = S2 could not be reached ({@link lastListFailed}
   * set); `[]` = S2 lists nothing for that venue/year.
   */
  async searchVenue(
    venue: string,
    year: number,
    opts: { limit: number },
  ): Promise<S2EdgePaper[] | null> {
    this.lastListFailed = false;
    const url =
      `${S2_GRAPH}/paper/search/bulk?venue=${encodeURIComponent(venue)}&year=${year}` +
      `&sort=citationCount:desc&fields=${S2_SEARCH_FIELDS}`;
    try {
      const body = await this.getJson(url);
      const data = body === null ? [] : body.data;
      if (!Array.isArray(data)) return [];
      this.stats.rankedSearches += 1;
      return data
        .filter((p): p is S2EdgePaper => p !== null && typeof p === "object")
        .slice(0, Math.max(0, opts.limit));
    } catch (exc) {
      if (!(exc instanceof TransientS2Error)) throw exc;
      this.lastListFailed = true;
      this.deps.logger?.warn(`s2 citations: venue search: ${exc.message}`);
      return null;
    }
  }

  /** The reference list of `citing` from this run's memo or S2, keeping
   * the cache entry in step. `entry` is the fresh cache entry (if any). */
  private async refsFor(
    ck: string,
    citing: PaperLike,
    entry: CitingEntry | undefined,
    live = false,
  ): Promise<{ refs: RawRef[]; entry: CitingEntry } | "not-found" | "failed"> {
    if (entry && entry.s2 === null) return "not-found";
    let refs = this.memo.get(ck);
    const stored = live && this.memoStored.has(ck);
    if (refs === undefined || stored) {
      let got = await this.citingList(ck, citing, live);
      // A read-ahead job took it from the store: ask S2 after all.
      if (live && typeof got !== "string" && got.storedAt !== undefined) {
        got = await this.citingList(ck, citing, live);
      }
      if (got === "failed") {
        // The stored list stays for the pair lookups.
        if (stored) return "failed";
        this.memo.set(ck, null);
        return "failed";
      }
      if (got === "not-found") {
        this.memo.set(ck, null);
        this.entries[ck] = { s2: null, fetched_at: isoZ(this.now()), pairs: {} };
        this.dirty.add(ck);
        return "not-found";
      }
      refs = got.refs;
      this.memo.set(ck, refs);
      if (got.storedAt === undefined) this.memoStored.delete(ck);
      else this.memoStored.add(ck);
      if (!entry || entry.s2 !== got.s2) {
        entry = { s2: got.s2, fetched_at: got.storedAt ?? isoZ(this.now()), pairs: {} };
        this.entries[ck] = entry;
      } else if (got.storedAt !== undefined && got.storedAt < entry.fetched_at) {
        // The entry is as old as its oldest pair.
        entry.fetched_at = got.storedAt;
      }
      entry.n = refs.length;
      this.dirty.add(ck);
    }
    const current = entry ?? this.entries[ck];
    if (refs === null || !current) {
      return current && current.s2 === null ? "not-found" : "failed";
    }
    if (current.s2 === null) return "not-found";
    return { refs, entry: current };
  }

  // -------------------------------------------------------------------------
  // #669: reference-list read-ahead
  // -------------------------------------------------------------------------

  /**
   * #669: the walk will not send an S2 request for the next `ms` (it waits
   * for an arXiv page behind the 15 s pacer, or sleeps out a backoff). The
   * read-ahead sends only inside such windows (see
   * {@link S2_READ_AHEAD_MARGIN_MS} for when it can still delay a walk
   * request by one send).
   */
  noteWalkIdle(ms: number): void {
    if (this.ra === null || !(ms > 0)) return;
    const until = (this.deps.monotonicNow ?? Date.now)() + ms;
    if (until > this.walkIdleUntil) this.walkIdleUntil = until;
    this.wakeIdleWaiters();
  }

  private wakeIdleWaiters(): void {
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const w of waiters) w();
  }

  /** #669: a read-ahead send may start now: it fits the walk's idle window
   * (or the walk is waiting for this very job). */
  private readAheadSendFits(mode: S2Mode): boolean {
    if (mode.job?.urgent) return true;
    const clock = this.deps.monotonicNow ?? Date.now;
    const sendAt = Math.max(
      clock(),
      this.lastRequestAt === null ? Number.NEGATIVE_INFINITY : this.lastRequestAt + this.interval,
    );
    return sendAt + S2_READ_AHEAD_MARGIN_MS <= this.walkIdleUntil;
  }

  /**
   * #669: turn the read-ahead on. Citing papers queued with
   * {@link readAhead} then have their reference lists fetched in the
   * lane's idle time (walk requests always go first; one send at a time;
   * the same pacer), and the walk takes each answer when it first looks the
   * paper up. Every counter, 429 record, breaker step, warning, memo and
   * cache write of a taken answer is applied at that moment, in the order
   * the walk would have caused it, so the walk sees what it would have seen
   * fetching the list itself. Answers never taken change nothing but
   * {@link readAheadStats} (they are not cached).
   */
  startReadAhead(opts: { maxBuffered?: number } = {}): void {
    if (this.ra !== null) return;
    this.ra = {
      jobs: new Map(),
      closed: false,
      running: false,
      seq: 0,
      buffered: 0,
      bufferedEarly: 0,
      earlyStopped: false,
      giveUpPending: false,
      wake: null,
      maxBuffered: opts.maxBuffered ?? S2_READ_AHEAD_MAX_BUFFERED,
      sleepers: new Set(),
    };
  }

  /**
   * #669: queue citing papers whose reference lists the walk will (most
   * likely) ask for, in the order it will ask. `priority` 0 = the pass now
   * running, 1 = a later pass, {@link S2_READ_AHEAD_PRIORITY_EARLY} = the
   * descendants' pairs handed over early (#1037). Skipped: no graph id, already fetched or
   * queued this run, or a cache entry the walk would read instead (a fresh
   * entry — the walk may need no request for it).
   */
  readAhead(citings: readonly PaperLike[], priority = 0): number {
    const ra = this.ra;
    if (ra === null || ra.closed) return 0;
    let queued = 0;
    let raised = false;
    for (const citing of citings) {
      const ck = graphIdOf(citing);
      if (ck === null || this.memo.has(ck)) continue;
      const known = ra.jobs.get(ck);
      if (known !== undefined) {
        // Now wanted sooner (a later pass became the current one).
        if (known.state === "queued" && priority < known.priority) {
          known.priority = priority;
          raised = true;
        }
        continue;
      }
      const entry = this.entries[ck];
      if (entry && this.fresh(entry)) continue;
      if (lookupIdsOf(citing).length === 0 && str(citing.title) === null) continue;
      const early = priority >= S2_READ_AHEAD_PRIORITY_EARLY;
      ra.jobs.set(ck, {
        ck,
        citing,
        signature: citingSignature(citing),
        priority,
        seq: ra.seq++,
        state: "queued",
        ...(early ? { queuedEarly: true } : {}),
      });
      this.readAheadStats.queued += 1;
      if (early) this.readAheadStats.earlyQueued += 1;
      queued += 1;
    }
    // #1037: an early job waiting for its first send re-checks whether it
    // must step back for this pass's job (only an early job can be waiting
    // then: with the switch off this never runs).
    if (
      (queued > 0 || raised) &&
      priority < S2_READ_AHEAD_PRIORITY_EARLY &&
      this.earlyJobWaiting()
    ) {
      this.wakeIdleWaiters();
    }
    if (queued > 0) this.kickReadAhead();
    return queued;
  }

  /**
   * #1152: fetch the reference lists of `citings` now, one after the other,
   * while the walk works on the earlier ones (the seeds stage: between these
   * lists the walk sends nothing to S2, and it asks for every one of them in
   * this order). Same lane, spacing and bookkeeping as {@link readAhead}; the
   * jobs are `urgent` from the start because there is no walk request an idle
   * window would have to protect. None starts while the walk fetches a list
   * itself (after a give-up), so S2 sees the serial run's order. `onAnswer(i,
   * refs)` hears each answer when it arrives, and `null` at once for a paper
   * the walk asks nothing for.
   */
  readAheadNow(
    citings: readonly PaperLike[],
    onAnswer: (index: number, refs: readonly RawRef[] | null) => void,
  ): number {
    const ra = this.ra;
    if (ra === null || ra.closed) return 0;
    let queued = 0;
    citings.forEach((citing, index) => {
      const ck = graphIdOf(citing);
      // A fresh entry is no reason to skip (unlike `readAhead`): it holds
      // pairs, and the walk wants the whole list — unless S2 lacks the paper.
      const entry = ck === null ? undefined : this.entries[ck];
      // #1161: a list from the store has no abstracts: the walk asks S2 for it.
      if (
        ck === null ||
        (this.memo.has(ck) && !this.memoStored.has(ck)) ||
        (entry && entry.s2 === null && this.fresh(entry)) ||
        (lookupIdsOf(citing).length === 0 && str(citing.title) === null)
      ) {
        onAnswer(index, (ck === null ? null : this.memo.get(ck)) ?? null);
        return;
      }
      if (ra.jobs.has(ck)) return;
      ra.jobs.set(ck, {
        ck,
        citing,
        signature: citingSignature(citing),
        priority: 0,
        seq: ra.seq++,
        state: "queued",
        urgent: true,
        onAnswer: (refs) => onAnswer(index, refs),
      });
      this.readAheadStats.queued += 1;
      queued += 1;
    });
    if (queued > 0) this.kickReadAhead();
    return queued;
  }

  /** #669: stop the read-ahead; answers not taken by now are wasted. */
  closeReadAhead(): void {
    const ra = this.ra;
    if (ra === null || ra.closed) return;
    ra.closed = true;
    for (const job of ra.jobs.values()) {
      if (job.state === "queued") {
        this.readAheadStats.dropped += 1;
      } else if (job.state === "done" && job.value) {
        this.readAheadStats.wasted += 1;
        this.wasteReadAhead(job.value.mode);
      }
      // A running job stops before its next send and counts itself.
    }
    ra.jobs.clear();
    this.wakeIdleWaiters();
    this.wakeReadAheadSleepers();
    this.kickReadAhead();
  }

  /** #669: requests / 429s of a read-ahead answer that will never be used. */
  private wasteReadAhead(mode: S2Mode): void {
    this.readAheadStats.wastedRequests += mode.requests ?? 0;
    this.readAheadStats.wasted429 += mode.rateLimited ?? 0;
  }

  /** #669: end every read-ahead backoff sleep now (close, breaker open). */
  private wakeReadAheadSleepers(): void {
    const ra = this.ra;
    if (ra === null) return;
    for (const done of [...ra.sleepers]) done();
  }

  /**
   * #669: a read-ahead backoff sleep that {@link closeReadAhead} (or the
   * breaker opening) ends at once. Its own timer, cleared on wake-up and
   * `unref`ed, so a job sleeping after close never keeps the process
   * alive; the injected `sleep` (which cannot be cancelled) stays the
   * walk's.
   */
  private readAheadSleep(ms: number, job: ReadAheadJob | null = null): Promise<void> {
    const ra = this.ra;
    if (ra === null || this.readAheadMustAbort()) return Promise.resolve();
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        ra.sleepers.delete(done);
        if (job !== null && job.sleepTimer === handle) job.sleepTimer = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      const handle = timer as { ref?: () => unknown; unref?: () => unknown };
      // Unref'd only while no walk waits for this job: an urgent job's
      // sleep is the walk's wait and must keep the process alive.
      if (job?.urgent !== true) handle.unref?.();
      if (job !== null) job.sleepTimer = handle;
      ra.sleepers.add(done);
    });
  }

  /** #669: one log line, `null` when the read-ahead never ran. */
  readAheadSummary(): string | null {
    if (this.ra === null) return null;
    const s = this.readAheadStats;
    const line =
      `s2 read-ahead: queued=${s.queued} used=${s.used} wasted=${s.wasted} preempted=${s.preempted} ` +
      `aborted=${s.aborted} dropped=${s.dropped} requests=${s.requests} ` +
      `wasted_requests=${s.wastedRequests} read_ahead_429=${s.wasted429}`;
    // #1037: only when early jobs were queued (the line is unchanged otherwise).
    return s.earlyQueued > 0
      ? `${line} early_queued=${s.earlyQueued} early_used=${s.earlyUsed}`
      : line;
  }

  private kickReadAhead(): void {
    const ra = this.ra;
    if (ra === null) return;
    const wake = ra.wake;
    ra.wake = null;
    wake?.();
    if (!ra.running && !ra.closed) {
      ra.running = true;
      void this.readAheadLoop().finally(() => {
        if (this.ra !== null) this.ra.running = false;
      });
    }
  }

  /** #669: the read-ahead may start `job` (S2 healthy, no give-up waiting
   * to be taken, room in the buffer: a later pass's job only while at most
   * `maxBuffered` answers wait, the current pass's up to twice that).
   * #1037: an early job counts only the early buffer (at most `maxBuffered`
   * early answers wait) and never starts after an early give-up. */
  private readAheadMayStart(job: ReadAheadJob): boolean {
    const ra = this.ra;
    if (ra === null || ra.closed || ra.giveUpPending) return false;
    if (this.breakerOpenUntil !== null || this.consecutiveGiveUps !== 0) return false;
    // #1152: the walk is between two requests of its own list: not now.
    if (job.onAnswer !== undefined && this.walkFetching) return false;
    if (job.priority >= S2_READ_AHEAD_PRIORITY_EARLY) {
      return !ra.earlyStopped && ra.bufferedEarly < ra.maxBuffered;
    }
    return ra.buffered < (job.priority === 0 ? 2 * ra.maxBuffered : ra.maxBuffered);
  }

  /** #669: the read-ahead is on (started; also after close). */
  get readAheadActive(): boolean {
    return this.ra !== null;
  }

  /** #1037: an early job is running (started at the early priority). */
  private earlyJobWaiting(): boolean {
    const ra = this.ra;
    if (ra === null) return false;
    for (const job of ra.jobs.values())
      if (job.state === "running" && job.startedEarly) return true;
    return false;
  }

  /** #1037: an early job that has sent nothing yet steps back for a job of
   * the running passes (priority 0/1) that may start now. Never once it
   * sent (its answer then costs requests) or while the walk waits for it. */
  private readAheadMustYield(mode: S2Mode): boolean {
    const job = mode.job;
    if (job?.startedEarly !== true || job.urgent === true || (mode.requests ?? 0) > 0) return false;
    const next = this.nextReadAheadJob();
    return (
      next !== null && next.priority < S2_READ_AHEAD_PRIORITY_EARLY && this.readAheadMayStart(next)
    );
  }

  /** #669: a running read-ahead job stops before its next send. */
  private readAheadMustAbort(): boolean {
    return this.ra === null || this.ra.closed || this.breakerOpenUntil !== null;
  }

  private nextReadAheadJob(): ReadAheadJob | null {
    const ra = this.ra;
    if (ra === null) return null;
    let best: ReadAheadJob | null = null;
    for (const job of ra.jobs.values()) {
      if (job.state !== "queued") continue;
      if (
        best === null ||
        job.priority < best.priority ||
        (job.priority === best.priority && job.seq < best.seq)
      ) {
        best = job;
      }
    }
    return best;
  }

  /** #669: one job at a time; sleeps (no timer) until kicked. */
  private async readAheadLoop(): Promise<void> {
    const ra = this.ra;
    if (ra === null) return;
    while (!ra.closed) {
      const next = this.nextReadAheadJob();
      const job = next !== null && this.readAheadMayStart(next) ? next : null;
      if (job === null) {
        // Woken by a new job, a taken answer, a walk request or close.
        await new Promise<void>((resolve) => {
          ra.wake = resolve;
        });
        continue;
      }
      job.state = "running";
      if (job.priority >= S2_READ_AHEAD_PRIORITY_EARLY) job.startedEarly = true;
      const effects: Array<() => void> = [];
      const mode: S2Mode = { effect: (fx) => effects.push(fx), readAhead: true, job };
      job.result = (async () => {
        let value: ReadAheadValue = null;
        try {
          // #1161: the seeds stage wants the whole list, abstracts included:
          // such a job never reads the store.
          const got = await this.fetchCiting(job.citing, mode, job.onAnswer !== undefined);
          value = { got, effects, mode };
        } catch (exc) {
          // #1037: stepped back before its first send: queued again as it
          // was (nothing sent, nothing recorded). Not when the walk began
          // to wait for it meanwhile: then it ends below like an abort.
          if (exc instanceof ReadAheadYield && job.urgent !== true && !ra.closed) {
            job.state = "queued";
            job.startedEarly = false;
            job.sleepTimer = null;
            job.result = undefined;
            return null;
          }
          // ReadAheadAbort, or anything unexpected: the walk fetches it
          // itself and meets the same error there.
          value = null;
        }
        // Book-keeping before any awaiter (the loop or the walk) resumes.
        this.readAheadStats.requests += mode.requests ?? 0;
        job.state = "done";
        if (value !== null && job.startedEarly === true && mode.gaveUp === true) {
          // #1037: an early job gave up. Its answer is dropped (the walk asks
          // for the paper itself, as without read-ahead) and no further early
          // job starts: a give-up held until the descendants pass takes it
          // would stop every read-ahead job of the ancestors walk meanwhile.
          ra.earlyStopped = true;
          value = null;
        }
        job.value = value;
        if (value === null) {
          // Stopped mid-retry (breaker, close): what it sent is wasted.
          this.readAheadStats.aborted += 1;
          this.wasteReadAhead(mode);
        } else if (ra.closed && ra.jobs.get(job.ck) !== job) {
          // Closed while running: never taken.
          this.readAheadStats.wasted += 1;
          this.wasteReadAhead(mode);
        } else if (job.startedEarly === true) {
          ra.bufferedEarly += 1;
        } else {
          ra.buffered += 1;
          if (mode.gaveUp) ra.giveUpPending = true;
        }
        if (value !== null && job.onAnswer !== undefined && !ra.closed) {
          try {
            job.onAnswer(typeof value.got === "string" ? null : value.got.refs);
          } catch {
            // Best effort: the walk does the work itself.
          }
        }
        return value;
      })();
      await job.result;
    }
  }

  /** #669: the reference list for the walk — the read-ahead's answer
   * (its recorded effects applied now) or the walk's own fetch. */
  private async citingList(ck: string, citing: PaperLike, live = false): Promise<CitingFetch> {
    const ra = this.ra;
    const job = ra?.jobs.get(ck);
    if (ra && job) {
      if (job.state === "queued") {
        ra.jobs.delete(ck);
        this.readAheadStats.preempted += 1;
      } else {
        job.urgent = true;
        // The walk now waits for this job: a backoff sleep it is in must
        // hold the event loop open (it was unref'd while nobody waited).
        job.sleepTimer?.ref?.();
        this.wakeIdleWaiters();
        const done = (await job.result) ?? null;
        ra.jobs.delete(ck);
        if (done !== null) {
          if (job.startedEarly === true) ra.bufferedEarly -= 1;
          else ra.buffered -= 1;
          if (done.mode.gaveUp && job.startedEarly !== true) ra.giveUpPending = false;
          // The walk would send its own requests when the paper differs
          // (other ids or title) or when the breaker has a say (open or
          // due for its probe): then it must, and this answer is dropped.
          // A give-up answer is used like any other (its give-up step is
          // applied now): dropping it and letting the walk retry the list
          // was measured slower than the serial run (#676 review).
          if (job.signature === citingSignature(citing) && this.breakerOpenUntil === null) {
            for (const fx of done.effects) fx();
            this.readAheadStats.used += 1;
            if (job.queuedEarly === true) this.readAheadStats.earlyUsed += 1;
            this.kickReadAhead();
            return done.got;
          }
          this.readAheadStats.wasted += 1;
          this.wasteReadAhead(done.mode);
        }
      }
      this.kickReadAhead();
    }
    this.walkFetching = true;
    try {
      return await this.fetchCiting(citing, LIVE, live);
    } finally {
      this.walkFetching = false;
      // A walk request may have reset (or raised) the give-up count.
      this.kickReadAhead();
    }
  }

  /**
   * #1161: `citing`'s list straight from S2 for the night-time filler, with
   * how S2 answered (no cache, no store). "failed" = S2 could not be reached.
   */
  async fetchForStore(
    citing: PaperLike,
  ): Promise<{ got: { s2: string; refs: RawRef[] } | null; trace: S2FetchTrace } | "failed"> {
    const trace: S2FetchTrace = { missing: [], title: null, partial: false };
    const got = await this.fetchCiting(citing, { ...LIVE, trace }, true);
    if (got === "failed") return "failed";
    return { got: got === "not-found" ? null : got, trace };
  }

  /** Fetch the full reference list of `citing`: from the store (#1161,
   * unless `live`), else from S2. */
  private async fetchCiting(
    citing: PaperLike,
    mode: S2Mode = LIVE,
    live = false,
  ): Promise<CitingFetch> {
    if (!live && this.deps.refStore) {
      const stored = await this.deps.refStore.answer(citing);
      if (stored !== null) return { s2: stored.s2, refs: stored.refs, storedAt: stored.fetchedAt };
    }
    const ids = lookupIdsOf(citing);
    try {
      for (const id of ids) {
        const refs = await this.fetchList(id, "references", MAX_PAGES, mode);
        if (refs === null) mode.trace?.missing.push(id);
        if (refs !== null) {
          mode.effect(() => {
            this.stats.citingFetched += 1;
          });
          return { s2: id, refs };
        }
      }
      const title = str(citing.title);
      if (title) {
        const matched = await this.matchTitle(title, mode);
        if (matched !== null) {
          const refs = await this.fetchList(matched, "references", MAX_PAGES, mode);
          if (refs !== null) {
            if (mode.trace) mode.trace.title = title;
            mode.effect(() => {
              this.stats.citingFetched += 1;
            });
            return { s2: matched, refs };
          }
        }
      }
      mode.effect(() => {
        this.stats.citingNotInS2 += 1;
      });
      return "not-found";
    } catch (exc) {
      if (!(exc instanceof TransientS2Error)) throw exc;
      mode.effect(() => {
        this.stats.citingFailed += 1;
        this.deps.logger?.warn(`s2 citations: ${exc.message}`);
      });
      return "failed";
    }
  }

  /** Up to `maxPages` pages of `/paper/{id}/{kind}`; null when S2 has no
   * such paper. */
  private async fetchList(
    id: string,
    kind: "references" | "citations",
    maxPages: number,
    mode: S2Mode = LIVE,
  ): Promise<RawRef[] | null> {
    const out: RawRef[] = [];
    let offset = 0;
    for (let page = 0; page < maxPages; page++) {
      const url =
        `${S2_GRAPH}/paper/${encodeURI(id)}/${kind}` +
        `?fields=${S2_REFERENCE_FIELDS}&limit=${PAGE_LIMIT}&offset=${offset}`;
      const body = await this.getJson(url, mode);
      if (body === null) {
        if (page === 0) return null;
        if (mode.trace) mode.trace.partial = true;
        return out;
      }
      const data = body.data;
      if (Array.isArray(data)) {
        for (const r of data) if (r && typeof r === "object") out.push(r as RawRef);
      }
      const next = body.next;
      if (typeof next !== "number" || next <= offset) break;
      offset = next;
    }
    return out;
  }

  private async matchTitle(title: string, mode: S2Mode = LIVE): Promise<string | null> {
    const url = `${S2_GRAPH}/paper/search/match?query=${encodeURIComponent(title)}&fields=paperId,title`;
    const body = await this.getJson(url, mode);
    const data = body === null ? null : body.data;
    const first = Array.isArray(data)
      ? (data[0] as Record<string, unknown> | undefined)
      : undefined;
    if (!first) return null;
    const pid = str(first.paperId);
    return pid && normTitle(first.title) === normTitle(title) ? pid : null;
  }

  /** Waits until the next S2 request may go out (1 request/s key limit,
   * `interval`). Public so other S2 callers (#560 abstract fallback) share
   * this one pacer instead of racing it. */
  async pace(): Promise<void> {
    await this.paceOnLane();
  }

  /** {@link pace}, resolving to the real ms since the previous send on this
   * pacer (`null` for the first). For the #560 abstract fallback's own #612
   * 429 telemetry; the wait is exactly that of {@link pace}. */
  async paceWithGap(): Promise<number | null> {
    return this.paceOnLane();
  }

  /** #669: the pacer wait of an outside caller, taken on the lane (walk
   * priority), so it is never computed concurrently with a read-ahead send. */
  private async paceOnLane(): Promise<number | null> {
    const release = await this.lane.acquire(LANE_WALK);
    try {
      return await this.paceGap();
    } finally {
      release();
    }
  }

  /** {@link pace}, resolving to the real ms since the previous send on this
   * pacer, read after the wait (`null` for the first send), so concurrent
   * callers that slipped through show a short gap (#612 telemetry). */
  private async paceGap(mode: S2Mode = LIVE): Promise<number | null> {
    const clock = this.deps.monotonicNow ?? Date.now;
    if (this.lastRequestAt !== null) {
      const wait = this.lastRequestAt + this.interval - clock();
      if (wait > 0) {
        // #669: the read-ahead's waits are shown apart (`read_ahead_s`).
        if (mode.readAhead) this.readAheadTimeMs += wait;
        else this.time.paceWaitMs += wait;
        await this.deps.sleep(wait);
        // Closed (or the breaker opened) during the wait: no send, and the
        // pacer slot stays the walk's.
        if (mode.readAhead && this.readAheadMustAbort()) throw new ReadAheadAbort();
      }
    }
    if (this.gate !== null) {
      // #742: the global slot (every run on the key). The request's 30 s
      // timeout starts after this wait (fetchImpl is called afterwards).
      const t0 = clock();
      await this.gate.acquire("s2");
      const waited = Math.max(0, clock() - t0);
      if (mode.readAhead) this.readAheadTimeMs += waited;
      else this.time.paceWaitMs += waited;
      if (mode.readAhead && this.readAheadMustAbort()) throw new ReadAheadAbort();
    }
    const at = clock();
    const gap = this.lastRequestAt === null ? null : at - this.lastRequestAt;
    this.lastRequestAt = at;
    return gap;
  }

  /** #612: record one 429 (header presence/seconds and the gap before it). */
  private note429(resp: HttpResponseLike, gapMs: number | null): void {
    recordRateLimited(this.rateLimitTelemetry, resp, gapMs, this.now().getTime());
  }

  /** #612: one summary line, e.g. `s2 429 telemetry: count=34
   * retry_after_present=0 retry_after_max_s=- gap_before_429_ms_min/median=1250/1251`.
   * Numbers only (no header value, URL or key). */
  rateLimitTelemetryLine(): string {
    const line = `s2 429 telemetry: ${rateLimitTelemetryFields(this.rateLimitTelemetry)}`;
    // #669: 429s to read-ahead requests whose answers were never used (the
    // fields above are the walk's, as in a serial run).
    if (this.ra === null) return line;
    return `${line} read_ahead_429=${this.readAheadStats.wasted429}`;
  }

  /** GET with pacing and 429/5xx backoff. `null` = 404/400 (no such
   * paper). @throws TransientS2Error when every attempt failed.
   *
   * #669: every change to shared state (counters, 429 telemetry, the
   * breaker, warnings) goes through `mode.effect`, which applies it now
   * (the walk) or records it for when the walk takes the answer (the
   * read-ahead), so the walk sees the same sequence either way. */
  private async getJson(url: string, mode: S2Mode = LIVE): Promise<Record<string, unknown> | null> {
    if (mode.readAhead || this.ra === null) return this.getJsonOnce(url, mode);
    try {
      return await this.getJsonOnce(url, mode);
    } finally {
      // #669: a walk answer may have reset the give-up count.
      this.kickReadAhead();
    }
  }

  private async getJsonOnce(url: string, mode: S2Mode): Promise<Record<string, unknown> | null> {
    const headers: Record<string, string> = { "User-Agent": "PaperPilot/0.1 (theme lineage)" };
    if (this.deps.apiKey) headers["x-api-key"] = this.deps.apiKey;
    let lastStatus = "no response";
    const clock = this.deps.monotonicNow ?? Date.now;
    if (mode.readAhead) {
      // The read-ahead never probes or waits out the breaker: the walk does.
      if (this.readAheadMustAbort()) throw new ReadAheadAbort();
    } else if (this.breakerOpenUntil !== null) {
      if (clock() < this.breakerOpenUntil) {
        this.breaker.refused += 1;
        throw new TransientS2Error(`S2 breaker open (cooling down after repeated 429): ${url}`);
      }
      // Half-open: this request probes; one more give-up re-opens at once.
      this.breakerOpenUntil = null;
      this.consecutiveGiveUps = S2_BREAKER_GIVE_UPS - 1;
    }
    const keyed = Boolean(this.deps.apiKey);
    const max429 = keyed && !ATTEMPTS_OVERRIDDEN ? S2_KEYED_MAX_ATTEMPTS : MAX_ATTEMPTS;
    let n429 = 0;
    let nOther = 0;
    let made = 0;
    while (n429 < max429 && nOther < MAX_ATTEMPTS && (keyed || n429 + nOther < MAX_ATTEMPTS)) {
      if (made > 0) {
        mode.effect(() => {
          this.stats.retries += 1;
        });
      }
      made += 1;
      const got = await this.attempt(url, headers, mode);
      if (got.kind === "network") {
        lastStatus = `network error ${String(got.error)}`;
        const wait = Math.min(BACKOFF_BASE_MS * 2 ** (keyed ? nOther : made - 1), BACKOFF_MAX_MS);
        await this.backoff(wait, mode, false);
        nOther += 1;
        continue;
      }
      if (got.kind === "body") {
        mode.effect(() => {
          this.consecutiveGiveUps = 0;
        });
        return got.body;
      }
      if (got.kind === "malformed") {
        lastStatus = "malformed body";
        nOther += 1;
        continue;
      }
      if (got.kind === "none") {
        mode.effect(() => {
          this.consecutiveGiveUps = 0;
        });
        return null;
      }
      const resp = got.resp;
      if (resp.status === 429 || resp.status >= 500) {
        if (resp.status === 429) {
          const gapMs = got.gapMs;
          if (mode.readAhead) mode.rateLimited = (mode.rateLimited ?? 0) + 1;
          mode.effect(() => {
            this.stats.rateLimited += 1;
            this.note429(resp, gapMs);
          });
        }
        lastStatus = String(resp.status);
        const hint = resp.status === 429 ? rateLimitHintMs(resp.headers) : null;
        let backoff: number;
        if (keyed && resp.status === 429) {
          backoff = Math.min(S2_KEYED_429_BACKOFF_BASE_MS * 2 ** n429, S2_KEYED_429_BACKOFF_MAX_MS);
          n429 += 1;
        } else {
          backoff = Math.min(BACKOFF_BASE_MS * 2 ** (keyed ? nOther : made - 1), BACKOFF_MAX_MS);
          if (resp.status === 429) n429 += 1;
          else nOther += 1;
        }
        const wait = Math.min(Math.max(hint ?? 0, backoff), BACKOFF_MAX_MS * 2);
        await this.backoff(wait, mode, resp.status === 429);
        continue;
      }
      if (resp.status === 403) {
        mode.effect(() => {
          this.stats.forbidden += 1;
        });
      }
      throw new TransientS2Error(`S2 answered ${resp.status} for ${url}`);
    }
    if (mode.readAhead) mode.gaveUp = true;
    mode.effect(() => {
      this.consecutiveGiveUps += 1;
      if (this.consecutiveGiveUps >= S2_BREAKER_GIVE_UPS) {
        this.breakerOpenUntil = clock() + S2_BREAKER_COOLDOWN_MS;
        this.breaker.trips += 1;
        // #669: a read-ahead job in backoff or waiting for a window stops
        // now (it may not send while the breaker is open).
        this.wakeReadAheadSleepers();
        this.wakeIdleWaiters();
        this.deps.logger?.warn?.(
          `s2 citations: breaker opened after ${this.consecutiveGiveUps} consecutive give-ups; ` +
            `S2 requests fail fast for ${S2_BREAKER_COOLDOWN_MS / 60000} min`,
        );
      }
    });
    throw new TransientS2Error(`S2 gave up after ${made} attempts (${lastStatus}): ${url}`);
  }

  /** A backoff sleep after a 429 / 5xx / network error (outside the lane).
   * The walk tells the read-ahead it is idle and sleeps with the injected
   * `sleep` (#668 counts it); a read-ahead job sleeps on its own abortable
   * timer and counts the time as `read_ahead_s` (#669). */
  private async backoff(wait: number, mode: S2Mode, is429: boolean): Promise<void> {
    if (mode.readAhead) {
      const clock = this.deps.monotonicNow ?? Date.now;
      const start = clock();
      await this.readAheadSleep(wait, mode.job ?? null);
      this.readAheadTimeMs += clock() - start;
      return;
    }
    this.noteWalkIdle(wait);
    if (is429) this.time.backoff429Ms += wait;
    else this.time.backoffOtherMs += wait;
    await this.deps.sleep(wait);
  }

  /** #669: one send on the lane — pacer gap, request, body — then the lane
   * is free again (backoff sleeps are the caller's, outside the lane). */
  private async attempt(
    url: string,
    headers: Record<string, string>,
    mode: S2Mode,
  ): Promise<Attempt> {
    let release = await this.lane.acquire(mode.readAhead ? LANE_READ_AHEAD : LANE_WALK);
    while (mode.readAhead && !this.readAheadMustAbort()) {
      // #1037: an early job steps back (before its first send) for a job
      // of the running passes.
      if (this.readAheadMustYield(mode)) {
        release();
        throw new ReadAheadYield();
      }
      if (this.readAheadSendFits(mode)) break;
      // Not inside an idle window of the walk: wait for the next one.
      release();
      await new Promise<void>((resolve) => this.idleWaiters.push(resolve));
      release = await this.lane.acquire(LANE_READ_AHEAD);
    }
    try {
      if (mode.readAhead && this.readAheadMustAbort()) throw new ReadAheadAbort();
      const gapMs = await this.paceGap(mode);
      mode.effect(() => {
        this.stats.requests += 1;
      });
      if (mode.readAhead) mode.requests = (mode.requests ?? 0) + 1;
      const clock = this.deps.monotonicNow ?? Date.now;
      const sentAt = clock();
      // #668: send to response headers; the read-ahead's apart (#669).
      const httpDone = (): void => {
        if (mode.readAhead) this.readAheadTimeMs += clock() - sentAt;
        else this.time.httpMs += clock() - sentAt;
      };
      let resp: HttpResponseLike;
      try {
        resp = await this.deps.fetchImpl(url, { method: "GET", headers, timeoutMs: 30_000 });
      } catch (exc) {
        httpDone();
        return { kind: "network", error: exc };
      }
      httpDone();
      if (resp.status === 200) {
        try {
          const body = await resp.json();
          if (body && typeof body === "object" && !Array.isArray(body)) {
            return { kind: "body", body: body as Record<string, unknown> };
          }
        } catch {
          // malformed body: retry
        }
        return { kind: "malformed" };
      }
      if (resp.status === 404 || resp.status === 400) return { kind: "none" };
      return { kind: "status", resp, gapMs };
    } finally {
      release();
    }
  }

  /** Merge this run's entries into the file on disk (another theme's run
   * may have written meanwhile), drop expired entries, write atomically.
   * No-op without a cache path or when the directory does not exist. */
  flush(): number {
    if (this.cachePath === null || this.dirty.size === 0) return 0;
    if (!existsSync(dirname(this.cachePath))) return 0;
    const onDisk = readS2ReferencesCache(this.cachePath);
    for (const k of this.dirty) {
      const mine = this.entries[k] as CitingEntry;
      const theirs = onDisk[k];
      if (theirs && theirs.s2 === mine.s2 && this.fresh(theirs)) {
        const ax = mine.ax !== undefined ? mine.ax : theirs.ax;
        const n = mine.n !== undefined ? mine.n : theirs.n;
        onDisk[k] = {
          s2: mine.s2,
          fetched_at: theirs.fetched_at < mine.fetched_at ? theirs.fetched_at : mine.fetched_at,
          pairs: { ...theirs.pairs, ...mine.pairs },
          ...(ax !== undefined ? { ax } : {}),
          ...(n !== undefined ? { n } : {}),
        };
      } else {
        onDisk[k] = mine;
      }
    }
    for (const [k, e] of Object.entries(onDisk)) if (!this.fresh(e)) delete onDisk[k];
    atomicWriteText(this.cachePath, serializeS2ReferencesCache(onDisk));
    const written = this.dirty.size;
    this.dirty.clear();
    return written;
  }

  summary(): string {
    const s = this.stats;
    return (
      `s2 citations summary: lookups=${s.lookups} (cache hits ${s.cacheHits}), ` +
      `pairs found=${s.pairsFound} missing=${s.pairsMissing}, context refreshes=${s.contextRefreshes}, ` +
      `citing fetched=${s.citingFetched} ` +
      `not-in-s2=${s.citingNotInS2} failed=${s.citingFailed}, requests=${s.requests} ` +
      `429=${s.rateLimited} forbidden=${s.forbidden} retries=${s.retries}, breaker trips=${this.breaker.trips} refused=${this.breaker.refused}, ` +
      `key=${this.deps.apiKey ? "yes" : "no"}`
    );
  }

  /** #668: one log line, e.g. `s2 time: requests=101 pace_wait_s=40.2
   * backoff_429_s=160.0 backoff_other_s=0.0 http_s=45.1`. */
  timeLine(): string {
    const line = `s2 time: requests=${this.stats.requests} ${s2TimeFields(this.time)}`;
    // #669: the read-ahead's own time (beside the walk, not in the fields
    // above); `requests` stays the walk's count, as in a serial run.
    if (this.ra === null) return line;
    return `${line} read_ahead_s=${(Math.round(this.readAheadTimeMs / 100) / 10).toFixed(1)}`;
  }

  /** #564: one GitHub `::warning::` line when S2 answered 403 at least
   * once (key invalid/revoked, or S2 blocking this runner for a while), so
   * a build that fails the evidence gate shows its cause in one line.
   * `null` when there was no 403. */
  forbiddenWarning(): string | null {
    const n = this.stats.forbidden;
    if (n === 0) return null;
    return (
      `::warning::s2 citations: S2 answered 403 to ${n} of ${this.stats.requests} request(s) ` +
      `(key=${this.deps.apiKey ? "yes" : "no"}) — the API key is invalid or S2 is blocking this runner for now; ` +
      `those pairs count as unreachable (403: キーが無効か一時遮断)`
    );
  }
}
