// Scheduling core of the probe, free of Cloudflare types so vitest can drive
// it with an in-memory store, a fake clock and a fake fetch. The Durable
// Object (index.ts) is a thin SQLite-backed wrapper around it.
//
// Hard rules (S2 ToS §5.1, design 55 §6):
//  - one request per alarm, spaced >= intervalMs start-to-start;
//  - NO retry: an error or 429 is recorded and the run moves on;
//  - at-most-once: the index is advanced BEFORE the request is sent, so a
//    re-delivered alarm can never send the same request twice;
//  - one run at a time: start() refuses while another run is active;
//  - dead-man lease: the run stops itself if /results is not polled for 30 s.

import { buildPlan, pickHeaders } from "../shared/constants.mjs";

export type ProbeKind = "s2" | "arxiv" | "openalex";
export type RunState = "idle" | "running" | "done" | "stopped";

export interface ProbeRow {
  index: number;
  id: string;
  status: number;
  durationMs: number | null;
  startedAt: number;
  headers: Record<string, string>;
  error: string | null;
}

export interface ProbeMeta {
  state: RunState;
  arm: string;
  kind: ProbeKind | null;
  nextIndex: number;
  total: number;
  intervalMs: number;
  nextDueAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  /** Identifies the run; a stale alarm handler must not touch a newer run. */
  runId: string;
  /** Dead-man lease: last start()/touch() time (ms). */
  leaseAt?: number;
}

export interface ProbeStore {
  getMeta(): ProbeMeta;
  setMeta(patch: Partial<ProbeMeta>): void;
  reset(): void;
  /** Insert the pending row (status -1) before the request is sent. */
  insertPending(row: Pick<ProbeRow, "index" | "id" | "startedAt">): void;
  finishRow(
    index: number,
    patch: Pick<ProbeRow, "status" | "durationMs" | "headers" | "error">,
  ): void;
  rows(): ProbeRow[];
}

export interface ProbeKeys {
  s2ApiKey?: string;
  openalexApiKey?: string;
}

export interface RunnerDeps {
  store: ProbeStore;
  now: () => number;
  /** Schedule (replace) the single alarm. */
  setAlarm: (at: number) => Promise<void> | void;
  deleteAlarm: () => Promise<void> | void;
  newRunId?: () => string;
  fetchImpl: (url: string, init: RequestInit) => Promise<Response>;
  keys: ProbeKeys;
}

export type StartResult =
  | { ok: true; total: number; intervalMs: number }
  | { ok: false; status: 400 | 409 | 500; error: string };

const REQUEST_TIMEOUT_MS = 20_000;
/**
 * Dead-man lease: the orchestrator polls /results every 5 s, each poll calls
 * touch(). If the lease is older than this when an alarm fires, the
 * orchestrator is gone (crash, SIGKILL, network) and the run stops itself.
 */
export const LEASE_MS = 30_000;

export class ProbeRunner {
  constructor(private readonly d: RunnerDeps) {}

  async start(kind: string, arm: string): Promise<StartResult> {
    if (kind !== "s2" && kind !== "arxiv" && kind !== "openalex") {
      return { ok: false, status: 400, error: "kind must be s2, arxiv or openalex" };
    }
    if (!/^[A-Za-z0-9_-]{1,16}$/.test(arm)) {
      return { ok: false, status: 400, error: "arm must be 1-16 chars of [A-Za-z0-9_-]" };
    }
    if (this.d.store.getMeta().state === "running") {
      return { ok: false, status: 409, error: "a run is already active (no overlap)" };
    }
    if (kind === "s2" && !this.d.keys.s2ApiKey) {
      return { ok: false, status: 400, error: "S2_API_KEY secret is not set" };
    }
    const plan = buildPlan(kind, this.d.keys);
    const now = this.d.now();
    // A request from a stopped run may still be in flight; do not start a new
    // run on top of it. A pending row older than the request timeout is a
    // crash leftover and is ignored.
    if (
      this.d.store
        .rows()
        .some((r) => r.status === -1 && now - r.startedAt <= REQUEST_TIMEOUT_MS + 5_000)
    ) {
      return { ok: false, status: 409, error: "a request of the previous run is still in flight" };
    }
    const runId = this.d.newRunId?.() ?? `${now}-${Math.random().toString(36).slice(2, 10)}`;
    this.d.store.reset();
    this.d.store.setMeta({
      state: "running",
      arm,
      kind,
      nextIndex: 0,
      total: plan.requests.length,
      intervalMs: plan.intervalMs,
      nextDueAt: now,
      startedAt: now,
      finishedAt: null,
      runId,
      leaseAt: now,
    });
    try {
      await this.d.setAlarm(now);
    } catch {
      // Fail closed: a "running" state without an alarm would never progress.
      this.d.store.setMeta({ state: "stopped", finishedAt: this.d.now() });
      return { ok: false, status: 500, error: "could not schedule the alarm" };
    }
    return { ok: true, total: plan.requests.length, intervalMs: plan.intervalMs };
  }

  /** Extend the dead-man lease (called on every authenticated /results poll). */
  touch(): void {
    if (this.d.store.getMeta().state === "running") {
      this.d.store.setMeta({ leaseAt: this.d.now() });
    }
  }

  async stop(): Promise<ProbeMeta> {
    const meta = this.d.store.getMeta();
    if (meta.state === "running") {
      this.d.store.setMeta({ state: "stopped", finishedAt: this.d.now() });
    }
    await this.d.deleteAlarm();
    return this.d.store.getMeta();
  }

  /** One alarm = at most one request. Never throws (a throw would make the platform retry). */
  async alarm(): Promise<void> {
    try {
      await this.step();
    } catch {
      // Swallow: retrying is forbidden. The row (if any) stays recorded.
    }
  }

  private async step(): Promise<void> {
    const { store } = this.d;
    const meta = store.getMeta();
    if (meta.state !== "running" || meta.kind === null) return;
    const now = this.d.now();
    if (now - (meta.leaseAt ?? 0) > LEASE_MS) {
      // Lease expired: nobody is supervising this run. Stop, send nothing.
      store.setMeta({ state: "stopped", finishedAt: now });
      await this.d.deleteAlarm();
      return;
    }
    if (now < meta.nextDueAt) {
      // Alarm fired early: wait, do not send.
      await this.d.setAlarm(meta.nextDueAt);
      return;
    }
    if (meta.nextIndex >= meta.total) {
      store.setMeta({ state: "done", finishedAt: now });
      return;
    }
    const plan = buildPlan(meta.kind, this.d.keys);
    const req = plan.requests[meta.nextIndex];
    if (!req) {
      store.setMeta({ state: "done", finishedAt: now });
      return;
    }
    const index = meta.nextIndex;
    const isLast = index + 1 >= meta.total;
    // At-most-once: advance first, then send.
    store.insertPending({ index, id: req.id, startedAt: now });
    store.setMeta({ nextIndex: index + 1, nextDueAt: now + meta.intervalMs });

    let status = 0;
    let headers: Record<string, string> = {};
    let error: string | null = null;
    try {
      const res = await this.d.fetchImpl(req.url, {
        method: "GET",
        headers: req.headers,
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      status = res.status;
      headers = pickHeaders(res.headers) as Record<string, string>;
      // Headers are all we need; do not download the body.
      await res.body?.cancel().catch(() => undefined);
    } catch (e) {
      error = e instanceof Error ? e.name : "error";
    }
    const finished = this.d.now();
    // The run may have been stopped and replaced while the request was in flight.
    if (store.getMeta().runId !== meta.runId) return;
    store.finishRow(index, { status, durationMs: finished - now, headers, error });

    if (isLast && store.getMeta().state === "running") {
      store.setMeta({ state: "done", finishedAt: finished });
      return;
    }
    // Start-to-start spacing: never earlier than now + 0 if the request overran.
    if (store.getMeta().state === "running") {
      await this.d.setAlarm(Math.max(now + meta.intervalMs, finished));
    }
  }
}
