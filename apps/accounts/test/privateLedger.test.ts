// #1203: the two counts together. Real: this package over a database, and the private
// ledger's rules with its patrol (apps/api/src/pipeline/private-ledger.ts). Only a test
// joins them; nothing that runs imports both (isolation.test.ts).

import { describe, expect, it } from "vitest";
import {
  type LaunchedFailure,
  PRIVATE_MONTH_MAX,
  type PrivateLedgerDeps,
  PrivateRules,
  patrolPrivate,
} from "../../api/src/pipeline/private-ledger.js";
import {
  cancelRequest,
  deleteAccount,
  type FailureReason,
  finishBuild,
  type Ledger,
  startBuild,
  sweepHeldCharges,
  withdrawRequest,
} from "../src/index.js";
import { sql, useDatabases } from "./support/db.js";
import { asked, chargeStates, join, NOW, newWorld, resultFor } from "./support/world.js";

useDatabases();

const MINUTE = 60;
const SHA = "1a".repeat(20);

// The two sides use the same words.
const _ours: FailureReason = "lost" as LaunchedFailure;
const _theirs: LaunchedFailure = "lost" as FailureReason;
void [_ours, _theirs];

function newLedger() {
  const store = new Map<string, unknown>();
  const clock = { now: NOW };
  const deps: PrivateLedgerDeps = {
    storage: {
      kv: {
        get: (k) => structuredClone(store.get(k)),
        put: (k, v) => void store.set(k, structuredClone(v)),
        delete: (k) => store.delete(k),
        list: ({ prefix }) => [...store].filter(([k]) => k.startsWith(prefix)),
      },
      transactionSync: (fn) => fn(),
    },
    pair: {
      hold: async () => true,
      release: async () => true,
      start: async () => ({ ok: true }),
      verify: async () => ({ ok: true }),
      view: async () => null,
      stop: async () => true,
    },
    cost: { reserve: async () => ({ ok: true }), close: async () => {} },
    open: true,
    enforced: () => true,
    now: () => clock.now * 1000,
    buildId: () => crypto.randomUUID(),
    arm: () => {},
    log: () => {},
  };
  const rules = new PrivateRules(deps);
  const ledger: Ledger = {
    known: async (ids) => rules.known(ids),
    failed: async (ids) => rules.failed(ids),
    unused: async (ids) => rules.unused(ids),
  };
  return {
    rules,
    ledger,
    used: () => rules.state().used,
    accept: (request_id: string) => rules.accept({ request_id, month_cap: PRIVATE_MONTH_MAX }),
    patrol: (now: number) => {
      clock.now = now;
      return patrolPrivate(rules, () => {});
    },
  };
}

/** One person with one request that the ledger has accepted. */
async function waiting() {
  const world = await newWorld();
  const person = await join(world, "sub-a");
  const id = await asked(world.db, person.id, "one");
  const side = newLedger();
  const made = await side.accept(id);
  if (!made.ok) throw new Error(made.error);
  return { ...world, person, id, side, build: made.build_id };
}
/** The same one, started on both sides, this one first. */
async function building() {
  const w = await waiting();
  await w.side.rules.turn({ request_id: w.id });
  expect(await startBuild(w.db, { requestId: w.id, buildId: w.build, now: NOW })).toBe(true);
  await w.side.rules.start({ request_id: w.id, theme: "x", tip: SHA, tree: SHA });
  return w;
}
type W = Awaited<ReturnType<typeof waiting>>;
const round = async (w: W, at: number) => {
  await w.side.patrol(at);
  await sweepHeldCharges(w.db, w.side.ledger, at);
};
const both = async (w: W) => [w.side.used(), await chargeStates(w.db)];
const LATER = NOW + 16 * MINUTE;

describe("one patrol and one sweep settle both counts, once", () => {
  it("the account was deleted while the request waited", async () => {
    const w = await waiting();
    expect(await deleteAccount(w.db, w.person.id, NOW)).toBe("deleted");
    expect(await both(w)).toEqual([1, ["held"]]);
    await round(w, LATER);
    expect(await both(w)).toEqual([0, ["released"]]);
    await round(w, LATER + 15 * MINUTE);
    expect(await both(w)).toEqual([0, ["released"]]);
  });

  it("the sweep alone releases nothing that the ledger still has", async () => {
    const w = await waiting();
    await deleteAccount(w.db, w.person.id, NOW);
    await sweepHeldCharges(w.db, w.side.ledger, LATER);
    expect(await both(w)).toEqual([1, ["held"]]);
  });

  it("cancelled here, and the ledger was not told, or told twice", async () => {
    for (const told of [0, 2]) {
      const w = await waiting();
      const input = { userId: w.person.id, requestId: w.id, now: NOW };
      expect(await cancelRequest(w.db, input)).toBe("waiting");
      for (let i = 0; i < told; i += 1) await w.side.rules.cancel({ request_id: w.id });
      await round(w, LATER);
      expect(await both(w)).toEqual([0, ["released"]]);
    }
  });

  it("counted here, and a crash before the ledger: its late call finds the number closed", async () => {
    const world = await newWorld();
    const person = await join(world, "sub-a");
    const id = await asked(world.db, person.id, "one");
    const side = newLedger();
    await side.rules.cancel({ request_id: id });
    expect(await sweepHeldCharges(world.db, side.ledger, LATER)).toBe(1);
    expect((await side.accept(id)).ok).toBe(false);
    expect([side.used(), await chargeStates(world.db)]).toEqual([0, ["released"]]);
  });

  it("the ledger refuses: withdrawn here, nothing left there", async () => {
    const world = await newWorld();
    const person = await join(world, "sub-a");
    const id = await asked(world.db, person.id, "one");
    const side = newLedger();
    expect(await side.rules.accept({ request_id: id, month_cap: 0 })).toEqual({
      ok: false,
      error: "month_full",
    });
    await withdrawRequest(world.db, id, NOW);
    expect([side.used(), await chargeStates(world.db)]).toEqual([0, ["released"]]);
  });

  it("cancelled, or the account deleted, between the two starts: nothing ran, both come back", async () => {
    for (const leave of ["cancel", "delete"]) {
      const w = await waiting();
      await w.side.rules.turn({ request_id: w.id });
      await startBuild(w.db, { requestId: w.id, buildId: w.build, now: NOW });
      if (leave === "delete") await deleteAccount(w.db, w.person.id, NOW);
      else await cancelRequest(w.db, { userId: w.person.id, requestId: w.id, now: NOW });
      // Until the ledger has ended it, a start may still come: nothing is given back.
      await sweepHeldCharges(w.db, w.side.ledger, LATER);
      expect(await both(w), leave).toEqual([1, ["spent"]]);
      await w.side.rules.cancel({ request_id: w.id });
      expect(await sweepHeldCharges(w.db, w.side.ledger, LATER)).toBe(1);
      expect(await both(w)).toEqual([0, ["released"]]);
      expect(await sweepHeldCharges(w.db, w.side.ledger, LATER)).toBe(0);
    }
  });

  it("a build that ran is never free: cancelled, failed, finished or unknown to the ledger", async () => {
    for (const how of ["cancel", "fail", "finish", "forgotten"]) {
      const w = await building();
      if (how === "finish")
        await finishBuild(w.db, { buildId: w.build, result: resultFor("one", "r"), now: NOW });
      else await cancelRequest(w.db, { userId: w.person.id, requestId: w.id, now: NOW });
      if (how === "cancel") await w.side.rules.cancel({ request_id: w.id });
      if (how === "fail") await w.side.rules.fail({ request_id: w.id, reason: "checks_failed" });
      if (how === "finish") await w.side.rules.finish({ request_id: w.id });
      const ledger = how === "forgotten" ? newLedger().ledger : w.side.ledger;
      expect(await sweepHeldCharges(w.db, ledger, LATER), how).toBe(0);
      expect(await chargeStates(w.db), how).toEqual(["spent"]);
    }
  });

  it("whoever drove a started build is gone: failed on both sides, used in the whole count", async () => {
    const w = await building();
    await round(w, LATER);
    expect(await both(w)).toEqual([1, ["refunded"]]);
    expect(await sql(w.db, "SELECT state, reason FROM requests")).toEqual([
      { state: "failed", reason: "lost" },
    ]);
  });

  it("the account was deleted, or the result saved, during the build: used on both sides", async () => {
    const gone = await building();
    await deleteAccount(gone.db, gone.person.id, NOW);
    await round(gone, LATER);
    expect(await both(gone)).toEqual([1, ["spent"]]);
    const saved = await building();
    const result = resultFor("one", "res-1");
    expect(await finishBuild(saved.db, { buildId: saved.build, result, now: NOW })).toBe("stored");
    await round(saved, LATER); // `finish` never reached the ledger
    expect(await both(saved)).toEqual([1, ["spent"]]);
  });
});
