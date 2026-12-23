// #895 (follow-up of #896): the egress gate-phase lock of a gated run.
//
// A gated run's wrapper (apps/pipeline containerRunCli.ts) runs the gated
// tree's OWN commands (release/gate G1–G10, e.g. G8's vitest data tests) in
// the Container, after the theme CLI has finished. Those commands need no
// network: T's tarball is already downloaded and restored before runGate
// starts. #896 removed the run env (Pacer URL/token, key placeholders) from
// their env, but the egress intercepts stayed open, so a gated tree that
// reached the Pacer or an API host anyway (its own code decides) would still
// spend production Pacer slots and API budget (gate-ss-202612232207: dozens
// of Pacer reservations, 0 S2 calls).
//
// So, just before runGate, the wrapper POSTs `/v1/phase/gate` to the
// run-result host. The Durable Object records `gatePhaseAt` in the run
// record (storage, so it survives an instance restart), and from then on
// every request through an `Egress` intercept of that run — the Pacer
// origin and every API host (S2, OpenAlex, arXiv, Crossref, DBLP, GitHub
// REST, Groq, HF, codeload) — is refused 403 `gate_phase_locked` for the
// rest of the run. Only the run-result host (a separate entrypoint: the
// release objects, outputs and the summary) stays reachable.
//
// Fail-closed everywhere:
//  - an Egress intercept without doId/runId props → refused;
//  - the Durable Object lookup throws → refused (503);
//  - no record, another run's record, or an ended run → "locked";
//  - the wrapper does not run the gate when the lock is not acknowledged
//    (gate_verdict reason `egress_lock_failed`).
//
// Pure (no `cloudflare:workers` import) so it is unit-tested in Node.

import type { PipelineRunRecord, RunStore } from "./container-run.js";

/** The wrapper's lock request (apps/pipeline containerGateEnv.ts
 * RUN_GATE_PHASE_PATH; a test pins the two equal). */
export const PIPELINE_GATE_PHASE_PATH = "/v1/phase/gate";

export type EgressPhase = "open" | "locked";

export type GatePhaseResult =
  | { ok: true; lockedAt: number }
  | { ok: false; error: "stale_run" | "run_ended" | "no_gate" | "summary_recorded" };

/**
 * Locks the egress of `runId` (idempotent: a second call keeps the first
 * time). Only the stored, still-open, gated run whose summary has not been
 * recorded yet may lock (the gate runs before the summary).
 */
export async function recordGatePhase(
  store: Pick<RunStore, "get" | "put">,
  runId: string,
  now: () => number,
): Promise<GatePhaseResult> {
  const cur = await store.get();
  if (cur === null || cur.runId !== runId) return { ok: false, error: "stale_run" };
  if (cur.endedAt !== undefined) return { ok: false, error: "run_ended" };
  if (cur.gate === undefined) return { ok: false, error: "no_gate" };
  if (cur.gatePhaseAt !== undefined) return { ok: true, lockedAt: cur.gatePhaseAt };
  if (cur.summary !== undefined) return { ok: false, error: "summary_recorded" };
  const lockedAt = now();
  await store.put({ ...cur, gatePhaseAt: lockedAt });
  return { ok: true, lockedAt };
}

/**
 * Whether `runId`'s Egress intercepts may forward. Anything but the stored,
 * still-open run before its gate phase is "locked" (fail-closed: a stale
 * Container of an older run, or a record that is gone, gets nothing).
 */
export function egressPhaseFor(record: PipelineRunRecord | null, runId: string): EgressPhase {
  if (record === null || record.runId !== runId) return "locked";
  if (record.endedAt !== undefined) return "locked";
  if (record.gatePhaseAt !== undefined) return "locked";
  return "open";
}

/** Props an Egress intercept is registered with (worker.ts). */
export interface EgressRunProps {
  registeredHost: string;
  /** The PipelineContainer's id (`ctx.id.toString()`). */
  doId: string;
  runId: string;
}

/** The run an Egress intercept belongs to, or null (→ refused). */
export function egressRunOf(props: unknown): { doId: string; runId: string } | null {
  if (typeof props !== "object" || props === null) return null;
  const p = props as Record<string, unknown>;
  if (typeof p.doId !== "string" || p.doId === "") return null;
  if (typeof p.runId !== "string" || p.runId === "") return null;
  return { doId: p.doId, runId: p.runId };
}
