import { describe, expect, it } from "vitest";
import {
  cancelRequest,
  createSession,
  type Db,
  deleteAccount,
  deleteLineage,
  isAdmin,
  openKeyring,
  readAllowance,
  resolveSubject,
  resumeAccount,
  setMonthLimit,
  suspendAccount,
  sweepBlocks,
} from "../src/index.js";
import { registerHashKey } from "../src/operator/hash-keys.js";
import {
  type ChargeCopy,
  copyAdministrators,
  type LogRow,
  recreateAdministrator,
  replayRestoreLog,
  restoreCharges,
  type SettingsCopy,
} from "../src/operator/restore.js";
import { setRole } from "../src/operator/role.js";
import { dump, freshDb, sql, useDatabases } from "./support/db.js";
import {
  asked,
  built,
  count,
  join,
  joinAdmin,
  KEY_1,
  KEY_2,
  NOW,
  newWorld,
  type Person,
  type World,
} from "./support/world.js";

useDatabases();

const APPROVAL = { reason: "practice", issue: 1205 };
type Dump = Awaited<ReturnType<typeof dump>>;

/**
 * Time Travel exists on Cloudflare only. Here the rows of the moment (`dump`)
 * go into a new database, parents first, and the log the triggers wrote while
 * loading is replaced by the one of that moment.
 */
async function restoredTo(moment: Dump): Promise<Db> {
  const db = await freshDb();
  await sql(db, "DELETE FROM settings");
  const order = ["hash_keys", "users", "identities", "sessions", "results", "lineages"];
  const rank = (t: string) => (order.includes(t) ? order.indexOf(t) : order.length);
  const rowsIn = (rows: Dump) =>
    rows.map(([t, row]) =>
      db
        .prepare(
          `INSERT INTO ${t} (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => "?")})`,
        )
        .bind(...(Object.values(row) as Array<string | number | null>)),
    );
  const log = moment.filter(([t]) => t === "deletions");
  const others = moment.filter(([t]) => t !== "deletions");
  others.sort(([a], [b]) => rank(a) - rank(b));
  await db.batch([
    ...rowsIn(others),
    db.prepare("DELETE FROM deletions"),
    ...rowsIn(log),
    // A moment with an unowned result: loading its lineages must not matter.
    ...moment
      .filter(([t]) => t === "results")
      .map(([, r]) =>
        db
          .prepare("UPDATE results SET unowned_since = ? WHERE id = ?")
          .bind(r.unowned_since as number | null, r.id as string),
      ),
  ]);
  expect(await dump(db)).toEqual(moment);
  return db;
}

const logOf = async (db: Db, generation = 1): Promise<LogRow[]> =>
  (await sql<Omit<LogRow, "generation">>(db, "SELECT * FROM deletions ORDER BY seq")).map((r) => ({
    ...r,
    generation,
  }));

const blocksOf = (db: Db) =>
  sql<{ provider: string; subject_hash: string; updated_at: number }>(
    db,
    "SELECT * FROM blocks ORDER BY subject_hash",
  );

/** What step 2 of the procedure takes out of the database before the restore. */
const copyOf = async (db: Db) => ({
  administrators: await copyAdministrators(db),
  log: await logOf(db),
  blocks: await blocksOf(db),
  settings: (await sql<SettingsCopy>(db, "SELECT * FROM settings"))[0] as SettingsCopy,
  ...APPROVAL,
});
const chargesOf = (db: Db) => sql<ChargeCopy>(db, "SELECT * FROM charges ORDER BY id");

/** Who may do what, without times and without rows that say nothing. */
const standing = async (db: Db) => ({
  users: await sql(db, "SELECT id, account_no, role FROM users ORDER BY id"),
  identities: await sql(db, "SELECT user_id, subject_hash FROM identities ORDER BY 1, 2"),
  lineages: await sql(db, "SELECT id, user_id, result_id FROM lineages ORDER BY id"),
  blocks: await sql(
    db,
    `SELECT subject_hash, suspended_at, month_limit FROM blocks
     WHERE suspended_at IS NOT NULL OR month_limit IS NOT NULL ORDER BY 1`,
  ),
  results: await sql(db, "SELECT id, state FROM results ORDER BY id"),
  settings: await sql(db, "SELECT * FROM settings"),
  items: await sql(
    db,
    "SELECT DISTINCT item_key, scope, ref FROM item_blocks WHERE lifted_at IS NULL ORDER BY 1, 2, 3",
  ),
});

const COMPLETE = {
  peopleBack: 0,
  lineagesBack: 0,
  administratorsMissing: 0,
  administratorsExtra: 0,
  signInMissing: 0,
  blocksWrong: 0,
  resultsWrong: 0,
  itemsWrong: 0,
  settingsWrong: 0,
  credentialsLeft: 0,
};

const act = (admin: Person, target: Person) => ({
  actorId: admin.id,
  targetAccountNo: target.accountNo,
  reason: "test",
  now: NOW,
});
const role = async (db: Db, person: Person, to: "user" | "admin") =>
  expect(
    await setRole(db, {
      accountNo: person.accountNo,
      confirmAccountNo: person.accountNo,
      role: to,
      ...APPROVAL,
    }),
  ).toBe("changed");

/** Replays into the moment, and again, and compares with what was there. */
async function expectSameStanding(world: World, moment: Dump): Promise<Db> {
  const copy = await copyOf(world.db);
  const wanted = await standing(world.db);
  const db = await restoredTo(moment);
  for (const administrator of copy.administrators) {
    await recreateAdministrator(db, {
      administrator,
      confirmAccountNo: administrator.account_no,
      ...APPROVAL,
    });
  }
  expect(await replayRestoreLog(db, copy)).toEqual(COMPLETE);
  expect(await standing(db)).toEqual(wanted);
  const once = (await dump(db)).filter(([t]) => t !== "admin_audit");
  expect(await replayRestoreLog(db, copy)).toEqual(COMPLETE);
  expect((await dump(db)).filter(([t]) => t !== "admin_audit")).toEqual(once);
  return db;
}

describe("after a restore, today's administrator comes first", () => {
  it("who had been suspended and resumed before getting the role", async () => {
    const world = await newWorld();
    const old = await joinAdmin(world, "sub-old");
    const now = await join(world, "sub-now");
    const moment = await dump(world.db);
    await suspendAccount(world.db, act(old, now));
    await resumeAccount(world.db, act(old, now));
    await role(world.db, now, "admin");
    await role(world.db, old, "user");
    await expectSameStanding(world, moment);
  });

  it("who was suspended at the restored moment", async () => {
    const world = await newWorld();
    const old = await joinAdmin(world, "sub-old");
    const now = await join(world, "sub-now");
    await suspendAccount(world.db, act(old, now));
    const moment = await dump(world.db);
    await resumeAccount(world.db, act(old, now));
    await role(world.db, now, "admin");
    await role(world.db, old, "user");
    await expectSameStanding(world, moment);
  });

  it("before the old one, who lost the role and was suspended after", async () => {
    const world = await newWorld();
    const old = await joinAdmin(world, "sub-old");
    const now = await join(world, "sub-now");
    const moment = await dump(world.db);
    await role(world.db, now, "admin");
    await role(world.db, old, "user");
    await suspendAccount(world.db, act(now, old));
    const db = await expectSameStanding(world, moment);
    expect([await isAdmin(db, now.id), await isAdmin(db, old.id)]).toEqual([true, false]);
  });

  it("who keeps a role that was taken and given back", async () => {
    const world = await newWorld();
    const a = await joinAdmin(world, "sub-a");
    const b = await joinAdmin(world, "sub-b");
    const moment = await dump(world.db);
    await role(world.db, b, "user");
    await role(world.db, b, "admin");
    await role(world.db, a, "user");
    // The copy is made later, not in the same second.
    await sql(world.db, "UPDATE deletions SET at = at - 1");
    await expectSameStanding(world, moment);
  });

  it("whose account is newer than the moment", async () => {
    const world = await newWorld();
    const old = await joinAdmin(world, "sub-old");
    const moment = await dump(world.db);
    const now = await join(world, "sub-now");
    await role(world.db, now, "admin");
    await role(world.db, old, "user");
    await deleteAccount(world.db, old.id, NOW);
    await expectSameStanding(world, moment);
  });

  it("whose earlier account, the only administrator then, has the sign-in", async () => {
    const world = await newWorld();
    const first = await joinAdmin(world, "sub-same");
    const other = await join(world, "sub-other");
    const moment = await dump(world.db);
    await role(world.db, other, "admin");
    await role(world.db, first, "user");
    await deleteAccount(world.db, first.id, NOW);
    const again = await join(world, "sub-same");
    await role(world.db, again, "admin");
    await role(world.db, other, "user");
    expect(again.hash).toBe(first.hash);
    await expectSameStanding(world, moment);
  });
});

describe("what was deleted or stopped does not come back", () => {
  it("people, lineages, requests, limits, results and items", async () => {
    const world = await newWorld();
    const { db } = world;
    const admin = await joinAdmin(world, "sub-admin");
    const leaver = await join(world, "sub-leaver");
    const freed = await join(world, "sub-freed");
    const keeper = await join(world, "sub-keeper");
    await built(db, leaver.id, "graph-nets", "res-1");
    const gone = await built(db, keeper.id, "speech", "res-2");
    const stays = await built(db, freed.id, "vision", "res-3");
    await asked(db, keeper.id, "later");
    await suspendAccount(db, act(admin, freed));
    await sql(db, "UPDATE results SET state = 'stopped' WHERE id = 'res-3'");
    const item = (key: string, ref: string) =>
      sql(
        db,
        "INSERT INTO item_blocks (item_key, scope, ref, created_at) VALUES (?, 'quote', ?, 1)",
        key,
        ref,
      );
    await item("paper:lifted", "r1");
    await sql(db, "UPDATE item_blocks SET lifted_at = 2");
    await item("paper:on", "r1");
    const moment = await dump(db);

    await deleteAccount(db, leaver.id, NOW);
    await deleteLineage(db, { userId: keeper.id, lineageId: gone });
    // At the moment this was a request; now it is a lineage that was deleted.
    const [open] = await sql<{ lineage_id: string }>(db, "SELECT lineage_id FROM requests");
    await sql(db, "DELETE FROM requests");
    await sql(
      db,
      "INSERT INTO lineages VALUES (?, ?, 'res-1', 'T', 1)",
      String(open?.lineage_id),
      keeper.id,
    );
    await deleteLineage(db, { userId: keeper.id, lineageId: String(open?.lineage_id) });
    await resumeAccount(db, act(admin, freed));
    await setMonthLimit(db, act(admin, keeper), 1);
    await sql(db, "UPDATE results SET state = 'ready' WHERE id = 'res-3'");
    await sql(db, "UPDATE item_blocks SET lifted_at = 3 WHERE item_key = 'paper:on'");
    await item("paper:lifted", "r1");
    // Two requests for one item: lifting one leaves the other.
    await item("paper:two", "r2");
    await item("paper:two", "r3");
    await sql(db, "UPDATE item_blocks SET lifted_at = 4 WHERE ref = 'r3'");

    const after = await expectSameStanding(world, moment);
    expect(await count(after, "requests")).toBe(0);
    expect(await sql(after, "SELECT id FROM lineages")).toEqual([{ id: stays }]);
    // Stopped again, so the row is newer than results built in between.
    expect(
      await sql(after, "SELECT seq, lifted_at FROM item_blocks WHERE item_key = 'paper:lifted'"),
    ).toEqual([
      { seq: 1, lifted_at: 2 },
      { seq: expect.any(Number), lifted_at: null },
    ]);
  });

  it("nor do sessions, half-done checks and an administrator's credentials", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await joinAdmin(world, "sub-a");
    const lineage = await built(db, a.id, "graph-nets", "res-1");
    await createSession(db, { userId: a.id, now: NOW });
    const [session] = await sql<{ token_hash: string }>(db, "SELECT token_hash FROM sessions");
    const rows = [
      "INSERT INTO auth_flows (flow_hash, purpose, expires_at) VALUES ('f', 'login', 9)",
      `INSERT INTO admin_passkeys VALUES ('p', '${a.id}', 'k', 0, 1)`,
      `INSERT INTO admin_enroll_codes VALUES ('e', '${a.id}', 9, NULL)`,
      `INSERT INTO admin_sessions VALUES ('as', '${session?.token_hash}', '${a.id}', 1, 9)`,
      `INSERT INTO admin_views VALUES ('v', '${a.id}', 'res-1', '${lineage}', 'report', 'x', 1, 2)`,
    ];
    await db.batch(rows.map((r) => db.prepare(r)));
    const copy = await copyOf(db);
    expect(await replayRestoreLog(db, copy)).toEqual(COMPLETE);
    for (const t of [
      "sessions",
      "auth_flows",
      "admin_passkeys",
      "admin_enroll_codes",
      "admin_sessions",
      "admin_views",
    ]) {
      expect(await count(db, t), t).toBe(0);
    }
    expect(await count(db, "lineages")).toBe(1);
  });

  it("the 12 months after leaving go on, they do not start again", async () => {
    const world = await newWorld();
    const { db } = world;
    const admin = await joinAdmin(world, "sub-admin");
    const gone = await join(world, "sub-gone");
    const moment = await dump(db);
    await suspendAccount(db, act(admin, gone));
    await deleteAccount(db, gone.id, NOW);
    const left = NOW - 20 * 86_400;
    await sql(db, "UPDATE blocks SET updated_at = ?", left);
    const after = await expectSameStanding(world, moment);
    expect(await sql(after, "SELECT updated_at FROM blocks")).toEqual([{ updated_at: left }]);
  });

  it("and begin with the last leaving of somebody who came back in between", async () => {
    const world = await newWorld();
    const { db } = world;
    const admin = await joinAdmin(world, "sub-admin");
    const person = await join(world, "sub-again");
    await suspendAccount(db, act(admin, person));
    await deleteAccount(db, person.id, NOW);
    const day = 86_400;
    await sql(db, "UPDATE blocks SET updated_at = ?", NOW - 300 * day);
    const moment = await dump(db);
    const again = await join(world, "sub-again");
    await deleteAccount(db, again.id, NOW);
    const [last] = await blocksOf(db);
    expect(last?.updated_at).toBeGreaterThan(NOW - 2 * day);
    const after = await expectSameStanding(world, moment);
    expect(await blocksOf(after)).toEqual([last]);
    await sweepBlocks(after, NOW + 70 * day);
    expect(await count(after, "blocks")).toBe(1);
  });

  it("the settings of today, not those of the moment", async () => {
    const world = await newWorld();
    await joinAdmin(world, "sub-admin");
    const moment = await dump(world.db);
    await sql(world.db, "UPDATE settings SET accepting = 0, month_cap = 1, default_user_limit = 2");
    const after = await expectSameStanding(world, moment);
    expect(await sql(after, "SELECT * FROM settings")).toEqual([
      { only_row: 1, accepting: 0, month_cap: 1, default_user_limit: 2 },
    ]);
  });

  it("the log of a later restore counts after that of an earlier one", async () => {
    const world = await newWorld();
    const { db } = world;
    await joinAdmin(world, "sub-admin");
    const u = await join(world, "sub-u");
    const block = (generation: number, seq: number, suspended_at: number | null): LogRow => ({
      generation,
      seq,
      kind: "block_set",
      target_id: `google:1:${u.hash}`,
      value: JSON.stringify({ suspended_at, month_limit: null }),
      at: NOW,
    });
    const copy = await copyOf(db);
    await replayRestoreLog(db, { ...copy, log: [block(2, 3, 7), block(1, 90, null)] });
    expect(await sql(db, "SELECT suspended_at FROM blocks")).toEqual([{ suspended_at: 7 }]);
  });
});

describe("a moment before today's hash key", () => {
  const BOTH = new Map([
    [1, KEY_1],
    [2, KEY_2],
  ]);

  /** Everybody joined under key 1; today is under key 2. */
  async function rotated() {
    const world = await newWorld();
    const admin = await joinAdmin(world, "sub-admin");
    const person = await join(world, "sub-person");
    await built(world.db, person.id, "graph-nets", "res-1");
    const cancelled = await asked(world.db, person.id, "speech");
    const moment = await dump(world.db);
    await registerHashKey(world.db, 2, KEY_2, NOW);
    const ring = await openKeyring(world.db, BOTH);
    return { world: { db: world.db, ring }, admin, person, cancelled, moment };
  }

  it("needs the key first, and then a suspended person stays suspended", async () => {
    const { world, admin, person, moment } = await rotated();
    await resolveSubject(world.db, world.ring, "google", "sub-person");
    await suspendAccount(world.db, act(admin, person));
    const copy = await copyOf(world.db);
    // The administrator has not signed in since, so only the suspension needs it.
    expect(copy.administrators[0]?.identities[0]?.key_version).toBe(1);
    const db = await restoredTo(moment);
    await expect(replayRestoreLog(db, copy)).rejects.toThrow(/hash keys first/);
    expect(await dump(db)).toEqual(moment);

    await registerHashKey(db, 2, KEY_2, NOW);
    expect(await replayRestoreLog(db, copy)).toEqual(COMPLETE);
    const ring = await openKeyring(db, BOTH);
    const { userId } = await resolveSubject(db, ring, "google", "sub-person");
    expect(userId).toBe(person.id);
    expect(await readAllowance(db, person.id, NOW)).toMatchObject({ suspended: true });
  });

  it("is told apart for an administrator who signed in with the new key", async () => {
    const { world, moment } = await rotated();
    await resolveSubject(world.db, world.ring, "google", "sub-admin");
    const copy = await copyOf(world.db);
    const [administrator] = copy.administrators;
    if (!administrator) throw new Error("not copied");
    const input = { administrator, confirmAccountNo: administrator.account_no, ...APPROVAL };
    const db = await restoredTo(moment);
    await expect(recreateAdministrator(db, input)).rejects.toThrow(/hash keys first/);
    await expect(replayRestoreLog(db, { ...copy, log: [] })).rejects.toThrow(/hash keys first/);
    expect(await dump(db)).toEqual(moment);
    await registerHashKey(db, 2, KEY_2, NOW);
    expect(await recreateAdministrator(db, input)).toBe("exists");
    expect(await replayRestoreLog(db, copy)).toEqual(COMPLETE);
  });

  it("the counts become those of the copy: changed, new and moved to the key", async () => {
    const { world, person, cancelled, moment } = await rotated();
    await cancelRequest(world.db, { userId: person.id, requestId: cancelled, now: NOW });
    await resolveSubject(world.db, world.ring, "google", "sub-person");
    await asked(world.db, person.id, "vision");
    const copy = await chargesOf(world.db);
    expect(copy.map((c) => c.state).sort()).toEqual(["held", "released", "spent"]);
    const db = await restoredTo(moment);
    await expect(restoreCharges(db, copy)).rejects.toThrow(/hash keys first/);
    expect(await dump(db)).toEqual(moment);
    await registerHashKey(db, 2, KEY_2, NOW);
    for (let i = 0; i < 2; i++) {
      await restoreCharges(db, copy);
      expect(await chargesOf(db)).toEqual(copy);
    }
    // Older than what is there: it would use a released count again.
    const old = moment.filter(([t]) => t === "charges").map(([, c]) => c as unknown as ChargeCopy);
    await expect(restoreCharges(db, old)).rejects.toThrow(/row_key_is_fixed|charge_is_released/);
    expect(await chargesOf(db)).toEqual(copy);
  });
});

describe("roles in the replay", () => {
  it("a copy older than the loss of a role is refused", async () => {
    const world = await newWorld();
    const a = await joinAdmin(world, "sub-a");
    await joinAdmin(world, "sub-b");
    const stale = await copyAdministrators(world.db);
    await role(world.db, a, "user");
    const copy = { ...(await copyOf(world.db)), administrators: stale };
    const before = await dump(world.db);
    await expect(replayRestoreLog(world.db, copy)).rejects.toThrow(/lost the role/);
    expect(await dump(world.db)).toEqual(before);
  });

  it("nor is a copy that does not say when it was made", async () => {
    const world = await newWorld();
    const a = await joinAdmin(world, "sub-a");
    await joinAdmin(world, "sub-b");
    const stale = await copyAdministrators(world.db);
    await role(world.db, a, "user");
    const copy = await copyOf(world.db);
    const before = await dump(world.db);
    for (const copied_at of [undefined, null, "2027-01-02", Number.NaN]) {
      const administrators = stale.map((s) => ({ ...s, copied_at: copied_at as number }));
      await expect(
        replayRestoreLog(world.db, { ...copy, administrators }),
        String(copied_at),
      ).rejects.toThrow(/no time/);
    }
    expect(await dump(world.db)).toEqual(before);
  });

  it("everyone who gains or loses one is named in the record, once", async () => {
    const world = await newWorld();
    const old = await joinAdmin(world, "sub-old");
    const now = await join(world, "sub-now");
    const moment = await dump(world.db);
    await role(world.db, now, "admin");
    await role(world.db, old, "user");
    const db = await expectSameStanding(world, moment);
    const rows = await sql(
      db,
      "SELECT target, reason, before, after FROM admin_audit WHERE action = 'role' ORDER BY after",
    );
    const reason = "#1205 practice";
    expect(rows).toEqual([
      { target: now.accountNo, reason, before: "user", after: "admin" },
      { target: old.accountNo, reason, before: "admin", after: "user" },
    ]);
  });
});

describe("the replay stops before it changes anything", () => {
  it("without an approval, administrators, their accounts, or with an odd log", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await joinAdmin(world, "sub-a");
    await createSession(db, { userId: a.id, now: NOW });
    const copy = await copyOf(db);
    const [me] = copy.administrators;
    if (!me) throw new Error("no administrator");
    const row: LogRow = { generation: 1, seq: 1, kind: "user", target_id: "x", value: null, at: 1 };
    const before = await dump(db);
    for (const [change, message] of [
      [{ reason: " " }, /reason/],
      [{ issue: 0 }, /issue/],
      [{ administrators: [] }, /needed/],
      [{ administrators: [me, { ...me, id: "missing" }] }, /recreate/],
      [{ log: [{ ...row, target_id: me.id }] }, /left/],
      [{ log: [{ ...row, kind: "other" }] }, /unknown kind/],
      [{ log: [{ ...row, kind: "block_set", value: "{}" }] }, /target/],
    ] as Array<[object, RegExp]>) {
      await expect(replayRestoreLog(db, { ...copy, ...change })).rejects.toThrow(message);
    }
    const again = { administrator: me, confirmAccountNo: me.account_no, ...APPROVAL };
    for (const [change, message] of [
      [{ confirmAccountNo: "0000-0000" }, /differ/],
      [{ issue: 0 }, /issue/],
      [{ administrator: { ...me, identities: [] } }, /sign-in/],
    ] as Array<[object, RegExp]>) {
      await expect(recreateAdministrator(db, { ...again, ...change })).rejects.toThrow(message);
    }
    expect(await recreateAdministrator(db, again)).toBe("exists");
    expect(await dump(db)).toEqual(before);
  });

  it("an administrator whose account is made again has no role until the replay", async () => {
    const world = await newWorld();
    const old = await joinAdmin(world, "sub-old");
    const moment = await dump(world.db);
    const now = await join(world, "sub-now");
    await role(world.db, now, "admin");
    const copy = await copyOf(world.db);
    const db = await restoredTo(moment);
    const administrator = copy.administrators.find((a) => a.id === now.id);
    if (!administrator) throw new Error("not copied");
    const input = { administrator, confirmAccountNo: now.accountNo, ...APPROVAL };
    expect(await recreateAdministrator(db, input)).toBe("created");
    expect(await recreateAdministrator(db, input)).toBe("exists");
    expect([await isAdmin(db, now.id), await isAdmin(db, old.id)]).toEqual([false, true]);
    expect(
      await sql(db, "SELECT action, target, reason FROM admin_audit ORDER BY seq DESC LIMIT 1"),
    ).toEqual([{ action: "recreate_account", target: now.accountNo, reason: "#1205 practice" }]);
  });
});
