// #1108: the operator's look at GH_DISPATCH_PAT before a canary: can it read what
// the route reads (run lists, a run and its jobs, develop, commits, trees, compare),
// and, only when asked, can it start a workflow. Reads only, but for that one start.
//
// The start is always `tests.yml` on `develop`, without inputs: both names are
// written here and nothing of the request reaches them. "Actions: write" is one
// permission for the whole repository, so this start also stands for the route's
// other three workflows. A manual run cancels the one before it (tests.yml
// `concurrency`), so nothing is started while a run is going on.

import type { FetchLike } from "../publisher/github-app.js";
import type { Env } from "../types.js";
import { dispatchWorkflowFile } from "../watchdog/scheduled.js";
import { gitHubHands, patReader, readCode, Unreadable } from "./github.js";
import { blobsOf } from "./release.js";

const START = { file: "tests.yml", ref: "develop" } as const;
const RUNNING_WINDOW_MS = 60 * 60_000;

export interface PatCheck {
  ok: boolean;
  /** Per read: `ok`, or a code (`github_403`, `github_0` = no answer). */
  reads: Record<string, string>;
  tests: "not_asked" | "started" | "not_started" | "already_running" | "dispatch_off";
}

export async function checkPat(
  env: Pick<Env, "GH_OWNER" | "GH_REPO" | "GH_REF" | "GH_DISPATCH_PAT" | "DISPATCH_MODE">,
  fetchImpl: FetchLike,
  startTests: boolean,
  now: () => number,
): Promise<PatCheck> {
  const reads: Record<string, string> = {};
  /** null = not read; what depends on it then says so too. */
  const read = async <T>(name: string, get: () => Promise<T>): Promise<T | null> => {
    try {
      const value = await get();
      reads[name] = "ok";
      return value;
    } catch (error) {
      reads[name] = readCode(error);
      return null;
    }
  };
  const need = <T>(value: T | null | undefined): T => {
    if (value === null || value === undefined) throw new Unreadable("not_reached");
    return value;
  };
  const api = async (path: string) =>
    (await patReader(env, fetchImpl).get(path)).body as Record<string, unknown>;
  const hands = gitHubHands(env, null, fetchImpl, now);

  const lately = await read("runs_tests", () => hands.runs(START.file, now() - RUNNING_WINDOW_MS));
  await read("runs_pages", () => hands.runs("pages.yml", now()));
  await read("runs_theme_on_demand", () => hands.runs("theme-on-demand.yml", now()));
  const run = await read("run", async () => {
    const { workflow_runs: list } = await api(
      `/actions/workflows/${START.file}/runs?branch=${START.ref}&per_page=1`,
    );
    const id = (list as { id?: unknown }[] | undefined)?.[0]?.id;
    if (typeof id !== "number") throw new Unreadable("no_run");
    await api(`/actions/runs/${id}`);
    return id;
  });
  await read("run_jobs", async () => {
    const { jobs } = await api(`/actions/runs/${need(run)}/jobs?per_page=100`);
    if (!Array.isArray(jobs)) throw new Unreadable("no_jobs");
  });
  const tip = await read("develop", async () =>
    need(await patReader(env, fetchImpl).branchTip(START.ref)),
  );
  const commit = await read("commit", () => patReader(env, fetchImpl).commit(need(tip)));
  await read("tree", () => blobsOf(api, need(commit).tree));
  await read("compare", async () => {
    if (!(await hands.contains(need(commit?.parents[0]), need(tip))))
      throw new Unreadable("not_an_ancestor");
  });

  const ok = Object.values(reads).every((r) => r === "ok");
  if (!startTests) return { ok, reads, tests: "not_asked" };
  if (env.DISPATCH_MODE !== "live") return { ok: false, reads, tests: "dispatch_off" };
  if (!ok || lately === null) return { ok: false, reads, tests: "not_started" };
  if (lately.some((r) => r.conclusion === null))
    return { ok: false, reads, tests: "already_running" };
  // Once: no repeat when the answer is lost. `not_started` then means "look at Actions".
  const started = await dispatchWorkflowFile(
    fetchImpl as typeof fetch,
    { ...env, GH_REF: START.ref },
    START.file,
    {},
  );
  return { ok: started.ok, reads, tests: started.ok ? "started" : "not_started" };
}
