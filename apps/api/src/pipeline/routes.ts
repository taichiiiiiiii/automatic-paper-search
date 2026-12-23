// /api/pipeline/{start,status,stop,snapshot} of the stage 2 pipeline Worker
// (wrangler.pipeline.jsonc, #816). Operator-only, server-to-server.
//
// Gates, in order (each fails closed), like the Pacer routes:
//  1. PIPELINE_ENABLED must be exactly "1"; otherwise every path answers a
//     plain 404 (deploying this Worker starts nothing by itself).
//  2. PIPELINE_TOKEN must be configured (Worker secret); otherwise 503.
//  3. `Authorization: Bearer <PIPELINE_TOKEN>`, constant-time; 401.
//  4. POST + JSON body (bounded) with `slot` ∈ PIPELINE_SLOTS (the instance
//     ceiling), validated before the Durable Object is touched. `start`
//     also takes `features` (#841): the only way to set Container env, an
//     allow-list of five evidence switches (container-env.ts
//     PIPELINE_FEATURES); anything else is 400 invalid_features.
//     #849: `start` also takes `snapshot` (`snapshots/<slug>/<id>/` only,
//     else 400 invalid_snapshot) = replay that offline snapshot with no
//     egress. `snapshot` (PUT, no slot, octet-stream) uploads one; see
//     run-snapshot.ts.
// No response echoes the token, an argument or a secret.

import { contentTypeAllowed, readBoundedBody } from "../lib/bounded-body.js";
import { tokenMatches } from "../routes/pacer.js";
import {
  isPipelineSlot,
  type PipelineEnv,
  type PipelineRunSpec,
  type PipelineSlot,
  parseRunSpec,
} from "./container-env.js";
import { handleSnapshotUpload, type SnapshotBucket } from "./run-snapshot.js";

const MAX_BODY_BYTES = 64 * 1024;

/** #849: `snapshot` = PUT an offline snapshot (run-snapshot.ts). */
export const PIPELINE_OPS = ["start", "status", "stop", "snapshot"] as const;
export type PipelineOp = (typeof PIPELINE_OPS)[number];

/** One container slot (the PipelineContainer DO named `slot`). */
export interface PipelineSlotBackend {
  start(spec: PipelineRunSpec): Promise<{ status: number; body: Record<string, unknown> }>;
  status(): Promise<Record<string, unknown>>;
  stop(): Promise<Record<string, unknown>>;
}

function reply(body: Record<string, unknown>, status: number): Response {
  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  };
  // #906: 409 `booting` carries the seconds until a retry may go through.
  if (typeof body.retryAfter === "number" && Number.isInteger(body.retryAfter))
    headers["retry-after"] = String(body.retryAfter);
  return new Response(JSON.stringify(body), { status, headers });
}

export function pipelineEnabled(env: PipelineEnv): boolean {
  return env.PIPELINE_ENABLED === "1";
}

export async function handlePipelineRequest(
  request: Request,
  env: PipelineEnv,
  backendFor: (slot: PipelineSlot) => PipelineSlotBackend,
  snapshotBucket?: SnapshotBucket,
): Promise<Response> {
  const url = new URL(request.url);
  const match = /^\/api\/pipeline\/([a-z]+)$/.exec(url.pathname);
  const op = match?.[1];
  if (
    !pipelineEnabled(env) ||
    op === undefined ||
    !(PIPELINE_OPS as readonly string[]).includes(op)
  )
    return new Response("Not Found", { status: 404 });
  const expected = env.PIPELINE_TOKEN;
  if (typeof expected !== "string" || expected.length === 0)
    return reply({ ok: false, error: "pipeline_not_configured" }, 503);
  const header = request.headers.get("authorization");
  const given =
    header === null ? null : (/^Bearer ([\x21-\x7e]{1,512})$/.exec(header)?.[1] ?? null);
  if (given === null || !(await tokenMatches(given, expected)))
    return reply({ ok: false, error: "unauthorized" }, 401);
  // #849: the snapshot upload (PUT, octet-stream body, no slot): same
  // switch and bearer as the other operations, nothing else.
  if (op === "snapshot") return handleSnapshotUpload(request, snapshotBucket);
  if (request.method !== "POST") return reply({ ok: false, error: "method_not_allowed" }, 405);
  if (!contentTypeAllowed(request)) return reply({ ok: false, error: "invalid_content_type" }, 415);
  const read = await readBoundedBody(request, MAX_BODY_BYTES);
  if (!read.ok) return reply({ ok: false, error: "invalid_body" }, read.status);
  let body: unknown;
  try {
    body = JSON.parse(read.text);
  } catch {
    return reply({ ok: false, error: "invalid_body" }, 400);
  }
  const slot = (body as Record<string, unknown> | null)?.slot;
  if (!isPipelineSlot(slot)) return reply({ ok: false, error: "invalid_slot" }, 400);
  let spec: PipelineRunSpec | null = null;
  if (op === "start") {
    const parsed = parseRunSpec(body);
    if (!parsed.ok) return reply({ ok: false, error: parsed.error }, 400);
    spec = parsed.spec;
  }
  try {
    const backend = backendFor(slot);
    if (op === "start" && spec !== null) {
      // #845: the slot names the run's R2 prefix (shadow/<slot>/<runId>/).
      const r = await backend.start({ ...spec, slot });
      return reply(r.body, r.status);
    }
    if (op === "status") return reply(await backend.status(), 200);
    const stopped = await backend.stop();
    // #819: stop during a start is refused (the start has written its
    // record and alarm but not run the Container yet): 409, retry.
    return reply(stopped, stopped.ok === false && stopped.error === "starting" ? 409 : 200);
  } catch {
    return reply({ ok: false, error: "pipeline_unavailable" }, 503);
  }
}
