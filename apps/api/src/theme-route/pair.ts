// #1108 (design 57 §19.9.3 "how A and V end", §19.9.6): the pair of Containers
// as the Workflow and the patrol use it: the service binding's three methods,
// what a status means, and "stop until it is settled".

import type { HandoffReason } from "../lib/route-ledger.js";
import type {
  RoutedFailure,
  RoutedRequest,
  RoutedRunView,
  RoutedStarted,
  RoutedStatus,
  RoutedStopped,
} from "../pipeline/routed-runs.js";

/** `env.ROUTED_RUNS`: the entrypoint `RoutedRuns` of the pipeline Worker. */
export interface RoutedRunsService {
  start(request: RoutedRequest): Promise<RoutedStarted | RoutedFailure>;
  status(request: { request_id: string }): Promise<RoutedStatus | RoutedFailure>;
  stop(request: { request_id: string }): Promise<RoutedStopped | RoutedFailure>;
}

export type PairVerdict =
  /** Both work, or the end is not written yet. */
  | { kind: "wait" }
  /** Probably a late record: a failure when it still says so after `GRACE_MS`. */
  | { kind: "grace"; reason: HandoffReason; detail: string }
  | { kind: "failed"; reason: HandoffReason; detail: string }
  | { kind: "verified"; version_id: string; manifest_key: string; slot: string; run_id: string };

export const GRACE_MS = 60_000;

const ENDED_BADLY: readonly unknown[] = ["failed", "stopped", "timed_out"];
const lost = (run: RoutedRunView) => run.holds !== "this" && run.starting !== "this";

/**
 * Reads `run.outcome` and `verifyWait.error`. Never `candidate.state`, which
 * stays `pending` for ever when A was stopped, and never V's
 * `verify_marker_missing`, which hides why V has no source.
 */
export function judgePair({ a, v }: Pick<RoutedStatus, "a" | "v">): PairVerdict {
  const failed = (reason: HandoffReason, detail: string): PairVerdict => ({
    kind: "failed",
    reason,
    detail,
  });
  const waitError = v.verifyWait?.error;
  if (ENDED_BADLY.includes(a.run?.outcome))
    return failed("a_failed", waitError ?? `a_${a.run?.outcome}`);
  if (waitError !== undefined) return failed("v_failed", waitError);
  if (ENDED_BADLY.includes(v.run?.outcome)) return failed("v_failed", `v_${v.run?.outcome}`);
  // Another run took the slot: what this one wrote there can not be read again.
  if (lost(a)) return failed("a_failed", "a_result_lost");
  if (lost(v)) return failed("v_failed", "v_result_lost");

  if (v.run?.outcome === "exited") {
    const { release } = v;
    if (release?.state === "written" || release?.state === "exists") {
      const { version_id, key } = release;
      return version_id !== null && key !== null
        ? { kind: "verified", version_id, manifest_key: key, slot: v.slot, run_id: v.run_id }
        : failed("v_failed", "release_unnamed");
    }
    if (release?.state !== "skipped")
      return { kind: "grace", reason: "v_failed", detail: "release_pending" };
    const gate = v.summary?.gate_verdict;
    if (gate?.reason === "code_drift") return failed("code_drift", "code_drift");
    if (gate?.verdict === "fail") return failed("gate_not_pass", "gate_not_pass");
    const why = gate?.reason ?? release.reason;
    return failed("v_failed", why && why !== "verify_marker_missing" ? why : "no_release");
  }
  if (v.run?.outcome === "unknown")
    return { kind: "grace", reason: "v_failed", detail: "v_unknown" };
  if (a.run?.outcome === "unknown")
    return { kind: "grace", reason: "a_failed", detail: "a_unknown" };
  // A skipped candidate reaches V as `verifyWait.error`.
  if (a.run?.outcome === "exited" && (a.candidate === null || a.candidate.state === "pending"))
    return { kind: "grace", reason: "a_failed", detail: "candidate_missing" };
  return { kind: "wait" };
}

/** One stop. False = not settled (a start on its way, no answer): call again. */
export async function stopPair(runs: RoutedRunsService, requestId: string): Promise<boolean> {
  try {
    return (await runs.stop({ request_id: requestId })).ok === true;
  } catch {
    return false;
  }
}
