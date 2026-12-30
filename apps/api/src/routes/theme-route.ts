// /api/theme-route/:op — the operator's hand on the Cloudflare route of theme
// requests (#1108, design 57 §19.9.2, §19.9.8, §19.9.12): read the ledger, open
// and close the breaker, mark a silent row as stuck, close a stuck row.
//
// Gates, in order (each fails closed), with the Publisher's operator token (no
// new secret):
//  1. A known op with its method; otherwise the plain 404 of an unknown path.
//  2. PUBLISHER_TOKEN must be configured; otherwise the same 404.
//  3. `Authorization: Bearer <PUBLISHER_TOKEN>` in constant time; 401.
//  4. A bounded JSON body; the ledger validates every field.
// PUBLISHER_ENABLED is deliberately NOT a gate: taking it away is one of the
// ways to stop publishing (§19.9.6), and the breaker and the stuck rows must
// stay reachable exactly then.
//
// The answers name slugs, so they are for the token's holder only. Nothing here
// writes a log line.

import { contentTypeAllowed, readBoundedBody } from "../lib/bounded-body.js";
import type { RouteOp, ThemeRouteBackend } from "../lib/route-ledger.js";
import type { Env } from "../types.js";
import { tokenMatches } from "./pacer.js";
import { bearer, reply } from "./publisher.js";

const MAX_BODY_BYTES = 4 * 1024;

/** The ledger's other ops belong to the reception, the Workflow and the patrol. */
export const OPERATOR_ROUTE_OPS = [
  "state",
  "breaker_open",
  "breaker_close",
  "mark_stuck",
  "close_row",
] as const satisfies readonly RouteOp[];
type OperatorOp = (typeof OPERATOR_ROUTE_OPS)[number];

export interface ThemeRouteDeps {
  themeRoute?: (env: Env) => ThemeRouteBackend;
}

export function createThemeRouteHandler(
  deps: ThemeRouteDeps,
): (request: Request, env: Env, op: string) => Promise<Response> {
  return async function handleThemeRoute(request, env, op) {
    const expected = env.PUBLISHER_TOKEN;
    if (
      !OPERATOR_ROUTE_OPS.includes(op as OperatorOp) ||
      request.method !== (op === "state" ? "GET" : "POST") ||
      typeof expected !== "string" ||
      expected.length === 0
    ) {
      return new Response("Not Found", { status: 404 });
    }
    const given = bearer(request);
    if (given === null || !(await tokenMatches(given, expected))) {
      return reply({ ok: false, error: "unauthorized" }, 401);
    }
    let body: Record<string, unknown> = {};
    if (op !== "state") {
      if (!contentTypeAllowed(request)) {
        return reply({ ok: false, error: "invalid_content_type" }, 415);
      }
      const read = await readBoundedBody(request, MAX_BODY_BYTES);
      if (!read.ok) return reply({ ok: false, error: "invalid_body" }, read.status);
      let parsed: unknown;
      try {
        parsed = JSON.parse(read.text);
      } catch {
        return reply({ ok: false, error: "invalid_body" }, 400);
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return reply({ ok: false, error: "invalid_body" }, 400);
      }
      body = parsed as Record<string, unknown>;
    }
    try {
      if (!deps.themeRoute) throw new TypeError("no route ledger");
      const answer = await deps.themeRoute(env)(op as OperatorOp, body);
      return reply(answer.body, answer.status);
    } catch {
      return reply({ ok: false, error: "ledger_unavailable" }, 503);
    }
  };
}
