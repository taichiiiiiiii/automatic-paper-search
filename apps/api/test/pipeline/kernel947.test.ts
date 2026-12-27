// #947 (design 57 D-57-28): the pipeline Durable Object's record of the
// Container's int8 kernel class, and the run-result route that takes it.
//
// The wrapper reports the class (localKernel()) as the first thing it does,
// before any child process. The gated tree's own commands — the only code in
// the Container that is not the image's — run only after the gate-phase lock;
// from then on the record refuses a report, so they cannot set a missing
// class or change a recorded one. A theme build's release is then refused for
// any class but x64-vnni (run-release.ts, release890's #947 tests).

import { describe, expect, it, vi } from "vitest";
import { RUN_KERNEL_PATH_PREFIX } from "../../../pipeline/src/lineage/theme/containerGateEnv.js";
import { PIPELINE_RESULT_HOST } from "../../src/pipeline/container-env.js";
import type { PipelineRunRecord } from "../../src/pipeline/container-run.js";
import { recordGatePhase } from "../../src/pipeline/gate-phase.js";
import {
  kernelOfPath,
  kernelRefusal,
  PIPELINE_INT8_KERNELS,
  PIPELINE_KERNEL_PATH_PREFIX,
  type PipelineInt8Kernel,
  recordRunKernel,
} from "../../src/pipeline/run-kernel.js";
import { handleRunResult } from "../../src/pipeline/run-result.js";

vi.mock("cloudflare:workers", () => {
  class DurableObject {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  }
  class WorkerEntrypoint {}
  return { DurableObject, WorkerEntrypoint };
});

const TIP = "a".repeat(40);
const TREE = "b".repeat(40);
const RUN = { doId: "do-1", runId: "r1" };

function record(extra: Partial<PipelineRunRecord> = {}): PipelineRunRecord {
  return {
    runId: "r1",
    lane: "background",
    startedAt: 1,
    slot: "shadow-0",
    gate: { tip: TIP, tree: TREE },
    ...extra,
  };
}

function memStore(initial: PipelineRunRecord | null) {
  let cur = initial;
  return {
    get: async () => cur,
    put: async (r: PipelineRunRecord) => {
      cur = r;
    },
    peek: () => cur,
  };
}

describe("#947: the run record takes the kernel once, before the gate phase", () => {
  it("the path is the wrapper's; the classes are #902's two plus unknown", () => {
    expect(PIPELINE_KERNEL_PATH_PREFIX).toBe(RUN_KERNEL_PATH_PREFIX);
    expect([...PIPELINE_INT8_KERNELS]).toEqual(["x64-vnni", "x64-maddubs", "unknown"]);
    expect(kernelOfPath("/v1/kernel/x64-vnni")).toBe("x64-vnni");
    for (const bad of ["/v1/kernel/", "/v1/kernel/x64-VNNI", "/v1/kernel/x64-vnni/", "/v1/kernelx"])
      expect(kernelOfPath(bad), bad).toBeNull();
  });

  it("records the first report with its time; the same class again is ok, another is refused", async () => {
    const store = memStore(record());
    expect(await recordRunKernel(store, "r1", "x64-vnni", () => 42)).toEqual({
      ok: true,
      kernel: "x64-vnni",
    });
    expect(store.peek()).toMatchObject({ int8Kernel: "x64-vnni", int8KernelAt: 42 });
    expect(await recordRunKernel(store, "r1", "x64-vnni", () => 43)).toMatchObject({ ok: true });
    expect(store.peek()!.int8KernelAt).toBe(42);
    expect(await recordRunKernel(store, "r1", "x64-maddubs", () => 44)).toEqual({
      ok: false,
      error: "kernel_recorded",
    });
    expect(store.peek()!.int8Kernel).toBe("x64-vnni");
  });

  it("a non-vnni first report sticks: a later 'x64-vnni' (from the gated tree, say) cannot overwrite it", async () => {
    const store = memStore(record());
    await recordRunKernel(store, "r1", "x64-maddubs", () => 1);
    expect((await recordRunKernel(store, "r1", "x64-vnni", () => 2)).ok).toBe(false);
    expect(store.peek()!.int8Kernel).toBe("x64-maddubs");
    expect(kernelRefusal(store.peek()!)).toBe("int8_kernel_not_vnni");
  });

  it("the gated tree's commands cannot report: after the gate-phase lock a missing kernel stays missing", async () => {
    const store = memStore(record());
    expect((await recordGatePhase(store, "r1", () => 5)).ok).toBe(true);
    expect(await recordRunKernel(store, "r1", "x64-vnni", () => 6)).toEqual({
      ok: false,
      error: "gate_phase_started",
    });
    expect(store.peek()!.int8Kernel).toBeUndefined();
    expect(kernelRefusal(store.peek()!)).toBe("int8_kernel_unrecorded");
  });

  it("refused for another run, an ended run, after the summary or after a release upload began", async () => {
    const cases: Array<[PipelineRunRecord | null, string]> = [
      [null, "stale_run"],
      [record({ runId: "r0" }), "stale_run"],
      [record({ endedAt: 9 }), "run_ended"],
      [
        record({
          summary: {
            schema: "pipeline-run-summary-v1",
            exitCode: 0,
            status: null,
            nodes: null,
            edges: null,
            gate: null,
            duration: 1,
          },
        }),
        "summary_recorded",
      ],
      [
        record({
          release: { objects: [{ sha256: "c".repeat(64), bytes: 1, git_blob: TIP, stored: true }] },
        }),
        "release_started",
      ],
    ];
    for (const [rec, error] of cases) {
      const store = memStore(rec);
      expect(await recordRunKernel(store, "r1", "x64-vnni", () => 1), error).toEqual({
        ok: false,
        error,
      });
      expect(store.peek()?.int8Kernel, error).toBeUndefined();
    }
  });

  it("kernelRefusal: only a recorded x64-vnni passes", () => {
    expect(kernelRefusal({ int8Kernel: "x64-vnni" })).toBeNull();
    expect(kernelRefusal({ int8Kernel: "x64-maddubs" })).toBe("int8_kernel_not_vnni");
    expect(kernelRefusal({ int8Kernel: "unknown" })).toBe("int8_kernel_unknown");
    expect(kernelRefusal({})).toBe("int8_kernel_unrecorded");
  });
});

describe("#947: the run-result host takes the report", () => {
  const url = (k: string, q = "") =>
    `http://${PIPELINE_RESULT_HOST}${PIPELINE_KERNEL_PATH_PREFIX}${k}${q}`;
  const noSummary = async () => ({ ok: true }) as const;
  const call = (req: Request, seen: unknown[], answer = { ok: true as const }) =>
    handleRunResult(req, RUN, noSummary, undefined, undefined, undefined, {
      report: async (p, kernel: PipelineInt8Kernel) => {
        seen.push([p, kernel]);
        return answer.ok ? { ok: true, kernel } : (answer as never);
      },
    });

  it("POST /v1/kernel/<class> records it for this run (204); a refusal is 409 with the reason", async () => {
    const seen: unknown[] = [];
    expect((await call(new Request(url("x64-maddubs"), { method: "POST" }), seen)).status).toBe(
      204,
    );
    expect(seen).toEqual([[RUN, "x64-maddubs"]]);
    const refused = await handleRunResult(
      new Request(url("x64-vnni"), { method: "POST" }),
      RUN,
      noSummary,
      undefined,
      undefined,
      undefined,
      { report: async () => ({ ok: false, error: "gate_phase_started" }) },
    );
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ ok: false, error: "gate_phase_started" });
  });

  it("an unknown class or a query is 404, GET is 405, unregistered props are 403 — none records", async () => {
    const seen: unknown[] = [];
    expect((await call(new Request(url("avx512"), { method: "POST" }), seen)).status).toBe(404);
    expect(
      (await call(new Request(url("x64-vnni", "?x=1"), { method: "POST" }), seen)).status,
    ).toBe(404);
    expect((await call(new Request(url("x64-vnni")), seen)).status).toBe(405);
    const unregistered = await handleRunResult(
      new Request(url("x64-vnni"), { method: "POST" }),
      {},
      noSummary,
      undefined,
      undefined,
      undefined,
      {
        report: async () => {
          seen.push("called");
          return { ok: true, kernel: "x64-vnni" };
        },
      },
    );
    expect(unregistered.status).toBe(403);
    expect(seen).toEqual([]);
  });
});

describe("#947: worker.ts wires the report to the run's Durable Object", () => {
  it("RunResult hands POST /v1/kernel/<class> to the DO named by its props; the DO stores it in the run record", async () => {
    const { PipelineContainer, RunResult } = await import("../../src/pipeline/worker.js");
    const storage = new Map<string, unknown>([["run", record()]]);
    const ctx = {
      container: { running: false },
      id: { toString: () => "do-1" },
      storage: {
        get: async (k: string) => storage.get(k),
        put: async (k: string, v: unknown) => {
          storage.set(k, v);
        },
      },
      blockConcurrencyWhile: <T>(fn: () => Promise<T>) => fn(),
      waitUntil: () => {},
    };
    const dobj = new PipelineContainer(ctx as never, {} as never);
    const asked: string[] = [];
    const rr = new (RunResult as unknown as new () => unknown)() as {
      env: unknown;
      ctx: unknown;
      fetch(r: Request): Promise<Response>;
    };
    rr.env = {
      PIPELINE: {
        idFromString: (id: string) => {
          asked.push(id);
          return id;
        },
        get: () => dobj,
      },
    };
    rr.ctx = { props: RUN };
    const res = await rr.fetch(
      new Request(`http://${PIPELINE_RESULT_HOST}${PIPELINE_KERNEL_PATH_PREFIX}x64-maddubs`, {
        method: "POST",
      }),
    );
    expect(res.status).toBe(204);
    expect(asked).toEqual(["do-1"]);
    expect(storage.get("run")).toMatchObject({ runId: "r1", int8Kernel: "x64-maddubs" });
    // the gated tree, later, cannot turn it into x64-vnni
    const again = await rr.fetch(
      new Request(`http://${PIPELINE_RESULT_HOST}${PIPELINE_KERNEL_PATH_PREFIX}x64-vnni`, {
        method: "POST",
      }),
    );
    expect(again.status).toBe(409);
    expect((storage.get("run") as PipelineRunRecord).int8Kernel).toBe("x64-maddubs");
  });
});
