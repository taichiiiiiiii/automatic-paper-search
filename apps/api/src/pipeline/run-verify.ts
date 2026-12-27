// #1044 (design 57 §19.6 PR-d, D-57-31 / D-57-32): the VERIFY run (V) of the
// pipeline Worker — a NEW Container that re-checks the release of an earlier
// theme build (A) without running any theme CLI and without reading any
// outside data: its only inputs are A's release (manifest + objects in the
// shadow bucket, named by sha256) and T's tarball from codeload.
//
// Who decides what (the trust split):
//  - The START BODY names A (`gate.verify_run`, `verify_slot`,
//    `verify_manifest`). At the start the Durable Object resolves that from
//    R2 ONLY (resolveVerifySource): A's run manifest `shadow/<slot>/<run>/
//    manifest.json` and A's release manifest — both written by A's Durable
//    Object, never uploaded by a Container. A is refused unless that run
//    manifest says exit 0 + a passing publish-form verdict, the release key is
//    exactly the one A's (slot, runId, startedAt) names (releaseIdentity), the
//    release is a plain theme build on the same T (kind `publish`, no `replay`
//    or `verify` marker, nothing removed) and its files digest is A's verdict's.
//    The pair (A, the release key, the release's sha256, A's feature switches)
//    goes into V's run record: that is the marker, never the Container's word.
//  - The CONTAINER asks the run-result host for A's release
//    (`GET /v1/verify/manifest`) and for each candidate object
//    (`GET /v1/verify/object/<sha256>`). The Worker re-reads the manifest from
//    R2, compares its sha256 with the pinned one, serves only objects the
//    manifest names and checks each object's bytes against its name. The
//    wrapper re-checks sha256 and git blob of every byte it uses.
//  - The DO writes V's release manifest (and the R2 metadata of V's gate.json)
//    with the `verify` marker from its record, and only when every non-aggregate
//    file of V's gated tree has A's sha256 (`candidate_mismatch` otherwise).
//
// Nothing here moves a pointer, registers a version or publishes. The
// production Publisher reads no verify release yet (it refuses any manifest
// with `verify`, manifest-check.ts); PR-e decides when one may count.
//
// Pure (no `cloudflare:workers` import) so it is unit-tested in Node.

import { isServedRepoPath, SERVED_EXACT_PATHS } from "@paperpilot/core/served-paths";
import {
  isPipelineSlot,
  PIPELINE_RESULT_HOST,
  PIPELINE_SHADOW_ONLY_FEATURES,
  type PipelineFeatures,
  type PipelineSlot,
  parseStoredFeatures,
} from "./container-env.js";
import {
  CANDIDATE_EVENT_SKEW_MS,
  CANDIDATE_KIND,
  CANDIDATE_OBJECT_PREFIX,
  CANDIDATE_SCHEMA,
  type CandidateSkipReason,
  candidateFilesDigest,
  candidateFilesOf,
  candidateIdentity,
} from "./run-candidate.js";
import { PIPELINE_MANIFEST_NAME, sha256Hex, shadowPrefix } from "./run-output.js";
import {
  PIPELINE_RELEASE_MAX_OBJECT_BYTES,
  PIPELINE_RELEASE_MAX_OBJECTS,
  RELEASE_OBJECT_PREFIX,
  RELEASE_SCHEMA,
  releaseFilesDigest,
  releaseIdentity,
} from "./run-release.js";

/** Paths on PIPELINE_RESULT_HOST (apps/pipeline containerGateEnv.ts; pinned equal by a test). */
export const PIPELINE_VERIFY_MANIFEST_PATH = "/v1/verify/manifest";
export const PIPELINE_VERIFY_OBJECT_PREFIX = "/v1/verify/object/";
/** Response header with the sha256 of the served bytes. */
export const PIPELINE_VERIFY_SHA_HEADER = "x-paperpilot-sha256";

/** A's run manifest is a few KB (summary + files list). */
export const VERIFY_RUN_MANIFEST_MAX_BYTES = 64 * 1024;
/** A's release manifest: 1024 files × ~250 bytes at most. */
export const VERIFY_RELEASE_MANIFEST_MAX_BYTES = 1024 * 1024;
/**
 * One object: the release's own cap (SERVED_MAX_FILE_BYTES, 20 MiB), so no
 * object a release may hold is unservable (an 8 MiB cap here once made a
 * valid A with a larger file fail V's gate). The wrapper's cap
 * (apps/pipeline containerGate.ts VERIFY_OBJECT_MAX_BYTES) is pinned equal.
 */
export const VERIFY_OBJECT_MAX_BYTES = PIPELINE_RELEASE_MAX_OBJECT_BYTES;

/** R2 customMetadata names of the marker on V's gate.json and release manifest. */
export const VERIFY_RUN_META = "verify_run";
export const VERIFY_SLOT_META = "verify_slot";
export const VERIFY_MANIFEST_META = "verify_manifest";
export const VERIFY_MANIFEST_SHA_META = "verify_manifest_sha256";
export const VERIFY_SHADOW_ONLY_META = "verify_shadow_only";
/** #1052: `candidate` when V gated A's ungated candidate (absent otherwise). */
export const VERIFY_SOURCE_META = "verify_source";
export const VERIFY_META_KEYS = [
  VERIFY_RUN_META,
  VERIFY_SLOT_META,
  VERIFY_MANIFEST_META,
  VERIFY_MANIFEST_SHA_META,
  VERIFY_SHADOW_ONLY_META,
] as const;

const SHA1_RE = /^[0-9a-f]{40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

/**
 * The marker of a verify run: who A is and exactly which bytes of A's were
 * named, as the DO resolved them at V's start. Stored in V's run record,
 * copied to V's release manifest (`verify`), run manifest and gate.json
 * metadata.
 */
export interface VerifyMarker {
  /** A's runId and slot (the start body's, checked against A's R2 records). */
  run: string;
  slot: PipelineSlot;
  /** A's release manifest key and the sha256 of its bytes at V's start. */
  manifest_key: string;
  manifest_sha256: string;
  /**
   * A's verdict (from A's DO-written run manifest): its tree and files digest.
   * #1052: for a candidate source (`source: "candidate"`) A has no verdict:
   * `tree` is absent and `files_sha256` is the digest of the candidate's
   * theme files (the DO's candidate manifest, recomputed at V's resolve).
   */
  tree?: string;
  files_sha256: string;
  /** A's feature switches (run manifest), so a prod-side check can refuse them. */
  features: PipelineFeatures;
  /**
   * The shadow-only features (container-env.ts PIPELINE_SHADOW_ONLY_FEATURES)
   * A ran with a value other than `off`, sorted. A prod check refuses a V
   * whose A used any (PR-e); empty = none.
   */
  shadow_only: string[];
  /** A's int8 kernel class from its release (absent when A's release has none). */
  int8_kernel?: string;
  /**
   * #1052: present ONLY when V gates A's UNGATED candidate (`verify_source:
   * "candidate"`): `manifest_key` is then a `candidates/shadow/` key, A never
   * gated, and V's verdict is the only one. Absent = a #1044 release source.
   */
  source?: "candidate";
}

export type VerifySourceError =
  | "verify_source_missing"
  | "verify_source_not_passed"
  | "verify_source_release_skipped"
  | "verify_source_mismatch"
  | "verify_source_invalid"
  | "verify_check_failed"
  // #1052: A's DO skipped A's candidate (its run manifest names why: `reason`)
  | "verify_source_candidate_skipped"
  // #1052: A's candidate was not built on an x64-vnni Container (#947)
  | "verify_source_kernel";

export type ResolveVerifyResult =
  | { ok: true; marker: VerifyMarker }
  | {
      ok: false;
      error: VerifySourceError;
      /** #1052: A's DO's skip reason (`verify_source_candidate_skipped` only). */
      reason?: CandidateSkipReason;
    };

/** The subset of R2 the verify path reads. */
export interface VerifyBucket {
  get(key: string): Promise<{ size: number; body: ReadableStream } | null>;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Reads an R2 object's bytes within `max` (null = missing; throws when larger). */
export async function readObjectBytes(
  bucket: VerifyBucket,
  key: string,
  max: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const o = await bucket.get(key);
  if (o === null) return null;
  if (!Number.isInteger(o.size) || o.size < 0 || o.size > max) {
    try {
      await o.body.cancel();
    } catch {
      // the size decides
    }
    throw new VerifyTooLarge();
  }
  const bytes = new Uint8Array(await new Response(o.body).arrayBuffer());
  if (bytes.byteLength > max) throw new VerifyTooLarge();
  return bytes;
}

class VerifyTooLarge extends Error {}

function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return undefined;
  }
}

/** A release's served files: path → {sha256, git_blob, size} (null = malformed). */
export function releaseFilesOf(
  m: Record<string, unknown>,
): Record<string, { sha256: string; git_blob: string; size: number }> | null {
  if (!isRecord(m.files)) return null;
  const entries = Object.entries(m.files);
  if (entries.length === 0 || entries.length > PIPELINE_RELEASE_MAX_OBJECTS) return null;
  const out: Record<string, { sha256: string; git_blob: string; size: number }> = {};
  for (const [path, e] of entries) {
    if (!isServedRepoPath(path) || !isRecord(e)) return null;
    if (typeof e.sha256 !== "string" || !SHA256_RE.test(e.sha256)) return null;
    if (typeof e.git_blob !== "string" || !SHA1_RE.test(e.git_blob)) return null;
    if (typeof e.size !== "number" || !Number.isInteger(e.size) || e.size < 0) return null;
    out[path] = { sha256: e.sha256, git_blob: e.git_blob, size: e.size };
  }
  for (const agg of SERVED_EXACT_PATHS) if (!Object.hasOwn(out, agg)) return null;
  return out;
}

/** The shadow-only features a run used (value other than `off`), sorted. */
export function shadowOnlyFeaturesOf(features: PipelineFeatures): string[] {
  return PIPELINE_SHADOW_ONLY_FEATURES.filter((k) => {
    const v = features[k];
    return v !== undefined && v !== "off";
  }).sort();
}

/**
 * Start of a verify run: resolves A from R2 (see the file comment). Reads
 * only DO-written objects; every refusal writes nothing.
 *  - `verify_source_missing`: A's run manifest does not exist (A never ran,
 *    is still running, or ended without a summary — stopped, timed out).
 *  - `verify_source_not_passed`: A ended without exit 0 + a passing
 *    publish-form verdict (the gate failed, or the run failed / was stopped).
 *  - `verify_source_release_skipped`: A passed its gate but no release exists
 *    at the key (A's release step was skipped, e.g. an unconfirmed image form
 *    or a kernel refusal; or it is not written yet).
 *  - `verify_source_mismatch`: the named key is not A's, A gated another T,
 *    or the release's files are not A's verdict's.
 *  - `verify_source_invalid`: an object is malformed or too large, or the
 *    release is not a plain theme build (replay / verify / ingest / removals).
 *  - `verify_check_failed`: R2 failed (fail closed; the operator retries).
 */
export async function resolveVerifySource(
  bucket: VerifyBucket | undefined,
  gate: { tip: string; verify_run?: string; verify_slot?: string; verify_manifest?: string },
): Promise<ResolveVerifyResult> {
  const run = gate.verify_run;
  const slot = gate.verify_slot;
  const key = gate.verify_manifest;
  if (bucket === undefined || run === undefined || key === undefined || !isPipelineSlot(slot))
    return { ok: false, error: "verify_check_failed" };
  let runBytes: Uint8Array | null;
  let relBytes: Uint8Array | null;
  try {
    runBytes = await readObjectBytes(
      bucket,
      `${shadowPrefix(slot, run)}${PIPELINE_MANIFEST_NAME}`,
      VERIFY_RUN_MANIFEST_MAX_BYTES,
    );
    if (runBytes === null) return { ok: false, error: "verify_source_missing" };
    relBytes = await readObjectBytes(bucket, key, VERIFY_RELEASE_MANIFEST_MAX_BYTES);
  } catch (e) {
    return {
      ok: false,
      error: e instanceof VerifyTooLarge ? "verify_source_invalid" : "verify_check_failed",
    };
  }
  const rm = parseJson(runBytes);
  if (!isRecord(rm) || rm.schema !== "pipeline-shadow-manifest-v1")
    return { ok: false, error: "verify_source_invalid" };
  if (rm.slot !== slot || rm.runId !== run) return { ok: false, error: "verify_source_mismatch" };
  // A verify run's own run manifest carries `verify`: V is never an A.
  if (Object.hasOwn(rm, "verify")) return { ok: false, error: "verify_source_invalid" };
  const startedAt = rm.startedAt;
  if (typeof startedAt !== "number" || !Number.isInteger(startedAt) || startedAt <= 0)
    return { ok: false, error: "verify_source_invalid" };
  const features = parseStoredFeatures(rm.features);
  if (features === null) return { ok: false, error: "verify_source_invalid" };
  const s = rm.summary;
  const gv = isRecord(s) ? s.gate_verdict : undefined;
  if (
    !isRecord(s) ||
    s.exitCode !== 0 ||
    !isRecord(gv) ||
    gv.verdict !== "pass" ||
    gv.mode !== "publish" ||
    typeof gv.tree !== "string" ||
    !SHA1_RE.test(gv.tree) ||
    typeof gv.files_sha256 !== "string" ||
    !SHA256_RE.test(gv.files_sha256)
  )
    return { ok: false, error: "verify_source_not_passed" };
  const ident = await releaseIdentity(slot, run, startedAt);
  if (ident.key !== key) return { ok: false, error: "verify_source_mismatch" };
  if (relBytes === null) return { ok: false, error: "verify_source_release_skipped" };
  const m = parseJson(relBytes);
  if (!isRecord(m) || m.schema !== RELEASE_SCHEMA || m.channel !== "shadow")
    return { ok: false, error: "verify_source_invalid" };
  if (m.version_id !== ident.versionId) return { ok: false, error: "verify_source_mismatch" };
  const ref = `shadow-run-${run}`;
  if (m.queue_item_id !== ref || m.request_id !== ref)
    return { ok: false, error: "verify_source_mismatch" };
  // A plain theme build only: no replay, no verify, no ingest, no deletions.
  if (m.kind !== "publish" || Object.hasOwn(m, "replay") || Object.hasOwn(m, "verify"))
    return { ok: false, error: "verify_source_invalid" };
  if (!Array.isArray(m.removed) || m.removed.length !== 0)
    return { ok: false, error: "verify_source_invalid" };
  if (m.base_tip !== gate.tip || m.data_commit !== gate.tip)
    return { ok: false, error: "verify_source_mismatch" };
  const files = releaseFilesOf(m);
  if (files === null) return { ok: false, error: "verify_source_invalid" };
  const digest = await releaseFilesDigest(
    Object.fromEntries(Object.entries(files).map(([p, f]) => [p, f.sha256])),
  );
  if (digest !== gv.files_sha256) return { ok: false, error: "verify_source_mismatch" };
  const marker: VerifyMarker = {
    run,
    slot,
    manifest_key: key,
    manifest_sha256: await sha256Hex(relBytes),
    tree: gv.tree,
    files_sha256: digest,
    features,
    shadow_only: shadowOnlyFeaturesOf(features),
    ...(typeof m.int8_kernel === "string" ? { int8_kernel: m.int8_kernel.slice(0, 32) } : {}),
  };
  return { ok: true, marker };
}

const CANDIDATE_SKIP_SET: ReadonlySet<string> = new Set([
  "no_summary",
  "run_failed",
  "gate_verdict_present",
  "int8_kernel_unrecorded",
  "int8_kernel_unknown",
  "int8_kernel_not_vnni",
  "no_draft",
  "event_time_out_of_range",
  "objects_missing",
  "no_bucket",
  "r2_failed",
]);

/**
 * #1052 (design 57 §19.7.4): start (or wait step) of a verify run whose source
 * is A's UNGATED candidate. Reads only DO-written objects and re-derives every
 * check of A WITHOUT any verdict of A's (A never gated):
 *  - exit code + summary: A's run manifest has a summary with exit 0 and NO
 *    gate verdict (`verify_source_not_passed` / `verify_source_invalid`);
 *  - theme-build kind: A's run manifest carries the DO's `candidate` part (A
 *    was started `mode: "candidate"`) and the candidate manifest is
 *    `paperpilot-candidate-v1` / `ungated_candidate` / `gated: false` for
 *    exactly this run, slot, start and key (`verify_source_invalid` /
 *    `verify_source_mismatch`); a skipped candidate is
 *    `verify_source_candidate_skipped` with A's DO's reason;
 *  - base tip + tree: the candidate's `base_tip` / `base_tree` are V's T;
 *  - files digest: recomputed from the candidate's files and equal to both
 *    the manifest's and the run manifest's `files_sha256`;
 *  - no removals: `removed` is `[]` and the files are 1–4 files of one theme
 *    directory (lineage.json among them; never an aggregate);
 *  - kernel: `int8_kernel` is `x64-vnni` (`verify_source_kernel`);
 *  - event time: within A's run (started_at − skew .. created_at);
 *  - shadow-only features: from A's stored features, into the marker.
 */
export async function resolveVerifyCandidate(
  bucket: VerifyBucket | undefined,
  gate: {
    tip: string;
    tree: string;
    verify_run?: string;
    verify_slot?: string;
    verify_manifest?: string;
  },
): Promise<ResolveVerifyResult> {
  const run = gate.verify_run;
  const slot = gate.verify_slot;
  const key = gate.verify_manifest;
  if (bucket === undefined || run === undefined || key === undefined || !isPipelineSlot(slot))
    return { ok: false, error: "verify_check_failed" };
  let runBytes: Uint8Array | null;
  let candBytes: Uint8Array | null;
  try {
    runBytes = await readObjectBytes(
      bucket,
      `${shadowPrefix(slot, run)}${PIPELINE_MANIFEST_NAME}`,
      VERIFY_RUN_MANIFEST_MAX_BYTES,
    );
    if (runBytes === null) return { ok: false, error: "verify_source_missing" };
    candBytes = await readObjectBytes(bucket, key, VERIFY_RELEASE_MANIFEST_MAX_BYTES);
  } catch (e) {
    return {
      ok: false,
      error: e instanceof VerifyTooLarge ? "verify_source_invalid" : "verify_check_failed",
    };
  }
  const rm = parseJson(runBytes);
  if (!isRecord(rm) || rm.schema !== "pipeline-shadow-manifest-v1")
    return { ok: false, error: "verify_source_invalid" };
  if (rm.slot !== slot || rm.runId !== run) return { ok: false, error: "verify_source_mismatch" };
  if (Object.hasOwn(rm, "verify")) return { ok: false, error: "verify_source_invalid" };
  const startedAt = rm.startedAt;
  if (typeof startedAt !== "number" || !Number.isInteger(startedAt) || startedAt <= 0)
    return { ok: false, error: "verify_source_invalid" };
  const features = parseStoredFeatures(rm.features);
  if (features === null) return { ok: false, error: "verify_source_invalid" };
  const s = rm.summary;
  // Exit code and summary: re-derived without any verdict (A never gated).
  if (!isRecord(s) || s.exitCode !== 0) return { ok: false, error: "verify_source_not_passed" };
  if (Object.hasOwn(s, "gate_verdict")) return { ok: false, error: "verify_source_invalid" };
  // Theme-build kind: only a candidate-mode run's manifest has the DO's part.
  const part = rm.candidate;
  if (!isRecord(part)) return { ok: false, error: "verify_source_invalid" };
  const ident = await candidateIdentity(slot, run, startedAt);
  if (ident.key !== key) return { ok: false, error: "verify_source_mismatch" };
  if (part.state === "skipped") {
    const reason =
      typeof part.reason === "string" && CANDIDATE_SKIP_SET.has(part.reason)
        ? (part.reason as CandidateSkipReason)
        : undefined;
    return {
      ok: false,
      error: "verify_source_candidate_skipped",
      ...(reason !== undefined ? { reason } : {}),
    };
  }
  if (part.state !== "written" && part.state !== "exists")
    return { ok: false, error: "verify_source_candidate_skipped" };
  if (part.key !== key) return { ok: false, error: "verify_source_mismatch" };
  if (candBytes === null) return { ok: false, error: "verify_source_missing" };
  const m = parseJson(candBytes);
  if (
    !isRecord(m) ||
    m.schema !== CANDIDATE_SCHEMA ||
    m.kind !== CANDIDATE_KIND ||
    m.gated !== false ||
    m.channel !== "shadow"
  )
    return { ok: false, error: "verify_source_invalid" };
  if (
    m.candidate_id !== ident.candidateId ||
    m.run !== run ||
    m.slot !== slot ||
    m.started_at !== startedAt
  )
    return { ok: false, error: "verify_source_mismatch" };
  // Base tip and tree: V's T.
  if (m.base_tip !== gate.tip || m.base_tree !== gate.tree)
    return { ok: false, error: "verify_source_mismatch" };
  // No removals; one theme directory's files only.
  if (!Array.isArray(m.removed) || m.removed.length !== 0)
    return { ok: false, error: "verify_source_invalid" };
  const files = candidateFilesOf(m);
  if (files === null) return { ok: false, error: "verify_source_invalid" };
  // Kernel (#947): the CLI computed embeddings in A.
  if (m.int8_kernel !== "x64-vnni") return { ok: false, error: "verify_source_kernel" };
  // Event time within A's run (the DO checked it at the draft; checked again).
  const ev = typeof m.event_time === "string" ? Date.parse(m.event_time) : Number.NaN;
  const created = typeof m.created_at === "string" ? Date.parse(m.created_at) : Number.NaN;
  if (
    typeof m.event_time !== "string" ||
    !/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/.test(m.event_time) ||
    !Number.isFinite(ev) ||
    !Number.isFinite(created) ||
    ev < startedAt - CANDIDATE_EVENT_SKEW_MS ||
    ev > created + CANDIDATE_EVENT_SKEW_MS
  )
    return { ok: false, error: "verify_source_invalid" };
  // Files digest: recomputed, equal to the manifest's and the run manifest's.
  const digest = await candidateFilesDigest(
    Object.fromEntries(Object.entries(files).map(([p, f]) => [p, f.sha256])),
  );
  if (digest !== m.files_sha256 || digest !== part.files_sha256)
    return { ok: false, error: "verify_source_mismatch" };
  const marker: VerifyMarker = {
    run,
    slot,
    manifest_key: key,
    manifest_sha256: await sha256Hex(candBytes),
    files_sha256: digest,
    features,
    shadow_only: shadowOnlyFeaturesOf(features),
    int8_kernel: "x64-vnni",
    source: "candidate",
  };
  return { ok: true, marker };
}

/** V's gate.json / release-manifest metadata (empty for any run that is not V). */
export function verifyMarkerMetadata(marker: VerifyMarker | undefined): Record<string, string> {
  if (marker === undefined) return {};
  return {
    [VERIFY_RUN_META]: marker.run,
    [VERIFY_SLOT_META]: marker.slot,
    [VERIFY_MANIFEST_META]: marker.manifest_key,
    [VERIFY_MANIFEST_SHA_META]: marker.manifest_sha256,
    [VERIFY_SHADOW_ONLY_META]: JSON.stringify(marker.shadow_only),
    // #1052: only when V gated A's ungated candidate (absent for #1044 sources).
    ...(marker.source === "candidate" ? { [VERIFY_SOURCE_META]: "candidate" } : {}),
  };
}

// ------------------------------------------------------------ the record side

export type VerifyLookup =
  | { ok: true; marker: VerifyMarker }
  | {
      ok: false;
      error: "stale_run" | "run_ended" | "summary_recorded" | "gate_phase_started" | "not_verify";
    }
  /** #1044 (prefetch): A's release is not resolved yet (manifest: 202, retry after `retryAfterMs`). */
  | { ok: false; error: "verify_waiting"; retryAfterMs: number }
  /** #1044 (prefetch): the DO ended the wait (run-verify-wait.ts VerifyWaitError); no release follows. */
  | { ok: false; error: VerifyWaitEndError };

/** run-verify-wait.ts VerifyWaitError (repeated here: that module imports this one). */
export type VerifyWaitEndError =
  | "verify_source_missing"
  | "verify_source_not_passed"
  | "verify_source_release_skipped"
  | "verify_source_mismatch"
  | "verify_source_invalid"
  | "verify_source_replaced"
  | "verify_prefetch_stale_source"
  | "verify_wait_timeout"
  // #1052 (candidate source)
  | "verify_source_candidate_skipped"
  | "verify_source_kernel";

/**
 * The DO's answer to the run-result host: A's release of `runId`, only while
 * that run is the stored, open verify run and before its gate phase and its
 * summary (the candidate is fetched before the egress lock; afterwards the
 * gate only reads what it already holds).
 */
export function verifySourceForRun(
  record: {
    runId: string;
    endedAt?: number;
    summary?: unknown;
    gatePhaseAt?: number;
    gate?: { mode?: string };
    verify?: VerifyMarker;
  } | null,
  runId: string,
): VerifyLookup {
  if (record === null || record.runId !== runId) return { ok: false, error: "stale_run" };
  if (record.endedAt !== undefined) return { ok: false, error: "run_ended" };
  if (record.gate?.mode !== "verify" || record.verify === undefined)
    return { ok: false, error: "not_verify" };
  if (record.summary !== undefined) return { ok: false, error: "summary_recorded" };
  if (record.gatePhaseAt !== undefined) return { ok: false, error: "gate_phase_started" };
  return { ok: true, marker: record.verify };
}

const LOOKUP_STATUS: Record<Exclude<VerifyLookup, { ok: true }>["error"], number> = {
  stale_run: 409,
  run_ended: 409,
  summary_recorded: 409,
  gate_phase_started: 409,
  not_verify: 404,
  // #1044 (prefetch): the manifest answers 202 while waiting; an object 409.
  verify_waiting: 409,
  verify_source_missing: 409,
  verify_source_not_passed: 409,
  verify_source_release_skipped: 409,
  verify_source_mismatch: 409,
  verify_source_invalid: 422,
  verify_source_replaced: 409,
  verify_prefetch_stale_source: 409,
  verify_wait_timeout: 409,
  verify_source_candidate_skipped: 409,
  verify_source_kernel: 409,
};

function json(body: Record<string, unknown>, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

/** True for a verify GET on the run-result host. */
export function isVerifyRequest(url: URL): boolean {
  return (
    url.pathname === PIPELINE_VERIFY_MANIFEST_PATH ||
    url.pathname.startsWith(PIPELINE_VERIFY_OBJECT_PREFIX)
  );
}

/**
 * The serving half (`GET /v1/verify/manifest`, `GET /v1/verify/object/<sha256>`
 * on PIPELINE_RESULT_HOST, reached only through this run's intercept). The
 * manifest is re-read from R2 and must still hash to the pinned sha256
 * (`verify_source_changed` otherwise); an object must be named by that
 * manifest (`not_in_source`) and its bytes must hash to its name
 * (`object_corrupt`). Bytes are served with their sha256 in a header.
 */
export async function serveVerifySource(
  request: Request,
  url: URL,
  lookup: () => Promise<VerifyLookup>,
  bucket: VerifyBucket | undefined,
): Promise<Response> {
  if (url.protocol !== "http:" || url.hostname !== PIPELINE_RESULT_HOST || url.search !== "")
    return json({ ok: false, error: "not_found" }, 404);
  let objectSha: string | null = null;
  if (url.pathname !== PIPELINE_VERIFY_MANIFEST_PATH) {
    objectSha = url.pathname.slice(PIPELINE_VERIFY_OBJECT_PREFIX.length);
    if (!SHA256_RE.test(objectSha)) return json({ ok: false, error: "not_found" }, 404);
  }
  if (request.method !== "GET") return json({ ok: false, error: "method_not_allowed" }, 405);
  const found = await lookup();
  if (!found.ok) {
    // #1044 (prefetch): the wrapper polls the manifest until A's release exists.
    if (found.error === "verify_waiting" && objectSha === null) {
      const seconds = Math.max(1, Math.ceil(found.retryAfterMs / 1000));
      return new Response(
        JSON.stringify({ ok: false, error: "verify_waiting", retryAfter: seconds }),
        {
          status: 202,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
            "retry-after": String(seconds),
          },
        },
      );
    }
    return json({ ok: false, error: found.error }, LOOKUP_STATUS[found.error]);
  }
  if (bucket === undefined) return json({ ok: false, error: "no_bucket" }, 503);
  const marker = found.marker;
  let manifest: Uint8Array<ArrayBuffer> | null;
  try {
    manifest = await readObjectBytes(
      bucket,
      marker.manifest_key,
      VERIFY_RELEASE_MANIFEST_MAX_BYTES,
    );
  } catch {
    return json({ ok: false, error: "r2_failed" }, 502);
  }
  if (manifest === null || (await sha256Hex(manifest)) !== marker.manifest_sha256)
    return json({ ok: false, error: "verify_source_changed" }, 409);
  // #1045 review (low): the bytes read from R2 are served as they are (no copy).
  const send = (bytes: Uint8Array<ArrayBuffer>, sha: string, type: string) =>
    new Response(bytes, {
      status: 200,
      headers: {
        "content-type": type,
        "content-length": String(bytes.byteLength),
        [PIPELINE_VERIFY_SHA_HEADER]: sha,
        "cache-control": "no-store",
      },
    });
  if (objectSha === null) return send(manifest, marker.manifest_sha256, "application/json");
  const m = parseJson(manifest);
  // #1052: a candidate source names its files (and keeps its objects) apart
  // from every release: candidates/objects/sha256/.
  const candidate = marker.source === "candidate";
  const files = isRecord(m) ? (candidate ? candidateFilesOf(m) : releaseFilesOf(m)) : null;
  if (files === null) return json({ ok: false, error: "verify_source_changed" }, 409);
  const entry = Object.values(files).find((f) => f.sha256 === objectSha);
  if (entry === undefined) return json({ ok: false, error: "not_in_source" }, 404);
  let bytes: Uint8Array<ArrayBuffer> | null;
  try {
    bytes = await readObjectBytes(
      bucket,
      `${candidate ? CANDIDATE_OBJECT_PREFIX : RELEASE_OBJECT_PREFIX}${objectSha}`,
      VERIFY_OBJECT_MAX_BYTES,
    );
  } catch {
    return json({ ok: false, error: "r2_failed" }, 502);
  }
  if (bytes === null) return json({ ok: false, error: "object_missing" }, 404);
  if (bytes.byteLength !== entry.size || (await sha256Hex(bytes)) !== objectSha)
    return json({ ok: false, error: "object_corrupt" }, 409);
  return send(bytes, objectSha, "application/octet-stream");
}

// ------------------------------------------------------------ the release side

export type VerifyCandidateRefusal = "verify_source_changed" | "candidate_mismatch";

/**
 * V's release check (finalizeShadowRelease): A's manifest is re-read and must
 * still hash to the pinned sha256; V's gated tree must serve exactly A's
 * paths and every non-aggregate file must have A's sha256 (the candidate the
 * Container gated is A's, byte for byte). The aggregates are V's own rebuild:
 * `aggregates_match` says whether they equal A's (report only; a reader
 * compares the two releases' files digests).
 */
export async function checkVerifyCandidate(
  bucket: VerifyBucket | undefined,
  marker: VerifyMarker,
  vFiles: Readonly<Record<string, string>>,
): Promise<
  | { ok: true; aggregates_match: boolean | null }
  | { ok: false; error: VerifyCandidateRefusal | "r2_failed" }
> {
  if (bucket === undefined) return { ok: false, error: "r2_failed" };
  let bytes: Uint8Array | null;
  try {
    bytes = await readObjectBytes(bucket, marker.manifest_key, VERIFY_RELEASE_MANIFEST_MAX_BYTES);
  } catch {
    return { ok: false, error: "r2_failed" };
  }
  if (bytes === null || (await sha256Hex(bytes)) !== marker.manifest_sha256)
    return { ok: false, error: "verify_source_changed" };
  const m = parseJson(bytes);
  // #1052: a candidate source: every candidate file must be in V's gated
  // tree with the candidate's sha256 (V gated exactly A's ungated bytes). A
  // has no aggregates of its own, so there is nothing to compare: null.
  if (marker.source === "candidate") {
    const cFiles = isRecord(m) ? candidateFilesOf(m) : null;
    if (cFiles === null) return { ok: false, error: "verify_source_changed" };
    for (const [p, f] of Object.entries(cFiles))
      if (vFiles[p] !== f.sha256) return { ok: false, error: "candidate_mismatch" };
    return { ok: true, aggregates_match: null };
  }
  const aFiles = isRecord(m) ? releaseFilesOf(m) : null;
  if (aFiles === null) return { ok: false, error: "verify_source_changed" };
  const aPaths = Object.keys(aFiles).sort();
  const vPaths = Object.keys(vFiles).sort();
  if (aPaths.length !== vPaths.length || aPaths.some((p, i) => p !== vPaths[i]))
    return { ok: false, error: "candidate_mismatch" };
  let aggregates_match = true;
  for (const p of aPaths) {
    const same = aFiles[p]!.sha256 === vFiles[p];
    if ((SERVED_EXACT_PATHS as readonly string[]).includes(p)) {
      if (!same) aggregates_match = false;
    } else if (!same) return { ok: false, error: "candidate_mismatch" };
  }
  return { ok: true, aggregates_match };
}
