// #1108 (design 57 §19.9.9, D-57-56): the status of a request the route ledger
// (route-ledger.ts) knows, in the shape the page already reads for a GitHub
// run (`status`, `conclusion`, `stage`), plus `notice` for the new wordings.
//
// null = the ledger has nothing to say: no row, a row of today's shape, an
// error, no answer in LEDGER_TIMEOUT_MS. The route then looks for the GitHub
// run exactly as before. A deduplicated visitor holds the id of a row that may
// have ended (visible, alias, suppressed); GitHub has no run for it, so only
// the ledger can answer.
//
// The answer is built field by field: hand-off and stop reasons, run ids and
// links, the route and the row itself never reach a visitor. `theme` is the
// slug of the published theme that covers the same subject.

import type { Env } from "../types.js";
import { INFLIGHT_TTL_MS } from "./inflight.js";
import { alreadyGenerated } from "./manifest.js";
import type { RowState, ThemeRouteBackend } from "./route-ledger.js";
import type { RunStage } from "./run-stage.js";
import { lookupRun } from "./run-status.js";
import { liveFresh } from "./theme-fresh.js";
import { isSlug, withTimeout } from "./theme-route.js";

export const LEDGER_TIMEOUT_MS = 2_000;

/** The ledger shares its Durable Object with the visitor quota, which refuses
 * requests when it cannot answer. Well-formed random ids must not flood it, so
 * one isolate asks for ids it does not know at most this often. An id with a row
 * is not counted, and is asked for once in FOUND_TTL_MS at most; a page asks
 * once in 10 s. */
export const LEDGER_READS_PER_WINDOW = 60;
export const LEDGER_WINDOW_MS = 10_000;
export const FOUND_TTL_MS = 3_000;
const MAX_FOUND = 200;

/** raw.githubusercontent.com may serve develop's theme list five minutes late:
 * "not listed" proves nothing until this long after the work ended. */
export const LIST_LAG_MS = 6 * 60_000;

/** Neutral words: old pages ignore them, and none names a route or a cause. */
export type RequestNotice =
  | "rebuilding"
  | "publish_stopped"
  | "stopped"
  | "same_theme"
  | "not_public";

export interface RequestRun {
  status: "queued" | "in_progress" | "completed";
  /** For a page that does not know `notice`: "cancelled" ends its wait. */
  conclusion: "success" | "failure" | "cancelled" | null;
  stage: RunStage | null;
  notice: RequestNotice | null;
  theme?: string;
  /** #1158: the theme can be read from GET /api/themes/fresh now. Absent otherwise. */
  fresh?: true;
}

export interface RequestStatusDeps {
  fetch: typeof fetch;
  themeRoute?: (env: Env) => ThemeRouteBackend;
  now?: () => number;
  log?: (message: string) => void;
}

interface LedgerRow {
  slug?: unknown;
  state?: unknown;
  stuck?: unknown;
  alias_of?: unknown;
  commit?: unknown;
  published_by?: unknown;
  handoff?: { from?: unknown };
  expiresAt?: unknown;
}

const running = (stage: RunStage | null, notice: RequestNotice | null = null): RequestRun => ({
  status: stage === "queued" ? "queued" : "in_progress",
  conclusion: null,
  stage,
  notice,
});
const ended = (
  conclusion: "success" | "failure" | "cancelled",
  notice: RequestNotice | null = null,
): RequestRun => ({ status: "completed", conclusion, stage: null, notice });

export type RequestStatus = (requestId: string, env: Env) => Promise<RequestRun | null>;

/** One per isolate: it holds the read budget. */
export function createRequestStatus(deps: RequestStatusDeps): RequestStatus {
  const now = deps.now ?? Date.now;
  let windowStart = Number.NEGATIVE_INFINITY;
  let reads = 0;
  const found = new Map<string, { at: number; row: LedgerRow }>();

  function mayRead(): boolean {
    const at = now();
    if (at - windowStart >= LEDGER_WINDOW_MS) {
      windowStart = at;
      reads = 0;
    }
    reads += 1;
    return reads <= LEDGER_READS_PER_WINDOW;
  }

  async function readRow(requestId: string, env: Env): Promise<LedgerRow | null> {
    if (!deps.themeRoute) return null;
    const known = found.get(requestId);
    const until = Math.min(
      (known?.at ?? 0) + FOUND_TTL_MS,
      typeof known?.row.expiresAt === "number" ? known.row.expiresAt : Number.POSITIVE_INFINITY,
    );
    if (known && now() < until) return known.row;
    if (!known && !mayRead()) {
      if (reads === LEDGER_READS_PER_WINDOW + 1) deps.log?.("request ledger: read limit reached");
      return null;
    }
    try {
      const { status, body } = await withTimeout(
        Promise.resolve(deps.themeRoute(env)("lookup", { request_id: requestId })),
        LEDGER_TIMEOUT_MS,
      );
      const row = body?.row as (LedgerRow & { request_id?: unknown }) | null | undefined;
      found.delete(requestId);
      if (status === 200 && row?.request_id === requestId) {
        if (!known) reads -= 1;
        if (found.size >= MAX_FOUND) found.clear();
        found.set(requestId, { at: now(), row });
        return row;
      }
      if (status !== 404) deps.log?.(`request ledger lookup failed: ${status}`);
      return null;
    } catch (error) {
      deps.log?.(
        `request ledger lookup failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  /** The work ended without saying where the theme is: develop's list decides
   * (another job may have published it), and an unreadable one decides nothing. */
  async function withoutTheme(
    slug: unknown,
    endedAt: number | null,
    undecided: RequestRun,
    env: Env,
  ): Promise<RequestRun> {
    if (!isSlug(slug)) return undecided;
    const listed = await alreadyGenerated(slug, env, deps.fetch);
    if (!listed.ok) return undecided;
    if (listed.exists) return running("publish");
    return endedAt !== null && now() - endedAt >= LIST_LAG_MS ? ended("failure") : undecided;
  }

  /** Handed over and started: the GitHub run says how far it is. */
  async function rebuilt(
    requestId: string,
    slug: unknown,
    notice: RequestNotice | null,
    env: Env,
  ): Promise<RequestRun> {
    const looked = await lookupRun(requestId, env, deps);
    if (!looked.ok || looked.run === null) return running("generate", notice);
    if (looked.run.status !== "completed") {
      return running((looked.run.stage ?? null) as RunStage | null, notice);
    }
    // A green run that wrote nothing: the patrol looks at develop itself and ends
    // the row. Said before that, "failed" would lead a retry back to this row.
    const endedAt = looked.run.conclusion === "success" ? null : (looked.endedAt ?? null);
    return withoutTheme(slug, endedAt, running(null, notice), env);
  }

  return async function requestStatus(requestId, env) {
    const row = await readRow(requestId, env);
    if (row === null) return null;
    const stopped = row.stuck !== undefined;
    // Handed over before anything was built: nothing is being built *again*.
    const again = row.handoff?.from === "accepted" ? null : "rebuilding";
    switch (row.state as RowState | "github" | null) {
      case "accepted":
        return running("queued", stopped ? "stopped" : null);
      case "building":
        return running("generate", stopped ? "stopped" : null);
      case "verified":
        return running("check", stopped ? "publish_stopped" : null);
      case "applying":
        return running("publish", stopped ? "publish_stopped" : null);
      case "committed": {
        const run = running("publish", stopped ? "publish_stopped" : null);
        if (row.published_by !== "self") return run;
        const record = await withTimeout(liveFresh(env, row.slug, now()), LEDGER_TIMEOUT_MS).catch(
          () => null,
        );
        return record !== null && record.commit === row.commit ? { ...run, fresh: true } : run;
      }
      case "github:pending":
        return running("generate", stopped ? "stopped" : again);
      case "github:sent":
        return rebuilt(requestId, row.slug, again, env);
      case "visible":
        return { ...ended("success"), stage: "publish" };
      case "alias":
        return {
          ...ended("cancelled", "same_theme"),
          ...(isSlug(row.alias_of) ? { theme: row.alias_of } : {}),
        };
      case "suppressed":
        return ended("cancelled", "not_public");
      case "failed":
        // The patrol has read develop's tip: no need to wait for the list's copy.
        return withoutTheme(row.slug, 0, running(null), env);
      case "closed": {
        const endedAt = typeof row.expiresAt === "number" ? row.expiresAt - INFLIGHT_TTL_MS : null;
        return withoutTheme(row.slug, endedAt, running(null), env);
      }
      default:
        return null;
    }
  };
}
