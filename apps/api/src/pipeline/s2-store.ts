// #1161 (design 54 §3.12): the store of Semantic Scholar reference lists in
// the pipeline Worker's private bucket, `s2-store/v1/<W id>.json.gz`, one
// object per paper.
//
//  - Write side, `/api/s2-store/{status,missing,put,purge}`: for the night
//    workflow s2-store-fill.yml only. 404 unless S2_STORE_FILL_OPEN is true (a
//    constant: opening or closing it is a reviewed commit and a deploy; no new
//    secret or variable), then the existing PIPELINE_TOKEN bearer. It does not
//    need PIPELINE_ENABLED, so filling never opens the start/stop routes.
//  - Read side, `GET /v1/s2-ref/<W id>` on the Container-only run-result host
//    (reached through a run's intercept, no URL outside), and only for a live
//    operator run started with the feature `s2_store` (mayReadS2Store). A
//    visitor's run (`routed`) is always refused. S2_STORE_FILL_OPEN has no say
//    in reading.
// Nothing here is public. The objects hold no abstracts (#560).
// Pure (no `cloudflare:workers` import) so it is unit-tested in Node.

import { contentTypeAllowed, readBoundedBody } from "../lib/bounded-body.js";
import { tokenMatches } from "../routes/pacer.js";
import { PIPELINE_RESULT_HOST } from "./container-env.js";
import type { PipelineRunRecord } from "./container-run.js";

/** The kill switch of the write side; it does not open reading. */
export const S2_STORE_FILL_OPEN: boolean = true;
export const S2_STORE_PREFIX = "s2-store/v1/";
export const S2_STORE_READ_PATH = "/v1/s2-ref/";
/** Cap of one compressed object (apps/pipeline S2_STORE_MAX_BYTES). */
export const S2_STORE_MAX_OBJECT_BYTES = 1024 * 1024;
export const S2_STORE_MAX_IDS = 100;
/** Fetched again after this long, before the reader's 90-day limit. */
export const S2_STORE_REFRESH_MS = 75 * 24 * 60 * 60 * 1000;
const SHA_HEADER = "x-paperpilot-sha256";
const PURGE_CONFIRM = "delete s2-store";

const ID_RE = /^W[1-9][0-9]{0,14}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/** The subset of R2Bucket used here. */
export interface S2StoreBucket {
  head(key: string): Promise<{ customMetadata?: Record<string, string> } | null>;
  get(key: string): Promise<{
    size: number;
    body: ReadableStream;
    customMetadata?: Record<string, string>;
  } | null>;
  put(
    key: string,
    value: ArrayBuffer,
    options: { sha256: string; customMetadata: Record<string, string> },
  ): Promise<unknown>;
  list(options: {
    prefix: string;
    limit: number;
  }): Promise<{ objects: Array<{ key: string }>; truncated: boolean }>;
  delete(keys: string[]): Promise<void>;
}

const keyOf = (id: string) => `${S2_STORE_PREFIX}${id}.json.gz`;

function reply(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

export function isS2StoreAdminPath(url: URL): boolean {
  return url.pathname.startsWith("/api/s2-store/");
}

export function isS2StoreRead(url: URL): boolean {
  return url.pathname.startsWith(S2_STORE_READ_PATH);
}

/** Whether run `runId` may read the store: the live run of its slot, started
 * by an operator with `s2_store: on`, never one a visitor's request started. */
export function mayReadS2Store(
  record: Pick<PipelineRunRecord, "runId" | "endedAt" | "features" | "routed"> | null,
  runId: string,
): boolean {
  return (
    record !== null &&
    record.runId === runId &&
    record.endedAt === undefined &&
    record.routed === undefined &&
    record.features?.s2_store === "on"
  );
}

/** The read side: one object, with the sha256 recorded at upload. `allowed`
 * asks the run's Durable Object; a failed question is a refusal. */
export async function serveS2Ref(
  request: Request,
  url: URL,
  bucket: Pick<S2StoreBucket, "get"> | undefined,
  allowed: () => Promise<boolean>,
): Promise<Response> {
  const id = url.pathname.slice(S2_STORE_READ_PATH.length);
  if (url.hostname !== PIPELINE_RESULT_HOST || url.search !== "" || !ID_RE.test(id))
    return reply({ ok: false, error: "not_found" }, 404);
  if (request.method !== "GET") return reply({ ok: false, error: "method_not_allowed" }, 405);
  if (!(await allowed().catch(() => false)))
    return reply({ ok: false, error: "not_this_run" }, 403);
  if (bucket === undefined) return reply({ ok: false, error: "no_bucket" }, 503);
  let obj: Awaited<ReturnType<S2StoreBucket["get"]>>;
  try {
    obj = await bucket.get(keyOf(id));
  } catch {
    return reply({ ok: false, error: "r2_failed" }, 502);
  }
  if (obj === null) return reply({ ok: false, error: "not_found" }, 404);
  return new Response(obj.body, {
    headers: {
      "content-type": "application/gzip",
      "content-length": String(obj.size),
      [SHA_HEADER]: obj.customMetadata?.sha256 ?? "",
      "cache-control": "no-store",
    },
  });
}

export interface S2StoreAdminDeps {
  /** PIPELINE_TOKEN. */
  token: string | undefined;
  bucket: S2StoreBucket | undefined;
  /** Whether any pipeline Container is running. */
  busy: () => Promise<boolean>;
  now: () => number;
  open?: boolean;
}

/** The write side. */
export async function handleS2StoreAdmin(
  request: Request,
  url: URL,
  deps: S2StoreAdminDeps,
): Promise<Response> {
  const op = url.pathname.slice("/api/s2-store/".length);
  if (!(deps.open ?? S2_STORE_FILL_OPEN) || !["status", "missing", "put", "purge"].includes(op))
    return new Response("Not Found", { status: 404 });
  if (!deps.token || deps.bucket === undefined)
    return reply({ ok: false, error: "not_configured" }, 503);
  const given = /^Bearer ([\x21-\x7e]{1,512})$/.exec(
    request.headers.get("authorization") ?? "",
  )?.[1];
  if (given === undefined || !(await tokenMatches(given, deps.token)))
    return reply({ ok: false, error: "unauthorized" }, 401);
  if (request.method !== (op === "put" ? "PUT" : "POST"))
    return reply({ ok: false, error: "method_not_allowed" }, 405);
  try {
    if (op === "put") return await putList(request, deps.bucket, deps.now());
    if (!contentTypeAllowed(request))
      return reply({ ok: false, error: "invalid_content_type" }, 415);
    const read = await readBoundedBody(request, 8 * 1024);
    if (!read.ok) return reply({ ok: false, error: "invalid_body" }, read.status);
    let body: Record<string, unknown> | null;
    try {
      body = JSON.parse(read.text) as Record<string, unknown> | null;
    } catch {
      return reply({ ok: false, error: "invalid_body" }, 400);
    }
    if (op === "status") {
      // Unknown counts as busy: the filler waits.
      return reply({ ok: true, busy: await deps.busy().catch(() => true) });
    }
    if (op === "missing") return await missingLists(body?.ids, deps.bucket, deps.now());
    if (body?.confirm !== PURGE_CONFIRM) return reply({ ok: false, error: "not_confirmed" }, 400);
    const page = await deps.bucket.list({ prefix: S2_STORE_PREFIX, limit: 1000 });
    const keys = page.objects.map((o) => o.key);
    if (keys.length > 0) await deps.bucket.delete(keys);
    return reply({ ok: true, deleted: keys.length, more: page.truncated });
  } catch {
    return reply({ ok: false, error: "r2_failed" }, 502);
  }
}

async function missingLists(ids: unknown, bucket: S2StoreBucket, now: number): Promise<Response> {
  if (
    !Array.isArray(ids) ||
    ids.length === 0 ||
    ids.length > S2_STORE_MAX_IDS ||
    !ids.every((id): id is string => typeof id === "string" && ID_RE.test(id))
  )
    return reply({ ok: false, error: "invalid_ids" }, 400);
  const due = await Promise.all(
    ids.map(async (id) => {
      const at = Date.parse((await bucket.head(keyOf(id)))?.customMetadata?.fetched_at ?? "");
      return !(now - at < S2_STORE_REFRESH_MS);
    }),
  );
  return reply({ ok: true, missing: ids.filter((_, i) => due[i]) });
}

async function putList(request: Request, bucket: S2StoreBucket, now: number): Promise<Response> {
  const id = request.headers.get("x-paperpilot-s2-paper") ?? "";
  const at = request.headers.get("x-paperpilot-fetched-at") ?? "";
  const sha256 = request.headers.get(SHA_HEADER) ?? "";
  const length = Number(request.headers.get("content-length") ?? Number.NaN);
  if (
    !ID_RE.test(id) ||
    !SHA_RE.test(sha256) ||
    !AT_RE.test(at) ||
    !(Date.parse(at) <= now + 3_600_000)
  )
    return reply({ ok: false, error: "invalid_headers" }, 400);
  if (!(length > 0)) return reply({ ok: false, error: "length_required" }, 411);
  if (length > S2_STORE_MAX_OBJECT_BYTES) return reply({ ok: false, error: "too_large" }, 413);
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > S2_STORE_MAX_OBJECT_BYTES)
    return reply({ ok: false, error: "too_large" }, 413);
  // R2 refuses bytes with another sha256. A refresh replaces the old list.
  await bucket.put(keyOf(id), bytes, { sha256, customMetadata: { sha256, fetched_at: at } });
  return reply({ ok: true }, 201);
}
