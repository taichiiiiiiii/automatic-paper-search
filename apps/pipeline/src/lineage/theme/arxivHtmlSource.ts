/**
 * R2-28 (design 41, research 47 §2.1): fetch + cache side of the arXiv
 * HTML citation-context source (`./arxivHtml.ts` parses).
 *
 * Used only for pairs whose Semantic Scholar contexts are empty or missing
 * (`./s2Relations.ts::deriveS2Relation`), and only when enabled
 * (`PAPERPILOT_ARXIV_HTML=on`, default off; see `cli.ts`).
 *
 * Politeness (arXiv robots.txt: `Allow: /html`, `Crawl-delay: 15`;
 * `/e-print` and `/src` are disallowed and never requested):
 *  - one request at a time, >= {@link ARXIV_CRAWL_DELAY_MS} between the
 *    starts of two requests — across every source in the process when
 *    they share an {@link ArxivPacer} (#605; the CLIs pass
 *    `processArxivPacer()`);
 *  - at most `maxFetches` pages per run (default
 *    {@link DEFAULT_MAX_FETCHES}: 40 x 15 s = 10 min of a 120-min theme job);
 *  - a 429 / 403 / 5xx stops fetching for the rest of the run (nothing is
 *    retried in a loop); the pair falls back to its S2-only result.
 *
 * #605 seed prefetch ({@link ArxivHtmlContextSource.prefetch}): pages the
 * BFS is about to ask for can be requested early, in otherwise idle pacer
 * slots (demand requests always go first). A prefetched response is only
 * a buffered HTTP answer: the budget, the #527 reservation, the run's
 * memo / cache entries and the 429 stop are applied when the demand path
 * asks for the page, exactly as if it had requested it then. So the
 * classification sees the same page in the same state and the lineage is
 * unchanged; an unused prefetch costs one paced request and nothing else.
 *
 * Cache `data/state/lineage-cache/arxiv_html_contexts.json` (one line per
 * citing paper; only the pairs that were asked are stored, never the HTML):
 *
 *   { "schema_version": "arxiv-html-contexts-v1",
 *     "entries": {
 *       "<arXiv id, no version>": {
 *         "v": "v3" | null,               // rendered version, when stated
 *         "fetched_at": "2026-10-11T00:00:00Z",
 *         "ok": true | false,             // false = arXiv has no HTML (404)
 *         "pairs": { "<cited graph id>": {"b": "bib.bib30" | null, "c": [contexts]} } } } }
 *
 * `b: null` = no bib entry matched the cited paper. A pair the entry does
 * not hold refetches the page (within the run budget; the page is parsed
 * once per run). Entries expire after {@link HTML_TTL_DAYS} days
 * ({@link NO_HTML_TTL_DAYS} for "no HTML").
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { HeadersLike } from "../../collect/http/requestWithRetry.js";
import { atomicWriteText } from "../../collect/state/atomic.js";
import { type CitedRef, matchBibEntry, type ParsedArxivHtml, parseArxivHtml } from "./arxivHtml.js";
import {
  ARXIV_CRAWL_DELAY_MS,
  ArxivPacer,
  type ArxivTicket,
  PRIORITY_DEMAND,
  PRIORITY_PREFETCH,
} from "./arxivPacer.js";
import { graphIdOf, identifiersOf } from "./s2Citations.js";

export const ARXIV_HTML_SCHEMA = "arxiv-html-contexts-v1";
export const ARXIV_HTML_FILENAME = "arxiv_html_contexts.json";
export { ARXIV_CRAWL_DELAY_MS };
export const DEFAULT_MAX_FETCHES = 40;
export const HTML_TTL_DAYS = 180;
export const NO_HTML_TTL_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const ARXIV_HTML_BASE = "https://arxiv.org/html/";

export interface TextResponseLike {
  status: number;
  headers?: HeadersLike;
  text(): Promise<string>;
}

export type FetchTextLike = (
  url: string,
  init: { method: string; headers?: Record<string, string>; timeoutMs: number },
) => Promise<TextResponseLike>;

export interface ArxivHtmlDeps {
  fetchText: FetchTextLike;
  sleep: (ms: number) => Promise<void>;
  now?: () => Date;
  monotonicNow?: () => number;
  /** Contact e-mail for the User-Agent (arXiv asks bots to identify). */
  contact?: string | null;
  crawlDelayMs?: number;
  maxFetches?: number;
  /**
   * #527: citing papers whose arXiv HTML backed a strong edge in the
   * previously published lineage. Their fetches are reserved first: other
   * papers may not use the last `n` of the budget while `n` of these are
   * still unfetched (`n` is capped at half the budget), so a rebuild cannot lose them to first-come ordering.
   */
  priorityIds?: ReadonlySet<string>;
  /**
   * #605: the pacer shared by every arxiv.org caller of the process
   * (`processArxivPacer()`). Omitted = a private pacer built from
   * `sleep` / `monotonicNow` / `crawlDelayMs` (library callers, tests).
   */
  pacer?: ArxivPacer | null;
  /** #669: told how long the demand path is about to wait for the pacer
   * (the S2 read-ahead uses that time). Must not change anything. */
  onDemandWait?: ((ms: number) => void) | null;
  /** `info` (optional) gets one line per arxiv.org request (#605: the
   * Actions log timestamps give the per-request timeline). */
  logger?: { warn: (msg: string) => void; info?: (msg: string) => void };
}

/** #1152: one arxiv.org request's times on `monotonicNow` (timing only). */
export interface ArxivRequestTimes {
  why: "demand" | "prefetch";
  queuedAt: number;
  /** When it held the pacer's slot (`null` = never: dropped while queued). */
  reservedAt: number | null;
  sentAt: number | null;
  finishedAt: number | null;
  /** HTTP status; `null` = not sent or no answer. */
  status: number | null;
  /** The walk read its answer. */
  used: boolean;
}

/** One arxiv.org answer as the demand path consumes it. */
type RawFetch =
  | { kind: "response"; status: number; html: string }
  | { kind: "error"; error: unknown };

export interface StoredHtmlPair {
  b: string | null;
  c: string[];
}

export interface HtmlEntry {
  v: string | null;
  fetched_at: string;
  ok: boolean;
  pairs: Record<string, StoredHtmlPair>;
}

export type HtmlContextResult =
  | { kind: "contexts"; contexts: string[]; arxiv: string; version: string | null; bib: string }
  | {
      kind: "none";
      reason: "no-html" | "no-bib-match" | "no-sentence" | "budget" | "blocked" | "fetch-failed";
    };

export interface ArxivHtmlStats {
  lookups: number;
  cacheHits: number;
  fetches: number;
  noHtml: number;
  failed: number;
  budgetSkips: number;
  blocked: boolean;
  matched: number;
  withContexts: number;
  /** Pairs whose HTML contexts produced a strong claim used on the edge. */
  strongEdges: number;
  /** #605: pages requested ahead of demand, and how many the run used. */
  prefetched: number;
  prefetchUsed: number;
}

const ARXIV_NEW = /^\d{4}\.\d{4,5}$/;
const ARXIV_OLD = /^[a-z-]+(\.[A-Z]{2})?\/\d{7}$/;

/**
 * #527: arXiv ids of the citing papers whose HTML produced a strong edge in
 * a published lineage.json (the rationale carries `arXiv:<id>`; the
 * provenance records `source: arxiv_html`). Unreadable file -> empty set.
 */
export function priorityArxivIdsFromLineage(path: string | null): Set<string> {
  const out = new Set<string>();
  if (path === null || !existsSync(path)) return out;
  try {
    const doc = JSON.parse(readFileSync(path, "utf8")) as { edges?: unknown };
    if (!Array.isArray(doc.edges)) return out;
    for (const e of doc.edges as Array<Record<string, unknown>>) {
      if (e.relation === "baseline_only") continue;
      const prov = e.provenance as { evidence?: { source?: unknown } } | null | undefined;
      if (prov?.evidence?.source !== "arxiv_html") continue;
      const m = /arXiv:(\d{4}\.\d{4,5}|[a-z-]+(?:\.[A-Z]{2})?\/\d{7})/.exec(
        String(e.rationale ?? ""),
      );
      if (m?.[1]) out.add(m[1]);
    }
  } catch {
    return out;
  }
  return out;
}

/** An answer that stops arXiv requests for the rest of the run. */
function refuses(status: number): boolean {
  return status === 429 || status === 403 || status >= 500;
}

export function isArxivId(id: string | null | undefined): id is string {
  return typeof id === "string" && (ARXIV_NEW.test(id) || ARXIV_OLD.test(id));
}

function isoZ(d: Date): string {
  return `${d.toISOString().slice(0, 19)}Z`;
}

function isEntry(x: unknown): x is HtmlEntry {
  if (x === null || typeof x !== "object" || Array.isArray(x)) return false;
  const e = x as Record<string, unknown>;
  return (
    (e.v === null || typeof e.v === "string") &&
    typeof e.fetched_at === "string" &&
    typeof e.ok === "boolean" &&
    e.pairs !== null &&
    typeof e.pairs === "object" &&
    !Array.isArray(e.pairs)
  );
}

export function readArxivHtmlCache(path: string | null): Record<string, HtmlEntry> {
  if (path === null || !existsSync(path)) return {};
  try {
    const raw = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
    if (raw.schema_version !== ARXIV_HTML_SCHEMA) return {};
    const out: Record<string, HtmlEntry> = {};
    for (const [k, v] of Object.entries((raw.entries ?? {}) as Record<string, unknown>)) {
      if (isEntry(v)) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

/** One line per entry, keys sorted (small git diffs). */
export function serializeArxivHtmlCache(entries: Record<string, HtmlEntry>): string {
  const keys = Object.keys(entries).sort();
  const lines = keys.map((k, i) => {
    const e = entries[k] as HtmlEntry;
    const pairs = Object.fromEntries(
      Object.keys(e.pairs)
        .sort()
        .map((p) => [p, e.pairs[p]]),
    );
    const body = JSON.stringify({ v: e.v, fetched_at: e.fetched_at, ok: e.ok, pairs });
    return `    ${JSON.stringify(k)}: ${body}${i < keys.length - 1 ? "," : ""}`;
  });
  return (
    `{\n  "schema_version": ${JSON.stringify(ARXIV_HTML_SCHEMA)},\n  "entries": {\n` +
    `${lines.join("\n")}${lines.length ? "\n" : ""}  }\n}\n`
  );
}

/** The cited paper as {@link matchBibEntry} wants it. */
export function citedRefOf(cited: Record<string, unknown>): CitedRef {
  const ids = identifiersOf(cited);
  return {
    title: cited.title,
    authors: cited.authors,
    year: cited.year,
    arxiv: ids.arxiv,
    doi: ids.doi,
  };
}

export class ArxivHtmlContextSource {
  private readonly cachePath: string | null;
  private readonly deps: ArxivHtmlDeps;
  private readonly entries: Record<string, HtmlEntry>;
  private readonly dirty = new Set<string>();
  /** Pages parsed this run (null = fetch failed / no HTML this run). */
  private readonly memo = new Map<string, ParsedArxivHtml | null>();
  private readonly pacer: ArxivPacer;
  /** #605: buffered answers of prefetched pages, consumed by `page()`. */
  private readonly prefetchedPages = new Map<string, ArxivTicket<RawFetch>>();
  /** #605: a prefetch was refused (429 / 403 / 5xx): no more requests. */
  private prefetchRefused = false;
  private prefetchStopped = false;
  /** #1206: {@link abandon} was called: no further request starts. */
  private abandoned = false;
  /** #1206: the request the demand path waits for, and the prefetched pages it
   * asked for ({@link stopPrefetch} must not drop those). */
  private asked: ArxivTicket<RawFetch> | null = null;
  private readonly demanded = new Set<string>();
  /** #1206: whether the page asked for now still waits for its slot. */
  private waitingForSlot: (() => boolean) | null = null;
  readonly stats: ArxivHtmlStats = {
    lookups: 0,
    cacheHits: 0,
    fetches: 0,
    noHtml: 0,
    failed: 0,
    budgetSkips: 0,
    blocked: false,
    matched: 0,
    withContexts: 0,
    strongEdges: 0,
    prefetched: 0,
    prefetchUsed: 0,
  };

  /** #668: where the demand path's time went (ms). Log only, kept out of
   * `stats` so the prefetch's same-decision checks need not exclude it. */
  readonly time = {
    /** The demand path waiting for a page (pacer, prefetched answer, HTTP). */
    demandBlockedMs: 0,
    /** Of that, waiting for the pacer before its own request started. */
    demandPacerWaitMs: 0,
    /** arxiv.org requests (demand and prefetch), send to body read. */
    httpMs: 0,
    requests: 0,
  };

  /** #1037: when the last arxiv.org request (demand or prefetch) was sent,
   * on `monotonicNow` (`null` = none yet). Timing only. */
  lastRequestAt: number | null = null;

  /** #1152: every request in queue order. Timing only; no id, no content. */
  readonly requestTimes: ArxivRequestTimes[] = [];
  private readonly prefetchTimes = new Map<string, ArxivRequestTimes>();

  constructor(cachePath: string | null, deps: ArxivHtmlDeps) {
    this.cachePath = cachePath;
    this.deps = deps;
    this.entries = readArxivHtmlCache(cachePath);
    this.pacer =
      deps.pacer ??
      new ArxivPacer({
        sleep: deps.sleep,
        clock: deps.monotonicNow ?? Date.now,
        delayMs: deps.crawlDelayMs ?? ARXIV_CRAWL_DELAY_MS,
      });
  }

  private newTimes(why: ArxivRequestTimes["why"]): {
    times: ArxivRequestTimes;
    onSlot: (held: boolean) => void;
  } {
    const clock = this.deps.monotonicNow ?? Date.now;
    const times: ArxivRequestTimes = {
      why,
      queuedAt: clock(),
      reservedAt: null,
      sentAt: null,
      finishedAt: null,
      status: null,
      used: false,
    };
    this.requestTimes.push(times);
    return {
      times,
      onSlot: (held) => {
        times.reservedAt = held ? clock() : null;
      },
    };
  }

  /**
   * #605: queue the pages of `arxivIds` (citing papers the BFS will read
   * first — the seeds) as low-priority requests. Skips ids that are not
   * arXiv ids, already parsed or queued this run, or have a fresh cache
   * entry (the demand path may not need the network for them). At most
   * `maxFetches` pages are queued. Returns how many were queued.
   */
  prefetch(arxivIds: readonly string[]): number {
    const max = this.deps.maxFetches ?? DEFAULT_MAX_FETCHES;
    let queued = 0;
    for (const raw of arxivIds) {
      if (this.prefetchStopped || this.stats.prefetched >= max) break;
      const id = raw.replace(/^arxiv:/i, "").replace(/v\d+$/, "");
      if (!isArxivId(id) || this.memo.has(id) || this.prefetchedPages.has(id)) continue;
      const entry = this.entries[id];
      if (entry && this.fresh(entry)) continue;
      const { times, onSlot } = this.newTimes("prefetch");
      this.prefetchTimes.set(id, times);
      const ticket = this.pacer.schedule<RawFetch>(
        async () => {
          const dropped = this.prefetchStopped && !this.demanded.has(id);
          if (dropped || this.abandoned || this.prefetchRefused || this.stats.blocked) return null;
          const got = await this.request(id, times);
          if (got.kind === "response" && refuses(got.status)) {
            this.prefetchRefused = true;
            this.deps.logger?.warn(
              `arxiv html: prefetch of ${id} answered ${got.status}; no more arXiv requests this run`,
            );
          }
          return got;
        },
        PRIORITY_PREFETCH,
        onSlot,
      );
      this.prefetchedPages.set(id, ticket);
      this.stats.prefetched += 1;
      queued += 1;
    }
    return queued;
  }

  /** #605: drop the prefetches that have not started (answers already
   * buffered stay usable). */
  stopPrefetch(): void {
    this.prefetchStopped = true;
    for (const [id, t] of this.prefetchedPages) {
      if (t.state() === "queued" || t.state() === "cancelled") {
        t.cancel();
        this.prefetchedPages.delete(id);
      }
    }
  }

  /** #1206: the build failed while pages were read beside the walk: a request
   * that has not started is not sent. */
  abandon(): void {
    this.abandoned = true;
    this.asked?.cancel();
    this.stopPrefetch();
  }

  /** #1206: ms the page asked for now will at least still wait (0 = its request
   * is on its way, or no page is asked for). */
  slotWaitMs(): number {
    return this.waitingForSlot?.() === true ? this.pacer.nextSlotInMs() : 0;
  }

  /** One GET of the page (no pacing here: callers hold the pacer). */
  private async request(id: string, times: ArxivRequestTimes): Promise<RawFetch> {
    this.deps.logger?.info?.(`arxiv html: GET ${id} (${times.why})`);
    const clock = this.deps.monotonicNow ?? Date.now;
    const sentAt = clock();
    this.time.requests += 1;
    this.lastRequestAt = sentAt;
    times.sentAt = sentAt;
    try {
      const got = await this.send(id);
      if (got.kind === "response") times.status = got.status;
      return got;
    } finally {
      times.finishedAt = clock();
      this.time.httpMs += times.finishedAt - sentAt;
    }
  }

  private async send(id: string): Promise<RawFetch> {
    const ua = `PaperPilot/0.1 (theme lineage citation contexts${
      this.deps.contact ? `; mailto:${this.deps.contact}` : ""
    })`;
    try {
      const resp = await this.deps.fetchText(`${ARXIV_HTML_BASE}${id}`, {
        method: "GET",
        headers: { "User-Agent": ua, Accept: "text/html" },
        timeoutMs: 60_000,
      });
      const html = resp.status === 200 ? await resp.text() : "";
      return { kind: "response", status: resp.status, html };
    } catch (exc) {
      return { kind: "error", error: exc };
    }
  }

  /** The buffered prefetch answer for `id`, or `null` (none / dropped). */
  private async takePrefetched(id: string): Promise<RawFetch | null> {
    const t = this.prefetchedPages.get(id);
    if (!t) return null;
    this.prefetchedPages.delete(id);
    t.promote();
    this.demanded.add(id);
    this.asked = t;
    const got = await t.promise;
    this.asked = null;
    if (got !== null) {
      this.stats.prefetchUsed += 1;
      const times = this.prefetchTimes.get(id);
      if (times !== undefined) times.used = true;
    }
    return got;
  }

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  private fresh(e: HtmlEntry): boolean {
    const at = Date.parse(e.fetched_at);
    if (Number.isNaN(at)) return false;
    return this.now().getTime() - at < (e.ok ? HTML_TTL_DAYS : NO_HTML_TTL_DAYS) * DAY_MS;
  }

  /** #689: whether {@link contexts} for this pair would need a page that is
   * neither parsed this run nor answered by a fresh cache entry (i.e. a
   * network fetch, budget permitting). No side effects, no counters. */
  needsFetch(arxivId: string, cited: Record<string, unknown>): boolean {
    const id = arxivId.replace(/^arxiv:/i, "").replace(/v\d+$/, "");
    const citedKey = graphIdOf(cited);
    if (!isArxivId(id) || citedKey === null) return false;
    const entry = this.entries[id];
    if (entry && this.fresh(entry) && (!entry.ok || Object.hasOwn(entry.pairs, citedKey))) {
      return false;
    }
    return !this.memo.has(id);
  }

  /**
   * Contexts in which the arXiv paper `arxivId` (the citing paper) cites
   * `cited` (its graph id keys the stored pair).
   */
  async contexts(arxivId: string, cited: Record<string, unknown>): Promise<HtmlContextResult> {
    this.stats.lookups += 1;
    const id = arxivId.replace(/^arxiv:/i, "").replace(/v\d+$/, "");
    const citedKey = graphIdOf(cited);
    if (!isArxivId(id) || citedKey === null) return { kind: "none", reason: "no-html" };
    let entry = this.entries[id];
    if (entry && !this.fresh(entry)) entry = undefined;
    if (entry && !entry.ok) {
      this.stats.cacheHits += 1;
      return { kind: "none", reason: "no-html" };
    }
    if (entry && Object.hasOwn(entry.pairs, citedKey)) {
      this.stats.cacheHits += 1;
      return this.result(id, entry.v, entry.pairs[citedKey] as StoredHtmlPair);
    }
    const parsed = await this.page(id);
    if (typeof parsed === "string") return { kind: "none", reason: parsed };
    if (parsed === null) {
      return { kind: "none", reason: "no-html" };
    }
    const current = this.entries[id] as HtmlEntry;
    const match = matchBibEntry(parsed.bibs, citedRefOf(cited));
    const pair: StoredHtmlPair =
      match === null
        ? { b: null, c: [] }
        : { b: match.key, c: parsed.contexts.get(match.key) ?? [] };
    current.pairs[citedKey] = pair;
    this.dirty.add(id);
    return this.result(id, current.v, pair);
  }

  private result(id: string, v: string | null, pair: StoredHtmlPair): HtmlContextResult {
    if (pair.b === null) return { kind: "none", reason: "no-bib-match" };
    this.stats.matched += 1;
    if (pair.c.length === 0) return { kind: "none", reason: "no-sentence" };
    this.stats.withContexts += 1;
    return { kind: "contexts", contexts: [...pair.c], arxiv: id, version: v, bib: pair.b };
  }

  /** Priority papers still needing a fetch (not parsed this run, no fresh cached page). */
  private unfetchedPriority(): number {
    const ids = this.deps.priorityIds;
    if (!ids || ids.size === 0) return 0;
    let n = 0;
    for (const id of ids) {
      if (this.memo.has(id)) continue;
      const entry = this.entries[id];
      if (entry && this.fresh(entry)) continue;
      n += 1;
    }
    return n;
  }

  /** The parsed page (fetched at most once per run), `null` = no HTML. */
  private async page(
    id: string,
  ): Promise<ParsedArxivHtml | null | "budget" | "blocked" | "fetch-failed"> {
    if (this.memo.has(id)) return this.memo.get(id) ?? null;
    if (this.stats.blocked) return "blocked";
    const max = this.deps.maxFetches ?? DEFAULT_MAX_FETCHES;
    // At most half the budget is reserved, so priority ids the new graph
    // never reaches cannot starve every other paper.
    const reserved = this.deps.priorityIds?.has(id)
      ? 0
      : Math.min(this.unfetchedPriority(), Math.floor(max / 2));
    if (this.stats.fetches + reserved >= max) {
      this.stats.budgetSkips += 1;
      return "budget";
    }
    // #669: the walk now waits for the arXiv pacer's next slot — unless the
    // seed prefetch of this page has already started (the walk then waits
    // only for that response, so the pacer's slot would overstate the idle
    // time and let the S2 read-ahead send while the walk is busy) or is done.
    const prefetched = this.prefetchedPages.get(id);
    const ticket = prefetched?.state();
    this.waitingForSlot = () => prefetched?.state() === "queued";
    if (this.deps.onDemandWait && ticket !== "started" && ticket !== "done") {
      const idle = this.pacer.nextSlotInMs();
      if (idle > 0) this.deps.onDemandWait(idle);
    }
    // #605: a buffered prefetch answer stands in for the request this
    // demand would make now; everything below treats it the same way.
    const clock = this.deps.monotonicNow ?? Date.now;
    const askedAt = clock();
    let got = await this.takePrefetched(id);
    if (got === null) {
      if (this.prefetchRefused || this.abandoned) {
        // arXiv refused a prefetch: honour the stop for the whole run.
        this.stats.blocked = true;
        this.waitingForSlot = null;
        return "blocked";
      }
      // Re-checked when the request is due: a prefetch may be refused while
      // this demand waits for the pacer.
      const queuedAt = clock();
      const { times, onSlot } = this.newTimes("demand");
      let waiting = true;
      this.waitingForSlot = () => waiting;
      const own = this.pacer.schedule<RawFetch>(
        async () => {
          waiting = false;
          this.time.demandPacerWaitMs += clock() - queuedAt;
          return this.prefetchRefused || this.abandoned ? null : this.request(id, times);
        },
        PRIORITY_DEMAND,
        onSlot,
      );
      this.asked = own;
      got = await own.promise;
      this.asked = null;
      times.used = got !== null;
      this.time.demandBlockedMs += clock() - askedAt;
      if (got === null) {
        this.stats.blocked = true;
        this.waitingForSlot = null;
        return "blocked";
      }
    } else {
      this.time.demandBlockedMs += clock() - askedAt;
    }
    this.waitingForSlot = null;
    this.stats.fetches += 1;
    if (got.kind === "error") {
      this.stats.failed += 1;
      this.deps.logger?.warn(`arxiv html: ${id} failed: ${String(got.error)}`);
      this.memo.set(id, null);
      return "fetch-failed";
    }
    const status = got.status;
    const html = got.html;
    if (status === 404 || status === 410) {
      this.stats.noHtml += 1;
      this.entries[id] = { v: null, fetched_at: isoZ(this.now()), ok: false, pairs: {} };
      this.dirty.add(id);
      this.memo.set(id, null);
      return null;
    }
    if (status !== 200) {
      this.stats.failed += 1;
      if (refuses(status)) {
        // Be polite: stop for the rest of the run, never hammer.
        this.stats.blocked = true;
        this.deps.logger?.warn(
          `arxiv html: ${id} answered ${status}; no more arXiv requests this run`,
        );
        return "blocked";
      }
      this.memo.set(id, null);
      return "fetch-failed";
    }
    const parsed = parseArxivHtml(html, id);
    if (parsed.bibs.length === 0) {
      // A page without a LaTeXML bibliography (conversion failed): no HTML.
      this.stats.noHtml += 1;
      this.entries[id] = { v: parsed.version, fetched_at: isoZ(this.now()), ok: false, pairs: {} };
      this.dirty.add(id);
      this.memo.set(id, null);
      return null;
    }
    this.memo.set(id, parsed);
    const old = this.entries[id];
    this.entries[id] = {
      v: parsed.version,
      fetched_at: isoZ(this.now()),
      ok: true,
      // A new version invalidates the stored pairs.
      pairs: old && old.ok && old.v === parsed.version && this.fresh(old) ? old.pairs : {},
    };
    this.dirty.add(id);
    return parsed;
  }

  /** Merge this run's entries into the file on disk, drop expired ones,
   * write atomically. No-op without a cache path / directory. */
  flush(): number {
    if (this.cachePath === null || this.dirty.size === 0) return 0;
    if (!existsSync(dirname(this.cachePath))) return 0;
    const onDisk = readArxivHtmlCache(this.cachePath);
    for (const k of this.dirty) {
      const mine = this.entries[k] as HtmlEntry;
      const theirs = onDisk[k];
      onDisk[k] =
        theirs && theirs.ok && mine.ok && theirs.v === mine.v && this.fresh(theirs)
          ? { ...mine, pairs: { ...theirs.pairs, ...mine.pairs } }
          : mine;
    }
    for (const [k, e] of Object.entries(onDisk)) if (!this.fresh(e)) delete onDisk[k];
    atomicWriteText(this.cachePath, serializeArxivHtmlCache(onDisk));
    const n = this.dirty.size;
    this.dirty.clear();
    return n;
  }

  /** #668: one log line, e.g. `arxiv html time: requests=19
   * demand_blocked_s=170.3 demand_pacer_wait_s=160.1 http_s=12.4`. */
  timeLine(): string {
    const s = (ms: number) => (Math.round(ms / 100) / 10).toFixed(1);
    const t = this.time;
    return (
      `arxiv html time: requests=${t.requests} demand_blocked_s=${s(t.demandBlockedMs)} ` +
      `demand_pacer_wait_s=${s(t.demandPacerWaitMs)} http_s=${s(t.httpMs)}`
    );
  }

  summary(): string {
    const s = this.stats;
    return (
      `arxiv html summary: lookups=${s.lookups} (cache hits ${s.cacheHits}), fetches=${s.fetches}/` +
      `${this.deps.maxFetches ?? DEFAULT_MAX_FETCHES} (no-html ${s.noHtml}, failed ${s.failed}, ` +
      `budget skips ${s.budgetSkips}${s.blocked ? ", BLOCKED" : ""}), bib matched=${s.matched}, ` +
      `with contexts=${s.withContexts}, strong edges from html=${s.strongEdges}` +
      (s.prefetched > 0 ? `, prefetched=${s.prefetched} (used ${s.prefetchUsed})` : "")
    );
  }
}
