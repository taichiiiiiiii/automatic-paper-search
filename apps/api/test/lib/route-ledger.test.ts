// #1108 (design 57 §19.9.4, §19.9.8): the route ledger, always through the real
// QuotaCounter class (one fetch = one transaction).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  productionInflightBackend,
  productionThemeRouteBackend,
  QuotaCounter,
} from "../../src/durable/quota-object.js";
import { INFLIGHT_TTL_MS, isOpenRow } from "../../src/lib/inflight.js";
import { QuotaLedger } from "../../src/lib/quota.js";
import {
  HEARTBEAT_STALE_MS,
  type RouteOp,
  type RowState,
  TRANSITIONS,
  TRIP_REASONS,
} from "../../src/lib/route-ledger.js";
import { FakeDoState, namespaceOf } from "../helpers/fakeDoState.js";

const T0 = Date.parse("2026-12-30T03:00:00Z");
const DAY = 86_400_000;
const SHA = "a".repeat(40);
const id = (n: number) => `theme-${String(n).padStart(8, "0")}-1111-4111-8111-111111111111`;
const ID = id(1);
const CLOUDFLARE = { v: 1, mode: "cloudflare" };
const OPEN: RowState[] = [
  "accepted",
  "building",
  "verified",
  "applying",
  "committed",
  "github:pending",
];
const ALL = Object.keys(TRANSITIONS) as RowState[];

type Body = Record<string, unknown>;

function ledger() {
  const state = new FakeDoState();
  const counter = new QuotaCounter(state.asState(), {});
  const ns = namespaceOf(counter);
  const backend = productionThemeRouteBackend(ns);
  const call = async (op: RouteOp, body: Body = {}) => {
    const { status, body: answer } = await backend(op, body);
    return { status, ...answer } as Body & { status: number };
  };
  const take = (n = 1, setting: unknown = CLOUDFLARE, theme = `Theme ${n}`) =>
    call("take", {
      slug: theme.toLowerCase().replaceAll(" ", "-"),
      theme,
      request_id: id(n),
      setting,
    });
  const extra = (from: RowState, to: RowState): Body => ({
    ...(from === "applying" && to !== "committed" ? { publisher: "failed" } : {}),
    ...(to === "building" ? { t: SHA, tree: SHA } : {}),
    ...(to === "verified" ? { version_id: "v-1" } : {}),
    ...(to === "committed" ? { by: from === "applying" ? "self" : "other" } : {}),
    ...(to === "github:pending" ? { reason: "a_failed" } : {}),
    ...(to === "alias" ? { alias_of: "other-theme" } : {}),
    ...(to === "failed" ? { reason: "run_failed" } : {}),
  });
  const move = (from: RowState, to: RowState, over: Body = {}, n = 1) =>
    call("move", { request_id: id(n), epoch: 1, from, to, ...extra(from, to), ...over });
  /** Takes request `n` and walks it to `target` along the shortest legal path. */
  const walk = async (target: RowState, n = 1, setting: unknown = CLOUDFLARE) => {
    expect(await take(n, setting)).toMatchObject({ claimed: true, route: "cloudflare" });
    const paths: RowState[][] = [["accepted"]];
    for (const path of paths) {
      const last = path.at(-1)!;
      if (last === target) {
        for (let i = 1; i < path.length; i += 1) {
          expect(await move(path[i - 1]!, path[i]!, {}, n)).toMatchObject({ changed: true });
        }
        return;
      }
      for (const to of TRANSITIONS[last]) if (!path.includes(to)) paths.push([...path, to]);
    }
    throw new Error(`no path to ${target}`);
  };
  const close = async (n = 1) => {
    const row = ((await call("state")).rows as Body[]).find((r) => r.request_id === id(n))!;
    return call("close_row", {
      request_id: id(n),
      epoch: row.epoch,
      state: row.state,
      reason: "checked by hand",
    });
  };
  const reopen = async () => {
    const { breaker } = await call("state");
    return call("breaker_close", { seq: (breaker as Body).seq, reason: "fixed" });
  };
  const row = (n = 1) => state.map.get(`inflight:theme-${n}`) as Body | undefined;
  const breaker = async () => (await call("breaker")).breaker;
  return { state, counter, ns, call, take, move, walk, close, reopen, row, breaker };
}

/** Every indexed id has its row, and every routed row has its index. */
function expectIndexed(state: FakeDoState) {
  const dump = state.dump();
  for (const [key, value] of Object.entries(dump)) {
    if (key.startsWith("request:")) {
      expect(dump[`inflight:${value}`]).toMatchObject({ request_id: key.slice(8) });
    } else if (key.startsWith("inflight:") && (value as Body).route !== undefined) {
      expect(dump[`request:${(value as Body).request_id}`]).toBe(key.slice(9));
    }
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
});
afterEach(() => vi.useRealTimers());
const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);

describe("take: claim, route, caps and breaker in one call", () => {
  it("cloudflare: an accepted row with its index, counted once", async () => {
    const w = ledger();
    expect(await w.take()).toEqual({
      status: 200,
      ok: true,
      claimed: true,
      route: "cloudflare",
      epoch: 1,
      hold: false,
    });
    expect(w.state.dump()).toEqual({
      "inflight:theme-1": {
        request_id: ID,
        route: "cloudflare",
        phase: "accepted",
        theme: "Theme 1",
        hold: false,
        epoch: 1,
        accepted_at: T0,
        heartbeat_at: T0,
      },
      [`request:${ID}`]: "theme-1",
      "route:usage": { day: "2026-12-30", day_count: 1, month: "2026-12", month_count: 1 },
    });
  });

  it("github: today's row plus the index, and nothing counted", async () => {
    const w = ledger();
    for (const [n, setting] of [{ v: 1, mode: "github" }, null, { v: 9 }].entries()) {
      expect(await w.take(n + 1, setting)).toMatchObject({
        claimed: true,
        route: "github",
        reason: "mode_github",
        new_only: false,
      });
      expect(w.row(n + 1)).toEqual({ request_id: id(n + 1), expiresAt: T0 + INFLIGHT_TTL_MS });
    }
    expect(w.state.map.has("route:usage")).toBe(false);
    expectIndexed(w.state);
    // The reception's own release (a refused dispatch) takes the index along.
    await productionInflightBackend(w.ns).release("theme-1", ID);
    expect(w.row(1)).toBeUndefined();
    expect(w.state.map.has(`request:${ID}`)).toBe(false);
  });

  it("canary: only the exact slug, held unless the key says otherwise", async () => {
    const w = ledger();
    const canary = (slug: string, hold?: boolean) => ({
      v: 1,
      mode: "canary",
      slugs: [slug],
      ...(hold === undefined ? {} : { hold }),
    });
    expect(await w.take(2, canary("theme-22"))).toMatchObject({
      route: "github",
      reason: "not_listed",
      new_only: true,
    });
    expect(await w.take(1, canary("theme-1"))).toMatchObject({ route: "cloudflare", hold: true });
    expect(w.row()).toMatchObject({ hold: true });
    const open = ledger();
    expect(await open.take(1, canary("theme-1", false))).toMatchObject({ hold: false });
  });

  it("the same theme twice: the first id, whatever the route", async () => {
    const w = ledger();
    await w.take();
    const before = w.state.dump();
    expect(
      await w.call("take", {
        slug: "theme-1",
        theme: "Theme 1",
        request_id: id(2),
        setting: CLOUDFLARE,
      }),
    ).toMatchObject({ claimed: false, request_id: ID, state: "accepted" });
    expect(w.state.dump()).toEqual(before);
    // A GitHub request made before the switch: a row without `route`.
    const old = ledger();
    await productionInflightBackend(old.ns).claim("theme-1", id(9));
    expect(await old.take()).toMatchObject({
      claimed: false,
      request_id: id(9),
      state: "github",
    });
  });

  it("two calls at once claim once", async () => {
    const w = ledger();
    const answers = await Promise.all([w.take(1), w.take(2)]);
    expect(answers.map((a) => a.route)).toEqual(["cloudflare", "github"]);
    expect(answers[1]).toMatchObject({ reason: "slot_busy", new_only: true });
  });

  it.each(OPEN.filter((s) => s !== "github:pending"))(
    "another theme goes to GitHub while one is %s, stuck or not",
    async (state) => {
      const w = ledger();
      await w.walk(state);
      expect(await w.take(2)).toMatchObject({ route: "github", reason: "slot_busy" });
    },
  );

  it("handed to GitHub, a request no longer holds the slot", async () => {
    const w = ledger();
    await w.walk("github:pending");
    expect(await w.take(2)).toMatchObject({ route: "cloudflare" });
  });

  it("the 11th of a UTC day goes to GitHub; the next day the month cap still holds", async () => {
    const w = ledger();
    for (let n = 1; n <= 10; n += 1) {
      expect(await w.take(n)).toMatchObject({ route: "cloudflare" });
      await w.move("accepted", "suppressed", {}, n);
    }
    expect(await w.take(11)).toMatchObject({ route: "github", reason: "day_cap", new_only: true });
    vi.setSystemTime(Date.parse("2026-12-31T00:00:00Z"));
    expect(await w.take(12)).toMatchObject({ route: "github", reason: "month_cap" });
  });

  it("the 11th of a UTC month goes to GitHub; the next month starts again", async () => {
    const w = ledger();
    vi.setSystemTime(Date.parse("2026-12-01T00:00:00Z"));
    for (let n = 1; n <= 10; n += 1) {
      expect(await w.take(n)).toMatchObject({ route: "cloudflare" });
      await w.move("accepted", "suppressed", {}, n);
      pass(DAY);
    }
    expect(await w.take(11)).toMatchObject({ route: "github", reason: "month_cap" });
    vi.setSystemTime(Date.parse("2027-01-01T00:00:00Z"));
    expect(await w.take(12)).toMatchObject({ route: "cloudflare" });
  });

  it("counts, breaker or outcomes it cannot read never open the route", async () => {
    const usage = ledger();
    usage.state.map.set("route:usage", { day: 1 });
    expect(await usage.take()).toMatchObject({ route: "github", reason: "day_cap" });
    vi.setSystemTime(Date.parse("2027-01-01T00:00:00Z"));
    expect(await usage.take(2)).toMatchObject({ route: "cloudflare" });

    const breaker = ledger();
    breaker.state.map.set("route:breaker", "closed");
    expect(await breaker.take()).toMatchObject({ route: "github", reason: "breaker_open" });
    expect(await breaker.reopen()).toMatchObject({ ok: true });
    expect(await breaker.take(2)).toMatchObject({ route: "cloudflare" });

    const outcomes = ledger();
    outcomes.state.map.set("route:outcomes", []);
    await outcomes.walk("github:pending");
    expect(await outcomes.breaker()).toBe("open");
  });

  it("an opened breaker holds from the next request on", async () => {
    const w = ledger();
    await w.call("breaker_open", { reason: "drill" });
    expect(await w.take()).toMatchObject({
      route: "github",
      reason: "breaker_open",
      new_only: true,
    });
  });

  it("refuses malformed requests and an id that belongs to another theme", async () => {
    const w = ledger();
    const good = { slug: "theme-1", theme: "Theme 1", request_id: ID, setting: CLOUDFLARE };
    for (const bad of [{ slug: "Theme 1" }, { request_id: "x" }, { theme: 1 }]) {
      expect(await w.call("take", { ...good, ...bad })).toMatchObject({ status: 400 });
    }
    expect(w.state.map.size).toBe(0);
    // A theme text the patrol could not hand over later: GitHub at once.
    expect(await w.call("take", { ...good, theme: "Another" })).toMatchObject({
      route: "github",
      reason: "theme_mismatch",
    });
    const before = w.state.dump();
    expect(await w.call("take", { ...good, slug: "theme-2", theme: "Theme 2" })).toMatchObject({
      status: 409,
      error: "request_id_used",
    });
    expect(w.state.dump()).toEqual(before);
  });

  it("is all or nothing: a write that fails leaves no trace", async () => {
    for (let nth = 1; nth <= 3; nth += 1) {
      const w = ledger();
      w.state.failWrite = nth;
      await expect(w.take()).rejects.toThrow("storage write failed");
      expect(w.state.dump()).toEqual({});
    }
  });
});

describe("the state table", () => {
  const cases = ALL.filter((s) => s !== "closed").flatMap((from) =>
    ALL.map((to) => [from, to, TRANSITIONS[from].includes(to)] as const),
  );

  it.each(cases)("%s -> %s: allowed = %s", async (from, to, allowed) => {
    const w = ledger();
    await w.walk(from);
    const before = w.state.dump();
    const answer = await w.move(from, to);
    if (!allowed) {
      expect(answer).toMatchObject({ status: 400 });
      expect(w.state.dump()).toEqual(before);
      return;
    }
    expect(answer).toMatchObject({ ok: true, changed: true, state: to });
    expect(await w.call("lookup", { request_id: ID })).toMatchObject({ row: { state: to } });
    expect(isOpenRow(w.row())).toBe(OPEN.includes(to));
    if (!OPEN.includes(to)) {
      expect(w.row()).toMatchObject({ expiresAt: T0 + INFLIGHT_TTL_MS });
      // `github:sent` may become an open row again (#1108 PR 6): it keeps the text.
      if (to !== "github:sent") expect(w.row()).not.toHaveProperty("theme");
    }
    expectIndexed(w.state);
  });

  it.each(ALL.filter((s) => s !== "closed"))("%s: the wrong state, epoch or id", async (state) => {
    const w = ledger();
    await w.walk(state);
    const before = w.state.dump();
    for (const from of ALL.filter((s) => s !== state && s !== "closed")) {
      for (const to of TRANSITIONS[from].filter((s) => s !== state)) {
        expect(await w.move(from, to)).toMatchObject({ status: 409, state, epoch: 1 });
      }
    }
    for (const to of TRANSITIONS[state]) {
      expect(await w.move(state, to, { epoch: 2 })).toMatchObject({ error: "state_mismatch" });
      expect(await w.move(state, to, {}, 7)).toMatchObject({ status: 404, error: "no_row" });
    }
    expect(w.state.dump()).toEqual(before);
  });

  it.each(["accepted", "building", "verified", "github:pending"] as RowState[])(
    "%s -> committed when another job published first",
    async (from) => {
      const w = ledger();
      await w.walk(from);
      expect(await w.move(from, "committed", { by: "self" })).toMatchObject({ status: 400 });
      expect(await w.move(from, "committed", { by: "other" })).toMatchObject({ changed: true });
      expect(w.row()).toMatchObject({ route: "cloudflare", phase: "committed" });
      expect(await w.move("committed", "visible")).toMatchObject({ changed: true });
    },
  );

  it("a move whose answer was lost: the repeat says so and writes nothing", async () => {
    const w = ledger();
    await w.walk("building");
    await w.move("building", "github:pending", { reason: "not_fast_forward" });
    const before = w.state.dump();
    expect(
      await w.move("building", "github:pending", { reason: "not_fast_forward" }),
    ).toMatchObject({ ok: true, changed: false });
    expect(w.state.dump()).toEqual(before);
  });

  it("the late Workflow loses `verified -> applying` to a hand-off", async () => {
    const w = ledger();
    await w.walk("verified");
    await w.move("verified", "github:pending");
    expect(await w.move("verified", "applying")).toMatchObject({
      status: 409,
      state: "github:pending",
    });
  });

  it("out of `applying` only with the Publisher's answer", async () => {
    const w = ledger();
    await w.walk("applying");
    for (const to of ["github:pending", "alias", "suppressed"] as RowState[]) {
      expect(await w.move("applying", to, { publisher: undefined })).toMatchObject({ status: 400 });
      expect(await w.move("applying", to, { publisher: "in_flight" })).toMatchObject({
        status: 400,
      });
    }
    expect(await w.move("applying", "github:pending", { publisher: "no_row" })).toMatchObject({
      changed: true,
    });
  });

  it("refuses malformed details, and free text everywhere a code belongs", async () => {
    const w = ledger();
    await w.take();
    for (const [to, over] of [
      ["building", { t: "develop" }],
      ["building", { tree: undefined }],
      ["building", { publisher: "Theme 1" }],
      ["github:pending", { reason: "Theme 1" }],
      ["github:pending", { reason: "toString" }],
      ["github:pending", { detail: "Theme 1" }],
      ["alias", { alias_of: "Theme 1" }],
    ] as Array<[RowState, Body]>) {
      expect(await w.move("accepted", to, over)).toMatchObject({ status: 400 });
    }
    expect(w.row()).toMatchObject({ phase: "accepted" });
  });

  it("an open breaker stops every step forward, and no way out", async () => {
    for (const [from, to] of [
      ["accepted", "building"],
      ["building", "verified"],
      ["verified", "applying"],
    ] as Array<[RowState, RowState]>) {
      const w = ledger();
      await w.walk(from);
      await w.call("breaker_open", { reason: "drill" });
      expect(await w.move(from, to)).toMatchObject({ status: 409, error: "breaker_open" });
      expect(await w.move(from, "github:pending", { reason: "breaker_open" })).toMatchObject({
        changed: true,
      });
    }
    const late = ledger();
    await late.walk("applying");
    await late.call("breaker_open", { reason: "drill" });
    expect(await late.move("applying", "committed")).toMatchObject({ changed: true });
    expect(await late.move("committed", "visible")).toMatchObject({ changed: true });
  });

  it("a held canary cannot start to publish; it can be handed over", async () => {
    const w = ledger();
    await w.walk("verified", 1, { v: 1, mode: "canary", slugs: ["theme-1"] });
    expect(await w.move("verified", "applying")).toMatchObject({ status: 409, error: "held" });
    expect(await w.move("verified", "github:pending", { reason: "hold_expired" })).toMatchObject({
      changed: true,
    });
  });
});

describe("heartbeat and takeover", () => {
  it("a heartbeat needs the id, the state and the epoch", async () => {
    const w = ledger();
    await w.walk("building");
    pass(1_000);
    const beat = { request_id: ID, epoch: 1, state: "building" };
    expect(await w.call("heartbeat", beat)).toMatchObject({ ok: true, breaker: "closed" });
    expect(w.row()).toMatchObject({ heartbeat_at: T0 + 1_000 });
    pass(1_000);
    expect(await w.call("heartbeat", { ...beat, state: "accepted" })).toMatchObject({
      status: 409,
    });
    expect(await w.call("heartbeat", { ...beat, epoch: 2 })).toMatchObject({ status: 409 });
    expect(await w.call("heartbeat", { ...beat, request_id: id(2) })).toMatchObject({
      status: 404,
    });
    expect(w.row()).toMatchObject({ heartbeat_at: T0 + 1_000 });
  });

  it("a heartbeat never revives a row that has ended", async () => {
    const w = ledger();
    await w.walk("github:sent");
    const before = w.state.dump();
    expect(
      await w.call("heartbeat", { request_id: ID, epoch: 1, state: "github:sent" }),
    ).toMatchObject({ status: 409, error: "not_open" });
    expect(w.state.dump()).toEqual(before);
  });

  it("only a row silent for 10 minutes, only as it was read, and only once", async () => {
    const w = ledger();
    await w.walk("applying");
    const seen = { request_id: ID, epoch: 1, state: "applying", heartbeat_at: T0 };
    pass(HEARTBEAT_STALE_MS - 1);
    expect(await w.call("takeover", seen)).toMatchObject({ status: 409, error: "still_working" });
    pass(1);
    expect(await w.call("takeover", { ...seen, heartbeat_at: T0 - 1 })).toMatchObject({
      status: 409,
    });
    const both = await Promise.all([w.call("takeover", seen), w.call("takeover", seen)]);
    expect(both.map((a) => a.status)).toEqual([200, 409]);
    expect(both[0]).toMatchObject({ epoch: 2, state: "applying" });
  });

  it("the terminated Workflow can neither refresh nor move the row it lost", async () => {
    const w = ledger();
    await w.walk("applying");
    pass(HEARTBEAT_STALE_MS);
    await w.call("takeover", { request_id: ID, epoch: 1, state: "applying", heartbeat_at: T0 });
    const before = w.state.dump();
    // Same id and same state: only the epoch tells the two apart.
    const mine = { request_id: ID, epoch: 1, state: "applying" };
    expect(await w.call("heartbeat", mine)).toMatchObject({ status: 409, epoch: 2 });
    expect(await w.call("stuck", { ...mine, reason: "late" })).toMatchObject({ status: 409 });
    expect(await w.move("applying", "committed")).toMatchObject({ status: 409 });
    expect(w.state.dump()).toEqual(before);
    expect(await w.move("applying", "committed", { epoch: 2 })).toMatchObject({ changed: true });
  });
});

describe("expiry: what stays and what goes", () => {
  it.each(OPEN)("%s survives 50 minutes, peek and the alarm", async (state) => {
    const w = ledger();
    await w.walk(state);
    const inflight = productionInflightBackend(w.ns);
    pass(30 * DAY);
    await w.counter.alarm();
    expect(isOpenRow(w.row())).toBe(true);
    expect(await inflight.peek("theme-1")).toBe(ID);
    expect(await inflight.claim("theme-1", id(2))).toEqual({ claimed: false, requestId: ID });
    await inflight.release("theme-1", ID);
    expect(isOpenRow(w.row())).toBe(true);
    expectIndexed(w.state);
  });

  it.each(ALL.filter((s) => !OPEN.includes(s) && s !== "closed"))(
    "%s goes after 50 minutes together with its index",
    async (state) => {
      const w = ledger();
      await w.walk(state);
      const released = state === "failed";
      const inflight = productionInflightBackend(w.ns);
      expect(await inflight.peek("theme-1")).toBe(released ? null : ID);
      expect(w.state.alarmAt).not.toBeNull();
      pass(INFLIGHT_TTL_MS - 1);
      expect(await w.call("lookup", { request_id: ID })).toMatchObject({ row: { state } });
      pass(1);
      expect(await w.call("lookup", { request_id: ID })).toMatchObject({ status: 404 });
      expect(await inflight.peek("theme-1")).toBeNull();
      await w.counter.alarm();
      expect(w.row()).toBeUndefined();
      expect(w.state.map.has(`request:${ID}`)).toBe(false);
    },
  );

  it("a new request over an ended row takes the old index away", async () => {
    for (const again of ["take", "claim"] as const) {
      const w = ledger();
      await w.walk("failed");
      if (again === "claim") await productionInflightBackend(w.ns).claim("theme-1", id(2));
      else {
        await w.call("take", {
          slug: "theme-1",
          theme: "Theme 1",
          request_id: id(2),
          setting: CLOUDFLARE,
        });
      }
      expect(w.row()).toMatchObject({ request_id: id(2) });
      expect(w.state.map.has(`request:${ID}`)).toBe(false);
      expectIndexed(w.state);
    }
  });

  it("malformed rows without an expiry are neither live nor kept", async () => {
    const w = ledger();
    await w.take();
    const good = w.row()!;
    const bad: Body[] = [
      { ...good, route: undefined },
      { ...good, route: "other" },
      { ...good, phase: "unknown" },
      { ...good, phase: "visible" },
      { ...good, route: "github" },
      { ...good, route: "github", phase: "github", dispatch: "sent" },
      { ...good, dispatch: "pending" },
      { ...good, request_id: "x" },
      { ...good, theme: undefined },
      { ...good, theme: "<b>" },
      { ...good, hold: undefined },
      { ...good, epoch: 0 },
      { ...good, epoch: "1" },
      { ...good, heartbeat_at: null },
      { ...good, accepted_at: Number.NaN },
      { ...good, stuck: true },
    ];
    expect(isOpenRow(good)).toBe(true);
    for (const row of bad) {
      expect(isOpenRow(row)).toBe(false);
      w.state.map.set("inflight:theme-1", row);
      expect(await productionInflightBackend(w.ns).peek("theme-1")).toBeNull();
      await w.counter.alarm();
      expect(w.row()).toBeUndefined();
    }
    for (const junk of [null, 7, "x", []]) expect(isOpenRow(junk)).toBe(false);
  });

  it("the sweep of the per-IP buckets keeps nothing without an expiry", async () => {
    const w = ledger();
    await w.take();
    w.state.map.set("ip:x", w.row());
    await QuotaLedger.sweepExpired(w.state.storage as never, T0, "ip:");
    expect(w.state.map.has("ip:x")).toBe(false);
  });
});

describe("stuck rows and the breaker", () => {
  const stuck = (w: ReturnType<typeof ledger>, state: RowState, over: Body = {}) =>
    w.call("stuck", { request_id: ID, epoch: 1, state, reason: "not_visible", ...over });

  it.each(OPEN)("%s: the mark and the breaker are one write", async (state) => {
    const w = ledger();
    await w.walk(state);
    pass(5);
    expect(await stuck(w, state)).toMatchObject({ changed: true, breaker_opened: true });
    expect(w.row()).toMatchObject({ stuck: { reason: "not_visible", at: T0 + 5 } });
    expect((await w.call("state")).breaker).toMatchObject({
      state: "open",
      reason: "stuck: not_visible",
      opened_at: T0 + 5,
      events: [{ at: T0 + 5, state: "open", by: "auto", request_id: ID }],
    });
    const half = ledger();
    await half.walk(state);
    const before = half.state.dump();
    half.state.failWrite = 2;
    await expect(stuck(half, state)).rejects.toThrow();
    expect(half.state.dump()).toEqual(before);
  });

  it("an automatic caller never marks a marked row again, whatever its reason", async () => {
    const w = ledger();
    await w.walk("committed");
    // By hand first, then the Workflow and the patrol with reasons of their own.
    pass(HEARTBEAT_STALE_MS);
    const byHand = { request_id: ID, epoch: 1, state: "committed", reason: "seen by hand" };
    expect(await w.call("mark_stuck", byHand)).toMatchObject({ changed: true });
    await w.reopen();
    const before = w.state.dump();
    for (const reason of ["not_visible", "pages_failed"]) {
      expect(await stuck(w, "committed", { reason })).toMatchObject({
        ok: true,
        changed: false,
        breaker_opened: false,
      });
    }
    expect(w.state.dump()).toEqual(before);
    expect(await w.breaker()).toBe("closed");
    // The operator's new finding is a decision, not a repeat.
    expect(await w.call("mark_stuck", { ...byHand, reason: "worse" })).toMatchObject({
      changed: true,
      breaker_opened: true,
    });
  });

  it("the same mark again does not reopen a closed breaker; a new one does", async () => {
    const w = ledger();
    await w.walk("applying");
    await stuck(w, "applying", { reason: "publisher_off" });
    await w.reopen();
    expect(await stuck(w, "applying", { reason: "publisher_off" })).toMatchObject({
      changed: false,
    });
    expect(await w.breaker()).toBe("closed");
    // Moving on clears the mark, so the next stop is a new one.
    await w.move("applying", "committed");
    expect(w.row()).not.toHaveProperty("stuck");
    expect(await stuck(w, "committed", { reason: "publisher_off" })).toMatchObject({
      breaker_opened: true,
    });
    expect(await w.breaker()).toBe("open");
  });

  it("closing by hand works on a stuck row only, and frees the theme", async () => {
    for (const state of ALL.filter((s) => s !== "closed")) {
      const w = ledger();
      await w.walk(state);
      const before = w.state.dump();
      expect(await w.close()).toMatchObject({ status: 409, error: "not_stuck" });
      expect(w.state.dump()).toEqual(before);
    }
    const w = ledger();
    await w.walk("committed");
    await stuck(w, "committed");
    expect(await w.close()).toMatchObject({ ok: true, closed_from: "committed" });
    expect(await w.call("lookup", { request_id: ID })).toMatchObject({
      row: { state: "closed", stuck: { reason: "not_visible" } },
    });
    expect((await w.call("state")).closures).toEqual([
      {
        at: T0,
        request_id: ID,
        state: "committed",
        stuck: "not_visible",
        reason: "checked by hand",
      },
    ]);
    expect(await w.breaker()).toBe("open"); // the row's close is not the breaker's
    expect(await productionInflightBackend(w.ns).peek("theme-1")).toBeNull();
    pass(INFLIGHT_TTL_MS);
    await w.counter.alarm();
    expect(w.row()).toBeUndefined();
    expectIndexed(w.state);
  });

  it.each([{}, "x", null, 7])("an unreadable closures log (%j) keeps no row open", async (bad) => {
    const w = ledger();
    await w.walk("committed");
    await stuck(w, "committed");
    w.state.map.set("route:closures", bad);
    expect(await w.call("state")).toMatchObject({ status: 200, closures: [] });
    expect(await w.close()).toMatchObject({ ok: true, closed_from: "committed" });
    expect((await w.call("state")).closures).toMatchObject([{ request_id: ID }]);
  });

  it("closing needs the state and epoch the operator read, and a reason", async () => {
    const w = ledger();
    await w.walk("applying");
    await stuck(w, "applying");
    const close = { request_id: ID, epoch: 1, state: "applying", reason: "ok" };
    for (const [over, status] of [
      [{ epoch: 2 }, 409],
      [{ state: "committed" }, 409],
      [{ reason: " " }, 400],
      [{ reason: undefined }, 400],
      [{ reason: "two\nlines" }, 400],
      [{ reason: "x".repeat(201) }, 400],
    ] as Array<[Body, number]>) {
      expect(await w.call("close_row", { ...close, ...over })).toMatchObject({ status });
    }
    expect(await w.call("close_row", close)).toMatchObject({ ok: true });
  });

  it("the operator marks a silent row, never one somebody works on", async () => {
    const w = ledger();
    await w.walk("building");
    const mark = { request_id: ID, epoch: 1, state: "building", reason: "nobody works on it" };
    expect(await w.call("mark_stuck", mark)).toMatchObject({ error: "still_working" });
    expect(await w.breaker()).toBe("closed");
    pass(HEARTBEAT_STALE_MS);
    expect(await w.call("mark_stuck", mark)).toMatchObject({ breaker_opened: true });
    expect((await w.call("state")).breaker).toMatchObject({ events: [{ by: "operator" }] });
    expect(await w.close()).toMatchObject({ ok: true });
  });

  it("closing the breaker needs a reason and the seq that was read", async () => {
    const w = ledger();
    await w.call("breaker_open", { reason: "first" });
    pass(1_000);
    await w.call("trip", { reason: "pages_failed_twice", request_id: ID });
    expect(await w.call("breaker_close", { seq: 1, reason: "fixed" })).toMatchObject({
      status: 409,
      error: "seq_mismatch",
      breaker: { state: "open", seq: 2, reason: "first", opened_at: T0 },
    });
    expect(await w.call("breaker_close", { seq: 2 })).toMatchObject({ status: 400 });
    expect(await w.breaker()).toBe("open");
    expect(await w.call("breaker_close", { seq: 2, reason: "fixed" })).toMatchObject({
      breaker: {
        state: "closed",
        seq: 3,
        events: [
          { by: "operator", reason: "first" },
          { by: "auto", reason: "pages_failed_twice", request_id: ID },
          { state: "closed", by: "operator", reason: "fixed", at: T0 + 1_000 },
        ],
      },
    });
    expect(await w.call("breaker_close", { seq: 3, reason: "again" })).toMatchObject({
      status: 409,
      error: "already_closed",
    });
  });

  it("trip takes the known reasons only", async () => {
    const w = ledger();
    for (const reason of ["Theme 1", "stuck", undefined]) {
      expect(await w.call("trip", { reason, request_id: ID })).toMatchObject({ status: 400 });
    }
    // A cause that names nothing could not be told from the next one.
    for (const about of [{}, { run_id: "1" }, { run_id: -1 }, { request_id: "x", run_id: 1 }])
      expect(await w.call("trip", { reason: "pages_failed_twice", ...about })).toMatchObject({
        status: 400,
      });
    expect(await w.breaker()).toBe("closed");
    for (const reason of ["prod_commit_unresolved", "prod_commit_superseded"]) {
      expect(await w.call("trip", { reason, request_id: ID })).toMatchObject({ status: 200 });
    }
    expect(await w.breaker()).toBe("open");
  });

  it("the same cause trips once: no new seq, and a closed breaker stays closed", async () => {
    const w = ledger();
    const unresolved = { reason: "prod_commit_unresolved", request_id: ID };
    const pages = { reason: "pages_failed_twice", request_id: ID, run_id: 7 };
    // Two causes seen at every look of the patrol, in turn.
    for (const cause of [unresolved, pages])
      expect(await w.call("trip", cause)).toMatchObject({ changed: true });
    const before = w.state.dump();
    for (const cause of [unresolved, pages, unresolved])
      expect(await w.call("trip", cause)).toMatchObject({ changed: false, breaker_opened: false });
    expect(w.state.dump()).toEqual(before);
    await w.reopen();
    // Forgotten by the log of 20 events, not by the breaker.
    for (let i = 0; i < 12; i += 1) {
      await w.call("breaker_open", { reason: `drill ${i}` });
      await w.reopen();
    }
    for (const cause of [unresolved, pages])
      expect(await w.call("trip", cause)).toMatchObject({ changed: false });
    expect(await w.breaker()).toBe("closed");
    // Another run, another request or another reason is a new cause.
    for (const cause of [
      { ...pages, run_id: 8 },
      { ...unresolved, request_id: id(2) },
      { ...unresolved, reason: "prod_commit_superseded" },
    ]) {
      expect(await w.call("trip", cause)).toMatchObject({ changed: true, breaker_opened: true });
      await w.reopen();
    }
  });

  it("an unreadable memory of causes tells once more", async () => {
    const w = ledger();
    const cause = { reason: "pages_failed_twice", run_id: 7 };
    await w.call("trip", cause);
    const stored = w.state.map.get("route:breaker") as Body;
    w.state.map.set("route:breaker", { ...stored, trips: "x" });
    expect(await w.call("trip", cause)).toMatchObject({ changed: true });
    expect(await w.call("trip", cause)).toMatchObject({ changed: false });
  });

  it("the trip reasons can not go through an automatic stuck mark", async () => {
    const w = ledger();
    await w.walk("committed");
    const before = w.state.dump();
    for (const reason of TRIP_REASONS)
      expect(
        await w.call("stuck", { request_id: ID, epoch: 1, state: "committed", reason }),
      ).toMatchObject({ status: 400, error: "use_trip" });
    expect(w.state.dump()).toEqual(before);
  });

  it("an automatic mark on a marked row answers the stored reason and logs the new one", async () => {
    const w = ledger();
    await w.walk("committed");
    const mark = { request_id: ID, epoch: 1, state: "committed" };
    await w.call("stuck", { ...mark, reason: "not_visible" });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await w.call("stuck", { ...mark, reason: "not_visible" })).toMatchObject({
      changed: false,
      stuck: "not_visible",
    });
    expect(log).not.toHaveBeenCalled();
    expect(await w.call("stuck", { ...mark, reason: "publisher_off" })).toMatchObject({
      changed: false,
      stuck: "not_visible",
    });
    expect(log.mock.calls).toEqual([[`route ledger: ${ID} already stuck, now publisher_off`]]);
    log.mockRestore();
    expect(w.row()).toMatchObject({ stuck: { reason: "not_visible" } });
  });

  it("nothing but breaker_close closes it", async () => {
    const w = ledger();
    await w.walk("applying");
    await w.call("breaker_open", { reason: "drill" });
    await w.move("applying", "committed");
    await w.move("committed", "visible");
    pass(60 * DAY);
    await w.counter.alarm();
    await w.take(2);
    expect(await w.breaker()).toBe("open");
  });
});

describe("alerts: what is due until somebody says it was sent", () => {
  const due = async (w: ReturnType<typeof ledger>) => {
    const light = await w.call("breaker");
    const full = await w.call("state");
    expect(light.alert_due).toBe(full.alert_due);
    expect(light.seq).toBe((full.breaker as Body).seq);
    return light.alert_due;
  };

  it("an opening whose answer was lost stays due until it is recorded", async () => {
    const w = ledger();
    expect(await due(w)).toBe(false);
    await w.walk("committed");
    const mark = { request_id: ID, epoch: 1, state: "committed", reason: "not_visible" };
    await w.call("stuck", mark); // the answer is lost
    expect(await w.call("stuck", mark)).toMatchObject({ breaker_opened: false });
    expect(await due(w)).toBe(true);
    pass(DAY);
    await w.counter.alarm();
    expect(await due(w)).toBe(true);
    expect(await w.call("breaker_alerted", { seq: 1 })).toEqual({
      status: 200,
      ok: true,
      changed: true,
      alerted_seq: 1,
      alert_due: false,
    });
    expect(await due(w)).toBe(false);
    expect(await w.breaker()).toBe("open"); // telling somebody closes nothing
  });

  it.each(["hand-offs", "trip", "breaker_open"])("every way to open it is due: %s", async (how) => {
    const w = ledger();
    if (how === "trip") await w.call("trip", { reason: "pages_failed_twice", request_id: ID });
    else if (how === "breaker_open") await w.call("breaker_open", { reason: "drill" });
    else {
      for (const n of [1, 2, 3]) {
        await w.take(n);
        await w.move("accepted", "github:pending", {}, n);
      }
    }
    expect(await due(w)).toBe(true);
  });

  it("a further reason while open is due again; the older alert does not cover it", async () => {
    const w = ledger();
    await w.call("trip", { reason: "pages_failed_twice", request_id: ID });
    // Read as seq 1; a second reason lands before the alert is recorded.
    await w.call("trip", { reason: "prod_commit_unresolved", request_id: ID });
    expect(await w.call("breaker_alerted", { seq: 1 })).toMatchObject({
      changed: true,
      alert_due: true,
    });
    expect(await due(w)).toBe(true);
    await w.call("breaker_alerted", { seq: 2 });
    expect(await due(w)).toBe(false);
  });

  it("only moves forward: a repeated or late call changes nothing", async () => {
    const w = ledger();
    await w.call("trip", { reason: "pages_failed_twice", run_id: 1 });
    await w.call("trip", { reason: "pages_failed_twice", run_id: 2 });
    const both = await Promise.all([
      w.call("breaker_alerted", { seq: 2 }),
      w.call("breaker_alerted", { seq: 2 }),
    ]);
    expect(both.map((a) => a.changed)).toEqual([true, false]);
    const before = w.state.dump();
    expect(await w.call("breaker_alerted", { seq: 1 })).toMatchObject({
      changed: false,
      alerted_seq: 2,
      alert_due: false,
    });
    expect(w.state.dump()).toEqual(before);
  });

  it("cannot silence an opening that has not happened, nor one it cannot name", async () => {
    const w = ledger();
    expect(await w.call("breaker_alerted", { seq: 1 })).toMatchObject({
      status: 409,
      error: "seq_ahead",
      seq: 0,
    });
    for (const seq of [undefined, "1", -1, 1.5, null]) {
      expect(await w.call("breaker_alerted", { seq })).toMatchObject({ status: 400 });
    }
    expect(w.state.dump()).toEqual({});
  });

  it("closed is not due; the next opening is, and the mark survives both", async () => {
    const w = ledger();
    await w.call("trip", { reason: "pages_failed_twice", request_id: ID });
    await w.call("breaker_alerted", { seq: 1 });
    await w.reopen();
    expect(await due(w)).toBe(false);
    expect((await w.call("state")).breaker).toMatchObject({ seq: 2, alerted_seq: 1 });
    await w.call("trip", { reason: "tests_failed_after_publish", request_id: ID });
    expect((await w.call("state")).breaker).toMatchObject({ seq: 3, alerted_seq: 1 });
    expect(await due(w)).toBe(true);
    await w.reopen(); // nobody was told; the operator closed it himself
    expect(await due(w)).toBe(false);
  });

  it("an unreadable breaker, or an unreadable mark, is due", async () => {
    const w = ledger();
    w.state.map.set("route:breaker", "x");
    expect(await due(w)).toBe(true);
    expect(await w.call("breaker_alerted", { seq: 0 })).toMatchObject({ alert_due: false });
    expect(await due(w)).toBe(false);
    expect((await w.call("state")).breaker).toMatchObject({ state: "open", reason: "unreadable" });
    await w.call("trip", { reason: "pages_failed_twice", request_id: ID });
    w.state.map.set("route:breaker", {
      ...(w.state.map.get("route:breaker") as Body),
      alerted_seq: "9",
    });
    expect(await due(w)).toBe(true);
  });
});

describe("the counters outside the rows", () => {
  const handOver = async (w: ReturnType<typeof ledger>, n: number, reason: string) => {
    await w.walk("building", n);
    const answer = await w.move("building", "github:pending", { reason }, n);
    await w.move("github:pending", "github:sent", {}, n);
    return answer;
  };

  it("three counted hand-offs in a row open the breaker, rows long gone", async () => {
    const w = ledger();
    expect(await handOver(w, 1, "a_failed")).toMatchObject({ breaker_opened: false });
    pass(2 * 3_600_000);
    await w.counter.alarm();
    expect(w.row(1)).toBeUndefined();
    await handOver(w, 2, "gate_not_pass");
    pass(2 * 3_600_000);
    await w.counter.alarm();
    expect(await handOver(w, 3, "timed_out")).toMatchObject({ breaker_opened: true });
    expect((await w.call("state")).breaker).toMatchObject({ reason: "handoffs_in_a_row" });
    // Closing starts the count again: one more hand-off does not reopen it.
    await w.reopen();
    expect(await handOver(w, 4, "a_failed")).toMatchObject({ breaker_opened: false });
  });

  it.each(["slot_busy", "image_stale", "code_drift", "breaker_open"])(
    "%s neither counts nor resets",
    async (reason) => {
      const w = ledger();
      await handOver(w, 1, "a_failed");
      await handOver(w, 2, "a_failed");
      expect(await handOver(w, 3, reason)).toMatchObject({ breaker_opened: false });
      expect((await w.call("state")).outcomes).toMatchObject({ handoffs_in_a_row: 2 });
      expect(await handOver(w, 4, "a_failed")).toMatchObject({ breaker_opened: true });
    },
  );

  it("only the route's own publication resets the count", async () => {
    const w = ledger();
    await handOver(w, 1, "a_failed");
    await handOver(w, 2, "a_failed");
    await w.walk("applying", 3);
    await w.move("applying", "committed", { by: "other" }, 3);
    await w.move("committed", "visible", {}, 3);
    expect((await w.call("state")).outcomes).toMatchObject({ handoffs_in_a_row: 2 });
    await w.walk("applying", 4);
    await w.move("applying", "committed", {}, 4);
    expect((await w.call("state")).outcomes).toMatchObject({ handoffs_in_a_row: 0 });
  });

  it("13 of the last 50 runs that started A: reported, and opens nothing", async () => {
    const w = ledger();
    let n = 0;
    const run = async (to: RowState, reason?: string) => {
      n += 1;
      if (n % 10 === 1 && n > 1) pass(DAY * (n % 100 === 1 ? 31 : 1));
      await w.walk("building", n);
      await w.move("building", to, reason ? { reason } : {}, n);
      if (to === "github:pending") await w.move(to, "github:sent", {}, n);
      if ((await w.breaker()) === "open") await w.reopen();
    };
    for (let i = 0; i < 12; i += 1) await run("github:pending", "not_fast_forward");
    expect((await w.call("state")).outcomes).toMatchObject({
      runs: 12,
      not_fast_forward: 12,
      not_fast_forward_line_reached: false,
    });
    await run("github:pending", "not_fast_forward");
    expect((await w.call("state")).outcomes).toMatchObject({
      not_fast_forward_line_reached: true,
    });
    for (let i = 0; i < 38; i += 1) await run("suppressed");
    expect((await w.call("state")).outcomes).toMatchObject({ runs: 50, not_fast_forward: 12 });
    // Handed over before A started: not one of the 50.
    n += 1;
    await w.take(n);
    await w.move("accepted", "github:pending", { reason: "image_stale" }, n);
    expect((await w.call("state")).outcomes).toMatchObject({ runs: 50, not_fast_forward: 12 });
  });
});

it("an unknown op writes nothing", async () => {
  const w = ledger();
  expect(await w.call("nope" as RouteOp)).toMatchObject({ status: 404 });
  expect(w.state.dump()).toEqual({});
});
