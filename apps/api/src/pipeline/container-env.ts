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
import type { ShadowBucket } from "./run-output.js";
import type { SnapshotBucket } from "./run-snapshot.js";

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
  /** #845: the private R2 bucket `paperpilot-pipeline-shadow` (binding only
   * in wrangler.pipeline.jsonc): each run's output tree, never published. */
  SHADOW_R2?: ShadowBucket & Partial<Pick<SnapshotBucket, "head" | "get">>;
  /** #1108 (D-57-53): the develop commit this version and its image were built
   * from; a plain var that pipeline-deploy.yml stamps (never checked in). */
  PIPELINE_IMAGE_COMMIT?: string;
  /** #1194: `off` (default) / `record` / `enforce` (cost-permit.ts). A Worker
   * secret like PIPELINE_ENABLED, so a deploy does not change it. */
  COST_PERMIT?: string;
  /** #1206: `off` = every run's walk waits for each arXiv page, as before
   * #1206 (the lineage is the same). Anything else, or unset: the image's
   * default (on). A Worker secret, so no new image is needed. */
  PIPELINE_ARXIV_BACKGROUND?: string;
}

/** The image's ENTRYPOINT (docker/pipeline/Dockerfile). `start()` runs the
 * given command INSTEAD of the image's ENTRYPOINT + CMD, so the command
 * always begins with this script: it points NODE_EXTRA_CA_CERTS at the
 * intercept CA (design 56 §4.1 "PR3・PR4 への注意" (a)) and then execs the
 * rest. Pinned by a test against the Dockerfile. */
export const PIPELINE_IMAGE_ENTRYPOINT = "/usr/local/bin/paperpilot-entrypoint";

/** The theme CLI a run builds with (stage 2 = shadow theme builds). */
export const PIPELINE_THEME_CLI = "apps/pipeline/src/lineage/theme/cli.ts";

/** #841: the only program a run starts. It runs PIPELINE_THEME_CLI as a
 * child with `--result-json`, prints one `PAPERPILOT_RUN_SUMMARY {…}` line
 * and hands that summary to the run-result intercept (PIPELINE_RESULT_HOST)
 * before exiting with the CLI's own exit code. Also the image's CMD. */
export const PIPELINE_RUN_WRAPPER = "apps/pipeline/src/lineage/theme/containerRunCli.ts";

/** #841: plain-HTTP hostname that exists only inside the Container's
 * network: `interceptOutboundHttp(PIPELINE_RESULT_HOST, RunResult)` routes
 * it to the RunResult entrypoint of this Worker (never to the Internet; it
 * is not in public DNS and has no Worker route). Nothing else can reach that
 * entrypoint, so the result channel adds no external surface. */
export const PIPELINE_RESULT_HOST = "run-result.paperpilot.internal";
export const PIPELINE_RESULT_PATH = "/v1/summary";
/** Env name the wrapper reads the result URL from (pinned against the
 * wrapper's own constant by a test). */
export const PIPELINE_RESULT_URL_ENV = "PAPERPILOT_RUN_RESULT_URL";

/** Container instances = the stage 2 `max_instances` 2 (design 56 §4.1).
 * The `durable_object` scheduling policy has no `max_instances`, so the
 * ceiling is these two Durable Object names: the routes accept no other. */
export const PIPELINE_SLOTS = ["shadow-0", "shadow-1"] as const;
export type PipelineSlot = (typeof PIPELINE_SLOTS)[number];

/**
 * Instance type of a run whose start body omits `instance`. design 56 §1.3
 * began with standard-1; #1036 made it standard-3 after the same-input A/B
 * (#1033: gate time 156 s -> 75 s, G8 101 s -> 47 s). A body that names
 * `standard-1` still gets it.
 */
export const PIPELINE_INSTANCE = "standard-3" as const;

/**
 * #1033: the instance sizes a start body may ask for (`instance`), passed to
 * `ctx.container.start({ instance })` (the `durable_object` policy takes the
 * size per start; omitted there means `lite`, so the default is always passed
 * explicitly). An allow-list, never a free `vcpu`/`memoryMib`/`diskMb`:
 * standard-3 = 2 vCPU / 8 GiB / 16 GB against standard-1's 1/2 / 4 GiB / 8 GB.
 * #1150: standard-4 = 4 vCPU / 12 GiB / 20 GB; never a default.
 * #1187: and our own names of {@link PIPELINE_CUSTOM_INSTANCES}.
 */
export const PIPELINE_INSTANCES = [
  "standard-1",
  "standard-3",
  "standard-4",
  "2cpu-4gib",
  "4cpu-4gib",
] as const;
export type PipelineInstance = (typeof PIPELINE_INSTANCES)[number];

/** A custom size, as `ctx.container.start({ instance })` takes it. */
export interface PipelineInstanceSize {
  vcpu: number;
  memoryMib: number;
  diskMb: number;
}
/**
 * #1187: standard-3 and standard-4 with 4 GiB of memory: same vCPU, same disk.
 * The `durable_object` policy takes a custom size per start; its only stated
 * bounds are the minimums (1/16 vCPU, 256 MiB, 2 GB) and the account's maximums
 * per instance (8 vCPU, 24 GiB, 40 GB), no CPU-to-memory ratio:
 * developers.cloudflare.com/containers/platform/limits/#custom-instance-types
 * and …/containers/api/durable-object-container/#start (read 2027-01-02).
 */
export const PIPELINE_CUSTOM_INSTANCES = {
  "2cpu-4gib": { vcpu: 2, memoryMib: 4096, diskMb: 16_000 },
  "4cpu-4gib": { vcpu: 4, memoryMib: 4096, diskMb: 20_000 },
} as const satisfies Partial<Record<PipelineInstance, PipelineInstanceSize>>;

/** What `container.start()` gets for a name: our own size, or Cloudflare's name. */
export function containerInstance(name: PipelineInstance): string | PipelineInstanceSize {
  return Object.hasOwn(PIPELINE_CUSTOM_INSTANCES, name)
    ? { ...PIPELINE_CUSTOM_INSTANCES[name as keyof typeof PIPELINE_CUSTOM_INSTANCES] }
    : name;
}

export function isPipelineInstance(value: unknown): value is PipelineInstance {
  return typeof value === "string" && (PIPELINE_INSTANCES as readonly string[]).includes(value);
}

/** Hard ceiling of one run: an alarm destroys the Container this long after
 * start, and the inactivity timeout is the same (the Container must outlive
 * the Durable Object request that started it). theme-on-demand's build
 * step allows 40 min; a cold background rebuild took up to ~60 min. */
export const PIPELINE_MAX_RUN_MS = 90 * 60_000;
/** #1108 (D-57-52): the ceiling of a run RoutedRuns started (`routed`), A and V
 * each. Operator runs keep {@link PIPELINE_MAX_RUN_MS}. #1150: 14 minutes, not
 * 20, since V has 4 vCPU: a month of pairs that run to it at full CPU must stay
 * under the approved cost (routedRuns1108.test.ts computes it). */
export const PIPELINE_ROUTED_MAX_RUN_MS = 14 * 60_000;

export const PIPELINE_MAX_ARGS = 64;
export const PIPELINE_MAX_ARG_CHARS = 512;

export type PipelineLane = "quick" | "background";

export interface PipelineRunSpec {
  /** `[A-Za-z0-9_-]{1,48}`; the Pacer run id is `cf-<runId>`. */
  runId: string;
  lane: PipelineLane;
  /** Arguments of the theme CLI (after the program). */
  args: string[];
  /** #841: validated evidence switches (PIPELINE_FEATURES); absent = all
   * at the CLI default (off). */
  features?: PipelineFeatures;
  /** #1033: the instance size the body asked for. Absent = the default
   * ({@link PIPELINE_INSTANCE}, standard-3 since #1036); only a body that
   * names it sets it. */
  instance?: PipelineInstance;
  /** #845: the slot (Durable Object name) the route started it on — set by
   * the route from the validated body `slot`, never by parseRunSpec; names
   * the run's R2 prefix `shadow/<slot>/<runId>/`. */
  slot?: PipelineSlot;
  /** #849: an offline snapshot to REPLAY instead of a networked build:
   * `snapshots/<theme slug>/<snapshot id>/` in the shadow bucket (validated
   * by parseRunSpec, {@link PIPELINE_SNAPSHOT_PREFIX_RE}). The run then has
   * no egress host at all (every outbound request is denied) and no Pacer;
   * the wrapper fetches `<prefix>snapshot.tar.gz` over the run-result host. */
  snapshot?: string;
  /** #884 (design 57 §12 PR8c): run the Container gate on the written theme
   * against develop's tip `tip`, whose git tree id is `tree` (the operator's
   * `git rev-parse <tip>^{tree}`; the wrapper refuses a tarball with another
   * tree). Networked builds only (not with `snapshot`). */
  gate?: PipelineGateRequest;
  /** #1108: set by RoutedRuns only (routed-runs.ts), never by parseRunSpec: an
   * operator's start body cannot ask for it. #1203: `private` = a private build's
   * own number is in `request_id`; such a run needs its slot's hold (private-pair.ts)
   * and the cost permit in `enforce`. */
  routed?: { request_id: string; private?: true };
}

/** #884: `{tip, tree}`, both 40 hex. */
export interface PipelineGateRequest {
  tip: string;
  tree: string;
  /**
   * #921: `false` = fetch and restore T after the CLI (the sequential path:
   * parity runs, kill switch). Absent = overlapped with the CLI (the
   * default; a body's `overlap: true` is stored as absent).
   */
  overlap?: false;
  /**
   * #968 (design 57 §12 PR8e-3c): `"ingest"` = no theme CLI; the wrapper
   * gates T itself in the ingest form with base = `cursor` (the Publisher's
   * last ingested develop commit, an ancestor of T or T), whose tree is
   * `cursor_tree`. Absent = the publish form on the written theme.
   * #1044 (design 57 §19.6 PR-d): `"verify"` = no theme CLI; a NEW Container
   * re-gates the release of an earlier theme build A (`verify_run` on
   * `verify_slot`, release manifest `verify_manifest`) on T in the publish
   * form, with the image's code only (`code: "image"` is required).
   */
  mode?: "ingest" | "replay" | "verify" | "candidate";
  cursor?: string;
  cursor_tree?: string;
  /**
   * #992 (design 57 §5.6, D-57-24): with `mode: "replay"`, GitHub's promote
   * commit P and its tree. No theme CLI; the wrapper gates P^..P's theme files
   * (P's bytes) in the publish form on T = `tip` (= P^, the caller checks
   * that on GitHub), with P's quality `as_of` as the event time.
   */
  promoted?: string;
  promoted_tree?: string;
  /**
   * #1044: with `mode: "verify"`, the theme build A whose release V re-checks:
   * its runId, its slot and its release manifest key (`/status` of A →
   * `release.key`). The DO resolves them from R2 at the start (run-verify.ts)
   * and records the pair; the Container never learns them.
   */
  verify_run?: string;
  verify_slot?: PipelineSlot;
  verify_manifest?: string;
  /**
   * #1044 (second half, `verify.prefetch`): `true` = V starts together with A
   * (A on `verify_slot`, V on the other slot), fetches and restores T while A
   * generates and waits for A's release. The release key does not exist yet
   * (it names A's start time), so `verify_manifest` is absent: the DO derives
   * it once A's run manifest exists and then runs the same resolver as a
   * start without prefetch. Absent = the first-half form (A's release must
   * exist at V's start); `prefetch: false` is refused, like any other value.
   */
  prefetch?: true;
  /**
   * #1052 (design 57 §19.7.4, D-57-36): with `mode: "verify"`, `"candidate"` =
   * A is a candidate-mode theme build (`mode: "candidate"`, no gate of its
   * own) and V gates A's UNGATED candidate (`candidates/shadow/*.json`, the
   * DO's manifest) instead of re-checking a release; V's verdict is then the
   * only one. Absent = A's release (the #1044 forms, unchanged).
   *
   * With `mode: "candidate"` (no `verify_*` keys, no `code`, no `overlap`): a
   * theme build that runs the CLI only and leaves an ungated candidate for
   * its paired V. It never fetches T, never gates, never writes a release.
   */
  verify_source?: "candidate";
  /**
   * #1027 (design 57 §19.6 PR-a, D-57-31): `"image"` = the gate's commands
   * run from a copy of the IMAGE's code with only T's `data/` and `schemas/`
   * (T's code is read, never run; any drift = no verdict). Any of the three
   * forms may carry it. Absent = `"tree"` (today's form; a body's
   * `code: "tree"` is stored as absent, so the default record, env and
   * outputs are unchanged).
   */
  code?: "image";
}

/** #884: the wrapper's gate env (apps/pipeline containerGate.ts
 * RUN_GATE_TIP_ENV / RUN_GATE_TREE_ENV; a test pins the names equal). */
export const PIPELINE_GATE_TIP_ENV = "PAPERPILOT_RUN_GATE_TIP";
export const PIPELINE_GATE_TREE_ENV = "PAPERPILOT_RUN_GATE_TREE";
/** #921: apps/pipeline containerGateEnv.ts RUN_GATE_OVERLAP_ENV / _OFF (pinned equal by a test). */
export const PIPELINE_GATE_OVERLAP_ENV = "PAPERPILOT_RUN_GATE_OVERLAP";
export const PIPELINE_GATE_OVERLAP_OFF = "off";
/** #968: apps/pipeline containerGateEnv.ts RUN_GATE_MODE_ENV / _CURSOR_ENV / _CURSOR_TREE_ENV (pinned equal by a test). */
export const PIPELINE_GATE_MODE_ENV = "PAPERPILOT_RUN_GATE_MODE";
export const PIPELINE_GATE_MODE_INGEST = "ingest";
export const PIPELINE_GATE_CURSOR_ENV = "PAPERPILOT_RUN_GATE_CURSOR";
export const PIPELINE_GATE_CURSOR_TREE_ENV = "PAPERPILOT_RUN_GATE_CURSOR_TREE";
/** #992: apps/pipeline containerGateEnv.ts RUN_GATE_MODE_REPLAY / _PROMOTED_ENV / _PROMOTED_TREE_ENV (pinned equal by a test). */
export const PIPELINE_GATE_MODE_REPLAY = "replay";
export const PIPELINE_GATE_PROMOTED_ENV = "PAPERPILOT_RUN_GATE_PROMOTED";
export const PIPELINE_GATE_PROMOTED_TREE_ENV = "PAPERPILOT_RUN_GATE_PROMOTED_TREE";
/** #1044: apps/pipeline containerGateEnv.ts RUN_GATE_MODE_VERIFY (pinned equal by a test). */
export const PIPELINE_GATE_MODE_VERIFY = "verify";
/** #1044 (prefetch): apps/pipeline containerGateEnv.ts RUN_GATE_VERIFY_PREFETCH_ENV / _ON (pinned equal by a test). */
export const PIPELINE_GATE_VERIFY_PREFETCH_ENV = "PAPERPILOT_RUN_GATE_VERIFY_PREFETCH";
export const PIPELINE_GATE_VERIFY_PREFETCH_ON = "on";
/** #1052: apps/pipeline containerGateEnv.ts RUN_GATE_MODE_CANDIDATE (pinned equal by a test). */
export const PIPELINE_GATE_MODE_CANDIDATE = "candidate";
/** #1052: apps/pipeline containerGateEnv.ts RUN_GATE_VERIFY_SOURCE_ENV / _CANDIDATE (pinned equal by a test). */
export const PIPELINE_GATE_VERIFY_SOURCE_ENV = "PAPERPILOT_RUN_GATE_VERIFY_SOURCE";
export const PIPELINE_GATE_VERIFY_SOURCE_CANDIDATE = "candidate";
/** #1052: a candidate manifest key (run-candidate.ts candidateIdentity). Never under `releases/`. */
export const PIPELINE_CANDIDATE_KEY_RE =
  /^candidates\/shadow\/[0-9]{8}T[0-9]{6}Z-c-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6}\.json$/;
/** #1044: a release manifest key (run-release.ts releaseIdentity). */
export const PIPELINE_RELEASE_KEY_RE =
  /^releases\/shadow\/[0-9]{8}T[0-9]{6}Z-v-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6}\.json$/;
const RUN_ID_RE = /^[A-Za-z0-9_-]{1,48}$/;
/** #1027: apps/pipeline containerGateEnv.ts RUN_GATE_CODE_ENV / _IMAGE (pinned equal by a test). */
export const PIPELINE_GATE_CODE_ENV = "PAPERPILOT_RUN_GATE_CODE";
export const PIPELINE_GATE_CODE_IMAGE = "image";

const GATE_SHA_RE = /^[0-9a-f]{40}$/;

/**
 * #1027: the optional `code` of any gate form — exactly `"tree"` or
 * `"image"` (anything else, a non-string included, is refused: 400
 * invalid_gate) — then the form itself without it. `"tree"` is the default
 * and stored as absent.
 */
export function parseGateRequest(value: unknown): PipelineGateRequest | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (!Object.hasOwn(v, "code")) return parseGateForm(v);
  if (v.code !== "tree" && v.code !== PIPELINE_GATE_CODE_IMAGE) return null;
  // fromEntries defines own properties (a `__proto__` key stays a key the form refuses).
  const rest = Object.fromEntries(Object.entries(v).filter(([k]) => k !== "code"));
  const form = parseGateForm(rest);
  if (form === null) return null;
  // #1052: a candidate-mode A gates nothing, so it names no code form.
  if (form.mode === PIPELINE_GATE_MODE_CANDIDATE) return null;
  return v.code === PIPELINE_GATE_CODE_IMAGE ? { ...form, code: PIPELINE_GATE_CODE_IMAGE } : form;
}

/**
 * #884: exactly `{tip, tree}` of 40 lower-case hex each; #921: plus an
 * optional boolean `overlap`. #968: or the ingest form, exactly
 * `{mode: "ingest", tip, tree, cursor, cursor_tree}` (no `overlap`: no CLI
 * to overlap with; cursor == tip needs the same tree). #992: or the replay
 * form, exactly `{mode: "replay", tip, tree, promoted, promoted_tree}` (P ≠ T
 * and P's tree ≠ T's). null = refused. #1027: without `code` (see parseGateRequest).
 */
function parseGateForm(value: unknown): PipelineGateRequest | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const sha = (x: unknown): x is string => typeof x === "string" && GATE_SHA_RE.test(x);
  // #1044: the verify form, exactly {mode, tip, tree, verify_run, verify_slot, verify_manifest};
  // with prefetch exactly {mode, prefetch: true, tip, tree, verify_run, verify_slot}.
  if (Object.hasOwn(v, "mode") && v.mode === PIPELINE_GATE_MODE_VERIFY) {
    // #1052: `verify_source: "candidate"` (only that value) = V gates A's
    // ungated candidate; the rest of the form is parsed as without it, with a
    // candidate key instead of a release key.
    if (Object.hasOwn(v, "verify_source")) {
      if (v.verify_source !== PIPELINE_GATE_VERIFY_SOURCE_CANDIDATE) return null;
      const rest = Object.fromEntries(Object.entries(v).filter(([k]) => k !== "verify_source"));
      const form = parseVerifyForm(rest, PIPELINE_CANDIDATE_KEY_RE);
      return form === null ? null : { ...form, verify_source: "candidate" };
    }
    return parseVerifyForm(v, PIPELINE_RELEASE_KEY_RE);
  }
  // #1052: the candidate form of A, exactly {mode: "candidate", tip, tree}.
  if (Object.hasOwn(v, "mode") && v.mode === PIPELINE_GATE_MODE_CANDIDATE) {
    if (Object.keys(v).sort().join(",") !== "mode,tip,tree") return null;
    if (!sha(v.tip) || !sha(v.tree)) return null;
    return { mode: "candidate", tip: v.tip, tree: v.tree };
  }
  return parseOtherForm(v);
}

/** #1044: the verify form (prefetch or with a manifest key matching `keyRe`). */
function parseVerifyForm(v: Record<string, unknown>, keyRe: RegExp): PipelineGateRequest | null {
  const sha = (x: unknown): x is string => typeof x === "string" && GATE_SHA_RE.test(x);
  if (Object.hasOwn(v, "prefetch")) {
    if (Object.keys(v).sort().join(",") !== "mode,prefetch,tip,tree,verify_run,verify_slot")
      return null;
    if (v.prefetch !== true || !sha(v.tip) || !sha(v.tree)) return null;
    if (typeof v.verify_run !== "string" || !RUN_ID_RE.test(v.verify_run)) return null;
    if (!isPipelineSlot(v.verify_slot)) return null;
    return {
      mode: "verify",
      tip: v.tip,
      tree: v.tree,
      verify_run: v.verify_run,
      verify_slot: v.verify_slot,
      prefetch: true,
    };
  }
  if (Object.keys(v).sort().join(",") !== "mode,tip,tree,verify_manifest,verify_run,verify_slot")
    return null;
  if (!sha(v.tip) || !sha(v.tree)) return null;
  if (typeof v.verify_run !== "string" || !RUN_ID_RE.test(v.verify_run)) return null;
  if (!isPipelineSlot(v.verify_slot)) return null;
  if (typeof v.verify_manifest !== "string" || !keyRe.test(v.verify_manifest)) return null;
  return {
    mode: "verify",
    tip: v.tip,
    tree: v.tree,
    verify_run: v.verify_run,
    verify_slot: v.verify_slot,
    verify_manifest: v.verify_manifest,
  };
}

/** The replay, ingest and plain publish forms (unchanged by #1044 / #1052). */
function parseOtherForm(v: Record<string, unknown>): PipelineGateRequest | null {
  const sha = (x: unknown): x is string => typeof x === "string" && GATE_SHA_RE.test(x);
  if (Object.hasOwn(v, "mode") && v.mode === PIPELINE_GATE_MODE_REPLAY) {
    if (Object.keys(v).sort().join(",") !== "mode,promoted,promoted_tree,tip,tree") return null;
    if (!sha(v.tip) || !sha(v.tree) || !sha(v.promoted) || !sha(v.promoted_tree)) return null;
    if (v.promoted === v.tip || v.promoted_tree === v.tree) return null;
    return {
      mode: "replay",
      tip: v.tip,
      tree: v.tree,
      promoted: v.promoted,
      promoted_tree: v.promoted_tree,
    };
  }
  if (Object.hasOwn(v, "mode")) {
    const keys = Object.keys(v).sort().join(",");
    if (keys !== "cursor,cursor_tree,mode,tip,tree" || v.mode !== PIPELINE_GATE_MODE_INGEST)
      return null;
    if (!sha(v.tip) || !sha(v.tree) || !sha(v.cursor) || !sha(v.cursor_tree)) return null;
    if (v.cursor === v.tip && v.cursor_tree !== v.tree) return null;
    return {
      mode: "ingest",
      tip: v.tip,
      tree: v.tree,
      cursor: v.cursor,
      cursor_tree: v.cursor_tree,
    };
  }
  const keys = Object.keys(v)
    .filter((k) => k !== "overlap")
    .sort();
  if (keys.length !== 2 || keys[0] !== "tip" || keys[1] !== "tree") return null;
  if (!sha(v.tip) || !sha(v.tree)) return null;
  if (Object.hasOwn(v, "overlap") && typeof v.overlap !== "boolean") return null;
  return { tip: v.tip, tree: v.tree, ...(v.overlap === false ? { overlap: false as const } : {}) };
}

/** #968: the start runs the ingest gate (no theme CLI). */
export function isIngestGate(gate: PipelineGateRequest | undefined): boolean {
  return gate?.mode === PIPELINE_GATE_MODE_INGEST;
}

/** #992: the start replays GitHub's promote commit P (no theme CLI). */
export function isReplayGate(gate: PipelineGateRequest | undefined): boolean {
  return gate?.mode === PIPELINE_GATE_MODE_REPLAY;
}

/** #1044: the start re-checks an earlier theme build's release (no theme CLI). */
export function isVerifyGate(gate: PipelineGateRequest | undefined): boolean {
  return gate?.mode === PIPELINE_GATE_MODE_VERIFY;
}

/** #1052: a theme build that leaves an ungated candidate for its paired V (no gate of its own). */
export function isCandidateGate(gate: PipelineGateRequest | undefined): boolean {
  return gate?.mode === PIPELINE_GATE_MODE_CANDIDATE;
}

/** #1052: a verify run whose source is A's ungated candidate. */
export function isCandidateVerifyGate(gate: PipelineGateRequest | undefined): boolean {
  return isVerifyGate(gate) && gate?.verify_source === PIPELINE_GATE_VERIFY_SOURCE_CANDIDATE;
}

/** #968 / #992 / #1044: the start runs no theme CLI (the ingest, replay or verify form). */
export function isNoCliGate(gate: PipelineGateRequest | undefined): boolean {
  return isIngestGate(gate) || isReplayGate(gate) || isVerifyGate(gate);
}

/** #849: `snapshots/<slug>/<id>/` — the only form a start's `snapshot` may
 * take (slug as a published theme directory, id as a runId). */
export const PIPELINE_SNAPSHOT_PREFIX_RE =
  /^snapshots\/([a-z0-9][a-z0-9-]{0,63})\/([A-Za-z0-9_-]{1,48})\/$/;
/** #849: the archive and its description under a snapshot prefix (the
 * only two names the upload route writes). */
export const PIPELINE_SNAPSHOT_ARCHIVE = "snapshot.tar.gz";
export const PIPELINE_SNAPSHOT_RUN_FILE = "run.json";
export const PIPELINE_SNAPSHOT_FILES = [
  PIPELINE_SNAPSHOT_ARCHIVE,
  PIPELINE_SNAPSHOT_RUN_FILE,
] as const;
export type PipelineSnapshotFile = (typeof PIPELINE_SNAPSHOT_FILES)[number];
/** #849: the archive's size cap (a captured theme is a few MB). */
export const PIPELINE_SNAPSHOT_MAX_BYTES = 64 * 1024 * 1024;
export const PIPELINE_SNAPSHOT_RUN_MAX_BYTES = 64 * 1024;
/** #849: GET path of the snapshot on PIPELINE_RESULT_HOST. */
export const PIPELINE_SNAPSHOT_PATH = "/v1/snapshot";
/** #849: env carrying the archive's sha256 (recorded at upload, verified
 * by R2 on the write) — its presence switches the wrapper to replay mode. */
export const PIPELINE_SNAPSHOT_SHA_ENV = "PAPERPILOT_RUN_SNAPSHOT_SHA256";

export function isSnapshotPrefix(value: unknown): value is string {
  return typeof value === "string" && PIPELINE_SNAPSHOT_PREFIX_RE.test(value);
}

/**
 * #841: the ONLY env a start request may set — the theme CLI's evidence
 * switches that GitHub's theme-on-demand / regen-themes take from repository
 * variables (so a shadow run can be compared with a GitHub build). Each key
 * maps to exactly one env name; values are `on`/`off` or a bounded integer.
 * Any other key or value is refused (400 invalid_features); the args cannot
 * set env at all.
 */
export const PIPELINE_FEATURES = {
  arxiv_html: { env: "PAPERPILOT_ARXIV_HTML", kind: "switch" },
  /** GitHub default 40 (repository variable); the arXiv Crawl-delay is
   * 15 s, so 120 pages = 30 min of the 90 min ceiling. */
  arxiv_html_max_fetches: {
    env: "PAPERPILOT_ARXIV_HTML_MAX_FETCHES",
    kind: "int",
    min: 1,
    max: 120,
  },
  crossref_references: { env: "PAPERPILOT_CROSSREF_REFERENCES", kind: "switch" },
  dblp_venues: { env: "PAPERPILOT_DBLP_VENUES", kind: "switch" },
  s2_descendant_search: { env: "PAPERPILOT_S2_DESCENDANT_SEARCH", kind: "switch" },
  /** #1037: the early S2 read-ahead of the descendants' pairs (CLI default
   * off; no GitHub workflow sets it). For shadow A/B runs only. */
  s2_readahead_early: { env: "PAPERPILOT_S2_READAHEAD_EARLY_DESCENDANTS", kind: "switch" },
} as const;
export type PipelineFeatureName = keyof typeof PIPELINE_FEATURES;
/** #1037: features no GitHub workflow sets (shadow A/B switches, CLI
 * default off); every other feature mirrors a GitHub build's switch. */
export const PIPELINE_SHADOW_ONLY_FEATURES: readonly PipelineFeatureName[] = ["s2_readahead_early"];
/** Validated feature values (always strings: `on`/`off` or decimal int). */
export type PipelineFeatures = Partial<Record<PipelineFeatureName, string>>;

/** Validates a `features` object; null = refused. */
export function parseFeatures(value: unknown): PipelineFeatures | null {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  if (Object.getPrototypeOf(value) !== Object.prototype) return null;
  const out: PipelineFeatures = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    // Object.hasOwn: `__proto__`, `toString`, … are not features.
    if (!Object.hasOwn(PIPELINE_FEATURES, key)) return null;
    const rule = PIPELINE_FEATURES[key as PipelineFeatureName];
    if (rule.kind === "switch") {
      if (raw !== "on" && raw !== "off") return null;
      out[key as PipelineFeatureName] = raw;
    } else {
      if (typeof raw !== "number" || !Number.isInteger(raw) || raw < rule.min || raw > rule.max)
        return null;
      out[key as PipelineFeatureName] = String(raw);
    }
  }
  return out;
}

/**
 * Validates the STORED form of `features` (the run record and the run
 * manifest of a started run): parseFeatures' output, where every value is a
 * string (`on`/`off` or a decimal integer within the rule's bounds). A
 * start body's JSON numbers are NOT this form (parseFeatures); a stored
 * `"40"` fails parseFeatures and a body's `40` fails this. Values are returned
 * unchanged; null = refused. #1044 review M1.
 */
export function parseStoredFeatures(value: unknown): PipelineFeatures | null {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  if (Object.getPrototypeOf(value) !== Object.prototype) return null;
  const out: PipelineFeatures = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!Object.hasOwn(PIPELINE_FEATURES, key)) return null;
    const rule = PIPELINE_FEATURES[key as PipelineFeatureName];
    if (typeof raw !== "string") return null;
    if (rule.kind === "switch") {
      if (raw !== "on" && raw !== "off") return null;
    } else {
      if (!/^[1-9][0-9]{0,3}$/.test(raw)) return null;
      const n = Number(raw);
      if (n < rule.min || n > rule.max) return null;
    }
    out[key as PipelineFeatureName] = raw;
  }
  return out;
}

/** The env the features set (feature name → its one env name). */
export function featureEnv(features: PipelineFeatures | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(features ?? {})) {
    if (!Object.hasOwn(PIPELINE_FEATURES, key) || typeof value !== "string") continue;
    out[PIPELINE_FEATURES[key as PipelineFeatureName].env] = value;
  }
  return out;
}

/** CLI options the wrapper sets itself; an argument naming one is refused. */
export const PIPELINE_RESERVED_ARGS = ["--result-json"] as const;

/** Shortest option name (after `--`) treated as an abbreviation. */
const RESERVED_PREFIX_MIN = 3;

/**
 * #842 review L1: the theme CLI's parser accepts a unique-prefix
 * abbreviation (argparse `allow_abbrev`), so `--result`, `--resul` or
 * `--result-js=/x` would reach `--result-json`. An argument whose option
 * name (before `=`) is a prefix of a reserved option, 3+ characters after
 * `--`, is refused. (The wrapper also appends its own `--result-json` LAST,
 * so a later value wins even for a shorter abbreviation.)
 */
export function namesReservedArg(arg: string): boolean {
  if (!arg.startsWith("--")) return false;
  const eq = arg.indexOf("=");
  const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
  if (name.length < RESERVED_PREFIX_MIN) return false;
  return PIPELINE_RESERVED_ARGS.some((r) => r.slice(2).startsWith(name));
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
    if (namesReservedArg(a)) return { ok: false, error: "invalid_args" };
  }
  // #1033: allow-listed names only; `null` or any other type is refused too.
  if (v.instance !== undefined && !isPipelineInstance(v.instance))
    return { ok: false, error: "invalid_instance" };
  const features = parseFeatures(v.features);
  if (features === null) return { ok: false, error: "invalid_features" };
  // #849: only the allow-listed `snapshots/<slug>/<id>/` form.
  if (v.snapshot !== undefined && !isSnapshotPrefix(v.snapshot))
    return { ok: false, error: "invalid_snapshot" };
  // #884: the gate needs T's tarball (egress); a replay has no egress at all.
  const gate = v.gate === undefined ? undefined : parseGateRequest(v.gate);
  if (gate === null) return { ok: false, error: "invalid_gate" };
  if (gate !== undefined && v.snapshot !== undefined)
    return { ok: false, error: "gate_with_snapshot" };
  // #968: an ingest run has no theme CLI, so no CLI arguments or switches.
  if (isIngestGate(gate) && ((v.args as unknown[]).length > 0 || Object.keys(features).length > 0))
    return { ok: false, error: "ingest_with_args" };
  // #992: neither has a replay run.
  if (isReplayGate(gate) && ((v.args as unknown[]).length > 0 || Object.keys(features).length > 0))
    return { ok: false, error: "replay_with_args" };
  // #1044: nor a verify run; it gates with the image's code only, and never itself.
  if (isVerifyGate(gate)) {
    if ((v.args as unknown[]).length > 0 || Object.keys(features).length > 0)
      return { ok: false, error: "verify_with_args" };
    if (gate!.code !== PIPELINE_GATE_CODE_IMAGE) return { ok: false, error: "verify_needs_image" };
    if (gate!.verify_run === v.runId) return { ok: false, error: "verify_self" };
  }
  const spec: PipelineRunSpec = { runId: v.runId, lane, args: [...(v.args as string[])] };
  if (Object.keys(features).length > 0) spec.features = features;
  if (v.instance !== undefined) spec.instance = v.instance;
  if (v.snapshot !== undefined) spec.snapshot = v.snapshot as string;
  if (gate !== undefined) spec.gate = gate;
  return { ok: true, spec };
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
  return [PIPELINE_IMAGE_ENTRYPOINT, "node", "--import", "tsx", PIPELINE_RUN_WRAPPER, ...spec.args];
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

/** #1206: the theme CLI's own name of the switch (pinned equal by a test). */
export const PIPELINE_ARXIV_BACKGROUND_ENV = "PAPERPILOT_ARXIV_BACKGROUND";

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
    // #841: first, so no fixed name below can be overridden by a feature
    // (the names are disjoint anyway; a test pins that).
    ...featureEnv(spec.features),
    [PIPELINE_RESULT_URL_ENV]: `http://${PIPELINE_RESULT_HOST}${PIPELINE_RESULT_PATH}`,
    PAPERPILOT_PACER_URL: `https://${pacerHost}`,
    // The intercept replaces the bearer with the PACER_TOKEN secret.
    PAPERPILOT_PACER_TOKEN: EGRESS_KEY_PLACEHOLDER,
    PAPERPILOT_PACER_LANE: spec.lane,
    PAPERPILOT_PACER_RUN_ID: `cf-${spec.runId}`,
  };
  if (egressPacerEnabled(env)) out.PAPERPILOT_EGRESS_PACER_HEADER = "1";
  if (env.PIPELINE_ARXIV_BACKGROUND === "off") out[PIPELINE_ARXIV_BACKGROUND_ENV] = "off";
  // #884: the wrapper's own (PAPERPILOT_RUN_*: never passed to the theme CLI).
  if (spec.gate !== undefined) {
    out[PIPELINE_GATE_TIP_ENV] = spec.gate.tip;
    out[PIPELINE_GATE_TREE_ENV] = spec.gate.tree;
    // #921: only the sequential path is named (absent = overlapped).
    if (spec.gate.overlap === false) out[PIPELINE_GATE_OVERLAP_ENV] = PIPELINE_GATE_OVERLAP_OFF;
    // #968: the ingest form (the wrapper runs no theme CLI).
    if (isIngestGate(spec.gate)) {
      out[PIPELINE_GATE_MODE_ENV] = PIPELINE_GATE_MODE_INGEST;
      out[PIPELINE_GATE_CURSOR_ENV] = spec.gate.cursor!;
      out[PIPELINE_GATE_CURSOR_TREE_ENV] = spec.gate.cursor_tree!;
    }
    // #992: the replay form (the wrapper runs no theme CLI either).
    if (isReplayGate(spec.gate)) {
      out[PIPELINE_GATE_MODE_ENV] = PIPELINE_GATE_MODE_REPLAY;
      out[PIPELINE_GATE_PROMOTED_ENV] = spec.gate.promoted!;
      out[PIPELINE_GATE_PROMOTED_TREE_ENV] = spec.gate.promoted_tree!;
    }
    // #1044: the verify form (no theme CLI). A's identity stays in the DO's
    // record: the wrapper asks the run-result host for A's release instead.
    if (isVerifyGate(spec.gate)) out[PIPELINE_GATE_MODE_ENV] = PIPELINE_GATE_MODE_VERIFY;
    // #1044 (prefetch): only the switch; A is still not named in the env.
    if (isVerifyGate(spec.gate) && spec.gate.prefetch === true)
      out[PIPELINE_GATE_VERIFY_PREFETCH_ENV] = PIPELINE_GATE_VERIFY_PREFETCH_ON;
    // #1052: V gates A's ungated candidate (still no name of A in the env).
    if (isCandidateVerifyGate(spec.gate))
      out[PIPELINE_GATE_VERIFY_SOURCE_ENV] = PIPELINE_GATE_VERIFY_SOURCE_CANDIDATE;
    // #1052: a candidate-mode A runs the CLI and gates nothing.
    if (isCandidateGate(spec.gate)) out[PIPELINE_GATE_MODE_ENV] = PIPELINE_GATE_MODE_CANDIDATE;
    // #1027: only the image form is named (absent = the tree form).
    if (spec.gate.code === PIPELINE_GATE_CODE_IMAGE)
      out[PIPELINE_GATE_CODE_ENV] = PIPELINE_GATE_CODE_IMAGE;
  }
  for (const [name, secret] of CONTAINER_KEY_PLACEHOLDERS) {
    if (secrets[secret] !== undefined) out[name] = EGRESS_KEY_PLACEHOLDER;
  }
  return { ok: true, env: out };
}

/**
 * #849: the env of a snapshot REPLAY run. Only the feature switches (the
 * replay refuses behaviour flags that differ from the capture's, so the
 * start must pass the capture's), the run-result URL and the archive's
 * sha256. No Pacer, no key placeholder: the replay answers every request
 * from the snapshot, and the Container has no egress host to reach anyway.
 */
export function pipelineReplayEnv(spec: PipelineRunSpec, sha256: string): Record<string, string> {
  return {
    ...featureEnv(spec.features),
    [PIPELINE_RESULT_URL_ENV]: `http://${PIPELINE_RESULT_HOST}${PIPELINE_RESULT_PATH}`,
    [PIPELINE_SNAPSHOT_SHA_ENV]: sha256,
  };
}
