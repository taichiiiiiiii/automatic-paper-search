// #845 (design 56 §4.1 stage 2): the shadow run's OUTPUT TREE, persisted to
// the private R2 bucket PIPELINE_SHADOW_BUCKET (binding SHADOW_R2, only in
// wrangler.pipeline.jsonc). Nothing here publishes: the bucket has no public
// URL and nothing serves it.
//
// Path: after the theme CLI ends, the Container's wrapper
// (apps/pipeline/src/lineage/theme/containerRunCli.ts) PUTs each allow-listed
// file of the run's output directory to
// `http://run-result.paperpilot.internal/v1/output/<name>` — the SAME
// Container-only hostname as the run summary (#841): the Durable Object
// registers `interceptOutboundHttp(PIPELINE_RESULT_HOST, RunResult({ props:
// { doId, runId } }))` for this run only, so no public route, hostname or
// token is added. The RunResult entrypoint checks the request here
// (allow-listed name, size cap, sha256, no Worker secret in the bytes) and
// hands the bytes to the run's Durable Object, which writes
// `shadow/<slot>/<runId>/<name>` (recordRunOutput) and records key + sha256
// + size in the run record; /status shows them (shadowStatus).
//
// Pure (no `cloudflare:workers` import) so it is unit-tested in Node.

import { PIPELINE_RESULT_HOST, type PipelineSlot } from "./container-env.js";
import type { CandidateRecord, CandidateRunManifestPart } from "./run-candidate.js";
import { type VerifyMarker, verifyMarkerMetadata } from "./run-verify.js";
import type { VerifyWaitRecord } from "./run-verify-wait.js";

/** The private bucket (created by the operator; never public). */
export const PIPELINE_SHADOW_BUCKET = "paperpilot-pipeline-shadow";
/** Key prefix of every shadow object: `shadow/<slot>/<runId>/<name>`. */
export const PIPELINE_SHADOW_PREFIX = "shadow";
/** Path prefix of an output upload on PIPELINE_RESULT_HOST. */
export const PIPELINE_OUTPUT_PATH_PREFIX = "/v1/output/";
/** Request header carrying the hex sha256 of the body. */
export const PIPELINE_OUTPUT_SHA_HEADER = "x-paperpilot-sha256";

/**
 * The only names an upload may carry (flat: no directory, no `..`). The
 * theme's directory files (`lineage.json` and the side files theme-feeds
 * writes next to it) and the CLI's `--result-json` as `result.json`.
 * #884: the Container gate's verdict JSON as `gate.json` (a run with `gate`).
 * `manifest.json` is written by the Durable Object itself, never uploaded.
 */
export const PIPELINE_OUTPUT_FILES = [
  "lineage.json",
  "result.json",
  "new-papers.json",
  "code-links.json",
  "feed.xml",
  "gate.json",
] as const;
export type PipelineOutputName = (typeof PIPELINE_OUTPUT_FILES)[number];
export const PIPELINE_MANIFEST_NAME = "manifest.json";
export const PIPELINE_SHADOW_MANIFEST_SCHEMA = "pipeline-shadow-manifest-v1";

/** Per file (the largest published lineage.json is ~0.9 MB). */
export const PIPELINE_OUTPUT_MAX_FILE_BYTES = 8 * 1024 * 1024;
/** Per run, all files together. */
export const PIPELINE_OUTPUT_MAX_RUN_BYTES = 16 * 1024 * 1024;

/** Secret values shorter than this are not scanned for (no false hits on
 * trivially short strings; real keys are far longer). */
const MIN_SECRET_SCAN_CHARS = 8;

export function isOutputName(name: unknown): name is PipelineOutputName {
  return typeof name === "string" && (PIPELINE_OUTPUT_FILES as readonly string[]).includes(name);
}

/** `shadow/<slot>/<runId>/` (runId is `[A-Za-z0-9_-]{1,48}`, parseRunSpec). */
export function shadowPrefix(slot: PipelineSlot, runId: string): string {
  return `${PIPELINE_SHADOW_PREFIX}/${slot}/${runId}/`;
}

/** One stored output (run record, /status, manifest). */
export interface ShadowObject {
  name: PipelineOutputName;
  key: string;
  sha256: string;
  bytes: number;
  /** false while the R2 write is in flight (reserved in the record first). */
  stored: boolean;
}

/** The subset of R2Bucket used here. */
export interface ShadowBucket {
  /** Answers null when `onlyIf` fails (nothing is stored). */
  put(
    key: string,
    value: ArrayBuffer | Uint8Array | string,
    options?: {
      sha256?: string;
      httpMetadata?: { contentType?: string };
      customMetadata?: Record<string, string>;
      onlyIf?: Headers;
    },
  ): Promise<unknown | null>;
  /** #847: the start's "is this runId's prefix still empty" probe. */
  list(options: { prefix: string; limit?: number }): Promise<{ objects: unknown[] }>;
}

/**
 * #847: every shadow write is create-only, decided by R2 itself in the same
 * write (no head-then-put window): `If-None-Match: *` as the conditional
 * Headers the binding documents ("all conditional headers aside from
 * If-Range are supported"). `onlyIf: { etagDoesNotMatch: "*" }` is avoided:
 * workers-sdk#6411 reported the wildcard reversed in the R2Conditional form.
 * A failed condition makes `put()` answer null.
 */
export function createOnly(): Headers {
  return new Headers({ "if-none-match": "*" });
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** True when any secret value (UTF-8) occurs in `bytes`. */
export function containsSecret(bytes: Uint8Array, secrets: readonly string[]): boolean {
  const scan = secrets.filter((s) => typeof s === "string" && s.length >= MIN_SECRET_SCAN_CHARS);
  if (scan.length === 0) return false;
  // Non-fatal decode: an ASCII secret survives any surrounding bytes.
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  return scan.some((s) => text.includes(s));
}

export type ParsedOutput =
  | { ok: true; name: PipelineOutputName; bytes: Uint8Array; sha256: string }
  | { ok: false; status: number; error: string };

const SHA_RE = /^[0-9a-f]{64}$/;
const CONTENT_LENGTH = /^(?:0|[1-9][0-9]*)$/;

async function readBoundedBytes(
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
 * Validates one output upload (URL already matched to PIPELINE_RESULT_HOST
 * by the caller's checks): `PUT /v1/output/<allow-listed name>`, no query,
 * `content-type: application/octet-stream`, body ≤ the per-file cap, its
 * sha256 equal to the header, and no Worker secret in the bytes.
 */
export async function parseOutputRequest(
  request: Request,
  url: URL,
  secrets: readonly string[],
): Promise<ParsedOutput> {
  const name = url.pathname.slice(PIPELINE_OUTPUT_PATH_PREFIX.length);
  if (
    url.protocol !== "http:" ||
    url.hostname !== PIPELINE_RESULT_HOST ||
    !url.pathname.startsWith(PIPELINE_OUTPUT_PATH_PREFIX) ||
    url.search !== "" ||
    !isOutputName(name)
  )
    return { ok: false, status: 404, error: "not_found" };
  if (request.method !== "PUT") return { ok: false, status: 405, error: "method_not_allowed" };
  if (request.headers.get("content-type") !== "application/octet-stream")
    return { ok: false, status: 415, error: "invalid_content_type" };
  const claimed = request.headers.get(PIPELINE_OUTPUT_SHA_HEADER);
  if (claimed === null || !SHA_RE.test(claimed))
    return { ok: false, status: 400, error: "invalid_sha256" };
  const read = await readBoundedBytes(request, PIPELINE_OUTPUT_MAX_FILE_BYTES);
  if (!read.ok)
    return {
      ok: false,
      status: read.status,
      error: read.status === 413 ? "too_large" : "invalid_body",
    };
  const sha256 = await sha256Hex(read.bytes);
  if (sha256 !== claimed) return { ok: false, status: 400, error: "sha256_mismatch" };
  // Defence in depth: the Container holds only placeholders, but a file
  // that somehow carries a Worker secret is never stored (and the value is
  // never echoed).
  if (containsSecret(read.bytes, secrets))
    return { ok: false, status: 422, error: "secret_in_output" };
  return { ok: true, name, bytes: read.bytes, sha256 };
}

/** What `recordRunOutput` reads/writes of the run record. */
export interface OutputRecord {
  runId: string;
  slot?: PipelineSlot;
  endedAt?: number;
  outputs?: ShadowObject[];
  /** #992: the start body's gate (trusted: the DO's own record, never the Container's). */
  gate?: { mode?: string; promoted?: string; promoted_tree?: string; code?: string };
  /** #1044: a verify run's marker (the DO's own record, run-verify.ts). */
  verify?: VerifyMarker;
  /** #1044 (prefetch): a prefetch V's wait (the DO's own record, run-verify-wait.ts). */
  verifyWait?: VerifyWaitRecord;
  /** #1052: a candidate-mode run's ungated candidate (the DO's own record, run-candidate.ts). */
  candidate?: CandidateRecord;
  /** #847: once the summary is recorded the manifest is being written; no
   * later upload may land outside it. */
  summary?: unknown;
}

export interface OutputStore<R extends OutputRecord> {
  get(): Promise<R | null>;
  put(record: R): Promise<void>;
}

export type StoreOutputResult =
  | { ok: true; key: string; sha256: string; bytes: number }
  | {
      ok: false;
      error:
        | "stale_run"
        | "run_ended"
        | "summary_recorded"
        | "no_slot"
        | "no_bucket"
        | "duplicate"
        | "exists"
        | "too_large"
        | "r2_failed"
        // #1052: a candidate-mode run never gates, so it stores no gate.json
        | "not_gated";
    };

const contentTypeOf = (name: PipelineOutputName): string =>
  name.endsWith(".xml") ? "application/xml" : "application/json";

/**
 * Stores one output of `runId` under `shadow/<slot>/<runId>/<name>` — only
 * while that run is the stored one, has not ended and has no summary yet
 * (the wrapper uploads before it posts the summary and exits), once per
 * name, within the per-run byte cap, and never over an existing object (a
 * reused runId cannot overwrite an earlier run's tree: #847 the put itself
 * is conditional, createOnly()). The entry is reserved in the record BEFORE
 * the R2 write (the Durable Object's input gate opens during it), marked
 * stored after, and removed again if the write fails or the key exists.
 */
/** #992: R2 customMetadata names of a replay run's (promoted, promoted_tree). */
export const REPLAY_PROMOTED_META = "replay_promoted";
export const REPLAY_PROMOTED_TREE_META = "replay_promoted_tree";

/** #992: the marker of a replay run (from its start body); empty for any other run. */
export function replayMarkerMetadata(
  gate: { mode?: string; promoted?: string; promoted_tree?: string } | undefined,
): Record<string, string> {
  if (gate?.mode !== "replay") return {};
  if (typeof gate.promoted !== "string" || typeof gate.promoted_tree !== "string") return {};
  return {
    [REPLAY_PROMOTED_META]: gate.promoted,
    [REPLAY_PROMOTED_TREE_META]: gate.promoted_tree,
  };
}

/**
 * #1027: R2 customMetadata name of a run's CONFIRMED code form. Written only
 * on the release manifest object, after `imageCodeRefusal` passed (run-release.ts).
 */
export const GATE_CODE_META = "gate_code";

/**
 * #1032: R2 customMetadata name of the form a run's start ASKED for (only
 * `image` is ever written). Not a label of what ran: an older image ignores
 * the request and runs the tree form, so it is named apart from `gate_code`.
 */
export const GATE_CODE_REQUESTED_META = "gate_code_requested";

/**
 * #1027 (design 57 §19.6 PR-a): the confirmed-form metadata of a release
 * object (`gate_code: image`), for a run started with `gate.code: "image"`
 * (from its start body, i.e. the DO's record — never from an upload or the
 * Container's summary); empty for any other run. Callers add it only after
 * the wrapper's confirmation (review M1, run-code.ts).
 */
export function gateCodeMetadata(gate: { code?: string } | undefined): Record<string, string> {
  return gate?.code === "image" ? { [GATE_CODE_META]: "image" } : {};
}

/**
 * #1032: the request-only marker of `gate.json` (and, as `gate_code_requested`,
 * of the run's shadow manifest): what the start ASKED for, from the DO's
 * record; empty for any other run, so a tree-form run's objects are written
 * exactly as before. Only a release manifest's `gate_code` (+ `gate_code_record`)
 * says the wrapper confirmed it ran that form.
 */
export function gateCodeRequestedMetadata(
  gate: { code?: string } | undefined,
): Record<string, string> {
  return gate?.code === "image" ? { [GATE_CODE_REQUESTED_META]: "image" } : {};
}

export async function recordRunOutput<R extends OutputRecord>(
  deps: { store: OutputStore<R>; bucket: ShadowBucket | undefined },
  runId: string,
  name: PipelineOutputName,
  bytes: Uint8Array,
  sha256: string,
): Promise<StoreOutputResult> {
  const { store, bucket } = deps;
  if (bucket === undefined) return { ok: false, error: "no_bucket" };
  const cur = await store.get();
  if (cur === null || cur.runId !== runId) return { ok: false, error: "stale_run" };
  if (cur.endedAt !== undefined) return { ok: false, error: "run_ended" };
  if (cur.summary !== undefined) return { ok: false, error: "summary_recorded" };
  if (cur.slot === undefined) return { ok: false, error: "no_slot" };
  // #1052: no verdict file next to an ungated candidate (nothing gated it).
  if (name === "gate.json" && cur.gate?.mode === "candidate")
    return { ok: false, error: "not_gated" };
  const outputs = cur.outputs ?? [];
  if (outputs.some((o) => o.name === name)) return { ok: false, error: "duplicate" };
  const used = outputs.reduce((n, o) => n + o.bytes, 0);
  if (used + bytes.byteLength > PIPELINE_OUTPUT_MAX_RUN_BYTES)
    return { ok: false, error: "too_large" };
  const key = `${shadowPrefix(cur.slot, runId)}${name}`;
  const entry: ShadowObject = { name, key, sha256, bytes: bytes.byteLength, stored: false };
  await store.put({ ...cur, outputs: [...outputs, entry] });
  const release = async () => {
    const now = await store.get();
    if (now !== null && now.runId === runId)
      await store.put({ ...now, outputs: (now.outputs ?? []).filter((o) => o.name !== name) });
  };
  try {
    const written = await bucket.put(key, bytes, {
      sha256,
      httpMetadata: { contentType: contentTypeOf(name) },
      customMetadata: {
        runId,
        sha256,
        // #992: the replay marker, from the run record (never the upload).
        ...(name === "gate.json" ? replayMarkerMetadata(cur.gate) : {}),
        // #1027: the code form, from the run record (never the upload).
        ...(name === "gate.json" ? gateCodeRequestedMetadata(cur.gate) : {}),
        // #1044: the verify marker, from the run record (never the upload).
        ...(name === "gate.json" ? verifyMarkerMetadata(cur.verify) : {}),
      },
      onlyIf: createOnly(),
    });
    if (written === null) {
      await release();
      return { ok: false, error: "exists" };
    }
  } catch {
    await release();
    return { ok: false, error: "r2_failed" };
  }
  const after = await store.get();
  if (after !== null && after.runId === runId)
    await store.put({
      ...after,
      outputs: (after.outputs ?? []).map((o) => (o.name === name ? { ...o, stored: true } : o)),
    });
  return { ok: true, key, sha256, bytes: bytes.byteLength };
}

/** /status's view of a run's R2 tree (null for a run without a slot). */
export interface ShadowStatus {
  bucket: typeof PIPELINE_SHADOW_BUCKET;
  prefix: string;
  objects: Array<{ key: string; sha256: string; bytes: number }>;
  /** `<prefix>manifest.json` once written (with the summary). */
  manifest: string | null;
}

export function shadowStatus(
  record: (OutputRecord & { manifestKey?: string }) | null,
): ShadowStatus | null {
  if (record === null || record.slot === undefined) return null;
  return {
    bucket: PIPELINE_SHADOW_BUCKET,
    prefix: shadowPrefix(record.slot, record.runId),
    objects: (record.outputs ?? [])
      .filter((o) => o.stored)
      .map((o) => ({ key: o.key, sha256: o.sha256, bytes: o.bytes })),
    manifest: record.manifestKey ?? null,
  };
}

/** The manifest the Durable Object writes next to the files when the
 * run's summary arrives: what the comparator verifies a download against. */
export interface ShadowManifest {
  schema: typeof PIPELINE_SHADOW_MANIFEST_SCHEMA;
  slot: PipelineSlot;
  runId: string;
  lane: string;
  startedAt: number;
  features: Record<string, string>;
  summary: unknown;
  /** Only the files whose R2 write completed (#847: after in-flight writes
   * were awaited). */
  files: Array<{ name: string; key: string; sha256: string; bytes: number }>;
  /** #847: names still reserved but not stored when the manifest was
   * written (a write that outlived the wait). Never in `files`. */
  notStored: string[];
  /** #1032: present ONLY for a run started with `gate.code: "image"` (its
   * record: the form ASKED for, never a confirmation; the release manifest's
   * `gate_code` + `gate_code_record` is the confirmed label). */
  gate_code_requested?: "image";
  /** #1044: present ONLY for a verify run (its record's marker): a later
   * verify start refuses a source whose run manifest carries it. */
  verify?: VerifyMarker;
  /** #1044 (prefetch): present ONLY for a prefetch verify run: its wait as
   * the DO recorded it (when A was seen, summarized, resolved; why it ended). */
  verify_wait?: VerifyWaitRecord;
  /**
   * #1052: present ONLY for a candidate-mode run (its record): whether the DO
   * wrote its UNGATED candidate, where, its files digest, or why not. A V that
   * gates this candidate reads it; it is never a verdict and never a release.
   */
  candidate?: CandidateRunManifestPart;
}

export function buildShadowManifest(
  record: OutputRecord & {
    lane: string;
    startedAt: number;
    features?: Record<string, string>;
    summary?: unknown;
  },
): ShadowManifest | null {
  if (record.slot === undefined) return null;
  return {
    schema: PIPELINE_SHADOW_MANIFEST_SCHEMA,
    slot: record.slot,
    runId: record.runId,
    lane: record.lane,
    startedAt: record.startedAt,
    features: { ...(record.features ?? {}) },
    summary: record.summary ?? null,
    files: (record.outputs ?? [])
      .filter((o) => o.stored)
      .map((o) => ({ name: o.name, key: o.key, sha256: o.sha256, bytes: o.bytes })),
    notStored: (record.outputs ?? []).filter((o) => !o.stored).map((o) => o.name),
    ...(record.gate?.code === "image" ? { gate_code_requested: "image" as const } : {}),
    ...(record.verify !== undefined ? { verify: structuredClone(record.verify) } : {}),
    ...(record.verifyWait !== undefined ? { verify_wait: structuredClone(record.verifyWait) } : {}),
    ...(record.gate?.mode === "candidate"
      ? {
          candidate: {
            state: record.candidate?.state ?? "pending",
            reason: record.candidate?.reason ?? null,
            key: record.candidate?.key ?? null,
            files_sha256: record.candidate?.files_sha256 ?? null,
          },
        }
      : {}),
  };
}

/** Writes `<prefix>manifest.json` (once, create-only: an existing one is
 * kept) and returns its key, or null when there is nothing to write. */
export async function writeShadowManifest(
  bucket: ShadowBucket | undefined,
  manifest: ShadowManifest | null,
): Promise<string | null> {
  if (bucket === undefined || manifest === null) return null;
  const key = `${shadowPrefix(manifest.slot, manifest.runId)}${PIPELINE_MANIFEST_NAME}`;
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  const written = await bucket.put(key, text, {
    httpMetadata: { contentType: "application/json" },
    onlyIf: createOnly(),
  });
  return written === null ? null : key;
}

/**
 * #847: the output writes in flight on this Durable Object instance. A
 * write opens the input gate while R2 answers, so the summary (which writes
 * the manifest) can arrive meanwhile — e.g. after the wrapper's client-side
 * timeout gave up on a PUT the Worker is still storing. The manifest waits
 * for these first, so it never omits a file that is about to land.
 */
export class InflightOutputs {
  private readonly pending = new Set<Promise<void>>();

  track<T>(work: Promise<T>): Promise<T> {
    const settled = work.then(
      () => undefined,
      () => undefined,
    );
    this.pending.add(settled);
    void settled.then(() => this.pending.delete(settled));
    return work;
  }

  get size(): number {
    return this.pending.size;
  }

  /** Resolves true once nothing is in flight, false after `timeoutMs`. */
  async drain(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (this.pending.size > 0) {
      const left = deadline - Date.now();
      if (left <= 0) return false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<"timeout">((done) => {
        timer = setTimeout(() => done("timeout"), left);
      });
      try {
        if ((await Promise.race([Promise.all([...this.pending]), timeout])) === "timeout")
          return false;
      } finally {
        clearTimeout(timer);
      }
    }
    return true;
  }
}

/** How long the manifest waits for in-flight writes (an 8 MiB R2 put is far
 * quicker; the DO RPC itself is bounded by the request). */
export const PIPELINE_MANIFEST_DRAIN_MS = 60_000;

/**
 * #847: after the summary of `runId` was recorded (so no new upload is
 * accepted), waits for the in-flight writes, then writes the manifest from
 * the record as it is THEN (stored entries only) and records its key.
 */
export async function finalizeShadowManifest<
  R extends OutputRecord & {
    lane: string;
    startedAt: number;
    features?: Record<string, string>;
    manifestKey?: string;
  },
>(
  deps: {
    store: OutputStore<R>;
    bucket: ShadowBucket | undefined;
    inflight: InflightOutputs;
    drainMs?: number;
  },
  runId: string,
): Promise<{ key: string | null; drained: boolean }> {
  const drained = await deps.inflight.drain(deps.drainMs ?? PIPELINE_MANIFEST_DRAIN_MS);
  const rec = await deps.store.get();
  if (rec === null || rec.runId !== runId) return { key: null, drained };
  const key = await writeShadowManifest(deps.bucket, buildShadowManifest(rec));
  const now = await deps.store.get();
  if (key !== null && now !== null && now.runId === runId)
    await deps.store.put({ ...now, manifestKey: key });
  return { key, drained };
}
