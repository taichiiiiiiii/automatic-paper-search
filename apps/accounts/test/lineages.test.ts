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
import { asked, built, count, join, NOW, newWorld, resultFor } from "./support/world.js";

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
      expect(await deleteLineage(db, { userId: b.id, lineageId: id })).toBe(false);
      expect(await cancelRequest(db, { userId: b.id, requestId: id, now: NOW })).toBe(false);
    }
    expect((await listLineages(db, b.id)).map((l) => l.title)).toEqual(["speech"]);
    expect(await listLineages(db, "no-such-user")).toEqual([]);
    expect(await dump(db)).toEqual(before);
    expect((await openLineage(db, { userId: a.id, lineageId }))?.view.title).toBe("graph nets");
  });

  it("every statement of lineages.ts has the owner's condition", () => {
    const text = readFileSync(path(ACCOUNTS_ROOT, "src/lineages.ts"), "utf8");
    const statements = text.match(/(["`])(?:SELECT|UPDATE|DELETE|INSERT)[\s\S]*?\1/g) ?? [];
    expect(statements).toHaveLength(3);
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
    expect((await listRequests(db, a.id))[0]?.state).toBe("building");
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
