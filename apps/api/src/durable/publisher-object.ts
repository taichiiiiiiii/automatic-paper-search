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
// after them (#782 S4). Changed rows are written back after each rule in ONE
// storage transaction (SQLite: transactionSync over the sync kv API, so puts
// and deletes land together or not at all). If the write throws, the
// in-memory state is reloaded from storage and the caller gets a 500, so
// memory never runs ahead of storage (#793 review CX4); on SQLite the reload
// is synchronous (kv.list), so no request runs in between (#795). If that
// reload throws too, memory and storage may differ and nothing can fix it
// in place: the object marks itself poisoned (every later request and alarm
// is refused with 503) and calls ctx.abort() so the runtime restarts it from
// storage (#802).
//
// Cost: persist() re-serialises every row to find the changed ones, O(state)
// per request. tick() prunes every table (rules.ts prune()), which bounds it
// to a few thousand rows; stage 4 (prod traffic) should switch to dirty-row
// tracking if the measured DO CPU time says so (design 57 §12 PR4 note).
//
// GitHub is never called here; R2 only through the manifest readers (#961:
// built from the channel's binding — shadow RELEASES_BUCKET, #963 4 prod
// PROD_RELEASES_BUCKET; without it condition 4 fails closed and the repair
// never flips). Only src/routes/publisher.ts calls this object, after the
// PUBLISHER_ENABLED flag and the bearer check (#964: the ingest route, with
// the ingest token, reaches only the internal `record_ingest_shadow`).

import {
  ackDailyFindings,
  dailyCheckInput,
  dailySummary,
  type RecordDailyCheckRequest,
  recordDailyCheck,
  resetDailyAnchor,
} from "../publisher/daily-state.js";
import {
  ingestShadowSummary,
  precheckIngestShadow,
  recordIngestShadow,
} from "../publisher/ingest-shadow.js";
import {
  ingestVerdictSummary,
  type RecordIngestVerdictRequest,
  recordIngestVerdict,
} from "../publisher/ingest-verdict-state.js";
import {
  checkVersionManifest,
  type ReleaseReader,
  releaseBucketOf,
  releaseReaderFromBucket,
} from "../publisher/manifest-check.js";
import { recordReplay, recordReplayGap, replaySummary } from "../publisher/replay-state.js";
import {
  abandonVersion,
  applyRepair,
  type Channel,
  type ClearRollbackHoldRequest,
  claim,
  claimRequest,
  clearRollbackHold,
  type DoneRequest,
  defer,
  done,
  donePublic,
  drillSkipFlip,
  type EnqueueRequest,
  emptyPublisherState,
  enqueue,
  excludeTheme,
  extendLease,
  flip,
  leasedItem,
  ledgerCreated,
  markRollbackStuckOp,
  observedOf,
  PUBLISHER_LIMITS,
  type PublisherState,
  pointerOf,
  prepareCommit,
  prepareCommitBlocked,
  prodPublishInspect,
  prodRollbackInspect,
  prodRollbackPreview,
  type RollbackRequest,
  type RuleContext,
  type RuleResult,
  refObserved,
  refUpdated,
  registerVersionInternal,
  registerVersionPublic,
  repairCandidates,
  retryRollbackOp,
  rollback,
  rollbackPlanInput,
  rollbackRequestProblem,
  rollbackRunPrecheck,
  themeHolds,
  tick,
  validManifestKey,
} from "../publisher/rules.js";

export const PUBLISHER_INSTANCE_NAME = "publisher";
/** Every op's channels but the prod publish job's three (below): shadow only (§1.1). */
export const STAGE3_CHANNELS: readonly Channel[] = ["shadow"];
/**
 * #1082 (stage 4, design 57 §19.8.11, D-57-45): the operator's prod publish
 * job, and nothing else. Read in three places: the job and its route call
 * (prod-publish.ts, prod-publish-call.ts) and `publishCtx` below, for the
 * three channel-checked DO ops that job sends. Every other op, the prod
 * rollback job, the pointer read and the Pages Function keep their own
 * shadow-only lists. Closing again = reverting the PR that added this.
 */
export const PROD_PUBLISH_CHANNELS: readonly Channel[] = ["shadow", "prod"];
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
  "mark_rollback_stuck",
  "retry_rollback",
  // #958: the operator closes daily-check findings (they are sticky until then).
  "ack_daily_findings",
  // #958: the operator sets the anchor by hand when a walk can never finish (reason required, audited).
  "reset_daily_anchor",
  "state",
] as const;
export type PublisherOp = (typeof PUBLISHER_OPS)[number];
/**
 * #958 (PR8e-2): ops only the Worker's own `scheduled()` calls (the daily
 * check). Never in PUBLISHER_OPS, so `/api/publisher/:op` answers 404 for
 * them: the Workflow's bearer token cannot move the daily check's anchor.
 */
export const PUBLISHER_INTERNAL_OPS = [
  "daily_check_input",
  "record_daily_check",
  // #964 (PR8e-3b): only the ingest route calls it, after its own GitHub reads.
  "record_ingest_shadow",
  // #966: the route's cheap read-only check (duplicate / over the cap) before its GitHub reads.
  "precheck_ingest_shadow",
  // #968 (PR8e-3c-2): only the ingest-verdict job calls it, holding the ingest item's lease.
  "record_ingest_verdict",
  // #992: only the replay-verdict job calls it, after its own R2 and GitHub reads.
  "record_replay",
  // #992: a refused replay with no usable verdict (a counter next to the streak).
  "record_replay_gap",
  // #986 1: the Worker's Container jobs (shadow-build, ingest-verdict; stage 4's
  // Workflow) enqueue MARKED items; the public `enqueue` stores every item unmarked
  // and refuses Container-shaped ones (`container_job_internal_only`).
  "enqueue_container",
  // #986 5 (D-57-20/21): a version with the proofs the Worker's own job computed
  // (`cursor_from`, `aggregates_unverified`). The public `register_version` refuses both
  // fields and every Container job, so a PUBLISHER_TOKEN caller can never set them.
  "register_version_internal",
  // #986 5: `done` with the job's cursor proof (`unchanged` + `cursor_from`); the public
  // `done` refuses the field. For stage 4's Workflow; no stage-3 caller (ingest-verdict
  // ends `unchanged` inside record_ingest_verdict).
  "done_internal",
  // #999: the stage-3 rollback job (rollback-run.ts): a read-only check before its claim,
  // the lease-bound read of the rows it plans the revert from (both write nothing).
  "rollback_run_precheck",
  "rollback_plan_input",
  // #999 (A3 drill): only the theme-build shadow job calls it, when the operator asked for
  // `drill: "skip_flip"`; shadow only. Never in PUBLISHER_OPS (the public op answers 404).
  "drill_skip_flip",
  // #1012 (PR8f-1, D-57-30): only the `PublisherPointer` entrypoint (the Pages Function's
  // service binding) calls it; read-only, answers `{version_id, manifest_key}` only.
  "pointer_read",
  // #1065: only the prod jobs call it: the claim of THEIR own prod item. #1082: open for
  // `kind: "publish"` (prod-publish.ts); a rollback's claim still answers 400
  // `channel_not_allowed` and touches nothing.
  "claim_request",
  // #1067: only the stage-4 prod rollback job (prod-rollback.ts, unreachable from src) calls
  // it: a read of one prod rollback record and its rows, or (by `to_version_id`) of what a
  // rollback not started yet would do; writes nothing. Prod only, so with
  // STAGE3_CHANNELS = shadow it answers 409 `channel_not_allowed`.
  "prod_rollback_inspect",
  // #1073: only the prod publish job's dry run (prod-publish-call.ts) calls it: a read of the
  // cursor, the pointer's base, the holds, the lease and the request's standing. Writes nothing, so it
  // answers while prod is closed too.
  "prod_publish_inspect",
] as const;
export type PublisherInternalOp = (typeof PUBLISHER_INTERNAL_OPS)[number];
const ALL_OPS: readonly string[] = [...PUBLISHER_OPS, ...PUBLISHER_INTERNAL_OPS];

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
  // #878 (b): one row per channel (`revtip:<channel>`), written with the hold's removal.
  put("revtip", s.reverted_tips);
  // #958: the daily check's anchor (`daily:check`) and open findings (`dfind:<key>`).
  put("daily", s.daily);
  put("dfind", s.daily_findings);
  // #964: the ingest shadows (`ishadow:<source>:<run>:<attempt>`) and their counts (`istats:<key>`).
  put("ishadow", s.ingest_shadows ?? {});
  put("istats", s.ingest_stats ?? {});
  // #968: the accepted Container ingest verdicts (`iverdict:<run_id>`).
  put("iverdict", s.ingest_verdicts ?? {});
  // #992: the replays of promote commits (`replay:<P>`) and their counts (`rstats:all`).
  put("replay", s.replays ?? {});
  put("rstats", s.replay_stats ?? {});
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
    revtip: s.reverted_tips,
    daily: s.daily,
    dfind: s.daily_findings,
    ishadow: s.ingest_shadows,
    istats: s.ingest_stats,
    iverdict: s.ingest_verdicts,
    replay: s.replays,
    rstats: s.replay_stats,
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
  /**
   * #961: the private release bucket (stage 3: the shadow bucket). Without
   * it (or in tests without an injected reader) the manifest check fails
   * closed: nothing is prepared, repaired or rolled back onto.
   */
  RELEASES_BUCKET?: unknown;
  /** #963 4: the prod channel's own private bucket (prod versions only; never the shadow one). */
  PROD_RELEASES_BUCKET?: unknown;
  /** #1108: read here for the visitors' requests (`routedPublishOff`). */
  PUBLISHER_ENABLED?: string;
}

export interface PublisherDeps {
  now?: () => number;
  newId?: () => string;
  /**
   * Injected R2 reader for every channel (tests: a fake bucket). Default: the
   * channel's own binding (#961 shadow: RELEASES_BUCKET; #963 4 prod:
   * PROD_RELEASES_BUCKET).
   */
  reader?: ReleaseReader | null;
  /** Tests: the channels of EVERY op, the publish job's too (default: the two constants above). */
  channels?: readonly Channel[];
}

export class Publisher {
  private readonly storage: DurableObjectStorage;
  private readonly doState: DurableObjectState;
  /** #802: memory may differ from storage (a failed write AND a failed reload). */
  private poisoned = false;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly readers: Readonly<Record<Channel, ReleaseReader | null>>;
  private readonly channels: readonly Channel[];
  private readonly publishChannels: readonly Channel[];
  private readonly enabled: boolean;
  private state: PublisherState = emptyPublisherState();
  private persisted: Map<string, string> = new Map();
  private readonly ready: Promise<void>;

  constructor(state: DurableObjectState, env?: PublisherEnv, deps: PublisherDeps = {}) {
    this.doState = state;
    this.storage = state.storage;
    this.now = deps.now ?? Date.now;
    this.newId = deps.newId ?? (() => crypto.randomUUID().replace(/-/g, "").slice(0, 16));
    this.readers =
      deps.reader !== undefined
        ? { shadow: deps.reader, prod: deps.reader }
        : {
            shadow: releaseReaderFromBucket(releaseBucketOf(env, "shadow")),
            prod: releaseReaderFromBucket(releaseBucketOf(env, "prod")),
          };
    this.channels = deps.channels ?? STAGE3_CHANNELS;
    this.publishChannels = deps.channels ?? PROD_PUBLISH_CHANNELS;
    this.enabled = env?.PUBLISHER_ENABLED === "1";
    this.ready = state.blockConcurrencyWhile(async () => {
      await this.reload();
      if ((await this.storage.getAlarm()) === null) {
        await this.storage.setAlarm(this.now() + PUBLISHER_LIMITS.repairIntervalMs);
      }
    });
  }

  private ctx(): RuleContext {
    return { now: this.now(), newId: this.newId, channels: this.channels };
  }

  /** #1082: PROD_PUBLISH_CHANNELS when this call can only be the publish job's, else `ctx()`. */
  private publishCtx(publish: boolean): RuleContext {
    return publish ? { ...this.ctx(), channels: this.publishChannels } : this.ctx();
  }

  /**
   * #1082: the lease is a prod publish item's (only `claim_request` gives one).
   * `ref_observed` names its channel in the body, so without this a shadow
   * job's lease could settle prod's commits.
   */
  private holdsProdPublish(lease: unknown): boolean {
    const item = leasedItem(this.state, lease, this.now());
    return item !== null && item.channel === "prod" && item.kind === "publish";
  }

  /**
   * #1108: PUBLISHER_ENABLED as THIS object has it. A running Workflow keeps the
   * env and the version it started with, while a Durable Object is replaced
   * within seconds of a change, so only here does a removed flag stop a request
   * already on its way. Asked when it is recorded, when it is claimed, and right
   * before its develop update. The operator's route checks the flag itself.
   */
  private routedPublishOff(op: string, body: Record<string, unknown>): boolean {
    if (this.enabled) return false;
    if (op === "enqueue_container") return body.hand_over === true;
    const id =
      op === "claim_request"
        ? body.request_id
        : op === "prepare_commit"
          ? leasedItem(this.state, body.lease_id, this.now())?.request_id
          : null;
    return (
      typeof id === "string" &&
      Object.hasOwn(this.state.requests, id) &&
      this.state.requests[id]?.hand_over === true
    );
  }

  /** Memory := storage (start-up, and after a failed write on the async API). */
  private async reload(): Promise<void> {
    this.load(new Map(await this.storage.list()));
  }

  /**
   * SQLite: memory := storage without an await (#795), so no other request
   * can run on the dropped in-memory changes between the failed write and
   * the reload.
   */
  private reloadSync(): void {
    this.load(new Map(this.storage.kv.list()));
  }

  private load(rows: Rows): void {
    this.state = fromRows(rows);
    this.persisted = new Map([...toRows(this.state)].map(([k, v]) => [k, JSON.stringify(v)]));
  }

  /**
   * Writes back the rows a rule changed (and deletes the rows it removed),
   * all in one transaction. On failure memory is reloaded from storage (the
   * rule's changes are dropped) and the error is rethrown.
   */
  private async persist(): Promise<void> {
    if (this.state.alerts.length > MAX_ALERT_ROWS) {
      this.state.alerts = this.state.alerts.slice(-MAX_ALERT_ROWS);
    }
    const next = new Map([...toRows(this.state)].map(([k, v]) => [k, JSON.stringify(v)]));
    const puts: [string, unknown][] = [];
    for (const [k, json] of next)
      if (this.persisted.get(k) !== json) puts.push([k, JSON.parse(json)]);
    const deletes = [...this.persisted.keys()].filter((k) => !next.has(k));
    if (puts.length === 0 && deletes.length === 0) return;
    const storage = this.storage;
    if (typeof storage.transactionSync === "function" && storage.kv) {
      // SQLite-backed DO: synchronous, atomic, no 128-key batch limit.
      try {
        storage.transactionSync(() => {
          for (const [k, v] of puts) storage.kv.put(k, v);
          for (const k of deletes) storage.kv.delete(k);
        });
      } catch (err) {
        try {
          this.reloadSync();
        } catch (reloadErr) {
          this.poison(reloadErr);
        }
        throw err;
      }
    } else {
      try {
        await storage.transaction(async (txn) => {
          // The async API takes at most 128 keys per multi-key put/delete.
          for (let i = 0; i < puts.length; i += 128) {
            await txn.put(Object.fromEntries(puts.slice(i, i + 128)));
          }
          for (let i = 0; i < deletes.length; i += 128) {
            await txn.delete(deletes.slice(i, i + 128));
          }
        });
      } catch (err) {
        try {
          await this.reload();
        } catch (reloadErr) {
          this.poison(reloadErr);
        }
        throw err;
      }
    }
    this.persisted = next;
  }

  /**
   * #802: memory can no longer be trusted (the write failed and so did the
   * reload). Refuse everything from now on and ask the runtime to reset the
   * object; the next instance loads from storage.
   */
  private poison(err: unknown): void {
    this.poisoned = true;
    const abort = (this.doState as { abort?: (reason?: string) => void }).abort;
    if (typeof abort === "function") {
      abort.call(this.doState, `publisher: storage reload failed: ${String(err)}`);
    }
  }

  /** Runs a rule on the CURRENT state (it may have been reloaded during an await) and persists it. */
  private async apply(rule: (s: PublisherState) => RuleResult): Promise<Response> {
    // An await (R2 read) may have run while another request poisoned the object.
    if (this.poisoned) return poisonedResponse();
    const result = rule(this.state);
    try {
      await this.persist();
    } catch {
      return Response.json({ ok: false, error: "storage_error" }, { status: 500 });
    }
    return Response.json(result.body, { status: result.status });
  }

  /** Like `apply` for a rule that never writes the state: no `persist()`. */
  private readOnly(rule: (s: PublisherState) => RuleResult): Response {
    if (this.poisoned) return poisonedResponse();
    const result = rule(this.state);
    return Response.json(result.body, { status: result.status });
  }

  async fetch(request: Request): Promise<Response> {
    const op = new URL(request.url).pathname.slice(1) as PublisherOp | PublisherInternalOp;
    if (!ALL_OPS.includes(op)) return new Response("Not Found", { status: 404 });
    await this.ready;
    if (this.poisoned) return poisonedResponse();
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
    const lease = body.lease_id;
    if (this.routedPublishOff(op, body))
      return Response.json({ ok: false, error: "publisher_off" }, { status: 409 });
    switch (op) {
      case "enqueue":
        return this.apply((s) => enqueue(s, this.ctx(), body as unknown as EnqueueRequest));
      case "enqueue_container":
        return this.apply((s) =>
          enqueue(s, this.publishCtx(body.kind === "publish"), body as unknown as EnqueueRequest, {
            container: true,
          }),
        );
      case "claim":
        // #1073: the shadow jobs name their channel; omitted = every channel, as before.
        return this.apply((s) => claim(s, this.ctx(), body.channel));
      case "claim_request":
        return this.apply((s) => claimRequest(s, this.publishCtx(body.kind === "publish"), body));
      case "extend":
        return this.apply((s) => extendLease(s, this.ctx(), lease));
      case "register_version":
        return this.apply((s) => registerVersionPublic(s, this.ctx(), lease, body as never));
      case "register_version_internal":
        return this.apply((s) => registerVersionInternal(s, this.ctx(), lease, body as never));
      case "ledger_created":
        return this.apply((s) => ledgerCreated(s, this.ctx(), lease, body as never));
      case "prepare_commit": {
        const s0 = this.state;
        const item = leasedItem(s0, lease, this.now());
        const v = typeof body.version_id === "string" ? s0.versions[body.version_id] : undefined;
        // No R2 read for a version that can never flip (hold / epoch moved): the rule refuses it.
        if (!item || !v || prepareCommitBlocked(s0, item, v)) {
          return this.apply((s) =>
            prepareCommit(s, this.ctx(), lease, body as never, { ok: false, reasons: [] }),
          );
        }
        // #795: the rule refuses if the row is no longer what was checked after the await.
        const observed = observedOf(v);
        const check = await checkVersionManifest(
          { ...v, manifest_key: typeof body.manifest_key === "string" ? body.manifest_key : null },
          this.readers[v.channel],
        );
        return this.apply((s) =>
          prepareCommit(s, this.ctx(), lease, body as never, check, observed),
        );
      }
      case "ref_updated":
        return this.apply((s) => refUpdated(s, this.ctx(), lease, body as never));
      case "ref_observed":
        return this.apply((s) =>
          refObserved(s, this.publishCtx(this.holdsProdPublish(lease)), lease, body as never),
        );
      case "abandon":
        return this.apply((s) => abandonVersion(s, this.ctx(), lease, body as never));
      case "flip":
        return this.apply((s) => flip(s, this.ctx(), lease, body as never));
      case "done":
        return this.apply((s) => donePublic(s, this.ctx(), lease, body as unknown as DoneRequest));
      case "done_internal":
        return this.apply((s) => done(s, this.ctx(), lease, body as unknown as DoneRequest));
      case "defer":
        return this.apply((s) => defer(s, this.ctx(), lease, body.reason));
      case "exclude_theme":
        return this.apply((s) => excludeTheme(s, this.ctx(), lease, body as never));
      case "rollback": {
        const req = body as unknown as RollbackRequest;
        const s0 = this.state;
        // Bad channel / field types: the rule refuses them; no pointer row is created for them.
        if (!this.channels.includes(req.channel) || rollbackRequestProblem(req) !== null) {
          return this.apply((s) =>
            rollback(s, this.ctx(), req, { epoch: -1 }, { ok: false, reasons: [] }),
          );
        }
        const target = s0.versions[req.to_version_id];
        const observed = {
          epoch: pointerOf(s0, req.channel).epoch,
          target: target ? observedOf(target) : null,
        };
        const check = target
          ? await checkVersionManifest(target, this.readers[target.channel])
          : { ok: false, reasons: ["unknown target version"] };
        return this.apply((s) => rollback(s, this.ctx(), req, observed, check));
      }
      case "clear_rollback_hold":
        return this.apply((s) =>
          clearRollbackHold(s, this.ctx(), body as unknown as ClearRollbackHoldRequest),
        );
      case "mark_rollback_stuck":
        return this.apply((s) => markRollbackStuckOp(s, this.ctx(), body.rollback_id, body.force));
      case "retry_rollback":
        return this.apply((s) => retryRollbackOp(s, this.ctx(), body.rollback_id));
      case "ack_daily_findings":
        return this.apply((s) => ackDailyFindings(s, this.ctx(), body));
      case "reset_daily_anchor":
        return this.apply((s) => resetDailyAnchor(s, this.ctx(), body));
      case "daily_check_input":
        return this.apply((s) => dailyCheckInput(s));
      case "record_daily_check":
        return this.apply((s) =>
          recordDailyCheck(s, this.ctx(), body as unknown as RecordDailyCheckRequest),
        );
      case "record_ingest_shadow":
        return this.apply((s) => recordIngestShadow(s, this.ctx(), body));
      case "precheck_ingest_shadow":
        // #971 2: read-only, so nothing to persist.
        return this.readOnly((s) => precheckIngestShadow(s, this.ctx(), body));
      case "record_ingest_verdict":
        return this.apply((s) =>
          recordIngestVerdict(s, this.ctx(), body as unknown as RecordIngestVerdictRequest),
        );
      case "record_replay":
        return this.apply((s) => recordReplay(s, this.ctx(), body));
      case "record_replay_gap":
        return this.apply((s) => recordReplayGap(s, this.ctx(), body));
      case "rollback_run_precheck":
        return this.readOnly((s) => rollbackRunPrecheck(s, this.ctx(), body));
      case "rollback_plan_input":
        return this.readOnly((s) => rollbackPlanInput(s, this.ctx(), lease, body));
      case "prod_rollback_inspect": {
        // By record, or (#1069 review) by `to_version_id` before a rollback starts.
        if (body.to_version_id === undefined)
          return this.readOnly((s) => prodRollbackInspect(s, this.ctx(), body));
        if (body.rollback_id !== undefined || body.lease_id !== undefined)
          return Response.json({ ok: false, error: "bad_rollback_id" }, { status: 400 });
        const target =
          typeof body.to_version_id === "string" && this.channels.includes("prod")
            ? this.state.versions[body.to_version_id]
            : undefined;
        const check = target
          ? await checkVersionManifest(target, this.readers[target.channel])
          : { ok: false, reasons: ["unknown target version"] };
        return this.readOnly((s) => prodRollbackPreview(s, this.ctx(), body, check));
      }
      case "prod_publish_inspect":
        return this.readOnly((s) => prodPublishInspect(s, this.now(), body));
      case "drill_skip_flip":
        return this.apply((s) => drillSkipFlip(s, this.ctx(), lease, body));
      case "pointer_read":
        // #1012: read-only, so nothing to persist.
        return this.readOnly((s) => pointerRead(s, this.channels, body));
      default:
        return new Response("Not Found", { status: 404 });
    }
  }

  /** Lease expiry and the §4.3 auto-repair (outside the lease), every 5 min. */
  async alarm(): Promise<void> {
    await this.ready;
    if (this.poisoned) return;
    // #795: the next alarm first, so a throwing tick/persist/repair never ends the 5-minute cycle.
    await this.storage.setAlarm(this.now() + PUBLISHER_LIMITS.repairIntervalMs);
    tick(this.state, this.ctx());
    await this.persist();
    await this.runRepair();
  }

  /** One repair pass: async manifest reads first, then the synchronous re-check and CAS (S4). */
  async runRepair(): Promise<RuleResult[]> {
    await this.ready;
    const results: RuleResult[] = [];
    for (const v of repairCandidates(this.state, this.now())) {
      const check = await checkVersionManifest(v, this.readers[v.channel]);
      if (this.poisoned) break;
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
      rollbacks: Object.values(s.rollbacks)
        .filter((r) => r.state !== "done")
        .map((r) => ({
          rollback_id: r.rollback_id,
          channel: r.channel,
          state: r.state,
          to_version_id: r.to_version_id,
          ...(r.held_slugs ? { held_slugs: r.held_slugs } : {}),
        })),
      unattributable: s.unattributable,
      reverted_tips: s.reverted_tips,
      daily_check: dailySummary(s),
      ingest_shadow: ingestShadowSummary(s),
      ingest_verdicts: ingestVerdictSummary(s),
      replay: replaySummary(s),
      alerts: s.alerts.slice(-20),
    };
  }
}

/**
 * #1012 (PR8f-1, D-57-30, design 57 §3.5): the pointer read for the Pages
 * Function. Read-only (never `pointerOf`, which creates a row), and the answer
 * is exactly `{ok, version_id, manifest_key}`: no epoch, cursor, queue,
 * ledger, hold or alert ever leaves through it.
 * - `channel` must be one of the DO's channels (stage 3: `shadow` only), and
 *   the body must have no other key: 400 `bad_channel` otherwise.
 * - No pointer version yet: 404 `no_pointer`.
 * - A pointer whose version row is missing or has no valid manifest key
 *   (`releases/<channel>/<stamp>-<version>.json`): 503 `pointer_incomplete`
 *   (fail closed: the Function answers 503 for P, never a guess).
 * Lives here, not in src/publisher/, so the gate's drift set is unchanged.
 */
export function pointerRead(
  s: PublisherState,
  channels: readonly Channel[],
  body: Record<string, unknown>,
): RuleResult {
  const keys = Object.keys(body);
  const channel = body.channel;
  if (
    keys.length !== 1 ||
    keys[0] !== "channel" ||
    typeof channel !== "string" ||
    !(channels as readonly string[]).includes(channel)
  ) {
    return { status: 400, body: { ok: false, error: "bad_channel" } };
  }
  const p = Object.hasOwn(s.pointer, channel) ? s.pointer[channel] : undefined;
  if (!p || p.version_id === null) return { status: 404, body: { ok: false, error: "no_pointer" } };
  const v = Object.hasOwn(s.versions, p.version_id) ? s.versions[p.version_id] : undefined;
  if (!v || v.channel !== channel || !validManifestKey(v.manifest_key, v)) {
    return { status: 503, body: { ok: false, error: "pointer_incomplete" } };
  }
  return {
    status: 200,
    body: { ok: true, version_id: v.version_id, manifest_key: v.manifest_key as string },
  };
}

function poisonedResponse(): Response {
  return Response.json({ ok: false, error: "storage_poisoned" }, { status: 503 });
}

export type PublisherBackend = (
  op: PublisherOp | PublisherInternalOp,
  body: unknown,
) => Promise<Response>;

export function productionPublisherBackend(namespace: DurableObjectNamespace): PublisherBackend {
  const stub = namespace.get(namespace.idFromName(PUBLISHER_INSTANCE_NAME));
  return (op, body) =>
    stub.fetch(`https://publisher.internal/${op}`, {
      method: op === "state" ? "GET" : "POST",
      headers: { "content-type": "application/json" },
      ...(op === "state" ? {} : { body: JSON.stringify(body) }),
    });
}
