// #1108 (design 57 §19.9.3 stage 6, §19.9.8): from "on develop" to "on the site".
// One look per call, for the Workflow and the patrol alike, so both reach the
// same end: the site lists the theme -> `visible`; pages.yml failed twice or 30
// minutes are over -> the `stuck` mark, the breaker and the alert, in one path.
//
// A green build of the theme says nothing here: only the site's own list counts.
//
// #1158: beside it, the theme may be shown before the site has it (fresh.ts).
// That part changes nothing here, whatever becomes of it.

import { beside, type FreshKeeper } from "./fresh.js";
import {
  type HandDeps,
  LOST,
  markStuck,
  moveRow,
  type Own,
  ownRow,
  type Pass,
  type RouteRowView,
  trip,
} from "./handoff.js";

export interface SiteDeps extends HandDeps {
  /** Whether the site's own theme list has the slug. Throws when unreadable. */
  onSite: (slug: string) => Promise<boolean>;
  fresh?: FreshKeeper;
}

export const VISIBLE_LIMIT_MS = 30 * 60_000;
export const PAGES_MISSING_MS = 5 * 60_000;
/** A release that ended green is on the site by then, unless it deployed nothing. */
export const PAGES_GREEN_MS = 5 * 60_000;
/** A run just started may not be listed yet. */
const START_SETTLE_MS = 3 * 60_000;
/** A commit reaches develop, and its push starts pages.yml, before the row says so. */
const BEFORE_ROW_MS = 45 * 60_000;
const FAILED: readonly unknown[] = ["failure", "timed_out", "startup_failure"];

/** `pages: false`: only the site's list and the time limit. */
export async function watchSite(
  deps: SiteDeps,
  own: Own,
  { pages } = { pages: true },
): Promise<Pass> {
  const row = await ownRow(deps, own);
  if (row === null) return LOST;
  if (row.state === "visible") return { to: "visible" };
  if (row.state !== "committed") return LOST;
  const { request_id, epoch, slug } = own;
  const alive = await deps.ledger("heartbeat", { request_id, epoch, state: "committed" });
  if (alive.body.ok !== true) return LOST;
  if (await deps.onSite(slug).catch(() => false)) {
    if (!(await moveRow(deps, own, "committed", "visible"))) return LOST;
    await beside(deps, own, (fresh) => fresh.settle(own, row));
    return { to: "visible" };
  }
  await beside(deps, own, (fresh) => fresh.keep(own, row, pages));
  // A person looks at it now; the site's list closes the row by itself.
  if (row.stuck) return { to: "stuck" };

  if (pages) {
    let failedTwice = false;
    try {
      failedTwice = await pagesFailedTwice(deps, own, row);
    } catch {
      deps.log(`theme-route ${request_id}: pages.yml unreadable`);
    }
    if (failedTwice) return markStuck(deps, own, "committed", "pages_failed");
  }
  if (deps.now() - (row.moved_at ?? row.accepted_at) >= VISIBLE_LIMIT_MS)
    return markStuck(deps, own, "committed", "not_visible");
  return { to: "wait", for: "site" };
}

/** Starts pages.yml when no run has the commit, and once more after one failure or
 * after a green run that deployed nothing (a release skipped as stale is green). */
async function pagesFailedTwice(deps: SiteDeps, own: Own, row: RouteRowView): Promise<boolean> {
  const since = row.moved_at ?? row.accepted_at;
  const { commit } = row;
  const runs = [];
  for (const run of await deps.github.runs("pages.yml", since - BEFORE_ROW_MS)) {
    // Replaced by a newer push: that one has the commit too.
    if (run.conclusion === "cancelled") continue;
    if (commit ? await deps.github.contains(commit, run.head_sha) : run.created_at >= since)
      runs.push(run);
  }
  const [newest] = runs;
  const failures = runs.filter((r) => FAILED.includes(r.conclusion));
  if (newest === undefined) {
    if (deps.now() - since >= PAGES_MISSING_MS) await startPages(deps, own, row, "pages_start");
    return false;
  }
  if (!failures.includes(newest)) {
    // Running, or done and on its way to the site.
    if (
      newest.conclusion === "success" &&
      deps.now() - newest.updated_at > PAGES_GREEN_MS &&
      row.marks?.pages_rerun === undefined
    )
      await startPages(deps, own, row, "pages_rerun");
    return false;
  }
  if (failures.length >= 2) {
    // The caller marks the row next, and that tells the owner of both at once.
    await trip(deps, own, "pages_failed_twice", newest.id, { tell: false });
    return true;
  }
  await startPages(deps, own, row, "pages_rerun");
  return false;
}

async function startPages(
  deps: SiteDeps,
  own: Own,
  row: RouteRowView,
  mark: "pages_start" | "pages_rerun",
): Promise<void> {
  const seen = row.marks?.[mark] ?? null;
  // Started, and no run has come of it: the caller saw the list just now.
  if (seen !== null && deps.now() - seen < START_SETTLE_MS) return;
  const { request_id, epoch } = own;
  const r = await deps.ledger("mark", { request_id, epoch, state: "committed", mark, seen });
  if (r.body.changed !== true) return;
  const started = await deps.github.start("pages.yml", {});
  deps.log(`theme-route ${request_id}: ${mark} ${started ? "started" : "refused"}`);
}
