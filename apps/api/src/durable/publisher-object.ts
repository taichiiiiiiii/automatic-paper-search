// Stage 3 Publisher Durable Object (design 57 §4, #790). One named
// instance (`publisher`) holds the single queue, the versions, the
// pointer, the cursor, the ledger and the holds; every rule lives in
// src/publisher/rules.ts as a pure function. SQLite-backed
// (`new_sqlite_classes`, migration tag v3 in wrangler.jsonc, Workers Free
// OK). Each table row is one storage key (`queue:<id>`, `version:<id>`,
// `ledger:<sha>`, ...), so no single value grows without bound.
//
// Atomicity: the state is loaded once inside blockConcurrencyWhile and every
// rule mutates it synchronously; the only awaits before a rule are the R2
// reads of the manifest check (prepare_commit, rollback, the repair alarm),
// and the rules re-read the lease / hold / pointer from the in-memory state
// after them (#782 S4). Changed rows are written back after each rule.
//
// R2 and GitHub are never called here: the manifest reader is injected
// (none is bound until PR8, so condition 4 fails closed and the repair
// never flips). Only src/routes/publisher.ts calls this object, after the
// PUBLISHER_ENABLED flag and the bearer check.

import { checkVersionManifest, type ReleaseReader } from "../publisher/manifest-check.js";
import {
  abandonVersion,
  applyRepair,
  type Channel,
  claim,
  clearRollbackHold,
  type DoneRequest,
  defer,
  done,
  type EnqueueRequest,
  emptyPublisherState,
  enqueue,
  excludeTheme,
  extendLease,
  flip,
  leasedItem,
  ledgerCreated,
  PUBLISHER_LIMITS,
  type PublisherState,
  pointerOf,
  prepareCommit,
  type RollbackRequest,
  type RuleContext,
  type RuleResult,
  refObserved,
  refUpdated,
  registerVersion,
  repairCandidates,
  rollback,
  themeHolds,
  tick,
} from "../publisher/rules.js";

export const PUBLISHER_INSTANCE_NAME = "publisher";
/** Stage 3 writes the shadow channel only (§1.1); prod arrives with stage 4. */
export const STAGE3_CHANNELS: readonly Channel[] = ["shadow"];
export const PUBLISHER_OPS = [
  "enqueue",
  "claim",
  "extend",
  "register_version",
  "ledger_created",
  "prepare_commit",
  "ref_updated",
  "ref_observed",
  "abandon",
  "flip",
  "done",
  "defer",
  "exclude_theme",
  "rollback",
  "clear_rollback_hold",
  "state",
] as const;
export type PublisherOp = (typeof PUBLISHER_OPS)[number];

const MAX_ALERT_ROWS = 1000;

// ------------------------------------------------------------ row storage

type Rows = Map<string, unknown>;

/** The state as one storage row per table row. */
export function toRows(s: PublisherState): Rows {
  const rows: Rows = new Map();
  rows.set("meta:seq", s.seq);
  const put = (prefix: string, table: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(table)) rows.set(`${prefix}:${k}`, v);
  };
  put("queue", s.queue);
  put("version", s.versions);
  put("pointer", s.pointer);
  put("cursor", s.cursor);
  put("ledger", s.ledger);
  put("hold", s.holds);
  put("requeue", s.requeue);
  put("request", s.requests);
  put("timing", s.timings);
  put("rollback", s.rollbacks);
  put("unattr", s.unattributable);
  for (const a of s.alerts) rows.set(`alert:${String(a.seq).padStart(12, "0")}`, a);
  return rows;
}

export function fromRows(rows: Rows): PublisherState {
  const s = emptyPublisherState();
  const tables: Record<string, Record<string, unknown>> = {
    queue: s.queue,
    version: s.versions,
    pointer: s.pointer,
    cursor: s.cursor,
    ledger: s.ledger,
    hold: s.holds,
    requeue: s.requeue,
    request: s.requests,
    timing: s.timings,
    rollback: s.rollbacks,
    unattr: s.unattributable,
  };
  const alerts: [string, PublisherState["alerts"][number]][] = [];
  for (const [key, value] of rows) {
    const i = key.indexOf(":");
    const prefix = key.slice(0, i);
    const rest = key.slice(i + 1);
    if (key === "meta:seq") s.seq = value as number;
    else if (prefix === "alert") alerts.push([key, value as PublisherState["alerts"][number]]);
    else if (tables[prefix]) tables[prefix]![rest] = value;
  }
  alerts.sort((a, b) => (a[0] < b[0] ? -1 : 1));
  s.alerts = alerts.map(([, a]) => a);
  return s;
}

interface PublisherEnv {
  /** Not bound before PR8; the manifest check fails closed without it. */
  RELEASES_BUCKET?: unknown;
}

export interface PublisherDeps {
  now?: () => number;
  newId?: () => string;
  /** Injected R2 reader (tests: a fake bucket; production: none until PR8). */
  reader?: ReleaseReader | null;
  channels?: readonly Channel[];
}

export class Publisher {
  private readonly storage: DurableObjectStorage;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly reader: ReleaseReader | null;
  private readonly channels: readonly Channel[];
  private state: PublisherState = emptyPublisherState();
  private persisted: Map<string, string> = new Map();
  private readonly ready: Promise<void>;

  constructor(state: DurableObjectState, _env?: PublisherEnv, deps: PublisherDeps = {}) {
    this.storage = state.storage;
    this.now = deps.now ?? Date.now;
    this.newId = deps.newId ?? (() => crypto.randomUUID().replace(/-/g, "").slice(0, 16));
    this.reader = deps.reader ?? null;
    this.channels = deps.channels ?? STAGE3_CHANNELS;
    this.ready = state.blockConcurrencyWhile(async () => {
      const rows: Rows = new Map(await this.storage.list());
      this.state = fromRows(rows);
      this.persisted = new Map([...toRows(this.state)].map(([k, v]) => [k, JSON.stringify(v)]));
      if ((await this.storage.getAlarm()) === null) {
        await this.storage.setAlarm(this.now() + PUBLISHER_LIMITS.repairIntervalMs);
      }
    });
  }

  private ctx(): RuleContext {
    return { now: this.now(), newId: this.newId, channels: this.channels };
  }

  /** Writes back the rows a rule changed (and deletes the rows it removed). */
  private async persist(): Promise<void> {
    if (this.state.alerts.length > MAX_ALERT_ROWS) {
      this.state.alerts = this.state.alerts.slice(-MAX_ALERT_ROWS);
    }
    const next = new Map([...toRows(this.state)].map(([k, v]) => [k, JSON.stringify(v)]));
    const puts: [string, unknown][] = [];
    for (const [k, json] of next)
      if (this.persisted.get(k) !== json) puts.push([k, JSON.parse(json)]);
    const deletes = [...this.persisted.keys()].filter((k) => !next.has(k));
    // The storage API takes at most 128 keys per multi-key put/delete.
    for (let i = 0; i < puts.length; i += 128) {
      await this.storage.put(Object.fromEntries(puts.slice(i, i + 128)));
    }
    for (let i = 0; i < deletes.length; i += 128)
      await this.storage.delete(deletes.slice(i, i + 128));
    this.persisted = next;
  }

  private async apply(rule: () => RuleResult): Promise<Response> {
    const result = rule();
    await this.persist();
    return Response.json(result.body, { status: result.status });
  }

  async fetch(request: Request): Promise<Response> {
    const op = new URL(request.url).pathname.slice(1) as PublisherOp;
    if (!PUBLISHER_OPS.includes(op)) return new Response("Not Found", { status: 404 });
    await this.ready;
    if (op === "state") return Response.json(this.summary());
    if (request.method !== "POST") return new Response("Not Found", { status: 404 });
    let body: Record<string, unknown>;
    try {
      const parsed = await request.json();
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
        throw new TypeError();
      body = parsed as Record<string, unknown>;
    } catch {
      return Response.json({ ok: false, error: "invalid_body" }, { status: 400 });
    }
    const s = this.state;
    const lease = body.lease_id;
    switch (op) {
      case "enqueue":
        return this.apply(() => enqueue(s, this.ctx(), body as unknown as EnqueueRequest));
      case "claim":
        return this.apply(() => claim(s, this.ctx()));
      case "extend":
        return this.apply(() => extendLease(s, this.ctx(), lease));
      case "register_version":
        return this.apply(() => registerVersion(s, this.ctx(), lease, body as never));
      case "ledger_created":
        return this.apply(() => ledgerCreated(s, this.ctx(), lease, body as never));
      case "prepare_commit": {
        const item = leasedItem(s, lease, this.now());
        const v = typeof body.version_id === "string" ? s.versions[body.version_id] : undefined;
        if (!item || !v) {
          return this.apply(() =>
            prepareCommit(s, this.ctx(), lease, body as never, { ok: false, reasons: [] }),
          );
        }
        const check = await checkVersionManifest(
          { ...v, manifest_key: typeof body.manifest_key === "string" ? body.manifest_key : null },
          this.reader,
        );
        return this.apply(() => prepareCommit(s, this.ctx(), lease, body as never, check));
      }
      case "ref_updated":
        return this.apply(() => refUpdated(s, this.ctx(), lease, body as never));
      case "ref_observed":
        return this.apply(() => refObserved(s, this.ctx(), lease, body as never));
      case "abandon":
        return this.apply(() => abandonVersion(s, this.ctx(), lease, body as never));
      case "flip":
        return this.apply(() => flip(s, this.ctx(), lease, body as never));
      case "done":
        return this.apply(() => done(s, this.ctx(), lease, body as unknown as DoneRequest));
      case "defer":
        return this.apply(() => defer(s, this.ctx(), lease, String(body.reason ?? "code_drift")));
      case "exclude_theme":
        return this.apply(() => excludeTheme(s, this.ctx(), lease, body as never));
      case "rollback": {
        const req = body as unknown as RollbackRequest;
        const channel = req.channel;
        const observed = { epoch: pointerOf(s, channel).epoch };
        const target =
          typeof req.to_version_id === "string" ? s.versions[req.to_version_id] : undefined;
        const check = target
          ? await checkVersionManifest(target, this.reader)
          : { ok: false, reasons: ["unknown target version"] };
        return this.apply(() => rollback(s, this.ctx(), req, observed, check));
      }
      case "clear_rollback_hold":
        return this.apply(() => clearRollbackHold(s, this.ctx(), body.channel as Channel));
      default:
        return new Response("Not Found", { status: 404 });
    }
  }

  /** Lease expiry and the §4.3 auto-repair (outside the lease), every 5 min. */
  async alarm(): Promise<void> {
    await this.ready;
    tick(this.state, this.ctx());
    await this.persist();
    await this.runRepair();
    await this.storage.setAlarm(this.now() + PUBLISHER_LIMITS.repairIntervalMs);
  }

  /** One repair pass: async manifest reads first, then the synchronous re-check and CAS (S4). */
  async runRepair(): Promise<RuleResult[]> {
    await this.ready;
    const results: RuleResult[] = [];
    for (const v of repairCandidates(this.state, this.now())) {
      const check = await checkVersionManifest(v, this.reader);
      const result = applyRepair(this.state, this.ctx(), v.version_id, check);
      await this.persist();
      results.push(result);
    }
    return results;
  }

  private summary(): Record<string, unknown> {
    const s = this.state;
    const pending = Object.values(s.queue).filter(
      (i) => i.state === "pending" || i.state === "leased",
    );
    return {
      ok: true,
      pointer: s.pointer,
      cursor: s.cursor,
      queue: pending.map((i) => ({
        item_id: i.item_id,
        kind: i.kind,
        state: i.state,
        attempts: i.attempts,
      })),
      holds: Object.fromEntries(this.channels.map((c) => [c, themeHolds(s, c).map((h) => h.slug)])),
      rollback_hold: Object.values(s.holds).some((h) => h.slug === "*"),
      unattributable: s.unattributable,
      alerts: s.alerts.slice(-20),
    };
  }
}

export type PublisherBackend = (op: PublisherOp, body: unknown) => Promise<Response>;

export function productionPublisherBackend(namespace: DurableObjectNamespace): PublisherBackend {
  const stub = namespace.get(namespace.idFromName(PUBLISHER_INSTANCE_NAME));
  return (op, body) =>
    stub.fetch(`https://publisher.internal/${op}`, {
      method: op === "state" ? "GET" : "POST",
      headers: { "content-type": "application/json" },
      ...(op === "state" ? {} : { body: JSON.stringify(body) }),
    });
}
