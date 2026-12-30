// #1108 PR 5: the rows of rehearsals next to the visitors', over the real
// QuotaCounter class: the visitors' rules stay as they are, one open request at
// a time holds in both directions, and no row can become a publish or a hand-off.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  productionInflightBackend,
  productionRehearsalBackend,
  productionThemeRouteBackend,
  QuotaCounter,
} from "../../src/durable/quota-object.js";
import { INFLIGHT_TTL_MS } from "../../src/lib/inflight.js";
import { isRehearsalId } from "../../src/lib/rehearsal-ledger.js";
import { isRequestId } from "../../src/lib/request-id.js";
import { TRANSITIONS } from "../../src/lib/route-ledger.js";
import { FakeDoState, namespaceOf } from "../helpers/fakeDoState.js";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const R1 = `rehearsal-${uuid(1)}`;
const R2 = `rehearsal-${uuid(2)}`;
const V1 = `theme-${uuid(1)}`;
const SETTING = { v: 1, mode: "cloudflare" };
const SHA = "a".repeat(40);
const T0 = Date.parse("2027-02-01T09:00:00Z");

let state: FakeDoState;
let object: QuotaCounter;
let visitor: ReturnType<typeof productionThemeRouteBackend>;
let rehearsal: ReturnType<typeof productionRehearsalBackend>;
let today: ReturnType<typeof productionInflightBackend>;
beforeEach(() => {
  vi.useFakeTimers({ now: T0, toFake: ["Date"] });
  state = new FakeDoState();
  object = new QuotaCounter(state.asState(), {});
  const ns = namespaceOf(object);
  visitor = productionThemeRouteBackend(ns);
  rehearsal = productionRehearsalBackend(ns);
  today = productionInflightBackend(ns);
});
afterEach(() => {
  vi.useRealTimers();
});

const take = (request_id = R1, theme = "Alpha", slug = "alpha") =>
  rehearsal("take", { request_id, theme, slug, setting: SETTING }).then((r) => r.body);
const visit = (request_id = `theme-${uuid(8)}`, theme = "Alpha", slug = "alpha") =>
  visitor("take", { request_id, theme, slug, setting: SETTING }).then((r) => r.body);
const end = (over: Record<string, unknown> = {}) =>
  rehearsal("end", {
    request_id: R1,
    epoch: 1,
    state: "accepted",
    outcome: "would_hand_over",
    reason: "slot_busy",
    detail: null,
    ...over,
  });

describe("ids", () => {
  it("a rehearsal id is no visitor id, and the other way round", async () => {
    expect([isRequestId(R1), isRehearsalId(R1)]).toEqual([false, true]);
    expect([isRequestId(V1), isRehearsalId(V1)]).toEqual([true, false]);
    for (const bad of [
      `${R1}\n`,
      `rehearsal-${uuid(1).replace("4000", "1000")}`,
      "rehearsal-",
      null,
    ])
      expect(isRehearsalId(bad)).toBe(false);
    expect((await visitor("take", { request_id: R1, theme: "Alpha", slug: "alpha" })).status).toBe(
      400,
    );
    expect((await visitor("lookup", { request_id: R1 })).status).toBe(400);
    expect(
      (await rehearsal("take", { request_id: V1, theme: "Alpha", slug: "alpha" })).status,
    ).toBe(400);
    expect(state.dump()).toEqual({});
  });
});

describe("one open request at a time, in both directions", () => {
  it("a second rehearsal is told `slot_busy` and leaves no row (rehearsal 6)", async () => {
    expect(await take()).toMatchObject({ claimed: true, route: "cloudflare", epoch: 1 });
    const before = state.dump();
    expect(await take(R2, "Beta", "beta")).toMatchObject({ route: "github", reason: "slot_busy" });
    expect(await take(R2)).toMatchObject({ claimed: false, request_id: R1 });
    expect(state.dump()).toEqual(before);
    await end();
    expect(await take(R2)).toMatchObject({ claimed: true, route: "cloudflare" });
  });
  it("a visitor's request goes to GitHub while a rehearsal is open; so does a rehearsal", async () => {
    await take();
    expect(await visit()).toMatchObject({ claimed: true, route: "github", reason: "slot_busy" });
    await end();
    expect(await visit(`theme-${uuid(9)}`, "Gamma", "gamma")).toMatchObject({
      route: "cloudflare",
    });
    expect(await take(R2, "Beta", "beta")).toMatchObject({ route: "github", reason: "slot_busy" });
  });
  it("today's reception never meets a rehearsal of the same theme", async () => {
    await take();
    expect(await today.peek("alpha")).toBeNull();
    expect(await today.claim("alpha", V1)).toEqual({ claimed: true });
  });
  it("an open breaker refuses it, and it neither reads nor writes the visitors' counters", async () => {
    state.map.set("route:usage", {
      day: "2027-02-01",
      day_count: 10,
      month: "2027-02",
      month_count: 100,
    });
    const usage = structuredClone(state.map.get("route:usage"));
    expect(await take()).toMatchObject({ route: "cloudflare" });
    await rehearsal("move", {
      request_id: R1,
      epoch: 1,
      from: "accepted",
      to: "building",
      t: SHA,
      tree: SHA,
    });
    await end({ state: "building", reason: "a_failed" });
    expect(state.map.get("route:usage")).toEqual(usage);
    expect(state.map.has("route:outcomes")).toBe(false);
    await visitor("breaker_open", { reason: "x" });
    expect(await take(R2)).toMatchObject({ route: "github", reason: "breaker_open" });
  });
});

describe("a rehearsal row can not publish or be handed over", () => {
  it("every move but the two is refused, from every state", async () => {
    await take();
    const before = state.dump();
    const all = Object.keys(TRANSITIONS);
    for (const from of all)
      for (const to of all.filter((s) => s !== "building" && s !== "verified"))
        expect(
          (
            await rehearsal("move", {
              request_id: R1,
              epoch: 1,
              from,
              to,
              by: "other",
              reason: "a_failed",
              alias_of: "beta",
            })
          ).body.error,
          `${from} -> ${to}`,
        ).toBe("rehearsal_only");
    expect(state.dump()).toEqual(before);
  });
  it("the visitors' ops can not name it (and see it marked)", async () => {
    await take();
    const rows = (await visitor("state")).body.rows as Record<string, unknown>[];
    expect(rows).toMatchObject([{ slug: "~rehearsal:alpha", rehearsal: true, state: "accepted" }]);
    for (const op of ["trip", "breaker", "state", "breaker_alerted"] as const)
      expect((await rehearsal(op as never, { request_id: R1 })).status).toBe(404);
    // The stored `theme-<uuid>` form opens nothing either: no look, no move.
    const before = state.dump();
    const own = { request_id: V1, epoch: 1, state: "accepted", heartbeat_at: T0, reason: "x" };
    vi.setSystemTime(T0 + 11 * 60_000);
    for (const op of [
      "lookup",
      "heartbeat",
      "takeover",
      "stuck",
      "mark_stuck",
      "close_row",
    ] as const)
      expect((await visitor(op, own)).body.error, op).toBe("no_row");
    for (const to of [
      { to: "building", t: SHA, tree: SHA },
      { to: "github:pending", reason: "a_failed" },
    ])
      expect((await visitor("move", { ...own, from: "accepted", ...to })).body.error).toBe(
        "no_row",
      );
    expect(state.dump()).toEqual(before);
  });
});

describe("end", () => {
  it("closes once, repeats without a change, and the next one can start at once", async () => {
    await take();
    expect((await end()).body).toMatchObject({ changed: true });
    const before = state.dump();
    expect((await end({ outcome: "would_refuse", reason: "theme_not_new" })).body).toMatchObject({
      changed: false,
      result: { outcome: "would_hand_over", reason: "slot_busy" },
    });
    expect(state.dump()).toEqual(before);
    expect(JSON.stringify(before)).not.toContain('"theme"');
    expect(state.alarmAt).not.toBeNull();
    vi.setSystemTime(T0 + INFLIGHT_TTL_MS + 1);
    await object.alarm();
    expect(state.dump()).toEqual({});
  });
  it("another epoch or state is refused; a pass needs a verified row; words are codes", async () => {
    await take();
    expect((await end({ epoch: 2 })).body.error).toBe("state_mismatch");
    expect((await end({ state: "building" })).body.error).toBe("state_mismatch");
    expect((await end({ state: "closed" })).body.error).toBe("state_mismatch");
    expect((await end({ request_id: R2 })).status).toBe(404);
    for (const bad of [
      { outcome: "would_publish", reason: null },
      { outcome: "published" },
      { reason: null },
      { reason: "No, a sentence" },
      { detail: "https://x" },
    ])
      expect((await end(bad)).status).toBe(400);
    expect((await rehearsal("lookup", { request_id: R1 })).body.row).toMatchObject({
      state: "accepted",
      request_id: V1,
    });
  });
  it("stuck opens the shared breaker; the operator closes the row", async () => {
    await take();
    const own = { request_id: R1, epoch: 1, state: "accepted" };
    expect((await rehearsal("stuck", { ...own, reason: "x" })).body).toMatchObject({
      breaker_opened: true,
    });
    expect((await rehearsal("close_row", { ...own, reason: "seen" })).body.ok).toBe(true);
    expect((await visitor("breaker")).body.breaker).toBe("open");
  });
});
