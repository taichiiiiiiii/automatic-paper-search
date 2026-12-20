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
  setAlarm(at: number): Promise<void>;
  deleteAlarm(): Promise<void>;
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

export type StartResult =
  | { status: 202; body: { ok: true; runId: string; startedAt: number } }
  | { status: 409; body: { ok: false; error: "already_running" } }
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
    now: () => number;
    log?: (line: string) => void;
  },
  spec: PipelineRunSpec,
): Promise<StartResult> {
  const { container, store, env } = deps;
  if (container.running) return { status: 409, body: { ok: false, error: "already_running" } };
  const built = pipelineContainerEnv(env, spec);
  if (!built.ok) return { status: 503, body: { ok: false, error: built.error } };
  const image = container.images.base;
  if (typeof image !== "string" || image === "")
    return { status: 503, body: { ok: false, error: "image_missing" } };
  const hosts = egressInterceptHosts(buildEgressPolicy(env.EGRESS_PACER_ORIGIN));
  await registerEgressIntercepts(container, deps.entrypoints, hosts);
  const startedAt = deps.now();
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
    return { status: 503, body: { ok: false, error: "start_failed" } };
  }
  await container.setInactivityTimeout(PIPELINE_MAX_RUN_MS);
  await store.put({ runId: spec.runId, lane: spec.lane, startedAt });
  await store.setAlarm(startedAt + PIPELINE_MAX_RUN_MS);
  const record = async (outcome: "exited" | "failed") => {
    const cur = await store.get();
    if (cur && cur.runId === spec.runId && cur.endedAt === undefined) {
      await store.put({ ...cur, endedAt: deps.now(), outcome });
      await store.deleteAlarm();
    }
  };
  container.monitor().then(
    () => record("exited"),
    () => record("failed"),
  );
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
  deps: { container: ContainerControl; store: RunStore; now: () => number },
  outcome: "stopped" | "timed_out",
): Promise<{ ok: true; wasRunning: boolean }> {
  const wasRunning = deps.container.running;
  if (wasRunning) await deps.container.destroy(new Error(`pipeline run ${outcome}`));
  const cur = await deps.store.get();
  // A Container that already ended (its exit was not recorded) is not a
  // timeout.
  const final = wasRunning || outcome === "stopped" ? outcome : "exited";
  if (cur && cur.endedAt === undefined)
    await deps.store.put({ ...cur, endedAt: deps.now(), outcome: final });
  await deps.store.deleteAlarm();
  return { ok: true, wasRunning };
}
