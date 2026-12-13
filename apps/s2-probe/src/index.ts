// THROWAWAY probe Worker (design 56 stage 0, Issue #724). Not the production
// Worker. Endpoints (all need `Authorization: Bearer <PROBE_TOKEN>`):
//   POST /start?arm=C&kind=s2|arxiv|openalex   schedule a run (one at a time)
//   GET  /results                              meta + rows + summary (JSON)
//   POST /stop                                 cancel the active run
// Secrets: PROBE_TOKEN, S2_API_KEY, OPENALEX_API_KEY (optional). No secret
// value is ever returned or stored.

import { summarize } from "../shared/summary.mjs";
import { type ProbeMeta, type ProbeRow, ProbeRunner, type ProbeStore } from "./runner.js";

export interface Env {
  PROBE: DurableObjectNamespace;
  PROBE_TOKEN?: string;
  S2_API_KEY?: string;
  OPENALEX_API_KEY?: string;
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

/** Constant-time-ish comparison; fails closed when no token is configured. */
export function authorized(header: string | null, token: string | undefined): boolean {
  if (!token || token.length < 16) return false;
  const given = header?.startsWith("Bearer ") ? header.slice(7) : "";
  if (given.length !== token.length) return false;
  let diff = 0;
  for (let i = 0; i < token.length; i++) diff |= given.charCodeAt(i) ^ token.charCodeAt(i);
  return diff === 0;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (!authorized(request.headers.get("authorization"), env.PROBE_TOKEN)) {
      return json({ error: "unauthorized" }, 401);
    }
    const url = new URL(request.url);
    const known =
      (request.method === "POST" && (url.pathname === "/start" || url.pathname === "/stop")) ||
      (request.method === "GET" && url.pathname === "/results");
    if (!known) return json({ error: "not found" }, 404);
    // One fixed instance: all arms/kinds share it, which is the overlap guard.
    const stub = env.PROBE.get(env.PROBE.idFromName("probe"));
    return stub.fetch(request);
  },
} satisfies ExportedHandler<Env>;

const DEFAULT_META: ProbeMeta = {
  state: "idle",
  arm: "",
  kind: null,
  nextIndex: 0,
  total: 0,
  intervalMs: 0,
  nextDueAt: 0,
  startedAt: null,
  finishedAt: null,
  runId: "",
  leaseAt: 0,
};

class SqlStore implements ProbeStore {
  constructor(private readonly sql: SqlStorage) {
    sql.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    sql.exec(
      `CREATE TABLE IF NOT EXISTS results (
        idx INTEGER PRIMARY KEY, id TEXT NOT NULL, status INTEGER NOT NULL,
        duration_ms INTEGER, started_at INTEGER NOT NULL,
        headers TEXT NOT NULL, error TEXT)`,
    );
  }
  getMeta(): ProbeMeta {
    const row = this.sql.exec("SELECT v FROM meta WHERE k = 'meta'").toArray()[0];
    return row ? (JSON.parse(String(row.v)) as ProbeMeta) : { ...DEFAULT_META };
  }
  setMeta(patch: Partial<ProbeMeta>): void {
    const next = { ...this.getMeta(), ...patch };
    this.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('meta', ?)", JSON.stringify(next));
  }
  reset(): void {
    this.sql.exec("DELETE FROM results");
    this.sql.exec("DELETE FROM meta");
  }
  insertPending(row: Pick<ProbeRow, "index" | "id" | "startedAt">): void {
    this.sql.exec(
      "INSERT INTO results (idx, id, status, duration_ms, started_at, headers, error) VALUES (?, ?, -1, NULL, ?, '{}', NULL)",
      row.index,
      row.id,
      row.startedAt,
    );
  }
  finishRow(
    index: number,
    patch: Pick<ProbeRow, "status" | "durationMs" | "headers" | "error">,
  ): void {
    this.sql.exec(
      "UPDATE results SET status = ?, duration_ms = ?, headers = ?, error = ? WHERE idx = ?",
      patch.status,
      patch.durationMs,
      JSON.stringify(patch.headers),
      patch.error,
      index,
    );
  }
  rows(): ProbeRow[] {
    return this.sql
      .exec(
        "SELECT idx, id, status, duration_ms, started_at, headers, error FROM results ORDER BY idx",
      )
      .toArray()
      .map((r) => ({
        index: Number(r.idx),
        id: String(r.id),
        status: Number(r.status),
        durationMs: r.duration_ms === null ? null : Number(r.duration_ms),
        startedAt: Number(r.started_at),
        headers: JSON.parse(String(r.headers)) as Record<string, string>,
        error: r.error === null ? null : String(r.error),
      }));
  }
}

export class ProbeDO implements DurableObject {
  private readonly store: SqlStore;
  private readonly runner: ProbeRunner;

  constructor(
    private readonly state: DurableObjectState,
    env: Env,
  ) {
    this.store = new SqlStore(state.storage.sql);
    this.runner = new ProbeRunner({
      store: this.store,
      now: () => Date.now(),
      setAlarm: (at) => state.storage.setAlarm(at),
      deleteAlarm: () => state.storage.deleteAlarm(),
      fetchImpl: (u, init) => fetch(u, init),
      keys: { s2ApiKey: env.S2_API_KEY, openalexApiKey: env.OPENALEX_API_KEY },
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/start") {
      const res = await this.runner.start(
        url.searchParams.get("kind") ?? "",
        url.searchParams.get("arm") ?? "C",
      );
      return res.ok ? json(res, 202) : json({ error: res.error }, res.status);
    }
    if (request.method === "POST" && url.pathname === "/stop") {
      return json(await this.runner.stop());
    }
    if (request.method === "GET" && url.pathname === "/results") {
      this.runner.touch(); // authenticated poll = the orchestrator is alive
      const rows = this.store.rows();
      const done = rows.filter((r) => r.status !== -1);
      return json({ meta: this.store.getMeta(), summary: summarize(done), rows });
    }
    return json({ error: "not found" }, 404);
  }

  async alarm(): Promise<void> {
    await this.runner.alarm();
  }
}
