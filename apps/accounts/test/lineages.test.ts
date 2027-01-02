import { readFileSync } from "node:fs";
import { join as path } from "node:path";
import { describe, expect, it } from "vitest";
import {
  cancelRequest,
  createSession,
  deleteAccount,
  deleteLineage,
  finishBuild,
  listLineages,
  listRequests,
  openLineage,
  replaceResult,
  startBuild,
  sweepEndedRequests,
  sweepUnownedResults,
} from "../src/index.js";
import { ACCOUNTS_ROOT, dump, sql, useDatabases } from "./support/db.js";
import { asked, built, count, join, MONTH, NOW, newWorld, resultFor } from "./support/world.js";

useDatabases();

const HOUR = 3600;
const noFiles = { async *list() {}, async remove() {} };

describe("only the owner", () => {
  it("another person's ID gives what a missing ID gives, on every path", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const b = await join(world, "sub-b");
    const lineageId = await built(db, a.id, "graph-nets", "res-1");
    await built(db, b.id, "speech", "res-2");
    const before = await dump(db);
    for (const id of [lineageId, "no-such-id"]) {
      expect(await openLineage(db, { userId: b.id, lineageId: id })).toBeNull();
      expect(await deleteLineage(db, { userId: b.id, lineageId: id })).toBeNull();
      expect(await cancelRequest(db, { userId: b.id, requestId: id, now: NOW })).toBeNull();
    }
    expect((await listLineages(db, b.id)).map((l) => l.title)).toEqual(["speech"]);
    expect(await listLineages(db, "no-such-user")).toEqual([]);
    expect(await dump(db)).toEqual(before);
    expect((await openLineage(db, { userId: a.id, lineageId }))?.view.title).toBe("graph nets");
  });

  it.each(["OFF", "ON"])(
    "no statement moves a lineage to another account, recursive_triggers %s",
    async (mode) => {
      const world = await newWorld();
      const { db } = world;
      const a = await join(world, "sub-a");
      const b = await join(world, "sub-b");
      const id = await built(db, a.id, "graph-nets", "res-1");
      const own = await built(db, b.id, "speech", "res-2");
      const before = await dump(db);
      const values = `VALUES ('${id}', '${b.id}', 'res-2', 'T', 1)`;
      for (const text of [
        `INSERT OR REPLACE INTO lineages ${values}`,
        `INSERT INTO lineages ${values} ON CONFLICT (id) DO UPDATE SET user_id = excluded.user_id`,
        `UPDATE lineages SET user_id = '${b.id}' WHERE id = '${id}'`,
        `UPDATE OR REPLACE lineages SET id = '${id}' WHERE id = '${own}'`,
      ]) {
        const run = db.batch([db.prepare(`PRAGMA recursive_triggers = ${mode}`), db.prepare(text)]);
        await expect(run, text).rejects.toThrow(/lineage_owner_is_fixed|row_exists/);
      }
      expect(await dump(db)).toEqual(before);
    },
  );

  it("every statement of lineages.ts has the owner's condition", () => {
    const text = readFileSync(path(ACCOUNTS_ROOT, "src/lineages.ts"), "utf8");
    const statements = text.match(/(["`])(?:SELECT|UPDATE|DELETE|INSERT)[\s\S]*?\1/g) ?? [];
    expect(statements).toHaveLength(7);
    for (const s of statements) expect(s).toMatch(/\buser_id = :userId\b/);
  });

  it("the view for the browser has no result ID, file name or user", async () => {
    const world = await newWorld();
    const a = await join(world, "sub-a");
    await built(world.db, a.id, "graph-nets", "res-1");
    const text = JSON.stringify(await listLineages(world.db, a.id));
    for (const hidden of ["res-1", "manifest", a.id, a.hash, "Canonical"]) {
      expect(text).not.toContain(hidden);
    }
  });
});

describe("one result, several owners", () => {
  it("two people wait for one build; each sees only their own typing", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const b = await join(world, "sub-b");
    for (const [person, title] of [
      [a, "Graph Nets"],
      [b, "graph-NETS"],
    ] as const) {
      const requestId = await asked(db, person.id, "graph-nets", { title });
      await startBuild(db, { requestId, buildId: "shared", now: NOW });
    }
    const finish = { buildId: "shared", result: resultFor("graph-nets", "res-1"), now: NOW };
    expect(await finishBuild(db, finish)).toBe("stored");
    // A lost answer: the repeat must not tell the caller to delete the files.
    expect(await finishBuild(db, finish)).toBe("stored");
    expect((await listLineages(db, a.id)).map((l) => l.title)).toEqual(["Graph Nets"]);
    expect((await listLineages(db, b.id)).map((l) => l.title)).toEqual(["graph-NETS"]);
    expect([await count(db, "results"), await count(db, "requests")]).toEqual([1, 0]);
    expect(await sql(db, "SELECT DISTINCT state FROM charges")).toEqual([{ state: "spent" }]);

    await deleteAccount(db, a.id, NOW);
    await sweepUnownedResults(db, noFiles, NOW + 48 * HOUR);
    expect(await listLineages(db, b.id)).toHaveLength(1);
  });

  it("an expansion moves every owner and leaves the old version to the sweep", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const lineageId = await built(db, a.id, "graph-nets", "res-1");
    const result = resultFor("graph-nets", "res-2", { stage: "expanded", papers: 84 });
    expect(await replaceResult(db, { previousId: "res-1", result })).toBe("stored");
    expect(await listLineages(db, a.id)).toMatchObject([{ id: lineageId, papers: 84 }]);
    expect(await sql(db, "SELECT id FROM results WHERE unowned_since IS NOT NULL")).toEqual([
      { id: "res-1" },
    ]);
    await deleteLineage(db, { userId: a.id, lineageId });
    const late = resultFor("graph-nets", "res-3", { stage: "expanded" });
    expect(await replaceResult(db, { previousId: "res-2", result: late })).toBe("nobody");
  });

  it("a build for another theme gives nobody anything", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const requestId = await asked(db, a.id, "graph-nets");
    await startBuild(db, { requestId, buildId: "b", now: NOW });
    expect(
      await finishBuild(db, { buildId: "b", result: resultFor("speech", "res-1"), now: NOW }),
    ).toBe("nobody");
    expect(await count(db, "results")).toBe(0);
  });
});

describe("repeats and mix-ups of the generation side", () => {
  it("a repeat with a fresh result ID but the same files is stored already", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const requestId = await asked(db, a.id, "graph-nets");
    await startBuild(db, { requestId, buildId: "b", now: NOW });
    const result = resultFor("graph-nets", "res-1");
    await finishBuild(db, { buildId: "b", result, now: NOW });
    const again = { ...result, id: "res-other" };
    expect(await finishBuild(db, { buildId: "b", result: again, now: NOW })).toBe("stored");
    expect(await sql(db, "SELECT id FROM results")).toEqual([{ id: "res-1" }]);
  });

  it("two results cannot share files, which the sweep of one would delete", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    await built(db, a.id, "graph-nets", "res-1");
    const before = await dump(db);
    const result = resultFor("graph-nets", "res-2", {
      manifestKey: "results/res-1/manifest.json",
    });
    await expect(replaceResult(db, { previousId: "res-1", result })).rejects.toThrow(/row_exists/);
    expect(await dump(db)).toEqual(before);
  });

  it("a person who joins after the end gets the result when the end is repeated", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const b = await join(world, "sub-b");
    const late = await asked(db, b.id, "graph-nets");
    const first = await asked(db, a.id, "graph-nets");
    await startBuild(db, { requestId: first, buildId: "b", now: NOW });
    const finish = { buildId: "b", result: resultFor("graph-nets", "res-1"), now: NOW };
    expect(await finishBuild(db, finish)).toBe("stored");
    await startBuild(db, { requestId: late, buildId: "b", now: NOW });
    expect(await finishBuild(db, finish)).toBe("stored");
    expect(await count(db, "requests")).toBe(0);
    expect(await listLineages(db, b.id)).toHaveLength(1);
    expect(await sql(db, "SELECT state FROM charges")).toEqual([
      { state: "spent" },
      { state: "spent" },
    ]);
  });
});

describe("removal requests", () => {
  const block = (db: Parameters<typeof sql>[0], item: string, scope: string) =>
    sql(
      db,
      "INSERT INTO item_blocks (item_key, scope, ref, created_at) VALUES (?, ?, 'ref-1', 1)",
      item,
      scope,
    );

  it("hide a result made before them; a version made after is shown", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const lineageId = await built(db, a.id, "graph-nets", "res-1");
    await block(db, "paper:res-1-1", "quote");
    const hidden = await openLineage(db, { userId: a.id, lineageId });
    expect([hidden?.view.visibility, hidden?.file]).toEqual(["withheld", null]);
    const result = resultFor("graph-nets", "res-2", { items: ["paper:res-1-1"], blocksSeen: 1 });
    expect(await replaceResult(db, { previousId: "res-1", result })).toBe("stored");
    expect((await openLineage(db, { userId: a.id, lineageId }))?.view.visibility).toBe("ready");
  });

  it("arriving during the build stop the save and change nothing", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const requestId = await asked(db, a.id, "graph-nets");
    await startBuild(db, { requestId, buildId: "b", now: NOW });
    await block(db, "author:A1", "quote");
    const result = resultFor("graph-nets", "res-1");
    expect(await finishBuild(db, { buildId: "b", result, now: NOW })).toBe("blocked");
    expect((await listRequests(db, a.id))[0]?.view.state).toBe("building");
    await block(db, "paper:gone", "all");
    const kept = { ...result, items: ["paper:gone"], blocksSeen: 99 };
    expect(await finishBuild(db, { buildId: "b", result: kept, now: NOW })).toBe("blocked");
    const clean = { ...result, blocksSeen: 2 };
    expect(await finishBuild(db, { buildId: "b", result: clean, now: NOW })).toBe("stored");
  });

  it("a stopped result is withheld from everybody at once", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const lineageId = await built(db, a.id, "graph-nets", "res-1");
    await sql(db, "UPDATE results SET state = 'stopped' WHERE id = 'res-1'");
    expect(await openLineage(db, { userId: a.id, lineageId })).toMatchObject({
      view: { visibility: "withheld" },
      file: null,
    });
  });
});

describe("a stopped result and careless builders", () => {
  it("an expansion does not bring a stopped result back", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const lineageId = await built(db, a.id, "graph-nets", "res-1");
    await sql(db, "UPDATE results SET state = 'stopped' WHERE id = 'res-1'");
    const result = resultFor("graph-nets", "res-2", { stage: "expanded" });
    expect(await replaceResult(db, { previousId: "res-1", result })).toBe("nobody");
    expect(await openLineage(db, { userId: a.id, lineageId })).toMatchObject({
      view: { visibility: "withheld" },
      file: null,
    });
  });

  it("nor does a repeat of an expansion that was saved before the stop", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const b = await join(world, "sub-b");
    await built(db, a.id, "graph-nets", "res-1");
    const result = resultFor("graph-nets", "res-2", { stage: "expanded" });
    expect(await replaceResult(db, { previousId: "res-1", result })).toBe("stored");
    await sql(db, "INSERT INTO lineages VALUES ('l-b', ?, 'res-1', 'T', 1)", b.id);
    await sql(db, "UPDATE results SET state = 'stopped' WHERE id = 'res-1'");
    await replaceResult(db, { previousId: "res-1", result });
    expect(await openLineage(db, { userId: b.id, lineageId: "l-b" })).toMatchObject({
      view: { visibility: "withheld" },
      file: null,
    });
  });

  it("a build cannot claim to have seen removals that had not arrived", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const requestId = await asked(db, a.id, "graph-nets");
    await startBuild(db, { requestId, buildId: "b", now: NOW });
    const result = resultFor("graph-nets", "res-1", { blocksSeen: 1e9 });
    expect(await finishBuild(db, { buildId: "b", result, now: NOW })).toBe("stored");
    await sql(
      db,
      "INSERT INTO item_blocks (item_key, scope, ref, created_at) VALUES ('author:A1', 'quote', 'r', 1)",
    );
    expect(await listLineages(db, a.id)).toMatchObject([{ visibility: "withheld" }]);
  });

  it("a result without a paper is not stored: no removal could find it", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const requestId = await asked(db, a.id, "graph-nets");
    await startBuild(db, { requestId, buildId: "b", now: NOW });
    for (const items of [[], ["author:A1"]]) {
      const result = resultFor("graph-nets", "res-1", { items });
      await expect(finishBuild(db, { buildId: "b", result, now: NOW })).rejects.toThrow(TypeError);
    }
    expect(await count(db, "results")).toBe(0);
  });
});

describe("after create and delete", () => {
  /** Values of one row that a second row could be joined on. */
  const marks = (row: Record<string, unknown>) =>
    Object.values(row).filter((v) => (typeof v === "string" ? v.length > 7 : Number(v) > 1e9));

  it("no row, and no chain of rows, ties the person to the theme", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const b = await join(world, "sub-b");
    await createSession(db, { userId: a.id, now: NOW });
    for (const [person, title] of [
      [a, "Zebra Nets A"],
      [b, "Zebra Nets B"],
    ] as const) {
      const requestId = await asked(db, person.id, "zebra-nets", { title });
      await startBuild(db, { requestId, buildId: "shared", now: NOW });
    }
    const result = resultFor("zebra-nets", "res-1", { builtAt: NOW + 5 });
    await finishBuild(db, { buildId: "shared", result, now: NOW + 5 });
    const lineageId = (await listLineages(db, a.id))[0]?.id as string;
    await deleteLineage(db, { userId: a.id, lineageId });

    // B still has the result, so the theme stays. Nothing leads to it from A.
    const all = await dump(db);
    expect(all.some(([, row]) => JSON.stringify(row).includes("zebra"))).toBe(true);
    expect(all.some(([, row]) => JSON.stringify(row).includes("Zebra Nets A"))).toBe(false);
    const ofA = all.filter(([, row]) => marks(row).some((m) => m === a.id || m === a.hash));
    expect(ofA.map(([t]) => t).sort()).toEqual(["charges", "identities", "sessions", "users"]);
    const themed = all.filter(([, row]) => /zebra/i.test(JSON.stringify(row)));
    const themeMarks = new Set(themed.flatMap(([, row]) => marks(row)));
    for (const [table, row] of ofA) {
      const shared = marks(row).filter((m) => themeMarks.has(m));
      expect(shared, table).toEqual([]);
    }

    // With the last owner gone the theme itself goes.
    await deleteAccount(db, b.id, NOW);
    await sweepUnownedResults(db, noFiles, NOW + 24 * HOUR);
    await sweepEndedRequests(db, NOW + 24 * HOUR);
    expect(/zebra/i.test(JSON.stringify(await dump(db)))).toBe(false);
  });

  it("neither the day nor the row order ties a count to a result others still have", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const b = await join(world, "sub-b");
    // Mid-month: every settled count carries the first day of its month.
    const now = Date.parse(`${MONTH}-15T12:00:00Z`) / 1000;
    for (const person of [a, b]) {
      const requestId = await asked(db, person.id, "zebra-nets", { now });
      await startBuild(db, { requestId, buildId: "shared", now });
    }
    const result = resultFor("zebra-nets", "res-1", { builtAt: now + 5 });
    await finishBuild(db, { buildId: "shared", result, now: now + 5 });
    await deleteAccount(db, a.id, now + 9);
    expect(await count(db, "results")).toBe(1);
    expect(
      await sql(
        db,
        `SELECT r.theme FROM charges c JOIN results r
         ON r.built_at / 86400 IN (c.created_at / 86400, c.updated_at / 86400)`,
      ),
    ).toEqual([]);
    await expect(sql(db, "SELECT rowid FROM charges")).rejects.toThrow(/no such column/);
  });

  it("a deleted account leaves only its count and its log line", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    await createSession(db, { userId: a.id, now: NOW });
    await built(db, a.id, "graph-nets", "res-1");
    const open = await asked(db, a.id, "speech");
    await startBuild(db, { requestId: open, buildId: "b", now: NOW });
    expect(await deleteAccount(db, a.id, NOW)).toBe("deleted");
    expect(await deleteAccount(db, a.id, NOW)).toBe("missing");
    for (const t of ["users", "identities", "sessions", "lineages", "requests"]) {
      expect(await count(db, t), t).toBe(0);
    }
    expect(await sql(db, "SELECT state FROM charges")).toEqual([
      { state: "spent" },
      { state: "spent" },
    ]);
    expect(await sql(db, "SELECT kind FROM deletions ORDER BY kind")).toEqual([
      { kind: "lineage" },
      { kind: "user" },
    ]);
    expect(
      await finishBuild(db, { buildId: "b", result: resultFor("speech", "res-2"), now: NOW }),
    ).toBe("nobody");
  });
});
