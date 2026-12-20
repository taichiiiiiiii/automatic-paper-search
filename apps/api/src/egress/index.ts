// Egress policy for the stage 2 pipeline Container (design 56 §1.4, #758
// PR3). Wired (#816, PR4) only into the separate pipeline Worker
// `paperpilot-pipeline` (apps/api/wrangler.pipeline.jsonc,
// src/pipeline/worker.ts: one `Egress` intercept per allow-listed host with
// `props.registeredHost`, then a catch-all deny); the production Worker
// paperpilot-themes does not import this module.

import type { PacerBackend } from "../durable/pacer-object.js";
import { createEgressHandler, type EgressDeps, type EgressFetch } from "./handler.js";
import { pacerHookFromBackend } from "./pacer-hook.js";
import { buildEgressPolicy, EGRESS_SECRET_NAMES, type EgressSecrets } from "./policy.js";

export * from "./handler.js";
export * from "./pacer-hook.js";
export * from "./policy.js";

/** Worker env the egress reads (secrets via `wrangler secret put`, owner). */
export interface EgressEnv {
  EGRESS_S2_API_KEY?: string;
  EGRESS_OPENALEX_API_KEY?: string;
  EGRESS_GROQ_API_KEY?: string;
  EGRESS_GITHUB_TOKEN?: string;
  PACER_TOKEN?: string;
  /** `https://<pacer worker>` (origin only). Unset = the Pacer host is not
   * reachable from the Container. */
  EGRESS_PACER_ORIGIN?: string;
}

export function egressSecretsFromEnv(env: EgressEnv): EgressSecrets {
  const out: EgressSecrets = {};
  for (const name of EGRESS_SECRET_NAMES) {
    const value = env[name];
    if (typeof value === "string" && value.trim() !== "") out[name] = value.trim();
  }
  return out;
}

export function egressDepsFromEnv(
  env: EgressEnv,
  fetchImpl: EgressFetch,
  pacerBackend: PacerBackend | null,
  log?: EgressDeps["log"],
): EgressDeps {
  return {
    policy: buildEgressPolicy(env.EGRESS_PACER_ORIGIN),
    secrets: egressSecretsFromEnv(env),
    fetchImpl,
    pacer: pacerBackend ? pacerHookFromBackend(pacerBackend) : null,
    log,
  };
}

export function createEgressHandlerFromEnv(
  env: EgressEnv,
  fetchImpl: EgressFetch,
  pacerBackend: PacerBackend | null,
  log?: EgressDeps["log"],
) {
  return createEgressHandler(egressDepsFromEnv(env, fetchImpl, pacerBackend, log));
}
