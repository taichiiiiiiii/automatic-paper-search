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

/** One intercepted request. `registeredHost` comes from the intercept's
 * props (set per host at registration); anything else is refused. */
export async function handleEgressRequest(
  request: Request,
  env: PipelineEnv,
  props: unknown,
  fetchImpl: EgressFetch,
  log?: (event: EgressLogEvent) => void,
): Promise<Response> {
  const registeredHost =
    typeof props === "object" && props !== null
      ? (props as Record<string, unknown>).registeredHost
      : undefined;
  if (typeof registeredHost !== "string" || registeredHost === "")
    return deny("host_not_allowed", 403);
  let handle: ReturnType<typeof createEgressHandlerFromEnv>;
  try {
    handle = createEgressHandlerFromEnv(env, fetchImpl, egressPacerBackend(env), log);
  } catch {
    // e.g. EGRESS_PACER_ORIGIN collides with an allow-listed host.
    return deny("misconfigured", 503);
  }
  return handle(request, { registeredHost });
}

/** The catch-all intercept: every host that is not allow-listed. */
export function handleEgressDeny(): Response {
  return deny("host_not_allowed", 403);
}
