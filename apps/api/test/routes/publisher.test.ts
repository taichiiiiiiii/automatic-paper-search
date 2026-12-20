// #790: /api/publisher/:op through the real app and the real Publisher DO
// on an in-memory state. Default (flag unset) every route is a plain 404,
// so merging/deploying the Worker changes nothing; then the fail-closed
// token, bearer auth, body checks and a DO round trip.

import { describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { Publisher, type PublisherBackend } from "../../src/durable/publisher-object.js";
import type { Env } from "../../src/types.js";
import { memoryState } from "../publisher/harness.js";

const TOKEN = "publisher-test-token-0123456789";

function setup(envOverrides: Partial<Env> = {}) {
  const { state } = memoryState();
  const publisher = new Publisher(state, {}, { now: () => Date.UTC(2026, 11, 21) });
  const backend: PublisherBackend = (op, body) =>
    publisher.fetch(
      new Request(`https://publisher.internal/${op}`, {
        method: op === "state" ? "GET" : "POST",
        headers: { "content-type": "application/json" },
        ...(op === "state" ? {} : { body: JSON.stringify(body) }),
      }),
    );
  const app = createApp({
    fetch: async () => {
      throw new Error("no upstream fetch");
    },
    quota: () => {
      throw new Error("quota unused");
    },
    publisher: () => backend,
  });
  const env: Env = {
    GH_OWNER: "o",
    GH_REPO: "r",
    GH_WORKFLOW_FILE: "theme-on-demand.yml",
    GH_REF: "develop",
    DISPATCH_MODE: "live",
    CONFIG_KV: { get: async () => null },
    PUBLISHER_ENABLED: "1",
    PUBLISHER_TOKEN: TOKEN,
    ...envOverrides,
  };
  const call = (
    op: string,
    body: unknown,
    init: { method?: string; token?: string | null } = {},
  ) => {
    const method = init.method ?? (op === "state" ? "GET" : "POST");
    const headers: Record<string, string> = { "content-type": "application/json" };
    const token = init.token === undefined ? TOKEN : init.token;
    if (token !== null) headers.authorization = `Bearer ${token}`;
    return app.request(
      `/api/publisher/${op}`,
      { method, headers, ...(method === "GET" ? {} : { body: JSON.stringify(body) }) },
      env,
    );
  };
  return { call, env, app };
}

describe("flag off (PUBLISHER_ENABLED unset): every route is the plain 404", () => {
  for (const flag of [undefined, "", "0", "true", "yes"]) {
    it(`PUBLISHER_ENABLED=${String(flag)}`, async () => {
      const { call } = setup({ PUBLISHER_ENABLED: flag });
      for (const op of ["enqueue", "claim", "rollback", "flip"]) {
        const r = await call(op, {});
        expect(r.status).toBe(404);
        expect(await r.text()).toBe("Not Found");
      }
      const s = await call("state", null);
      expect(s.status).toBe(404);
    });
  }

  it("OPTIONS is a 404 too (no CORS)", async () => {
    const { app, env } = setup();
    const r = await app.request("/api/publisher/claim", { method: "OPTIONS" }, env);
    expect(r.status).toBe(404);
  });

  it("the health route is unaffected", async () => {
    const { app, env } = setup({ PUBLISHER_ENABLED: undefined });
    const r = await app.request("/api/health", {}, env);
    expect(r.status).not.toBe(404);
  });
});

describe("enabled", () => {
  it("fails closed without a token secret (503) and with a wrong bearer (401)", async () => {
    expect((await setup({ PUBLISHER_TOKEN: undefined }).call("claim", {})).status).toBe(503);
    const { call } = setup();
    expect((await call("claim", {}, { token: null })).status).toBe(401);
    expect((await call("claim", {}, { token: "wrong" })).status).toBe(401);
  });

  it("rejects unknown ops, wrong methods and non-object bodies", async () => {
    const { call } = setup();
    expect((await call("nope", {})).status).toBe(404);
    expect((await call("claim", {}, { method: "GET" })).status).toBe(404);
    expect((await call("enqueue", [1, 2])).status).toBe(400);
  });

  it("round-trips enqueue → claim → state through the DO; prod is refused in stage 3", async () => {
    const { call } = setup();
    expect((await call("enqueue", { kind: "ingest", channel: "prod" })).status).toBe(400);
    const e = await call("enqueue", { kind: "ingest", channel: "shadow" });
    expect(e.status).toBe(200);
    const c = (await (await call("claim", {})).json()) as {
      item: { kind: string };
      lease_id: string;
    };
    expect(c.item.kind).toBe("ingest");
    expect(c.lease_id).toMatch(/^l-/);
    const st = (await (await call("state", null)).json()) as { queue: { state: string }[] };
    expect(st.queue.map((q) => q.state)).toEqual(["leased"]);
  });
});
