// #1108 (design 57 §19.9.12): the operator's routes over the real app and the
// real QuotaCounter class, and what /api/health shows of the route.

import { describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/app.js";
import {
  productionInflightBackend,
  productionThemeRouteBackend,
  QuotaCounter,
} from "../../src/durable/quota-object.js";
import { ROUTE_OPS } from "../../src/lib/route-ledger.js";
import { OPERATOR_ROUTE_OPS } from "../../src/routes/theme-route.js";
import type { Env } from "../../src/types.js";
import { checkHealth } from "../../src/watchdog/checks.js";
import { FakeDoState, namespaceOf } from "../helpers/fakeDoState.js";

const TOKEN = "operator-token";
const ID = "theme-11111111-1111-4111-8111-111111111111";

function world(over: { env?: Partial<Env>; kv?: Record<string, string>; ns?: unknown } = {}) {
  const state = new FakeDoState();
  const ns = (over.ns ?? namespaceOf(new QuotaCounter(state.asState(), {}))) as never;
  const app = createApp({
    fetch: (async () => new Response("[]")) as unknown as typeof fetch,
    quota: () => ({
      consume: async () => ({ allowed: true }) as const,
      refund: async () => undefined,
    }),
    inflight: () => productionInflightBackend(ns),
    themeRoute: () => productionThemeRouteBackend(ns),
  });
  const env = {
    GH_OWNER: "o",
    GH_REPO: "r",
    GH_WORKFLOW_FILE: "wf.yml",
    GH_REF: "develop",
    DISPATCH_MODE: "live",
    GH_DISPATCH_PAT: "pat",
    PUBLISHER_TOKEN: TOKEN,
    CONFIG_KV: { get: async (key: string) => ({ accepting: "true", ...over.kv })[key] ?? null },
    ...over.env,
  } as unknown as Env;
  const call = async (method: string, op: string, body?: unknown, token: string | null = TOKEN) => {
    const resp = await app.request(
      `/api/theme-route/${op}`,
      {
        method,
        headers: {
          ...(token === null ? {} : { authorization: `Bearer ${token}` }),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      env,
    );
    const text = await resp.text();
    return { status: resp.status, text, headers: resp.headers };
  };
  const health = async () => {
    const resp = await app.request("/api/health", {}, env);
    return { status: resp.status, body: (await resp.json()) as Record<string, unknown> };
  };
  const take = () =>
    productionThemeRouteBackend(ns)("take", {
      slug: "secret-theme",
      theme: "Secret Theme",
      request_id: ID,
      setting: { v: 1, mode: "cloudflare" },
    });
  return { app, env, state, call, health, take };
}

describe("/api/theme-route/:op", () => {
  it("opens, shows and closes the breaker; health follows at once", async () => {
    const w = world();
    expect((await w.health()).body).toMatchObject({ theme_route_breaker: "closed" });
    const opened = await w.call("POST", "breaker_open", { reason: "drill" });
    expect(opened.status).toBe(200);
    expect(opened.headers.get("cache-control")).toBe("no-store");
    expect((await w.health()).body).toMatchObject({ theme_route_breaker: "open" });
    const { breaker } = JSON.parse((await w.call("GET", "state")).text);
    expect(breaker).toMatchObject({ state: "open", reason: "drill" });
    expect((await w.call("POST", "breaker_close", { seq: breaker.seq })).status).toBe(400);
    expect(
      (await w.call("POST", "breaker_close", { seq: breaker.seq, reason: "done" })).status,
    ).toBe(200);
    expect((await w.health()).body).toMatchObject({ theme_route_breaker: "closed" });
  });

  it("works while PUBLISHER_ENABLED is off: that is when it is needed", async () => {
    const w = world({ env: { PUBLISHER_ENABLED: undefined } });
    expect((await w.call("GET", "state")).status).toBe(200);
  });

  it("without the token secret it is an unknown path; a wrong token is 401", async () => {
    for (const secret of [undefined, ""]) {
      const off = world({ env: { PUBLISHER_TOKEN: secret } });
      const answer = await off.call("GET", "state");
      expect([answer.status, answer.text]).toEqual([404, "Not Found"]);
    }
    const w = world();
    for (const token of ["wrong", null]) {
      for (const op of OPERATOR_ROUTE_OPS) {
        const answer = await w.call(op === "state" ? "GET" : "POST", op, undefined, token);
        expect([answer.status, answer.text]).toEqual([401, '{"ok":false,"error":"unauthorized"}']);
      }
    }
    expect(w.state.log).toEqual([]);
  });

  it("passes on the operator's ops only, each with its own method", async () => {
    const w = world();
    const internal = ROUTE_OPS.filter(
      (op) => !(OPERATOR_ROUTE_OPS as readonly string[]).includes(op),
    );
    expect(internal).toEqual([
      "breaker",
      "lookup",
      "take",
      "move",
      "heartbeat",
      "takeover",
      "stuck",
      "trip",
      "breaker_alerted",
    ]);
    for (const op of [...internal, "nope"]) {
      expect((await w.call("POST", op, {})).status).toBe(404);
      expect((await w.call("GET", op)).status).toBe(404);
    }
    expect((await w.call("POST", "state", {})).status).toBe(404);
    expect((await w.call("GET", "breaker_open")).status).toBe(404);
    const preflight = await w.app.request(
      "/api/theme-route/state",
      { method: "OPTIONS", headers: { origin: "https://site.test" } },
      w.env,
    );
    expect(preflight.status).toBe(404);
  });

  it("refuses bodies that are not a small JSON object", async () => {
    const w = world();
    expect((await w.call("POST", "breaker_open", [])).status).toBe(400);
    expect((await w.call("POST", "breaker_open", { reason: "x".repeat(5_000) })).status).toBe(413);
    expect((await w.call("POST", "breaker_open")).status).toBe(415);
    expect(w.state.log).toEqual([]);
  });

  it("answers 503 when the ledger does not answer", async () => {
    const ns = namespaceOf({
      fetch: async () => {
        throw new Error("secret-theme");
      },
    });
    const answer = await world({ ns }).call("GET", "state");
    expect([answer.status, answer.text]).toEqual([
      503,
      '{"ok":false,"error":"ledger_unavailable"}',
    ]);
  });

  it("names no theme to anyone without the token, and logs nothing", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => undefined),
    );
    const w = world({
      kv: { theme_route: '{"v":1,"mode":"canary","slugs":["secret-theme"]}' },
    });
    await w.take();
    const state = JSON.parse((await w.call("GET", "state")).text);
    expect(state.rows).toMatchObject([{ slug: "secret-theme", state: "accepted" }]);
    expect(state.rows[0]).not.toHaveProperty("theme");
    const open = [
      (await w.call("GET", "state", undefined, "wrong")).text,
      JSON.stringify(await w.health()),
    ].join();
    expect(open).not.toMatch(/secret/i);
    for (const spy of spies) {
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    }
  });
});

describe("GET /api/health and the route", () => {
  it("shows the mode and how the key was read, never a slug", async () => {
    expect((await world().health()).body).toEqual({
      accepting: true,
      dispatch_mode: "live",
      pat_configured: true,
      kv_namespace_tag: null,
      theme_route: "github",
      theme_route_key: "missing",
      theme_route_breaker: "closed",
    });
    const canary = world({ kv: { theme_route: '{"v":1,"mode":"canary","slugs":["zz-drill"]}' } });
    expect((await canary.health()).body).toMatchObject({
      theme_route: "canary",
      theme_route_key: "valid",
    });
    const typo = world({ kv: { theme_route: '{"v":1,"mode":"cloudfare"}' } });
    expect((await typo.health()).body).toMatchObject({
      theme_route: "github",
      theme_route_key: "invalid",
    });
  });

  it.each([
    ["throws", async () => Promise.reject(new Error("DO down"))],
    ["answers 500", async () => new Response("x", { status: 500 })],
    ["answers another shape", async () => Response.json({ hello: "world" })],
    ["never answers", () => new Promise<Response>(() => undefined)],
  ])("a Durable Object that %s costs only its own field", async (_name, fetch) => {
    const { status, body } = await world({ ns: namespaceOf({ fetch }) }).health();
    expect(status).toBe(200);
    expect(body).toMatchObject({ accepting: true, theme_route_breaker: "unknown" });
  });

  it("a KV that fails costs only what is in the KV", async () => {
    const kv = {
      get: async (): Promise<string | null> => {
        throw new Error("KV down");
      },
    };
    const { status, body } = await world({ env: { CONFIG_KV: kv } }).health();
    expect(status).toBe(200);
    expect(body).toMatchObject({
      accepting: false,
      theme_route: "github",
      theme_route_key: "unreadable",
      theme_route_breaker: "closed",
    });
  });

  it("the watchdog's reading of health is unchanged", async () => {
    expect(await checkHealth(world().env)).toEqual([]);
  });
});
