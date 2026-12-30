// #1108: the operator's check of GH_DISPATCH_PAT, by its route: it reads, and at
// most starts tests.yml on develop, once, when the body says so in so many words.

import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { checkPat } from "../../src/theme-route/pat-check.js";
import type { Env } from "../../src/types.js";

const sha = (c: string) => c.repeat(40);
const REPO = "https://api.github.com/repos/o/r";
const NOW = Date.parse("2027-02-01T09:00:00Z");
const RUN = {
  id: 7,
  display_title: "tests",
  head_sha: sha("a"),
  created_at: "2027-02-01T08:50:00Z",
  updated_at: "2027-02-01T08:55:00Z",
  status: "completed",
  conclusion: "success",
};
const runs = (file: string, page = "per_page=100&page=1") =>
  `/actions/workflows/${file}/runs?branch=develop&${page}`;

let answers: Record<string, unknown>;
let calls: { method: string; path: string; body: unknown }[];
let startAnswer: () => Response;
beforeEach(() => {
  calls = [];
  startAnswer = () => new Response(null, { status: 204 });
  answers = {
    [runs("tests.yml")]: { workflow_runs: [RUN] },
    [runs("tests.yml", "per_page=1")]: { workflow_runs: [RUN] },
    [runs("pages.yml")]: { workflow_runs: [] },
    [runs("theme-on-demand.yml")]: { workflow_runs: [] },
    "/actions/runs/7": RUN,
    "/actions/runs/7/jobs?per_page=100": { jobs: [] },
    "/git/ref/heads/develop": { object: { sha: sha("a") } },
    [`/git/commits/${sha("a")}`]: { tree: { sha: sha("c") }, parents: [{ sha: sha("b") }] },
    [`/git/trees/${sha("c")}?recursive=1`]: { tree: [], truncated: false },
    [`/compare/${sha("b")}...${sha("a")}`]: { status: "ahead" },
  };
});
const READS = [
  "runs_tests",
  "runs_pages",
  "runs_theme_on_demand",
  "run",
  "run_jobs",
  "develop",
  "commit",
  "tree",
  "compare",
];
const ALL_OK = Object.fromEntries(READS.map((r) => [r, "ok"]));
const START = [
  {
    method: "POST",
    path: "/actions/workflows/tests.yml/dispatches",
    body: { ref: "develop", inputs: {} },
  },
];
const writes = () => calls.filter((c) => c.method !== "GET");

async function check(body: unknown, over: { env?: object; token?: string; method?: string } = {}) {
  const app = createApp({
    fetch: (() => Promise.reject(new Error("not used"))) as unknown as typeof fetch,
    quota: () => {
      throw new Error("not used");
    },
    themeRoute: () => {
      throw new Error("the ledger is not used");
    },
    patCheck: (env, start) =>
      checkPat(
        env,
        async (url, init) => {
          expect(url.startsWith(REPO)).toBe(true);
          const path = url.slice(REPO.length);
          const method = init?.method ?? "GET";
          expect(JSON.stringify(init?.headers)).toContain("pat-x");
          calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : null });
          if (method !== "GET") return startAnswer();
          const answer = answers[path];
          if (typeof answer === "number") return Response.json({}, { status: answer });
          return answer ? Response.json(answer) : Response.json({}, { status: 404 });
        },
        start,
        () => NOW,
      ),
  });
  const method = over.method ?? "POST";
  const res = await app.request(
    "/api/theme-route/pat_check",
    {
      method,
      headers: { authorization: `Bearer ${over.token ?? "t"}`, "content-type": "application/json" },
      ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
    },
    {
      GH_OWNER: "o",
      GH_REPO: "r",
      GH_REF: "develop",
      GH_DISPATCH_PAT: "pat-x",
      DISPATCH_MODE: "live",
      PUBLISHER_TOKEN: "t",
      ...over.env,
    } as unknown as Env,
  );
  const text = await res.text();
  return { status: res.status, body: text.startsWith("{") ? JSON.parse(text) : text };
}

describe("without the flag", () => {
  it("reads everything the route reads, and only reads", async () => {
    expect(await check({})).toEqual({
      status: 200,
      body: { ok: true, reads: ALL_OK, tests: "not_asked" },
    });
    expect(calls.length).toBeGreaterThanOrEqual(READS.length);
    expect(writes()).toEqual([]);
  });
  it.each([
    [runs("tests.yml"), 403, { runs_tests: "github_403" }],
    [runs("pages.yml"), { workflow_runs: "x" }, { runs_pages: "unexpected" }],
    ["/actions/runs/7/jobs?per_page=100", 404, { run_jobs: "github_404" }],
    ["/actions/runs/7", 403, { run: "github_403", run_jobs: "not_reached" }],
    [
      "/git/ref/heads/develop",
      403,
      {
        develop: "github_403",
        commit: "not_reached",
        tree: "not_reached",
        compare: "not_reached",
      },
    ],
    [
      `/git/commits/${sha("a")}`,
      403,
      { commit: "github_403", tree: "not_reached", compare: "not_reached" },
    ],
    [
      `/git/trees/${sha("c")}?recursive=1`,
      { tree: [], truncated: true },
      { tree: "tree_incomplete" },
    ],
    [`/compare/${sha("b")}...${sha("a")}`, 403, { compare: "github_403" }],
    [`/compare/${sha("b")}...${sha("a")}`, { status: "diverged" }, { compare: "not_an_ancestor" }],
  ])(
    "%s does not work: named, 503, and nothing is started even with the flag",
    async (path, answer, bad) => {
      answers[path] = answer;
      const reads = { ...ALL_OK, ...bad };
      expect(await check({})).toEqual({
        status: 503,
        body: { ok: false, reads, tests: "not_asked" },
      });
      expect(await check({ start_tests: true })).toEqual({
        status: 503,
        body: { ok: false, reads, tests: "not_started" },
      });
      expect(writes()).toEqual([]);
    },
  );
});

describe("with the flag", () => {
  it("starts tests.yml on develop once, whatever GH_REF says", async () => {
    expect(await check({ start_tests: true }, { env: { GH_REF: "another" } })).toEqual({
      status: 200,
      body: { ok: true, reads: ALL_OK, tests: "started" },
    });
    expect(writes()).toEqual(START);
  });
  it.each([
    ["refused", () => new Response("{}", { status: 403 })],
    [
      "lost",
      () => {
        throw new Error("connection lost");
      },
    ],
  ])("a start that was %s is not repeated", async (_name, answer) => {
    startAnswer = answer;
    expect(await check({ start_tests: true })).toMatchObject({
      status: 503,
      body: { ok: false, tests: "not_started" },
    });
    expect(writes()).toEqual(START);
  });
  it("not while a run is going on: a manual start would cancel another", async () => {
    answers[runs("tests.yml")] = { workflow_runs: [{ ...RUN, status: "in_progress" }] };
    expect(await check({ start_tests: true })).toMatchObject({
      status: 503,
      body: { ok: false, tests: "already_running" },
    });
    expect(writes()).toEqual([]);
  });
  it("not in dry-run mode", async () => {
    expect(await check({ start_tests: true }, { env: { DISPATCH_MODE: "dry-run" } })).toMatchObject(
      { status: 503, body: { tests: "dispatch_off" } },
    );
    expect(writes()).toEqual([]);
  });
});

describe("the gate", () => {
  it.each([
    { start_tests: false },
    { start_tests: "true" },
    { start_tests: 1 },
    { start_tests: true, workflow: "pages.yml" },
    { start_tests: true, ref: "x" },
    { workflow: "pages.yml" },
    [],
  ])("%j is refused before any call", async (body) => {
    expect(await check(body)).toEqual({ status: 400, body: { ok: false, error: "invalid_body" } });
    expect(calls).toEqual([]);
  });
  it("the operator's token; POST only; no route without the secret", async () => {
    expect((await check({}, { token: "x" })).status).toBe(401);
    expect(await check({}, { method: "GET" })).toEqual({ status: 404, body: "Not Found" });
    for (const PUBLISHER_TOKEN of [undefined, ""])
      expect(await check({}, { env: { PUBLISHER_TOKEN } })).toEqual({
        status: 404,
        body: "Not Found",
      });
    expect(calls).toEqual([]);
  });
  it("no PAT: every read says so, nothing is sent", async () => {
    const { status, body } = await check({ start_tests: true }, { env: { GH_DISPATCH_PAT: "" } });
    expect([status, body.tests]).toEqual([503, "not_started"]);
    expect(calls).toEqual([]);
  });
});
