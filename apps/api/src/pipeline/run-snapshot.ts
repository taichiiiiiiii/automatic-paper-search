// #849 (design 56 §4.1 stage 2, acceptance (1)): the offline SNAPSHOT path
// of the pipeline Worker — how a frozen theme build (PAPERPILOT_OFFLINE_CAPTURE
// on a GitHub runner, packed as one tar.gz) reaches a Container that replays
// it with no network.
//
//  1. Upload (operator / the dispatch-only snapshot-capture workflow):
//     `PUT /api/pipeline/snapshot` behind the same gates as start/status/stop
//     (PIPELINE_ENABLED, PIPELINE_TOKEN bearer). Headers name the prefix
//     `snapshots/<slug>/<id>/`, the file (`snapshot.tar.gz` or `run.json`)
//     and its sha256. The body streams straight into the private shadow
//     bucket: R2 itself verifies the sha256 on the write (`put(..., {sha256})`
//     rejects a body with another hash) and the write is create-only (an
//     existing key is never replaced). No new R2 credential exists anywhere:
//     the only writer is this Worker's binding.
//  2. Start with `snapshot: "snapshots/<slug>/<id>/"`: the Durable Object
//     reads the archive's metadata (head), records key + sha256 + size in the
//     run record, registers NO egress host (only the run-result host and the
//     catch-all deny) and hands the sha256 to the Container's env.
//  3. The wrapper GETs `http://run-result.paperpilot.internal/v1/snapshot`
//     (Container-only hostname, bound to this run by the intercept's props):
//     the Durable Object answers which key belongs to the run, the RunResult
//     entrypoint streams it from R2. The wrapper verifies the sha256 itself
//     before unpacking.
//
// Pure (no `cloudflare:workers` import) so it is unit-tested in Node.

import {
  isSnapshotPrefix,
  PIPELINE_RESULT_HOST,
  PIPELINE_SNAPSHOT_ARCHIVE,
  PIPELINE_SNAPSHOT_FILES,
  PIPELINE_SNAPSHOT_MAX_BYTES,
  PIPELINE_SNAPSHOT_PATH,
  PIPELINE_SNAPSHOT_RUN_MAX_BYTES,
  type PipelineSnapshotFile,
} from "./container-env.js";
import { createOnly } from "./run-output.js";

/** Request headers of an upload. */
export const SNAPSHOT_PREFIX_HEADER = "x-paperpilot-snapshot";
export const SNAPSHOT_FILE_HEADER = "x-paperpilot-snapshot-file";
export const SNAPSHOT_SHA_HEADER = "x-paperpilot-sha256";

const SHA_RE = /^[0-9a-f]{64}$/;
const CONTENT_LENGTH = /^(?:0|[1-9][0-9]*)$/;

/** The subset of R2Bucket the snapshot path uses. */
export interface SnapshotBucket {
  put(
    key: string,
    value: ReadableStream | ArrayBuffer | Uint8Array | string,
    options?: {
      sha256?: string;
      httpMetadata?: { contentType?: string };
      customMetadata?: Record<string, string>;
      onlyIf?: Headers;
    },
  ): Promise<unknown | null>;
  head(key: string): Promise<{ size: number; customMetadata?: Record<string, string> } | null>;
  get(key: string): Promise<{ size: number; body: ReadableStream } | null>;
}

/** What a snapshot run records (and /status shows). */
export interface SnapshotRef {
  key: string;
  sha256: string;
  bytes: number;
}

export function isSnapshotFile(name: unknown): name is PipelineSnapshotFile {
  return typeof name === "string" && (PIPELINE_SNAPSHOT_FILES as readonly string[]).includes(name);
}

function json(body: Record<string, unknown>, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

/**
 * The upload half (`PUT /api/pipeline/snapshot`; the caller has already
 * checked PIPELINE_ENABLED and the bearer token). Streams the body into
 * `<prefix><file>` with R2's own sha256 check, create-only. Never echoes a
 * header value it refused.
 */
export async function handleSnapshotUpload(
  request: Request,
  bucket: SnapshotBucket | undefined,
): Promise<Response> {
  if (request.method !== "PUT") return json({ ok: false, error: "method_not_allowed" }, 405);
  if (request.headers.get("content-type") !== "application/octet-stream")
    return json({ ok: false, error: "invalid_content_type" }, 415);
  const prefix = request.headers.get(SNAPSHOT_PREFIX_HEADER);
  if (!isSnapshotPrefix(prefix)) return json({ ok: false, error: "invalid_snapshot" }, 400);
  const file = request.headers.get(SNAPSHOT_FILE_HEADER);
  if (!isSnapshotFile(file)) return json({ ok: false, error: "invalid_file" }, 400);
  const sha256 = request.headers.get(SNAPSHOT_SHA_HEADER);
  if (sha256 === null || !SHA_RE.test(sha256))
    return json({ ok: false, error: "invalid_sha256" }, 400);
  // R2 needs a body of known length; the cap is checked before reading.
  const declared = request.headers.get("content-length");
  if (declared === null || !CONTENT_LENGTH.test(declared))
    return json({ ok: false, error: "length_required" }, 411);
  const bytes = Number(declared);
  const cap =
    file === PIPELINE_SNAPSHOT_ARCHIVE
      ? PIPELINE_SNAPSHOT_MAX_BYTES
      : PIPELINE_SNAPSHOT_RUN_MAX_BYTES;
  if (bytes === 0 || bytes > cap) return json({ ok: false, error: "invalid_size" }, 413);
  if (request.body === null) return json({ ok: false, error: "invalid_body" }, 400);
  if (bucket === undefined) return json({ ok: false, error: "no_bucket" }, 503);
  const key = `${prefix}${file}`;
  // Workers: pin the stream to the declared length (R2 needs a known
  // length; a body longer or shorter than Content-Length then errors and
  // nothing is stored). Node (tests) has no FixedLengthStream.
  const FixedLength = (globalThis as { FixedLengthStream?: new (n: number) => TransformStream })
    .FixedLengthStream;
  const body =
    FixedLength === undefined ? request.body : request.body.pipeThrough(new FixedLength(bytes));
  let written: unknown | null;
  try {
    written = await bucket.put(key, body, {
      // R2 refuses the write when the streamed bytes hash differently.
      sha256,
      httpMetadata: {
        contentType: file === PIPELINE_SNAPSHOT_ARCHIVE ? "application/gzip" : "application/json",
      },
      customMetadata: { sha256, bytes: String(bytes) },
      onlyIf: createOnly(),
    });
  } catch {
    // A checksum or length mismatch, or R2 unavailable: nothing stored.
    return json({ ok: false, error: "not_stored" }, 422);
  }
  if (written === null) return json({ ok: false, error: "exists" }, 409);
  return json({ ok: true, key, sha256, bytes }, 201);
}

export type ResolveSnapshotResult =
  | { ok: true; snapshot: SnapshotRef }
  | { ok: false; error: "snapshot_missing" | "snapshot_invalid" | "snapshot_check_failed" };

/** Start: the archive under `prefix` (must exist, carry its upload-time
 * sha256, and fit the cap). */
export async function resolveSnapshot(
  bucket: Pick<SnapshotBucket, "head"> | undefined,
  prefix: string,
): Promise<ResolveSnapshotResult> {
  if (bucket === undefined || !isSnapshotPrefix(prefix))
    return { ok: false, error: "snapshot_check_failed" };
  const key = `${prefix}${PIPELINE_SNAPSHOT_ARCHIVE}`;
  let head: Awaited<ReturnType<SnapshotBucket["head"]>>;
  try {
    head = await bucket.head(key);
  } catch {
    return { ok: false, error: "snapshot_check_failed" };
  }
  if (head === null) return { ok: false, error: "snapshot_missing" };
  const sha256 = head.customMetadata?.sha256;
  if (
    typeof sha256 !== "string" ||
    !SHA_RE.test(sha256) ||
    !Number.isInteger(head.size) ||
    head.size <= 0 ||
    head.size > PIPELINE_SNAPSHOT_MAX_BYTES
  )
    return { ok: false, error: "snapshot_invalid" };
  return { ok: true, snapshot: { key, sha256, bytes: head.size } };
}

export type SnapshotLookup =
  | { ok: true; snapshot: SnapshotRef }
  | { ok: false; error: "stale_run" | "run_ended" | "no_snapshot" };

/** The Durable Object's answer: the snapshot of `runId`, only while that
 * run is the stored one and has not ended. */
export function snapshotForRun(
  record: { runId: string; endedAt?: number; snapshot?: SnapshotRef } | null,
  runId: string,
): SnapshotLookup {
  if (record === null || record.runId !== runId) return { ok: false, error: "stale_run" };
  if (record.endedAt !== undefined) return { ok: false, error: "run_ended" };
  if (record.snapshot === undefined) return { ok: false, error: "no_snapshot" };
  return { ok: true, snapshot: record.snapshot };
}

const LOOKUP_STATUS: Record<Exclude<SnapshotLookup, { ok: true }>["error"], number> = {
  stale_run: 409,
  run_ended: 409,
  no_snapshot: 404,
};

/** True for the snapshot GET on the run-result host. */
export function isSnapshotRequest(url: URL): boolean {
  return url.pathname === PIPELINE_SNAPSHOT_PATH;
}

/**
 * The serving half (`GET /v1/snapshot` on PIPELINE_RESULT_HOST, reached only
 * through this run's intercept): asks the run's Durable Object which object
 * belongs to the run, then streams it from R2 with its recorded sha256.
 */
export async function serveSnapshot(
  request: Request,
  url: URL,
  lookup: () => Promise<SnapshotLookup>,
  bucket: Pick<SnapshotBucket, "get"> | undefined,
): Promise<Response> {
  if (url.protocol !== "http:" || url.hostname !== PIPELINE_RESULT_HOST || url.search !== "")
    return json({ ok: false, error: "not_found" }, 404);
  if (request.method !== "GET") return json({ ok: false, error: "method_not_allowed" }, 405);
  const found = await lookup();
  if (!found.ok) return json({ ok: false, error: found.error }, LOOKUP_STATUS[found.error]);
  if (bucket === undefined) return json({ ok: false, error: "no_bucket" }, 503);
  let obj: Awaited<ReturnType<SnapshotBucket["get"]>>;
  try {
    obj = await bucket.get(found.snapshot.key);
  } catch {
    return json({ ok: false, error: "r2_failed" }, 502);
  }
  if (obj === null) return json({ ok: false, error: "snapshot_missing" }, 404);
  if (obj.size !== found.snapshot.bytes) return json({ ok: false, error: "snapshot_changed" }, 409);
  return new Response(obj.body, {
    status: 200,
    headers: {
      "content-type": "application/gzip",
      "content-length": String(obj.size),
      [SNAPSHOT_SHA_HEADER]: found.snapshot.sha256,
      "cache-control": "no-store",
    },
  });
}
