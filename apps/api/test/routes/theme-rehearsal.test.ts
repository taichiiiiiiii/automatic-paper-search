// #1108 PR 5: the operator's rehearsal routes through the real app.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/app.js";
import type { RehearsalBindings } from "../../src/routes/theme-rehearsal.js";
import { createWorld, idOf, T0, type World } from "../theme-route/world.js";

const TOKEN = "operator-token";
let w: World;
let created: Array<{ id: string; params: unknown }>;
let createFails: boolean;
let n: number;
beforeEach(() => {
  vi.useFakeTimers({ now: T0, toFake: ["Date"] });
  w = createWorld();
  created = [];
  createFails = false;
  n = 0;
});
afterEach(() => {
  vi.useRealTimers();
});

async function call(
  method: string,
  op: string,
  body?: unknown,
  { token = TOKEN as string | null, env = {} as Record<string, unknown> } = {},
) {
  const outside = vi.fn();
  const app = createApp({
    fetch: outside as never,
    quota: () => {
      throw new Error("not used");
    },
    themeRoute: () => w.ledger,
    rehearsal: () => ({
      ledger: w.rehearsals,
      runs: w.runs,
      workflow: {
        get: w.patrolDeps.workflow.get as RehearsalBindings["workflow"]["get"],
        create: async (o) => {
          if (createFails) throw new Error("no");
          created.push(o);
          w.instances.set(o.id, { status: "running" });
        },
      },
    }),
    randomUUID: () => idOf(++n, "x").slice(2),
  });
  const res = await app.request(
    `/api/theme-route/rehearsal/${op}`,
    {
      method,
      headers: {
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    { PUBLISHER_TOKEN: TOKEN, CONFIG_KV: { get: async () => null }, ...env } as never,
  );
  expect(outside).not.toHaveBeenCalled();
  const text = await res.text();
  return { status: res.status, body: text.startsWith("{") ? JSON.parse(text) : text };
}

describe("the gate", () => {
  it("404 without the token's secret, for another op or method; 401 for a wrong token", async () => {
    expect(
      (await call("POST", "start", { theme: "Alpha Net" }, { env: { PUBLISHER_TOKEN: "" } }))
        .status,
    ).toBe(404);
    for (const [m, op] of [
      ["GET", "start"],
      ["POST", "status"],
      ["POST", "publish"],
      ["POST", "toString"],
      ["OPTIONS", "start"],
    ])
      expect((await call(m!, op!)).status, `${m} ${op}`).toBe(404);
    for (const token of [null, "nope"])
      expect((await call("POST", "start", { theme: "Alpha Net" }, { token })).status).toBe(401);
    expect(created).toEqual([]);
    expect(w.state.dump()).toEqual({});
  });
  it("no body can ask for a publish: any other field is refused", async () => {
    for (const extra of [
      { publish: true },
      { publish: false },
      { apply: true },
      { request_id: idOf(1) },
    ])
      expect((await call("POST", "start", { theme: "Alpha Net", ...extra })).status).toBe(400);
    for (const bad of [{}, [], null, { theme: "x" }, { theme: 1 }])
      expect((await call("POST", "start", bad)).status).toBe(400);
    for (const op of ["stop", "close_row", "mark_stuck"])
      expect(
        (
          await call("POST", op, {
            request_id: idOf(1, "theme"),
            epoch: 1,
            state: "building",
            reason: "x",
          })
        ).status,
      ).toBe(400);
    expect(created).toEqual([]);
    expect(w.calls).toEqual([]);
  });
});

describe("start, status, stop", () => {
  it("creates one instance with the row's epoch and `publish: false`; the second is told why not", async () => {
    const first = await call("POST", "start", { theme: "Alpha Net" });
    expect(first).toEqual({ status: 202, body: { ok: true, request_id: idOf(1), publish: false } });
    expect(created).toEqual([{ id: idOf(1), params: w.params(1) }]);
    expect(await call("POST", "start", { theme: "Beta Net" })).toEqual({
      status: 409,
      body: {
        ok: false,
        outcome: "would_hand_over",
        reason: "slot_busy",
        containers_started: false,
      },
    });
    expect(await call("POST", "start", { theme: "alpha net" })).toMatchObject({
      status: 409,
      body: { error: "already_open", request_id: idOf(1) },
    });
    expect(created).toHaveLength(1);

    const s = await call("GET", `status?request_id=${idOf(1)}`);
    expect(s.body).toMatchObject({
      row: { row: { state: "accepted", rehearsal: true } },
      workflow: { status: "running", output: null },
      pair: { ok: true, known: false },
    });
    await w.runs.start({
      request_id: idOf(1),
      theme: "Alpha Net",
      tip: "a".repeat(40),
      tree: "b".repeat(40),
    });
    expect((await call("POST", "stop", { request_id: idOf(1) })).body).toMatchObject({
      settled: true,
    });
    expect(w.running()).toBe(0);
  });
  it("an instance that can not be created closes the row", async () => {
    createFails = true;
    expect(await call("POST", "start", { theme: "Alpha Net" })).toMatchObject({
      status: 503,
      body: { error: "workflow_not_created", closed: true },
    });
    expect(await w.row(1)).toMatchObject({
      state: "closed",
      result: { outcome: "would_hand_over", reason: "workflow_not_created" },
    });
    createFails = false;
    expect((await call("POST", "start", { theme: "Alpha Net" })).status).toBe(202);
  });
});
