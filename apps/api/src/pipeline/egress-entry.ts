// The outbound-intercept entrypoint's logic (#816, design 56 §1.4): what
// `Egress.fetch` in worker.ts runs for one request from the Container.
// Pure (no `cloudflare:workers` import) so it is unit-tested in Node.

import { type PacerBackend, productionPacerBackend } from "../durable/pacer-object.js";
import {
  createEgressHandlerFromEnv,
  type EgressFetch,
  type EgressLogEvent,
} from "../egress/index.js";
import { egressPacerEnabled, type PipelineEnv } from "./container-env.js";
import { type EgressPhase, egressRunOf } from "./gate-phase.js";

/** The Pacer backend of the egress hook: null (hook off) unless
 * EGRESS_PACER_ENABLED is "1"; then the cross-script PACER binding, or —
 * when that binding is missing — a backend that always fails, so every
 * paced request is refused (503) instead of going out unclaimed. */
export function egressPacerBackend(env: PipelineEnv): PacerBackend | null {
  if (!egressPacerEnabled(env)) return null;
  if (!env.PACER) {
    return async () => {
      throw new TypeError("PACER binding missing");
    };
  }
  return productionPacerBackend(env.PACER);
}

function deny(reason: string, status: number): Response {
  return new Response(JSON.stringify({ ok: false, error: `egress_${reason}` }), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-paperpilot-egress": reason,
    },
  });
}

/** #895: the run's egress phase, asked of its Durable Object per request. */
export type EgressPhaseLookup = (run: { doId: string; runId: string }) => Promise<EgressPhase>;

/** One intercepted request. `registeredHost` comes from the intercept's
 * props (set per host at registration); anything else is refused.
 *
 * #895: before anything else is checked, the run's egress phase
 * (gate-phase.ts): an intercept not bound to a run (no doId/runId props),
 * a lookup that fails, or a run in its gate phase (or stale/ended) is
 * refused — the gated tree's own commands never reach the Pacer or an API
 * host. */
export async function handleEgressRequest(
  request: Request,
  env: PipelineEnv,
  props: unknown,
  fetchImpl: EgressFetch,
  log: ((event: EgressLogEvent) => void) | undefined,
  phaseOf: EgressPhaseLookup,
): Promise<Response> {
  const registeredHost =
    typeof props === "object" && props !== null
      ? (props as Record<string, unknown>).registeredHost
      : undefined;
  if (typeof registeredHost !== "string" || registeredHost === "")
    return deny("host_not_allowed", 403);
  const run = egressRunOf(props);
  if (run === null) return refusePhase(request, registeredHost, "gate_phase_unbound", 403, log);
  let phase: EgressPhase;
  try {
    phase = await phaseOf(run);
  } catch {
    return refusePhase(request, registeredHost, "gate_phase_unavailable", 503, log);
  }
  if (phase !== "open") return refusePhase(request, registeredHost, "gate_phase_locked", 403, log);
  let handle: ReturnType<typeof createEgressHandlerFromEnv>;
  try {
    handle = createEgressHandlerFromEnv(env, fetchImpl, egressPacerBackend(env), log);
  } catch {
    // e.g. EGRESS_PACER_ORIGIN collides with an allow-listed host.
    return deny("misconfigured", 503);
  }
  return handle(request, { registeredHost });
}

function refusePhase(
  request: Request,
  host: string,
  reason: "gate_phase_locked" | "gate_phase_unbound" | "gate_phase_unavailable",
  status: number,
  log: ((event: EgressLogEvent) => void) | undefined,
): Response {
  if (log !== undefined) {
    let path = "-";
    try {
      path = new URL(request.url).pathname;
    } catch {
      path = "-";
    }
    log({
      outcome: "refused",
      reason,
      host,
      method: request.method,
      path,
      status,
      keyInjected: false,
      strippedHeaders: [],
    });
  }
  // The body is never read: release it.
  void request.body?.cancel().catch(() => {});
  return deny(reason, status);
}

/** The catch-all intercept: every host that is not allow-listed. */
export function handleEgressDeny(): Response {
  return deny("host_not_allowed", 403);
}
