// #1052 (design 57 §19.7.4, D-57-36): the UNGATED CANDIDATE of a theme build
// A that is paired with a verify run V. Such an A runs the theme CLI only: it
// never fetches T, never gates and never writes a release. Its wrapper
// uploads the theme files the CLI wrote (lineage.json and the side files next
// to it, exactly what the publish-form gate would have taken as its
// candidate, containerGate.ts `gateCandidate`) and a draft; after the
// summary the Durable Object — not the Container — writes the candidate
// manifest. V (run-verify.ts, `verify_source: "candidate"`) then runs the
// publish-form gate on that candidate: V's verdict is the only verdict.
//
// The one safety rule: an ungated candidate must never read as a passed
// release. So it lives apart from every release, by key AND by kind:
//  - manifest `candidates/shadow/<stamp>-c-<stamp>-<6 hex>.json` (never under
//    `releases/`, which every reader's key pattern requires), schema
//    `paperpilot-candidate-v1` (never `paperpilot-release-v1`, which every
//    reader's parser requires), `kind: "ungated_candidate"`, `gated: false`,
//    no `version_id`, no `gates`, no aggregates;
//  - objects `candidates/objects/sha256/<hex>` (never `objects/sha256/`, the
//    only prefix the Pages Function and the Publisher's manifest check read).
// A candidate-mode run's record refuses release uploads and `gate.json`
// (run-release.ts, run-output.ts), so its Container cannot place anything
// where a release reader looks either.
//
// Pure (no `cloudflare:workers` import) so it is unit-tested in Node.

import {
  isServedRepoPath,
  SERVED_MAX_FILE_BYTES,
  servedFilesDigestText,
  servedThemeSlug,
} from "@paperpilot/core/served-paths";
import { PIPELINE_RESULT_HOST, type PipelineFeatures, type PipelineSlot } from "./container-env.js";
import { type KernelRefusal, kernelRefusal, type PipelineInt8Kernel } from "./run-kernel.js";
import {
  containsSecret,
  createOnly,
  type InflightOutputs,
  PIPELINE_MANIFEST_DRAIN_MS,
  PIPELINE_OUTPUT_SHA_HEADER,
  type ShadowBucket,
  sha256Hex,
} from "./run-output.js";
import type { RunSummary } from "./run-result.js";

// run-release.ts gitBlobSha / releaseStamp, repeated here so this module
// imports no release module (it must never depend on how releases are made).
async function gitBlobSha(bytes: Uint8Array): Promise<string> {
  const head = new TextEncoder().encode(`blob ${bytes.byteLength}\0`);
  const all = new Uint8Array(head.byteLength + bytes.byteLength);
  all.set(head, 0);
  all.set(bytes, head.byteLength);
  const digest = await crypto.subtle.digest("SHA-1", all as unknown as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function releaseStamp(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 19).replace(/[-:]/g, "")}Z`;
}

/** Path prefix of every candidate upload on PIPELINE_RESULT_HOST. */
export const PIPELINE_CANDIDATE_PATH_PREFIX = "/v1/candidate/";
/** `PUT /v1/candidate/object/<sha256>`: one theme file's bytes. */
export const PIPELINE_CANDIDATE_OBJECT_PREFIX = "/v1/candidate/object/";
/** `PUT /v1/candidate/draft`: the draft (JSON). */
export const PIPELINE_CANDIDATE_DRAFT_PATH = "/v1/candidate/draft";
export const CANDIDATE_DRAFT_SCHEMA = "pipeline-candidate-draft-v1";
export const CANDIDATE_SCHEMA = "paperpilot-candidate-v1";
export const CANDIDATE_KIND = "ungated_candidate";
/** Candidate manifests: NEVER under `releases/` (every release reader requires it). */
export const CANDIDATE_MANIFEST_PREFIX = "candidates/shadow/";
/** Candidate objects: NEVER under `objects/sha256/` (the only prefix release readers serve). */
export const CANDIDATE_OBJECT_PREFIX = "candidates/objects/sha256/";
/** A candidate manifest key (candidateIdentity): container-env.ts PIPELINE_CANDIDATE_KEY_RE. */
export { PIPELINE_CANDIDATE_KEY_RE } from "./container-env.js";

/** The candidate's file names inside its theme directory (containerGate.ts gateCandidate). */
export const CANDIDATE_FILE_NAMES = [
  "lineage.json",
  "new-papers.json",
  "code-links.json",
  "feed.xml",
] as const;
export const PIPELINE_CANDIDATE_MAX_OBJECT_BYTES = SERVED_MAX_FILE_BYTES;
export const PIPELINE_CANDIDATE_MAX_DRAFT_BYTES = 16 * 1024;
/**
 * The Container's clock vs the DO's: an event time may lie this far before
 * the run's start or after the draft's arrival (the gate itself refuses a
 * future event time, so a later one never yields a verdict either).
 */
export const CANDIDATE_EVENT_SKEW_MS = 2 * 60_000;

const SHA256_RE = /^[0-9a-f]{64}$/;
const SHA1_RE = /^[0-9a-f]{40}$/;
const EVENT_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const CONTENT_LENGTH = /^(?:0|[1-9][0-9]*)$/;

export interface CandidateObjectEntry {
  sha256: string;
  bytes: number;
  git_blob: string;
  stored: boolean;
  existed?: boolean;
}

/** What the wrapper sends after the objects (parseCandidateDraft). */
export interface CandidateDraft {
  schema: typeof CANDIDATE_DRAFT_SCHEMA;
  tip: string;
  slug: string;
  /** The moment the CLI ended (whole seconds): V's gate runs at this event time. */
  event_time: string;
  /** `data/published/themes/<slug>/<name>` → sha256. */
  files: Record<string, string>;
}

export const CANDIDATE_SKIP_REASONS = [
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
] as const;
export type CandidateSkipReason = (typeof CANDIDATE_SKIP_REASONS)[number];

/** The run record's candidate part (PipelineRunRecord.candidate). */
export interface CandidateRecord {
  objects: CandidateObjectEntry[];
  draft?: CandidateDraft;
  /** When the draft arrived (the DO's clock). */
  draft_at?: number;
  state?: "written" | "exists" | "skipped";
  reason?: CandidateSkipReason;
  key?: string;
  candidate_id?: string;
  files_sha256?: string;
}

// ------------------------------------------------------------ ids

/**
 * `c-<stamp of startedAt>-<6 hex of sha256("candidate:<slot>/<runId>")>` and
 * `candidates/shadow/<stamp>-<candidate id>.json`. Deterministic per run; a
 * different hash input than releaseIdentity, so no candidate id is ever a
 * version id (and the `c-` prefix fails every `v-` pattern anyway).
 */
export async function candidateIdentity(
  slot: PipelineSlot,
  runId: string,
  startedAt: number,
): Promise<{ candidateId: string; key: string }> {
  const hex = (await sha256Hex(new TextEncoder().encode(`candidate:${slot}/${runId}`))).slice(0, 6);
  const stamp = releaseStamp(startedAt);
  const candidateId = `c-${stamp}-${hex}`;
  return { candidateId, key: `${CANDIDATE_MANIFEST_PREFIX}${stamp}-${candidateId}.json` };
}

export function candidateObjectKey(sha256: string): string {
  if (!SHA256_RE.test(sha256)) throw new TypeError("bad sha256");
  return `${CANDIDATE_OBJECT_PREFIX}${sha256}`;
}

/** sha256 of servedFilesDigestText over the candidate's files (the gate's own digest form). */
export async function candidateFilesDigest(
  files: Readonly<Record<string, string>>,
): Promise<string> {
  return sha256Hex(new TextEncoder().encode(servedFilesDigestText(files)));
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * The candidate's paths: 1..4 files of ONE theme directory, each a served
 * theme file named in CANDIDATE_FILE_NAMES, `lineage.json` among them. No
 * aggregate, no other theme, no other name.
 */
export function candidatePathsOk(paths: readonly string[], slug: string): boolean {
  if (!SLUG_RE.test(slug)) return false;
  if (paths.length === 0 || paths.length > CANDIDATE_FILE_NAMES.length) return false;
  const dir = `data/published/themes/${slug}/`;
  let lineage = false;
  for (const p of paths) {
    if (!isServedRepoPath(p) || servedThemeSlug(p) !== slug || !p.startsWith(dir)) return false;
    const name = p.slice(dir.length);
    if (!(CANDIDATE_FILE_NAMES as readonly string[]).includes(name)) return false;
    if (name === "lineage.json") lineage = true;
  }
  return lineage;
}

/** Strict: exactly the draft keys, a 40-hex tip, one theme's files, a whole-second event time. */
export function parseCandidateDraft(value: unknown): CandidateDraft | null {
  if (!isRecord(value)) return null;
  if (Object.keys(value).sort().join(",") !== "event_time,files,schema,slug,tip") return null;
  if (value.schema !== CANDIDATE_DRAFT_SCHEMA) return null;
  if (typeof value.tip !== "string" || !SHA1_RE.test(value.tip)) return null;
  if (typeof value.slug !== "string" || !SLUG_RE.test(value.slug)) return null;
  if (typeof value.event_time !== "string" || !EVENT_RE.test(value.event_time)) return null;
  if (!Number.isFinite(Date.parse(value.event_time))) return null;
  if (!isRecord(value.files)) return null;
  const files: Record<string, string> = {};
  for (const [path, sha] of Object.entries(value.files)) {
    if (typeof sha !== "string" || !SHA256_RE.test(sha)) return null;
    files[path] = sha;
  }
  if (!candidatePathsOk(Object.keys(files), value.slug)) return null;
  const sorted: Record<string, string> = {};
  for (const p of Object.keys(files).sort()) sorted[p] = files[p]!;
  return {
    schema: CANDIDATE_DRAFT_SCHEMA,
    tip: value.tip,
    slug: value.slug,
    event_time: value.event_time,
    files: sorted,
  };
}

// ------------------------------------------------------------ requests

export type ParsedCandidateRequest =
  | { ok: true; kind: "object"; sha256: string; bytes: Uint8Array }
  | { ok: true; kind: "draft"; draft: CandidateDraft }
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

/** True for a candidate upload on the run-result host. */
export function isCandidateRequest(url: URL): boolean {
  return url.pathname.startsWith(PIPELINE_CANDIDATE_PATH_PREFIX);
}

/**
 * One candidate upload: `PUT /v1/candidate/object/<sha256>` (body = bytes,
 * sha256 = name = header) or `PUT /v1/candidate/draft` (body = draft JSON,
 * sha256 = header), no query, octet-stream, within the caps, no Worker secret.
 */
export async function parseCandidateRequest(
  request: Request,
  url: URL,
  secrets: readonly string[],
): Promise<ParsedCandidateRequest> {
  if (
    url.protocol !== "http:" ||
    url.hostname !== PIPELINE_RESULT_HOST ||
    !url.pathname.startsWith(PIPELINE_CANDIDATE_PATH_PREFIX) ||
    url.search !== ""
  )
    return { ok: false, status: 404, error: "not_found" };
  let kind: "object" | "draft";
  let named: string | null = null;
  if (url.pathname === PIPELINE_CANDIDATE_DRAFT_PATH) kind = "draft";
  else if (url.pathname.startsWith(PIPELINE_CANDIDATE_OBJECT_PREFIX)) {
    kind = "object";
    named = url.pathname.slice(PIPELINE_CANDIDATE_OBJECT_PREFIX.length);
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
    kind === "object" ? PIPELINE_CANDIDATE_MAX_OBJECT_BYTES : PIPELINE_CANDIDATE_MAX_DRAFT_BYTES,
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
  const draft = parseCandidateDraft(parsed);
  if (draft === null) return { ok: false, status: 400, error: "invalid_draft" };
  return { ok: true, kind, draft };
}

// ------------------------------------------------------------ the record

/** What the candidate functions read/write of the run record. */
export interface CandidateRunRecord {
  runId: string;
  slot?: PipelineSlot;
  lane?: string;
  startedAt: number;
  endedAt?: number;
  summary?: RunSummary;
  features?: PipelineFeatures;
  gate?: { tip: string; tree: string; mode?: string };
  candidate?: CandidateRecord;
  int8Kernel?: PipelineInt8Kernel;
  gatePhaseAt?: number;
}

export interface CandidateStore<R extends CandidateRunRecord> {
  get(): Promise<R | null>;
  put(record: R): Promise<void>;
}

/** #1052: a candidate-mode theme build (the start body's `gate.mode: "candidate"`). */
export function isCandidateRecord(r: { gate?: { mode?: string } } | null | undefined): boolean {
  return r?.gate?.mode === "candidate";
}

export type StoreCandidateResult =
  | { ok: true; key?: string; sha256?: string; bytes?: number; existed?: boolean }
  | {
      ok: false;
      error:
        | "stale_run"
        | "run_ended"
        | "summary_recorded"
        | "no_slot"
        | "not_candidate"
        | "no_bucket"
        | "duplicate"
        | "tip_mismatch"
        | "event_time_out_of_range"
        | "too_many"
        | "too_large"
        | "r2_failed";
    };

const STORE_ERROR_STATUS: Record<Exclude<StoreCandidateResult, { ok: true }>["error"], number> = {
  stale_run: 409,
  run_ended: 409,
  summary_recorded: 409,
  no_slot: 409,
  not_candidate: 409,
  duplicate: 409,
  tip_mismatch: 422,
  event_time_out_of_range: 422,
  too_many: 413,
  too_large: 413,
  no_bucket: 503,
  r2_failed: 502,
};

export function candidateErrorStatus(
  error: Exclude<StoreCandidateResult, { ok: true }>["error"],
): number {
  return STORE_ERROR_STATUS[error];
}

function openCandidateRun<R extends CandidateRunRecord>(
  cur: R | null,
  runId: string,
): Extract<StoreCandidateResult, { ok: false }>["error"] | null {
  if (cur === null || cur.runId !== runId) return "stale_run";
  if (cur.endedAt !== undefined) return "run_ended";
  if (cur.summary !== undefined) return "summary_recorded";
  if (cur.slot === undefined) return "no_slot";
  if (!isCandidateRecord(cur)) return "not_candidate";
  return null;
}

/**
 * Stores one candidate file of a candidate-mode run as
 * `candidates/objects/sha256/<sha256>` (create-only, R2's sha256 check),
 * reserved in the record before the write like a release object.
 */
export async function recordCandidateObject<R extends CandidateRunRecord>(
  deps: { store: CandidateStore<R>; bucket: ShadowBucket | undefined },
  runId: string,
  sha256: string,
  bytes: Uint8Array,
): Promise<StoreCandidateResult> {
  const { store, bucket } = deps;
  if (bucket === undefined) return { ok: false, error: "no_bucket" };
  // Everything that is not a storage call is awaited BEFORE the read (#892).
  const git_blob = await gitBlobSha(bytes);
  const cur = await store.get();
  const closed = openCandidateRun(cur, runId);
  if (closed !== null || cur === null) return { ok: false, error: closed ?? "stale_run" };
  const cand = cur.candidate ?? { objects: [] };
  const key = candidateObjectKey(sha256);
  const same = cand.objects.find((o) => o.sha256 === sha256);
  if (same !== undefined) return { ok: true, key, sha256, bytes: same.bytes };
  if (cand.objects.length >= CANDIDATE_FILE_NAMES.length) return { ok: false, error: "too_many" };
  const entry: CandidateObjectEntry = { sha256, bytes: bytes.byteLength, git_blob, stored: false };
  await store.put({ ...cur, candidate: { ...cand, objects: [...cand.objects, entry] } });
  const update = async (fn: (o: CandidateObjectEntry[]) => CandidateObjectEntry[]) => {
    const now = await store.get();
    if (now !== null && now.runId === runId && now.candidate !== undefined)
      await store.put({
        ...now,
        candidate: { ...now.candidate, objects: fn(now.candidate.objects) },
      });
  };
  let existed = false;
  try {
    const written = await bucket.put(key, bytes, {
      sha256,
      httpMetadata: { contentType: "application/octet-stream" },
      customMetadata: { sha256, ungated: "true" },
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

/** The event time must lie in [startedAt − skew, now + skew] (the DO's clock). */
export function candidateEventTimeOk(eventTime: string, startedAt: number, now: number): boolean {
  const t = Date.parse(eventTime);
  return (
    Number.isFinite(t) &&
    t >= startedAt - CANDIDATE_EVENT_SKEW_MS &&
    t <= now + CANDIDATE_EVENT_SKEW_MS
  );
}

/** Stores the draft (once; T must be the run's tip; the event time within the run). */
export async function recordCandidateDraft<R extends CandidateRunRecord>(
  store: CandidateStore<R>,
  runId: string,
  draft: CandidateDraft,
  now: () => number,
): Promise<StoreCandidateResult> {
  const cur = await store.get();
  const closed = openCandidateRun(cur, runId);
  if (closed !== null || cur === null) return { ok: false, error: closed ?? "stale_run" };
  if (draft.tip !== cur.gate?.tip) return { ok: false, error: "tip_mismatch" };
  const at = now();
  if (!candidateEventTimeOk(draft.event_time, cur.startedAt, at))
    return { ok: false, error: "event_time_out_of_range" };
  const cand = cur.candidate ?? { objects: [] };
  if (cand.draft !== undefined) return { ok: false, error: "duplicate" };
  await store.put({ ...cur, candidate: { ...cand, draft, draft_at: at } });
  return { ok: true };
}

// ------------------------------------------------------------ the manifest

export interface CandidateManifest {
  schema: typeof CANDIDATE_SCHEMA;
  kind: typeof CANDIDATE_KIND;
  /** Never gated: V's verdict is the only one (#1052). */
  gated: false;
  channel: "shadow";
  candidate_id: string;
  run: string;
  slot: PipelineSlot;
  lane: string;
  started_at: number;
  base_tip: string;
  base_tree: string;
  slug: string;
  event_time: string;
  files: Record<string, { sha256: string; size: number; git_blob: string }>;
  files_sha256: string;
  removed: [];
  int8_kernel: PipelineInt8Kernel;
  features: Record<string, string>;
  created_at: string;
}

export function serializeCandidate(m: CandidateManifest): string {
  return `${JSON.stringify(m, null, 2)}\n`;
}

/**
 * After the summary of a candidate-mode run (no upload is accepted any
 * more): waits for in-flight writes, decides, and writes the candidate
 * manifest (create-only) only when the run exited 0 with a summary that has
 * NO gate verdict (a candidate run never gates), on an x64-vnni Container
 * (#947: the CLI computed embeddings), with a draft for the run's T whose
 * event time lies in the run and whose every file was stored by this run.
 * Null for any other run.
 */
export async function finalizeCandidate<R extends CandidateRunRecord>(
  deps: {
    store: CandidateStore<R>;
    bucket: ShadowBucket | undefined;
    inflight: InflightOutputs;
    now: () => number;
    drainMs?: number;
  },
  runId: string,
): Promise<CandidateRecord | null> {
  await deps.inflight.drain(deps.drainMs ?? PIPELINE_MANIFEST_DRAIN_MS);
  const rec = await deps.store.get();
  if (rec === null || rec.runId !== runId || !isCandidateRecord(rec) || rec.slot === undefined)
    return null;
  const gate = rec.gate!;
  const cand: CandidateRecord = rec.candidate ?? { objects: [] };
  if (cand.state !== undefined) return cand;
  const finish = async (out: CandidateRecord): Promise<CandidateRecord> => {
    const now = await deps.store.get();
    if (now !== null && now.runId === runId)
      await deps.store.put({
        ...now,
        candidate: { ...(now.candidate ?? { objects: [] }), ...out },
      });
    return { ...cand, ...out };
  };
  const skip = (reason: CandidateSkipReason) => finish({ ...cand, state: "skipped", reason });
  const s = rec.summary;
  if (s === undefined) return skip("no_summary");
  if (s.exitCode !== 0) return skip("run_failed");
  if (s.gate_verdict !== undefined) return skip("gate_verdict_present");
  const k: KernelRefusal | null = kernelRefusal(rec);
  if (k !== null) return skip(k);
  const draft = cand.draft;
  if (draft === undefined || draft.tip !== gate.tip) return skip("no_draft");
  if (!candidateEventTimeOk(draft.event_time, rec.startedAt, cand.draft_at ?? deps.now()))
    return skip("event_time_out_of_range");
  const bySha = new Map(cand.objects.filter((o) => o.stored).map((o) => [o.sha256, o]));
  const files: CandidateManifest["files"] = {};
  for (const path of Object.keys(draft.files).sort()) {
    const o = bySha.get(draft.files[path]!);
    if (o === undefined) return skip("objects_missing");
    files[path] = { sha256: o.sha256, size: o.bytes, git_blob: o.git_blob };
  }
  if (deps.bucket === undefined) return skip("no_bucket");
  const digest = await candidateFilesDigest(draft.files);
  const { candidateId, key } = await candidateIdentity(rec.slot, runId, rec.startedAt);
  const manifest: CandidateManifest = {
    schema: CANDIDATE_SCHEMA,
    kind: CANDIDATE_KIND,
    gated: false,
    channel: "shadow",
    candidate_id: candidateId,
    run: runId,
    slot: rec.slot,
    lane: typeof rec.lane === "string" ? rec.lane : "background",
    started_at: rec.startedAt,
    base_tip: gate.tip,
    base_tree: gate.tree,
    slug: draft.slug,
    event_time: draft.event_time,
    files,
    files_sha256: digest,
    removed: [],
    int8_kernel: rec.int8Kernel!,
    features: Object.fromEntries(
      Object.entries(rec.features ?? {}).filter(
        (e): e is [string, string] => typeof e[1] === "string",
      ),
    ),
    created_at: new Date(deps.now()).toISOString(),
  };
  let written: unknown;
  try {
    written = await deps.bucket.put(key, serializeCandidate(manifest), {
      httpMetadata: { contentType: "application/json" },
      customMetadata: { runId, files_sha256: digest, ungated: "true" },
      onlyIf: createOnly(),
    });
  } catch {
    return skip("r2_failed");
  }
  return finish({
    ...cand,
    state: written === null ? "exists" : "written",
    key,
    candidate_id: candidateId,
    files_sha256: digest,
  });
}

/** /status's view of a candidate-mode run's candidate (null for every other run). */
export interface CandidateStatus {
  state: "pending" | "written" | "exists" | "skipped";
  reason: CandidateSkipReason | null;
  key: string | null;
  candidate_id: string | null;
  files_sha256: string | null;
  objects: number;
  bytes: number;
  draft: boolean;
  /** Always false: nothing here passed a gate. */
  gated: false;
}

export function candidateStatus(record: CandidateRunRecord | null): CandidateStatus | null {
  if (record === null || !isCandidateRecord(record)) return null;
  const c = record.candidate ?? { objects: [] };
  const stored = c.objects.filter((o) => o.stored);
  return {
    state: c.state ?? "pending",
    reason: c.reason ?? null,
    key: c.key ?? null,
    candidate_id: c.candidate_id ?? null,
    files_sha256: c.files_sha256 ?? null,
    objects: stored.length,
    bytes: stored.reduce((n, o) => n + o.bytes, 0),
    draft: c.draft !== undefined,
    gated: false,
  };
}

/** A's run manifest's `candidate` (the DO's word, for V and the operator). */
export interface CandidateRunManifestPart {
  state: "written" | "exists" | "skipped" | "pending";
  reason: CandidateSkipReason | null;
  key: string | null;
  files_sha256: string | null;
}

export function candidateRunManifestPart(
  record: CandidateRunRecord,
): CandidateRunManifestPart | null {
  if (!isCandidateRecord(record)) return null;
  const c = record.candidate;
  return {
    state: c?.state ?? "pending",
    reason: c?.reason ?? null,
    key: c?.key ?? null,
    files_sha256: c?.files_sha256 ?? null,
  };
}

// ------------------------------------------------------------ V's side

/** A candidate manifest's files (path → sha256/git_blob/size); null when malformed. */
export function candidateFilesOf(
  m: Record<string, unknown>,
): Record<string, { sha256: string; git_blob: string; size: number }> | null {
  if (!isRecord(m.files) || typeof m.slug !== "string") return null;
  const out: Record<string, { sha256: string; git_blob: string; size: number }> = {};
  for (const [path, e] of Object.entries(m.files)) {
    if (!isRecord(e)) return null;
    if (typeof e.sha256 !== "string" || !SHA256_RE.test(e.sha256)) return null;
    if (typeof e.git_blob !== "string" || !SHA1_RE.test(e.git_blob)) return null;
    if (
      typeof e.size !== "number" ||
      !Number.isInteger(e.size) ||
      e.size < 0 ||
      e.size > PIPELINE_CANDIDATE_MAX_OBJECT_BYTES
    )
      return null;
    out[path] = { sha256: e.sha256, git_blob: e.git_blob, size: e.size };
  }
  if (!candidatePathsOk(Object.keys(out), m.slug)) return null;
  return out;
}
