// POST /api/themes orchestration — TS port of worker/themes-post.js,
// extended with the §4.2-6/7/§4.5 gates new to this phase. See the top of
// worker/themes-post.js for the original order rationale (M-1/L-6/H-1/L-1/
// L-7 markers kept in comments below where the logic is unchanged).
//
// Order (CHANGED from worker/themes-post.js — the two KV-backed safety
// switches now run first, before even the content-type/body gates, because
// §4.2-7 requires both to fail closed "before any work"; everything after
// that keeps the original relative order):
//
//   origin allowlist (KV) → accept-stop flag (KV) → content-type (415) →
//   body size (413/400) → JSON parse (400) → input validation (400) →
//   manifest dedup (503/exists) → block list (#1108: 400 invalid) →
//   dispatch-mode sanity (503, no charge) →
//   cf-connecting-ip (400) → in-flight peek (200 queued, deduplicated) →
//   quota (429/503) → request-id (500) → in-flight claim, or the route
//   ledger's `take` while the KV key `theme_route` says so (#1108) →
//   dispatch (502, claim released) or the Workflow → response (200 queued |
//   dry_run)
//
// NOTE: manifest dedup runs before the dispatch-mode check (unlike the
// order first drafted for this port) so a request for an already-existing
// theme still gets a true "exists" answer even when DISPATCH_MODE/PAT are
// misconfigured — the legacy Worker's "exists" path never depended on the
// PAT either. Everything that actually spends quota or calls GitHub still
// sits behind the dispatch-mode check, so "no charge on misconfiguration"
// still holds.

import {
  MAX_BODY_BYTES,
  RATE_LIMIT_GLOBAL_PER_DAY,
  RATE_LIMIT_GLOBAL_PER_HOUR,
  RATE_LIMIT_PER_HOUR,
  REFUND_ON_DISPATCH_FAILURE,
} from "../config.js";
import { contentTypeAllowed, readBoundedBody } from "../lib/bounded-body.js";
import type { DispatchResult } from "../lib/dispatch.js";
import { dispatchWorkflow } from "../lib/dispatch.js";
import { checkDispatchMode } from "../lib/dispatch-mode.js";
import type { ClaimResult, InflightBackend } from "../lib/inflight.js";
import { isAccepting, resolveOrigin } from "../lib/kv-flags.js";
import { alreadyGenerated } from "../lib/manifest.js";
import type { ConsumeResult, QuotaBackend } from "../lib/quota.js";
import { createRequestId, isRequestId } from "../lib/request-id.js";
import { createRequestStatus } from "../lib/request-status.js";
import { json, themeStatusUnavailable } from "../lib/response.js";
import type { ThemeRouteBackend } from "../lib/route-ledger.js";
import { lookupRun, runEndedBadly } from "../lib/run-status.js";
import { themeSlug } from "../lib/slug.js";
import {
  GITHUB_ROUTE,
  readThemeRoute,
  type ThemeRouteSetting,
  takeThemeRoute,
  withTimeout,
} from "../lib/theme-route.js";
import {
  BUNDLED_BLOCK_LIST,
  isThemeBlocked,
  type ThemeBlockList,
} from "../lib/theme-suppressions.js";
import { validatePostInput } from "../lib/validate-input.js";
import type { Env } from "../types.js";

export { MAX_BODY_BYTES };

/** Shown as is by the request form (Japanese text of an `invalid` answer).
 * apps/web lib/themes-request.ts NOT_PUBLIC_MESSAGE is the same sentence. */
export const THEME_BLOCKED_MESSAGE = "このテーマは現在公開していません。";

/** #1108: what a visitor's request needs on the Cloudflare route (index.ts). */
export interface VisitorRoute {
  /** Creates the Workflow instance. Throws when it may not exist. */
  create(own: VisitorRow): Promise<void>;
  /** One pass of the one hand-over function (theme-route/handoff.ts), and only
   * while the row is still `accepted`: otherwise a Workflow runs after all. */
  handOver(own: VisitorRow): Promise<void>;
}
/** What is cut off here goes on without the visitor: the patrol has the row. */
const CREATE_TIMEOUT_MS = 10_000;
const HAND_OVER_TIMEOUT_MS = 20_000;
export interface VisitorRow {
  request_id: string;
  theme: string;
  slug: string;
  epoch: number;
}

export interface ThemesPostDeps {
  fetch: typeof fetch;
  quota: (env: Env) => QuotaBackend;
  // Optional in-flight dedup (src/lib/inflight.ts). Absent = every new
  // slug dispatches (the unit tests' default); production wires the DO.
  inflight?: (env: Env) => InflightBackend;
  // #1108: both are asked only while `theme_route` is a valid value other than
  // `github`. Absent = every request goes to GitHub.
  themeRoute?: (env: Env) => ThemeRouteBackend;
  visitorRoute?: (env: Env) => VisitorRoute;
  now?: () => number;
  randomUUID?: () => string;
  log?: (message: string) => void;
  refundOnDispatchFailure?: boolean;
  // #1108: the themes that may not be requested; default = the bundled list.
  blockList?: ThemeBlockList;
}

export type ThemesPostHandler = (request: Request, env: Env) => Promise<Response>;

export function createThemesPostHandler(deps: ThemesPostDeps): ThemesPostHandler {
  if (typeof deps.fetch !== "function") {
    // API-23: never silently fall back to a global — require injection.
    throw new TypeError("themes POST handler requires an injected fetch");
  }
  if (typeof deps.quota !== "function") {
    throw new TypeError("themes POST handler requires an injected quota backend factory");
  }
  const fetchImpl = deps.fetch;
  const log = deps.log ?? ((m: string) => console.error(m));
  const refundOnFailure = deps.refundOnDispatchFailure ?? REFUND_ON_DISPATCH_FAILURE;

  // API-13/16: a refund is a best-effort cleanup, never a reason to turn a
  // well-formed 502 into an uncaught 500. If the backend's refund call
  // itself throws (e.g. the same DO hiccup that might cause other
  // failures), swallow it and keep the original 502 JSON response.
  async function safeRefund(env: Env, ip: string): Promise<void> {
    if (!refundOnFailure) return;
    try {
      await deps.quota(env).refund(ip);
    } catch (error) {
      log(`quota refund failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  function inflightFor(env: Env): InflightBackend | null {
    if (!deps.inflight) return null;
    try {
      return deps.inflight(env);
    } catch (error) {
      log(
        `in-flight backend unavailable: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  // Dedup is an optimisation on top of the quota (which still fails
  // closed), so an in-flight backend error degrades to "no dedup".
  async function safeInflight<T>(op: () => Promise<T>, fallback: T, what: string): Promise<T> {
    try {
      return await op();
    } catch (error) {
      log(`in-flight ${what} failed: ${error instanceof Error ? error.message : String(error)}`);
      return fallback;
    }
  }

  function deduplicated(slug: string, requestId: string, origin: string): Response {
    return json(
      { ok: true, status: "queued", slug, request_id: requestId, deduplicated: true },
      { origin },
    );
  }

  /**
   * #1108 (design 57 §19.9.2, §19.9.4): the ledger claims the slug and decides
   * the route in one call. Null = GitHub, as `newOnly` says. From a Cloudflare
   * row on nothing is refused any more: whatever fails here, the row is there and
   * the patrol goes on with it.
   */
  async function onTheRoute(
    env: Env,
    ledger: ThemeRouteBackend,
    own: Omit<VisitorRow, "epoch">,
    setting: ThemeRouteSetting,
    origin: string,
  ): Promise<Response | null> {
    const queued = () =>
      json({ ok: true, status: "queued", slug: own.slug, request_id: own.request_id }, { origin });
    const taken = await takeThemeRoute(setting, ledger, own);
    if (!taken.answered) {
      log("route ledger did not answer; GitHub, new_only");
      return null;
    }
    if (!taken.claimed) {
      if (taken.request_id !== own.request_id)
        return deduplicated(own.slug, taken.request_id, origin);
      // This very call, seen twice by the ledger: its row stands.
      return taken.state === "github" ? null : queued();
    }
    if (taken.route === "github") return null;
    const row = { ...own, epoch: taken.epoch };
    try {
      if (!deps.visitorRoute) throw new TypeError("no visitor route");
      const route = deps.visitorRoute(env);
      try {
        await withTimeout(route.create(row), CREATE_TIMEOUT_MS);
      } catch {
        log(`theme route: no Workflow for ${own.request_id}, handing over`);
        await withTimeout(route.handOver(row), HAND_OVER_TIMEOUT_MS);
      }
    } catch {
      log(`theme route: ${own.request_id} is left to the patrol`);
    }
    return queued();
  }

  return async function handlePost(request: Request, env: Env): Promise<Response> {
    // §4.2-6: origin allowlist, exact match, read fresh from KV. A
    // mismatch/missing allowlist/unreadable KV all 403 with no ACAO to
    // echo (there is nothing we trust to echo) and before any other work.
    const originResolution = await resolveOrigin(request, env.CONFIG_KV);
    if (!originResolution.ok) {
      return json(
        { ok: false, status: "error", message: "request origin is not allowed" },
        { status: 403 },
      );
    }
    const origin = originResolution.origin;

    // §4.2-7: accept-stop switch, fail closed. No quota charge either way.
    if (!(await isAccepting(env.CONFIG_KV))) {
      return json(
        {
          ok: false,
          status: "paused",
          message: "theme submissions are temporarily paused; please check back later",
        },
        { status: 503, origin },
      );
    }

    // M-1: content-type gate.
    if (!contentTypeAllowed(request)) {
      return json(
        { ok: false, status: "error", message: "content-type must be application/json" },
        { status: 415, origin },
      );
    }

    // L-6: size gate, still before JSON parsing.
    const bodyResult = await readBoundedBody(request, MAX_BODY_BYTES);
    if (!bodyResult.ok) {
      if (bodyResult.status === 413) {
        return json(
          { ok: false, status: "error", message: "request body exceeds the 1KB limit" },
          { status: 413, origin },
        );
      }
      return json(
        { ok: false, status: "invalid", message: "JSON body required" },
        { status: 400, origin },
      );
    }

    let payload: unknown;
    try {
      payload = JSON.parse(bodyResult.text);
    } catch {
      return json(
        { ok: false, status: "invalid", message: "JSON body required" },
        { status: 400, origin },
      );
    }

    const validation = validatePostInput(payload, themeSlug);
    if (!validation.ok) {
      return json(validation.body, { status: validation.status, origin });
    }
    const raw = validation.raw;
    const slug = validation.slug;

    // H-1: manifest-failure fail-closed contract — unchanged from
    // worker/themes-post.js's alreadyGenerated(). Deliberately runs BEFORE
    // the dispatch-mode sanity check below: a theme that already exists is
    // a true, harmless answer regardless of whether DISPATCH_MODE/PAT are
    // misconfigured — the legacy Worker never needed a PAT to say "exists"
    // either, and §4.5's "don't fake 受付済み" concern is about *queued*,
    // not about this read-only dedup answer.
    const manifest = await alreadyGenerated(slug, env, fetchImpl);
    if (!manifest.ok) {
      return json(
        {
          ok: false,
          status: "error",
          message: "could not verify existing themes; please retry shortly",
        },
        { status: 503, origin },
      );
    }
    if (manifest.exists) {
      return json({ ok: true, status: "exists", slug }, { origin });
    }

    // #1108 (design 57 §19.9.10): a taken-down theme, or another name of one,
    // is not taken again. No charge; the slug goes into no log line.
    let blocked: boolean;
    try {
      blocked = await isThemeBlocked(slug, deps.blockList ?? BUNDLED_BLOCK_LIST);
    } catch {
      log("theme block list is unreadable; rejecting");
      return json(
        {
          ok: false,
          status: "error",
          message: "could not verify the request; please retry shortly",
        },
        { status: 503, origin },
      );
    }
    if (blocked) {
      return json(
        { ok: false, status: "invalid", message: THEME_BLOCKED_MESSAGE },
        { status: 400, origin },
      );
    }

    // §4.5: dispatch-mode sanity — before any quota charge or dispatch
    // subrequest (one manifest read has already happened above, but that
    // read carries no quota cost and is itself the "exists" exemption),
    // so a misconfigured DISPATCH_MODE / missing PAT / dry-run-against-
    // production never charges the caller's quota.
    const modeCheck = checkDispatchMode(env, origin);
    if (!modeCheck.ok) {
      log(`dispatch mode check failed: ${modeCheck.message}`);
      return json(
        {
          ok: false,
          status: "error",
          message: "could not start the generation job; please retry shortly",
        },
        { status: 503, origin },
      );
    }
    const mode = modeCheck.mode;

    // cf-connecting-ip set by Cloudflare's edge, unspoofable by the client.
    const ip = request.headers.get("cf-connecting-ip");
    if (!ip) {
      log("cf-connecting-ip header missing; rejecting");
      return json(
        { ok: false, status: "error", message: "request must originate from the public edge" },
        { status: 400, origin },
      );
    }

    // In-flight dedup, before any charge: a run for this slug was already
    // dispatched in the last INFLIGHT_TTL_MS — follow it, don't dispatch.
    const inflight = inflightFor(env);
    if (inflight) {
      const running = await safeInflight(() => inflight.peek(slug), null, "peek");
      if (running) {
        // R2-47: a run that already ended without publishing (failed,
        // cancelled, timed out) is not in flight any more: release its claim
        // and dispatch again instead of sending the visitor back to it.
        // Anything unclear (lookup failed, run not found, still running)
        // keeps the old behaviour.
        const looked = await lookupRun(running, env, { fetch: fetchImpl, now: deps.now, log });
        if (looked.ok && runEndedBadly(looked.run)) {
          log(`in-flight run ${running} ended ${looked.run?.conclusion}; releasing the claim`);
          await safeInflight(() => inflight.release(slug, running), undefined, "release");
        } else {
          return deduplicated(slug, running, origin);
        }
      }
    }

    // §5: exact quota via Durable Object, replacing the KV best-effort
    // counters. A backend throw (DO unreachable) fails closed exactly like
    // the old KV-throw path: 503 JSON with CORS headers, no dispatch.
    let consumeResult: ConsumeResult;
    try {
      consumeResult = await deps.quota(env).consume(ip);
    } catch (error) {
      log(`quota check failed: ${error instanceof Error ? error.message : String(error)}`);
      return json(
        {
          ok: false,
          status: "error",
          message: "could not check the rate limit; please retry shortly",
        },
        { status: 503, origin },
      );
    }
    if (!consumeResult.allowed) {
      const message =
        consumeResult.limitedBy === "ip"
          ? `more than ${RATE_LIMIT_PER_HOUR} new themes/hour from this IP`
          : consumeResult.limitedBy === "global-hour"
            ? `hourly generation cap (${RATE_LIMIT_GLOBAL_PER_HOUR}) reached; please try again within the hour`
            : `daily generation cap (${RATE_LIMIT_GLOBAL_PER_DAY}) reached; please try again tomorrow`;
      return json({ ok: false, status: "rate_limited", message }, { status: 429, origin });
    }

    let requestId: string;
    try {
      requestId = createRequestId(deps.randomUUID);
    } catch (error) {
      log(
        `request ID generation failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return json(
        {
          ok: false,
          status: "error",
          message: "could not start the generation job; please retry shortly",
        },
        { status: 500, origin },
      );
    }

    // #1108: the key is read once per request. Missing, unreadable, malformed or
    // `github`: everything below is what it was before the Cloudflare route.
    let newOnly = false;
    const { setting } =
      deps.themeRoute && mode === "live"
        ? await readThemeRoute(env.CONFIG_KV)
        : { setting: GITHUB_ROUTE };
    if (deps.themeRoute && setting.mode !== "github") {
      newOnly = true;
      let ledger: ThemeRouteBackend;
      try {
        ledger = deps.themeRoute(env);
      } catch {
        ledger = () => Promise.reject(new Error("no route ledger"));
      }
      const own = { request_id: requestId, theme: raw, slug };
      const answer = await onTheRoute(env, ledger, own, setting, origin);
      if (answer) return answer;
    } else if (inflight) {
      const answer = await safeInflight<ClaimResult | null>(
        () => inflight.claim(slug, requestId),
        null,
        "claim",
      );
      // The ledger does not answer: another request may just have published it.
      newOnly = answer === null;
      const claim: ClaimResult = answer ?? { claimed: true };
      // Lost a race with a concurrent request for the same slug.
      if (!claim.claimed) return deduplicated(slug, claim.requestId, origin);
    }
    const releaseClaim = async () => {
      if (inflight)
        await safeInflight(() => inflight.release(slug, requestId), undefined, "release");
    };

    // L-1: dispatchWorkflow can throw in addition to resolving non-ok;
    // both must produce the same generic 502 and never leak the GitHub
    // error body (API-17).
    let dispatch: DispatchResult;
    try {
      dispatch = await dispatchWorkflow(raw, requestId, env, fetchImpl, mode, log, newOnly);
    } catch (error) {
      log(`workflow dispatch threw: ${error instanceof Error ? error.message : String(error)}`);
      await releaseClaim();
      await safeRefund(env, ip);
      return json(
        {
          ok: false,
          status: "error",
          message: "could not start the generation job; please retry shortly",
        },
        { status: 502, origin },
      );
    }
    if (!dispatch.ok) {
      await releaseClaim();
      await safeRefund(env, ip);
      return json(
        {
          ok: false,
          status: "error",
          message: "could not start the generation job; please retry shortly",
        },
        { status: 502, origin },
      );
    }

    return json(
      {
        ok: true,
        status: dispatch.dryRun ? "dry_run" : "queued",
        slug,
        request_id: requestId,
      },
      { origin },
    );
  };
}

// R2-47: the status route reads the matching workflow run (src/lib/
// run-status.ts) so the page can show a failed / cancelled run instead of
// waiting for its own timeout. Without injected deps it stays the old
// dormant 503. Origin is best-effort (never 403s this route — the browser
// must keep polling the public manifest regardless of CORS configuration
// drift).
//
// #1108 (design 57 §19.9.9): the route ledger is asked first. Without a row of
// its own (every request today) the answer is the run lookup below, unchanged.
export interface ThemeStatusDeps {
  fetch: typeof fetch;
  themeRoute?: (env: Env) => ThemeRouteBackend;
  now?: () => number;
  log?: (message: string) => void;
}

export function createThemeStatusHandler(
  deps?: ThemeStatusDeps,
): (request: Request, env: Env) => Promise<Response> {
  const requestStatus = deps ? createRequestStatus(deps) : null;
  return async function handleStatusGet(request: Request, env: Env): Promise<Response> {
    let origin: string | undefined;
    try {
      const resolution = await resolveOrigin(request, env.CONFIG_KV);
      if (resolution.ok) origin = resolution.origin;
    } catch {
      origin = undefined;
    }
    if (!deps || !requestStatus || typeof deps.fetch !== "function") {
      return themeStatusUnavailable(origin);
    }
    const requestId = new URL(request.url).searchParams.get("request_id");
    if (!isRequestId(requestId)) {
      return json(
        { ok: false, status: "invalid", message: "request_id is missing or malformed" },
        { status: 400, origin },
      );
    }
    const own = await requestStatus(requestId, env);
    if (own) return json({ ok: true, status: "run", run: own }, { origin });
    const looked = await lookupRun(requestId, env, deps);
    if (!looked.ok) return themeStatusUnavailable(origin);
    return json({ ok: true, status: "run", run: looked.run }, { origin });
  };
}
