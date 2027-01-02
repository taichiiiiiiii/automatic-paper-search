import { describe, expect, it } from "vitest";
import {
  cancelRequest,
  deleteAccount,
  failBuild,
  finishBuild,
  listRequests,
  nextMonthStart,
  readAllowance,
  startBuild,
  withdrawRequest,
} from "../src/index.js";
import { addMonths, monthOf } from "../src/time.js";
import { sql, useDatabases } from "./support/db.js";
import {
  ask,
  asked,
  built,
  chargeStates,
  count,
  join,
  MONTH,
  NOW,
  newWorld,
  resultFor,
} from "./support/world.js";

useDatabases();

async function failed(db: Parameters<typeof asked>[0], userId: string, themeKey: string) {
  const requestId = await asked(db, userId, themeKey);
  const buildId = crypto.randomUUID();
  await startBuild(db, { requestId, buildId, now: NOW });
  await failBuild(db, { buildId, reason: "checks_failed", now: NOW });
  return { requestId, buildId };
}

describe("counting a request", () => {
  it("writes the count and the request together", async () => {
    const world = await newWorld();
    const a = await join(world, "sub-a");
    const id = await asked(world.db, a.id, "graph-nets");
    expect(id).toMatch(/^private-[0-9a-f-]{36}$/);
    expect(await sql(world.db, "SELECT id, state, month, subject_hash FROM charges")).toEqual([
      { id, state: "held", month: MONTH, subject_hash: a.hash },
    ]);
    expect((await listRequests(world.db, a.id)).map((r) => r.requestId)).toEqual([id]);
  });

  it("a build number made from the request's number is refused, and nothing starts", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const requestId = await asked(db, a.id, "graph-nets");
    const bare = requestId.replace("private-", "");
    for (const buildId of [requestId, `b-${requestId}`, bare, `results/${bare}/x`]) {
      await expect(startBuild(db, { requestId, buildId, now: NOW }), buildId).rejects.toThrow(
        /CHECK/,
      );
    }
    expect(await sql(db, "SELECT state, build_id FROM requests")).toEqual([
      { state: "waiting", build_id: null },
    ]);
    expect(await chargeStates(db)).toEqual(["held"]);
    expect(await startBuild(db, { requestId, buildId: crypto.randomUUID(), now: NOW })).toBe(true);
  });

  it("the list keeps the charge's number apart from what the browser gets", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const made = await ask(db, a.id, "graph-nets");
    if (made.status !== "created") throw new Error(made.reason);
    const { requestId, lineageId } = made;
    const list = await listRequests(db, a.id);
    expect(list).toEqual([
      {
        view: {
          id: lineageId,
          title: "graph nets",
          requestedAt: NOW,
          state: "waiting",
          reason: null,
        },
        requestId,
      },
    ]);
    expect(JSON.stringify(list.map((r) => r.view))).not.toContain(requestId);
  });

  it("20 requests at once: one passes, and nothing is left of the others", async () => {
    const world = await newWorld();
    const a = await join(world, "sub-a");
    const all = await Promise.all(
      Array.from({ length: 20 }, (_, i) => ask(world.db, a.id, `t-${i}`)),
    );
    expect(all.filter((r) => r.status === "created")).toHaveLength(1);
    expect(all.filter((r) => r.status === "refused" && r.reason === "open_request")).toHaveLength(
      19,
    );
    expect([await count(world.db, "charges"), await count(world.db, "requests")]).toEqual([1, 1]);
  });

  it("the table refuses a second open request, and the whole batch with it", async () => {
    const world = await newWorld();
    const a = await join(world, "sub-a");
    await asked(world.db, a.id, "graph-nets");
    const { db } = world;
    await expect(
      db.batch([
        db.prepare("INSERT INTO charges VALUES ('c2','google','h',1,'2027-01','build','held',1,1)"),
        db
          .prepare(
            "INSERT INTO requests VALUES ('c2','l2',?,NULL,'speech','speech','waiting',NULL,1,1)",
          )
          .bind(a.id),
      ]),
    ).rejects.toThrow(/UNIQUE/);
    expect(await count(db, "charges")).toBe(1);
  });

  it("20 rounds of concurrent requests end at 3; the fourth is refused with the date", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    for (let i = 0; i < 20; i++) {
      await Promise.all([ask(db, a.id, `x-${i}`), ask(db, a.id, `y-${i}`)]);
      const open = await sql<{ id: string }>(db, "SELECT id FROM requests WHERE state = 'waiting'");
      for (const { id } of open) {
        await startBuild(db, { requestId: id, buildId: `b-${i}`, now: NOW });
        await cancelRequest(db, { userId: a.id, requestId: id, now: NOW });
      }
    }
    expect(await chargeStates(db)).toEqual(["spent", "spent", "spent"]);
    expect(await ask(db, a.id, "fourth")).toEqual({
      status: "refused",
      reason: "user_month_limit",
      opensAt: nextMonthStart(NOW),
    });
    const opens = nextMonthStart(NOW);
    expect((await ask(db, a.id, "fourth", { now: opens - 1 })).status).toBe("refused");
    expect((await ask(db, a.id, "fourth", { now: opens })).status).toBe("created");
  });

  it("leaving and signing up again does not give the count back", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    for (const i of [1, 2, 3]) await built(db, a.id, `t-${i}`, `res-${i}`);
    await deleteAccount(db, a.id, NOW);
    const again = await join(world, "sub-a");
    expect(again.id).not.toBe(a.id);
    expect(await ask(db, again.id, "fourth")).toMatchObject({ reason: "user_month_limit" });
    const other = await join(world, "sub-b");
    expect((await ask(db, other.id, "fourth")).status).toBe("created");
  });

  it("30 requests a month, given back or not; the 31st is refused, also after signing up again", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    // Every way a count comes back: cancelled, refused by the ledger, failed.
    for (let i = 0; i < 29; i++) {
      if (i < 2) {
        await failed(db, a.id, `t-${i}`);
        continue;
      }
      const requestId = await asked(db, a.id, `t-${i}`);
      if (i % 2) await withdrawRequest(db, requestId, NOW);
      else await cancelRequest(db, { userId: a.id, requestId, now: NOW });
    }
    expect((await readAllowance(db, a.id, NOW))?.used).toBe(0);
    // One is left, and 20 ask for it at once.
    const last = await Promise.all(Array.from({ length: 20 }, (_, i) => ask(db, a.id, `l-${i}`)));
    const [made] = last.filter((r) => r.status === "created");
    expect(last.filter((r) => r.status === "created")).toHaveLength(1);
    if (made?.status === "created") await withdrawRequest(db, made.requestId, NOW);
    const refused = {
      status: "refused",
      reason: "user_month_attempts",
      opensAt: nextMonthStart(NOW),
    };
    expect(await ask(db, a.id, "again")).toEqual(refused);
    await deleteAccount(db, a.id, NOW);
    const back = await join(world, "sub-a");
    expect(await ask(db, back.id, "again")).toEqual(refused);
    expect(await count(db, "charges")).toBe(30);
    // Nobody else's, and only this month's.
    const other = await join(world, "sub-b");
    expect((await ask(db, other.id, "again")).status).toBe("created");
    const next = await ask(db, back.id, "again", { now: nextMonthStart(NOW) });
    expect(next.status).toBe("created");
  });

  it("instant answers are not requests, and the limit of 3 is named first", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const rows = (kind: string, state: string, n: number) =>
      sql(
        db,
        `WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < ${n})
         INSERT INTO charges SELECT ? || i, 'google', ?, 1, ?, ?, ?, 1, 1 FROM k`,
        `${kind}-${state}-`,
        a.hash,
        MONTH,
        kind,
        state,
      );
    await rows("reuse", "spent", 30);
    await rows("build", "released", 29);
    await asked(db, a.id, "one");
    await sql(db, "DELETE FROM requests");
    expect(await ask(db, a.id, "two")).toMatchObject({ reason: "user_month_attempts" });
    await rows("build", "spent", 3);
    expect(await ask(db, a.id, "two")).toMatchObject({ reason: "user_month_limit" });
  });

  it("a personal limit wins over the default, and 0 refuses", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const set = (n: number) =>
      sql(
        db,
        `INSERT INTO blocks VALUES ('google', ?, 1, NULL, ?, 1)
         ON CONFLICT DO UPDATE SET month_limit = excluded.month_limit`,
        a.hash,
        n,
      );
    await set(0);
    expect(await ask(db, a.id, "one")).toMatchObject({ reason: "user_month_limit" });
    await set(1);
    await built(db, a.id, "one", "res-1");
    expect(await ask(db, a.id, "two")).toMatchObject({ reason: "user_month_limit" });
  });

  it("refuses when a setting is missing, closed or above the maximum in code", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    await sql(db, "UPDATE settings SET default_user_limit = 11");
    expect(await ask(db, a.id, "one")).toEqual({ status: "refused", reason: "unavailable" });
    await sql(db, "UPDATE settings SET default_user_limit = 10, accepting = 0");
    expect(await ask(db, a.id, "one")).toEqual({ status: "refused", reason: "closed" });
    await sql(db, "DELETE FROM settings");
    expect(await ask(db, a.id, "one")).toEqual({ status: "refused", reason: "closed" });
    expect(await ask(db, "nobody", "one")).toEqual({ status: "refused", reason: "unknown_user" });
    await sql(db, "INSERT INTO settings VALUES (1, 1, 10, 3)");
    await sql(db, "DELETE FROM identities");
    expect(await ask(db, a.id, "one")).toEqual({ status: "refused", reason: "unavailable" });
    expect([await count(db, "charges"), await count(db, "requests")]).toEqual([0, 0]);
  });

  it("refuses a theme the person has, unless they ask for a new version", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const lineage = await built(db, a.id, "graph-nets", "res-1");
    expect(await ask(db, a.id, "graph-nets")).toMatchObject({ reason: "already_have" });
    expect(await built(db, a.id, "graph-nets", "res-2", { rebuild: true })).toBe(lineage);
    expect(await chargeStates(db)).toEqual(["spent", "spent"]);
    expect(await sql(db, "SELECT id FROM results WHERE unowned_since IS NOT NULL")).toEqual([
      { id: "res-1" },
    ]);
  });

  it("50 lineages are the most; a new version of one still works", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    for (let i = 0; i < 50; i++) {
      await sql(
        db,
        `INSERT INTO results (id, theme_key, theme, stage, rules_version, manifest_key,
           manifest_sha, papers, state, built_at, blocks_seen)
         VALUES (?, ?, 'T', 'quick', 'r1', ?, 's', 1, 'ready', 1, 0)`,
        `r-${i}`,
        `k-${i}`,
        `m-${i}`,
      );
      await sql(db, "INSERT INTO lineages VALUES (?, ?, ?, 'T', 1)", `l-${i}`, a.id, `r-${i}`);
    }
    expect(await ask(db, a.id, "one-more")).toMatchObject({ reason: "lineages_full" });
    expect((await ask(db, a.id, "k-1", { rebuild: true })).status).toBe("created");
  });

  it("refuses names that are not letters, digits, spaces, _ or -", async () => {
    const world = await newWorld();
    for (const title of ["a", "<b>x</b>", "x".repeat(81), "グラフ", "a\nb"]) {
      await expect(ask(world.db, "u", "ok", { title })).rejects.toThrow(RangeError);
    }
    for (const key of ["", "Up", "a b", "-a", "a".repeat(65)]) {
      await expect(ask(world.db, "u", key, { title: "ok" })).rejects.toThrow(RangeError);
    }
  });
});

describe("giving a count back", () => {
  it("cancel before the start gives it back; after the start it does not", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const first = await asked(db, a.id, "one");
    expect(await cancelRequest(db, { userId: a.id, requestId: first, now: NOW })).toBe("waiting");
    expect(await chargeStates(db)).toEqual(["released"]);
    expect(await startBuild(db, { requestId: first, buildId: "b1", now: NOW })).toBe(false);
    const second = await asked(db, a.id, "two");
    expect(await startBuild(db, { requestId: second, buildId: "b2", now: NOW })).toBe(true);
    expect(await cancelRequest(db, { userId: a.id, requestId: second, now: NOW })).toBe("building");
    expect(await cancelRequest(db, { userId: a.id, requestId: second, now: NOW })).toBeNull();
    expect(await chargeStates(db)).toEqual(["released", "spent"]);
    expect(
      await finishBuild(db, { buildId: "b2", result: resultFor("two", "res-2"), now: NOW }),
    ).toBe("nobody");
    expect([await count(db, "results"), await count(db, "lineages")]).toEqual([0, 0]);
  });

  it("another person cannot cancel, and learns nothing", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const b = await join(world, "sub-b");
    const requestId = await asked(db, a.id, "one");
    const theirs = await cancelRequest(db, { userId: b.id, requestId, now: NOW });
    const missing = await cancelRequest(db, { userId: b.id, requestId: "private-x", now: NOW });
    expect([theirs, missing]).toEqual([null, null]);
    expect(await chargeStates(db)).toEqual(["held"]);
    expect(await listRequests(db, b.id)).toEqual([]);
    expect((await listRequests(db, a.id))[0]?.view.state).toBe("waiting");
  });

  it("the same failure twice, and a cancel after it, give back once", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    await built(db, a.id, "one", "res-1");
    const { requestId, buildId } = await failed(db, a.id, "two");
    const after = await sql(db, "SELECT * FROM charges ORDER BY id");
    expect(await failBuild(db, { buildId, reason: "checks_failed", now: NOW + 9 })).toBe(0);
    expect(await cancelRequest(db, { userId: a.id, requestId, now: NOW + 9 })).toBeNull();
    expect(await withdrawRequest(db, requestId, NOW + 9)).toBe(false);
    expect(await sql(db, "SELECT * FROM charges ORDER BY id")).toEqual(after);
    expect(await chargeStates(db)).toEqual(["refunded", "spent"]);
    expect((await readAllowance(db, a.id, NOW))?.used).toBe(1);
  });

  it("a settled count never changes again", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const requestId = await asked(db, a.id, "one");
    await startBuild(db, { requestId, buildId: "b", now: NOW });
    await cancelRequest(db, { userId: a.id, requestId, now: NOW });
    expect(await failBuild(db, { buildId: "b", reason: "lost", now: NOW })).toBe(0);
    expect(await chargeStates(db)).toEqual(["spent"]);
    const odd = await asked(db, a.id, "two");
    await sql(db, "UPDATE charges SET state = 'spent' WHERE id = ?", odd);
    await cancelRequest(db, { userId: a.id, requestId: odd, now: NOW });
    expect(await chargeStates(db)).toEqual(["spent", "spent"]);
  });

  it("the fourth failure of a month stays counted", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    for (const i of [1, 2, 3, 4]) await failed(db, a.id, `t-${i}`);
    expect(await chargeStates(db)).toEqual(["refunded", "refunded", "refunded", "spent"]);
    const b = await join(world, "sub-b");
    await failed(db, b.id, "t-1");
    expect((await readAllowance(db, b.id, NOW))?.used).toBe(0);
  });

  it("a refund belongs to the month that was charged", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const requestId = await asked(db, a.id, "one");
    await startBuild(db, { requestId, buildId: "b", now: NOW });
    await failBuild(db, { buildId: "b", reason: "upstream_busy", now: nextMonthStart(NOW) + 5 });
    expect(await sql(db, "SELECT month, state FROM charges")).toEqual([
      { month: MONTH, state: "refunded" },
    ]);
  });

  it("a refusal by the ledger leaves no request and no count, before the start only", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const first = await asked(db, a.id, "one");
    expect(await withdrawRequest(db, first, NOW)).toBe(true);
    expect([await chargeStates(db), await count(db, "requests")]).toEqual([["released"], 0]);
    const second = await asked(db, a.id, "one");
    await startBuild(db, { requestId: second, buildId: "b", now: NOW });
    expect(await withdrawRequest(db, second, NOW)).toBe(false);
    expect(await chargeStates(db)).toEqual(["held", "released"]);
  });
});

describe("starting a build", () => {
  it("can be repeated after a lost answer, for the same build only", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const requestId = await asked(db, a.id, "one");
    const start = (buildId: string) => startBuild(db, { requestId, buildId, now: NOW });
    expect([await start("b1"), await start("b1"), await start("b2")]).toEqual([true, true, false]);
    expect(await sql(db, "SELECT state, build_id FROM requests")).toEqual([
      { state: "building", build_id: "b1" },
    ]);
  });
});

describe("months are UTC", () => {
  const at = (iso: string) => Date.parse(iso) / 1000;
  it("open at 09:00 in Japan on the 1st", () => {
    expect(monthOf(at("2027-03-01T08:59:59+09:00"))).toBe("2027-02");
    expect(monthOf(at("2027-03-01T09:00:00+09:00"))).toBe("2027-03");
    expect(nextMonthStart(at("2027-12-31T23:59:59Z"))).toBe(at("2028-01-01T00:00:00Z"));
    expect(nextMonthStart(at("2028-02-29T12:00:00Z"))).toBe(at("2028-03-01T09:00:00+09:00"));
  });
  it("step over years and long months", () => {
    expect(addMonths(at("2027-01-31T00:00:00Z"), -1)).toBe("2026-12");
    expect(addMonths(at("2027-03-31T00:00:00Z"), -1)).toBe("2027-02");
    expect(addMonths(at("2027-02-10T00:00:00Z"), -24)).toBe("2025-02");
  });
});
