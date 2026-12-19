// POST /api/pacer/{reserve,cancel,commit} — stage 1 global Pacer (design 56
// §1.5, #742). Server-to-server only (GitHub runs now, the Container's
// outbound Worker later): no CORS, no origin allowlist.
//
// Gates, in order (each fails closed):
//  1. PACER_ENABLED must be exactly "1"; otherwise the route answers the
//     same plain 404 as an unknown path, so merging this is a no-op in
//     production until the flag is set.
//  2. PACER_TOKEN must be configured (Worker secret); otherwise 503.
//  3. `Authorization: Bearer <PACER_TOKEN>`, compared in constant time; 401.
//  4. The PACER Durable Object binding must exist; otherwise 503.
//  5. A small JSON body (bounded read), validated here and again in the DO.
// The token never appears in a response or a log line.

import type { PacerBackend, PacerOp } from "../durable/pacer-object.js";
import { PACER_OPS } from "../durable/pacer-object.js";
import { contentTypeAllowed, readBoundedBody } from "../lib/bounded-body.js";
import { parseReservationRef, parseReserveRequest } from "../lib/pacer.js";
import type { Env } from "../types.js";

const MAX_BODY_BYTES = 1024;

function reply(body: Record<string, unknown>, status: number): Response {
  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  };
  const retryAfterMs = body.retryAfterMs;
  if (status === 429 && typeof retryAfterMs === "number") {
    headers["retry-after"] = String(Math.max(1, Math.ceil(retryAfterMs / 1000)));
  }
  return new Response(JSON.stringify(body), { status, headers });
}

async function sha256(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

/** Constant-time comparison: both sides are hashed to 32 bytes first, so
 * neither the length nor the first differing byte of the secret leaks
 * through timing. */
export async function tokenMatches(given: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([sha256(given), sha256(expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

function bearer(request: Request): string | null {
  const header = request.headers.get("authorization");
  const match = header === null ? null : /^Bearer ([\x21-\x7e]{1,512})$/.exec(header);
  return match ? match[1]! : null;
}

export function pacerEnabled(env: Env): boolean {
  return env.PACER_ENABLED === "1";
}

export interface PacerRouteDeps {
  pacer?: (env: Env) => PacerBackend;
}

export function createPacerHandler(
  deps: PacerRouteDeps,
): (request: Request, env: Env, op: string) => Promise<Response> {
  return async function handlePacer(request, env, op) {
    if (!pacerEnabled(env) || !PACER_OPS.includes(op as PacerOp)) {
      return new Response("Not Found", { status: 404 });
    }
    const expected = env.PACER_TOKEN;
    if (typeof expected !== "string" || expected.length === 0) {
      return reply({ ok: false, error: "pacer_not_configured" }, 503);
    }
    const given = bearer(request);
    if (given === null || !(await tokenMatches(given, expected))) {
      return reply({ ok: false, error: "unauthorized" }, 401);
    }
    let backend: PacerBackend;
    try {
      if (!deps.pacer) throw new TypeError("no pacer backend");
      backend = deps.pacer(env);
    } catch {
      return reply({ ok: false, error: "pacer_unavailable" }, 503);
    }
    if (!contentTypeAllowed(request)) {
      return reply({ ok: false, error: "invalid_content_type" }, 415);
    }
    const read = await readBoundedBody(request, MAX_BODY_BYTES);
    if (!read.ok) return reply({ ok: false, error: "invalid_body" }, read.status);
    let body: unknown;
    try {
      body = JSON.parse(read.text);
    } catch {
      return reply({ ok: false, error: "invalid_body" }, 400);
    }
    const valid = op === "reserve" ? parseReserveRequest(body) : parseReservationRef(body);
    if (!valid) return reply({ ok: false, error: "invalid_body" }, 400);
    let response: Response;
    let result: Record<string, unknown>;
    try {
      response = await backend(op as PacerOp, valid);
      result = (await response.json()) as Record<string, unknown>;
    } catch {
      return reply({ ok: false, error: "pacer_unavailable" }, 503);
    }
    return reply(result, response.status);
  };
}
