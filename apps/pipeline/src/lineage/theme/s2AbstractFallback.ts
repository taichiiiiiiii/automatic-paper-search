/**
 * #560: abstract fallback for the topic gate.
 *
 * The BFS drops every reference / citing paper that has no abstract
 * (`bfs.ts`: `filter((p) => p.abstract)`). OpenAlex has no abstract for a
 * number of core papers (publisher-restricted: Prefix-Tuning, CoOp, BART,
 * mT5 ... 105 candidates in one Prompt Tuning build, 68 of them answered by
 * Semantic Scholar). This asks Semantic Scholar for the missing abstracts
 * with one keyed `POST /paper/batch` per 250 papers and stores the text on
 * the paper as `_gate_abstract` -- NOT as `abstract`.
 *
 * Why a separate field: the text is used ONLY to decide whether the paper
 * is on topic (admission filters, topic scope, embedding). `toThemeNode`
 * builds `short_abstract` / `tldr` from `abstract`, so nothing taken from
 * Semantic Scholar is ever published, written to a cache file or committed
 * (license: design 41 / #497). A wrong match is prevented by requiring
 * S2's title to equal the paper's title (after normalisation); any failed
 * or throttled request leaves the paper exactly as before (no abstract,
 * dropped), never invents one.
 */

import type { FetchLike } from "../../collect/http/requestWithRetry.js";
import {
  type RequestWithRetryOptions,
  type RetryEvent,
  requestWithRetry,
} from "../../collect/http/requestWithRetry.js";
import { s2BatchRetry429, s2LookupId } from "./s2CitationCounts.js";
import {
  rateLimitTelemetryFields,
  recordRateLimited,
  type S2RateLimitTelemetry,
} from "./s2Citations.js";

const S2_BATCH_URL = "https://api.semanticscholar.org/graph/v1/paper/batch";
const CHUNK = 250;

/** After this many failed chunks in one run the fallback stops asking
 * (a degraded S2 must not stall the BFS: each attempt can wait ~90 s). */
export const MAX_FAILED_CHUNKS = 2;

export interface S2AbstractDeps {
  fetchImpl: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  /** The shared S2 pacer (one request per interval across ALL S2 calls).
   * When it resolves to a number, that is the real ms since the previous
   * send on the shared pacer (#612 telemetry). Without a pacer the gap
   * comes from the fallback's own send clock. */
  pace?: () => Promise<number | null | undefined | void>;
  apiKey?: string | null;
  logger?: { warn?: (msg: string) => void; info?: (msg: string) => void };
  /** #612: where to count this fallback's 429 answers (in memory only). */
  telemetry?: S2FallbackRateLimitTelemetry;
  /** Monotonic ms clock for the send-gap without a shared pacer. */
  monotonicNow?: () => number;
  /** #644: answers read ahead in one batch ({@link S2AbstractPrefetch}).
   * A chunk whose every id is held there is answered from it instead of
   * the network; nothing else in {@link supplementAbstracts} changes. */
  prefetched?: S2AbstractPrefetch | null;
}

/**
 * #612: the fallback's 429s in the {@link S2RateLimitTelemetry} shape, plus
 * how often requestWithRetry retried a 429 (`retried`, from `onRetry`), how
 * long those retries waited, and how many requests ended on a 429 it gave up
 * on (`gaveUp`: `onRetry` never sees that last answer; a request cut by
 * the overall deadline after a retried 429 returns `null` and adds to
 * `retried` only). `count` = `retried` + `gaveUp`. Counting only: the
 * waits, retry counts, pacing and give-up rules are unchanged.
 */
export interface S2FallbackRateLimitTelemetry extends S2RateLimitTelemetry {
  retried: number;
  waitedMs: number;
  gaveUp: number;
}

export function newFallbackRateLimitTelemetry(): S2FallbackRateLimitTelemetry {
  return {
    count: 0,
    retryAfterPresent: 0,
    retryAfterMaxS: null,
    gapsBefore429Ms: [],
    retried: 0,
    waitedMs: 0,
    gaveUp: 0,
  };
}

/** #612: `s2 fallback 429 telemetry: count=… retry_after_present=…
 * retry_after_max_s=… gap_before_429_ms_min/median=… retried=… waited_s=…
 * gave_up=…`. Numbers only (no header value, URL or key). */
export function fallbackRateLimitTelemetryLine(t: S2FallbackRateLimitTelemetry): string {
  const waitedS = Math.round(t.waitedMs / 100) / 10;
  return (
    `s2 fallback 429 telemetry: ${rateLimitTelemetryFields(t)} ` +
    `retried=${t.retried} waited_s=${waitedS} gave_up=${t.gaveUp}`
  );
}

/** Send clock of the fallback alone, per telemetry object (used only when
 * no shared pacer reports the gap). */
const lastSendByTelemetry = new WeakMap<S2FallbackRateLimitTelemetry, number>();

export interface S2AbstractStats {
  asked: number;
  filled: number;
  titleMismatch: number;
  notFound: number;
  failedChunks: number;
}

/** A paper as far as this module needs it. */
export interface AbstractFallbackPaper {
  abstract?: unknown;
  title?: unknown;
  externalIds?: Record<string, string> | null;
  _gate_abstract?: string;
  [key: string]: unknown;
}

function normTitle(t: unknown): string {
  return String(t ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function hasGateText(p: { abstract?: unknown; _gate_abstract?: unknown }): boolean {
  return (
    (typeof p.abstract === "string" && p.abstract.length > 0) ||
    (typeof p._gate_abstract === "string" && p._gate_abstract.length > 0)
  );
}

function lookupIdOf(p: AbstractFallbackPaper): string | null {
  const ids = p.externalIds ?? {};
  return s2LookupId({ arxiv_id: ids.ArXiv, doi: ids.DOI });
}

async function fetchChunk(
  ids: readonly string[],
  deps: S2AbstractDeps,
): Promise<Array<{ title?: unknown; abstract?: unknown } | null> | null> {
  const headers: Record<string, string> = { "User-Agent": "PaperPilot/0.1" };
  if (deps.apiKey) headers["x-api-key"] = deps.apiKey;
  const budget: Pick<RequestWithRetryOptions, "overallDeadlineMs" | "retry429"> = {
    overallDeadlineMs: 90_000,
    retry429: s2BatchRetry429(
      { maxRetries: 4, maxWaitMs: 20_000, giveUpIfHintAboveMs: 60_000 },
      deps.apiKey,
    ),
  };
  // #570: every attempt (requestWithRetry's retries included) waits for the
  // shared S2 pacer, so a short keyed backoff cannot break the key's 1 RPS.
  const pace = deps.pace;
  const telemetry = deps.telemetry;
  const fetchImpl: FetchLike =
    pace || telemetry
      ? async (url, init) => {
          const paced = pace ? await pace() : undefined;
          let gapMs: number | null = null;
          if (telemetry) {
            if (typeof paced === "number") {
              gapMs = paced;
            } else if (!pace) {
              // No shared pacer: the gap since this fallback's own last send.
              const at = (deps.monotonicNow ?? Date.now)();
              const prev = lastSendByTelemetry.get(telemetry);
              gapMs = prev === undefined ? null : at - prev;
              lastSendByTelemetry.set(telemetry, at);
            }
          }
          const resp = await deps.fetchImpl(url, init);
          if (telemetry && resp.status === 429) {
            recordRateLimited(telemetry, resp, gapMs, Date.now());
          }
          return resp;
        }
      : deps.fetchImpl;
  try {
    const resp = await requestWithRetry(
      {
        method: "POST",
        url: S2_BATCH_URL,
        params: { fields: "title,abstract" },
        jsonBody: { ids },
        headers,
        timeoutMs: 30_000,
        ...budget,
        label: "s2-abstract-fallback",
      },
      {
        fetchImpl,
        sleep: deps.sleep,
        logger: { warn: (m: string) => deps.logger?.warn?.(m) } as never,
        ...(telemetry
          ? {
              onRetry: (ev: RetryEvent) => {
                if (ev.status !== 429) return;
                telemetry.retried += 1;
                telemetry.waitedMs += ev.waitMs;
              },
            }
          : {}),
      },
    );
    // The last 429 requestWithRetry gave up on is returned, not retried.
    if (telemetry && resp !== null && resp.status === 429) telemetry.gaveUp += 1;
    if (resp === null || resp.status !== 200) return null;
    const body: unknown = await resp.json();
    if (!Array.isArray(body) || body.length !== ids.length) return null;
    return body.map((x) => (x && typeof x === "object" ? (x as Record<string, unknown>) : null));
  } catch {
    return null;
  }
}

/** What S2 answered for one lookup id (title kept for the title check). */
interface RememberedAbstract {
  title: unknown;
  abstract: string;
}

/**
 * #566: the S2 answers of one run, keyed by the run's `tried` set so the
 * memo lives exactly as long as `tried` (one build) without a new argument.
 * The BFS reads a seed's neighbours twice (topic-gate pool, then the BFS
 * proper) and the second read re-parses the fetch cache into NEW objects:
 * without the memo those ids are already "tried", so the second copy never
 * got the text and the paper was dropped. In memory only -- never written.
 */
const memoByRun = new WeakMap<Set<string>, Map<string, RememberedAbstract>>();

function memoFor(tried: Set<string>): Map<string, RememberedAbstract> {
  let memo = memoByRun.get(tried);
  if (memo === undefined) {
    memo = new Map();
    memoByRun.set(tried, memo);
  }
  return memo;
}

/**
 * Fills `_gate_abstract` on the papers that have no abstract and an S2
 * lookup id. Mutates the papers; never throws. Papers already tried in this
 * run (kept in `tried`) are not asked again; when S2 answered them, the
 * remembered text is attached to the new copy (same title check), even
 * after the run stopped asking (MAX_FAILED_CHUNKS). Re-attaching is not
 * counted in `stats` (stats describe requests and answers).
 */
export async function supplementAbstracts(
  papers: readonly AbstractFallbackPaper[],
  deps: S2AbstractDeps,
  tried: Set<string>,
  stats: S2AbstractStats,
): Promise<void> {
  const memo = memoFor(tried);
  for (const p of papers) {
    if (hasGateText(p)) continue;
    const id = lookupIdOf(p);
    const known = id === null ? undefined : memo.get(id);
    if (known !== undefined && normTitle(known.title) === normTitle(p.title)) {
      p._gate_abstract = known.abstract;
    }
  }
  if (stats.failedChunks >= MAX_FAILED_CHUNKS) return;
  const want = new Map<string, AbstractFallbackPaper[]>();
  for (const p of papers) {
    if (hasGateText(p)) continue;
    const id = lookupIdOf(p);
    if (id === null || tried.has(id)) continue;
    const list = want.get(id) ?? [];
    list.push(p);
    want.set(id, list);
  }
  const ids = [...want.keys()].sort();
  for (let i = 0; i < ids.length; i += CHUNK) {
    if (stats.failedChunks >= MAX_FAILED_CHUNKS) return;
    const chunk = ids.slice(i, i + CHUNK);
    for (const id of chunk) tried.add(id);
    stats.asked += chunk.length;
    const answers = deps.prefetched?.take(chunk) ?? (await fetchChunk(chunk, deps));
    if (answers === null) {
      stats.failedChunks += 1;
      // A failed chunk is retried by a later call (not marked as tried).
      for (const id of chunk) tried.delete(id);
      continue;
    }
    chunk.forEach((id, k) => {
      const a = answers[k];
      if (!a) {
        stats.notFound += 1;
        return;
      }
      const abstract = typeof a.abstract === "string" ? a.abstract.trim() : "";
      if (!abstract) {
        stats.notFound += 1;
        return;
      }
      memo.set(id, { title: a.title, abstract });
      for (const p of want.get(id) ?? []) {
        if (normTitle(a.title) !== normTitle(p.title)) {
          stats.titleMismatch += 1;
          continue;
        }
        p._gate_abstract = abstract;
        stats.filled += 1;
      }
    });
  }
}

/** #644: what {@link S2AbstractPrefetch} did in one run (log line only). */
export interface S2AbstractPrefetchStats {
  /** Distinct lookup ids sent ahead. */
  ids: number;
  /** `/paper/batch` chunks sent ahead (each may retry inside requestWithRetry). */
  chunks: number;
  /** Chunks sent ahead that failed (nothing held for their ids). At most 1:
   * the read-ahead stops at its first failed chunk. */
  failedChunks: number;
  /** Fallback chunks answered from the held answers (no request). */
  served: number;
  /** Fallback chunks that went to the network although some of their ids
   * were held (those held answers are dropped, never served later). */
  partial: number;
}

/**
 * #644: the topic-gate pool reads 20 lists (seed x references/citations),
 * and the fallback asked S2 once per list: ~20 paced `/paper/batch`
 * requests, each with a ~50% keyed 429 chance (#612), 58-80 s of the build.
 * The pool's lists are all known (and read ahead by #626) before any of
 * them is gated, so this sends their missing-abstract ids AHEAD in as few
 * chunks as possible and holds the answers. {@link supplementAbstracts}
 * then runs exactly as before -- same calls, same order, same `tried` /
 * memo / stats / `MAX_FAILED_CHUNKS` -- except that a chunk whose every id
 * is held is answered from here instead of the network (each held answer
 * at most once). S2's batch answer for an id does not depend on the other
 * ids in the request, so the fallback sees the same answers.
 *
 * - The read-ahead goes through the same pacer, key, retry budget and 429
 *   telemetry as the fallback's own requests (1 request per pacer interval
 *   on the keyed account).
 * - A failed read-ahead chunk holds nothing: those ids are asked by the
 *   fallback itself, as without read-ahead. It is NOT counted in the
 *   fallback's `failedChunks` (that count gates `MAX_FAILED_CHUNKS`).
 * - The read-ahead stops at its FIRST failed chunk (no further read-ahead
 *   chunk is sent), and sends nothing once the fallback's own
 *   `failedChunks` has reached `MAX_FAILED_CHUNKS`. So on a degraded S2
 *   the extra requests it adds are limited to one failed read-ahead chunk
 *   (each such chunk can wait up to the same ~90 s budget as a fallback
 *   chunk); everything after that is the fallback's own requests, as
 *   without read-ahead.
 * - A fallback chunk that is only partly held (it spans a held chunk and
 *   one that failed or was never sent) goes to the network as a whole,
 *   exactly as without read-ahead; its held answers are dropped.
 * - Only ids the fallback would ask now are sent: papers without gate
 *   text, with an S2 lookup id, not yet tried in this run.
 * - `PAPERPILOT_S2_ABSTRACT_PREFETCH=off` turns it off.
 * - The only outcome that can differ is a throttled run: when a fallback
 *   chunk would have failed on a 429/5xx but the read-ahead got through,
 *   the paper gets its text (as in a run without that throttling). When
 *   S2 refuses is not reproducible anyway (same caveat as #605).
 */
export class S2AbstractPrefetch {
  private readonly held = new Map<string, { title?: unknown; abstract?: unknown } | null>();
  /** Set by the first failed read-ahead chunk: no read-ahead after it. */
  private stopped = false;
  readonly stats: S2AbstractPrefetchStats = {
    ids: 0,
    chunks: 0,
    failedChunks: 0,
    served: 0,
    partial: 0,
  };

  /** Ask S2 ahead for the ids the fallback would ask for `papers` now.
   * `fallbackStats` = the fallback's own stats of this run: nothing is sent
   * once its `failedChunks` reached {@link MAX_FAILED_CHUNKS} (the fallback
   * would not ask either). Stops at the first failed read-ahead chunk. */
  async prefetch(
    papers: readonly AbstractFallbackPaper[],
    deps: S2AbstractDeps,
    tried: ReadonlySet<string>,
    fallbackStats?: Readonly<Pick<S2AbstractStats, "failedChunks">> | null,
  ): Promise<void> {
    const want = new Set<string>();
    for (const p of papers) {
      if (hasGateText(p)) continue;
      const id = lookupIdOf(p);
      if (id === null || tried.has(id) || this.held.has(id)) continue;
      want.add(id);
    }
    const ids = [...want].sort();
    this.stats.ids += ids.length;
    for (let i = 0; i < ids.length; i += CHUNK) {
      // Checked before every send: a degraded S2 must not stall the BFS.
      if (this.stopped) return;
      if ((fallbackStats?.failedChunks ?? 0) >= MAX_FAILED_CHUNKS) return;
      const chunk = ids.slice(i, i + CHUNK);
      this.stats.chunks += 1;
      const answers = await fetchChunk(chunk, { ...deps, prefetched: null });
      if (answers === null) {
        // At most ONE failed read-ahead chunk per run: the rest is left to
        // the fallback's own per-list requests (as without read-ahead).
        this.stats.failedChunks += 1;
        this.stopped = true;
        return;
      }
      chunk.forEach((id, k) => {
        this.held.set(id, answers[k] ?? null);
      });
    }
  }

  /** The held answers for `chunk` (in order) when every id is held, else
   * null. Either way the held answers of these ids are dropped. */
  take(chunk: readonly string[]): Array<{ title?: unknown; abstract?: unknown } | null> | null {
    const all = chunk.every((id) => this.held.has(id));
    const out = all ? chunk.map((id) => this.held.get(id) ?? null) : null;
    if (!all && chunk.some((id) => this.held.has(id))) this.stats.partial += 1;
    for (const id of chunk) this.held.delete(id);
    if (out !== null) this.stats.served += 1;
    return out;
  }

  /** `s2 abstract prefetch: ids=… chunks=… failed=… served=… partial=… unused=…`. */
  summaryLine(): string {
    const s = this.stats;
    return (
      `s2 abstract prefetch: ids=${s.ids} chunks=${s.chunks} failed=${s.failedChunks} ` +
      `served=${s.served} partial=${s.partial} unused=${this.held.size}`
    );
  }
}

/** `false` when `PAPERPILOT_S2_ABSTRACT_PREFETCH` is `off`/`0`/`false`/`no`. */
export function s2AbstractPrefetchEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.PAPERPILOT_S2_ABSTRACT_PREFETCH ?? "").trim().toLowerCase();
  return !(v === "off" || v === "0" || v === "false" || v === "no");
}
