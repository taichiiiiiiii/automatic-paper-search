// /api/publisher/:op — stage 3 Publisher DO (design 57 §4, #790).
// Server-to-server only (the Workflow of PR8 and the operator's rollback
// command): no CORS, no origin allowlist.
//
// Gates, in order (each fails closed), as for the Pacer (#742):
//  1. PUBLISHER_ENABLED must be exactly "1"; otherwise the same plain 404
//     as an unknown path, so merging (and deploying) this changes nothing
//     until the flag is set.
//  2. PUBLISHER_TOKEN must be configured (Worker secret); otherwise 503.
//  3. `Authorization: Bearer <PUBLISHER_TOKEN>` in constant time; 401.
//  4. The PUBLISHER Durable Object binding must exist; otherwise 503.
//  5. A bounded JSON body; the DO validates every field again.

import type { PublisherBackend, PublisherOp } from "../durable/publisher-object.js";
import { PUBLISHER_OPS } from "../durable/publisher-object.js";
import { contentTypeAllowed, readBoundedBody } from "../lib/bounded-body.js";
import type { Env } from "../types.js";
import { tokenMatches } from "./pacer.js";

const MAX_BODY_BYTES = 64 * 1024;

export function reply(body: Record<string, unknown>, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

export function bearer(request: Request): string | null {
  const header = request.headers.get("authorization");
  const match = header === null ? null : /^Bearer ([\x21-\x7e]{1,512})$/.exec(header);
  return match ? match[1]! : null;
}

export function publisherEnabled(env: Env): boolean {
  return env.PUBLISHER_ENABLED === "1";
}

export interface PublisherRouteDeps {
  publisher?: (env: Env) => PublisherBackend;
}

export function createPublisherHandler(
  deps: PublisherRouteDeps,
): (request: Request, env: Env, op: string) => Promise<Response> {
  return async function handlePublisher(request, env, op) {
    if (!publisherEnabled(env) || !PUBLISHER_OPS.includes(op as PublisherOp)) {
      return new Response("Not Found", { status: 404 });
    }
    const isRead = op === "state";
    if ((isRead && request.method !== "GET") || (!isRead && request.method !== "POST")) {
      return new Response("Not Found", { status: 404 });
    }
    const expected = env.PUBLISHER_TOKEN;
    if (typeof expected !== "string" || expected.length === 0) {
      return reply({ ok: false, error: "publisher_not_configured" }, 503);
    }
    const given = bearer(request);
    if (given === null || !(await tokenMatches(given, expected))) {
      return reply({ ok: false, error: "unauthorized" }, 401);
    }
    let backend: PublisherBackend;
    try {
      if (!deps.publisher) throw new TypeError("no publisher backend");
      backend = deps.publisher(env);
    } catch {
      return reply({ ok: false, error: "publisher_unavailable" }, 503);
    }
    let body: unknown = null;
    if (!isRead) {
      if (!contentTypeAllowed(request))
        return reply({ ok: false, error: "invalid_content_type" }, 415);
      const read = await readBoundedBody(request, MAX_BODY_BYTES);
      if (!read.ok) return reply({ ok: false, error: "invalid_body" }, read.status);
      try {
        body = JSON.parse(read.text);
      } catch {
        return reply({ ok: false, error: "invalid_body" }, 400);
      }
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        return reply({ ok: false, error: "invalid_body" }, 400);
      }
    }
    try {
      const response = await backend(op as PublisherOp, body);
      const result = (await response.json()) as Record<string, unknown>;
      return reply(result, response.status);
    } catch {
      return reply({ ok: false, error: "publisher_unavailable" }, 503);
    }
  };
}
