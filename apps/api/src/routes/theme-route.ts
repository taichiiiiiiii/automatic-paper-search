// /api/theme-route/:op — the operator's hand on the Cloudflare route of theme
// requests (#1108, design 57 §19.9.2, §19.9.8, §19.9.12): read the ledger, open
// and close the breaker, mark a silent row as stuck, close a stuck row, release a
// held canary: `release {request_id, tests_run_id}`, only when that GitHub run is
// a green full test of exactly the version the row holds (theme-route/release.ts).
// `pat_check {}` reads GitHub with GH_DISPATCH_PAT and changes nothing;
// `pat_check {start_tests: true}` also starts tests.yml on develop, and can start
// nothing else (theme-route/pat-check.ts).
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
// The answers name slugs, so they are for the token's holder only. The one log line
// is a short code for a release whose test run could not be read.

import { contentTypeAllowed, readBoundedBody } from "../lib/bounded-body.js";
import type { RouteOp, ThemeRouteBackend } from "../lib/route-ledger.js";
import { readCode } from "../theme-route/github.js";
import type { PatCheck } from "../theme-route/pat-check.js";
import type { HeldVersion } from "../theme-route/release.js";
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
  "release",
] as const satisfies readonly RouteOp[];
type OperatorOp = (typeof OPERATOR_ROUTE_OPS)[number];
/** Not an op of the ledger: it never reaches it. */
export const PAT_CHECK = "pat_check";

export interface ThemeRouteDeps {
  themeRoute?: (env: Env) => ThemeRouteBackend;
  /** Why the test run does not release the version; null = it does. */
  releaseProblem?: (env: Env, version: HeldVersion, runId: number) => Promise<string | null>;
  patCheck?: (env: Env, startTests: boolean) => Promise<PatCheck>;
  log?: (message: string) => void;
}

export function createThemeRouteHandler(
  deps: ThemeRouteDeps,
): (request: Request, env: Env, op: string) => Promise<Response> {
  return async function handleThemeRoute(request, env, op) {
    const expected = env.PUBLISHER_TOKEN;
    if (
      !(op === PAT_CHECK || OPERATOR_ROUTE_OPS.includes(op as OperatorOp)) ||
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
    if (op === PAT_CHECK) return patCheck(body, env);
    try {
      if (!deps.themeRoute) throw new TypeError("no route ledger");
      const ledger = deps.themeRoute(env);
      if (op === "release") return await release(ledger, body, env);
      const answer = await ledger(op as OperatorOp, body);
      return reply(answer.body, answer.status);
    } catch {
      return reply({ ok: false, error: "ledger_unavailable" }, 503);
    }
  };

  async function patCheck(body: Record<string, unknown>, env: Env): Promise<Response> {
    const keys = Object.keys(body);
    const start = body.start_tests === true;
    if (keys.length > (start ? 1 : 0)) return reply({ ok: false, error: "invalid_body" }, 400);
    try {
      if (!deps.patCheck) throw new TypeError("no check");
      const answer = await deps.patCheck(env, start);
      return reply({ ...answer }, answer.ok ? 200 : 503);
    } catch {
      return reply({ ok: false, error: "check_failed" }, 503);
    }
  }

  async function release(
    ledger: ThemeRouteBackend,
    body: Record<string, unknown>,
    env: Env,
  ): Promise<Response> {
    const { request_id, tests_run_id: run_id } = body;
    if (
      Object.keys(body).sort().join() !== "request_id,tests_run_id" ||
      !Number.isSafeInteger(run_id) ||
      (run_id as number) < 1
    )
      return reply({ ok: false, error: "invalid_body" }, 400);
    const seen = await ledger("lookup", { request_id });
    if (seen.body.ok !== true) return reply(seen.body, seen.status);
    const row = seen.body.row as Partial<HeldVersion> & { state: string; epoch: number };
    const { state, epoch, t, version_id, manifest_key } = row;
    // Epoch 2: the patrol took the row over, and it only ever hands it to GitHub.
    if (state !== "verified" || epoch !== 1 || !t || !version_id || !manifest_key)
      return reply({ ok: false, error: "not_waiting", state, epoch }, 409);
    let problem: string | null;
    try {
      if (!deps.releaseProblem) throw new TypeError("no release check");
      problem = await deps.releaseProblem(env, { t, version_id, manifest_key }, run_id as number);
    } catch (error) {
      const log = deps.log ?? ((m: string) => console.log(m));
      log(`theme-route release: tests_unreadable (${readCode(error)})`);
      return reply({ ok: false, error: "tests_unreadable" }, 503);
    }
    if (problem !== null) return reply({ ok: false, error: problem }, 409);
    const answer = await ledger("release", { request_id, epoch, version_id, run_id });
    return reply(answer.body, answer.status);
  }
}
