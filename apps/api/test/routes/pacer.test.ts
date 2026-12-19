// #742: POST /api/pacer/* through the real app (createApp) and the real
// Pacer Durable Object class with an in-memory DurableObjectState. Covers
// the flag (default off = 404), the fail-closed token, bearer auth, body
// validation, and the DO round trip incl. persistence across instances.
import { describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { Pacer, type PacerBackend } from "../../src/durable/pacer-object.js";
import { PACER_INTERVAL_MS } from "../../src/lib/pacer.js";
import { tokenMatches } from "../../src/routes/pacer.js";
import type { Env } from "../../src/types.js";

const TOKEN = "pacer-test-token-0123456789";
const T0 = 1_800_000_000_000;

function memoryState() {
  const data = new Map<string, unknown>();
  const state = {
    storage: {
      get: async (key: string) => structuredClone(data.get(key)),
      put: async (key: string, value: unknown) => {
        data.set(key, structuredClone(value));
      },
    },
    blockConcurrencyWhile: <T>(fn: () => Promise<T>) => fn(),
  } as unknown as DurableObjectState;
  return { state, data };
}

function setup(envOverrides: Partial<Env> = {}, clock = { now: T0 }) {
  const { state, data } = memoryState();
  let pacer = new Pacer(state, envOverrides, () => clock.now);
  const backend: PacerBackend = (op, body) =>
    pacer.fetch(
      new Request(`https://pacer.internal/${op}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  const app = createApp({
    fetch: async () => {
      throw new Error("no upstream fetch in pacer tests");
    },
    quota: () => {
      throw new Error("quota unused");
    },
    pacer: () => backend,
  });
  const env: Env = {
    GH_OWNER: "o",
    GH_REPO: "r",
    GH_WORKFLOW_FILE: "theme-on-demand.yml",
    GH_REF: "develop",
    DISPATCH_MODE: "live",
    CONFIG_KV: { get: async () => null },
    PACER_ENABLED: "1",
    PACER_TOKEN: TOKEN,
    ...envOverrides,
  };
  const call = (
    op: string,
    body: unknown,
    init: { token?: string | null; method?: string; contentType?: string | null } = {},
  ) => {
    const headers: Record<string, string> = {};
    const contentType = init.contentType === undefined ? "application/json" : init.contentType;
    if (contentType !== null) headers["content-type"] = contentType;
    const token = init.token === undefined ? TOKEN : init.token;
    if (token !== null) headers.authorization = `Bearer ${token}`;
    return app.fetch(
      new Request(`https://api.example/api/pacer/${op}`, {
        method: init.method ?? "POST",
        headers,
        body: init.method === "GET" ? undefined : JSON.stringify(body),
      }),
      env,
    );
  };
  // Simulates the DO being evicted and rebuilt from storage.
  const restart = () => {
    pacer = new Pacer(state, envOverrides, () => clock.now);
  };
  return { call, data, restart, clock, backend };
}

const reserveBody = { resource: "arxiv", lane: "quick", runId: "run-1", v: 2 };

describe("flag off (default): the routes do not exist", () => {
  for (const flag of [undefined, "", "0", "true", "1 "]) {
    it(`PACER_ENABLED=${JSON.stringify(flag)} -> plain 404, even with a valid token`, async () => {
      const { call, data } = setup({ PACER_ENABLED: flag });
      const resp = await call("reserve", reserveBody);
      expect(resp.status).toBe(404);
      expect(await resp.text()).toBe("Not Found");
      expect(data.size).toBe(0);
    });
  }

  it("no CORS preflight on /api/pacer", async () => {
    const app = createApp({
      fetch: async () => new Response(),
      quota: () => {
        throw new Error("unused");
      },
    });
    const resp = await app.fetch(
      new Request("https://api.example/api/pacer/reserve", {
        method: "OPTIONS",
        headers: { origin: "https://example.org", "access-control-request-method": "POST" },
      }),
      { CONFIG_KV: { get: async () => null }, PACER_ENABLED: "1" } as unknown as Env,
    );
    expect(resp.status).toBe(404);
    expect(resp.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("auth (fail closed)", () => {
  it("503 when PACER_TOKEN is unset or empty", async () => {
    for (const token of [undefined, ""]) {
      const { call } = setup({ PACER_TOKEN: token });
      const resp = await call("reserve", reserveBody);
      expect(resp.status).toBe(503);
      expect(await resp.json()).toEqual({ ok: false, error: "pacer_not_configured" });
    }
  });

  it("401 without a bearer token or with a wrong one; nothing is stored", async () => {
    const { call, data } = setup();
    for (const token of [null, "", "wrong", `${TOKEN}x`, TOKEN.slice(0, -1)]) {
      const resp = await call("reserve", reserveBody, { token });
      expect(resp.status).toBe(401);
      const text = await resp.text();
      expect(text).not.toContain(TOKEN);
    }
    expect(data.size).toBe(0);
  });

  it("tokenMatches compares exactly", async () => {
    expect(await tokenMatches("abc", "abc")).toBe(true);
    expect(await tokenMatches("abc", "abd")).toBe(false);
    expect(await tokenMatches("abc", "abcd")).toBe(false);
  });

  it("503 when the PACER binding is missing", async () => {
    const app = createApp({
      fetch: async () => new Response(),
      quota: () => {
        throw new Error("unused");
      },
      pacer: () => {
        throw new TypeError("PACER Durable Object binding is required");
      },
    });
    const resp = await app.fetch(
      new Request("https://api.example/api/pacer/reserve", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify(reserveBody),
      }),
      {
        CONFIG_KV: { get: async () => null },
        PACER_ENABLED: "1",
        PACER_TOKEN: TOKEN,
      } as unknown as Env,
    );
    expect(resp.status).toBe(503);
  });
});

describe("validation", () => {
  it("unknown op -> 404, GET -> 404", async () => {
    const { call } = setup();
    expect((await call("status", {})).status).toBe(404);
    expect((await call("reserve", undefined, { method: "GET" })).status).toBe(404);
  });

  it("bad bodies -> 400 / 413", async () => {
    const { call } = setup();
    expect(
      (await call("reserve", { resource: "openalex", lane: "quick", runId: "r", v: 2 })).status,
    ).toBe(400);
    expect((await call("cancel", { reservationId: "nope" })).status).toBe(400);
    expect((await call("reserve", { ...reserveBody, runId: "x".repeat(2000) })).status).toBe(413);
  });
});

describe("content type (#742 review)", () => {
  for (const contentType of [null, "text/plain", "application/x-www-form-urlencoded"]) {
    it(`content-type ${JSON.stringify(contentType)} -> 415; nothing is stored`, async () => {
      const { call, data } = setup();
      for (const op of ["reserve", "commit", "cancel"]) {
        const resp = await call(op, reserveBody, { contentType });
        expect(resp.status).toBe(415);
        expect(await resp.json()).toEqual({ ok: false, error: "invalid_content_type" });
      }
      expect(data.size).toBe(0);
    });
  }

  it("application/json with a charset is accepted", async () => {
    const { call } = setup();
    const resp = await call("reserve", reserveBody, {
      contentType: "application/json; charset=utf-8",
    });
    expect(resp.status).toBe(200);
  });
});

interface Grant {
  reservationId: string;
  notBefore: number;
}
const grant = async (resp: Response | Promise<Response>): Promise<Grant> =>
  (await (await resp).json()) as Grant;

describe("background claim race through the DO (#742 review)", () => {
  it("a preempted background caller is refused at its claim and re-reserves after quick", async () => {
    const { call, clock } = setup();
    const AX = PACER_INTERVAL_MS.arxiv;
    const bgBody = { resource: "arxiv", lane: "background", runId: "bg-1", v: 2 };
    // Background sends at T0 (claimed), then reserves the next slot T0+15s.
    const first = await grant(call("reserve", bgBody));
    expect((await call("commit", { reservationId: first.reservationId })).status).toBe(200);
    clock.now = T0 + 1_000;
    const pending = await grant(call("reserve", bgBody));
    expect(pending.notBefore).toBe(T0 + AX);
    // A quick run arrives before that slot and takes it.
    clock.now = T0 + 2_000;
    const quick = await grant(call("reserve", reserveBody));
    expect(quick.notBefore).toBe(T0 + AX);
    // At notBefore the background claim fails: it must not send.
    clock.now = T0 + AX;
    const claim = await call("commit", { reservationId: pending.reservationId });
    expect(claim.status).toBe(409);
    expect(await claim.json()).toEqual({ ok: false, error: "preempted" });
    // arXiv background is blocked while quick is active, then gets a slot
    // at least one interval after the quick send.
    const blocked = await call("reserve", bgBody);
    expect(blocked.status).toBe(429);
    clock.now = T0 + AX + 30_000;
    const again = await grant(call("reserve", bgBody));
    expect(again.notBefore - quick.notBefore).toBeGreaterThanOrEqual(AX);
  });

  it("once claimed at notBefore, a background slot can no longer be preempted", async () => {
    const { call, clock } = setup();
    const S2 = PACER_INTERVAL_MS.s2;
    const bgBody = { resource: "s2", lane: "background", runId: "bg-1", v: 2 };
    await call("reserve", bgBody);
    clock.now = T0 + 10;
    const pending = await grant(call("reserve", bgBody));
    clock.now = pending.notBefore;
    expect((await call("commit", { reservationId: pending.reservationId })).status).toBe(200);
    // Same millisecond: quick gets the next slot, not the claimed one.
    const quick = await grant(call("reserve", { ...bgBody, lane: "quick", runId: "q" }));
    expect(quick.notBefore).toBe(pending.notBefore + S2);
  });
});

describe("#758: the public commit route keeps the stage 1 contract", () => {
  it("repeat commits answer 200 (firstClaim tells them apart); `consume` is not forwarded", async () => {
    const { call, backend } = setup();
    const r = await grant(call("reserve", reserveBody));
    for (const [i, body] of [
      { reservationId: r.reservationId, consume: true },
      { reservationId: r.reservationId },
      { reservationId: r.reservationId, consume: true },
    ].entries()) {
      const c = await call("commit", body);
      expect(c.status).toBe(200);
      expect(await c.json()).toMatchObject({ ok: true, firstClaim: i === 0 });
    }
    // Only the egress (DO backend directly) consumes: its first use is still
    // free, so the route never consumed it.
    const egress = await backend("commit", { reservationId: r.reservationId, consume: true });
    expect(await egress.json()).toMatchObject({ ok: true, firstClaim: true });
  });
});

describe("round trip through the Durable Object", () => {
  it("reserve spaces slots, cancel/commit work, state survives a restart", async () => {
    const { call, restart, clock } = setup();
    const a = (await (await call("reserve", reserveBody)).json()) as Record<string, unknown>;
    expect(a).toMatchObject({ ok: true, notBefore: T0, waitMs: 0 });
    restart();
    clock.now = T0 + 100;
    const bResp = await call("reserve", { ...reserveBody, runId: "run-2" });
    expect(bResp.headers.get("cache-control")).toBe("no-store");
    const b = (await bResp.json()) as Record<string, unknown>;
    expect(b.notBefore).toBe(T0 + PACER_INTERVAL_MS.arxiv);
    expect(b.waitMs).toBe(PACER_INTERVAL_MS.arxiv - 100);

    expect((await call("commit", { reservationId: a.reservationId })).status).toBe(200);
    expect((await call("commit", { reservationId: b.reservationId })).status).toBe(409);
    expect((await call("cancel", { reservationId: b.reservationId })).status).toBe(200);
    const again = await call("cancel", { reservationId: b.reservationId });
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ ok: false, error: "cancelled" });
  });

  it("#769: a reserve without v (an old client) gets 429 client_outdated, Retry-After 600 s, and nothing is stored", async () => {
    const { call, data } = setup();
    const { v: _v, ...oldBody } = reserveBody;
    for (const lane of ["quick", "background"]) {
      const resp = await call("reserve", { ...oldBody, lane });
      expect(resp.status).toBe(429);
      expect(resp.headers.get("retry-after")).toBe("600");
      expect(await resp.json()).toEqual({
        ok: false,
        error: "client_outdated",
        retryAfterMs: 600_000,
      });
    }
    expect(data.size).toBe(0); // no slot, no waiter, no write
    // a current client is served at once (the old one took nothing)
    const fresh = (await (await call("reserve", reserveBody)).json()) as Record<string, unknown>;
    expect(fresh).toMatchObject({ ok: true, notBefore: T0, waitMs: 0 });
    // a malformed v is a 400 (only a current client sends v)
    expect((await call("reserve", { ...reserveBody, v: "2" })).status).toBe(400);
    // commit / cancel do not need v (the egress consume calls the DO directly)
    expect((await call("commit", { reservationId: fresh.reservationId })).status).toBe(200);
  });

  it("refusals are 429 with Retry-After in seconds", async () => {
    const { call } = setup();
    await call("reserve", reserveBody);
    const resp = await call("reserve", {
      resource: "arxiv",
      lane: "background",
      runId: "bg",
      v: 2,
    });
    expect(resp.status).toBe(429);
    const body = (await resp.json()) as Record<string, unknown>;
    expect(body.error).toBe("background_blocked");
    expect(resp.headers.get("retry-after")).toBe(
      String(Math.ceil((body.retryAfterMs as number) / 1000)),
    );
  });

  it("reads PACER_S2_BACKGROUND_SHARE (0 = S2 background blocked during quick)", async () => {
    const { call } = setup({ PACER_S2_BACKGROUND_SHARE: "0" });
    await call("reserve", { resource: "s2", lane: "quick", runId: "q", v: 2 });
    const resp = await call("reserve", { resource: "s2", lane: "background", runId: "bg", v: 2 });
    expect(((await resp.json()) as Record<string, unknown>).error).toBe("background_blocked");
  });

  it("503 when the DO call fails", async () => {
    const app = createApp({
      fetch: async () => new Response(),
      quota: () => {
        throw new Error("unused");
      },
      pacer: () => async () => {
        throw new Error("Durable Object reset");
      },
    });
    const resp = await app.fetch(
      new Request("https://api.example/api/pacer/reserve", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify(reserveBody),
      }),
      {
        CONFIG_KV: { get: async () => null },
        PACER_ENABLED: "1",
        PACER_TOKEN: TOKEN,
      } as unknown as Env,
    );
    expect(resp.status).toBe(503);
    expect(await resp.json()).toEqual({ ok: false, error: "pacer_unavailable" });
  });
});
