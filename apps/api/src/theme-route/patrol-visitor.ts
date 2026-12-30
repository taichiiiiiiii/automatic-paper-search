// #1108 (design 57 §19.9.3, §19.9.8, §19.9.13): the patrol for visitors' rows.
//
//  - An open row silent for 10 minutes is taken over: the epoch goes up, the
//    instance is terminated. From then on the row is the patrol's (`epoch` > 1),
//    and every round does one pass, with the functions the Workflow uses.
//  - Before `applying`: stop the pair, hand over. `applying`: one run of the
//    publish job. `committed`: one look at the site and at pages.yml.
//  - `github:sent`: when the GitHub run has ended, the row says where the theme
//    is. A green run is "on develop" at most, never "on the site".
//  - `visible` without the follow-ups (`after`): the owner is told. With them, but
//    no result of the full tests (`tests`), which the Workflow waits for: one look.
//
// A stuck row is looked at too: it goes on by itself when the cause is gone.

import { HEARTBEAT_STALE_MS } from "../lib/route-ledger.js";
import { tellTestsUnknown, testsSettled } from "./after.js";
import { findBuilds } from "./github.js";
import { handOff, markRow, markStuck, moveRow, type Own, type Pass } from "./handoff.js";
import { type RoutedRunsService, stopPair } from "./pair.js";
import { type PublishDeps, publishOnce } from "./publish.js";
import { type SiteDeps, watchSite } from "./site.js";

export interface VisitorPatrolDeps extends PublishDeps, SiteDeps {
  runs: RoutedRunsService;
  /** True when the instance is known not to run any more. */
  terminate: (id: string) => Promise<boolean>;
  alert: (summary: string) => Promise<boolean>;
}
export interface VisitorRow {
  request_id: string;
  slug: string;
  state: string;
  epoch: number;
  heartbeat_at: number;
  accepted_at: number;
  moved_at?: number;
  expiresAt?: number;
  rehearsal?: true;
  published_by?: "self" | "other";
  commit?: string;
  marks?: { after?: number; tests?: number };
}

/** An open row whose Containers can not be stopped for this long is stuck. */
export const GIVE_UP_MS = 60 * 60_000;
/** GitHub's lists, and develop's, may be this much behind a run's end. */
export const RUN_LAG_MS = 6 * 60_000;
/** No run by then: the start never happened. */
export const RUN_MISSING_MS = 20 * 60_000;
/** The Workflow starts the follow-ups within seconds. */
const AFTER_MS = 10 * 60_000;
/** Its last look at the tests is over by then; the row is kept for 50 minutes. */
export const TESTS_LATE_MS = 41 * 60_000;

/** What was done, for the log; null = nothing. */
export async function patrolVisitor(
  deps: VisitorPatrolDeps,
  row: VisitorRow,
  now: number,
): Promise<string | null> {
  if (row.expiresAt === undefined) return openRow(deps, row, now);
  if (row.expiresAt <= now) return null;
  if (row.state === "github:sent") return sentRow(deps, row, now);
  if (row.state === "visible") return visibleRow(deps, row, now);
  return null;
}

async function openRow(
  deps: VisitorPatrolDeps,
  row: VisitorRow,
  now: number,
): Promise<string | null> {
  const { request_id, slug, state } = row;
  let { epoch } = row;
  const seen = { request_id, epoch, state };
  if (epoch === 1 && now - row.heartbeat_at < HEARTBEAT_STALE_MS) return null;
  const mine = await deps.ledger(epoch === 1 ? "takeover" : "heartbeat", {
    ...seen,
    heartbeat_at: row.heartbeat_at,
  });
  // The Workflow moved on, or another patrol was first.
  if (mine.body.ok !== true) return `not taken (${mine.body.error})`;
  if (epoch === 1) epoch = mine.body.epoch as number;
  const own: Own = { request_id, slug, epoch, theme: String(mine.body.theme) };

  const ended = await deps.terminate(request_id);
  let pass: Pass;
  if (state === "committed") pass = await watchSite(deps, own);
  else if (state === "applying") {
    // With the old epoch a late instance can only repeat the same publish.
    await stopPair(deps.runs, request_id);
    pass = await publishOnce(deps, own);
  } else {
    // `accepted`: nothing was started yet, and the old epoch starts nothing.
    if (state === "building" || state === "verified") {
      const settled = ended && (await stopPair(deps.runs, request_id));
      if (!settled) {
        if (now - row.accepted_at < GIVE_UP_MS) return "not stopped yet";
        await markStuck(deps, own, state, ended ? "slots_not_stopped" : "not_terminated");
        return "stuck";
      }
    }
    pass = await handOff(deps, own, { reason: "workflow_lost", detail: `silent_in_${state}` });
  }
  return `${state}: ${pass.to}`;
}

async function sentRow(
  deps: VisitorPatrolDeps,
  row: VisitorRow,
  now: number,
): Promise<string | null> {
  const { request_id, slug, epoch, state } = row;
  const own: Own = { request_id, slug, epoch, theme: "" };
  const builds = await findBuilds(deps.github, request_id, row.accepted_at);
  if (builds.some((r) => r.conclusion === null)) return null;
  const [newest] = builds;
  if (
    newest === undefined
      ? now - (row.moved_at ?? row.accepted_at) < RUN_MISSING_MS
      : // cpu-retry starts a second run after the first has failed.
        now - newest.updated_at < RUN_LAG_MS
  )
    return null;
  const { tip, problem } = await deps.github.look(slug);
  const move = async (to: string, fields: Record<string, unknown> = {}) =>
    (await moveRow(deps, own, state, to, fields)) ? `${state}: ${to}` : "not taken";
  if (problem === null) {
    return move("failed", {
      reason:
        newest === undefined
          ? "run_missing"
          : newest.conclusion === "success"
            ? "run_wrote_nothing"
            : "run_failed",
    });
  }
  if (problem.code === "theme_alias_published") return move("alias", { alias_of: problem.detail });
  if (problem.code === "theme_suppressed") return move("suppressed");
  if (await deps.onSite(slug).catch(() => false)) return move("visible");
  return move("committed", { by: "other", commit: tip });
}

async function visibleRow(
  deps: VisitorPatrolDeps,
  row: VisitorRow,
  now: number,
): Promise<string | null> {
  if (row.published_by !== "self" || row.marks?.tests !== undefined) return null;
  const age = now - (row.moved_at ?? now);
  if (row.marks?.after !== undefined) {
    if (age < TESTS_LATE_MS || row.commit === undefined) return null;
    const own: Own = { request_id: row.request_id, slug: row.slug, epoch: row.epoch, theme: "" };
    if (await testsSettled(deps, own, row.commit, row.accepted_at)) return "tests: seen late";
    await tellTestsUnknown(deps, own);
    return "tests: not known, told";
  }
  if (age < AFTER_MS) return null;
  // The theme is public by now, so its slug may be named.
  const sent = await deps.alert(
    `- 【運用】Cloudflare の経路で公開したテーマ \`${row.slug}\` の、公開後の作業（追いかけの作り直しと \`tests.yml\`）が始まった記録がありません。手で起こしてください（runbook）。`,
  );
  if (!sent) return "follow-up alert not started, next round";
  // `tests` first: with `after` alone the tests nobody started would be told again.
  await markRow(deps, row, row.state, "tests");
  await markRow(deps, row, row.state, "after");
  return "follow-ups missing, told";
}
