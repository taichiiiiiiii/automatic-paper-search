// #1108 (design 57 §19.9.4): the ONE way a visitor's request leaves the
// Cloudflare route, called by the Workflow and by the patrol: to GitHub, to the
// theme that is there already, or to "not public". One call = one pass, no
// waiting; it reads the row first, so it can be cut off anywhere and repeated.
//
//  - out of `applying` only by rule (ii): the Publisher says the request failed or
//    was never recorded, and no version of it is in flight;
//  - develop's tip is read right before the move, and again before a late
//    dispatch: the theme is there -> wait for the site, another name of it is ->
//    point to it, on the block list -> not public, unreadable -> wait;
//  - before a dispatch GitHub's runs are searched for the request id. A failed
//    search is not "not found". Without a fresh move of its own a call dispatches
//    only DISPATCH_SETTLE_MS after the last try, which the row holds (the mark
//    `dispatch`, written before the start): that one may have been taken;
//  - every dispatch has `new_only=true`: a second run finds the theme on develop
//    and writes nothing.

import type { PublisherBackend } from "../durable/publisher-object.js";
import type { HandoffReason, RouteReply, RowMark, ThemeRouteBackend } from "../lib/route-ledger.js";
import { PROOF_REFUSAL_RE } from "../publisher/rules.js";
import { codeText } from "./drive.js";
import { findBuild, type GitHubHands } from "./github.js";

export interface HandDeps {
  ledger: ThemeRouteBackend;
  publisher: PublisherBackend;
  github: GitHubHands;
  now: () => number;
  /** Tells the owner that the breaker is open, if nobody did (breaker-alert.ts). */
  tell: () => Promise<void>;
  log: (line: string) => void;
}

/** Whose row it is. The epoch tells a taken-over Workflow from the new owner. */
export interface Own {
  request_id: string;
  theme: string;
  slug: string;
  epoch: number;
}
export interface Why {
  reason: HandoffReason;
  detail: string | null;
}

/** `lost`: the row is somebody else's or gone. `wait`: call again later. */
export type Pass =
  | { to: "github" | "alias" | "suppressed" | "committed" | "visible" | "stuck" | "ended" | "lost" }
  | { to: "wait"; for: string };

export interface RouteRowView {
  slug: string;
  state: string;
  epoch: number;
  hold: boolean;
  /** The develop commit A and V were started on; from `building` on. */
  t?: string;
  accepted_at: number;
  moved_at?: number;
  stuck?: { reason: string };
  commit?: string;
  published_by?: "self" | "other";
  manifest_key?: string;
  marks?: Partial<Record<RowMark, number>>;
}

/** An earlier call's run is in GitHub's list by then. */
export const DISPATCH_SETTLE_MS = 2 * 60_000;
/** What waits this long in one state is a person's business. */
export const SETTLE_LIMIT_MS = 60 * 60_000;
export const PUBLISHER_OFF_LIMIT_MS = 30 * 60_000;

const wait = (reason: string): Pass => ({ to: "wait", for: reason });
export const LOST: Pass = { to: "lost" };

/** The row while it is this owner's, else null. Throws when the ledger does not answer. */
export async function ownRow(
  deps: Pick<HandDeps, "ledger">,
  own: Own,
): Promise<RouteRowView | null> {
  const { status, body } = await deps.ledger("lookup", { request_id: own.request_id });
  if (status === 404) return null;
  if (status !== 200) throw new Error(`ledger lookup: ${status}`);
  const row = body.row as RouteRowView;
  return row.epoch === own.epoch ? row : null;
}

const gone = ({ body }: RouteReply) => body.error === "state_mismatch" || body.error === "no_row";

/** Null when the row moved (now or by an earlier call), else how the pass ends. */
export async function moveRow(
  deps: HandDeps,
  own: Own,
  from: string,
  to: string,
  fields: Record<string, unknown> = {},
): Promise<{ changed: boolean } | null> {
  const { request_id, epoch } = own;
  const r = await deps.ledger("move", { request_id, epoch, from, to, ...fields });
  if (r.body.ok === true) return { changed: r.body.changed === true };
  if (gone(r)) return null;
  throw new Error(`ledger move ${from} ${to}: ${r.body.error}`);
}

/** The mark, the open breaker and the alert, in this order. */
export async function markStuck(
  deps: HandDeps,
  own: Own,
  state: string,
  reason: string,
): Promise<Pass> {
  const { request_id, epoch } = own;
  const r = await deps.ledger("stuck", { request_id, epoch, state, reason });
  if (gone(r)) return LOST;
  if (r.body.ok !== true) throw new Error(`ledger stuck: ${r.body.error}`);
  deps.log(`theme-route ${request_id}: stuck, ${reason}`);
  // A failure here is the patrol's to make good: it reads `alert_due`.
  await deps.tell().catch(() => deps.log("theme-route: alert failed, left to the patrol"));
  return { to: "stuck" };
}

/** Remembers a start before it is made. False: someone else saw the same and was first. */
export async function markRow(
  deps: Pick<HandDeps, "ledger">,
  own: Pick<Own, "request_id" | "epoch">,
  state: string,
  mark: RowMark,
  seen: number | null = null,
): Promise<boolean> {
  const { request_id, epoch } = own;
  const r = await deps.ledger("mark", { request_id, epoch, state, mark, seen });
  if (r.body.ok !== true) throw new Error(`ledger mark ${mark}: ${r.body.error}`);
  return r.body.changed === true;
}

async function beat(deps: HandDeps, own: Own, state: string): Promise<boolean> {
  const { request_id, epoch } = own;
  const r = await deps.ledger("heartbeat", { request_id, epoch, state });
  if (r.body.ok === true) return true;
  if (gone(r)) return false;
  throw new Error(`ledger heartbeat: ${r.status}`);
}

const DONE: Readonly<Record<string, Pass>> = {
  committed: { to: "committed" },
  visible: { to: "visible" },
  alias: { to: "alias" },
  suppressed: { to: "suppressed" },
  "github:sent": { to: "github" },
};

/** One pass, and the `stuck` mark once the same state has lasted too long.
 * `only`: the reception's. Past `accepted` a Workflow runs after all, and it is
 * the one to go on. */
export async function handOff(
  deps: HandDeps,
  own: Own,
  why: Why,
  only?: "accepted",
): Promise<Pass> {
  const row = await ownRow(deps, own);
  if (row === null || (only !== undefined && row.state !== only)) return LOST;
  const done = DONE[row.state];
  if (done) return done;
  if (row.state === "failed" || row.state === "closed") return { to: "ended" };
  if (!(await beat(deps, own, row.state))) return LOST;
  let pass: Pass;
  try {
    pass =
      row.state === "github:pending"
        ? await dispatchOnce(deps, own, row, false)
        : await leave(deps, own, row, why);
  } catch (error) {
    deps.log(`theme-route ${own.request_id}: hand-off pass failed (${nameOf(error)})`);
    pass = wait("unreadable");
  }
  return pass.to === "wait" ? orStuck(deps, own, pass) : pass;
}

/** The limit of a wait, measured in the state the row is in now. */
export async function orStuck(
  deps: HandDeps,
  own: Own,
  pass: Extract<Pass, { to: "wait" }>,
): Promise<Pass> {
  const row = await ownRow(deps, own);
  if (row === null) return LOST;
  const limit = pass.for === "publisher_off" ? PUBLISHER_OFF_LIMIT_MS : SETTLE_LIMIT_MS;
  if (deps.now() - (row.moved_at ?? row.accepted_at) < limit) return pass;
  return markStuck(deps, own, row.state, pass.for);
}

/** Only our own errors have a text that is safe to log. */
const nameOf = (error: unknown) => (error instanceof Error ? error.name : "unknown");

async function leave(deps: HandDeps, own: Own, row: RouteRowView, why: Why): Promise<Pass> {
  let publisher: "failed" | "no_row" | undefined;
  let landed: string | null = null;
  let told = why;
  let published = false;
  if (row.state === "applying") {
    const at = await publisherStanding(deps, own.request_id);
    if (at.superseded) await trip(deps, own, "prod_commit_superseded");
    if (at.unresolved) await trip(deps, own, "prod_commit_unresolved");
    if (at.failure !== null) {
      if (PROOF_REFUSAL_RE.test(at.failure)) await trip(deps, own, "publish_proof_refused");
      const code = at.failure.replace(/^prod_publish:/, "").replace(/:attempts_exhausted$/, "");
      told =
        code === "not_fast_forward"
          ? { reason: "not_fast_forward", detail: null }
          : { reason: "publish_failed", detail: codeText(code) };
    }
    if (at.in_flight) return wait("publish_unsettled");
    published = at.status === "published" || at.commit !== null;
    if (at.status === "failed") publisher = "failed";
    else if (at.status === null) publisher = "no_row";
    else if (!published) return wait("publish_unsettled");
    landed = at.commit;
  }
  const { tip, problem } = await deps.github.look(own.slug);
  if (problem?.code === "theme_not_new") {
    const by = landed !== null ? "self" : "other";
    const moved = await moveRow(deps, own, row.state, "committed", { by, commit: landed ?? tip });
    return moved ? { to: "committed" } : LOST;
  }
  // Published, and gone from develop again: a person took it down.
  if (published) return wait("publish_unsettled");
  const because = publisher ? { publisher } : {};
  if (problem?.code === "theme_alias_published") {
    const alias_of = problem.detail;
    const moved = await moveRow(deps, own, row.state, "alias", { alias_of, ...because });
    return moved ? { to: "alias" } : LOST;
  }
  if (problem?.code === "theme_suppressed") {
    const moved = await moveRow(deps, own, row.state, "suppressed", because);
    return moved ? { to: "suppressed" } : LOST;
  }
  const moved = await moveRow(deps, own, row.state, "github:pending", {
    reason: told.reason,
    ...(told.detail === null ? {} : { detail: told.detail }),
    ...because,
  });
  if (moved === null) return LOST;
  deps.log(`theme-route ${own.request_id}: to GitHub, ${told.reason} ${told.detail ?? ""}`);
  return dispatchOnce(deps, own, row, moved.changed);
}

async function dispatchOnce(
  deps: HandDeps,
  own: Own,
  row: RouteRowView,
  fresh: boolean,
): Promise<Pass> {
  const { request_id, slug, theme } = own;
  const pending = "github:pending";
  const run = await findBuild(deps.github, request_id, row.accepted_at);
  if (run === null) {
    const at = fresh ? row : await ownRow(deps, own);
    if (at === null) return LOST;
    const tried = at.marks?.dispatch ?? null;
    if (!fresh) {
      const since = Math.max(at.moved_at ?? at.accepted_at, tried ?? 0);
      if (deps.now() - since < DISPATCH_SETTLE_MS) return wait("dispatch_unsettled");
      // Time has passed since the move: a late commit may have landed.
      const { tip, problem } = await deps.github.look(slug);
      if (problem !== null) {
        const [to, fields] =
          problem.code === "theme_not_new"
            ? (["committed", { by: "other", commit: tip }] as const)
            : problem.code === "theme_alias_published"
              ? (["alias", { alias_of: problem.detail }] as const)
              : (["suppressed", {}] as const);
        return (await moveRow(deps, own, pending, to, fields)) ? { to } : LOST;
      }
    }
    // Still ours, right before the one call that is not idempotent.
    if (!(await markRow(deps, own, pending, "dispatch", tried))) return wait("dispatch_unsettled");
    const inputs = { theme, request_id, new_only: "true" };
    if (!(await deps.github.start("theme-on-demand.yml", inputs))) return wait("dispatch_refused");
  }
  const moved = await moveRow(deps, own, pending, "github:sent", run ? { run_id: run.id } : {});
  return moved ? { to: "github" } : LOST;
}

/** A cause opens the breaker once (route-ledger.ts `trip`), so every pass may say it.
 * `tell: false`: the caller tells the owner itself, right after. */
export async function trip(
  deps: HandDeps,
  own: Own,
  reason: string,
  run_id?: number,
  { tell } = { tell: true },
): Promise<void> {
  const r = await deps.ledger("trip", { reason, request_id: own.request_id, run_id });
  if (r.body.ok !== true) throw new Error(`ledger trip: ${r.body.error}`);
  if (tell && r.body.changed === true)
    await deps.tell().catch(() => deps.log("theme-route: alert failed, left to the patrol"));
}

interface Standing {
  status: string | null;
  in_flight: boolean;
  failure: string | null;
  commit: string | null;
  superseded: boolean;
  unresolved: boolean;
}

/** What the Publisher knows of the request. An answer of another shape throws. */
async function publisherStanding(deps: HandDeps, request_id: string): Promise<Standing> {
  const res = await deps.publisher("prod_publish_inspect", {
    request_id,
    verify_run: `v-${request_id}`,
    source_run: `a-${request_id}`,
  });
  const b = (await res.json()) as Record<string, unknown>;
  const { request_status: status, in_flight } = b;
  if (
    res.status !== 200 ||
    !(status === null || typeof status === "string") ||
    typeof in_flight !== "boolean"
  )
    throw new Error("publisher unreadable");
  const routed = (b.routed ?? {}) as Partial<Standing>;
  return {
    status,
    in_flight,
    failure: typeof routed.failure === "string" ? routed.failure : null,
    commit: typeof routed.commit === "string" ? routed.commit : null,
    superseded: routed.superseded === true,
    unresolved: routed.unresolved === true,
  };
}
