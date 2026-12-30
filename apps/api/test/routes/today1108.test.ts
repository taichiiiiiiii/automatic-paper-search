// #1108 PR 3: what a visitor's request does today, pinned end to end: the real
// POST handler over the real QuotaCounter class. Rows, write order, answers,
// GitHub bodies and the alarm are written out in full. This file imports only
// what develop had before the ledger, and passes there unchanged (the PRs link
// the runs), so it is the proof that neither the ledger nor the visitor's route
// (PR 6) changed any of it while `theme_route` means `github`.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  productionInflightBackend,
  productionQuotaBackend,
  QuotaCounter,
} from "../../src/durable/quota-object.js";
import { clearRunStatusCache } from "../../src/lib/run-status.js";
import { createThemeStatusHandler, createThemesPostHandler } from "../../src/routes/themes.js";
import type { Env } from "../../src/types.js";
import { FakeDoState, namespaceOf } from "../helpers/fakeDoState.js";

const ORIGIN = "https://site.test";
const T0 = Date.parse("2026-12-30T03:00:00Z");
const MIN = 60_000;
const UNREADABLE = "(unreadable)";
const ID = (n: number) => `theme-${String(n).repeat(8)}-1111-4111-8111-111111111111`;

/** Calls to the route ledger or the Workflow: none, ever, in this file. */
const asked: string[] = [];

function world(kv: Record<string, string> = {}) {
  const state = new FakeDoState();
  const counter = new QuotaCounter(state.asState(), {});
  const ns = namespaceOf(counter);
  const github: Array<{ url: string; method: string; body: string | null }> = [];
  const world = { dispatchStatus: 204, runs: [] as unknown[] };
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    if (url.startsWith("https://raw.githubusercontent.com")) return new Response("[]");
    github.push({ url, method: init?.method ?? "GET", body: (init?.body as string) ?? null });
    if (url.includes("/runs?")) return Response.json({ workflow_runs: world.runs });
    return new Response(null, { status: world.dispatchStatus });
  }) as unknown as typeof fetch;
  const logs: string[] = [];
  let n = 0;
  const deps = {
    fetch: fetchImpl,
    quota: () => productionQuotaBackend(ns),
    inflight: () => productionInflightBackend(ns),
    now: () => Date.now(),
    randomUUID: () => ID(++n).slice("theme-".length),
    log: (m: string) => logs.push(m),
  };
  const env = {
    GH_OWNER: "o",
    GH_REPO: "r",
    GH_WORKFLOW_FILE: "theme-on-demand.yml",
    GH_REF: "develop",
    GH_DISPATCH_PAT: "pat",
    DISPATCH_MODE: "live",
    QUOTA: ns,
    CONFIG_KV: {
      get: async (key: string) => {
        const value =
          { origin_allowlist: JSON.stringify([ORIGIN]), accepting: "true", ...kv }[key] ?? null;
        if (value === UNREADABLE) throw new Error("KV down");
        return value;
      },
    },
  } as unknown as Env;
  const post = createThemesPostHandler({
    ...deps,
    // #1108 PR 6: there to be used, and not used. The handler before it did not
    // have them.
    ...{
      themeRoute: () => async (op: string) => {
        asked.push(op);
        throw new Error("the ledger was asked");
      },
      visitorRoute: () => {
        asked.push("workflow");
        throw new Error("the Workflow was asked for");
      },
    },
  });
  const status = createThemeStatusHandler(deps);
  return {
    state,
    counter,
    github,
    logs,
    world,
    post: async (theme: string, ip = "203.0.113.5") => {
      const resp = await post(
        new Request("https://w.test/api/themes", {
          method: "POST",
          headers: { origin: ORIGIN, "content-type": "application/json", "cf-connecting-ip": ip },
          body: JSON.stringify({ theme }),
        }),
        env,
      );
      const headers: Record<string, string> = {};
      resp.headers.forEach((value, name) => {
        headers[name] = value;
      });
      return [resp.status, headers, await resp.text()];
    },
    status: async (id: string) => {
      const resp = await status(
        new Request(`https://w.test/api/themes/status?request_id=${id}`),
        env,
      );
      return [resp.status, await resp.text()];
    },
  };
}

const HEADERS = {
  "access-control-allow-origin": ORIGIN,
  "cache-control": "no-store",
  "content-type": "application/json; charset=utf-8",
  vary: "Origin",
};
const DISPATCH = (theme: string, id: string) => ({
  url: "https://api.github.com/repos/o/r/actions/workflows/theme-on-demand.yml/dispatches",
  method: "POST",
  body: JSON.stringify({ ref: "develop", inputs: { theme, request_id: id } }),
});

beforeEach(() => {
  asked.length = 0;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  clearRunStatusCache();
});
afterEach(() => {
  vi.useRealTimers();
  expect(asked).toEqual([]);
});

// Every value that means `github` (design 57 §19.9.2). What follows holds for
// each of them, on develop before the route was wired and after it.
const KEYS: Array<[string, Record<string, string>]> = [
  ["without the key", {}],
  ["with theme_route = github", { theme_route: '{"v":1,"mode":"github"}' }],
  ["with an unreadable key", { theme_route: UNREADABLE }],
  ["with text that is not JSON", { theme_route: "cloudflare" }],
  ["with an unknown mode", { theme_route: '{"v":1,"mode":"on"}' }],
  ["with an extra field", { theme_route: '{"v":1,"mode":"cloudflare","x":1}' }],
];

describe.each(KEYS)("today's visitor request (%s)", (_name, kv) => {
  it("a new theme: one row, one dispatch, one charge", async () => {
    const w = world(kv);
    expect(await w.post("Vision Transformer")).toEqual([
      200,
      HEADERS,
      `{"ok":true,"status":"queued","slug":"vision-transformer","request_id":"${ID(1)}"}`,
    ]);
    expect(w.github).toEqual([DISPATCH("Vision Transformer", ID(1))]);
    expect(w.state.dump()).toEqual({
      global: { count: 1, date: "2026-12-30" },
      "global-hour": { count: 1, hour: "2026-12-30T03" },
      "inflight:vision-transformer": { request_id: ID(1), expiresAt: T0 + 50 * MIN },
      "ip:203.0.113.5": { count: 1, expiresAt: T0 + 60 * MIN },
    });
    expect(w.state.log).toEqual([
      "put ip:203.0.113.5",
      "put global",
      "put global-hour",
      "put inflight:vision-transformer",
    ]);
    expect(w.state.alarmAt).toBe(T0 + 60 * MIN + 1_000);
    expect(w.logs).toEqual([]);
  });

  it("the same theme again: the first id, no write, no dispatch", async () => {
    const w = world(kv);
    await w.post("Vision Transformer");
    const before = w.state.dump();
    w.github.length = 0;
    w.state.log.length = 0;
    expect(await w.post("vision  transformer", "203.0.113.9")).toEqual([
      200,
      HEADERS,
      `{"ok":true,"status":"queued","slug":"vision-transformer","request_id":"${ID(1)}","deduplicated":true}`,
    ]);
    expect(w.github.map((c) => c.method)).toEqual(["GET"]); // the run lookup
    expect(w.state.log).toEqual([]);
    expect(w.state.dump()).toEqual(before);
  });

  it("a refused dispatch releases the row; the next request starts again", async () => {
    const w = world(kv);
    w.world.dispatchStatus = 500;
    expect(await w.post("Vision Transformer")).toEqual([
      502,
      HEADERS,
      '{"ok":false,"status":"error","message":"could not start the generation job; please retry shortly"}',
    ]);
    expect(Object.keys(w.state.dump())).toEqual(["global", "global-hour", "ip:203.0.113.5"]);
    expect(w.state.log.at(-1)).toBe("delete inflight:vision-transformer");
    w.world.dispatchStatus = 204;
    expect((await w.post("Vision Transformer"))[2]).toContain(ID(2));
  });

  it("a run that failed frees the theme; the status answer is the GitHub run", async () => {
    const w = world(kv);
    await w.post("Vision Transformer");
    w.world.runs = [
      {
        id: 7,
        display_title: `theme-on-demand / Vision Transformer / ${ID(1)}`,
        status: "completed",
        conclusion: "failure",
        html_url: "https://github.com/o/r/actions/runs/7",
        created_at: "2026-12-30T03:00:05Z",
        updated_at: "2026-12-30T03:05:00Z",
      },
    ];
    expect((await w.post("Vision Transformer"))[2]).toBe(
      `{"ok":true,"status":"queued","slug":"vision-transformer","request_id":"${ID(2)}"}`,
    );
    expect(w.state.dump()["inflight:vision-transformer"]).toEqual({
      request_id: ID(2),
      expiresAt: T0 + 50 * MIN,
    });
    const [status, body] = await w.status(ID(1));
    expect(status).toBe(200);
    expect(JSON.parse(body as string)).toMatchObject({
      ok: true,
      status: "run",
      run: { status: "completed", conclusion: "failure" },
    });
    expect(await w.status(ID(9))).toEqual([200, '{"ok":true,"status":"run","run":null}']);
  });

  it("a row past 50 minutes gives way, and the alarm clears what has expired", async () => {
    const w = world(kv);
    await w.post("Vision Transformer");
    vi.setSystemTime(T0 + 50 * MIN);
    w.state.log.length = 0;
    expect((await w.post("Vision Transformer"))[2]).toContain(ID(2));
    expect(w.state.dump()["inflight:vision-transformer"]).toEqual({
      request_id: ID(2),
      expiresAt: T0 + 100 * MIN,
    });
    expect(w.state.log.filter((entry) => entry.includes("inflight"))).toEqual([
      "put inflight:vision-transformer",
    ]);
    // A row nobody can read, as an old bug might leave: gone at the next sweep.
    w.state.map.set("inflight:broken", { request_id: "x" });
    vi.setSystemTime(T0 + 61 * MIN);
    w.state.alarmAt = null;
    await w.counter.alarm();
    expect(Object.keys(w.state.dump())).toEqual([
      "global",
      "global-hour",
      "inflight:vision-transformer",
    ]);
    expect(w.state.alarmAt).toBe(T0 + 100 * MIN + 1_000);
    vi.setSystemTime(T0 + 101 * MIN);
    w.state.alarmAt = null;
    await w.counter.alarm();
    expect(Object.keys(w.state.dump())).toEqual(["global", "global-hour"]);
    expect(w.state.alarmAt).toBeNull();
  });
});
