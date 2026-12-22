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
 * `manifest.json` is written by the Durable Object itself, never uploaded.
 */
export const PIPELINE_OUTPUT_FILES = [
  "lineage.json",
  "result.json",
  "new-papers.json",
  "code-links.json",
  "feed.xml",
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
  head(key: string): Promise<unknown | null>;
  put(
    key: string,
    value: ArrayBuffer | Uint8Array | string,
    options?: {
      sha256?: string;
      httpMetadata?: { contentType?: string };
      customMetadata?: Record<string, string>;
    },
  ): Promise<unknown>;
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
        | "no_slot"
        | "no_bucket"
        | "duplicate"
        | "exists"
        | "too_large"
        | "r2_failed";
    };

const contentTypeOf = (name: PipelineOutputName): string =>
  name.endsWith(".xml") ? "application/xml" : "application/json";

/**
 * Stores one output of `runId` under `shadow/<slot>/<runId>/<name>` — only
 * while that run is the stored one and has not ended (the wrapper uploads
 * before it exits), once per name, within the per-run byte cap, and never
 * over an existing object (a reused runId cannot overwrite an earlier run's
 * tree). The entry is reserved in the record BEFORE the R2 write (the
 * Durable Object's input gate opens during it), marked stored after, and
 * removed again if the write fails.
 */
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
  if (cur.slot === undefined) return { ok: false, error: "no_slot" };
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
    if ((await bucket.head(key)) !== null) {
      await release();
      return { ok: false, error: "exists" };
    }
    await bucket.put(key, bytes, {
      sha256,
      httpMetadata: { contentType: contentTypeOf(name) },
      customMetadata: { runId, sha256 },
    });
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
  files: Array<{ name: string; key: string; sha256: string; bytes: number }>;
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
  };
}

/** Writes `<prefix>manifest.json` (once; an existing one is kept) and
 * returns its key, or null when there is nothing to write. */
export async function writeShadowManifest(
  bucket: ShadowBucket | undefined,
  manifest: ShadowManifest | null,
): Promise<string | null> {
  if (bucket === undefined || manifest === null) return null;
  const key = `${shadowPrefix(manifest.slot, manifest.runId)}${PIPELINE_MANIFEST_NAME}`;
  if ((await bucket.head(key)) !== null) return null;
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  await bucket.put(key, text, { httpMetadata: { contentType: "application/json" } });
  return key;
}
