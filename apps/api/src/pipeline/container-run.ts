// Stage 2 pipeline Container control (design 56 §1.3/§1.4, #816): what the
// PipelineContainer Durable Object does, written against small interfaces
// so the order of the calls (intercepts BEFORE start, specific hosts BEFORE
// the catch-all deny, `enableInternet: false`, the CA entrypoint, the hard
// ceiling) is unit-tested without the Workers runtime. `worker.ts` adapts
// `ctx.container` / `ctx.exports` / `ctx.storage` to these.

import { buildEgressPolicy, egressInterceptHosts } from "../egress/index.js";
import {
  PIPELINE_INSTANCE,
  PIPELINE_MAX_RUN_MS,
  type PipelineEnv,
  type PipelineRunSpec,
  pipelineContainerEnv,
  pipelineEntrypoint,
} from "./container-env.js";

/** The subset of the runtime's `Container` used here. */
export interface ContainerControl {
  readonly running: boolean;
  readonly images: Record<string, string>;
  start(options: {
    image: string;
    enableInternet: boolean;
    entrypoint: string[];
    env: Record<string, string>;
    instance: typeof PIPELINE_INSTANCE;
    labels: Record<string, string>;
  }): void;
  monitor(): Promise<void>;
  destroy(error?: unknown): Promise<void>;
  setInactivityTimeout(durationMs: number): Promise<void>;
  interceptOutboundHttp(addr: string, binding: Fetcher): Promise<void>;
  interceptOutboundHttps(addr: string, binding: Fetcher): Promise<void>;
  interceptAllOutboundHttp(binding: Fetcher): Promise<void>;
}

/** `ctx.exports.Egress({ props: { registeredHost } })` / `ctx.exports.EgressDeny`. */
export interface EgressEntrypoints {
  egressFor(host: string): Fetcher;
  deny: Fetcher;
}

/** What survives in the Durable Object's storage between requests. */
export interface PipelineRunRecord {
  runId: string;
  lane: string;
  startedAt: number;
  /** Absent while running / unknown. */
  endedAt?: number;
  outcome?: "exited" | "failed" | "stopped" | "timed_out";
}

export interface RunStore {
  get(): Promise<PipelineRunRecord | null>;
  put(record: PipelineRunRecord): Promise<void>;
  /** Removes the record (rollback of a start that never ran). */
  clear(): Promise<void>;
  setAlarm(at: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}

/**
 * #817 review L3: one start at a time per Durable Object. The flag lives on
 * the (single, live) Durable Object instance and is set synchronously
 * before the first `await`, so a second `start` that arrives while the
 * first awaits the intercept registration sees it and gets a 409 instead of
 * starting a second Container (`container.running` is still false then).
 * `stop` during a start is refused the same way (it would otherwise mark a
 * run ended and delete its ceiling alarm just before `start()` runs it).
 * worker.ts additionally runs `start` inside `blockConcurrencyWhile`.
 */
export interface StartGate {
  starting: boolean;
}

/** Registers the egress intercepts: one per allow-listed host (HTTPS and
 * HTTP, each with its own `registeredHost`, so the handler can refuse a
 * Host header that differs from the TLS server name), THEN the catch-all
 * deny for every other host (a specific host registered after a `*` rule
 * would never be reached — Cloudflare's handler precedence). */
export async function registerEgressIntercepts(
  container: Pick<
    ContainerControl,
    "interceptOutboundHttp" | "interceptOutboundHttps" | "interceptAllOutboundHttp"
  >,
  entrypoints: EgressEntrypoints,
  hosts: readonly string[],
): Promise<void> {
  for (const host of hosts) {
    const handler = entrypoints.egressFor(host);
    await container.interceptOutboundHttps(host, handler);
    // HTTP goes to the same handler, which refuses it (https only): a key
    // can never leave in clear text.
    await container.interceptOutboundHttp(host, handler);
  }
  await container.interceptOutboundHttps("*", entrypoints.deny);
  await container.interceptAllOutboundHttp(entrypoints.deny);
}

/**
 * #819 (#817 re-review): deletes the ceiling alarm only while the stored
 * record still belongs to `runId` (or no record exists). A Durable Object
 * has ONE alarm: when another run's start wrote its record and alarm while
 * this run's stop / exit handler was awaiting (destroy() opens the input
 * gate), deleting unconditionally would leave that new Container without
 * its hard ceiling.
 */
export async function deleteAlarmIfRun(
  store: Pick<RunStore, "get" | "deleteAlarm">,
  runId: string | undefined,
): Promise<void> {
  const cur = await store.get();
  if (cur === null || cur.runId === runId) await store.deleteAlarm();
}

export type StartResult =
  | { status: 202; body: { ok: true; runId: string; startedAt: number } }
  | { status: 409; body: { ok: false; error: "already_running" | "starting" } }
  | {
      status: 503;
      body: {
        ok: false;
        error: "pacer_origin_missing" | "pacer_token_missing" | "image_missing" | "start_failed";
      };
    };

export async function startPipelineRun(
  deps: {
    container: ContainerControl;
    entrypoints: EgressEntrypoints;
    store: RunStore;
    env: PipelineEnv;
    gate: StartGate;
    now: () => number;
    log?: (line: string) => void;
  },
  spec: PipelineRunSpec,
): Promise<StartResult> {
  const { container, store, env, gate } = deps;
  // L3: checked and set before the first await (see StartGate).
  if (gate.starting) return { status: 409, body: { ok: false, error: "starting" } };
  if (container.running) return { status: 409, body: { ok: false, error: "already_running" } };
  gate.starting = true;
  try {
    return await startLocked(deps, spec);
  } finally {
    gate.starting = false;
  }
}

async function startLocked(
  deps: {
    container: ContainerControl;
    entrypoints: EgressEntrypoints;
    store: RunStore;
    env: PipelineEnv;
    now: () => number;
    log?: (line: string) => void;
  },
  spec: PipelineRunSpec,
): Promise<StartResult> {
  const { container, store, env } = deps;
  const built = pipelineContainerEnv(env, spec);
  if (!built.ok) return { status: 503, body: { ok: false, error: built.error } };
  const image = container.images.base;
  if (typeof image !== "string" || image === "")
    return { status: 503, body: { ok: false, error: "image_missing" } };
  const hosts = egressInterceptHosts(buildEgressPolicy(env.EGRESS_PACER_ORIGIN));
  await registerEgressIntercepts(container, deps.entrypoints, hosts);
  const startedAt = deps.now();
  // L2: the run record and the hard-ceiling alarm exist BEFORE the
  // Container does, so no Container ever runs without its ceiling (a
  // failure after start() used to leave one running with no alarm). A
  // start() that throws rolls both back.
  const previous = await store.get();
  await store.put({ runId: spec.runId, lane: spec.lane, startedAt });
  await store.setAlarm(startedAt + PIPELINE_MAX_RUN_MS);
  try {
    container.start({
      image,
      enableInternet: false,
      entrypoint: pipelineEntrypoint(spec),
      env: built.env,
      instance: PIPELINE_INSTANCE,
      labels: { run: spec.runId.slice(0, 64), lane: spec.lane },
    });
  } catch {
    await store.deleteAlarm();
    if (previous === null) await store.clear();
    else if (previous.endedAt === undefined)
      // #819: the previous run's end was never recorded, and no Container
      // is running (start() refuses otherwise): restoring it as-is would
      // leave a record "in progress" forever. Close it like stop() does
      // for a Container that already ended.
      await store.put({ ...previous, endedAt: deps.now(), outcome: "exited" });
    else await store.put(previous);
    return { status: 503, body: { ok: false, error: "start_failed" } };
  }
  // #819: from here on the Container RUNS, with its record and ceiling
  // alarm already stored. A throw below must not escape: inside
  // blockConcurrencyWhile it would reset the Durable Object and answer the
  // operator 503 for a run that is in fact running (a retry would then get
  // 409 already_running). Log it and answer 202; the alarm still bounds it.
  const record = async (outcome: "exited" | "failed") => {
    const cur = await store.get();
    // L4: a run already ended by stop/alarm (endedAt set BEFORE destroy)
    // keeps that outcome; destroy()'s rejection of monitor() is not a
    // failure of the run.
    if (cur && cur.runId === spec.runId && cur.endedAt === undefined) {
      await store.put({ ...cur, endedAt: deps.now(), outcome });
      await deleteAlarmIfRun(store, spec.runId);
    }
  };
  const afterStart = (step: string, error: unknown) =>
    deps.log?.(
      `pipeline: run ${spec.runId} ${step} failed after start (${error instanceof Error ? error.message : String(error)}); the ceiling alarm still applies`,
    );
  try {
    container
      .monitor()
      .then(
        () => record("exited"),
        () => record("failed"),
      )
      .catch((error: unknown) => afterStart("exit record", error));
  } catch (error) {
    afterStart("monitor", error);
  }
  try {
    await container.setInactivityTimeout(PIPELINE_MAX_RUN_MS);
  } catch (error) {
    afterStart("setInactivityTimeout", error);
  }
  deps.log?.(
    `pipeline: started run ${spec.runId} lane=${spec.lane} (${hosts.length} egress hosts)`,
  );
  return { status: 202, body: { ok: true, runId: spec.runId, startedAt } };
}

export async function pipelineStatus(deps: {
  container: Pick<ContainerControl, "running">;
  store: Pick<RunStore, "get">;
}): Promise<{ ok: true; running: boolean; run: PipelineRunRecord | null }> {
  return { ok: true, running: deps.container.running, run: await deps.store.get() };
}

/** Stops the Container (operator `stop`, or the hard-ceiling alarm). */
export async function stopPipelineRun(
  deps: { container: ContainerControl; store: RunStore; gate: StartGate; now: () => number },
  outcome: "stopped" | "timed_out",
): Promise<{ ok: true; wasRunning: boolean } | { ok: false; error: "starting" }> {
  // L3: a start in progress has written its record and alarm but not yet
  // run the Container; ending that record now would leave the Container
  // about to start without its ceiling alarm. The operator retries.
  if (deps.gate.starting) return { ok: false, error: "starting" };
  const wasRunning = deps.container.running;
  const cur = await deps.store.get();
  // A Container that already ended (its exit was not recorded) is not a
  // timeout.
  const final = wasRunning || outcome === "stopped" ? outcome : "exited";
  // L4: the final outcome is written BEFORE destroy(): destroy() makes
  // monitor() reject, and that callback must find the run already ended
  // (timed_out / stopped) instead of recording "failed" first.
  if (cur && cur.endedAt === undefined)
    await deps.store.put({ ...cur, endedAt: deps.now(), outcome: final });
  if (wasRunning) await deps.container.destroy(new Error(`pipeline run ${outcome}`));
  // #819: destroy() opens the input gate; a new start may have written its
  // own record and ceiling alarm meanwhile — never delete that one.
  await deleteAlarmIfRun(deps.store, cur?.runId);
  return { ok: true, wasRunning };
}
