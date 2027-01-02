import { describe, expect, it } from "vitest";
import {
  createFlow,
  createSession,
  deleteAccount,
  failBuild,
  finishBuild,
  type Ledger,
  listLineages,
  listRequests,
  type ResultFiles,
  startBuild,
  sweepBlocks,
  sweepCharges,
  sweepDaily,
  sweepEndedRequests,
  sweepExpired,
  sweepHeldCharges,
  sweepHourly,
  sweepIdleAccounts,
  sweepOften,
  sweepOrphanFiles,
  sweepRecords,
  sweepUnownedResults,
} from "../src/index.js";
import { sql, useDatabases } from "./support/db.js";
import {
  ask,
  asked,
  built,
  chargeStates,
  count,
  join,
  joinAdmin,
  NOW,
  newWorld,
  resultFor,
} from "./support/world.js";

useDatabases();

const HOUR = 3600;
const DAY = 86_400;
const MINUTE = 60;

function fakeFiles(stored: Record<string, { buildId: string; uploadedAt: number }>) {
  const removed: string[] = [];
  const files: ResultFiles = {
    async *list() {
      for (const [manifestKey, f] of Object.entries(stored)) yield { manifestKey, ...f };
    },
    async remove(key) {
      removed.push(key);
    },
  };
  return { files, removed };
}
const ledgerOf = (...ids: string[]): Ledger => ({
  known: async () => new Set(ids),
  failed: async () => new Map(),
  unused: async () => new Set(),
});

describe("results without an owner", () => {
  it("go after 12 hours, with their files; owned ones stay", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const b = await join(world, "sub-b");
    await built(db, a.id, "one", "res-1");
    await built(db, b.id, "two", "res-2");
    await deleteAccount(db, a.id, NOW);
    const { files, removed } = fakeFiles({});
    expect(await sweepUnownedResults(db, files, NOW + 11 * HOUR)).toBe(0);
    expect(await sweepUnownedResults(db, files, NOW + 13 * HOUR)).toBe(1);
    expect(removed).toEqual(["results/res-1/manifest.json"]);
    expect(await sql(db, "SELECT id FROM results")).toEqual([{ id: "res-2" }]);
    expect(await sql(db, "SELECT DISTINCT result_id FROM result_items")).toEqual([
      { result_id: "res-2" },
    ]);
    expect(await listLineages(db, b.id)).toHaveLength(1);
  });

  it("one that never had an owner is counted from its creation", async () => {
    const { db } = await newWorld();
    await sql(
      db,
      `INSERT INTO results (id, theme_key, theme, stage, rules_version, manifest_key,
         manifest_sha, papers, state, built_at, blocks_seen)
       VALUES ('r','k','T','quick','v','m','s',1,'ready',1,0)`,
    );
    const { files, removed } = fakeFiles({});
    await sweepUnownedResults(db, files, NOW + 13 * HOUR);
    expect(removed).toEqual(["m"]);
  });

  it("an owner in the table wins over a wrong mark", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    await built(db, a.id, "one", "res-1");
    await sql(db, "UPDATE results SET unowned_since = 1");
    expect(await sweepUnownedResults(db, fakeFiles({}).files, NOW)).toBe(0);
    await expect(sql(db, "DELETE FROM results")).rejects.toThrow(/FOREIGN KEY/);
  });

  it("a crash between the row and the files is finished by the orphan sweep", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    await built(db, a.id, "one", "res-1");
    const kept = await join(world, "sub-b");
    await built(db, kept.id, "two", "res-2");
    await deleteAccount(db, a.id, NOW);
    const broken: ResultFiles = {
      ...fakeFiles({}).files,
      remove: () => Promise.reject(new Error("r2")),
    };
    await expect(sweepUnownedResults(db, broken, NOW + DAY)).rejects.toThrow(/left/);
    const open = await asked(db, kept.id, "three");
    await startBuild(db, { requestId: open, buildId: "running", now: NOW });
    const { files, removed } = fakeFiles({
      "results/res-1/manifest.json": { buildId: "b1", uploadedAt: NOW },
      "results/res-2/manifest.json": { buildId: "b2", uploadedAt: NOW },
      "results/now/manifest.json": { buildId: "running", uploadedAt: NOW },
      "results/new/manifest.json": { buildId: "b4", uploadedAt: NOW + DAY - HOUR },
    });
    expect(await sweepOrphanFiles(db, files, NOW + DAY)).toBe(1);
    expect(removed).toEqual(["results/res-1/manifest.json"]);
  });
});

describe("held counts", () => {
  it("are released only if the ledger has no such build, after 15 minutes", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const b = await join(world, "sub-b");
    const lost = await asked(db, a.id, "one");
    const running = await asked(db, b.id, "two");
    expect(await sweepHeldCharges(db, ledgerOf(), NOW + 14 * MINUTE)).toBe(0);
    expect(await sweepHeldCharges(db, ledgerOf(running), NOW + 15 * MINUTE)).toBe(1);
    expect(await sql(db, "SELECT id, state FROM charges ORDER BY state")).toEqual([
      { id: running, state: "held" },
      { id: lost, state: "released" },
    ]);
    expect(await listRequests(db, a.id)).toMatchObject([
      { view: { state: "failed", reason: "lost" } },
    ]);
    expect((await ask(db, a.id, "one")).status).toBe("created");
  });

  it("a deleted account is no reason to release", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const id = await asked(db, a.id, "one");
    await deleteAccount(db, a.id, NOW);
    expect(await sweepHeldCharges(db, ledgerOf(id), NOW + DAY)).toBe(0);
    expect(await chargeStates(db)).toEqual(["held"]);
  });

  it("nothing changes while the ledger cannot answer", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    await asked(db, a.id, "one");
    const ledger = { ...ledgerOf(), known: () => Promise.reject(new Error("down")) };
    const { files } = fakeFiles({});
    expect(await sweepOften({ db, files, ledger }, NOW + DAY)).toEqual({ failed: ["heldCharges"] });
    expect(await chargeStates(db)).toEqual(["held"]);
  });

  it("more than one page", async () => {
    const { db } = await newWorld();
    await sql(
      db,
      `INSERT INTO charges
       SELECT 'c-' || value, 'google', 'h', 1, '2027-01', 'build', 'held', 1, 1
       FROM json_each(?)`,
      JSON.stringify(Array.from({ length: 250 }, (_, i) => i)),
    );
    expect(await sweepHeldCharges(db, ledgerOf("c-7"), NOW)).toBe(249);
  });
});

describe("how long things stay", () => {
  it("ended requests: under 24 hours; open ones: as long as they are open", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const b = await join(world, "sub-b");
    const id = await asked(db, a.id, "one");
    await startBuild(db, { requestId: id, buildId: "b", now: NOW });
    await failBuild(db, { buildId: "b", reason: "too_few_papers", now: NOW });
    await asked(db, b.id, "two");
    await sweepEndedRequests(db, NOW + 21 * HOUR);
    expect(await count(db, "requests")).toBe(2);
    await sweepEndedRequests(db, NOW + 23 * HOUR);
    expect(await sql(db, "SELECT state FROM requests")).toEqual([{ state: "waiting" }]);
    expect(await chargeStates(db)).toEqual(["held", "refunded"]);
  });

  it("counts: to the end of the next month, so leaving does not reset them", async () => {
    const { db } = await newWorld();
    for (const m of ["2026-11", "2026-12", "2027-01"]) {
      await sql(
        db,
        `INSERT INTO charges VALUES ('${m}','google','h',1,'${m}','build','spent',1,1)`,
      );
    }
    const months = () => sql(db, "SELECT month FROM charges ORDER BY month");
    await sweepCharges(db, Date.parse("2026-12-31T23:59:59Z") / 1000);
    expect(await months()).toHaveLength(3);
    await sweepCharges(db, Date.parse("2027-01-01T00:00:00Z") / 1000);
    expect(await months()).toEqual([{ month: "2026-12" }, { month: "2027-01" }]);
  });

  it("a count outlives its month while its request is open", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const at = (time: string) => Date.parse(time) / 1000;
    const requestId = await asked(db, a.id, "one", { now: at("2027-01-31T23:50:00Z") });
    await startBuild(db, { requestId, buildId: "b", now: at("2027-01-31T23:51:00Z") });
    const march = at("2027-03-01T00:00:00Z");
    await sweepCharges(db, march);
    expect(await chargeStates(db)).toEqual(["held"]);
    const result = resultFor("one", "res-1");
    expect(await finishBuild(db, { buildId: "b", result, now: march + 60 })).toBe("stored");
    expect(await sql(db, "SELECT state, month FROM charges")).toEqual([
      { state: "spent", month: "2027-01" },
    ]);
    await sweepCharges(db, march + DAY);
    expect(await count(db, "charges")).toBe(0);
  });

  it("leaving is noted by the day, which is never later than 12 months from it", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    await built(db, a.id, "one", "res-1");
    await sql(db, "INSERT INTO blocks VALUES ('google', ?, 1, 1, NULL, 1)", a.hash);
    await deleteAccount(db, a.id, NOW);
    const [row] = await sql<{ noted: number; left: number }>(
      db,
      "SELECT b.updated_at AS noted, r.unowned_since AS left FROM blocks b, results r",
    );
    const { noted, left } = row as { noted: number; left: number };
    expect(noted).toBe(left - (left % DAY));
    await sweepBlocks(db, left + 364 * DAY - 1);
    expect(await count(db, "blocks")).toBe(1);
    await sweepBlocks(db, left + 365 * DAY);
    expect(await count(db, "blocks")).toBe(0);
  });

  it("suspension: as long as the account, then 12 months from leaving", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    await sql(db, "INSERT INTO blocks VALUES ('google', ?, 1, 1, NULL, 1)", a.hash);
    await sql(db, "INSERT INTO blocks VALUES ('google', 'lifted', 1, NULL, NULL, ?)", NOW);
    await sweepBlocks(db, NOW + 5 * 365 * DAY);
    expect(await sql(db, "SELECT subject_hash FROM blocks")).toEqual([{ subject_hash: a.hash }]);
    await deleteAccount(db, a.id, NOW);
    await sweepBlocks(db, NOW + 364 * DAY);
    expect(await count(db, "blocks")).toBe(1);
    await sweepBlocks(db, NOW + 366 * DAY);
    expect(await count(db, "blocks")).toBe(0);
  });

  it("sessions, steps, restore log and idle accounts", async () => {
    const world = await newWorld();
    const { db } = world;
    const admin = await joinAdmin(world, "sub-admin");
    const a = await join(world, "sub-a");
    await createSession(db, { userId: a.id, now: NOW });
    await createFlow(db, { purpose: "login" }, {}, NOW);
    await sweepExpired(db, NOW);
    expect([await count(db, "sessions"), await count(db, "auth_flows")]).toEqual([1, 1]);
    await sweepExpired(db, NOW + 31 * DAY);
    expect([await count(db, "sessions"), await count(db, "auth_flows")]).toEqual([0, 0]);

    expect(await sweepIdleAccounts(db, NOW + 700 * DAY)).toBe(0);
    expect(await sweepIdleAccounts(db, NOW + 800 * DAY)).toBe(1);
    expect(await sql(db, "SELECT id FROM users")).toEqual([{ id: admin.id }]);

    await sweepRecords(db, NOW + 34 * DAY);
    expect(await count(db, "deletions")).toBe(1);
    await sweepRecords(db, NOW + 36 * DAY);
    expect(await count(db, "deletions")).toBe(0);
  });

  it("the scheduled groups run everything and name what failed", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    await built(db, a.id, "one", "res-1");
    await deleteAccount(db, a.id, NOW);
    const ledger = ledgerOf();
    const broken: ResultFiles = {
      // biome-ignore lint/correctness/useYield: it fails before the first file
      async *list() {
        throw new Error("r2");
      },
      remove: () => Promise.reject(new Error("r2")),
    };
    const later = NOW + 70 * DAY;
    expect(await sweepHourly({ db, files: broken, ledger }, later)).toEqual({
      failed: ["unownedResults"],
    });
    expect(await sweepDaily({ db, files: broken, ledger }, later)).toEqual({
      failed: ["orphanFiles"],
    });
    expect([await count(db, "results"), await count(db, "charges")]).toEqual([0, 0]);
    expect(await count(db, "deletions")).toBe(0);
  });
});
