// #1203: the two counts under random interleavings, from the review of PR #1208. Three
// people ask, cancel and leave while drivers crash, answers get lost, the ledger's object
// restarts, and the patrol and the sweep run in between. When it is quiet again, nothing
// may be left open and both sides must count the same.
//
// Real: this package over node:sqlite, the ledger's rules and the cost permit. Modelled:
// the two slots. Seeded: a failure names its seed, and that seed fails again. More runs:
// INTERLEAVINGS=6000.

import { resolve } from "node:path";
import { expect, it, vi } from "vitest";
import {
  PRIVATE_MONTH_MAX,
  PrivateRules,
  patrolPrivate,
} from "../../api/src/pipeline/private-ledger.js";
import {
  cancelRequest,
  deleteAccount,
  failBuild,
  finishBuild,
  startBuild,
  sweepHeldCharges,
  withdrawRequest,
} from "../src/index.js";
import { REPO_ROOT, sql } from "./support/db.js";
import { asked, join, NOW, newWorld, resultFor } from "./support/world.js";

// By a name that the type check does not follow: that file needs the Workers' types,
// which this package does not have.
const PERMITS = resolve(REPO_ROOT, "apps/api/src/pipeline/cost-permit.ts");
const { privateReserve, reportPermit, takePermit } = (await import(PERMITS)) as {
  privateReserve(buildId: string, day: string): object;
  takePermit(
    kv: object,
    ask: object,
    enforce: boolean,
    now: number,
  ): { ok: boolean; error?: string };
  reportPermit(kv: object, ask: object, news: { state: "released"; ms: number }): void;
};

const RUNS = Number(process.env.INTERLEAVINGS ?? 150);
const SHA = "1a".repeat(20);

/** mulberry32 */
function random(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const memory = () => {
  const map = new Map<string, unknown>();
  return {
    map,
    get: (k: string) => structuredClone(map.get(k)),
    put: (k: string, v: unknown) => void map.set(k, structuredClone(v)),
    delete: (k: string) => map.delete(k),
    list: ({ prefix }: { prefix: string }) =>
      [...map].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1)),
  };
};

/** One run. What is wrong at its end, and what happened on the way. */
async function play(seed: number) {
  const r = random(seed);
  const hex = (n: number) =>
    Array.from({ length: n }, () => Math.floor(r() * 16).toString(16)).join("");
  // Numbers decide who is first in the queue, so they are seeded too.
  const uuid = () => `${hex(8)}-${hex(4)}-4${hex(3)}-8${hex(3)}-${hex(12)}` as const;
  vi.spyOn(crypto, "randomUUID").mockImplementation(uuid);

  const seen = new Set<string>();
  let chaos = true;
  const happens = (chance: number, what: string) => {
    const yes = chaos && r() < chance;
    if (yes) seen.add(what);
    return yes;
  };
  const lag = async () => {
    for (let n = Math.floor(r() * 4); n > 0; n -= 1) await new Promise((go) => setImmediate(go));
  };
  const clock = { now: NOW };

  // ---- the slots ----
  const holds: [string | null, string | null] = [null, null];
  const running = new Set<string>();
  const stopped = new Set<string>();
  /** The requests that got a Container, whatever the ledger says later. */
  const launched = new Set<string>();
  let publicBusy = false;
  const release = (build: string) => {
    for (const i of [0, 1] as const) if (holds[i] === build) holds[i] = null;
    return true;
  };
  /** A call to another object: lost before it acts, or its answer lost. */
  const wire = async <T>(act: () => T): Promise<T> => {
    await lag();
    if (happens(0.08, "lost call")) throw new Error("lost");
    const answer = act();
    await lag();
    if (happens(0.08, "lost answer")) throw new Error("lost");
    return answer;
  };
  const no = (error: string, again: boolean) => ({ ok: false as const, error, again });

  const kv = memory();
  const money = memory();
  const restart = () =>
    new PrivateRules({
      storage: { kv, transactionSync: (fn) => fn() },
      pair: {
        hold: (build) =>
          wire(() => {
            if (publicBusy || stopped.has(build)) return false;
            for (const i of [0, 1] as const) {
              if (holds[i] !== null && holds[i] !== build) return false;
              holds[i] = build;
            }
            return true;
          }),
        release: (build) => wire(() => release(build)),
        start: ({ build_id }) =>
          wire(() => {
            if (stopped.has(build_id)) return no("run_id_used", false);
            if (holds[0] !== build_id) return no("busy", true);
            if (running.has(build_id)) return { ok: true as const };
            if (r() < 0.15) return no("cost_permit_unavailable", true);
            running.add(build_id);
            for (const [key, row] of kv.map)
              if ((row as { build_id?: string }).build_id === build_id)
                launched.add(key.slice("row:".length));
            return { ok: true as const };
          }),
        verify: () => wire(() => ({ ok: true as const })),
        view: () => wire(() => null),
        stop: (build) =>
          wire(() => {
            if (happens(0.1, "stop not settled")) return false;
            stopped.add(build);
            running.delete(build);
            return release(build);
          }),
      },
      cost: {
        reserve: (build, day) =>
          wire(() => takePermit(money, privateReserve(build, day), true, clock.now * 1000)),
        close: (build, day) =>
          wire(() => reportPermit(money, privateReserve(build, day), { state: "released", ms: 0 })),
      },
      open: true,
      enforced: () => true,
      now: () => clock.now * 1000,
      buildId: uuid,
      arm: () => {},
      log: () => {},
    });
  let rules = restart();
  const late = async <T>(answer: () => T) => {
    await lag();
    return answer();
  };
  const ledger = {
    known: (ids: readonly string[]) => late(() => rules.known(ids)),
    failed: (ids: readonly string[]) => late(() => rules.failed(ids)),
    unused: (ids: readonly string[]) => late(() => rules.unused(ids)),
  };

  // ---- the people and their drivers ----
  const home = await newWorld();
  const { db } = home;
  const people = [await join(home, "a"), await join(home, "b"), await join(home, "c")];
  const ids: string[] = [];
  /** A call to the ledger, tried three times. Null: nobody knows. */
  const call = async <T>(ask: () => Promise<T>): Promise<T | null> => {
    for (let i = 0; i < 3; i += 1) {
      await lag();
      if (happens(0.06, "lost call")) continue;
      const answer = await ask();
      await lag();
      if (!happens(0.06, "lost answer")) return answer;
    }
    return null;
  };
  const crash = () => happens(0.07, "crash");

  const drive = async (userId: string, i: number) => {
    const id = await asked(db, userId, `t-${i}`);
    ids[i] = id;
    const request = { request_id: id };
    if (crash()) return;
    const yes = await call(() => rules.accept({ ...request, month_cap: PRIVATE_MONTH_MAX }));
    if (yes === null) return;
    if (!yes.ok) {
      seen.add("refused");
      if (!crash()) await withdrawRequest(db, id, clock.now);
      return;
    }
    const buildId = yes.build_id;
    for (let tries = 0; ; tries += 1) {
      if (tries === 40 || crash()) return;
      const turn = await call(() => rules.turn(request));
      if (turn?.ok === false) return;
      if (turn?.go) break;
      await lag();
    }
    if (!(await startBuild(db, { requestId: id, buildId, now: clock.now }))) {
      await call(() => rules.cancel(request));
      return;
    }
    if (crash()) return;
    const fail = async (reason: "upstream_busy" | "checks_failed") => {
      seen.add("failed");
      await failBuild(db, { buildId, reason, now: clock.now });
      if (!crash()) await call(() => rules.fail({ ...request, reason }));
    };
    for (let tries = 0; ; tries += 1) {
      const go = await call(() => rules.start({ ...request, theme: "x", tip: SHA, tree: SHA }));
      if (go?.ok) break;
      if (tries === 5 || (go !== null && !("again" in go && go.again))) {
        if (!crash()) await fail("upstream_busy");
        return;
      }
    }
    await call(() => rules.verify({ ...request, tip: SHA, tree: SHA }));
    if (crash()) return;
    if (r() < 0.25) return fail("checks_failed");
    const result = resultFor(`t-${i}`, `r-${i}`);
    seen.add(await finishBuild(db, { buildId, result, now: clock.now }));
    if (!crash()) await call(() => rules.finish(request));
  };

  const meddle = async (userId: string, i: number) => {
    for (let n = Math.floor(r() * 40); n > 0; n -= 1) await lag();
    const request_id = ids[i];
    const what = r();
    if (what >= 0.55 || request_id === undefined) return;
    if (what < 0.35) {
      const was = await cancelRequest(db, { userId, requestId: request_id, now: clock.now });
      if (was === null) return;
      seen.add(`cancelled ${was}`);
    } else {
      seen.add("account deleted");
      await deleteAccount(db, userId, clock.now);
    }
    if (r() < 0.6) await call(() => rules.cancel({ request_id }));
  };

  let on = true;
  const world = async () => {
    while (on) {
      for (let n = 0; n < 5; n += 1) await lag();
      clock.now += Math.floor(r() * 240);
      publicBusy = r() < 0.3;
      if (r() < 0.15) rules = restart();
      if (r() < 0.4) await patrolPrivate(rules, () => {});
      if (r() < 0.25) await sweepHeldCharges(db, ledger, clock.now);
    }
  };
  const around = world();
  await Promise.all(people.flatMap((p, i) => [drive(p.id, i), meddle(p.id, i)]));
  on = false;
  await around;

  // ---- quiet again ----
  chaos = false;
  publicBusy = false;
  for (let n = 0; n < 4; n += 1) {
    clock.now += 16 * 60;
    await patrolPrivate(rules, () => {});
    await sweepHeldCharges(db, ledger, clock.now);
  }
  const wrong: string[] = [];
  const open = "SELECT state FROM requests WHERE state IN ('waiting', 'building')";
  if ((await sql(db, open)).length > 0) wrong.push("open request");
  const charges = await sql<{ id: string; state: string }>(db, "SELECT id, state FROM charges");
  for (const { id, state } of charges) {
    const row = kv.map.get(`row:${id}`) as { state: string; used?: boolean } | undefined;
    const used = row?.used === true;
    if (row !== undefined && row.state !== "ended") wrong.push(`ledger row ${row.state}`);
    if (launched.has(id) && !used) wrong.push("ran, and not counted");
    // `refunded` is the person's own give-back: the whole count may be used or not.
    if (state === "held" || (state === "spent" && !used) || (state === "released" && used))
      wrong.push(`${state} here, ${used ? "used" : "not used"} there`);
  }
  if (holds.some((h) => h !== null) || running.size > 0) wrong.push("slots");
  for (const month of money.map.values())
    for (const { state } of Object.values((month as { rows: object }).rows))
      if (state === "held") wrong.push("money held");
  return { wrong, seen };
}

// Hundreds of databases: in memory only. privateLedger.test.ts runs on D1 too.
it.skipIf(process.env.ACCOUNTS_TEST_DB)(
  "any order of crashes, lost answers and cancels settles both counts",
  async () => {
    const wrong: unknown[] = [];
    const seen = new Set<string>();
    try {
      for (let seed = 1; seed <= RUNS; seed += 1) {
        const run = await play(seed);
        for (const what of run.seen) seen.add(what);
        if (run.wrong.length > 0) wrong.push({ seed, wrong: run.wrong });
      }
    } finally {
      vi.restoreAllMocks();
    }
    expect(wrong).toEqual([]);
    // The runs are worth something: each of these happened.
    expect([...seen].sort()).toEqual([
      "account deleted",
      "cancelled building",
      "cancelled waiting",
      "crash",
      "failed",
      "lost answer",
      "lost call",
      "nobody",
      "refused",
      "stop not settled",
      "stored",
    ]);
  },
  120_000,
);
