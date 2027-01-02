import { describe, expect, it } from "vitest";
import {
  cancelRequest,
  createSession,
  type Db,
  deleteAccount,
  deleteLineage,
  failBuild,
  finishBuild,
  listLineages,
  listRequests,
  openPage,
  readAllowance,
  removeEndedRequest,
  replaceResult,
  startBuild,
  sweepEndedRequests,
  withdrawRequest,
} from "../src/index.js";
import { dump, sql, useDatabases } from "./support/db.js";
import {
  ask,
  built,
  chargeStates,
  count,
  join,
  NOW,
  newWorld,
  type Person,
  resultFor,
} from "./support/world.js";

useDatabases();

/** Asks, expects a yes, and returns both numbers. */
async function open(db: Db, person: Person, themeKey: string, more: object = {}) {
  const made = await ask(db, person.id, themeKey, more);
  if (made.status !== "created") throw new Error(`request: ${made.reason}`);
  return { requestId: made.requestId, lineageId: made.lineageId };
}
const start = (db: Db, requestId: string, buildId: string) =>
  startBuild(db, { requestId, buildId, now: NOW });
const finish = (db: Db, buildId: string, themeKey: string, resultId: string) =>
  finishBuild(db, { buildId, result: resultFor(themeKey, resultId), now: NOW });
const stateOf = async (db: Db, userId: string, lineageId: string) =>
  (await openPage(db, { userId, lineageId }))?.view.state ?? null;

describe("one address from the request to the finished lineage", () => {
  it("waiting, building, ready, expanded, withheld, deleted", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const { requestId, lineageId } = await open(db, a, "graph-nets");
    const at = { userId: a.id, lineageId };
    expect(lineageId).toMatch(/^[0-9a-f]{32}$/);
    expect(await openPage(db, at)).toEqual({
      view: {
        id: lineageId,
        title: "graph nets",
        requestedAt: NOW,
        state: "waiting",
        reason: null,
      },
      file: null,
      requestId,
    });
    await start(db, requestId, "b");
    expect(await stateOf(db, a.id, lineageId)).toBe("building");
    expect(await finish(db, "b", "graph-nets", "res-1")).toBe("stored");
    expect(await openPage(db, at)).toMatchObject({
      view: { id: lineageId, state: "ready", stage: "quick", rebuild: null },
      file: { manifestKey: "results/res-1/manifest.json" },
      requestId: null,
    });
    const result = resultFor("graph-nets", "res-2", { stage: "expanded", papers: 84 });
    expect(await replaceResult(db, { previousId: "res-1", result })).toBe("stored");
    expect(await openPage(db, at)).toMatchObject({
      view: { id: lineageId, state: "ready", stage: "expanded", papers: 84 },
    });
    await sql(db, "UPDATE results SET state = 'stopped' WHERE id = 'res-2'");
    expect(await openPage(db, at)).toMatchObject({ view: { state: "withheld" }, file: null });
    expect((await listLineages(db, a.id)).map((l) => l.id)).toEqual([lineageId]);
    expect(await deleteLineage(db, at)).toEqual({ cancelled: null });
    expect(await openPage(db, at)).toBeNull();
  });

  it("failed with its reason, and cancelled, until the sweep", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const one = await open(db, a, "one");
    await start(db, one.requestId, "b1");
    await failBuild(db, { buildId: "b1", reason: "too_few_papers", now: NOW });
    const two = await open(db, a, "two");
    await cancelRequest(db, { userId: a.id, requestId: two.requestId, now: NOW });
    expect((await openPage(db, { userId: a.id, lineageId: one.lineageId }))?.view).toMatchObject({
      state: "failed",
      reason: "too_few_papers",
    });
    expect(await stateOf(db, a.id, two.lineageId)).toBe("cancelled");
    expect((await listRequests(db, a.id)).map((r) => r.view.id).sort()).toEqual(
      [one.lineageId, two.lineageId].sort(),
    );
    await sweepEndedRequests(db, NOW + 86_400);
    expect(await stateOf(db, a.id, one.lineageId)).toBeNull();
  });

  it("another person's ID gives what a missing one gives, in every state", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const b = await join(world, "sub-b");
    const { requestId, lineageId } = await open(db, a, "graph-nets");
    const check = async (state: string) => {
      expect(await stateOf(db, a.id, lineageId)).toBe(state);
      const before = await dump(db);
      // The request's own number opens nothing either, not even for A.
      for (const [userId, id] of [
        [b.id, lineageId],
        [b.id, "no-such-id"],
        ["no-such-user", lineageId],
        [a.id, requestId],
      ] as const) {
        expect(await openPage(db, { userId, lineageId: id })).toBeNull();
        expect(await removeEndedRequest(db, { userId, lineageId: id })).toBe(false);
        expect(await deleteLineage(db, { userId, lineageId: id })).toBeNull();
      }
      expect(await dump(db)).toEqual(before);
    };
    await check("waiting");
    await start(db, requestId, "b");
    await check("building");
    await finish(db, "b", "graph-nets", "res-1");
    await check("ready");
    const again = await open(db, a, "graph-nets", { rebuild: true });
    await start(db, again.requestId, "b2");
    await failBuild(db, { buildId: "b2", reason: "checks_failed", now: NOW });
    await check("ready");
    await sql(db, "UPDATE results SET state = 'stopped'");
    await check("withheld");
    const failed = await open(db, b, "speech");
    await start(db, failed.requestId, "b3");
    await failBuild(db, { buildId: "b3", reason: "checks_failed", now: NOW });
    expect(await openPage(db, { userId: a.id, lineageId: failed.lineageId })).toBeNull();
  });

  it("the view has no request number, result ID, file name or user", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const { requestId, lineageId } = await open(db, a, "graph-nets");
    const see = async () => JSON.stringify((await openPage(db, { userId: a.id, lineageId }))?.view);
    const texts = [await see()];
    await start(db, requestId, "build-1");
    await finish(db, "build-1", "graph-nets", "res-1");
    const again = await open(db, a, "graph-nets", { rebuild: true });
    texts.push(await see());
    for (const text of texts) {
      for (const hidden of [
        requestId,
        again.requestId,
        "res-1",
        "build-1",
        "manifest",
        a.id,
        a.hash,
      ])
        expect(text).not.toContain(hidden);
    }
  });

  it("people who share a build, and one who joins after its end, keep their own ID", async () => {
    const world = await newWorld();
    const { db } = world;
    const people = await Promise.all(["sub-a", "sub-b", "sub-c"].map((s) => join(world, s)));
    const asks = [];
    for (const p of people) asks.push({ p, ...(await open(db, p, "graph-nets")) });
    const [a, b, late] = asks as [(typeof asks)[0], (typeof asks)[0], (typeof asks)[0]];
    await start(db, a.requestId, "shared");
    await start(db, b.requestId, "shared");
    expect(await finish(db, "shared", "graph-nets", "res-1")).toBe("stored");
    await start(db, late.requestId, "shared");
    expect(await stateOf(db, late.p.id, late.lineageId)).toBe("building");
    expect(await finish(db, "shared", "graph-nets", "res-1")).toBe("stored");
    for (const { p, lineageId } of asks) {
      expect((await listLineages(db, p.id)).map((l) => l.id)).toEqual([lineageId]);
      expect(await stateOf(db, p.id, lineageId)).toBe("ready");
    }
    expect(new Set(asks.map((x) => x.lineageId)).size).toBe(3);
    expect(await count(db, "results")).toBe(1);
  });
});

describe("a new version of a lineage", () => {
  it("keeps the ID; the old version stays visible until the end, and after a failure", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const b = await join(world, "sub-b");
    const lineageId = await built(db, a.id, "graph-nets", "res-1");
    await built(db, b.id, "graph-nets", "res-b");
    const at = { userId: a.id, lineageId };
    const first = await open(db, a, "graph-nets", { rebuild: true });
    expect(first.lineageId).toBe(lineageId);
    expect(await openPage(db, at)).toMatchObject({
      view: { state: "ready", rebuild: { state: "waiting", reason: null } },
      file: { manifestKey: "results/res-1/manifest.json" },
      requestId: first.requestId,
    });
    await start(db, first.requestId, "b1");
    await failBuild(db, { buildId: "b1", reason: "checks_failed", now: NOW });
    expect((await openPage(db, at))?.view).toMatchObject({
      state: "ready",
      rebuild: { state: "failed", reason: "checks_failed" },
    });
    // The next try takes the failed one's place. Its refund stays a refund.
    const second = await open(db, a, "graph-nets", { rebuild: true });
    expect(second.lineageId).toBe(lineageId);
    expect((await listRequests(db, a.id)).map((r) => r.requestId)).toEqual([second.requestId]);
    expect(await chargeStates(db)).toEqual(["held", "refunded", "spent", "spent"]);
    await start(db, second.requestId, "b2");
    expect(await finish(db, "b2", "graph-nets", "res-2")).toBe("stored");
    expect(await openPage(db, at)).toMatchObject({
      view: { id: lineageId, state: "ready", rebuild: null },
      file: { manifestKey: "results/res-2/manifest.json" },
    });
    expect(await sql(db, "SELECT result_id FROM lineages WHERE user_id = ?", b.id)).toEqual([
      { result_id: "res-b" },
    ]);
  });

  it("a refused request leaves the failed one where it is", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const lineageId = await built(db, a.id, "graph-nets", "res-1");
    const { requestId } = await open(db, a, "graph-nets", { rebuild: true });
    await start(db, requestId, "b");
    await failBuild(db, { buildId: "b", reason: "checks_failed", now: NOW });
    await sql(db, "UPDATE settings SET accepting = 0");
    const before = await dump(db);
    expect(await ask(db, a.id, "graph-nets", { rebuild: true })).toMatchObject({
      reason: "closed",
    });
    expect(await dump(db)).toEqual(before);
    expect(await removeEndedRequest(db, { userId: a.id, lineageId })).toBe(true);
    expect((await openPage(db, { userId: a.id, lineageId }))?.view).toMatchObject({
      state: "ready",
      rebuild: null,
    });
  });
});

describe("a lineage beside an open request", () => {
  const add = (db: Db, id: string, userId: string, resultId: string) =>
    sql(db, "INSERT INTO lineages VALUES (?, ?, ?, 'T', 1)", id, userId, resultId);

  it.each(["waiting", "building"])(
    "of the same theme is refused while %s, and the page's ID still gets its lineage",
    async (state) => {
      const world = await newWorld();
      const { db } = world;
      const a = await join(world, "sub-a");
      const b = await join(world, "sub-b");
      await built(db, b.id, "graph-nets", "res-b");
      await built(db, b.id, "speech", "res-s");
      const { requestId, lineageId } = await open(db, a, "graph-nets");
      if (state === "building") await start(db, requestId, "b");
      await expect(add(db, "reused", a.id, "res-b")).rejects.toThrow(/request_is_open/);
      // Another theme is no conflict.
      await add(db, "other", a.id, "res-s");
      await start(db, requestId, "b");
      expect(await finish(db, "b", "graph-nets", "res-1")).toBe("stored");
      expect(await stateOf(db, a.id, lineageId)).toBe("ready");
      expect(await count(db, "lineages")).toBe(4);
    },
  );

  it("is allowed once the request is over", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const b = await join(world, "sub-b");
    await built(db, b.id, "graph-nets", "res-b");
    const { requestId } = await open(db, a, "graph-nets");
    await cancelRequest(db, { userId: a.id, requestId, now: NOW });
    await add(db, "reused", a.id, "res-b");
    expect(await stateOf(db, a.id, "reused")).toBe("ready");
  });
});

describe("removing a request that is over", () => {
  it("works for failed and cancelled ones at once, and never touches the count", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const failed = await open(db, a, "one");
    await start(db, failed.requestId, "b1");
    await failBuild(db, { buildId: "b1", reason: "lost", now: NOW });
    const early = await open(db, a, "two");
    await cancelRequest(db, { userId: a.id, requestId: early.requestId, now: NOW });
    const lateCancel = await open(db, a, "three");
    await start(db, lateCancel.requestId, "b3");
    await cancelRequest(db, { userId: a.id, requestId: lateCancel.requestId, now: NOW });
    const charges = await sql(db, "SELECT * FROM charges ORDER BY id");
    expect(await chargeStates(db)).toEqual(["refunded", "released", "spent"]);
    const used = (await readAllowance(db, a.id, NOW))?.used;
    for (const { lineageId } of [failed, early, lateCancel]) {
      const at = { userId: a.id, lineageId };
      expect([await removeEndedRequest(db, at), await removeEndedRequest(db, at)]).toEqual([
        true,
        false,
      ]);
      expect(await openPage(db, at)).toBeNull();
    }
    // Late words from the generation side find nothing to change.
    expect(await failBuild(db, { buildId: "b1", reason: "lost", now: NOW })).toBe(0);
    expect(await finish(db, "b3", "three", "res-3")).toBe("nobody");
    expect(await withdrawRequest(db, early.requestId, NOW)).toBe(false);
    expect(await sql(db, "SELECT * FROM charges ORDER BY id")).toEqual(charges);
    expect((await readAllowance(db, a.id, NOW))?.used).toBe(used);
    expect(await count(db, "requests")).toBe(0);
  });

  it("does not stop an open one", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const { requestId, lineageId } = await open(db, a, "one");
    const at = { userId: a.id, lineageId };
    expect(await removeEndedRequest(db, at)).toBe(false);
    await start(db, requestId, "b");
    expect(await removeEndedRequest(db, at)).toBe(false);
    expect(await stateOf(db, a.id, lineageId)).toBe("building");
    expect(await chargeStates(db)).toEqual(["held"]);
  });
});

describe("two things at once", () => {
  const ORDERS = [
    ["the person first", false],
    ["the build first", true],
  ] as const;
  const both = (flip: boolean, person: () => Promise<unknown>, build: () => Promise<unknown>) =>
    flip
      ? Promise.all([build(), person()]).then(([b, p]) => [p, b])
      : Promise.all([person(), build()]);

  it.each(ORDERS)("cancel against finish, %s: one of them wins whole", async (_, flip) => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const { requestId, lineageId } = await open(db, a, "graph-nets");
    await start(db, requestId, "b");
    const [cancelled, stored] = await both(
      flip,
      () => cancelRequest(db, { userId: a.id, requestId, now: NOW }),
      () => finish(db, "b", "graph-nets", "res-1"),
    );
    expect([
      [null, "stored", "ready", 1, 1, 0],
      ["building", "nobody", "cancelled", 0, 0, 1],
    ]).toContainEqual([
      cancelled,
      stored,
      await stateOf(db, a.id, lineageId),
      await count(db, "lineages"),
      await count(db, "results"),
      await count(db, "requests"),
    ]);
    expect(await chargeStates(db)).toEqual(["spent"]);
  });

  it.each(ORDERS)("cancel against finish of a new version, %s", async (_, flip) => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    await built(db, a.id, "graph-nets", "res-1");
    const { requestId, lineageId } = await open(db, a, "graph-nets", { rebuild: true });
    await start(db, requestId, "b");
    const [cancelled] = await both(
      flip,
      () => cancelRequest(db, { userId: a.id, requestId, now: NOW }),
      () => finish(db, "b", "graph-nets", "res-2"),
    );
    expect(await sql(db, "SELECT id, result_id FROM lineages")).toEqual([
      { id: lineageId, result_id: cancelled === null ? "res-2" : "res-1" },
    ]);
  });

  it.each(ORDERS)("delete against finish, %s: the lineage never comes back", async (_, flip) => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    await built(db, a.id, "graph-nets", "res-1");
    const { requestId, lineageId } = await open(db, a, "graph-nets", { rebuild: true });
    await start(db, requestId, "b");
    const [gone, stored] = await both(
      flip,
      () => deleteLineage(db, { userId: a.id, lineageId }),
      () => finish(db, "b", "graph-nets", "res-2"),
    );
    expect([
      [{ cancelled: null }, "stored"],
      [{ cancelled: { requestId, was: "building" } }, "nobody"],
    ]).toContainEqual([gone, stored]);
    await finish(db, "b", "graph-nets", "res-2");
    expect(await openPage(db, { userId: a.id, lineageId })).toBeNull();
    expect([await count(db, "lineages"), await count(db, "requests")]).toEqual([0, 0]);
    expect(await chargeStates(db)).toEqual(["spent", "spent"]);
  });

  it("deleting before a new version has started gives its count back", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    await built(db, a.id, "graph-nets", "res-1");
    const { requestId, lineageId } = await open(db, a, "graph-nets", { rebuild: true });
    expect(await deleteLineage(db, { userId: a.id, lineageId })).toEqual({
      cancelled: { requestId, was: "waiting" },
    });
    expect(await start(db, requestId, "b")).toBe(false);
    expect(await chargeStates(db)).toEqual(["released", "spent"]);
    const settled = await sql(db, "SELECT DISTINCT created_at, updated_at FROM charges");
    expect(settled).toHaveLength(1);
    const next = await open(db, a, "graph-nets");
    expect(next.lineageId).not.toBe(lineageId);
  });

  it("five ends of one build at once store it once, under the same ID", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const { requestId, lineageId } = await open(db, a, "graph-nets");
    await start(db, requestId, "b");
    const all = await Promise.all(
      Array.from({ length: 5 }, () => finish(db, "b", "graph-nets", "res-1")),
    );
    expect(all).toEqual(Array(5).fill("stored"));
    expect(await sql(db, "SELECT id, result_id FROM lineages")).toEqual([
      { id: lineageId, result_id: "res-1" },
    ]);
    expect(await chargeStates(db)).toEqual(["spent"]);
    // The repeat after a delete does not bring it back either.
    await deleteLineage(db, { userId: a.id, lineageId });
    await finish(db, "b", "graph-nets", "res-1");
    expect(await openPage(db, { userId: a.id, lineageId })).toBeNull();
  });
});

describe("what is left afterwards", () => {
  it("the table refuses one number for both, and two requests for one page", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const { lineageId } = await open(db, a, "one");
    const add = (id: string, lineage: string) =>
      sql(
        db,
        "INSERT INTO requests VALUES (?, ?, ?, NULL, 'two', 'two', 'failed', NULL, 1, 1)",
        id,
        lineage,
        a.id,
      );
    await expect(add("same", "same")).rejects.toThrow(/CHECK/);
    await expect(add("r2", lineageId)).rejects.toThrow(/UNIQUE/);
    await add("r2", "l2");
  });

  it.each(["lineage", "account", "failed request", "new version"])(
    "no row joins the count to the page after the %s is removed",
    async (what) => {
      const world = await newWorld();
      const { db } = world;
      const a = await join(world, "sub-a");
      await createSession(db, { userId: a.id, now: NOW });
      const { requestId, lineageId } = await open(db, a, "zebra-nets");
      const requests = [requestId];
      await start(db, requestId, "b1");
      if (what === "failed request") {
        await failBuild(db, { buildId: "b1", reason: "checks_failed", now: NOW });
        expect(await removeEndedRequest(db, { userId: a.id, lineageId })).toBe(true);
      } else {
        await finish(db, "b1", "zebra-nets", "res-1");
        if (what === "new version") {
          const again = await open(db, a, "zebra-nets", { rebuild: true });
          requests.push(again.requestId);
          await start(db, again.requestId, "b2");
        }
        if (what === "account") expect(await deleteAccount(db, a.id, NOW)).toBe("deleted");
        else await deleteLineage(db, { userId: a.id, lineageId });
      }
      const all = await dump(db);
      const naming = (value: string) =>
        all.filter(([, row]) => JSON.stringify(row).includes(value)).map(([t]) => t);
      // The page's ID stays only in the restore log, next to no person, count or theme.
      expect(naming(lineageId)).toEqual(what === "failed request" ? [] : ["deletions"]);
      for (const id of requests) expect(naming(id)).toEqual(["charges"]);
      const log = all.filter(([t]) => t === "deletions").map(([, row]) => row);
      for (const row of log.filter((r) => r.kind === "lineage")) {
        expect(row).toMatchObject({ target_id: lineageId, value: null });
      }
      // The theme is in the ownerless result alone, until the sweep.
      const themed = new Set(naming("zebra"));
      expect([...themed]).toEqual(what === "failed request" ? [] : ["results"]);
      expect(naming(a.hash).sort()).toEqual(
        [...requests.map(() => "charges"), ...(what === "account" ? [] : ["identities"])].sort(),
      );
      expect(await count(db, "admin_audit")).toBe(0);
    },
  );
});
