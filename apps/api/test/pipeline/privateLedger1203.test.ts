// #1203 (design 58 §5.4, §6.3, §7.2): the private ledger and its patrol. Real: the
// Durable Object class, its rules and alarm, both Container slots, the cost permit, the
// public routes, the public ledger and its patrol. Fake: the platform under them.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/app.js";
import {
  productionInflightBackend,
  productionThemeRouteBackend,
  QuotaCounter,
} from "../../src/durable/quota-object.js";
import { clearRunStatusCache } from "../../src/lib/run-status.js";
import {
  PRIVATE_RESERVE,
  permitSize,
  privateReserve,
  reportPermit,
  takePermit,
} from "../../src/pipeline/cost-permit.js";
import {
  PRIVATE_BUILD_LIMIT_MS,
  PRIVATE_DAY_ATTEMPTS_MAX,
  PRIVATE_DAY_MAX,
  PRIVATE_MONTH_MAX,
  PRIVATE_WAIT_LIMIT_MS,
  type PrivatePatrolHands,
  patrolPrivate,
} from "../../src/pipeline/private-ledger.js";
import { PRIVATE_HOLD_MS, privatePair } from "../../src/pipeline/private-pair.js";
import { routedSpecs } from "../../src/pipeline/routed-runs.js";
import { FakeDoState, namespaceOf } from "../helpers/fakeDoState.js";
import { parseJsonc } from "../helpers/jsonc.js";
import { createWorld } from "../theme-route/world.js";
import { privateId, privateWorld, SHA, THEME } from "./private-world.js";
import { ask, fill, MIN, memory, T0, view, world } from "./slot-world.js";

vi.mock("cloudflare:workers", () => {
  class Base {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  }
  return { DurableObject: class extends Base {}, WorkerEntrypoint: class extends Base {} };
});
const code = vi.hoisted(() => ({ open: true, form: true }));
vi.mock("../../src/pipeline/private-switch.js", () => ({
  get PRIVATE_BUILDS_OPEN() {
    return code.open;
  },
}));
vi.mock("../../src/pipeline/private-pair.js", async (original) => {
  const real = await original<typeof import("../../src/pipeline/private-pair.js")>();
  return {
    ...real,
    privatePair: (slot: Parameters<typeof real.privatePair>[0]) => {
      const pair = real.privatePair(slot);
      if (!code.form) return pair;
      const late = import("./private-world.js").then((m) => m.withRunForm(pair, slot));
      return {
        ...pair,
        start: async (s: never) => (await late).start(s),
        verify: async (s: never) => (await late).verify(s),
      };
    },
  };
});

const HOUR = 60 * MIN;
const lines: string[] = [];
const outside = vi.fn(async () => new Response("{}"));
beforeEach(() => {
  Object.assign(code, { open: true, form: true });
  lines.length = 0;
  outside.mockClear();
  vi.useFakeTimers({ now: T0, toFake: ["Date"] });
  for (const level of ["log", "warn", "error", "info"] as const)
    vi.spyOn(console, level).mockImplementation((...l: unknown[]) => void lines.push(l.join(" ")));
  vi.stubGlobal("fetch", outside);
});
afterEach(() => {
  // Whatever a test did: nothing went out, and no line names the theme.
  const seen = [outside.mock.calls.length, lines.filter((l) => /secret/i.test(l))];
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  expect(seen).toEqual([0, []]);
});

const ENDED = { v: 1, state: "ended", month: "2027-01" };
const given = (how: string, why: string | null = null) => ({ ...ENDED, used: false, how, why });
const used = (how: string, why: string | null = null) => ({ ...ENDED, used: true, how, why });

// ------------------------------------------------------------ one build

describe("#1203: one build", () => {
  it("accepted, its turn, built, checked, finished: counted once, and its number is gone", async () => {
    const p = privateWorld();
    const yes = await p.accept(1);
    const build = p.build(1);
    expect(yes).toEqual({ ok: true, build_id: build });
    expect(build).not.toContain(privateId(1).slice(8));
    expect(p.row(1)?.state).toBe("waiting");
    expect(await p.turn(1)).toEqual({ ok: true, go: true, build_id: build });
    expect(p.holds()).toEqual([true, true]);
    expect(await p.start(1)).toEqual({ ok: true });
    await p.pass(90_000);
    expect(await p.verify(1)).toEqual({ ok: true });
    expect([p.s0.starts.length, p.s1.starts.length]).toEqual([1, 1]);
    expect(await p.ledger.look({ request_id: privateId(1) })).toMatchObject({
      state: "building",
      pair: { a: { running: true, ended: false }, v: { running: true } },
    });
    // The theme went to the Container and is nowhere in the ledger.
    expect(JSON.stringify([...p.store])).not.toMatch(/secret/i);
    await p.s0.exit(0);
    await p.s1.exit(0);
    expect(await p.finish(1)).toEqual({
      ok: true,
      settled: true,
      how: "finished",
      why: null,
      used: true,
    });
    expect(p.row(1)).toEqual(used("finished"));
    expect(JSON.stringify([...p.store])).not.toContain(build);
    expect(p.holds()).toEqual([false, false]);
    expect(await p.used()).toBe(1);
  });

  it("the same call again, a lost answer and a new instance change nothing", async () => {
    const p = privateWorld();
    const first = await p.accept(1);
    p.evict();
    expect(await p.accept(1)).toEqual(first);
    await Promise.all([p.accept(2), p.accept(2), p.accept(2)]);
    expect(await p.used()).toBe(2);
    expect((await p.ledger.state()).today).toBe(2);
    await p.turn(1);
    p.evict();
    expect(await p.turn(1)).toMatchObject({ go: true });
    await p.start(1);
    p.evict();
    expect(await p.turn(1)).toMatchObject({ go: true });
    const [one, two] = [await p.finish(1), await p.finish(1)];
    expect(two).toEqual(one);
    // An end never becomes another one.
    expect(await p.cancel(1)).toEqual(one);
    expect(await p.fail(1, "lost")).toEqual(one);
    expect(await p.accept(1)).toEqual({ ok: false, error: "closed" });
    expect(await p.start(1)).toEqual({ ok: false, error: "closed" });
    expect(await p.used()).toBe(2);
  });

  it("the start's answer is lost: the count is used and the run is found again", async () => {
    const p = privateWorld();
    await p.accept(1);
    await p.turn(1);
    p.lose("s0", "start", true);
    expect(await p.start(1)).toEqual({
      ok: false,
      error: "unavailable",
      again: true,
      why: "no_answer",
    });
    expect(p.row(1)).toMatchObject({ state: "building", launched: 1 });
    expect(await p.ledger.look({ request_id: privateId(1) })).toMatchObject({
      pair: { a: { running: true } },
    });
    expect(p.s0.starts).toHaveLength(1);
  });

  it("a start that launched nothing gives the count back; one that may work later keeps its turn", async () => {
    const p = privateWorld();
    await p.accept(1);
    await p.turn(1);
    p.s0.state.failStart = true;
    expect(await p.start(1)).toMatchObject({ ok: false, again: false, why: "start_failed" });
    expect(p.row(1)).toEqual(given("failed", "start_failed"));
    await p.pass(10 * MIN);
    p.s0.state.failStart = false;
    await p.accept(2);
    await p.turn(2);
    vi.spyOn(p.s0.object, "costTake").mockRejectedValueOnce(new Error("away"));
    expect(await p.start(2)).toMatchObject({ again: true, why: "cost_permit_unavailable" });
    expect(p.row(2)).toMatchObject({ state: "turn" });
    expect(p.row(2)?.launched).toBe(0);
    await p.settle();
    expect(await p.start(2)).toEqual({ ok: true });
  });

  it("two starts at once: the one that is refused does not give back what the other used", async () => {
    const p = privateWorld();
    await p.accept(1);
    await p.turn(1);
    const both = await Promise.all([p.start(1), p.start(1)]);
    expect(both.map((a) => a.ok).sort()).toEqual([false, true]);
    expect(p.s0.starts).toHaveLength(1);
    expect(p.row(1)).toMatchObject({ state: "building", launched: 1 });
    // Asked once more, the slot refuses; the build goes on.
    expect(await p.start(1)).toMatchObject({ ok: false });
    expect(await p.cancel(1)).toMatchObject({ used: true });
  });

  it("a wrong number, reason or order is refused and writes nothing", async () => {
    const p = privateWorld();
    for (const id of [
      privateId(1).replace("private", "theme"),
      privateId(1).replace("private", "rehearsal"),
      `${privateId(1)}\n`,
      THEME,
      "",
    ]) {
      expect(await p.ledger.accept({ request_id: id, month_cap: 15 })).toMatchObject({ ok: false });
      expect(await p.ledger.cancel({ request_id: id })).toMatchObject({ ok: false });
      expect(await p.ledger.turn({ request_id: id })).toMatchObject({ ok: false });
    }
    expect(p.store.size).toBe(0);
    await p.accept(1);
    expect(await p.start(1)).toEqual({ ok: false, error: "not_building" });
    expect(await p.finish(1)).toEqual({ ok: false, error: "not_building" });
    for (const reason of ["start_failed", "waited_too_long", "toString", THEME])
      expect(await p.fail(1, reason)).toEqual({ ok: false, error: "invalid_request" });
    expect(p.row(1)?.state).toBe("waiting");
  });
});

// ------------------------------------------------------------ the count

describe("#1203: the month's count", () => {
  it("cancelled while waiting or at its turn: back, once, however often it is said", async () => {
    const p = privateWorld();
    for (const n of [1, 2, 3]) await p.accept(n);
    await p.turn(1);
    expect(await p.used()).toBe(3);
    for (let i = 0; i < 3; i += 1)
      for (const n of [1, 2])
        expect(await p.cancel(n)).toMatchObject({ settled: true, used: false });
    await p.pass(20 * MIN - 1);
    expect(p.row(1)).toEqual(given("cancelled"));
    expect(p.holds()).toEqual([false, false]);
    expect(await p.used()).toBe(0); // 3 was silent, too
    expect((await p.ledger.state()).today).toBe(0);
  });

  it("cancelled while building: stopped, and the count stays used", async () => {
    const p = privateWorld();
    await p.building(1);
    expect(await p.cancel(1)).toMatchObject({ settled: true, used: true });
    expect(p.s0.state.running).toBe(false);
    expect(p.holds()).toEqual([false, false]);
    expect(await p.used()).toBe(1);
  });

  it("cancelled before it arrives: it never starts", async () => {
    const p = privateWorld();
    await p.cancel(1);
    expect(await p.accept(1)).toEqual({ ok: false, error: "closed" });
    expect(await p.used()).toBe(0);
    expect(await p.usd()).toBe(5);
  });

  it("cancelled while the money or the slots are being asked", async () => {
    const p = privateWorld();
    const [no] = await Promise.all([p.accept(1), p.cancel(1)]);
    expect(no).toEqual({ ok: false, error: "closed" });
    await p.accept(2);
    const [turn] = await Promise.all([p.turn(2), p.cancel(2)]);
    expect(turn).toMatchObject({ ok: false, error: "closed" });
    expect([p.row(1), p.row(2)]).toEqual([given("cancelled"), given("cancelled")]);
    expect(p.holds()).toEqual([false, false]);
    expect(await p.usd()).toBe(5);
  });

  it("the month it was accepted in pays and gets it back", async () => {
    const p = privateWorld();
    vi.setSystemTime(Date.parse("2027-01-31T23:58:00Z"));
    await p.accept(1);
    await p.accept(2);
    await p.building(1);
    await p.pass(4 * MIN);
    await p.accept(3);
    expect(await p.ledger.state()).toMatchObject({ month: "2027-02", used: 1, today: 1 });
    // The money too: January's reservation pays for a run of February.
    await p.verify(1);
    expect(p.rows("cost-month:2027-01")).toHaveLength(4);
    await p.cancel(2);
    await p.cancel(2);
    expect(p.row(2)).toEqual(given("cancelled"));
    expect(await p.ledger.state()).toMatchObject({ used: 1, today: 1 });
    await p.finish(1);
    expect(await p.ledger.state()).toMatchObject({ used: 1 });
  });

  it("stops at the month's, the administrator's and the day's limit", async () => {
    const p = privateWorld("enforce");
    vi.spyOn(p.s0.object, "costReserve").mockResolvedValue({ ok: true });
    for (let n = 1; n <= PRIVATE_DAY_MAX; n += 1) expect((await p.accept(n)).ok).toBe(true);
    expect(await p.accept(99)).toEqual({ ok: false, error: "day_full" });
    expect(await p.accept(99, 10)).toEqual({ ok: false, error: "month_full" });
    for (const cap of [PRIVATE_MONTH_MAX + 1, -1, 1.5, Number.NaN, "15" as never])
      expect(await p.accept(99, cap)).toEqual({ ok: false, error: "unavailable" });
    vi.setSystemTime(T0 + 24 * HOUR);
    for (let n = 11; n <= PRIVATE_MONTH_MAX; n += 1) expect((await p.accept(n)).ok).toBe(true);
    expect(await p.accept(99)).toEqual({ ok: false, error: "month_full" });
    // No refusal left a row or a count.
    expect(p.row(99)).toBeUndefined();
    await p.cancel(15);
    expect((await p.accept(99)).ok).toBe(true);
  });

  it("50 requests a day reach the cost ledger, given back or not; the next day works", async () => {
    const p = privateWorld();
    for (let n = 1; n <= PRIVATE_DAY_ATTEMPTS_MAX; n += 1) {
      const yes = await p.accept(n);
      expect(yes.ok, `${n}`).toBe(true);
      // Repeated while it is open, and after its end: the same request.
      expect(await p.accept(n)).toEqual(yes);
      await p.cancel(n);
      expect(await p.accept(n)).toEqual({ ok: false, error: "closed" });
    }
    const full = { used: 0, today: 0, attempts_today: 50, attempts_max: 50 };
    expect(await p.ledger.state()).toMatchObject(full);
    const asked = vi.spyOn(p.s0.object, "costReserve");
    const rows = p.rows().length;
    expect(rows).toBe(PRIVATE_DAY_ATTEMPTS_MAX);
    expect(await p.accept(51)).toEqual({ ok: false, error: "day_full" });
    p.evict();
    expect(await p.accept(51)).toEqual({ ok: false, error: "day_full" });
    expect([p.row(51), p.rows().length, asked.mock.calls.length]).toEqual([undefined, rows, 0]);
    vi.setSystemTime(Date.parse("2027-01-11T00:00:00Z") - 1);
    expect(await p.accept(51)).toEqual({ ok: false, error: "day_full" });
    vi.setSystemTime(Date.parse("2027-01-11T00:00:00Z"));
    expect((await p.accept(51)).ok).toBe(true);
    expect(await p.ledger.state()).toMatchObject({ today: 1, attempts_today: 1 });
  });

  it("one the cost step refused is an attempt too; one refused before it is not", async () => {
    const p = privateWorld();
    vi.spyOn(p.s0.object, "costReserve").mockResolvedValue({ ok: false, error: "cost_busy" });
    for (const n of [1, 1, 2]) await p.accept(n);
    for (let i = 0; i < 3; i += 1) await p.accept(3, 0);
    expect(await p.ledger.state()).toMatchObject({ today: 0, attempts_today: 2 });
    p.store.set("attempts", { day: 5 });
    expect(await p.accept(4)).toEqual({ ok: false, error: "day_full" });
  });

  it("ended rows say the month, never a time or the build, and go after the next month", async () => {
    const p = privateWorld();
    await p.building(1);
    await p.finish(1);
    await p.pass(HOUR);
    expect(Object.keys(p.row(1)!).sort()).toEqual(["how", "month", "state", "used", "v", "why"]);
    vi.setSystemTime(Date.parse("2027-02-28T12:00:00Z"));
    await p.ledger.alarm();
    expect(p.row(1)).toBeDefined();
    vi.setSystemTime(Date.parse("2027-03-01T12:00:00Z"));
    await p.ledger.alarm();
    expect(p.row(1)).toBeUndefined();
    expect(p.box.alarm).toBeNull();
  });

  it("the other side's questions: who has a share, and which builds failed", async () => {
    const p = privateWorld();
    await p.accept(1);
    await p.accept(2);
    await p.cancel(2);
    await p.building(1);
    await p.fail(1, "checks_failed");
    const ids = [1, 2, 3].map(privateId);
    expect(await p.ledger.known(ids)).toEqual(new Set([privateId(1)]));
    expect(await p.ledger.failed(ids)).toEqual(new Map([[privateId(1), "checks_failed"]]));
    // Unreadable is an error, never "not known": that would give a count back.
    p.store.set(`row:${privateId(3)}`, { v: 2 });
    await expect(p.ledger.known(ids)).rejects.toThrow("private ledger unreadable");
    await expect(p.accept(4)).rejects.toThrow("private ledger unreadable");
  });
});

// ------------------------------------------------------------ the money

describe("#1203: the cost permit", () => {
  it("without exactly `enforce` nothing is accepted, asked or written", async () => {
    for (const mode of [undefined, "off", "record", "Enforce", "enforce\n"]) {
      const p = privateWorld(mode);
      delete (mode === undefined ? p.env : {}).COST_PERMIT;
      p.evict();
      const asked = vi.spyOn(p.s0.object, "costReserve");
      expect(await p.accept(1), String(mode)).toEqual({ ok: false, error: "cost_not_enforced" });
      expect(asked).not.toHaveBeenCalled();
      expect(p.store.size).toBe(0);
    }
  });

  it("switched away from `enforce` later: no turn, and a slot starts no private run", async () => {
    const p = privateWorld();
    await p.accept(1);
    // A changed secret is a new version of the Worker: the object starts again.
    const set = (mode: string) => {
      p.env.COST_PERMIT = mode;
      p.evict();
    };
    set("record");
    expect(await p.turn(1)).toEqual({ ok: true, go: false, why: "paused" });
    set("enforce");
    await p.turn(1);
    set("record");
    expect(await p.start(1)).toMatchObject({ ok: false, why: "cost_permit_unavailable" });
    expect(p.s0.starts).toEqual([]);
  });

  it("holds the worst case of the build and its expansion in one step, as `private`", async () => {
    const p = privateWorld();
    // Past the month's free CPU and memory: about $0.39 less the disk.
    const late = privateWorld();
    late.fillTo(0.5);
    const before = await late.usd();
    await late.accept(1);
    expect((await late.usd()) - before).toBeGreaterThan(0.37);
    expect((await late.usd()) - before).toBeLessThan(0.39);
    p.fillTo(0.9);
    await p.accept(1);
    expect(p.rows().at(-1)).toMatchObject({ kind: "private", state: "held" });
    await p.accept(2);
    expect(await p.accept(3)).toEqual({ ok: false, error: "cost_busy" });
    expect(p.row(3)).toEqual(given("refused", "cost_busy"));
    expect(await p.used()).toBe(2);
    // Accepted work goes on although the month is full, and costs nothing more.
    const full = await p.usd();
    await p.turn(1);
    expect(await p.start(1)).toEqual({ ok: true });
    expect(await p.verify(1)).toEqual({ ok: true });
    expect(await p.usd()).toBe(full);
    // Two reservations and two runs; the refused one is given back.
    const held = p.rows().filter((row) => row.state === "held");
    expect(held.map((row) => row.kind)).toEqual(Array(4).fill("private"));
  });

  it("five at once in an empty month: the fifth is told to try again, and fits when one ends", async () => {
    const p = privateWorld();
    for (const n of [1, 2, 3, 4]) expect((await p.accept(n)).ok).toBe(true);
    expect(await p.accept(5)).toEqual({ ok: false, error: "cost_busy" });
    expect(await p.accept(5)).toEqual({ ok: false, error: "cost_busy" });
    expect(p.row(5)).toEqual(given("refused", "cost_busy"));
    expect(await p.used()).toBe(4);
    await p.building(1);
    await p.finish(1);
    // That number is over; the person's next request has a new one.
    expect((await p.accept(6)).ok).toBe(true);
  });

  it("`cost_ceiling` only when finished work alone leaves no room; public runs get no new word", () => {
    const day = "2027-01-10";
    for (const [below, error] of [
      [0.1, "cost_ceiling"],
      [0.5, "cost_busy"],
    ] as const) {
      const kv = memory();
      fill(kv, below);
      expect(takePermit(kv, privateReserve("a", day), true, T0).ok).toBe(below === 0.5);
      // Open work does not turn a used up month into a busy one.
      takePermit(kv, { ...ask("open"), ms: 1 }, true, T0);
      const no = takePermit(kv, privateReserve("b", day), true, T0);
      expect(no).toEqual({ ok: false, error });
      const run = { ...ask("run"), ms: 90 * MIN };
      expect(takePermit(kv, run, true, T0)).toEqual({ ok: false, error: "cost_ceiling" });
    }
  });

  it("both runs and both of the expansion fit, each once; a fifth or a longer one does not", () => {
    const kv = memory();
    const day = "2027-01-10";
    const ask = (i: number, over = {}) => ({
      id: `r${i}`,
      kind: "private" as const,
      at: T0,
      group: "b",
      ...PRIVATE_RESERVE[i % 4]!,
      ...over,
    });
    expect(takePermit(kv, ask(0), true, T0)).toEqual({ ok: false, error: "permit_closed" });
    takePermit(kv, privateReserve("b", day), true, T0);
    const held = view(kv).counted_usd;
    expect(takePermit(kv, ask(0, { ms: 31 * MIN }), true, T0).ok).toBe(false);
    expect(takePermit(kv, ask(0, { group: "other" }), true, T0).ok).toBe(false);
    for (const i of [0, 1, 2, 3])
      expect(takePermit(kv, ask(i), true, T0), `${i}`).toEqual({ ok: true });
    expect(view(kv).counted_usd).toBe(held);
    expect(takePermit(kv, ask(4), true, T0).ok).toBe(false);
    // One that was not launched gives its part back.
    reportPermit(kv, ask(1), { state: "released", ms: 0 });
    expect(takePermit(kv, ask(5), true, T0)).toEqual({ ok: true });
    reportPermit(kv, privateReserve("b", day), { state: "released", ms: 0 });
    expect(takePermit(kv, privateReserve("b", day), true, T0).ok).toBe(false);
    expect(view(kv).runs.private).toEqual({ held: 4, settled: 0 });
    expect(permitSize("2cpu-4gib")).toEqual(PRIVATE_RESERVE[0]!.size);
  });

  it("no answer about the money: refused, and whatever was held is given back", async () => {
    for (const acted of [true, false]) {
      const p = privateWorld();
      p.lose("s0", "costReserve", acted);
      expect(await p.accept(1)).toEqual({ ok: false, error: "unavailable" });
      expect(p.row(1)).toEqual(given("refused", "unavailable"));
      expect(p.rows().map((r) => r.state)).toEqual(["released"]);
      expect(await p.used()).toBe(0);
    }
  });

  it("a crash before the money's answer: the patrol gives both back", async () => {
    const p = privateWorld();
    vi.spyOn(p.s0.object, "costReserve").mockReturnValueOnce(new Promise(() => {}));
    void p.accept(1);
    await null;
    p.evict();
    const build = p.build(1);
    expect(p.row(1)?.state).toBe("reserving");
    expect(await p.turn(1)).toMatchObject({ go: false, why: "reserving" });
    await p.pass(16 * MIN);
    expect(p.row(1)).toEqual(given("failed", "lost"));
    // The ask that was on its way is refused when it arrives.
    expect(await p.s0.object.costReserve(build, "2027-01-10")).toMatchObject({ ok: false });
    expect(p.rows().map((row) => row.state)).toEqual(["released"]);
  });

  it("closing fails: the row stays and the patrol repeats it", async () => {
    const p = privateWorld();
    await p.accept(1);
    p.lose("s0", "costReserveClose", false);
    expect(await p.cancel(1)).toEqual({
      ok: true,
      settled: false,
      how: "cancelled",
      why: null,
      used: false,
    });
    expect(p.row(1)?.state).toBe("ending");
    expect(await p.accept(1)).toEqual({ ok: false, error: "closed" });
    await p.pass(5 * MIN);
    expect(p.row(1)).toEqual(given("cancelled"));
    expect(await p.usd()).toBe(5);
  });
});

// ------------------------------------------------------------ the slots

const visitor = (n: number, kind = "theme") => ({
  request_id: privateId(n).replace("private", kind),
  theme: "Public Theme",
  ...SHA,
});

describe("#1203: the two slots", () => {
  it("waits while a visitor or a rehearsal has one, then gets its turn", async () => {
    for (const kind of ["theme", "rehearsal"]) {
      vi.setSystemTime(T0);
      const p = privateWorld();
      await p.accept(1);
      expect(await p.routed.startSource(visitor(7, kind))).toMatchObject({ ok: true });
      expect(await p.turn(1)).toEqual({ ok: true, go: false, why: "slots" });
      await p.pass(80_000);
      await p.s0.exit(0);
      // Both slots are free, but the pair's second run is still to come.
      expect(await p.turn(1), kind).toEqual({ ok: true, go: false, why: "slots" });
      await p.pass(10_000);
      expect(await p.routed.start(visitor(7, kind))).toMatchObject({ ok: true });
      await p.pass(5 * MIN);
      expect(await p.turn(1)).toEqual({ ok: true, go: false, why: "slots" });
      expect(p.holds()).toEqual([false, false]);
      await p.s1.exit(0);
      expect(await p.turn(1)).toMatchObject({ go: true });
    }
  });

  it("the public path does not wait: a held slot is `busy` to it, and uses none of its day", async () => {
    const p = privateWorld();
    await p.accept(1);
    await p.turn(1);
    const own = visitor(7);
    for (const launched of [false, true]) {
      if (launched) await p.start(1);
      // A start that did not look first is not counted either.
      expect(await p.s0.object.startRouted(routedSpecs(own).a, own)).toMatchObject({ ok: false });
      for (const kind of ["theme", "rehearsal"]) {
        const no = await p.routed.startSource(visitor(7, kind));
        expect(no).toMatchObject({ ok: false, error: "busy" });
        expect(JSON.stringify(no)).not.toMatch(/secret|private/i);
      }
      const op = { runId: "op-1", lane: "background", args: ["--theme", "x"], slot: "shadow-1" };
      expect(await p.http("start", op)).toMatchObject({ status: 409, body: { error: "busy" } });
    }
    // Its look before a start says so, too.
    expect(await p.routed.status({ request_id: own.request_id })).toMatchObject({
      pairs_today: 0,
      a: { busy: true, holds: p.s0.record() ? "other" : "none" },
      v: { busy: true, holds: "none" },
    });
    await p.finish(1);
    expect(await p.routed.startSource(visitor(7))).toMatchObject({ ok: true });
  });

  it("both ask at the same moment: one of them gets both slots", async () => {
    const p = privateWorld();
    await p.accept(1);
    const [turn, pair] = await Promise.all([p.turn(1), p.routed.startSource(visitor(7))]);
    expect([(turn as { go?: boolean }).go, pair.ok].filter(Boolean)).toHaveLength(1);
    expect(p.holds()[0]).toBe((turn as { go?: boolean }).go);
  });

  it("private builds: one at a time, the oldest first, also when the younger asks more", async () => {
    const p = privateWorld();
    await p.accept(1);
    await p.pass(1);
    await p.accept(2);
    expect(await p.turn(2)).toEqual({ ok: true, go: false, why: "queue" });
    await p.building(1);
    expect(await p.turn(2)).toEqual({ ok: true, go: false, why: "queue" });
    await p.finish(1);
    expect(await p.turn(2)).toMatchObject({ go: true });
  });

  it("half a hold is given back, and a failed give-back blocks the next turn, not the slot", async () => {
    const p = privateWorld();
    await p.accept(1);
    vi.spyOn(p.s1.object, "holdPrivate").mockResolvedValueOnce(false);
    expect(await p.turn(1)).toMatchObject({ go: false, why: "slots" });
    expect([p.holds(), p.row(1)?.state]).toEqual([[false, false], "waiting"]);
    vi.spyOn(p.s1.object, "holdPrivate").mockResolvedValueOnce(false);
    p.lose("s0", "releasePrivate", false);
    expect(await p.turn(1)).toMatchObject({ go: false, why: "unavailable" });
    expect(p.row(1)?.state).toBe("turn");
    await p.accept(2);
    expect(await p.turn(2)).toMatchObject({ go: false, why: "queue" });
    expect(await p.turn(1)).toMatchObject({ go: true });
  });

  it("a hold nobody gives back ends by itself", async () => {
    const p = privateWorld();
    await p.accept(1);
    await p.turn(1);
    vi.setSystemTime(T0 + PRIVATE_HOLD_MS - 1);
    expect(await p.routed.startSource(visitor(7))).toMatchObject({ error: "busy" });
    vi.setSystemTime(T0 + PRIVATE_HOLD_MS);
    expect(await p.routed.startSource(visitor(7))).toMatchObject({ ok: true });
    expect(PRIVATE_HOLD_MS).toBeGreaterThan(PRIVATE_BUILD_LIMIT_MS + 10 * MIN);
  });

  it("cancelled while its Container is being started: the slots stay until that is over", async () => {
    const p = privateWorld();
    await p.accept(1);
    await p.turn(1);
    let answer = (_: { ok: true }) => {};
    vi.spyOn(p.s0.object, "costTake").mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const start = p.start(1);
    await vi.waitFor(() => expect(p.s0.object.costTake).toHaveBeenCalled());
    expect(await p.cancel(1)).toMatchObject({ settled: false, used: true });
    expect([p.holds(), p.row(1)?.state]).toEqual([[true, true], "ending"]);
    answer({ ok: true });
    expect(await start).toEqual({ ok: true });
    expect(p.s0.state.running).toBe(true);
    await p.pass(5 * MIN);
    expect([p.s0.state.running, p.holds()]).toEqual([false, [false, false]]);
    expect(p.row(1)).toEqual(used("cancelled"));
  });

  it("a hold that arrives after the stop is refused", async () => {
    const p = privateWorld();
    await p.accept(1);
    await p.turn(1);
    const build = p.build(1);
    await p.cancel(1);
    for (const s of [p.s0, p.s1]) expect(await s.object.holdPrivate(build)).toBe(false);
    expect(p.holds()).toEqual([false, false]);
  });

  it("without its hold a private run does not start", async () => {
    const p = privateWorld();
    await p.accept(1);
    await p.turn(1);
    await p.s0.object.releasePrivate(p.build(1));
    expect(await p.start(1)).toMatchObject({ ok: false, why: "busy" });
    expect(p.s0.starts).toEqual([]);
  });

  it("a run that can not be stopped keeps slot, money and row; after an hour the breaker opens", async () => {
    const p = privateWorld();
    await p.building(1);
    p.s0.state.failDestroy = true;
    expect(await p.cancel(1)).toMatchObject({ settled: false });
    await p.pass(55 * MIN);
    expect(p.row(1)?.state).toBe("ending");
    expect(p.holds()[0] || p.s0.state.running).toBe(true);
    expect((await p.ledger.state()).breaker.open).toBe(false);
    await p.pass(10 * MIN);
    expect(await p.ledger.state()).toMatchObject({
      breaker: { open: true, why: "slots_not_stopped" },
      open: [{ state: "ending", stuck: true }],
    });
    p.s0.state.failDestroy = false;
    await p.pass(5 * MIN);
    expect(p.row(1)).toEqual(used("cancelled"));
  });
});

// ------------------------------------------------------------ the patrol

/** A request left alone in each state. */
const LEFT: Record<string, (p: ReturnType<typeof privateWorld>) => Promise<unknown>> = {
  reserving: async (p) => {
    vi.spyOn(p.s0.object, "costReserve").mockReturnValueOnce(new Promise(() => {}));
    void p.accept(1);
  },
  waiting: (p) => p.accept(1),
  turn: async (p) => {
    await p.accept(1);
    await p.turn(1);
  },
  building: (p) => p.building(1),
  ending: async (p) => {
    await p.building(1);
    p.lose("s0", "stopRun", false);
    await p.cancel(1);
  },
};

describe("#1203: the patrol", () => {
  it("every state silent for over 10 minutes: ended here, and nothing reaches GitHub", async () => {
    for (const [state, leave] of Object.entries(LEFT)) {
      vi.setSystemTime(T0);
      const p = privateWorld();
      await leave(p);
      await null;
      p.evict();
      expect(p.row(1)?.state).toBe(state);
      // Today's patrol, its ledger and a fake GitHub, run over the same time.
      const pub = createWorld();
      for (let i = 0; i < 4; i += 1) {
        await p.pass(5 * MIN);
        await pub.patrol();
      }
      const was = state === "building" || state === "ending";
      expect(p.row(1), state).toEqual(
        state === "ending"
          ? used("cancelled")
          : was
            ? used("failed", "lost")
            : given("failed", "lost"),
      );
      expect([p.holds(), p.s0.state.running]).toEqual([[false, false], false]);
      expect(await p.used()).toBe(was ? 1 : 0);
      expect([pub.calls, pub.alerts, outside.mock.calls]).toEqual([[], [], []]);
      expect([...pub.logs, ...lines].join()).not.toMatch(/secret|private-0/i);
      expect(pub.state.map.size).toBe(0);
    }
  });

  it("not before 10 minutes, and not one somebody asks about", async () => {
    const p = privateWorld();
    await p.accept(1);
    await p.accept(2);
    await p.pass(10 * MIN - 1);
    expect(p.row(1)?.state).toBe("waiting");
    await p.turn(1);
    await p.pass(5 * MIN);
    expect([p.row(1)?.state, p.row(2)?.state]).toEqual(["turn", "ended"]);
  });

  it("no driver keeps the slots for over 30 minutes, or waits for over 6 hours", async () => {
    const p = privateWorld();
    await p.accept(1);
    await p.accept(2);
    await p.turn(1);
    const keep = async (ms: number) => {
      for (let t = 0; t < ms; t += 5 * MIN) {
        await p.pass(5 * MIN);
        for (const n of [1, 2]) await p.ledger.look({ request_id: privateId(n) });
      }
    };
    await keep(PRIVATE_BUILD_LIMIT_MS + 5 * MIN);
    expect([p.row(1), p.row(2)?.state]).toEqual([given("failed", "lost"), "waiting"]);
    await keep(PRIVATE_WAIT_LIMIT_MS);
    expect(p.row(2)).toEqual(given("failed", "waited_too_long"));
  });

  it("requests that keep coming do not put it off", async () => {
    const p = privateWorld();
    await p.accept(1);
    for (let n = 2; n < 7; n += 1) {
      await p.pass(4 * MIN);
      await p.accept(n);
    }
    expect(p.row(1)).toEqual(given("failed", "lost"));
  });

  it("a row it can not read, or settle, keeps back nobody; the next round comes", async () => {
    const p = privateWorld();
    await p.accept(1);
    await p.accept(2);
    p.store.set(`row:${privateId(0)}`, { v: 9, theme: THEME });
    vi.spyOn(p.s0.object, "costReserveClose")
      .mockRejectedValueOnce(new Error(THEME))
      .mockRejectedValueOnce(new Error(THEME));
    await p.pass(10 * MIN);
    expect([p.row(1)?.state, p.row(2)?.state]).toEqual(["ending", "ended"]);
    expect(p.box.alarm).toBe(T0 + 15 * MIN);
    await p.pass(5 * MIN);
    expect(p.row(1)?.state).toBe("ended");
    expect(lines).toContain("private ledger: 1 unreadable");
  });

  it("three failures in a row open the private breaker, which the public one does not see", async () => {
    const p = privateWorld();
    const pub = createWorld();
    for (const [n, reason] of [
      [1, "checks_failed"],
      [2, "too_few_papers"],
      [3, "lost"],
    ] as const) {
      await p.building(n);
      await p.fail(n, reason);
    }
    // A deleted account's request, never built: no failure of the builds.
    await p.accept(8);
    await p.pass(15 * MIN);
    expect((await p.ledger.state()).breaker).toMatchObject({ open: false, failures: 2 });
    await p.building(4);
    await p.accept(5);
    await p.fail(4, "upstream_busy");
    const { breaker } = await p.ledger.state();
    expect(breaker).toMatchObject({ open: true, why: "failures_in_a_row" });
    expect(await p.accept(6)).toEqual({ ok: false, error: "paused" });
    expect(await p.turn(5)).toEqual({ ok: true, go: false, why: "paused" });
    expect((await pub.ledger("state", {} as never)).body).toMatchObject({
      breaker: { state: "closed" },
    });
    expect(await p.routed.startSource(visitor(7))).toMatchObject({ ok: true });
    expect(await p.ledger.breakerClose({ seq: breaker.seq - 1 })).toEqual({
      ok: false,
      error: "seq_mismatch",
    });
    await p.ledger.breakerClose({ seq: breaker.seq });
    expect((await p.accept(6)).ok).toBe(true);
  });

  it("its hands can end, settle and drop. Nothing else is there to call", async () => {
    const hands = {
      overdue: () => [{ id: privateId(1), why: "lost" as const }],
      giveUp: vi.fn(async () => {}),
      settle: vi.fn(async () => true),
      prune: vi.fn(),
    } satisfies PrivatePatrolHands;
    const only: Record<keyof PrivatePatrolHands, true> = {
      overdue: true,
      giveUp: true,
      settle: true,
      prune: true,
    };
    const said: string[] = [];
    hands.settle.mockRejectedValueOnce(new Error(THEME));
    await patrolPrivate(hands, (line) => said.push(line));
    expect(said).toEqual(["private ledger: patrol 1 due, 1 not settled"]);
    expect(hands.prune).toHaveBeenCalledOnce();
    expect(Object.keys(only).sort()).toEqual(Object.keys(hands).sort());
    expect(hands.giveUp).toHaveBeenCalledWith(privateId(1), "lost");
  });
});

// ------------------------------------------------------------ closed, and apart

const apiRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const text = (f: string) => readFileSync(join(apiRoot, f), "utf8");
/** Without comments: the line ones first, they name paths like `shadow/*.json`. */
const bare = (src: string) =>
  src.replace(/(^|[^:])\/\/.*$/gm, "$1").replace(/\/\*[\s\S]*?\*\//g, "");

describe("#1203: closed, and out of reach", () => {
  it("the switch in the code is off, and then nothing is asked or written", async () => {
    const real = await vi.importActual<typeof import("../../src/pipeline/private-switch.js")>(
      "../../src/pipeline/private-switch.js",
    );
    expect(real.PRIVATE_BUILDS_OPEN).toBe(false);
    code.open = false;
    const p = privateWorld();
    const asked = vi.spyOn(p.s0.object, "costReserve");
    expect(await p.accept(1)).toEqual({ ok: false, error: "not_open" });
    expect([asked.mock.calls.length, p.store.size, p.box.alarm]).toEqual([0, 0, null]);
  });

  it("as shipped there is no run form: even at its turn nothing starts, and the count is back", async () => {
    code.form = false;
    const p = privateWorld();
    await p.building(1);
    expect([p.s0.starts, p.s1.starts]).toEqual([[], []]);
    expect(p.row(1)).toEqual(given("failed", "start_failed"));
    expect(privatePair).toBeTypeOf("function");
  });

  it("no deploy registers the class: it is in no config, no migration and no Worker", () => {
    for (const f of readdirSync(apiRoot).filter((n) => /^wrangler.*\.jsonc$/.test(n)))
      expect(bare(text(f)), f).not.toMatch(/PrivateLedger/);
    // What is deployed has exactly v1. Design 58 row 5c adds the class, alone.
    const live = parseJsonc(text("wrangler.pipeline.jsonc")) as Record<string, unknown>;
    expect(live.migrations).toEqual([{ tag: "v1", new_sqlite_classes: ["PipelineContainer"] }]);
    const users = (module: string) =>
      readdirSync(join(apiRoot, "src"), { recursive: true, encoding: "utf8" })
        .filter((f) => f.endsWith(".ts") && bare(text(join("src", f))).includes(`/${module}.js`))
        .sort();
    expect(users("private-object")).toEqual([]);
    expect(users("private-switch")).toEqual(["pipeline/private-object.ts"]);
    expect(users("private-ledger")).toEqual([
      "pipeline/private-object.ts",
      "pipeline/private-pair.ts",
    ]);
    expect(users("private-pair")).toEqual(["pipeline/private-object.ts", "pipeline/worker.ts"]);
  });

  it("the object keeps the slots and the permit's switch, and none of the Worker's secrets", () => {
    const p = privateWorld();
    Object.assign(p.env, { PIPELINE_TOKEN: "secret", EGRESS_GITHUB_TOKEN: "secret" });
    p.evict();
    const { env } = p.ledger as unknown as { env: object };
    expect(env).toEqual({ PIPELINE: p.env.PIPELINE, COST_PERMIT: "enforce" });
  });

  it("its code, with everything it imports, has no way to GitHub, the Publisher or an alert", () => {
    const seen = new Set<string>();
    const walk = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      for (const [, spec] of bare(readFileSync(file, "utf8")).matchAll(
        /(?:\bfrom|\bimport)\s*\(?\s*["'`](\.[^"'`]+)["'`]/g,
      ))
        walk(resolve(dirname(file), spec!.replace(/\.js$/, ".ts")));
    };
    walk(join(apiRoot, "src/pipeline/private-object.ts"));
    const files = [...seen].map((f) => relative(join(apiRoot, "src"), f));
    expect(files.length).toBeGreaterThan(5);
    for (const f of files)
      expect(f).not.toMatch(
        /github|publish|watchdog|theme-route\/|durable\/(quota|publisher)|lib\/(?!pacer|bounded-body)/,
      );
    for (const f of files.filter((n) => n.includes("private-"))) {
      const src = bare(text(join("src", f)));
      expect(src, f).not.toMatch(/\bfetch\b|github|publisher|dispatch|alert|issue|\bexports\b/i);
      // The module's own `env` would be the Worker's whole one again.
      expect(src, f).not.toMatch(/import\s*(\*|\{[^}]*\benv\b)[^;]*["']cloudflare:workers/);
      // No error's own text, and no number, in a line or an answer.
      expect(src, f).not.toMatch(/catch\s*\(|\.message\b|String\(error/);
    }
  });
});

describe("#1203: today's routes and ledger", () => {
  const app = (dispatched: string[]) => {
    const state = new FakeDoState();
    const ns = namespaceOf(new QuotaCounter(state.asState(), {}));
    const kv: Record<string, string> = {
      accepting: "true",
      origin_allowlist: '["https://site.test"]',
    };
    const hono = createApp({
      fetch: (async (url: unknown) => {
        if (String(url).startsWith("https://raw.")) return new Response("[]");
        dispatched.push(String(url));
        return String(url).includes("/runs?")
          ? Response.json({ workflow_runs: [] })
          : new Response(null, { status: 204 });
      }) as unknown as typeof fetch,
      quota: () => ({
        consume: async () => ({ allowed: true }) as const,
        refund: async () => undefined,
      }),
      inflight: () => productionInflightBackend(ns),
      themeRoute: () => productionThemeRouteBackend(ns),
      randomUUID: () => "11111111-1111-4111-8111-111111111111",
      log: (l) => void lines.push(l),
    });
    const env = {
      GH_OWNER: "o",
      GH_REPO: "r",
      GH_WORKFLOW_FILE: "wf.yml",
      GH_REF: "develop",
      DISPATCH_MODE: "live",
      GH_DISPATCH_PAT: "pat",
      PUBLISHER_TOKEN: "operator-token",
      CONFIG_KV: { get: async (key: string) => kv[key] ?? null },
    };
    const call = async (method: string, path: string, body?: object) => {
      const r = await hono.request(
        path,
        {
          method,
          headers: {
            authorization: "Bearer operator-token",
            origin: "https://site.test",
            "cf-connecting-ip": "203.0.113.5",
            ...(body ? { "content-type": "application/json" } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        },
        env as never,
      );
      return { status: r.status, body: await r.text() };
    };
    return { call, state, ns };
  };

  it("refuse a private number like any malformed one, write nothing and repeat nothing of it", async () => {
    const sent: string[] = [];
    const a = app(sent);
    const shapes: Array<[string, (id: string) => [string, string, object?]]> = [
      ["status", (id) => ["GET", `/api/themes/status?request_id=${id}`]],
      ["fresh", (id) => ["GET", `/api/themes/fresh?slug=${id}&request_id=${id}`]],
      ...(["mark_stuck", "close_row"] as const).map(
        (op) =>
          [
            op,
            (id: string) => [
              "POST",
              `/api/theme-route/${op}`,
              { request_id: id, epoch: 1, state: "building", reason: "drill" },
            ],
          ] as [string, (id: string) => [string, string, object]],
      ),
      [
        "release",
        (id) => ["POST", "/api/theme-route/release", { request_id: id, tests_run_id: 1 }],
      ],
      ["rehearsal", (id) => ["POST", "/api/theme-rehearsal/stop", { request_id: id }]],
    ];
    for (const [name, shape] of shapes) {
      const answer = await a.call(...shape(privateId(1)));
      // `fresh` answers 200 and an empty word for any slug it does not have.
      if (name !== "fresh") expect(answer.status, name).toBeGreaterThanOrEqual(400);
      expect(answer.body, name).not.toContain("private-");
      expect(answer, name).toEqual(await a.call(...shape("nonsense")));
    }
    for (const op of ["take", "lookup", "beat", "move", "takeover"] as const) {
      const own = { request_id: privateId(1), theme: THEME, slug: "secret-theme", epoch: 1 };
      const r = await productionThemeRouteBackend(a.ns)(
        op as never,
        {
          ...own,
          setting: { v: 1, mode: "cloudflare" },
        } as never,
      );
      expect(r.status, op).toBeGreaterThanOrEqual(400);
    }
    expect([a.state.map.size, sent]).toEqual([0, []]);
    const w = world("enforce");
    for (const call of ["start", "startSource", "status", "stop"] as const)
      expect(
        await w.routed[call]({
          request_id: privateId(1),
          ...(call.startsWith("start") ? { theme: THEME, ...SHA } : {}),
        }),
      ).toMatchObject({ ok: false, error: "invalid_request" });
    expect([w.s0.storage.size, w.s1.storage.size]).toEqual([0, 0]);
  });

  it("the same theme name gets the same answers while its private build waits or runs", async () => {
    const answers = async () => {
      clearRunStatusCache();
      const sent: string[] = [];
      const a = app(sent);
      const post = () => a.call("POST", "/api/themes", { theme: THEME });
      const list = [
        await post(),
        await post(),
        await a.call("GET", "/api/themes/fresh?slug=secret-theme"),
        await a.call("GET", "/api/theme-route/state"),
      ];
      lines.length = 0; // the public path's own lines may name a public request
      return [list, sent, a.state.dump()];
    };
    const before = await answers();
    expect((before[0] as Array<{ status: number }>)[0]!.status).toBeLessThan(300);
    const p = privateWorld();
    await p.accept(1);
    expect(await answers()).toEqual(before);
    await p.building(1);
    expect(await answers()).toEqual(before);
  });
});
