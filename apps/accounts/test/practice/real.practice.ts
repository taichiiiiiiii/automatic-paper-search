import { describe, expect, it } from "vitest";
import {
  createSession,
  type Db,
  deleteAccount,
  deleteLineage,
  findSession,
  finishBuild,
  listLineages,
  openPage,
  readAllowance,
  type Statement,
  startBuild,
  suspendAccount,
  sweepDaily,
  sweepHourly,
  sweepOften,
  type Value,
} from "../../src/index.js";
import { dump, sql, useDatabases } from "../support/db.js";
import { ask, asked, count, join, joinAdmin, NOW, newWorld, resultFor } from "../support/world.js";

/** Only what the real D1 can answer. The other tests run on it as well. */
useDatabases();

interface Meta {
  duration: number;
  rows_read: number;
  rows_written: number;
  served_by_region?: string;
}
interface Spent {
  read: number;
  written: number;
  sqlMs: number;
  trips: number;
}

/** The same database, adding up what each answer says it cost. */
function metered(db: Db): { db: Db; take(): Spent } {
  let spent: Spent = { read: 0, written: 0, sqlMs: 0, trips: 0 };
  const inner = new WeakMap<Statement, Statement>();
  const add = (answers: unknown[]) => {
    spent.trips++;
    for (const { meta } of answers as Array<{ meta: Meta }>) {
      spent.read += meta.rows_read;
      spent.written += meta.rows_written;
      spent.sqlMs += meta.duration;
    }
  };
  const wrap = (statement: Statement): Statement => {
    const outer: Statement = {
      bind: (...values: Value[]) => wrap(statement.bind(...values)),
      async all<T>() {
        const answer = await statement.all<T>();
        add([answer]);
        return answer;
      },
    };
    inner.set(outer, statement);
    return outer;
  };
  return {
    db: {
      prepare: (text) => wrap(db.prepare(text)),
      async batch<T>(statements: Statement[]) {
        const answers = await db.batch<T>(statements.map((s) => inner.get(s) as Statement));
        add(answers);
        return answers;
      },
    },
    take() {
      const was = spent;
      spent = { read: 0, written: 0, sqlMs: 0, trips: 0 };
      return was;
    },
  };
}

const middle = (numbers: number[], part: number) =>
  Math.round([...numbers].sort((a, b) => a - b)[Math.floor(numbers.length * part)] ?? 0);

describe("the real D1", () => {
  it("settings of a connection, and its clock", async () => {
    const { db } = await newWorld();
    const pragma = async (name: string) =>
      Object.values((await sql(db, `PRAGMA ${name}`))[0] ?? {})[0];
    expect([await pragma("recursive_triggers"), await pragma("foreign_keys")]).toEqual([0, 1]);
    // It outlives the batch, unlike foreign_keys, which cannot be turned off.
    await db.batch([
      db.prepare("PRAGMA recursive_triggers = ON"),
      db.prepare("PRAGMA foreign_keys = OFF"),
    ]);
    await sql(db, "PRAGMA foreign_keys = OFF");
    expect([await pragma("recursive_triggers"), await pragma("foreign_keys")]).toEqual([1, 1]);
    await sql(db, "PRAGMA recursive_triggers = OFF");
    const [clock] = await sql<{ t: number; type: string; day: number }>(
      db,
      "SELECT unixepoch() AS t, typeof(unixepoch()) AS type, unixepoch('now','start of day') AS day",
    );
    expect(clock?.type).toBe("integer");
    expect(Number(clock?.day) % 86_400).toBe(0);
    expect(Math.abs(Number(clock?.t) - Date.now() / 1000)).toBeLessThan(5);
  });

  it("a batch whose last statement fails leaves nothing, and returns rows when it passes", async () => {
    const world = await newWorld();
    const { db } = world;
    await join(world, "sub-a");
    const before = await dump(db);
    const insert = (key: string) =>
      db.prepare(
        `INSERT INTO item_blocks (item_key, scope, ref, created_at)
         VALUES ('${key}','all','r',1) RETURNING seq, item_key`,
      );
    for (const last of [
      "INSERT INTO settings (only_row) VALUES (2)",
      "INSERT INTO sessions VALUES ('s','nobody',1,'d',9)",
      "INSERT INTO no_such_table VALUES (1)",
    ]) {
      const batch = [insert("paper:1"), db.prepare("DELETE FROM users"), db.prepare(last)];
      await expect(db.batch(batch), last).rejects.toThrow();
      expect(await dump(db)).toEqual(before);
    }
    const passed = await db.batch([insert("paper:1"), insert("paper:2")]);
    expect(passed.map((r) => r.results)).toEqual([
      [{ seq: 1, item_key: "paper:1" }],
      [{ seq: 2, item_key: "paper:2" }],
    ]);
  });

  it("two requests of one person at the same moment: one passes, every time", async () => {
    const world = await newWorld();
    const { db } = world;
    for (let round = 0; round < 10; round++) {
      const a = await join(world, `sub-${round}`);
      const both = await Promise.all([ask(db, a.id, "one"), ask(db, a.id, "two")]);
      expect(both.map((r) => r.status).sort()).toEqual(["created", "refused"]);
    }
    const a = await join(world, "sub-many");
    const many = await Promise.all(Array.from({ length: 20 }, (_, i) => ask(db, a.id, `t-${i}`)));
    expect(many.filter((r) => r.status === "created")).toHaveLength(1);
    expect([await count(db, "requests"), await count(db, "charges")]).toEqual([11, 11]);
  });

  it("what the main operations cost, with little and with much in the tables", async () => {
    const report: Record<string, Record<string, string>> = {};
    for (const people of [0, 1000]) {
      const world = await newWorld();
      await fill(world.db, people);
      const admin = await joinAdmin(world, "sub-admin");
      const a = await join(world, "sub-a");
      const { db, take } = metered(world.db);
      const cost = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
        take();
        const result = await run();
        const { read, written, sqlMs, trips } = take();
        report[name] ??= {};
        report[name][`${people} people`] =
          `read ${read}, written ${written}, sql ${sqlMs.toFixed(1)} ms, trips ${trips}`;
        return result;
      };
      await cost("sign up", () => join({ ...world, db }, "sub-new"));
      const token = await cost("new session", () => createSession(db, { userId: a.id, now: NOW }));
      await cost("check session", () => findSession(db, token, NOW));
      const requestId = await cost("request", () => asked(db, a.id, "graph-nets"));
      await cost("allowance", () => readAllowance(db, a.id, NOW));
      await cost("start build", () => startBuild(db, { requestId, buildId: "b", now: NOW }));
      const items = Array.from({ length: 100 }, (_, i) => `paper:p-${i}`);
      const result = resultFor("graph-nets", "res-x", { items });
      await cost("finish build (100 papers)", () =>
        finishBuild(db, { buildId: "b", result, now: NOW }),
      );
      const [mine] = await cost("list", () => listLineages(db, a.id));
      const lineageId = mine?.id as string;
      await cost("open page", () => openPage(db, { userId: a.id, lineageId }));
      await cost("delete lineage", () => deleteLineage(db, { userId: a.id, lineageId }));
      const action = { actorId: admin.id, targetAccountNo: a.accountNo, reason: "test", now: NOW };
      await cost("suspend", () => suspendAccount(db, action));
      await cost("leave", () => deleteAccount(db, a.id, NOW));
      const files = { async *list() {}, async remove() {} };
      const ledger = {
        known: async (ids: readonly string[]) => new Set(ids),
        failed: async () => new Map(),
        unused: async () => new Set<string>(),
      };
      const deps = { db, files, ledger };
      await cost("sweep, every 15 minutes", () => sweepOften(deps, NOW));
      await cost("sweep, hourly", () => sweepHourly(deps, NOW));
      await cost("sweep, daily", () => sweepDaily(deps, NOW));
    }
    console.table(report);
  });

  it("how long an answer takes from this machine", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const time = async (run: () => Promise<unknown>) => {
      const ms: number[] = [];
      for (let i = 0; i < 30; i++) {
        const from = performance.now();
        await run();
        ms.push(performance.now() - from);
      }
      return { half: middle(ms, 0.5), "95%": middle(ms, 0.95), worst: middle(ms, 0.999) };
    };
    console.table({
      "one row": await time(() => sql(db, "SELECT 1")),
      "one write": await time(() => sql(db, "UPDATE settings SET month_cap = month_cap")),
      "open page": await time(() => openPage(db, { userId: a.id, lineageId: "none" })),
      "batch of 5 (sign-up)": await time(() => join(world, crypto.randomUUID())),
    });
    const { meta } = (await db.prepare("SELECT 1").all()) as unknown as { meta: Meta };
    console.log("served by", meta.served_by_region);
  });
});

/** People with one lineage each, every one with a session and a settled count. */
async function fill(db: Db, people: number): Promise<void> {
  if (people === 0) return;
  const n = `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${people})`;
  await db.batch(
    [
      `INSERT INTO users ${n} SELECT 'u'||i,'N'||i,'x','user',1,1,'2027-01' FROM n`,
      `INSERT INTO identities ${n} SELECT 'google','h'||i,1,'u'||i,1 FROM n`,
      `INSERT INTO sessions ${n} SELECT 's'||i,'u'||i,1,'2027-01-01',${NOW + 999_999} FROM n`,
      `INSERT INTO results (id, theme_key, theme, stage, rules_version, manifest_key,
         manifest_sha, papers, state, built_at, blocks_seen)
       ${n} SELECT 'r'||i,'t'||i,'T','quick','r1','m'||i,'s',20,'ready',1,0 FROM n`,
      `INSERT INTO lineages ${n} SELECT 'l'||i,'u'||i,'r'||i,'T',1 FROM n`,
      `INSERT INTO charges ${n}
       SELECT 'private-'||i,'google','h'||i,1,'2027-01','build','spent',1,1 FROM n`,
    ].map((s) => db.prepare(s)),
  );
}
