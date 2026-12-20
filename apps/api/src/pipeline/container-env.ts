// Stage 2 pipeline Worker (design 56 §1.3/§1.4/§4.1, #816, #758 PR4):
// what the Container is started with. Pure functions (no `cloudflare:workers`
// import) so every rule is unit-tested in Node; `worker.ts` is the thin
// runtime wiring.
//
// The Container never holds a key: the env carries the placeholder
// EGRESS_KEY_PLACEHOLDER under each key's name (so today's "key present →
// keyed path" code still picks the keyed path) and the outbound intercept
// (`../egress/`) replaces whatever key header the Container sends with the
// Worker secret. A placeholder is set only when the matching Worker secret
// exists, so a missing secret makes the CLI take its keyless path instead of
// collecting 503s from the intercept.

import {
  EGRESS_KEY_PLACEHOLDER,
  type EgressEnv,
  egressSecretsFromEnv,
  parsePacerOrigin,
} from "../egress/index.js";

/** Pipeline Worker env (wrangler.pipeline.jsonc + secrets). */
export interface PipelineEnv extends EgressEnv {
  /** The PipelineContainer Durable Object (container-enabled). */
  PIPELINE?: DurableObjectNamespace;
  /** Cross-script binding to paperpilot-themes' Pacer DO (egress claims). */
  PACER?: DurableObjectNamespace;
  /** Routes answer 404 unless exactly "1" (default: unset = off). */
  PIPELINE_ENABLED?: string;
  /** Bearer secret of the /api/pipeline/* routes. Unset = 503. */
  PIPELINE_TOKEN?: string;
  /** "1" = the intercept claims every paced request's Pacer reservation
   * (and the Container sends the reservation header). */
  EGRESS_PACER_ENABLED?: string;
}

/** The image's ENTRYPOINT (docker/pipeline/Dockerfile). `start()` runs the
 * given command INSTEAD of the image's ENTRYPOINT + CMD, so the command
 * always begins with this script: it points NODE_EXTRA_CA_CERTS at the
 * intercept CA (design 56 §4.1 "PR3・PR4 への注意" (a)) and then execs the
 * rest. Pinned by a test against the Dockerfile. */
export const PIPELINE_IMAGE_ENTRYPOINT = "/usr/local/bin/paperpilot-entrypoint";

/** The only program a run may start (stage 2 = shadow theme builds). */
export const PIPELINE_THEME_CLI = "apps/pipeline/src/lineage/theme/cli.ts";

/** Container instances = the stage 2 `max_instances` 2 (design 56 §4.1).
 * The `durable_object` scheduling policy has no `max_instances`, so the
 * ceiling is these two Durable Object names: the routes accept no other. */
export const PIPELINE_SLOTS = ["shadow-0", "shadow-1"] as const;
export type PipelineSlot = (typeof PIPELINE_SLOTS)[number];

/** Instance type of a run (design 56 §1.3: standard-1 first). */
export const PIPELINE_INSTANCE = "standard-1" as const;

/** Hard ceiling of one run: an alarm destroys the Container this long after
 * start, and the inactivity timeout is the same (the Container must outlive
 * the Durable Object request that started it). theme-on-demand's build
 * step allows 40 min; a cold background rebuild took up to ~60 min. */
export const PIPELINE_MAX_RUN_MS = 90 * 60_000;

export const PIPELINE_MAX_ARGS = 64;
export const PIPELINE_MAX_ARG_CHARS = 512;

export type PipelineLane = "quick" | "background";

export interface PipelineRunSpec {
  /** `[A-Za-z0-9_-]{1,48}`; the Pacer run id is `cf-<runId>`. */
  runId: string;
  lane: PipelineLane;
  /** Arguments of the theme CLI (after the program). */
  args: string[];
}

export type SpecResult = { ok: true; spec: PipelineRunSpec } | { ok: false; error: string };

function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
}

/** Validates a start request body (never echoes the input back). */
export function parseRunSpec(value: unknown): SpecResult {
  if (typeof value !== "object" || value === null) return { ok: false, error: "invalid_body" };
  const v = value as Record<string, unknown>;
  if (typeof v.runId !== "string" || !/^[A-Za-z0-9_-]{1,48}$/.test(v.runId))
    return { ok: false, error: "invalid_run_id" };
  const lane = v.lane ?? "background";
  if (lane !== "quick" && lane !== "background") return { ok: false, error: "invalid_lane" };
  if (!Array.isArray(v.args) || v.args.length > PIPELINE_MAX_ARGS)
    return { ok: false, error: "invalid_args" };
  for (const a of v.args) {
    if (typeof a !== "string" || a.length > PIPELINE_MAX_ARG_CHARS || hasControlChar(a))
      return { ok: false, error: "invalid_args" };
  }
  return { ok: true, spec: { runId: v.runId, lane, args: [...(v.args as string[])] } };
}

export function isPipelineSlot(value: unknown): value is PipelineSlot {
  return typeof value === "string" && (PIPELINE_SLOTS as readonly string[]).includes(value);
}

/** The command the Container runs (through the CA entrypoint script).
 *
 * #817 review L1: `node --import tsx`, exactly the image's default CMD —
 * never `pnpm exec tsx`. `pnpm` in the image is corepack's shim; the pnpm
 * it fetched at build time lived in root's cache (deleted, and unreadable
 * to USER node), so as USER node with `enableInternet: false` the shim
 * would try to download pnpm and the run would die before the CLI loads.
 * container-image.yml runs this exact command with no network. */
export function pipelineEntrypoint(spec: PipelineRunSpec): string[] {
  return [PIPELINE_IMAGE_ENTRYPOINT, "node", "--import", "tsx", PIPELINE_THEME_CLI, ...spec.args];
}

export function egressPacerEnabled(env: PipelineEnv): boolean {
  return env.EGRESS_PACER_ENABLED === "1";
}

/** Key env names of the pipeline (apps/pipeline/src/collect/config/env.ts)
 * → the Worker secret that backs them. */
export const CONTAINER_KEY_PLACEHOLDERS = [
  ["PAPERPILOT_S2_API_KEY", "EGRESS_S2_API_KEY"],
  ["PAPERPILOT_OPENALEX_API_KEY", "EGRESS_OPENALEX_API_KEY"],
  ["PAPERPILOT_GROQ_API_KEY", "EGRESS_GROQ_API_KEY"],
  ["PAPERPILOT_GITHUB_TOKEN", "EGRESS_GITHUB_TOKEN"],
] as const;

export type ContainerEnvResult =
  | { ok: true; env: Record<string, string> }
  | { ok: false; error: "pacer_origin_missing" | "pacer_token_missing" };

/**
 * The Container's env for one run. Fails closed without the global Pacer:
 * the S2 key and arXiv's Crawl-delay are shared with the GitHub runs, so a
 * Container never sends them outside the Pacer's ledger.
 */
export function pipelineContainerEnv(env: PipelineEnv, spec: PipelineRunSpec): ContainerEnvResult {
  const pacerHost = parsePacerOrigin(env.EGRESS_PACER_ORIGIN);
  if (pacerHost === null) return { ok: false, error: "pacer_origin_missing" };
  const secrets = egressSecretsFromEnv(env);
  if (secrets.PACER_TOKEN === undefined) return { ok: false, error: "pacer_token_missing" };
  const out: Record<string, string> = {
    PAPERPILOT_PACER_URL: `https://${pacerHost}`,
    // The intercept replaces the bearer with the PACER_TOKEN secret.
    PAPERPILOT_PACER_TOKEN: EGRESS_KEY_PLACEHOLDER,
    PAPERPILOT_PACER_LANE: spec.lane,
    PAPERPILOT_PACER_RUN_ID: `cf-${spec.runId}`,
  };
  if (egressPacerEnabled(env)) out.PAPERPILOT_EGRESS_PACER_HEADER = "1";
  for (const [name, secret] of CONTAINER_KEY_PLACEHOLDERS) {
    if (secrets[secret] !== undefined) out[name] = EGRESS_KEY_PLACEHOLDER;
  }
  return { ok: true, env: out };
}
