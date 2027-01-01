/**
 * #1161 (design 54 §3.11): fills the store of S2 reference lists
 * (`s2RefStore.ts`) at night, most cited papers first. Everything that talks
 * to the outside is injected; `s2RefFillCli.ts` wires it.
 *
 * It is the least important user of the S2 key: it sends through the global
 * Pacer's background lane (a visitor's build goes first), one request at a
 * time, sleeps while a pipeline Container runs, works only inside the night
 * window, and ends the night when S2 keeps refusing.
 */
import { createHash } from "node:crypto";
import type { FetchLike } from "../../collect/http/requestWithRetry.js";
import { requestWithRetry } from "../../collect/http/requestWithRetry.js";
import { OPENALEX_WORKS_URL } from "./openalexFetch.js";
import { workToPaperDict } from "./openalexWork.js";
import type { S2CitationSource } from "./s2Citations.js";
import {
  buildStoreRecord,
  encodeStoreRecord,
  S2_STORE_MAX_BYTES,
  S2_STORE_MAX_JSON_BYTES,
  S2_STORE_SHA_HEADER,
  storeKeyOf,
} from "./s2RefStore.js";

/** 14:00-20:00 UTC = 23:00-05:00 in Japan; away from the 00:30 UTC jobs. */
export const FILL_WINDOW_UTC_HOURS = { from: 14, to: 20 } as const;
/** Ids per `missing` question (the Worker's own cap). */
export const FILL_IDS_PER_ASK = 100;
const BUSY_CHECK_MS = 60_000;
const MAX_PUT_FAILURES_IN_A_ROW = 3;
/** The model of #570 counted computer science papers from 2012 on. */
const OPENALEX_FILTER = "primary_topic.field.id:17,publication_year:>2011";
const OPENALEX_SELECT = "id,doi,title,display_name,ids,locations,primary_location,cited_by_count";

/** The end of the window `at` is in, or null outside it. */
export function windowEnd(at: Date): Date | null {
  const h = at.getUTCHours();
  if (h < FILL_WINDOW_UTC_HOURS.from || h >= FILL_WINDOW_UTC_HOURS.to) return null;
  const end = new Date(at);
  end.setUTCHours(FILL_WINDOW_UTC_HOURS.to, 0, 0, 0);
  return end;
}

/** A paper to fetch: only what `lookupIdsOf` and the title match read. */
export interface FillPaper {
  key: string;
  paper: Record<string, unknown>;
}

/** The papers above `minCitations`, most cited first. Cursor paging, 200 per
 * page (one OpenAlex credit each). `complete` is false when a page failed:
 * the papers so far are still the most cited ones. */
export async function listHighlyCited(
  minCitations: number,
  deps: { fetchImpl: FetchLike; sleep?: (ms: number) => Promise<void> },
): Promise<{ papers: FillPaper[]; complete: boolean }> {
  const papers = new Map<string, FillPaper>();
  let cursor: string | null = "*";
  while (cursor !== null) {
    const resp = await requestWithRetry(
      {
        method: "GET",
        url: OPENALEX_WORKS_URL,
        params: {
          filter: `${OPENALEX_FILTER},cited_by_count:>${minCitations}`,
          sort: "cited_by_count:desc",
          select: OPENALEX_SELECT,
          "per-page": 200,
          cursor,
        },
        headers: { "User-Agent": "PaperPilot/0.1" },
        timeoutMs: 30_000,
      },
      { fetchImpl: deps.fetchImpl, ...(deps.sleep ? { sleep: deps.sleep } : {}) },
    );
    let body: { results?: unknown; meta?: { next_cursor?: unknown } };
    try {
      if (resp === null || resp.status !== 200) throw new Error("no page");
      body = (await resp.json()) as typeof body;
    } catch {
      return { papers: [...papers.values()], complete: false };
    }
    const works = Array.isArray(body.results) ? body.results : [];
    for (const w of works) {
      const p = workToPaperDict(w as Record<string, unknown>);
      if (p === null) continue;
      const paper = { paperId: p.paperId, title: p.title, externalIds: p.externalIds };
      const key = storeKeyOf(paper);
      if (key !== null && !papers.has(key)) papers.set(key, { key, paper });
    }
    const next = body.meta?.next_cursor;
    cursor = works.length > 0 && typeof next === "string" && next !== "" ? next : null;
  }
  return { papers: [...papers.values()], complete: true };
}

/** The operator side of the store (apps/api `s2-store.ts`). */
export interface StoreAdmin {
  /** Whether a pipeline Container is running (then the filler waits). */
  busy(): Promise<boolean>;
  /** Which of `keys` are absent or due for a refresh. */
  missing(keys: readonly string[]): Promise<string[]>;
  put(key: string, fetchedAt: string, bytes: Uint8Array): Promise<void>;
}

/** @throws on any answer but the expected one. */
export class HttpStoreAdmin implements StoreAdmin {
  constructor(
    private readonly origin: string,
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async call(op: string, init: RequestInit): Promise<Record<string, unknown>> {
    const res = await this.fetchImpl(`${this.origin}/api/s2-store/${op}`, {
      ...init,
      headers: { ...(init.headers as object), authorization: `Bearer ${this.token}` },
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      await res.body?.cancel();
      const hint = res.status === 404 ? " (the store is closed on the Worker)" : "";
      throw new Error(`s2 store ${op}: status ${res.status}${hint}`);
    }
    return (await res.json()) as Record<string, unknown>;
  }

  private json(op: string, body: unknown): Promise<Record<string, unknown>> {
    return this.call(op, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  async busy(): Promise<boolean> {
    return (await this.json("status", {})).busy !== false;
  }

  async missing(keys: readonly string[]): Promise<string[]> {
    const r = (await this.json("missing", { ids: keys })).missing;
    if (!Array.isArray(r)) throw new Error("s2 store missing: bad answer");
    return r.filter((x): x is string => typeof x === "string");
  }

  async put(key: string, fetchedAt: string, bytes: Uint8Array): Promise<void> {
    await this.call("put", {
      method: "PUT",
      headers: {
        "content-type": "application/octet-stream",
        "x-paperpilot-s2-paper": key,
        "x-paperpilot-fetched-at": fetchedAt,
        [S2_STORE_SHA_HEADER]: createHash("sha256").update(bytes).digest("hex"),
      },
      body: bytes as unknown as BodyInit,
    });
  }

  /** Deletes every stored list, a page at a time. */
  async purge(): Promise<number> {
    let deleted = 0;
    for (;;) {
      const r = await this.json("purge", { confirm: "delete s2-store" });
      if (typeof r.deleted !== "number") throw new Error("s2 store purge: bad answer");
      deleted += r.deleted;
      if (r.more !== true) return deleted;
    }
  }
}

export type FillStop =
  | "done"
  | "deadline"
  | "limit"
  | "s2_refusing"
  | "s2_forbidden"
  | "pacer_off"
  | "store_failing";

export interface FillResult {
  stop: FillStop;
  /** Papers looked at (stored already or not). */
  seen: number;
  stored: number;
  /** Of those: S2 has no list for the paper. */
  storedEmpty: number;
  /** Not stored: S2 unreachable, a cut list, or too large. */
  skipped: number;
  busyWaitMs: number;
}

export interface FillDeps {
  source: Pick<S2CitationSource, "fetchForStore" | "breaker" | "stats">;
  admin: StoreAdmin;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  /** False once the global Pacer no longer spaces the requests. */
  paced: () => boolean;
  logger: { warn: (msg: string) => void };
}

export async function fillStore(
  papers: readonly FillPaper[],
  opts: { deadline: Date; limit: number },
  deps: FillDeps,
): Promise<FillResult> {
  const r: FillResult = {
    stop: "done",
    seen: 0,
    stored: 0,
    storedEmpty: 0,
    skipped: 0,
    busyWaitMs: 0,
  };
  const late = () => deps.now().getTime() >= opts.deadline.getTime();
  const end = (stop: FillStop): FillResult => ({ ...r, stop });
  let checkedAt = Number.NEGATIVE_INFINITY;
  let putFailures = 0;
  for (let i = 0; i < papers.length; i += FILL_IDS_PER_ASK) {
    if (late()) return end("deadline");
    const chunk = papers.slice(i, i + FILL_IDS_PER_ASK);
    const missing = new Set(await deps.admin.missing(chunk.map((p) => p.key)));
    for (const { key, paper } of chunk) {
      r.seen += 1;
      if (!missing.has(key)) continue;
      if (r.stored >= opts.limit) return end("limit");
      if (deps.now().getTime() - checkedAt >= BUSY_CHECK_MS) {
        // A build runs: leave S2 to it.
        while (await deps.admin.busy()) {
          if (late()) return end("deadline");
          await deps.sleep(BUSY_CHECK_MS);
          r.busyWaitMs += BUSY_CHECK_MS;
        }
        checkedAt = deps.now().getTime();
      }
      if (late()) return end("deadline");
      if (!deps.paced()) return end("pacer_off");
      // Before the request: the list is at least as new as its date.
      const fetchedAt = `${deps.now().toISOString().slice(0, 19)}Z`;
      const fetched = await deps.source.fetchForStore(paper);
      if (deps.source.stats.forbidden > 0) return end("s2_forbidden");
      if (deps.source.breaker.trips > 0) return end("s2_refusing");
      const record =
        fetched === "failed" ? null : buildStoreRecord(key, fetched.got, fetched.trace, fetchedAt);
      const fits =
        record !== null && Buffer.byteLength(JSON.stringify(record)) <= S2_STORE_MAX_JSON_BYTES;
      const bytes = record !== null && fits ? encodeStoreRecord(record) : null;
      if (record === null || bytes === null || bytes.byteLength > S2_STORE_MAX_BYTES) {
        r.skipped += 1;
        continue;
      }
      try {
        await deps.admin.put(key, fetchedAt, bytes);
        putFailures = 0;
        r.stored += 1;
        if (record.s2 === null) r.storedEmpty += 1;
      } catch (exc) {
        r.skipped += 1;
        putFailures += 1;
        deps.logger.warn(exc instanceof Error ? exc.message : String(exc));
        if (putFailures >= MAX_PUT_FAILURES_IN_A_ROW) return end("store_failing");
      }
    }
  }
  return r;
}
