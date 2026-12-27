// #947 (design 57 D-57-28): the int8 kernel class of the CPU a pipeline
// Container runs on, as the pipeline Durable Object records it.
//
// The q8 topic-embedding model's int8 matmul runs on a different onnxruntime
// kernel per CPU (#902): `x64-vnni` sums exactly, `x64-maddubs` saturates,
// and ~1 % of the topic-gate decisions flip between the two. Published data
// is the `x64-vnni` side (#905 ★D). So a theme build — the only run kind
// whose output contains embeddings computed in the Container — may become a
// release only when its Container is `x64-vnni`.
//
// Who says which kernel it is: the wrapper (the image's containerRunCli.ts,
// `localKernel()` over /proc/cpuinfo) POSTs `/v1/kernel/<class>` (no body)
// to the run-result host as the FIRST thing it does, before it spawns the
// theme CLI or restores T. The Durable Object stores it in the run record
// once. The gated tree's own commands (G8 vitest, …) are the only code in the
// Container that is not the image's, and they run only after the gate-phase
// lock (`gatePhaseAt`, gate-phase.ts); from then on the record refuses a
// kernel report (`gate_phase_started`), so they can neither set a missing
// kernel nor change a recorded one. The run's release manifest and its
// refusal take the class from this record (run-release.ts), never from the
// draft, the verdict or the summary — the parts the gated tree could post
// first.
//
// Pure (no `cloudflare:workers` import) so it is unit-tested in Node.

import type { RunStore } from "./container-run.js";

/** The wrapper's report path prefix (apps/pipeline containerRunCli.ts
 * RUN_KERNEL_PATH_PREFIX; a test pins the two equal). */
export const PIPELINE_KERNEL_PATH_PREFIX = "/v1/kernel/";

/** The classes a report may name: #902's two plus `unknown` (no cpuinfo, no
 * AVX2, not x64 — `int8KernelClass()` answered null). */
export const PIPELINE_INT8_KERNELS = ["x64-vnni", "x64-maddubs", "unknown"] as const;
export type PipelineInt8Kernel = (typeof PIPELINE_INT8_KERNELS)[number];

/** The only class whose computed embeddings may be published (#905 ★D). */
export const PUBLISHABLE_INT8_KERNEL: PipelineInt8Kernel = "x64-vnni";

/** The kernel a report path names, or null (bad path → 404). */
export function kernelOfPath(pathname: string): PipelineInt8Kernel | null {
  if (!pathname.startsWith(PIPELINE_KERNEL_PATH_PREFIX)) return null;
  const k = pathname.slice(PIPELINE_KERNEL_PATH_PREFIX.length);
  return (PIPELINE_INT8_KERNELS as readonly string[]).includes(k)
    ? (k as PipelineInt8Kernel)
    : null;
}

export type KernelReportResult =
  | { ok: true; kernel: PipelineInt8Kernel }
  | {
      ok: false;
      error:
        | "stale_run"
        | "run_ended"
        | "summary_recorded"
        | "gate_phase_started"
        | "release_started"
        | "kernel_recorded";
    };

/**
 * Records `runId`'s kernel class. Only the stored, still-open run before its
 * gate phase, before any release upload and before its summary may report;
 * a second report of the same class answers ok (a retried POST), another
 * class is refused (`kernel_recorded`, the first stays).
 */
export async function recordRunKernel(
  store: Pick<RunStore, "get" | "put">,
  runId: string,
  kernel: PipelineInt8Kernel,
  now: () => number,
): Promise<KernelReportResult> {
  const cur = await store.get();
  if (cur === null || cur.runId !== runId) return { ok: false, error: "stale_run" };
  if (cur.endedAt !== undefined) return { ok: false, error: "run_ended" };
  if (cur.int8Kernel !== undefined)
    return cur.int8Kernel === kernel
      ? { ok: true, kernel }
      : { ok: false, error: "kernel_recorded" };
  if (cur.summary !== undefined) return { ok: false, error: "summary_recorded" };
  if (cur.gatePhaseAt !== undefined) return { ok: false, error: "gate_phase_started" };
  const r = cur.release;
  if (r !== undefined && (r.objects.length > 0 || r.draft !== undefined))
    return { ok: false, error: "release_started" };
  // #1052: the same for a candidate-mode run's ungated candidate.
  const c = cur.candidate;
  if (c !== undefined && (c.objects.length > 0 || c.draft !== undefined))
    return { ok: false, error: "release_started" };
  await store.put({ ...cur, int8Kernel: kernel, int8KernelAt: now() });
  return { ok: true, kernel };
}

/** Why a theme build's release is refused for its kernel (null = publishable). */
export type KernelRefusal =
  | "int8_kernel_unrecorded"
  | "int8_kernel_unknown"
  | "int8_kernel_not_vnni";

export function kernelRefusal(record: { int8Kernel?: PipelineInt8Kernel }): KernelRefusal | null {
  const k = record.int8Kernel;
  if (k === undefined) return "int8_kernel_unrecorded";
  if (k === PUBLISHABLE_INT8_KERNEL) return null;
  return k === "unknown" ? "int8_kernel_unknown" : "int8_kernel_not_vnni";
}
