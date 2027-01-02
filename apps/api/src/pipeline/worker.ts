// Entry of the stage 2 pipeline Worker `paperpilot-pipeline`
// (wrangler.pipeline.jsonc, #816, design 56 §1.3/§1.4/§4.1). NOT the
// production Worker: apps/api/wrangler.jsonc (paperpilot-themes, deployed by
// Workers Builds on every develop merge) never reads this file, so merging
// it changes nothing in production. It is deployed only by an explicit
// `wrangler deploy -c wrangler.pipeline.jsonc` (operator, design 56 §5.4).
//
// Runtime wiring only; every rule lives in the pure modules next to it:
//  - Egress / EgressDeny: the outbound intercepts (egress-entry.ts →
//    ../egress/), one Egress per allow-listed host with
//    `props.registeredHost`, EgressDeny for everything else.
//  - PipelineContainer: the container-enabled Durable Object (one per
//    slot, PIPELINE_SLOTS = the instance ceiling); container-run.ts.
//  - RunResult: #841 the run-result intercept (run-result.ts), registered
//    per run for the Container-only hostname PIPELINE_RESULT_HOST; it hands
//    the wrapper's summary to the run's Durable Object. No route reaches it.
//    #845: the same intercept takes the run's output files (PUT
//    /v1/output/<name>); the Durable Object writes them to the private R2
//    bucket SHADOW_R2 under shadow/<slot>/<runId>/ (run-output.ts).
//    #890: and a gated run's release version (PUT /v1/release/object/<sha>,
//    /v1/release/draft): objects/sha256/* and, after the summary with a
//    passing verdict, releases/shadow/*.json (run-release.ts). No pointer,
//    no Publisher DO, no ref, no publication.
//  - RoutedRuns: #1108 start / status / stop of one fixed pair of runs
//    (routed-runs.ts), for a Worker that declares a service binding to this
//    named entrypoint. It has no `fetch` and no URL, and does not read
//    PIPELINE_ENABLED.
//  - PrivateLedger: #1203 the ledger of private builds and its patrol
//    (private-object.ts). Bound by nothing and switched off.
//  - default fetch: /api/pipeline/{start,status,stop}, 404 unless
//    PIPELINE_ENABLED is "1" (routes.ts). The only public surface.

import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { type EgressLogEvent, egressSecretsFromEnv } from "../egress/index.js";
import {
  PIPELINE_SLOTS,
  type PipelineEnv,
  type PipelineRunSpec,
  type PipelineSlot,
} from "./container-env.js";
import {
  type ContainerControl,
  type PipelineRunRecord,
  pipelineAlarm,
  pipelineStatus,
  type RunStore,
  reconcileEndedRun,
  recordRunSummary,
  resumeInactivityTimeout,
  type StartGate,
  settleAfterSummary,
  startPipelineRun,
  stopPipelineRun,
  tombstonesToPrune,
} from "./container-run.js";
import {
  type PermitAnswer,
  type PermitAsk,
  type PermitLedger,
  type PermitNews,
  privateReserve,
  readCostPermit,
  reportPermit,
  SlotPermits,
  takePermit,
  viewPermits,
} from "./cost-permit.js";
import { handleEgressDeny, handleEgressRequest } from "./egress-entry.js";
import {
  type EgressPhase,
  type EgressRunProps,
  egressPhaseFor,
  type GatePhaseResult,
  recordGatePhase,
} from "./gate-phase.js";
import {
  PRIVATE_HOLD_KEY,
  type PrivateSlotBackend,
  privateRefusal,
  publicPairStarting,
  readHold,
} from "./private-pair.js";
import {
  addRoutedStop,
  claimRoutedPair,
  pipelineImageCommit,
  ROUTED_LEDGER_KEY,
  ROUTED_SOURCE_SLOT,
  ROUTED_STOPS_KEY,
  type RoutedDeps,
  type RoutedLedgerView,
  type RoutedRequest,
  type RoutedSlotBackend,
  type RoutedSlotStart,
  type RoutedSlotStop,
  type RoutedSlotView,
  readRoutedLedger,
  readRoutedStops,
  routedPairStatus,
  routedRunIds,
  routedSlotBusy,
  startRoutedPair,
  stopRoutedPair,
  viewRoutedLedger,
} from "./routed-runs.js";
import { handlePipelineRequest, type PipelineSlotBackend } from "./routes.js";
import {
  finalizeCandidate,
  type ParsedCandidateRequest,
  recordCandidateDraft,
  recordCandidateObject,
  type StoreCandidateResult,
} from "./run-candidate.js";
import { type ImageCodeReportResult, recordRunImageCode } from "./run-code.js";
import { type KernelReportResult, type PipelineInt8Kernel, recordRunKernel } from "./run-kernel.js";
import {
  finalizeShadowManifest,
  InflightOutputs,
  type PipelineOutputName,
  recordRunOutput,
  type StoreOutputResult,
} from "./run-output.js";
import {
  finalizeShadowRelease,
  type ParsedReleaseRequest,
  RecordEdits,
  recordReleaseDraft,
  recordReleaseObject,
  type StoreReleaseResult,
} from "./run-release.js";
import {
  type DeliverResult,
  handleRunResult,
  type RunResultProps,
  type RunSummary,
} from "./run-result.js";
import {
  isSnapshotRequest,
  type SnapshotBucket,
  type SnapshotLookup,
  serveSnapshot,
  snapshotForRun,
} from "./run-snapshot.js";
import {
  isVerifyRequest,
  serveVerifySource,
  type VerifyBucket,
  type VerifyLookup,
} from "./run-verify.js";
import {
  advanceVerifyWait,
  peekVerifySource,
  type VerifyPeek,
  verifyLookupWithWait,
} from "./run-verify-wait.js";

export { PrivateLedger } from "./private-object.js";

const globalFetch = (request: Request) => fetch(request);
const logEgress = (event: EgressLogEvent) => console.log(JSON.stringify({ egress: event }));

/** #895: `doId`/`runId` bind the intercept to its run (gate-phase lock). */
type EgressProps = EgressRunProps;

export class Egress extends WorkerEntrypoint<PipelineEnv, EgressProps> {
  override async fetch(request: Request): Promise<Response> {
    return handleEgressRequest(
      request,
      this.env,
      this.ctx.props,
      globalFetch,
      logEgress,
      // #895: every request asks the run's Durable Object (fail-closed:
      // a missing binding or a failed call throws → refused).
      (run) => {
        const ns = this.env.PIPELINE;
        if (!ns) throw new TypeError("PIPELINE binding missing");
        const stub = ns.get(ns.idFromString(run.doId)) as unknown as PipelineStub;
        return stub.egressPhase(run.runId);
      },
    );
  }
}

export class EgressDeny extends WorkerEntrypoint<PipelineEnv> {
  override fetch(): Response {
    return handleEgressDeny();
  }
}

/** #841: reached only through the per-run intercept of
 * PIPELINE_RESULT_HOST (props set by the Durable Object). */
export class RunResult extends WorkerEntrypoint<PipelineEnv, RunResultProps> {
  private stub(props: RunResultProps): PipelineStub {
    const ns = this.env.PIPELINE;
    if (!ns) throw new TypeError("PIPELINE binding missing");
    return ns.get(ns.idFromString(props.doId)) as unknown as PipelineStub;
  }

  override async fetch(request: Request): Promise<Response> {
    // #849: the run's offline snapshot (GET /v1/snapshot): the Durable
    // Object says which object belongs to this run, R2 streams it.
    let url: URL | null = null;
    try {
      url = new URL(request.url);
    } catch {
      url = null;
    }
    const props = this.ctx.props as Partial<RunResultProps> | undefined;
    if (
      url !== null &&
      isSnapshotRequest(url) &&
      typeof props?.doId === "string" &&
      props.doId !== "" &&
      typeof props.runId === "string" &&
      props.runId !== ""
    ) {
      const p = props as RunResultProps;
      const bucket = this.env.SHADOW_R2;
      return serveSnapshot(
        request,
        url,
        () => this.stub(p).snapshotFor(p.runId),
        bucket?.get === undefined ? undefined : (bucket as unknown as Pick<SnapshotBucket, "get">),
      );
    }
    // #1044: a verify run's source (A's release manifest and its objects): the
    // Durable Object says which release belongs to this run; the bytes come
    // from R2 and are checked against the pinned sha256s here.
    if (
      url !== null &&
      isVerifyRequest(url) &&
      typeof props?.doId === "string" &&
      props.doId !== "" &&
      typeof props.runId === "string" &&
      props.runId !== ""
    ) {
      const p = props as RunResultProps;
      const bucket = this.env.SHADOW_R2;
      return serveVerifySource(
        request,
        url,
        () => this.stub(p).verifySourceFor(p.runId),
        bucket?.get === undefined ? undefined : (bucket as unknown as VerifyBucket),
      );
    }
    const secrets = Object.values(egressSecretsFromEnv(this.env));
    if (typeof this.env.PIPELINE_TOKEN === "string") secrets.push(this.env.PIPELINE_TOKEN);
    return handleRunResult(
      request,
      this.ctx.props,
      (props, summary) => this.stub(props).recordSummary(props.runId, summary),
      // #845: the run's output tree → R2 (shadow/<slot>/<runId>/<name>).
      {
        secrets,
        deliver: (props, name, bytes, sha256) =>
          this.stub(props).storeOutput(props.runId, name, bytes, sha256),
      },
      // #890: the gated run's release objects and draft.
      {
        secrets,
        deliver: (props, upload) => this.stub(props).storeRelease(props.runId, upload),
      },
      // #895: the gate-phase lock (the wrapper, just before runGate).
      { lock: (props) => this.stub(props).lockGatePhase(props.runId) },
      // #947: the wrapper's startup int8 kernel report (before the gate phase).
      { report: (props, kernel) => this.stub(props).recordKernel(props.runId, kernel) },
      // #1027 (review M1): an image-form wrapper's record digest (before the gate phase).
      { report: (props, digest) => this.stub(props).recordImageCode(props.runId, digest) },
      // #1052: a candidate-mode run's ungated candidate (objects, then the draft).
      {
        secrets,
        deliver: (props, upload) => this.stub(props).storeCandidate(props.runId, upload),
      },
    );
  }
}

const RUN_KEY = "run";
/** #906: storage key prefix of a consumed runId (tombstone). */
const CONSUMED_RUN_PREFIX = "consumed-run:";

interface PipelineExports {
  Egress: (options: { props: EgressRunProps }) => Fetcher;
  EgressDeny: Fetcher;
  RunResult: (options: { props: RunResultProps }) => Fetcher;
}

export class PipelineContainer extends DurableObject<PipelineEnv> {
  /** #817 L3: one start at a time (container-run.ts StartGate). */
  private readonly gate: StartGate = { starting: false };
  /** #847: output writes in flight (the manifest waits for them). */
  private readonly inflight = new InflightOutputs();
  /** #1150: release uploads arrive up to 6 at once; their record edits take turns. */
  private readonly releaseEdits = new RecordEdits();

  constructor(ctx: DurableObjectState, env: PipelineEnv) {
    super(ctx, env);
    // #869: a restarted instance (eviction while nobody called it, a
    // deploy, a runtime move) starts WITHOUT the inactivity timeout that
    // the starting instance set, and the runtime then stops the running
    // Container shortly after this instance goes idle (SIGTERM, exit 143).
    // The documented remedy: set it again in the constructor when the
    // container is already running, before any request runs.
    const container = ctx.container as unknown as ContainerControl | undefined;
    if (container?.running) {
      void ctx.blockConcurrencyWhile(() => this.keepAlive());
    }
  }

  /** #869: re-applies the inactivity timeout when the Container runs. */
  private keepAlive(): Promise<boolean> {
    return resumeInactivityTimeout({
      container: this.container(),
      log: (line) => console.log(line),
    });
  }

  private container(): ContainerControl {
    const c = this.ctx.container;
    if (!c) throw new TypeError("PipelineContainer has no container (wrangler containers entry)");
    return c as unknown as ContainerControl;
  }

  private store(): RunStore {
    const storage = this.ctx.storage;
    return {
      get: async () => (await storage.get<PipelineRunRecord>(RUN_KEY)) ?? null,
      put: (record) => storage.put(RUN_KEY, record),
      clear: async () => {
        await storage.delete(RUN_KEY);
      },
      setAlarm: (at) => storage.setAlarm(at),
      deleteAlarm: () => storage.deleteAlarm(),
      // #906: runId tombstones (one small key per attempt that reached the
      // intercept registration; the value is when it was consumed).
      // #907 review: pruned after each write (tombstonesToPrune: older than
      // the TTL, or beyond the newest RUN_ID_TOMBSTONE_KEEP), so the keys
      // stay bounded; a failed prune never fails the start.
      consumeRunId: async (runId) => {
        const now = Date.now();
        await storage.put(`${CONSUMED_RUN_PREFIX}${runId}`, now);
        try {
          const all = await storage.list({ prefix: CONSUMED_RUN_PREFIX });
          const prune = tombstonesToPrune(all, now);
          // storage.delete takes at most 128 keys per call.
          for (let i = 0; i < prune.length; i += 128) await storage.delete(prune.slice(i, i + 128));
        } catch (error) {
          console.log(
            `pipeline: runId tombstone prune failed (${error instanceof Error ? error.message : String(error)})`,
          );
        }
      },
      runIdConsumed: async (runId) =>
        (await storage.get(`${CONSUMED_RUN_PREFIX}${runId}`)) !== undefined,
    };
  }

  // ---- #1194: the cost permit (cost-permit.ts) ----

  /** This slot's permits; undefined while the switch is off. */
  private permits(): SlotPermits | undefined {
    const { mode } = readCostPermit(this.env);
    if (mode === "off") return undefined;
    return new SlotPermits({
      mode,
      kv: this.ctx.storage.kv,
      ledger: () => this.permitLedger(),
      slot: async () => ({
        record: await this.store().get(),
        running: this.container().running,
        ...(this.gate.runId !== undefined ? { starting: this.gate.runId } : {}),
      }),
      background: (work) => this.ctx.waitUntil(work),
      now: Date.now,
      attempt: () => crypto.randomUUID(),
      log: (line) => console.log(line),
    });
  }

  /** shadow-0's object; itself without a call when this is it. */
  private permitLedger(): PermitLedger {
    const ns = this.env.PIPELINE;
    if (!ns) throw new TypeError("PIPELINE binding missing");
    const id = ns.idFromName(ROUTED_SOURCE_SLOT);
    return id.toString() === this.ctx.id.toString()
      ? this
      : (ns.get(id) as unknown as PipelineStub);
  }

  /** The ledger's three calls (meaningful on shadow-0 only). */
  async costTake(ask: PermitAsk, enforce: boolean): Promise<PermitAnswer> {
    return takePermit(this.ctx.storage.kv, ask, enforce, Date.now());
  }

  async costReport(ask: PermitAsk, news: PermitNews): Promise<void> {
    reportPermit(this.ctx.storage.kv, ask, news);
  }

  /** #1203: a private lineage's money, all of it, when it is accepted ... */
  async costReserve(buildId: string, day: string): Promise<PermitAnswer> {
    return takePermit(this.ctx.storage.kv, privateReserve(buildId, day), true, Date.now());
  }

  /** ... and what it did not use, back. */
  async costReserveClose(buildId: string, day: string): Promise<void> {
    const ask = privateReserve(buildId, day);
    reportPermit(this.ctx.storage.kv, ask, { state: "released", ms: 0 });
  }

  async costState(): Promise<ReturnType<typeof viewPermits>> {
    return viewPermits(this.ctx.storage.kv, Date.now());
  }

  /** Reports this slot's finished runs now. */
  async settlePermits(): Promise<void> {
    await this.permits()?.sweep();
  }

  async start(spec: PipelineRunSpec) {
    const exports = (this.ctx as unknown as { exports: PipelineExports }).exports;
    // #817 L3: the StartGate inside startPipelineRun serialises starts and
    // refuses stop / alarm / the /status reconcile while one runs. #901:
    // NOT inside blockConcurrencyWhile any more: the first start after a
    // deploy waits on the new image's first boot for over its 30 s limit,
    // and the runtime then reset this object mid-start (503, no Container,
    // the record left open). Each runtime call of the start is bounded
    // instead (PIPELINE_START_STEP_TIMEOUT_MS); anything that fails after
    // container.start() is logged, never thrown (#819).
    const permit = this.permits();
    return startPipelineRun(
      {
        container: this.container(),
        entrypoints: {
          // #895: bound to the run (doId + runId) for the gate-phase lock;
          // without a runId the props are incomplete and every request is
          // refused (egress-entry.ts).
          egressFor: (host, runId) =>
            exports.Egress({
              props: { registeredHost: host, doId: this.ctx.id.toString(), runId: runId ?? "" },
            }),
          deny: exports.EgressDeny,
          runResult: (runId) =>
            exports.RunResult({ props: { doId: this.ctx.id.toString(), runId } }),
        },
        store: this.store(),
        env: this.env,
        gate: this.gate,
        now: Date.now,
        log: (line) => console.log(line),
        ...(this.env.SHADOW_R2 !== undefined ? { bucket: this.env.SHADOW_R2 } : {}),
        ...(permit !== undefined ? { permit } : {}),
        // #1203: a slot that a private build holds takes that build's runs only.
        refusal: async () => {
          const holder = readHold(await this.ctx.storage.get(PRIVATE_HOLD_KEY), Date.now());
          return privateRefusal(spec, holder, readCostPermit(this.env).mode);
        },
      },
      spec,
    );
  }

  async status() {
    await this.keepAlive();
    // #849: a Container that ended unobserved gets its record closed here
    // (from the summary's exit code, else unknown) before it is reported.
    await reconcileEndedRun({
      container: this.container(),
      store: this.store(),
      gate: this.gate,
      now: Date.now,
    });
    this.permits()?.sweepLater();
    return pipelineStatus({ container: this.container(), store: this.store() });
  }

  /** #849: the snapshot of the running run (run-result GET /v1/snapshot). */
  async snapshotFor(runId: string): Promise<SnapshotLookup> {
    return snapshotForRun(await this.store().get(), runId);
  }

  /**
   * #1044 (prefetch): what a waiting V's wait step needs. A's outcome comes
   * from A's own Durable Object (the slot's object, DO-to-DO), A's release
   * from R2 (run-verify-wait.ts).
   */
  private verifyWaitDeps() {
    const ns = this.env.PIPELINE;
    return {
      store: this.store(),
      peek: (slot: PipelineSlot, runId: string): Promise<VerifyPeek> => {
        if (!ns) throw new TypeError("PIPELINE binding missing");
        return (ns.get(ns.idFromName(slot)) as unknown as PipelineStub).verifyPeek(runId);
      },
      bucket: this.env.SHADOW_R2 as unknown as VerifyBucket | undefined,
      now: Date.now,
      log: (line: string) => console.log(line),
    };
  }

  /** #1044: the verify source of the running verify run (run-result GET /v1/verify/*);
   * a waiting prefetch V takes one wait step first. */
  async verifySourceFor(runId: string): Promise<VerifyLookup> {
    return verifyLookupWithWait(this.verifyWaitDeps(), runId);
  }

  /**
   * #1044 (prefetch): A's side of a wait, asked by a V on the other slot's
   * object (never reachable from a Container): whether `runId` is this slot's
   * stored run and how far it got, its consumed runId, or another run's start
   * time. Reconciles first, like /status, so an end nobody observed is seen.
   */
  async verifyPeek(runId: string): Promise<VerifyPeek> {
    if (typeof runId !== "string" || !/^[A-Za-z0-9_-]{1,48}$/.test(runId))
      throw new TypeError("verifyPeek: bad runId");
    await this.keepAlive();
    await reconcileEndedRun({
      container: this.container(),
      store: this.store(),
      gate: this.gate,
      now: Date.now,
    });
    const consumed = await this.ctx.storage.get<number>(`${CONSUMED_RUN_PREFIX}${runId}`);
    return peekVerifySource(
      await this.store().get(),
      runId,
      typeof consumed === "number" ? consumed : null,
    );
  }

  /** #841: the wrapper's summary, via the RunResult intercept. */
  async recordSummary(runId: string, summary: RunSummary): Promise<DeliverResult> {
    await this.keepAlive();
    const r = await recordRunSummary(this.store(), runId, summary, Date.now);
    if (r.ok) {
      // #849: close the record now if the Container already ended, else
      // bring the alarm forward so it is closed soon after the exit.
      try {
        await settleAfterSummary(
          { container: this.container(), store: this.store(), gate: this.gate, now: Date.now },
          runId,
        );
      } catch (error) {
        console.log(
          `pipeline: run ${runId} settle after summary failed (${error instanceof Error ? error.message : String(error)}); the ceiling alarm still applies`,
        );
      }
      // #845: the manifest next to the run's R2 files (keys + sha256 +
      // summary). #847: the summary is recorded first (no later upload is
      // accepted), then the in-flight writes are awaited (up to
      // PIPELINE_MANIFEST_DRAIN_MS), then only the stored entries are
      // listed. Runs after the answer (waitUntil) so the wrapper's summary
      // POST never waits on R2. Observation only: a failure never changes
      // the answer.
      // #890: the release manifest first (after the in-flight object
      // writes; only for a passing, bound, complete draft), then the run's
      // own manifest. Observation only, like the manifest.
      // #1052: a candidate-mode run's ungated candidate before both (its run
      // manifest names the outcome); a no-op (null) for every other run.
      const done = finalizeCandidate(
        { store: this.store(), bucket: this.env.SHADOW_R2, inflight: this.inflight, now: Date.now },
        runId,
      )
        .then(
          (c) => {
            if (c !== null)
              console.log(
                `pipeline: run ${runId} ungated candidate ${c.state ?? "pending"}${c.reason ? ` (${c.reason})` : ""}${c.key ? ` ${c.key}` : ""}`,
              );
          },
          (error: unknown) => {
            console.log(
              `pipeline: run ${runId} candidate not written (${error instanceof Error ? error.message : String(error)})`,
            );
          },
        )
        .then(() =>
          finalizeShadowRelease(
            {
              store: this.store(),
              bucket: this.env.SHADOW_R2,
              inflight: this.inflight,
              now: Date.now,
            },
            runId,
          ),
        )
        .then(
          (r) => {
            if (r !== null)
              console.log(
                `pipeline: run ${runId} release ${r.state ?? "pending"}${r.reason ? ` (${r.reason})` : ""}${r.key ? ` ${r.key}` : ""}`,
              );
          },
          (error: unknown) => {
            console.log(
              `pipeline: run ${runId} release not written (${error instanceof Error ? error.message : String(error)})`,
            );
          },
        )
        .then(() =>
          finalizeShadowManifest(
            { store: this.store(), bucket: this.env.SHADOW_R2, inflight: this.inflight },
            runId,
          ),
        )
        .then(
          (m) => {
            if (!m.drained)
              console.log(`pipeline: run ${runId} manifest written with writes still in flight`);
          },
          (error: unknown) => {
            console.log(
              `pipeline: run ${runId} manifest not written (${error instanceof Error ? error.message : String(error)})`,
            );
          },
        );
      this.ctx.waitUntil(done);
    }
    return r;
  }

  /** #895: whether the run's Egress intercepts may forward (gate-phase.ts). */
  async egressPhase(runId: string): Promise<EgressPhase> {
    return egressPhaseFor(await this.store().get(), runId);
  }

  /** #895: the wrapper enters the gate phase (run-result /v1/phase/gate). */
  async lockGatePhase(runId: string): Promise<GatePhaseResult> {
    const r = await recordGatePhase(this.store(), runId, Date.now);
    if (r.ok) console.log(`pipeline: run ${runId} gate phase: egress locked`);
    return r;
  }

  /** #947: the wrapper's int8 kernel class (run-result /v1/kernel/<class>). */
  async recordKernel(runId: string, kernel: PipelineInt8Kernel): Promise<KernelReportResult> {
    const r = await recordRunKernel(this.store(), runId, kernel, Date.now);
    console.log(
      `pipeline: run ${runId} int8 kernel ${kernel}: ${r.ok ? "recorded" : `refused ${r.error}`}`,
    );
    return r;
  }

  /** #1027 (review M1): the image-form wrapper's record digest (run-result /v1/code/<sha256>). */
  async recordImageCode(runId: string, digest: string): Promise<ImageCodeReportResult> {
    const r = await recordRunImageCode(this.store(), runId, digest, Date.now);
    console.log(
      `pipeline: run ${runId} image code ${digest.slice(0, 12)}: ${r.ok ? "recorded" : `refused ${r.error}`}`,
    );
    return r;
  }

  /** #845: one output file of the running run → R2 (run-output.ts). */
  async storeOutput(
    runId: string,
    name: PipelineOutputName,
    bytes: Uint8Array,
    sha256: string,
  ): Promise<StoreOutputResult> {
    return this.inflight.track(
      recordRunOutput(
        { store: this.store(), bucket: this.env.SHADOW_R2 },
        runId,
        name,
        bytes,
        sha256,
      ),
    );
  }

  /** #890: one release object or the draft of the running gated run (run-release.ts). */
  async storeRelease(
    runId: string,
    upload: Extract<ParsedReleaseRequest, { ok: true }>,
  ): Promise<StoreReleaseResult> {
    if (upload.kind === "draft") return recordReleaseDraft(this.store(), runId, upload.draft);
    return this.inflight.track(
      recordReleaseObject(
        { store: this.store(), bucket: this.env.SHADOW_R2, edits: this.releaseEdits },
        runId,
        upload.sha256,
        upload.bytes,
      ),
    );
  }

  /** #1052: one candidate object or the draft of the running candidate-mode run (run-candidate.ts). */
  async storeCandidate(
    runId: string,
    upload: Extract<ParsedCandidateRequest, { ok: true }>,
  ): Promise<StoreCandidateResult> {
    if (upload.kind === "draft")
      return recordCandidateDraft(this.store(), runId, upload.draft, Date.now);
    return this.inflight.track(
      recordCandidateObject(
        { store: this.store(), bucket: this.env.SHADOW_R2 },
        runId,
        upload.sha256,
        upload.bytes,
      ),
    );
  }

  async stop() {
    const stopped = await stopPipelineRun(
      {
        container: this.container(),
        store: this.store(),
        gate: this.gate,
        now: Date.now,
        log: (line) => console.log(line),
      },
      "stopped",
    );
    this.permits()?.sweepLater();
    return stopped;
  }

  // ---- #1108: RoutedRuns' side of a slot (routed-runs.ts) ----

  /** #1203: a private build other than `runId`'s holds this slot. */
  private heldFromPublic(runId: string): boolean {
    const holder = readHold(this.ctx.storage.kv.get(PRIVATE_HOLD_KEY), Date.now());
    return holder !== null && !Object.values(routedRunIds(holder)).includes(runId);
  }

  /** #1203: this slot for a private build, unless anything else has or is about to
   * get it. From the gate to the write there is no await. */
  async holdPrivate(buildId: string): Promise<boolean> {
    const { kv } = this.ctx.storage;
    // Stopped for good (stopRun): a hold that arrives after it is nobody's.
    for (const runId of Object.values(routedRunIds(buildId)))
      if ((await this.store().runIdConsumed?.(runId)) === true) return false;
    const record = await this.store().get();
    const now = Date.now();
    const holder = readHold(kv.get(PRIVATE_HOLD_KEY), now);
    if (holder !== null) return holder === buildId;
    const { running } = this.container();
    if (routedSlotBusy({ record, running, starting: this.gate.starting, now })) return false;
    if (publicPairStarting(readRoutedLedger(kv.get(ROUTED_LEDGER_KEY)), now)) return false;
    kv.put(PRIVATE_HOLD_KEY, { build_id: buildId, at: now });
    return true;
  }

  async releasePrivate(buildId: string): Promise<void> {
    const { kv } = this.ctx.storage;
    if (readHold(kv.get(PRIVATE_HOLD_KEY), Date.now()) === buildId) kv.delete(PRIVATE_HOLD_KEY);
  }

  /** Read-only: the slot, seen from one named run. */
  async routedView(runId: string): Promise<RoutedSlotView> {
    // Closes a record whose end nobody observed, like /status.
    const status = await this.status();
    const { run, running } = status;
    const { starting } = this.gate;
    return {
      holds: run === null ? "none" : run.runId === runId ? "this" : "other",
      starting: !starting ? "none" : this.gate.runId === runId ? "this" : "other",
      busy:
        routedSlotBusy({ record: run, running, starting, now: Date.now() }) ||
        this.heldFromPublic(runId),
      status: run?.runId === runId ? status : null,
    };
  }

  /**
   * Starts one run of a pair, or answers that the slot already holds it. With
   * `claim` the request is counted first, in this object. The checks from
   * `busy` to the start's own gate run without an await, so two requests can
   * never both be counted for one slot.
   */
  async startRouted(spec: PipelineRunSpec, claim: RoutedRequest | null): Promise<RoutedSlotStart> {
    if (spec.routed === undefined) throw new TypeError("startRouted: not a routed spec");
    const view = await this.routedView(spec.runId);
    if (view.starting === "this") return { ok: false, error: "starting" };
    if (view.holds === "this" && view.status?.run)
      return { ok: true, started: false, startedAt: view.status.run.startedAt };
    if ((await this.store().runIdConsumed?.(spec.runId)) === true)
      return { ok: false, error: "run_id_used" };
    const record = await this.store().get();
    const { running } = this.container();
    const { starting } = this.gate;
    if (
      routedSlotBusy({ record, running, starting, now: Date.now() }) ||
      this.heldFromPublic(spec.runId)
    )
      return { ok: false, error: starting && this.gate.runId === spec.runId ? "starting" : "busy" };
    if (claim !== null) {
      const { kv } = this.ctx.storage;
      const c = claimRoutedPair(
        readRoutedLedger(kv.get(ROUTED_LEDGER_KEY)),
        readRoutedStops(kv.get(ROUTED_STOPS_KEY)),
        claim,
        Date.now(),
      );
      if (!c.ok) return c;
      if (c.entries !== null) kv.put(ROUTED_LEDGER_KEY, c.entries);
    }
    const r = await this.start(spec);
    return r.body.ok
      ? { ok: true, started: true, startedAt: r.body.startedAt }
      : { ok: false, error: r.body.error };
  }

  /** Stops `runId` and nothing else (container-run.ts stopPipelineRun). */
  async stopRun(runId: string): Promise<RoutedSlotStop> {
    const stopped = await stopPipelineRun(
      {
        container: this.container(),
        store: this.store(),
        gate: this.gate,
        now: Date.now,
        log: (line) => console.log(line),
      },
      "stopped",
      runId,
    );
    this.permits()?.sweepLater();
    return stopped;
  }

  /** The day's count and this request's entry (meaningful on shadow-0 only). */
  async routedLedger(requestId: string): Promise<RoutedLedgerView> {
    const { kv } = this.ctx.storage;
    return viewRoutedLedger(
      readRoutedLedger(kv.get(ROUTED_LEDGER_KEY)),
      readRoutedStops(kv.get(ROUTED_STOPS_KEY)),
      requestId,
      Date.now(),
    );
  }

  async stopRoutedRequest(requestId: string): Promise<void> {
    const { kv } = this.ctx.storage;
    const entries = readRoutedLedger(kv.get(ROUTED_LEDGER_KEY));
    const entry = entries.find((e) => e.request_id === requestId);
    if (entry?.stopped_at !== undefined) return;
    if (entry === undefined) {
      // Not counted yet: its start may still be on its way, or be repeated
      // after the run id's tombstone is gone.
      const stops = readRoutedStops(kv.get(ROUTED_STOPS_KEY));
      kv.put(ROUTED_STOPS_KEY, addRoutedStop(stops, requestId, Date.now()));
      return;
    }
    entry.stopped_at = Date.now();
    kv.put(ROUTED_LEDGER_KEY, entries);
  }

  /** The hard ceiling (container-run.ts runCeiling after start). */
  override async alarm(): Promise<void> {
    await this.keepAlive();
    // #849: before the ceiling a still-running Container re-arms the alarm
    // (PIPELINE_SETTLE_MS); an ended one has its record closed.
    // #904 review: during a start it re-arms (now + PIPELINE_SETTLE_MS)
    // and returns instead of throwing into the runtime's alarm retries.
    try {
      await pipelineAlarm({
        container: this.container(),
        store: this.store(),
        gate: this.gate,
        now: Date.now,
        // #1044 (prefetch): a waiting V peeks A at every alarm too.
        advanceVerify: (runId) => advanceVerifyWait(this.verifyWaitDeps(), runId),
      });
    } finally {
      // #1194: also when destroy() failed: the run goes on and costs more.
      this.permits()?.sweepLater();
    }
  }
}

interface PipelineStub extends RoutedSlotBackend, PrivateSlotBackend, PermitLedger {
  costState(): Promise<ReturnType<typeof viewPermits>>;
  settlePermits(): Promise<void>;
  snapshotFor(runId: string): Promise<SnapshotLookup>;
  verifySourceFor(runId: string): Promise<VerifyLookup>;
  verifyPeek(runId: string): Promise<VerifyPeek>;
  start(spec: PipelineRunSpec): Promise<{ status: number; body: Record<string, unknown> }>;
  status(): Promise<Record<string, unknown>>;
  stop(): Promise<Record<string, unknown>>;
  recordSummary(runId: string, summary: RunSummary): Promise<DeliverResult>;
  egressPhase(runId: string): Promise<EgressPhase>;
  lockGatePhase(runId: string): Promise<GatePhaseResult>;
  recordKernel(runId: string, kernel: PipelineInt8Kernel): Promise<KernelReportResult>;
  recordImageCode(runId: string, digest: string): Promise<ImageCodeReportResult>;
  storeOutput(
    runId: string,
    name: PipelineOutputName,
    bytes: Uint8Array,
    sha256: string,
  ): Promise<StoreOutputResult>;
  storeRelease(
    runId: string,
    upload: Extract<ParsedReleaseRequest, { ok: true }>,
  ): Promise<StoreReleaseResult>;
  storeCandidate(
    runId: string,
    upload: Extract<ParsedCandidateRequest, { ok: true }>,
  ): Promise<StoreCandidateResult>;
}

/** #1108: a module function, not a method: every method of an entrypoint class
 * is callable over RPC. */
function routedDeps(env: PipelineEnv): RoutedDeps {
  return {
    slot: (slot) => {
      const ns = env.PIPELINE;
      if (!ns) throw new TypeError("PIPELINE binding missing");
      return ns.get(ns.idFromName(slot)) as unknown as PipelineStub;
    },
    imageCommit: pipelineImageCommit(env),
    now: Date.now,
    log: (line) => console.log(line),
  };
}

/** #1194: the switch as this Worker reads it, and the months' numbers. */
async function costPermitState(env: PipelineEnv) {
  const { mode, setting } = readCostPermit(env);
  if (mode === "off") return { ok: true as const, mode, setting, months: [] };
  try {
    const ns = env.PIPELINE;
    if (!ns) throw new TypeError("PIPELINE binding missing");
    const stub = (slot: PipelineSlot) => ns.get(ns.idFromName(slot)) as unknown as PipelineStub;
    // What a slot could not report yet stays held: the numbers are only higher.
    await Promise.allSettled(PIPELINE_SLOTS.map((slot) => stub(slot).settlePermits()));
    return { ok: true as const, mode, setting, months: await stub(ROUTED_SOURCE_SLOT).costState() };
  } catch {
    return { ok: false as const, mode, setting, error: "unavailable" };
  }
}

/**
 * #1108 (D-57-51): the unattended entrance. Exactly these five RPC methods;
 * no `fetch`, so it answers no HTTP request even over a binding.
 */
export class RoutedRuns extends WorkerEntrypoint<PipelineEnv> {
  /** `{request_id, theme, tip, tree}` → A and V started, once. */
  async start(request: unknown) {
    return startRoutedPair(routedDeps(this.env), request);
  }

  /** #1187: the same request → A started, once; `start` then adds V. */
  async startSource(request: unknown) {
    return startRoutedPair(routedDeps(this.env), request, "source");
  }

  /** `{request_id}` → both runs, the slots, the image's commit. */
  async status(request: unknown) {
    return routedPairStatus(routedDeps(this.env), request);
  }

  /** `{request_id}` → its own runs stopped, never another request's. */
  async stop(request: unknown) {
    return stopRoutedPair(routedDeps(this.env), request);
  }

  /** #1194: read-only, numbers only (the operator's `cost`). */
  async costPermit() {
    return costPermitState(this.env);
  }
}

export default {
  async fetch(request: Request, env: PipelineEnv): Promise<Response> {
    return handlePipelineRequest(
      request,
      env,
      (slot: PipelineSlot): PipelineSlotBackend => {
        if (!env.PIPELINE) throw new TypeError("PIPELINE binding missing");
        const ns = env.PIPELINE;
        return ns.get(ns.idFromName(slot)) as unknown as PipelineStub;
      },
      // #849: PUT /api/pipeline/snapshot streams into the shadow bucket.
      env.SHADOW_R2 as unknown as SnapshotBucket | undefined,
    );
  },
} satisfies ExportedHandler<PipelineEnv>;
