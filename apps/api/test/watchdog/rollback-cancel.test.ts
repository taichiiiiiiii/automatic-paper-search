// #791 (design 57 §9.3, #782 S5): the watchdog does not report a run that
// pages-rollback.yml's cancel job cancelled on purpose (recorded in its
// `pages-rollback-cancelled run_ids=…` annotation), unless a job had already
// failed before the cancel. Mocked fetch only; no network.

import { describe, expect, it } from "vitest";
import type { Env } from "../../src/types.js";
import {
  checkWorkflows,
  isCancelledByRollback,
  parseRollbackCancelNotice,
  ROLLBACK_CANCEL_JOB_NAME,
  ROLLBACK_CANCEL_NOTICE_PREFIX,
} from "../../src/watchdog/checks.js";

const PAT = "github_pat_SECRET123";
const API = "https://api.github.com/repos/o/r";

function makeEnv(): Env {
  return {
    GH_OWNER: "o",
    GH_REPO: "r",
    GH_WORKFLOW_FILE: "theme-on-demand.yml",
    GH_REF: "develop",
    DISPATCH_MODE: "live",
    GH_DISPATCH_PAT: PAT,
  } as unknown as Env;
}

interface Run {
  id: number;
  status: string;
  conclusion: string | null;
  created_at: string;
  updated_at: string;
  html_url?: string;
}

interface World {
  /** workflow file → latest runs (newest first). */
  latest: Record<string, Run[]>;
  /** pages-rollback.yml runs (or an HTTP status). */
  rollbacks?: Array<{ id: number; created_at: string }> | number;
  /** run id → jobs (or an HTTP status). */
  jobs?: Record<
    number,
    Array<{ name: string; conclusion: string | null; check_run_url?: string }> | number
  >;
  /** check-run id → annotations (or an HTTP status). */
  annotations?: Record<number, Array<{ message: string }> | number>;
}

function fakeFetch(world: World) {
  const calls: string[] = [];
  const fn = async (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input);
    calls.push(url);
    let m = url.match(/\/actions\/workflows\/pages-rollback\.yml\/runs\?/);
    if (m) {
      if (typeof world.rollbacks === "number")
        return new Response("x", { status: world.rollbacks });
      return Response.json({ workflow_runs: world.rollbacks ?? [] });
    }
    m = url.match(/\/actions\/workflows\/([^/]+)\/runs\?/);
    if (m) return Response.json({ workflow_runs: world.latest[m[1]!] ?? [] });
    m = url.match(/\/actions\/runs\/(\d+)\/jobs\?/);
    if (m) {
      const j = world.jobs?.[Number(m[1])];
      if (typeof j === "number") return new Response("x", { status: j });
      return Response.json({ jobs: j ?? [] });
    }
    m = url.match(/\/check-runs\/(\d+)\/annotations\?/);
    if (m) {
      const a = world.annotations?.[Number(m[1])];
      if (typeof a === "number") return new Response("x", { status: a });
      return Response.json(a ?? []);
    }
    return new Response("unexpected", { status: 599 });
  };
  return { fn, calls };
}

const CANCELLED: Run = {
  id: 500,
  status: "completed",
  conclusion: "cancelled",
  created_at: "2026-12-24T01:00:00Z",
  updated_at: "2026-12-24T01:04:00Z",
  html_url: "https://github.com/o/r/actions/runs/500",
};

const cancelJob = (checkRun: number) => ({
  name: ROLLBACK_CANCEL_JOB_NAME,
  conclusion: "success",
  check_run_url: `${API.replace("/repos/o/r", "/repos/o/r")}/check-runs/${checkRun}`,
});

function intentional(over: Partial<World> = {}): World {
  return {
    latest: { "pages.yml": [CANCELLED] },
    rollbacks: [{ id: 900, created_at: "2026-12-24T01:02:00Z" }],
    jobs: {
      900: [{ name: "validate_target", conclusion: "success" }, cancelJob(77)],
      500: [{ name: "release / fast-publish", conclusion: "cancelled" }],
    },
    annotations: { 77: [{ message: `${ROLLBACK_CANCEL_NOTICE_PREFIX} run_ids=499,500` }] },
    ...over,
  };
}

describe("#791: a rollback's intentional cancel is not a watchdog failure", () => {
  it("the cancelled latest pages.yml run listed by the rollback's cancel job is not reported", async () => {
    const { fn, calls } = fakeFetch(intentional());
    const r = await checkWorkflows(fn, makeEnv(), ["pages.yml"]);
    expect(r.problems).toEqual([]);
    // It looked the record up on the rollback workflow and the cancel job's annotations.
    expect(
      calls.some((u) =>
        u.includes(
          "/actions/workflows/pages-rollback.yml/runs?branch=develop&event=workflow_dispatch",
        ),
      ),
    ).toBe(true);
    expect(calls.some((u) => u.endsWith("/check-runs/77/annotations?per_page=100"))).toBe(true);
  });

  it("the same for regen-themes.yml and theme-feeds.yml", async () => {
    for (const wf of ["regen-themes.yml", "theme-feeds.yml"]) {
      const { fn } = fakeFetch(intentional({ latest: { [wf]: [CANCELLED] } }));
      expect((await checkWorkflows(fn, makeEnv(), [wf])).problems, wf).toEqual([]);
    }
  });

  it("a cancel NOT recorded by any rollback is still reported", async () => {
    const { fn } = fakeFetch(
      intentional({
        annotations: { 77: [{ message: `${ROLLBACK_CANCEL_NOTICE_PREFIX} run_ids=5000,50` }] },
      }),
    );
    const r = await checkWorkflows(fn, makeEnv(), ["pages.yml"]);
    expect(r.problems.map((p) => p.key)).toEqual(["workflow:pages.yml:500"]);
    expect(r.problems[0]!.message).toContain("cancelled");
  });

  it("an annotation of another shape (prefix inside a longer message, other job) does not count", async () => {
    for (const world of [
      intentional({
        annotations: { 77: [{ message: `x ${ROLLBACK_CANCEL_NOTICE_PREFIX} run_ids=500` }] },
      }),
      intentional({
        annotations: { 77: [{ message: `${ROLLBACK_CANCEL_NOTICE_PREFIX} run_ids=500 and more` }] },
      }),
      intentional({
        jobs: {
          900: [
            {
              name: "apply / rollback",
              conclusion: "success",
              check_run_url: `${API}/check-runs/77`,
            },
          ],
          500: [],
        },
      }),
    ]) {
      const { fn } = fakeFetch(world);
      expect(
        (await checkWorkflows(fn, makeEnv(), ["pages.yml"])).problems.map((p) => p.key),
      ).toEqual(["workflow:pages.yml:500"]);
    }
  });

  it("a rollback created after the run had already ended (or long before it) is not considered", async () => {
    for (const created_at of ["2026-12-24T01:05:00Z", "2026-12-23T23:30:00Z"]) {
      const { fn, calls } = fakeFetch(intentional({ rollbacks: [{ id: 900, created_at }] }));
      const r = await checkWorkflows(fn, makeEnv(), ["pages.yml"]);
      expect(
        r.problems.map((p) => p.key),
        created_at,
      ).toEqual(["workflow:pages.yml:500"]);
      expect(calls.some((u) => u.includes("/actions/runs/900/jobs"))).toBe(false);
    }
  });

  it("a foreign check_run_url is never fetched (the PAT stays on the repo's API); the cancel stays reported", async () => {
    const { fn, calls } = fakeFetch(
      intentional({
        jobs: {
          900: [
            {
              name: ROLLBACK_CANCEL_JOB_NAME,
              conclusion: "success",
              check_run_url: "https://api.github.com/repos/evil/r/check-runs/77",
            },
          ],
          500: [],
        },
      }),
    );
    const r = await checkWorkflows(fn, makeEnv(), ["pages.yml"]);
    expect(r.problems.map((p) => p.key)).toEqual(["workflow:pages.yml:500"]);
    expect(r.problems[0]!.message).toContain("確かめられなかった");
    expect(calls.some((u) => u.includes("evil"))).toBe(false);
  });

  it("unreadable rollback list / jobs / annotations keep the problem, marked as unverified", async () => {
    for (const world of [
      intentional({ rollbacks: 500 }),
      intentional({ jobs: { 900: 502, 500: [] } }),
      intentional({ annotations: { 77: 403 } }),
    ]) {
      const { fn } = fakeFetch(world);
      const r = await checkWorkflows(fn, makeEnv(), ["pages.yml"]);
      expect(r.problems.map((p) => p.key)).toEqual(["workflow:pages.yml:500"]);
      expect(r.problems[0]!.message).toContain("確かめられなかった");
    }
  });

  it("S5: a job that failed BEFORE the cancel (regen verdict) is still reported", async () => {
    const { fn } = fakeFetch(
      intentional({
        latest: { "regen-themes.yml": [CANCELLED] },
        jobs: {
          900: [cancelJob(77)],
          500: [
            { name: "generate", conclusion: "success" },
            { name: "promote", conclusion: "success" },
            { name: "verdict", conclusion: "failure" },
            { name: "release / fast-publish", conclusion: "cancelled" },
            { name: "prod-e2e", conclusion: "cancelled" },
          ],
        },
      }),
    );
    const r = await checkWorkflows(fn, makeEnv(), ["regen-themes.yml"]);
    expect(r.problems.map((p) => p.key)).toEqual(["workflow:regen-themes.yml:500"]);
    expect(r.problems[0]!.message).toContain("verdict: failure");
    expect(r.problems[0]!.message).toContain("ロールバックのために取り消した");
  });

  it("S5: the cancelled run's own jobs unreadable → reported", async () => {
    const { fn } = fakeFetch(intentional({ jobs: { 900: [cancelJob(77)], 500: 500 } }));
    const r = await checkWorkflows(fn, makeEnv(), ["pages.yml"]);
    expect(r.problems.map((p) => p.key)).toEqual(["workflow:pages.yml:500"]);
    expect(r.problems[0]!.message).toContain("結果を読めない");
  });

  it("theme-on-demand (never cancelled by a rollback) and non-cancel failures never look the record up", async () => {
    const { fn, calls } = fakeFetch(
      intentional({
        latest: {
          "theme-on-demand.yml": [CANCELLED],
          "pages.yml": [{ ...CANCELLED, id: 501, conclusion: "failure" }],
        },
        annotations: { 77: [{ message: `${ROLLBACK_CANCEL_NOTICE_PREFIX} run_ids=500,501` }] },
      }),
    );
    const r = await checkWorkflows(fn, makeEnv(), ["theme-on-demand.yml", "pages.yml"]);
    expect(r.problems.map((p) => p.key)).toEqual([
      "workflow:theme-on-demand.yml:500",
      "workflow:pages.yml:501",
    ]);
    expect(calls.some((u) => u.includes("pages-rollback.yml"))).toBe(false);
  });
});

describe("#791: parseRollbackCancelNotice / isCancelledByRollback", () => {
  it("parses exactly `<prefix> run_ids=<digits>[,<digits>…]`", () => {
    expect(parseRollbackCancelNotice(`${ROLLBACK_CANCEL_NOTICE_PREFIX} run_ids=1,22,333`)).toEqual([
      1, 22, 333,
    ]);
    expect(parseRollbackCancelNotice(`${ROLLBACK_CANCEL_NOTICE_PREFIX} run_ids=7\n`)).toEqual([7]);
    for (const bad of [
      `${ROLLBACK_CANCEL_NOTICE_PREFIX} run_ids=`,
      `${ROLLBACK_CANCEL_NOTICE_PREFIX} run_ids=1,`,
      `${ROLLBACK_CANCEL_NOTICE_PREFIX} run_ids=1;2`,
      `${ROLLBACK_CANCEL_NOTICE_PREFIX}x run_ids=1`,
      `pages-rollback-cancelledrun_ids=1`,
      "run_ids=1",
      42,
      null,
    ]) {
      expect(parseRollbackCancelNotice(bad), String(bad)).toBeNull();
    }
  });

  it("a run without timestamps or id is never treated as an intentional cancel", async () => {
    const { fn, calls } = fakeFetch(intentional());
    expect(
      await isCancelledByRollback(fn, makeEnv(), { ...CANCELLED, updated_at: undefined }),
    ).toBe(false);
    expect(await isCancelledByRollback(fn, makeEnv(), { ...CANCELLED, id: undefined })).toBe(false);
    expect(calls).toEqual([]);
  });

  it("finds the record on an earlier rollback when a later one did not list the run", async () => {
    const { fn } = fakeFetch(
      intentional({
        rollbacks: [
          { id: 901, created_at: "2026-12-24T01:03:00Z" },
          { id: 900, created_at: "2026-12-24T01:02:00Z" },
        ],
        jobs: { 901: [cancelJob(78)], 900: [cancelJob(77)], 500: [] },
        annotations: {
          78: [{ message: `${ROLLBACK_CANCEL_NOTICE_PREFIX} run_ids=1` }],
          77: [{ message: `${ROLLBACK_CANCEL_NOTICE_PREFIX} run_ids=500` }],
        },
      }),
    );
    expect(await isCancelledByRollback(fn, makeEnv(), CANCELLED)).toBe(true);
  });
});
