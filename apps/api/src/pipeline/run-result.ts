// #841: the run-result channel of the stage 2 pipeline Worker. The
// Container's wrapper (apps/pipeline/src/lineage/theme/containerRunCli.ts)
// POSTs one compact summary of the theme CLI run to
// `http://run-result.paperpilot.internal/v1/summary` just before it exits.
// With `enableInternet: false` that hostname resolves only because the
// Durable Object registered `interceptOutboundHttp(PIPELINE_RESULT_HOST,
// RunResult({ props: { doId, runId } }))` for THIS run: the request never
// leaves the machine, the entrypoint has no route, no public hostname and no
// token, and only this Container can reach it. `props` (set by the Durable
// Object, not by the Container) bind the summary to the run.
//
// Pure (no `cloudflare:workers` import) so it is unit-tested in Node.
//
// Why not stdout + Workers Logs: the Durable Object (and so /status) cannot
// read logs back, `wrangler tail` does not carry Container stdout, and the
// observability query API refuses wrangler's OAuth token (first shadow run,
// #758). The wrapper still prints the same summary as one stdout line for
// the dashboard's Container logs.

import { parseRunTiming, type RunTiming } from "@paperpilot/core/run-timing";
import { contentTypeAllowed, readBoundedBody } from "../lib/bounded-body.js";
import {
  PIPELINE_MAX_RUN_MS,
  PIPELINE_RESULT_HOST,
  PIPELINE_RESULT_PATH,
} from "./container-env.js";
import { type GatePhaseResult, PIPELINE_GATE_PHASE_PATH } from "./gate-phase.js";
import {
  candidateErrorStatus,
  type ParsedCandidateRequest,
  PIPELINE_CANDIDATE_PATH_PREFIX,
  parseCandidateRequest,
  type StoreCandidateResult,
} from "./run-candidate.js";
import {
  IMAGE_CODE_DIGEST_RE,
  type ImageCodeReportResult,
  imageCodeOfPath,
  PIPELINE_CODE_PATH_PREFIX,
} from "./run-code.js";
import {
  type KernelReportResult,
  kernelOfPath,
  PIPELINE_KERNEL_PATH_PREFIX,
  type PipelineInt8Kernel,
} from "./run-kernel.js";
import {
  PIPELINE_OUTPUT_PATH_PREFIX,
  type PipelineOutputName,
  parseOutputRequest,
  type StoreOutputResult,
} from "./run-output.js";
import {
  type ParsedReleaseRequest,
  PIPELINE_RELEASE_PATH_PREFIX,
  parseReleaseRequest,
  type StoreReleaseResult,
} from "./run-release.js";

export const RUN_SUMMARY_SCHEMA = "pipeline-run-summary-v1";

/** theme-run-result-v1 `status` values (apps/pipeline theme cli.ts). */
export const RUN_SUMMARY_STATUSES = [
  "ok",
  "degraded_classification",
  "zero_edges",
  "incomplete",
  "regression_refused",
  "error",
] as const;

/** Publication tiers (lineage contract v1 `PublicationTier`). */
export const RUN_SUMMARY_GATES = ["audited", "unaudited", "blocked"] as const;

/** Numbers and fixed enums only: nothing a secret or an argument could ride
 * in. `duration` is the CLI's wall time in milliseconds. */
export interface RunSummary {
  schema: typeof RUN_SUMMARY_SCHEMA;
  exitCode: number;
  status: (typeof RUN_SUMMARY_STATUSES)[number] | null;
  nodes: number | null;
  edges: number | null;
  gate: (typeof RUN_SUMMARY_GATES)[number] | null;
  duration: number;
  /** #849: a snapshot replay's restore time (fetch over the run-result
   * host + sha256 check + unpack), milliseconds; absent for a networked
   * build, null when the restore failed. */
  restore?: number | null;
  /** #860: a snapshot replay's embedding drift — the Container's model vs
   * the frozen vectors (apps/pipeline embeddingDrift.ts); null when it was
   * not measured. Report only. */
  embedding_drift?: EmbeddingDriftSummary | null;
  /** #864: the same texts one per batch vs the run's batches on the same
   * machine (apps/pipeline embeddingDrift.ts BatchSensitivity); null when
   * not measured. Report only. */
  batch_sensitivity?: BatchSensitivitySummary | null;
  /** #884: the Container gate's verdict (a run started with `gate`). */
  gate_verdict?: GateVerdictSummary;
  /** #570: where the run's time went (`@paperpilot/core/run-timing`), numbers
   * under fixed names only. Report only. */
  timing?: RunTiming;
  /** #1027 (review M1): an image-form wrapper's record digest (run-code.ts);
   * a release of an image-form run needs it equal to the run record's. */
  image_code?: string;
}

/** #884: apps/pipeline containerGate.ts GateVerdictSummary (a test pins the keys). */
export interface GateVerdictSummary {
  verdict: "pass" | "fail" | "error";
  /** #968: `ingest` for a run started with `gate.mode: "ingest"`. */
  mode: "publish" | "ingest";
  failures: number;
  attributed: number;
  first_failed: (typeof GATE_SUMMARY_IDS)[number] | null;
  changed: boolean | null;
  tree: string | null;
  files_sha256: string | null;
  ms: number;
  reason: (typeof GATE_ERROR_REASONS)[number] | null;
  /** #889: T's tarball size (bytes); null when it was not fetched. */
  tarball_bytes: number | null;
  /** #889: the gunzipped tar stream (bytes); null when not counted. */
  unpacked_bytes: number | null;
  /** #889: the tarball download, ms; null when it did not finish. */
  fetch_ms: number | null;
  /** #889: size check + unpack + git add/write-tree/commit-tree, ms. */
  restore_ms: number | null;
  /** #889: release/gate itself, ms; null when it did not run to a verdict. */
  gate_ms: number | null;
  /**
   * #921 (optional together: older wrappers send none of the three): T's
   * fetch + restore overlapped the CLI; the overlapped attempt failed and
   * ran once more after the CLI; the wait after the CLI for the overlapped
   * attempt (ms; null on the sequential path or before any wait).
   */
  overlap?: boolean;
  retried?: boolean;
  wait_ms?: number | null;
}

export const GATE_SUMMARY_IDS = [
  "input",
  "G1",
  "G2",
  "G3",
  "G4",
  "G5",
  "G6",
  "G7",
  "G8",
  "G9",
  "G10",
] as const;
export const GATE_ERROR_REASONS = [
  "no_output",
  "fetch_failed",
  "tree_mismatch",
  "usage",
  "crashed",
  "too_large",
  "timed_out",
  // #895: the wrapper could not lock the run's egress (gate not run)
  "egress_lock_failed",
  // #992: a replay whose P^..P is not a theme promote (gate not run)
  "not_a_promote",
  // #1027: the image form refused T: its gate code is not the image's (or the
  // image has no valid record of its own code); nothing of T ran
  "code_drift",
  // #1027: the image form refused T: its data/ or schemas/ is not plain files
  "unsafe_tree",
  // #1044: a verify run: A's release is not a theme candidate on T (a deletion,
  // a path outside the theme dirs and the aggregates, no changed theme file)
  "not_a_candidate",
  // #1044: a verify run: a candidate object's bytes are not the ones A's
  // release names (sha256 / git blob / size), or the Worker refused to serve it
  "candidate_mismatch",
  // #1044: a verify run: A's release could not be read through the run-result host
  "verify_source_failed",
] as const;
const GATE_VERDICT_KEYS = [
  "verdict",
  "mode",
  "failures",
  "attributed",
  "first_failed",
  "changed",
  "tree",
  "files_sha256",
  "ms",
  "reason",
  "tarball_bytes",
  "unpacked_bytes",
  "fetch_ms",
  "restore_ms",
  "gate_ms",
] as const;
/** #921: all three or none (strict otherwise). */
const GATE_VERDICT_SHAPE_KEYS = ["overlap", "retried", "wait_ms"] as const;

/** #889: byte counts above this are not plausible (caps: 768 MiB tarball, 2 GiB tree). */
export const MAX_GATE_BYTES = 4 * 1024 * 1024 * 1024;

const inList = (list: readonly unknown[], v: unknown): boolean => list.includes(v);

/** #884: exactly the gate keys; counts bounded, ids hex, enums fixed; else refused. */
export function parseGateVerdictSummary(value: unknown): GateVerdictSummary | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const keys = Object.keys(v);
  const shaped = GATE_VERDICT_SHAPE_KEYS.filter((k) => Object.hasOwn(v, k)).length;
  if (shaped !== 0 && shaped !== GATE_VERDICT_SHAPE_KEYS.length) return null;
  if (
    keys.length !== GATE_VERDICT_KEYS.length + shaped ||
    !GATE_VERDICT_KEYS.every((k) => Object.hasOwn(v, k))
  )
    return null;
  // #921: the sequential path neither retried nor waited.
  if (shaped !== 0) {
    if (typeof v.overlap !== "boolean" || typeof v.retried !== "boolean") return null;
    if (v.wait_ms !== null && !boundedInt(v.wait_ms, 2 * PIPELINE_MAX_RUN_MS)) return null;
    if (!v.overlap && (v.retried || v.wait_ms !== null)) return null;
    if (v.retried && v.wait_ms === null) return null;
  }
  if (!inList(["pass", "fail", "error"], v.verdict) || !inList(["publish", "ingest"], v.mode))
    return null;
  if (!boundedInt(v.failures, MAX_COUNT) || !boundedInt(v.attributed, MAX_COUNT)) return null;
  if (v.attributed > v.failures) return null;
  if (v.first_failed !== null && !inList(GATE_SUMMARY_IDS, v.first_failed)) return null;
  if (v.changed !== null && typeof v.changed !== "boolean") return null;
  if (v.tree !== null && (typeof v.tree !== "string" || !/^[0-9a-f]{40}$/.test(v.tree)))
    return null;
  if (
    v.files_sha256 !== null &&
    (typeof v.files_sha256 !== "string" || !/^[0-9a-f]{64}$/.test(v.files_sha256))
  )
    return null;
  if (!boundedInt(v.ms, 2 * PIPELINE_MAX_RUN_MS)) return null;
  if (v.reason !== null && !inList(GATE_ERROR_REASONS, v.reason)) return null;
  // Consistent shapes: an error has a reason and no verdict data; a verdict has no reason.
  if ((v.verdict === "error") !== (v.reason !== null)) return null;
  if (v.verdict === "pass" && (v.failures !== 0 || v.tree === null || v.files_sha256 === null))
    return null;
  if (v.verdict === "fail" && v.failures === 0) return null;
  // #889: phase numbers, each a bounded integer or null.
  for (const k of ["tarball_bytes", "unpacked_bytes"] as const)
    if (v[k] !== null && !boundedInt(v[k], MAX_GATE_BYTES)) return null;
  for (const k of ["fetch_ms", "restore_ms", "gate_ms"] as const)
    if (v[k] !== null && !boundedInt(v[k], 2 * PIPELINE_MAX_RUN_MS)) return null;
  // A verdict (pass or fail) went through every phase.
  if (
    v.verdict !== "error" &&
    (v.tarball_bytes === null ||
      v.unpacked_bytes === null ||
      v.fetch_ms === null ||
      v.restore_ms === null ||
      v.gate_ms === null)
  )
    return null;
  return {
    verdict: v.verdict as GateVerdictSummary["verdict"],
    mode: v.mode as GateVerdictSummary["mode"],
    failures: v.failures,
    attributed: v.attributed,
    first_failed: v.first_failed as GateVerdictSummary["first_failed"],
    changed: v.changed as boolean | null,
    tree: v.tree as string | null,
    files_sha256: v.files_sha256 as string | null,
    ms: v.ms,
    reason: v.reason as GateVerdictSummary["reason"],
    tarball_bytes: v.tarball_bytes as number | null,
    unpacked_bytes: v.unpacked_bytes as number | null,
    fetch_ms: v.fetch_ms as number | null,
    restore_ms: v.restore_ms as number | null,
    gate_ms: v.gate_ms as number | null,
    ...(shaped !== 0
      ? {
          overlap: v.overlap as boolean,
          retried: v.retried as boolean,
          wait_ms: v.wait_ms as number | null,
        }
      : {}),
  };
}

/** #864: numbers only. */
export interface BatchSensitivitySummary {
  batches: number;
  multi: number;
  max_abs_diff: number;
  min_cosine: number;
  gate_changed: number;
  ms: number;
}

const SENSITIVITY_KEYS = [
  "batches",
  "multi",
  "max_abs_diff",
  "min_cosine",
  "gate_changed",
  "ms",
] as const;

/** #860: numbers and one boolean only. */
export interface EmbeddingDriftSummary {
  vectors: number;
  recomputed: number;
  max_abs_diff: number;
  min_cosine: number;
  gate_papers: number;
  gate_changed: number;
  warn: boolean;
  ms: number;
}

const DRIFT_KEYS = [
  "vectors",
  "recomputed",
  "max_abs_diff",
  "min_cosine",
  "gate_papers",
  "gate_changed",
  "warn",
  "ms",
] as const;

const finiteIn = (v: unknown, lo: number, hi: number): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi;

/** #860: exactly the drift keys, each bounded; anything else is refused. */
export function parseEmbeddingDrift(value: unknown): EmbeddingDriftSummary | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const keys = Object.keys(v);
  if (keys.length !== DRIFT_KEYS.length || !DRIFT_KEYS.every((k) => Object.hasOwn(v, k)))
    return null;
  if (
    !boundedInt(v.vectors, MAX_COUNT) ||
    !boundedInt(v.recomputed, MAX_COUNT) ||
    !boundedInt(v.gate_papers, MAX_COUNT) ||
    !boundedInt(v.gate_changed, MAX_COUNT) ||
    !boundedInt(v.ms, 2 * PIPELINE_MAX_RUN_MS) ||
    !finiteIn(v.max_abs_diff, 0, 2) ||
    !finiteIn(v.min_cosine, -1, 1) ||
    typeof v.warn !== "boolean" ||
    v.gate_changed > v.gate_papers
  )
    return null;
  return {
    vectors: v.vectors,
    recomputed: v.recomputed,
    max_abs_diff: v.max_abs_diff,
    min_cosine: v.min_cosine,
    gate_papers: v.gate_papers,
    gate_changed: v.gate_changed,
    warn: v.warn,
    ms: v.ms,
  };
}

/** #864: exactly the sensitivity keys, each bounded; anything else is refused. */
export function parseBatchSensitivity(value: unknown): BatchSensitivitySummary | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const keys = Object.keys(v);
  if (
    keys.length !== SENSITIVITY_KEYS.length ||
    !SENSITIVITY_KEYS.every((k) => Object.hasOwn(v, k))
  )
    return null;
  if (
    !boundedInt(v.batches, MAX_COUNT) ||
    !boundedInt(v.multi, MAX_COUNT) ||
    !boundedInt(v.gate_changed, MAX_COUNT) ||
    !boundedInt(v.ms, 2 * PIPELINE_MAX_RUN_MS) ||
    !finiteIn(v.max_abs_diff, 0, 2) ||
    !finiteIn(v.min_cosine, -1, 1) ||
    v.multi > v.batches
  )
    return null;
  return {
    batches: v.batches,
    multi: v.multi,
    max_abs_diff: v.max_abs_diff,
    min_cosine: v.min_cosine,
    gate_changed: v.gate_changed,
    ms: v.ms,
  };
}

const SUMMARY_KEYS = ["schema", "exitCode", "status", "nodes", "edges", "gate", "duration"];
/** #849: optional keys (older wrappers send none). */
const OPTIONAL_SUMMARY_KEYS = [
  "restore",
  "embedding_drift",
  "batch_sensitivity",
  "gate_verdict",
  "timing",
  // #1027: an image-form wrapper only (absent from every tree-form summary)
  "image_code",
];
/** A restore longer than this is not a plausible snapshot restore. */
export const MAX_RESTORE_MS = 30 * 60_000;
const MAX_COUNT = 1_000_000;
// #884: the gate verdict adds ~300 bytes (two hex ids) to a networked run's summary.
// #889: its five phase numbers keep it under 1 KiB (a test pins the worst case).
export const MAX_SUMMARY_BYTES = 2048;

function boundedInt(v: unknown, max: number): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= max;
}

/** Strict: exactly the summary keys, each a bounded integer, a fixed enum
 * value or null. Anything else is refused (never stored, never echoed). */
export function parseRunSummary(value: unknown): RunSummary | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const keys = Object.keys(v);
  if (!SUMMARY_KEYS.every((k) => Object.hasOwn(v, k))) return null;
  if (keys.some((k) => !SUMMARY_KEYS.includes(k) && !OPTIONAL_SUMMARY_KEYS.includes(k)))
    return null;
  if (v.schema !== RUN_SUMMARY_SCHEMA) return null;
  if (!boundedInt(v.exitCode, 255)) return null;
  if (v.status !== null && !(RUN_SUMMARY_STATUSES as readonly unknown[]).includes(v.status))
    return null;
  if (v.nodes !== null && !boundedInt(v.nodes, MAX_COUNT)) return null;
  if (v.edges !== null && !boundedInt(v.edges, MAX_COUNT)) return null;
  if (v.gate !== null && !(RUN_SUMMARY_GATES as readonly unknown[]).includes(v.gate)) return null;
  // The CLI cannot outlive the 90-min ceiling; 2x leaves room for clock skew.
  if (!boundedInt(v.duration, 2 * PIPELINE_MAX_RUN_MS)) return null;
  if (Object.hasOwn(v, "restore") && v.restore !== null && !boundedInt(v.restore, MAX_RESTORE_MS))
    return null;
  if (
    Object.hasOwn(v, "image_code") &&
    (typeof v.image_code !== "string" || !IMAGE_CODE_DIGEST_RE.test(v.image_code))
  )
    return null;
  let drift: EmbeddingDriftSummary | null | undefined;
  if (Object.hasOwn(v, "embedding_drift")) {
    drift = v.embedding_drift === null ? null : parseEmbeddingDrift(v.embedding_drift);
    if (drift === null && v.embedding_drift !== null) return null;
  }
  let sensitivity: BatchSensitivitySummary | null | undefined;
  if (Object.hasOwn(v, "batch_sensitivity")) {
    sensitivity = v.batch_sensitivity === null ? null : parseBatchSensitivity(v.batch_sensitivity);
    if (sensitivity === null && v.batch_sensitivity !== null) return null;
  }
  let gateVerdict: GateVerdictSummary | undefined;
  if (Object.hasOwn(v, "gate_verdict")) {
    const g = parseGateVerdictSummary(v.gate_verdict);
    if (g === null) return null;
    gateVerdict = g;
  }
  const summary: RunSummary = {
    schema: RUN_SUMMARY_SCHEMA,
    exitCode: v.exitCode,
    status: v.status as RunSummary["status"],
    nodes: v.nodes as number | null,
    edges: v.edges as number | null,
    gate: v.gate as RunSummary["gate"],
    duration: v.duration,
  };
  if (Object.hasOwn(v, "restore")) summary.restore = v.restore as number | null;
  if (drift !== undefined) summary.embedding_drift = drift;
  if (sensitivity !== undefined) summary.batch_sensitivity = sensitivity;
  if (gateVerdict !== undefined) summary.gate_verdict = gateVerdict;
  if (Object.hasOwn(v, "image_code")) summary.image_code = v.image_code as string;
  // #570: observation only, so unlike the keys above a bad value does not
  // refuse the run's summary: only known numeric fields are copied.
  if (Object.hasOwn(v, "timing")) {
    const timing = parseRunTiming(v.timing);
    if (timing !== null) summary.timing = timing;
  }
  return summary;
}

/** Props the Durable Object registers the intercept with. */
export interface RunResultProps {
  /** The PipelineContainer's id (`ctx.id.toString()`). */
  doId: string;
  runId: string;
}

export type DeliverResult = { ok: true } | { ok: false; error: "stale_run" | "duplicate" };

function reply(status: number, error?: string): Response {
  return new Response(error === undefined ? null : JSON.stringify({ ok: false, error }), {
    status,
    headers: { "cache-control": "no-store" },
  });
}

/** #845: the output-tree half of the channel (run-output.ts). */
export interface RunOutputSink {
  /** Worker secret values no stored file may contain. */
  secrets: readonly string[];
  deliver(
    props: RunResultProps,
    name: PipelineOutputName,
    bytes: Uint8Array,
    sha256: string,
  ): Promise<StoreOutputResult>;
}

const OUTPUT_ERROR_STATUS: Record<Exclude<StoreOutputResult, { ok: true }>["error"], number> = {
  stale_run: 409,
  run_ended: 409,
  summary_recorded: 409,
  no_slot: 409,
  duplicate: 409,
  exists: 409,
  too_large: 413,
  no_bucket: 503,
  r2_failed: 502,
  not_gated: 409,
};

/** #890: the release half of the channel (run-release.ts). */
export interface RunReleaseSink {
  /** Worker secret values no stored object may contain. */
  secrets: readonly string[];
  deliver(
    props: RunResultProps,
    upload: Extract<ParsedReleaseRequest, { ok: true }>,
  ): Promise<StoreReleaseResult>;
}

const RELEASE_ERROR_STATUS: Record<Exclude<StoreReleaseResult, { ok: true }>["error"], number> = {
  stale_run: 409,
  run_ended: 409,
  summary_recorded: 409,
  no_slot: 409,
  no_gate: 409,
  duplicate: 409,
  tip_mismatch: 422,
  too_many: 413,
  too_large: 413,
  no_bucket: 503,
  r2_failed: 502,
};

/** #895: the gate-phase half of the channel (gate-phase.ts). */
export interface RunGatePhaseSink {
  lock(props: RunResultProps): Promise<GatePhaseResult>;
}

/** #947: the kernel half of the channel (run-kernel.ts). */
export interface RunKernelSink {
  report(props: RunResultProps, kernel: PipelineInt8Kernel): Promise<KernelReportResult>;
}

/** #1027: the image-code half of the channel (run-code.ts). */
export interface RunCodeSink {
  report(props: RunResultProps, digest: string): Promise<ImageCodeReportResult>;
}

/** #1052: the ungated-candidate half of the channel (run-candidate.ts). */
export interface RunCandidateSink {
  secrets: readonly string[];
  deliver(
    props: RunResultProps,
    upload: Extract<ParsedCandidateRequest, { ok: true }>,
  ): Promise<StoreCandidateResult>;
}

/** One request through the run-result intercept. */
export async function handleRunResult(
  request: Request,
  props: unknown,
  deliver: (props: RunResultProps, summary: RunSummary) => Promise<DeliverResult>,
  output?: RunOutputSink,
  release?: RunReleaseSink,
  phase?: RunGatePhaseSink,
  kernel?: RunKernelSink,
  code?: RunCodeSink,
  candidate?: RunCandidateSink,
): Promise<Response> {
  const p = (typeof props === "object" && props !== null ? props : {}) as Record<string, unknown>;
  if (typeof p.doId !== "string" || p.doId === "" || typeof p.runId !== "string" || p.runId === "")
    return reply(403, "not_registered");
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return reply(400, "invalid_url");
  }
  // #845: an output file of this run (PUT /v1/output/<name>).
  if (output !== undefined && url.pathname.startsWith(PIPELINE_OUTPUT_PATH_PREFIX)) {
    const parsed = await parseOutputRequest(request, url, output.secrets);
    if (!parsed.ok) return reply(parsed.status, parsed.error);
    const stored = await output.deliver(
      { doId: p.doId, runId: p.runId },
      parsed.name,
      parsed.bytes,
      parsed.sha256,
    );
    if (!stored.ok) return reply(OUTPUT_ERROR_STATUS[stored.error], stored.error);
    return new Response(JSON.stringify({ ok: true, key: stored.key, sha256: stored.sha256 }), {
      status: 201,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
  }
  // #890: a release upload of this run (objects, then the draft).
  if (release !== undefined && url.pathname.startsWith(PIPELINE_RELEASE_PATH_PREFIX)) {
    const parsed = await parseReleaseRequest(request, url, release.secrets);
    if (!parsed.ok) return reply(parsed.status, parsed.error);
    const stored = await release.deliver({ doId: p.doId, runId: p.runId }, parsed);
    if (!stored.ok) return reply(RELEASE_ERROR_STATUS[stored.error], stored.error);
    return new Response(JSON.stringify(stored), {
      status: 201,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
  }
  // #1052: a candidate-mode run's ungated candidate (objects, then the draft).
  if (candidate !== undefined && url.pathname.startsWith(PIPELINE_CANDIDATE_PATH_PREFIX)) {
    const parsed = await parseCandidateRequest(request, url, candidate.secrets);
    if (!parsed.ok) return reply(parsed.status, parsed.error);
    const stored = await candidate.deliver({ doId: p.doId, runId: p.runId }, parsed);
    if (!stored.ok) return reply(candidateErrorStatus(stored.error), stored.error);
    return new Response(JSON.stringify(stored), {
      status: 201,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
  }
  // #895: the wrapper enters the gate phase (POST /v1/phase/gate, no
  // query, no body): every Egress intercept of this run refuses from now on.
  if (phase !== undefined && url.pathname === PIPELINE_GATE_PHASE_PATH) {
    if (url.protocol !== "http:" || url.hostname !== PIPELINE_RESULT_HOST || url.search !== "")
      return reply(404, "not_found");
    if (request.method !== "POST") return reply(405, "method_not_allowed");
    await request.body?.cancel();
    const locked = await phase.lock({ doId: p.doId, runId: p.runId });
    return locked.ok ? reply(204) : reply(409, locked.error);
  }
  // #947: the wrapper's startup report of its int8 kernel class (POST
  // /v1/kernel/<class>, no query, no body); recorded once, before the gate phase.
  if (kernel !== undefined && url.pathname.startsWith(PIPELINE_KERNEL_PATH_PREFIX)) {
    const k = kernelOfPath(url.pathname);
    if (
      k === null ||
      url.protocol !== "http:" ||
      url.hostname !== PIPELINE_RESULT_HOST ||
      url.search !== ""
    )
      return reply(404, "not_found");
    if (request.method !== "POST") return reply(405, "method_not_allowed");
    await request.body?.cancel();
    const recorded = await kernel.report({ doId: p.doId, runId: p.runId }, k);
    return recorded.ok ? reply(204) : reply(409, recorded.error);
  }
  // #1027 (review M1): an image-form wrapper's confirmation (POST
  // /v1/code/<sha256>, no query, no body); recorded once, before the gate phase.
  if (code !== undefined && url.pathname.startsWith(PIPELINE_CODE_PATH_PREFIX)) {
    const d = imageCodeOfPath(url.pathname);
    if (
      d === null ||
      url.protocol !== "http:" ||
      url.hostname !== PIPELINE_RESULT_HOST ||
      url.search !== ""
    )
      return reply(404, "not_found");
    if (request.method !== "POST") return reply(405, "method_not_allowed");
    await request.body?.cancel();
    const recorded = await code.report({ doId: p.doId, runId: p.runId }, d);
    return recorded.ok ? reply(204) : reply(409, recorded.error);
  }
  // The intercept matched the hostname; the URL comes from the Host header.
  if (
    url.protocol !== "http:" ||
    url.hostname !== PIPELINE_RESULT_HOST ||
    url.pathname !== PIPELINE_RESULT_PATH ||
    url.search !== ""
  )
    return reply(404, "not_found");
  if (request.method !== "POST") return reply(405, "method_not_allowed");
  if (!contentTypeAllowed(request)) return reply(415, "invalid_content_type");
  const read = await readBoundedBody(request, MAX_SUMMARY_BYTES);
  if (!read.ok) return reply(read.status, "invalid_body");
  let body: unknown;
  try {
    body = JSON.parse(read.text);
  } catch {
    return reply(400, "invalid_body");
  }
  const summary = parseRunSummary(body);
  if (summary === null) return reply(400, "invalid_summary");
  const r = await deliver({ doId: p.doId, runId: p.runId }, summary);
  return r.ok ? reply(204) : reply(409, r.error);
}
