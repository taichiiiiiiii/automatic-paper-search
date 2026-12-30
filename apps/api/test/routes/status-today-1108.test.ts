// #1108 PR 4: what GET /api/themes/status answers today, written out in full,
// for a request the ledger has nothing to say about. This file imports only
// what develop had before the status route read the ledger, and it passes
// there unchanged (the PR links the run): `themeRoute` is then simply ignored.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  productionInflightBackend,
  productionThemeRouteBackend,
  QuotaCounter,
} from "../../src/durable/quota-object.js";
import { clearRunStatusCache } from "../../src/lib/run-status.js";
import { createThemeStatusHandler } from "../../src/routes/themes.js";
import type { Env } from "../../src/types.js";
import { FakeDoState, namespaceOf } from "../helpers/fakeDoState.js";

const ORIGIN = "https://site.test";
const T0 = Date.parse("2026-12-30T03:00:00Z");
const ID = "theme-11111111-1111-4111-8111-111111111111";
const OTHER = "theme-22222222-2222-4222-8222-222222222222";
const RUNS_URL =
  "https://api.github.com/repos/o/r/actions/workflows/theme-on-demand.yml/runs?event=workflow_dispatch&per_page=30";
const JOBS_URL = "https://api.github.com/repos/o/r/actions/runs/7/jobs?per_page=30";
const HEADERS = {
  "access-control-allow-origin": ORIGIN,
  "cache-control": "no-store",
  "content-type": "application/json; charset=utf-8",
  vary: "Origin",
};

type Backend = ReturnType<typeof productionThemeRouteBackend>;
const answers = (status: number, body: unknown) =>
  (async () => ({ status, body })) as unknown as Backend;

/** Every way the ledger can have nothing to say. */
const LEDGERS: Array<[string, (ns: DurableObjectNamespace) => (env: Env) => Backend]> = [
  ["a row of today's claim (no index)", (ns) => () => productionThemeRouteBackend(ns)],
  [
    "an indexed `github` row",
    (ns) => () => async (op, body) => {
      const setting = { v: 1, mode: "github" };
      const real = productionThemeRouteBackend(ns);
      await real("take", { slug: "gamma", theme: "Gamma", request_id: ID, setting });
      return real(op, body);
    },
  ],
  [
    "a binding that is missing",
    () => () => {
      throw new TypeError("QUOTA missing");
    },
  ],
  ["an error", () => () => () => Promise.reject(new Error("reset"))],
  ["no answer at all", () => () => () => new Promise(() => {})],
  ["a 500", () => () => answers(500, { ok: false })],
  [
    "a 500 that names the row",
    () => () => answers(500, { row: { request_id: ID, state: "visible" } }),
  ],
  ["another shape", () => () => answers(200, { ok: true })],
  ["a null body", () => () => answers(200, null)],
  [
    "another request's row",
    () => () => answers(200, { row: { request_id: OTHER, state: "visible" } }),
  ],
  ["an unknown state", () => () => answers(200, { row: { request_id: ID, state: "new_state" } })],
  ["a malformed row", () => () => answers(200, { row: { request_id: ID, state: null } })],
];

const run = (over: Record<string, unknown>) => ({
  id: 7,
  display_title: `theme-on-demand / Vision Transformer / ${ID}`,
  status: "completed",
  conclusion: "failure",
  html_url: "https://github.com/o/r/actions/runs/7",
  created_at: "2026-12-30T03:00:05Z",
  run_started_at: "2026-12-30T03:00:06Z",
  updated_at: "2026-12-30T03:05:00Z",
  head_sha: "secret",
  ...over,
});
const text = (conclusion: string, status: string, stage = "") =>
  `{"ok":true,"status":"run","run":{"id":7,"status":"${status}","conclusion":${conclusion},"html_url":"https://github.com/o/r/actions/runs/7","created_at":"2026-12-30T03:00:05Z","run_started_at":"2026-12-30T03:00:06Z","display_title":"theme-on-demand / Vision Transformer / ${ID}"${stage}}}`;

const GITHUB: Array<[string, unknown[] | "down", number, string, string[]]> = [
  ["failed", [run({})], 200, text('"failure"', "completed"), [RUNS_URL]],
  ["succeeded", [run({ conclusion: "success" })], 200, text('"success"', "completed"), [RUNS_URL]],
  [
    "running",
    [run({ status: "in_progress", conclusion: null })],
    200,
    text("null", "in_progress", ',"stage":"generate"'),
    [RUNS_URL, JOBS_URL],
  ],
  ["not found", [], 200, '{"ok":true,"status":"run","run":null}', [RUNS_URL]],
  [
    "unreachable",
    "down",
    503,
    '{"ok":false,"status":"error","message":"workflow status is temporarily unavailable; completion continues through the public manifest"}',
    [RUNS_URL],
  ],
];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  clearRunStatusCache();
});
afterEach(() => vi.useRealTimers());

describe.each(LEDGERS)("today's status answer: %s", (_name, ledger) => {
  it.each(GITHUB)("the GitHub run %s", async (_run, runs, status, body, calls) => {
    const ns = namespaceOf(new QuotaCounter(new FakeDoState().asState(), {}));
    await productionInflightBackend(ns).claim("vision-transformer", ID);
    const urls: string[] = [];
    const deps = {
      fetch: (async (url: string) => {
        urls.push(url);
        if (runs === "down") return new Response("nope", { status: 500 });
        if (url.includes("/jobs")) {
          return Response.json({ jobs: [{ name: "generate", status: "in_progress" }] });
        }
        return Response.json({ workflow_runs: runs });
      }) as unknown as typeof fetch,
      themeRoute: ledger(ns),
    };
    const env = {
      GH_OWNER: "o",
      GH_REPO: "r",
      GH_WORKFLOW_FILE: "theme-on-demand.yml",
      GH_REF: "develop",
      GH_DISPATCH_PAT: "pat",
      CONFIG_KV: {
        get: async (key: string) => (key === "origin_allowlist" ? JSON.stringify([ORIGIN]) : null),
      },
    } as unknown as Env;
    const response = await createThemeStatusHandler(deps)(
      new Request(`https://w.test/api/themes/status?request_id=${ID}`, {
        headers: { origin: ORIGIN },
      }),
      env,
    );
    const headers: Record<string, string> = {};
    response.headers.forEach((value, name) => {
      headers[name] = value;
    });
    expect([response.status, headers, await response.text()]).toEqual([status, HEADERS, body]);
    expect(urls).toEqual(calls);
  });
});
