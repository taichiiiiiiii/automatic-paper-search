// #890 (design 57 §12 PR8d, §3.2/§3.3, §5.1 step 9): a gated shadow run's
// RELEASE VERSION in the private shadow bucket (binding SHADOW_R2, only in
// wrangler.pipeline.jsonc). Nothing here moves a pointer, registers a
// version with the Publisher DO, updates a ref or publishes: the bucket has
// no public URL and nothing serves it.
//
// What is written, for a run started with `gate` whose Container gate
// answered `pass` (report only otherwise):
//  - `objects/sha256/<64 hex>`: every served file (P) of the GATED tree,
//    named by its content's sha256. Each write is create-only
//    (`If-None-Match: *`) with R2's own sha256 check; an object that already
//    exists has the same bytes (content address), so "exists" is success —
//    re-running is idempotent.
//  - `releases/shadow/<stamp>-<version id>.json`: the `paperpilot-release-v1`
//    manifest, create-only and append-only. Its key is derived from the run
//    (slot, runId, startedAt): the same run always names the same key.
//
// Order (N1): the Container PUTs the objects and then a DRAFT (the verdict's
// tree, `files_sha256`, path → sha256, `data/config` blob ids, as_of) over
// the run-result host while the run is still running. The manifest is
// written by the Durable Object only after the summary arrived (no later
// upload is accepted), the in-flight object writes were awaited, and:
//  - the summary's `gate_verdict` is `pass`;
//  - the draft's `tree` is the verdict's `tree` and its `files_sha256` is
//    the verdict's `files_sha256`, recomputed here from the draft's files
//    with `@paperpilot/core/served-paths` `servedFilesDigestText` (the same
//    digest the Publisher DO's `prepare_commit` compares, manifest-check.ts);
//  - every file's object was stored by THIS run (size and git blob id
//    computed here from the bytes that were stored).
// A later ref update (PR8e) may only follow a written manifest (§5.1 step 9).
//
// Trust (design 57 §12 PR8c (7)): the verdict and the bytes come from the
// Container, where the gated tree's own code ran; they are not protected
// from it. So a shadow version written here is an observation, never input
// to the Publisher DO (no register_version / prepare_commit / flip) until
// T's reachability from develop and the output protection exist.
//
// Pure (no `cloudflare:workers` import) so it is unit-tested in Node.

import {
  isServedRepoPath,
  SERVED_EXACT_PATHS,
  SERVED_MAX_FILE_BYTES,
  servedFilesDigestText,
} from "@paperpilot/core/served-paths";
import { PIPELINE_RESULT_HOST, type PipelineSlot } from "./container-env.js";
import { imageCodeRefusal } from "./run-code.js";
import { type KernelRefusal, kernelRefusal, type PipelineInt8Kernel } from "./run-kernel.js";
import {
  containsSecret,
  createOnly,
  gateCodeMetadata,
  type InflightOutputs,
  PIPELINE_MANIFEST_DRAIN_MS,
  PIPELINE_OUTPUT_SHA_HEADER,
  type ShadowBucket,
  sha256Hex,
} from "./run-output.js";
import type { RunSummary } from "./run-result.js";
import {
  checkVerifyCandidate,
  type VerifyBucket,
  type VerifyMarker,
  verifyMarkerMetadata,
} from "./run-verify.js";

/** Path prefix of every release upload on PIPELINE_RESULT_HOST. */
export const PIPELINE_RELEASE_PATH_PREFIX = "/v1/release/";
/** `PUT /v1/release/object/<sha256>`: one served file's bytes. */
export const PIPELINE_RELEASE_OBJECT_PREFIX = "/v1/release/object/";
/** `PUT /v1/release/draft`: the draft of the manifest (JSON). */
export const PIPELINE_RELEASE_DRAFT_PATH = "/v1/release/draft";
export const RELEASE_DRAFT_SCHEMA = "pipeline-release-draft-v1";
export const RELEASE_SCHEMA = "paperpilot-release-v1";
/** Stage 3 writes the shadow channel only (§3.2). */
export const PIPELINE_RELEASE_CHANNEL = "shadow";
export const RELEASE_OBJECT_PREFIX = "objects/sha256/";
export const RELEASE_MANIFEST_PREFIX = `releases/${PIPELINE_RELEASE_CHANNEL}/`;

/** Objects per run (P is 67 files on 2026-12-23). */
export const PIPELINE_RELEASE_MAX_OBJECTS = 1024;
/** All objects of a run together (P is ~8.7 MB on 2026-12-23). */
export const PIPELINE_RELEASE_MAX_RUN_BYTES = 64 * 1024 * 1024;
/** One object: the served-file cap of P. */
export const PIPELINE_RELEASE_MAX_OBJECT_BYTES = SERVED_MAX_FILE_BYTES;
export const PIPELINE_RELEASE_MAX_DRAFT_BYTES = 256 * 1024;
export const PIPELINE_RELEASE_MAX_INPUTS = 512;

/** The gates a passing verdict has run (release/gate G1–G10). */
export const RELEASE_GATE_IDS = [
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

const SHA1_RE = /^[0-9a-f]{40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const AS_OF_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;
const ISO_LOOSE_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+(?:Z|[+-][0-9]{2}:[0-9]{2})$/;
const CONFIG_INPUT_RE = /^data\/config\/[A-Za-z0-9._/-]+$/;
const CONTENT_LENGTH = /^(?:0|[1-9][0-9]*)$/;

/** One object this run stored (or found stored: same content address). */
export interface ReleaseObjectEntry {
  sha256: string;
  bytes: number;
  /** `git hash-object` of the bytes (computed by the Worker). */
  git_blob: string;
  /** false while the R2 write is in flight (reserved in the record first). */
  stored: boolean;
  /** true when R2 already held the object (create-only answered null). */
  existed?: boolean;
}

/** What the Container sends after the objects (validated by parseReleaseDraft). */
export interface ReleaseDraft {
  schema: typeof RELEASE_DRAFT_SCHEMA;
  /** T (must be the run's `gate.tip`). */
  tip: string;
  /** The gated tree (the verdict's `tree`). */
  tree: string;
  /** The verdict's `files_sha256`. */
  files_sha256: string;
  /** Every served path of the gated tree → its sha256. */
  files: Record<string, string>;
  /** `data/config/**` of the gated tree → git blob id (§3.3 `inputs`). */
  inputs: Record<string, string>;
  as_of: string;
  as_of_inputs: { event_time: string; tip_as_of: string | null };
  removed: string[];
}

export const RELEASE_SKIP_REASONS = [
  "no_gate_verdict",
  "gate_not_pass",
  "no_draft",
  "tree_mismatch",
  "files_mismatch",
  "objects_missing",
  "no_bucket",
  "r2_failed",
  // #968: the summary's gate form is not the one the run was started with
  "mode_mismatch",
  // #992: a replay run whose start body lacks the (promoted, promoted_tree) pair
  "replay_marker_missing",
  // #947 (D-57-28): a theme build whose Container did not report x64-vnni
  // before its gate phase (run-kernel.ts); its embeddings were computed on
  // another int8 kernel (or one nobody recorded), so its output never becomes
  // a release
  "int8_kernel_unrecorded",
  "int8_kernel_unknown",
  "int8_kernel_not_vnni",
  // #1027 (review M1): a run started with `gate.code: "image"` whose wrapper
  // never confirmed that it ran the image form (no record digest before the
  // gate phase, or a summary naming another or none — an image built before
  // #1027 gates with T's code whatever the start asked; run-code.ts)
  "gate_code_unconfirmed",
  // #1044: a verify run whose record lacks the DO's marker (never written by
  // a Container), whose source release changed after the start, or whose
  // gated tree is not A's candidate byte for byte (run-verify.ts)
  "verify_marker_missing",
  "verify_source_changed",
  "candidate_mismatch",
] as const;
export type ReleaseSkipReason = (typeof RELEASE_SKIP_REASONS)[number];

/** The run record's release part (PipelineRunRecord.release). */
export interface ReleaseRecord {
  objects: ReleaseObjectEntry[];
  draft?: ReleaseDraft;
  /** Set once, after the summary: written / exists (key already there) / skipped. */
  state?: "written" | "exists" | "skipped";
  reason?: ReleaseSkipReason;
  key?: string;
  version_id?: string;
  files_sha256?: string;
  /**
   * #1044: a verify run's release only: whether V's rebuilt aggregates equal A's.
   * #1052: null when V gated A's ungated candidate (A has no aggregates).
   */
  aggregates_match?: boolean | null;
}

// ------------------------------------------------------------ git / ids

/** `git hash-object` of `bytes` (SHA-1 over `blob <n>\0` + bytes). */
export async function gitBlobSha(bytes: Uint8Array): Promise<string> {
  const head = new TextEncoder().encode(`blob ${bytes.byteLength}\0`);
  const all = new Uint8Array(head.byteLength + bytes.byteLength);
  all.set(head, 0);
  all.set(bytes, head.byteLength);
  const digest = await crypto.subtle.digest("SHA-1", all as unknown as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** sha256 hex of `servedFilesDigestText(files)` (the verdict's `files_sha256`). */
export async function releaseFilesDigest(files: Readonly<Record<string, string>>): Promise<string> {
  return sha256Hex(new TextEncoder().encode(servedFilesDigestText(files)));
}

/** `YYYYMMDDTHHMMSSZ` of epoch ms. */
export function releaseStamp(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 19).replace(/[-:]/g, "")}Z`;
}

/**
 * The run's version id and manifest key: `v-<stamp of startedAt>-<6 hex of
 * sha256("<slot>/<runId>")>` and `releases/shadow/<stamp>-<version id>.json`
 * (pipeline manifest.ts `makeVersionId` / `manifestKey`). Deterministic: a
 * run names one key, so the create-only write can never fork a version.
 */
export async function releaseIdentity(
  slot: PipelineSlot,
  runId: string,
  startedAt: number,
): Promise<{ versionId: string; key: string }> {
  const hex = (await sha256Hex(new TextEncoder().encode(`${slot}/${runId}`))).slice(0, 6);
  const stamp = releaseStamp(startedAt);
  const versionId = `v-${stamp}-${hex}`;
  return { versionId, key: `${RELEASE_MANIFEST_PREFIX}${stamp}-${versionId}.json` };
}

export function releaseObjectKey(sha256: string): string {
  if (!SHA256_RE.test(sha256)) throw new TypeError("bad sha256");
  return `${RELEASE_OBJECT_PREFIX}${sha256}`;
}

/** Content type the Function answers with (pipeline servedPaths.ts contentTypeFor). */
export function releaseContentType(path: string): string {
  return path.endsWith(".xml") ? "application/xml" : "application/json";
}

// ------------------------------------------------------------ the draft

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function epochSecond(iso: string): number | null {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
}

const DRAFT_KEYS = [
  "schema",
  "tip",
  "tree",
  "files_sha256",
  "files",
  "inputs",
  "as_of",
  "as_of_inputs",
  "removed",
] as const;

/**
 * Strict: exactly the draft keys; hex ids; `files` = served paths (P) with
 * sha256 values, the three aggregates included, at most
 * PIPELINE_RELEASE_MAX_OBJECTS; `inputs` = `data/config/**` paths with blob
 * ids; `as_of` = max(event_time, tip_as_of) in whole seconds (§3.4);
 * `removed` sorted, unique, in P and not served. Null otherwise.
 */
export function parseReleaseDraft(value: unknown): ReleaseDraft | null {
  if (!isRecord(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== DRAFT_KEYS.length || !DRAFT_KEYS.every((k) => Object.hasOwn(value, k)))
    return null;
  const v = value;
  if (v.schema !== RELEASE_DRAFT_SCHEMA) return null;
  if (typeof v.tip !== "string" || !SHA1_RE.test(v.tip)) return null;
  if (typeof v.tree !== "string" || !SHA1_RE.test(v.tree)) return null;
  if (typeof v.files_sha256 !== "string" || !SHA256_RE.test(v.files_sha256)) return null;
  if (!isRecord(v.files)) return null;
  const fileEntries = Object.entries(v.files);
  if (fileEntries.length === 0 || fileEntries.length > PIPELINE_RELEASE_MAX_OBJECTS) return null;
  const files: Record<string, string> = {};
  for (const [path, sha] of fileEntries) {
    if (!isServedRepoPath(path) || typeof sha !== "string" || !SHA256_RE.test(sha)) return null;
    files[path] = sha;
  }
  for (const agg of SERVED_EXACT_PATHS) if (!Object.hasOwn(files, agg)) return null;
  if (!isRecord(v.inputs)) return null;
  const inputEntries = Object.entries(v.inputs);
  if (inputEntries.length > PIPELINE_RELEASE_MAX_INPUTS) return null;
  const inputs: Record<string, string> = {};
  for (const [path, sha] of inputEntries) {
    if (
      !CONFIG_INPUT_RE.test(path) ||
      path.split("/").some((p) => p === "" || p === "." || p === "..") ||
      typeof sha !== "string" ||
      !SHA1_RE.test(sha)
    )
      return null;
    inputs[path] = sha;
  }
  if (typeof v.as_of !== "string" || !AS_OF_RE.test(v.as_of)) return null;
  const ai = v.as_of_inputs;
  if (
    !isRecord(ai) ||
    Object.keys(ai).length !== 2 ||
    typeof ai.event_time !== "string" ||
    !AS_OF_RE.test(ai.event_time) ||
    !Object.hasOwn(ai, "tip_as_of") ||
    !(
      ai.tip_as_of === null ||
      (typeof ai.tip_as_of === "string" && ISO_LOOSE_RE.test(ai.tip_as_of))
    )
  )
    return null;
  const eventSec = epochSecond(ai.event_time);
  const tipSec = ai.tip_as_of === null ? null : epochSecond(ai.tip_as_of as string);
  const asOfSec = epochSecond(v.as_of);
  if (eventSec === null || asOfSec === null || (ai.tip_as_of !== null && tipSec === null))
    return null;
  if (asOfSec !== (tipSec !== null && tipSec > eventSec ? tipSec : eventSec)) return null;
  if (!Array.isArray(v.removed) || v.removed.length > PIPELINE_RELEASE_MAX_OBJECTS) return null;
  const removed = v.removed as unknown[];
  for (let i = 0; i < removed.length; i += 1) {
    const p = removed[i];
    if (typeof p !== "string" || !isServedRepoPath(p) || Object.hasOwn(files, p)) return null;
    if (i > 0 && !((removed[i - 1] as string) < p)) return null;
  }
  return {
    schema: RELEASE_DRAFT_SCHEMA,
    tip: v.tip,
    tree: v.tree,
    files_sha256: v.files_sha256,
    files,
    inputs,
    as_of: v.as_of,
    as_of_inputs: { event_time: ai.event_time, tip_as_of: ai.tip_as_of as string | null },
    removed: removed as string[],
  };
}

// ------------------------------------------------------------ requests

export type ParsedReleaseRequest =
  | { ok: true; kind: "object"; sha256: string; bytes: Uint8Array }
  | { ok: true; kind: "draft"; draft: ReleaseDraft }
  | { ok: false; status: number; error: string };

async function readBounded(
  request: Request,
  max: number,
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; status: 400 | 413 }> {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    if (!CONTENT_LENGTH.test(declared)) return { ok: false, status: 400 };
    if (Number(declared) > max) return { ok: false, status: 413 };
  }
  if (request.body === null) return { ok: true, bytes: new Uint8Array(0) };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array)) return { ok: false, status: 400 };
      total += value.byteLength;
      if (total > max) {
        try {
          await reader.cancel();
        } catch {
          // the cap decides the answer
        }
        return { ok: false, status: 413 };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, status: 400 };
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.byteLength;
  }
  return { ok: true, bytes };
}

/**
 * Validates one release upload: `PUT /v1/release/object/<sha256>` (body =
 * the bytes, sha256 of the body = the name = the sha header) or `PUT
 * /v1/release/draft` (body = the draft JSON, its sha256 = the header), no
 * query, `content-type: application/octet-stream`, within the caps, and no
 * Worker secret in the bytes.
 */
export async function parseReleaseRequest(
  request: Request,
  url: URL,
  secrets: readonly string[],
): Promise<ParsedReleaseRequest> {
  if (
    url.protocol !== "http:" ||
    url.hostname !== PIPELINE_RESULT_HOST ||
    !url.pathname.startsWith(PIPELINE_RELEASE_PATH_PREFIX) ||
    url.search !== ""
  )
    return { ok: false, status: 404, error: "not_found" };
  let kind: "object" | "draft";
  let named: string | null = null;
  if (url.pathname === PIPELINE_RELEASE_DRAFT_PATH) kind = "draft";
  else if (url.pathname.startsWith(PIPELINE_RELEASE_OBJECT_PREFIX)) {
    kind = "object";
    named = url.pathname.slice(PIPELINE_RELEASE_OBJECT_PREFIX.length);
    if (!SHA256_RE.test(named)) return { ok: false, status: 404, error: "not_found" };
  } else return { ok: false, status: 404, error: "not_found" };
  if (request.method !== "PUT") return { ok: false, status: 405, error: "method_not_allowed" };
  if (request.headers.get("content-type") !== "application/octet-stream")
    return { ok: false, status: 415, error: "invalid_content_type" };
  const claimed = request.headers.get(PIPELINE_OUTPUT_SHA_HEADER);
  if (claimed === null || !SHA256_RE.test(claimed))
    return { ok: false, status: 400, error: "invalid_sha256" };
  if (named !== null && claimed !== named)
    return { ok: false, status: 400, error: "sha256_mismatch" };
  const read = await readBounded(
    request,
    kind === "object" ? PIPELINE_RELEASE_MAX_OBJECT_BYTES : PIPELINE_RELEASE_MAX_DRAFT_BYTES,
  );
  if (!read.ok)
    return {
      ok: false,
      status: read.status,
      error: read.status === 413 ? "too_large" : "invalid_body",
    };
  const sha256 = await sha256Hex(read.bytes);
  if (sha256 !== claimed) return { ok: false, status: 400, error: "sha256_mismatch" };
  if (containsSecret(read.bytes, secrets))
    return { ok: false, status: 422, error: "secret_in_output" };
  if (kind === "object") return { ok: true, kind, sha256, bytes: read.bytes };
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(read.bytes));
  } catch {
    return { ok: false, status: 400, error: "invalid_body" };
  }
  const draft = parseReleaseDraft(parsed);
  if (draft === null) return { ok: false, status: 400, error: "invalid_draft" };
  return { ok: true, kind, draft };
}

// ------------------------------------------------------------ the record

/** What the release functions read/write of the run record. */
export interface ReleaseRunRecord {
  runId: string;
  slot?: PipelineSlot;
  startedAt: number;
  endedAt?: number;
  summary?: RunSummary;
  /**
   * #968: `mode: "ingest"` = a run of the gate's ingest form (release kind
   * `ingest`). #992: `replay` is the publish form on T (release kind `publish`).
   */
  gate?: {
    tip: string;
    tree: string;
    mode?: "ingest" | "replay" | "verify" | "candidate";
    /** #992: the replay form's promote commit P and its tree (the trusted start body). */
    promoted?: string;
    promoted_tree?: string;
    /** #1027: the start body's `code: "image"` (the trusted record; absent = the tree form). */
    code?: "image";
  };
  release?: ReleaseRecord;
  /** #947: the wrapper's startup report, stored before the gate phase (run-kernel.ts). */
  int8Kernel?: PipelineInt8Kernel;
  /** #1027 (review M1): the image-form wrapper's record digest (run-code.ts). */
  imageCode?: string;
  /** #1044: a verify run's marker (the DO's, resolved at the start; run-verify.ts). */
  verify?: VerifyMarker;
}

export interface ReleaseStore<R extends ReleaseRunRecord> {
  get(): Promise<R | null>;
  put(record: R): Promise<void>;
}

export type StoreReleaseResult =
  | { ok: true; key?: string; sha256?: string; bytes?: number; existed?: boolean }
  | {
      ok: false;
      error:
        | "stale_run"
        | "run_ended"
        | "summary_recorded"
        | "no_slot"
        | "no_gate"
        | "no_bucket"
        | "duplicate"
        | "tip_mismatch"
        | "too_many"
        | "too_large"
        | "r2_failed";
    };

/**
 * #1150: the edits of the run record that the release uploads make, one at a
 * time. V sends up to 6 objects at once, and each edit is a read followed by a
 * write of the whole record: two that overlap would drop an entry, and the
 * release then ends as `objects_missing`. Only storage calls run inside, never
 * the R2 write. One per Durable Object instance (worker.ts).
 */
export class RecordEdits {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(edit: () => Promise<T>): Promise<T> {
    const result = this.tail.then(edit);
    this.tail = result.catch(() => undefined);
    return result;
  }
}

function openRunCheck<R extends ReleaseRunRecord>(
  cur: R | null,
  runId: string,
): Extract<StoreReleaseResult, { ok: false }>["error"] | null {
  if (cur === null || cur.runId !== runId) return "stale_run";
  if (cur.endedAt !== undefined) return "run_ended";
  if (cur.summary !== undefined) return "summary_recorded";
  if (cur.slot === undefined) return "no_slot";
  if (cur.gate === undefined) return "no_gate";
  // #1052: a candidate-mode run never gates, so it never uploads a release:
  // its Container cannot put anything where a release reader looks.
  if (cur.gate.mode === "candidate") return "no_gate";
  return null;
}

/**
 * Stores one served file of a gated run as `objects/sha256/<sha256>` —
 * only while that run is the stored one, has not ended, has no summary yet
 * and was started with `gate`, within the per-run caps. The entry is
 * reserved BEFORE the R2 write (the input gate opens during it), marked
 * stored after, and removed again if the write fails. The write is
 * create-only with R2's sha256 check; an existing object (content address:
 * the same bytes) counts as stored. A second upload of the same sha256 in
 * one run answers ok (a retry of a timed-out attempt).
 */
export async function recordReleaseObject<R extends ReleaseRunRecord>(
  deps: { store: ReleaseStore<R>; bucket: ShadowBucket | undefined; edits?: RecordEdits },
  runId: string,
  sha256: string,
  bytes: Uint8Array,
): Promise<StoreReleaseResult> {
  const { store, bucket } = deps;
  const edits = deps.edits ?? new RecordEdits();
  if (bucket === undefined) return { ok: false, error: "no_bucket" };
  // #892: everything that is not a storage call is awaited BEFORE the read.
  // A Durable Object's input gate stays closed only across storage calls; a
  // WebCrypto await between get() and put() lets another upload of the same
  // run read the same record, and the later put() drops the earlier entry
  // (the manifest then fails with objects_missing).
  const git_blob = await gitBlobSha(bytes);
  const key = releaseObjectKey(sha256);
  // null = reserved; anything else is the answer.
  const answered = await edits.run(async (): Promise<StoreReleaseResult | null> => {
    const cur = await store.get();
    const closed = openRunCheck(cur, runId);
    if (closed !== null || cur === null) return { ok: false, error: closed ?? "stale_run" };
    const release = cur.release ?? { objects: [] };
    const same = release.objects.find((o) => o.sha256 === sha256);
    if (same !== undefined) return { ok: true, key, sha256, bytes: same.bytes };
    if (release.objects.length >= PIPELINE_RELEASE_MAX_OBJECTS)
      return { ok: false, error: "too_many" };
    const used = release.objects.reduce((n, o) => n + o.bytes, 0);
    if (used + bytes.byteLength > PIPELINE_RELEASE_MAX_RUN_BYTES)
      return { ok: false, error: "too_large" };
    const entry: ReleaseObjectEntry = { sha256, bytes: bytes.byteLength, git_blob, stored: false };
    await store.put({ ...cur, release: { ...release, objects: [...release.objects, entry] } });
    return null;
  });
  if (answered !== null) return answered;
  const update = (fn: (objects: ReleaseObjectEntry[]) => ReleaseObjectEntry[]) =>
    edits.run(async () => {
      const now = await store.get();
      if (now !== null && now.runId === runId && now.release !== undefined)
        await store.put({ ...now, release: { ...now.release, objects: fn(now.release.objects) } });
    });
  let existed = false;
  try {
    const written = await bucket.put(key, bytes, {
      sha256,
      httpMetadata: { contentType: "application/octet-stream" },
      customMetadata: { sha256 },
      onlyIf: createOnly(),
    });
    existed = written === null;
  } catch {
    await update((objects) => objects.filter((o) => o.sha256 !== sha256));
    return { ok: false, error: "r2_failed" };
  }
  await update((objects) =>
    objects.map((o) =>
      o.sha256 === sha256 ? { ...o, stored: true, ...(existed ? { existed: true } : {}) } : o,
    ),
  );
  return { ok: true, key, sha256, bytes: bytes.byteLength, existed };
}

/** Stores the run's draft (once; T must be the run's gate tip). */
export async function recordReleaseDraft<R extends ReleaseRunRecord>(
  store: ReleaseStore<R>,
  runId: string,
  draft: ReleaseDraft,
): Promise<StoreReleaseResult> {
  const cur = await store.get();
  const closed = openRunCheck(cur, runId);
  if (closed !== null || cur === null) return { ok: false, error: closed ?? "stale_run" };
  if (draft.tip !== cur.gate?.tip) return { ok: false, error: "tip_mismatch" };
  const release = cur.release ?? { objects: [] };
  if (release.draft !== undefined) return { ok: false, error: "duplicate" };
  await store.put({ ...cur, release: { ...release, draft } });
  return { ok: true };
}

// ------------------------------------------------------------ the manifest

/** The manifest (field order = pipeline manifest.ts canonicalManifest). */
export interface ShadowReleaseManifest {
  schema: typeof RELEASE_SCHEMA;
  channel: typeof PIPELINE_RELEASE_CHANNEL;
  version_id: string;
  parent_version_id: null;
  /** #968: `ingest` for a run of the gate's ingest form (T as it is). */
  kind: "publish" | "ingest";
  queue_item_id: string;
  request_id: string;
  base_tip: string;
  data_commit: string;
  publisher_commit: null;
  build_epoch: 0;
  /** The deployed image does not know its own revision or digest (#890). */
  image: null;
  inputs: Record<string, string>;
  as_of: string;
  as_of_inputs: { event_time: string; tip_as_of: string | null };
  files: Record<string, { sha256: string; size: number; git_blob: string; content_type: string }>;
  removed: string[];
  gates: Array<{ id: string; result: "passed"; ms: number }>;
  held_themes: string[];
  created_at: string;
  /**
   * #992: present ONLY on a replay run's release (the run record's pair, never the
   * Container's word). shadow-build refuses any manifest that has it;
   * replay-verdict requires it (and the same pair on `gate.json`).
   */
  replay?: { promoted: string; promoted_tree: string };
  /**
   * #947 (D-57-28): the int8 kernel class of the Container, from the run
   * record (the wrapper's startup report, never the draft or the verdict).
   * A publish (theme build) release is written only for `x64-vnni`; ingest
   * and replay releases carry whatever was recorded (they compute no
   * embeddings). Absent on releases written before #947, and — #1015 2 — on
   * a run that reported nothing: `unknown` is the Container's own "cannot
   * classify this CPU" report, so "no report" must not read the same.
   */
  int8_kernel?: PipelineInt8Kernel;
  /**
   * #1027 (design 57 §19.6 PR-a, D-57-31): present ONLY when the run was
   * started with `gate.code: "image"` (the run record's start body, never the
   * Container's word): the verdict and these bytes come from the image's
   * code on T's data. Absent = the tree form (every release before #1027).
   */
  gate_code?: "image";
  /**
   * #1027 (review M1): with `gate_code` only — the sha256 of the image's code
   * record the wrapper confirmed before the gate phase (run-code.ts), equal
   * to its summary's `image_code`.
   */
  gate_code_record?: string;
  /**
   * #1044 (design 57 §19.6 PR-d): present ONLY on a verify run's release (the
   * run record's marker, resolved by the DO from R2 at V's start — never the
   * Container's word): which theme build A this re-checks, the exact release
   * bytes (key + sha256) whose candidate was gated, A's verdict tree / files
   * digest and feature switches (`shadow_only` = the shadow-only ones A used),
   * and whether V's rebuilt aggregates equal A's (`aggregates_match`). Every
   * reader of theme builds, ingests and replays refuses a manifest with it.
   */
  verify?: VerifyMarker & { aggregates_match: boolean | null };
}

const sortedKeys = (o: Record<string, unknown>): string[] =>
  Object.keys(o).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

/**
 * The `paperpilot-release-v1` manifest of a gated shadow run (pure):
 * kind `publish` (the Container gate's form; #968: `ingest` for a run of
 * the ingest form, whose `removed` may list T's own deletions), `data_commit` = `base_tip` =
 * T (nothing is committed), `publisher_commit` null, `build_epoch` 0 (the
 * shadow bucket has no pointer), no parent, `gates` = G1–G10 passed (the
 * verdict is `pass`; per-gate times are not measured, 0 — the total is the
 * summary's `gate_ms`), `files` sized and blob-identified from the stored
 * objects. Null when a file's object is not among `objects` (stored).
 *
 * #892: what this manifest is NOT.
 *  - It is never registered with the Publisher DO, never pointed at and
 *    never served: the gated tree's code ran in the same Container and can
 *    forge the verdict (design 57 §12 PR8c (7)), so it is an observation.
 *    The pipeline Worker has no binding or import that could register it
 *    (release890/release892 tests).
 *  - `data_commit` (= `base_tip` = T) is NOT the commit holding these
 *    bytes. The bytes are the verdict's tree — T plus the candidate the run
 *    wrote — and when the run changed a theme (`changed: true`) no commit
 *    has that tree. They are bound by `files_sha256` and the verdict's
 *    `tree`, never by `data_commit`; a reader that checks out `data_commit`
 *    gets T's served files, not these.
 */
export function buildShadowReleaseManifest(input: {
  runId: string;
  /** #968: the gate's form (default `publish`). */
  kind?: "publish" | "ingest";
  /** #992: a replay run's marker (from the run record). */
  replay?: { promoted: string; promoted_tree: string };
  /** #947: the run record's kernel class (absent = no report: the key is left out, #1015 2). */
  int8Kernel?: PipelineInt8Kernel;
  /** #1027: the run record's code form (`image` only; absent = tree) and
   * the record digest the wrapper confirmed (required with `image`). */
  gateCode?: { code: "image"; record: string };
  /** #1044: a verify run's marker (from the run record) and the DO's aggregate comparison. */
  verify?: VerifyMarker & { aggregates_match: boolean | null };
  versionId: string;
  draft: ReleaseDraft;
  objects: readonly ReleaseObjectEntry[];
  createdAt: number;
}): ShadowReleaseManifest | null {
  const bySha = new Map(input.objects.filter((o) => o.stored).map((o) => [o.sha256, o]));
  const files: ShadowReleaseManifest["files"] = {};
  for (const path of sortedKeys(input.draft.files)) {
    const sha = input.draft.files[path]!;
    const o = bySha.get(sha);
    if (o === undefined) return null;
    files[path] = {
      sha256: sha,
      size: o.bytes,
      git_blob: o.git_blob,
      content_type: releaseContentType(path),
    };
  }
  const inputs: Record<string, string> = {};
  for (const path of sortedKeys(input.draft.inputs)) inputs[path] = input.draft.inputs[path]!;
  const id = `shadow-run-${input.runId}`;
  return {
    schema: RELEASE_SCHEMA,
    channel: PIPELINE_RELEASE_CHANNEL,
    version_id: input.versionId,
    parent_version_id: null,
    kind: input.kind ?? "publish",
    queue_item_id: id,
    request_id: id,
    base_tip: input.draft.tip,
    data_commit: input.draft.tip,
    publisher_commit: null,
    build_epoch: 0,
    image: null,
    inputs,
    as_of: input.draft.as_of,
    as_of_inputs: {
      event_time: input.draft.as_of_inputs.event_time,
      tip_as_of: input.draft.as_of_inputs.tip_as_of,
    },
    files,
    removed: [...input.draft.removed],
    gates: RELEASE_GATE_IDS.map((g) => ({ id: g, result: "passed" as const, ms: 0 })),
    held_themes: [],
    created_at: new Date(input.createdAt).toISOString(),
    ...(input.replay !== undefined ? { replay: { ...input.replay } } : {}),
    ...(input.int8Kernel !== undefined ? { int8_kernel: input.int8Kernel } : {}),
    ...(input.gateCode !== undefined
      ? { gate_code: "image" as const, gate_code_record: input.gateCode.record }
      : {}),
    ...(input.verify !== undefined ? { verify: structuredClone(input.verify) } : {}),
  };
}

export function serializeShadowRelease(m: ShadowReleaseManifest): string {
  return `${JSON.stringify(m, null, 2)}\n`;
}

/**
 * After the summary of `runId` was recorded (no upload is accepted any
 * more): waits for the in-flight writes, then decides and — only for a
 * passing, bound, complete draft — writes the manifest (create-only) and
 * records the outcome in `release`. Returns that outcome; null for a run
 * started without `gate` (no release at all) or a stale run.
 */
export async function finalizeShadowRelease<R extends ReleaseRunRecord>(
  deps: {
    store: ReleaseStore<R>;
    bucket: ShadowBucket | undefined;
    inflight: InflightOutputs;
    now: () => number;
    drainMs?: number;
    /** #1044: reads A's release again for a verify run (default: `bucket`, when it can get). */
    source?: VerifyBucket;
  },
  runId: string,
): Promise<ReleaseRecord | null> {
  await deps.inflight.drain(deps.drainMs ?? PIPELINE_MANIFEST_DRAIN_MS);
  const rec = await deps.store.get();
  if (rec === null || rec.runId !== runId || rec.gate === undefined || rec.slot === undefined)
    return null;
  // #1052: a candidate-mode run has no release at all (run-candidate.ts).
  if (rec.gate.mode === "candidate") return null;
  const release: ReleaseRecord = rec.release ?? { objects: [] };
  if (release.state !== undefined) return release;
  const finish = async (out: ReleaseRecord): Promise<ReleaseRecord> => {
    const now = await deps.store.get();
    if (now !== null && now.runId === runId)
      await deps.store.put({ ...now, release: { ...(now.release ?? { objects: [] }), ...out } });
    return { ...release, ...out };
  };
  const skip = (reason: ReleaseSkipReason) => finish({ ...release, state: "skipped", reason });
  const gv = rec.summary?.gate_verdict;
  if (gv === undefined) return skip("no_gate_verdict");
  // #968: the verdict's form must be the start's (an ingest run's release is kind `ingest`).
  const kind = rec.gate.mode === "ingest" ? "ingest" : "publish";
  if (gv.mode !== kind) return skip("mode_mismatch");
  // #992: a replay run's release carries the start body's pair (never the Container's).
  let replay: { promoted: string; promoted_tree: string } | undefined;
  if (rec.gate.mode === "replay") {
    if (typeof rec.gate.promoted !== "string" || typeof rec.gate.promoted_tree !== "string")
      return skip("replay_marker_missing");
    replay = { promoted: rec.gate.promoted, promoted_tree: rec.gate.promoted_tree };
  }
  // #1044: a verify run's release carries the DO's marker (never the Container's).
  const verifying = rec.gate.mode === "verify";
  if (verifying && rec.verify === undefined) return skip("verify_marker_missing");
  // The gate's own verdict comes first (#1015 1): a theme build whose gate
  // FAILED is `gate_not_pass` whatever its Container — the kernel refusal below
  // is for a PASSING build whose embeddings may not be published.
  if (gv.verdict !== "pass" || gv.tree === null || gv.files_sha256 === null)
    return skip("gate_not_pass");
  // #947 (D-57-28): only a theme build computes embeddings in the Container
  // (ingest and replay runs gate GitHub's bytes); its release needs the
  // x64-vnni report the run record took before the gate phase.
  if (kind === "publish" && replay === undefined && !verifying) {
    const refused: KernelRefusal | null = kernelRefusal(rec);
    if (refused !== null) return skip(refused);
  }
  // #1027 (review M1): `gate.code: "image"` is only what the start ASKED; the
  // release says `gate_code: image` only when the wrapper confirmed it ran
  // that form (run-code.ts) — any form, any kind.
  if (imageCodeRefusal(rec) !== null) return skip("gate_code_unconfirmed");
  const draft = release.draft;
  if (draft === undefined) return skip("no_draft");
  if (draft.tree !== gv.tree) return skip("tree_mismatch");
  const digest = await releaseFilesDigest(draft.files);
  if (digest !== draft.files_sha256 || digest !== gv.files_sha256) return skip("files_mismatch");
  if (deps.bucket === undefined) return skip("no_bucket");
  // #1044: the gated candidate must be A's, byte for byte (re-read from R2).
  let verify: (VerifyMarker & { aggregates_match: boolean | null }) | undefined;
  if (verifying && rec.verify !== undefined) {
    const source =
      deps.source ??
      (typeof (deps.bucket as unknown as Partial<VerifyBucket>).get === "function"
        ? (deps.bucket as unknown as VerifyBucket)
        : undefined);
    const checked = await checkVerifyCandidate(source, rec.verify, draft.files);
    if (!checked.ok) return skip(checked.error);
    verify = { ...rec.verify, aggregates_match: checked.aggregates_match };
  }
  const { versionId, key } = await releaseIdentity(rec.slot, runId, rec.startedAt);
  const manifest = buildShadowReleaseManifest({
    runId,
    kind,
    ...(replay !== undefined ? { replay } : {}),
    ...(rec.int8Kernel !== undefined ? { int8Kernel: rec.int8Kernel } : {}),
    // #1027: the start body's code form (the record's, never the Container's),
    // confirmed above by the wrapper's record digest.
    ...(rec.gate.code === "image" && rec.imageCode !== undefined
      ? { gateCode: { code: "image" as const, record: rec.imageCode } }
      : {}),
    ...(verify !== undefined ? { verify } : {}),
    versionId,
    draft,
    objects: release.objects,
    createdAt: deps.now(),
  });
  if (manifest === null) return skip("objects_missing");
  let written: unknown;
  try {
    written = await deps.bucket.put(key, serializeShadowRelease(manifest), {
      httpMetadata: { contentType: "application/json" },
      customMetadata: {
        runId,
        files_sha256: digest,
        ...(replay !== undefined
          ? { replay_promoted: replay.promoted, replay_promoted_tree: replay.promoted_tree }
          : {}),
        ...gateCodeMetadata(rec.gate),
        // #1044: the verify marker, from the run record (never the upload).
        ...verifyMarkerMetadata(verify),
      },
      onlyIf: createOnly(),
    });
  } catch {
    return skip("r2_failed");
  }
  return finish({
    ...release,
    state: written === null ? "exists" : "written",
    key,
    version_id: versionId,
    files_sha256: digest,
    ...(verify !== undefined ? { aggregates_match: verify.aggregates_match } : {}),
  });
}

/** /status's view of the release (null: the run was started without `gate`). */
export interface ReleaseStatus {
  state: "pending" | "written" | "exists" | "skipped";
  reason: ReleaseSkipReason | null;
  key: string | null;
  version_id: string | null;
  files_sha256: string | null;
  /** Objects stored by this run (of which `existed` were already in R2). */
  objects: number;
  existed: number;
  bytes: number;
  draft: boolean;
  /**
   * #1044: a verify run only (absent for every other form): A and the exact
   * release it re-checks (the DO's marker), and whether V's rebuilt aggregates
   * equal A's (null until V's release is written or found).
   */
  verify?: VerifyMarker;
  aggregates_match?: boolean | null;
}

export function releaseStatus(record: ReleaseRunRecord | null): ReleaseStatus | null {
  if (record === null || record.gate === undefined) return null;
  // #1052: a candidate-mode run has no release (`/status.candidate` instead).
  if (record.gate.mode === "candidate") return null;
  const r = record.release ?? { objects: [] };
  const stored = r.objects.filter((o) => o.stored);
  return {
    state: r.state ?? "pending",
    reason: r.reason ?? null,
    key: r.key ?? null,
    version_id: r.version_id ?? null,
    files_sha256: r.files_sha256 ?? null,
    objects: stored.length,
    existed: stored.filter((o) => o.existed === true).length,
    bytes: stored.reduce((n, o) => n + o.bytes, 0),
    draft: r.draft !== undefined,
    ...(record.gate.mode === "verify" && record.verify !== undefined
      ? { verify: record.verify, aggregates_match: r.aggregates_match ?? null }
      : {}),
  };
}
