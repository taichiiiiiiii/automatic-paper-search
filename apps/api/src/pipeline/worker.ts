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
//  - default fetch: /api/pipeline/{start,status,stop}, 404 unless
//    PIPELINE_ENABLED is "1" (routes.ts).

import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import type { EgressLogEvent } from "../egress/index.js";
import type { PipelineEnv, PipelineRunSpec, PipelineSlot } from "./container-env.js";
import {
  type ContainerControl,
  type PipelineRunRecord,
  pipelineStatus,
  type RunStore,
  recordRunSummary,
  type StartGate,
  startPipelineRun,
  stopPipelineRun,
} from "./container-run.js";
import { handleEgressDeny, handleEgressRequest } from "./egress-entry.js";
import { handlePipelineRequest, type PipelineSlotBackend } from "./routes.js";
import {
  type DeliverResult,
  handleRunResult,
  type RunResultProps,
  type RunSummary,
} from "./run-result.js";

const globalFetch = (request: Request) => fetch(request);
const logEgress = (event: EgressLogEvent) => console.log(JSON.stringify({ egress: event }));

interface EgressProps {
  registeredHost: string;
}

export class Egress extends WorkerEntrypoint<PipelineEnv, EgressProps> {
  override async fetch(request: Request): Promise<Response> {
    return handleEgressRequest(request, this.env, this.ctx.props, globalFetch, logEgress);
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
  override async fetch(request: Request): Promise<Response> {
    return handleRunResult(request, this.ctx.props, async (props, summary) => {
      const ns = this.env.PIPELINE;
      if (!ns) throw new TypeError("PIPELINE binding missing");
      const stub = ns.get(ns.idFromString(props.doId)) as unknown as PipelineStub;
      return stub.recordSummary(props.runId, summary);
    });
  }
}

const RUN_KEY = "run";

interface PipelineExports {
  Egress: (options: { props: EgressProps }) => Fetcher;
  EgressDeny: Fetcher;
  RunResult: (options: { props: RunResultProps }) => Fetcher;
}

export class PipelineContainer extends DurableObject<PipelineEnv> {
  /** #817 L3: one start at a time (container-run.ts StartGate). */
  private readonly gate: StartGate = { starting: false };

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
    };
  }

  async start(spec: PipelineRunSpec) {
    const exports = (this.ctx as unknown as { exports: PipelineExports }).exports;
    // #817 L3: no other event (a second start, stop, status, the alarm)
    // runs on this object until the start sequence has finished; the
    // StartGate inside startPipelineRun is the same guarantee in testable
    // form. The sequence is a few intercept RPCs + storage writes, far
    // below blockConcurrencyWhile's 30 s limit. A throw escaping the
    // callback would reset this object, so startPipelineRun logs (never
    // throws) anything that fails after container.start() (#819).
    return this.ctx.blockConcurrencyWhile(() =>
      startPipelineRun(
        {
          container: this.container(),
          entrypoints: {
            egressFor: (host) => exports.Egress({ props: { registeredHost: host } }),
            deny: exports.EgressDeny,
            runResult: (runId) =>
              exports.RunResult({ props: { doId: this.ctx.id.toString(), runId } }),
          },
          store: this.store(),
          env: this.env,
          gate: this.gate,
          now: Date.now,
          log: (line) => console.log(line),
        },
        spec,
      ),
    );
  }

  async status() {
    return pipelineStatus({ container: this.container(), store: this.store() });
  }

  /** #841: the wrapper's summary, via the RunResult intercept. */
  async recordSummary(runId: string, summary: RunSummary): Promise<DeliverResult> {
    return recordRunSummary(this.store(), runId, summary);
  }

  async stop() {
    return stopPipelineRun(
      { container: this.container(), store: this.store(), gate: this.gate, now: Date.now },
      "stopped",
    );
  }

  /** The hard ceiling (PIPELINE_MAX_RUN_MS after start). */
  override async alarm(): Promise<void> {
    const r = await stopPipelineRun(
      { container: this.container(), store: this.store(), gate: this.gate, now: Date.now },
      "timed_out",
    );
    // Unreachable under blockConcurrencyWhile; throwing makes the runtime
    // retry the alarm rather than lose the ceiling.
    if (!r.ok) throw new Error("pipeline alarm fired during a start; retrying");
  }
}

interface PipelineStub {
  start(spec: PipelineRunSpec): Promise<{ status: number; body: Record<string, unknown> }>;
  status(): Promise<Record<string, unknown>>;
  stop(): Promise<Record<string, unknown>>;
  recordSummary(runId: string, summary: RunSummary): Promise<DeliverResult>;
}

export default {
  async fetch(request: Request, env: PipelineEnv): Promise<Response> {
    return handlePipelineRequest(request, env, (slot: PipelineSlot): PipelineSlotBackend => {
      if (!env.PIPELINE) throw new TypeError("PIPELINE binding missing");
      const ns = env.PIPELINE;
      return ns.get(ns.idFromName(slot)) as unknown as PipelineStub;
    });
  },
} satisfies ExportedHandler<PipelineEnv>;
