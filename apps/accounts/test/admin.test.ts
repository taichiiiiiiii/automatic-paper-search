import { describe, expect, it } from "vitest";
import * as api from "../src/index.js";
import {
  createSession,
  deleteAccount,
  findSession,
  isAdmin,
  resumeAccount,
  setMonthLimit,
  suspendAccount,
} from "../src/index.js";
import { describeAccount, setRole } from "../src/operator/role.js";
import { dump, sql, useDatabases } from "./support/db.js";
import { ask, count, join, joinAdmin, NOW, newWorld, type Person } from "./support/world.js";

useDatabases();

const DAY = 86_400;
const act = (actor: Person, target: Person) => ({
  actorId: actor.id,
  targetAccountNo: target.accountNo,
  reason: "test",
  now: NOW,
});
const role = (person: Person, to: "user" | "admin", more: object = {}) => ({
  accountNo: person.accountNo,
  confirmAccountNo: person.accountNo,
  role: to,
  reason: "test",
  issue: 1,
  ...more,
});

describe("suspension", () => {
  it("signs out everywhere, stops new lineages, and survives leaving and returning", async () => {
    const world = await newWorld();
    const { db } = world;
    const admin = await joinAdmin(world, "sub-admin");
    const a = await join(world, "sub-a");
    const token = await createSession(db, { userId: a.id, now: NOW });
    expect(await suspendAccount(db, act(admin, a))).toBe("done");
    expect(await findSession(db, token, NOW)).toBeNull();
    expect(await ask(db, a.id, "one")).toEqual({ status: "refused", reason: "suspended" });
    expect(await deleteAccount(db, a.id, NOW)).toBe("deleted");
    const again = await join(world, "sub-a");
    expect(await ask(db, again.id, "one")).toEqual({ status: "refused", reason: "suspended" });
    expect(await resumeAccount(db, act(admin, again))).toBe("done");
    expect((await ask(db, again.id, "one")).status).toBe("created");
    expect(
      await sql(db, "SELECT actor, action, target, before, after, result FROM admin_audit"),
    ).toEqual([
      {
        actor: admin.accountNo,
        action: "suspend",
        target: a.accountNo,
        before: '{"suspended":null,"month_limit":null}',
        after: '{"suspended":1}',
        result: "ok",
      },
      {
        actor: admin.accountNo,
        action: "resume",
        target: again.accountNo,
        before: '{"suspended":1,"month_limit":null}',
        after: '{"suspended":0}',
        result: "ok",
      },
    ]);
  });

  it("only an administrator can, never to an administrator; refusals are recorded", async () => {
    const world = await newWorld();
    const { db } = world;
    const admin = await joinAdmin(world, "sub-admin");
    const second = await joinAdmin(world, "sub-admin-2");
    const a = await join(world, "sub-a");
    const b = await join(world, "sub-b");
    const nobody = { ...a, accountNo: "0000-0000" };
    for (const change of [
      suspendAccount,
      resumeAccount,
      (d: typeof db, x: ReturnType<typeof act>) => setMonthLimit(d, x, 1),
    ]) {
      expect(await change(db, act(a, b))).toBe("refused");
      expect(await change(db, act(admin, second))).toBe("refused");
      expect(await change(db, act(admin, admin))).toBe("refused");
      expect(await change(db, act(admin, nobody))).toBe("refused");
    }
    expect(await count(db, "blocks")).toBe(0);
    expect(await sql(db, "SELECT result, count(*) AS n FROM admin_audit GROUP BY result")).toEqual([
      { result: "refused", n: 12 },
    ]);
    // Somebody whose role was just removed is refused on the very next call.
    await setRole(db, role(second, "user"));
    expect(await isAdmin(db, second.id)).toBe(false);
    expect(await suspendAccount(db, act(second, a))).toBe("refused");
  });

  it("the personal limit is a whole number from 0 to 10", async () => {
    const world = await newWorld();
    const { db } = world;
    const admin = await joinAdmin(world, "sub-admin");
    const a = await join(world, "sub-a");
    for (const bad of [-1, 11, 1.5, Number.NaN]) {
      expect(() => setMonthLimit(db, act(admin, a), bad)).toThrow(RangeError);
    }
    expect(await setMonthLimit(db, act(admin, a), 0)).toBe("done");
    expect(await ask(db, a.id, "one")).toMatchObject({ reason: "user_month_limit" });
    expect(await setMonthLimit(db, act(admin, a), null)).toBe("done");
    expect((await ask(db, a.id, "one")).status).toBe("created");
  });

  it("no record, no change", async () => {
    const world = await newWorld();
    const { db } = world;
    const admin = await joinAdmin(world, "sub-admin");
    const a = await join(world, "sub-a");
    await createSession(db, { userId: a.id, now: NOW });
    await sql(
      db,
      "CREATE TRIGGER broken BEFORE INSERT ON admin_audit BEGIN SELECT RAISE(ABORT, 'broken'); END",
    );
    const before = await dump(db);
    await expect(suspendAccount(db, act(admin, a))).rejects.toThrow(/broken/);
    await expect(setRole(db, role(a, "admin"))).rejects.toThrow(/broken/);
    expect(await dump(db)).toEqual(before);
  });
});

describe("the administrator role", () => {
  it("is given and removed by the operator's command, with a record", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const b = await join(world, "sub-b");
    expect(await describeAccount(db, a.accountNo)).toEqual({
      account_no: a.accountNo,
      created_at: NOW,
      role: "user",
    });
    expect(await setRole(db, role(a, "admin"))).toBe("changed");
    expect(await setRole(db, role(a, "admin"))).toBe("refused");
    expect(await setRole(db, role(b, "admin", { issue: 7 }))).toBe("changed");
    await sql(db, "INSERT INTO admin_passkeys VALUES ('c1', ?, 'k', 0, 1)", a.id);
    await sql(db, "INSERT INTO admin_passkeys VALUES ('c2', ?, 'k', 0, 1)", b.id);
    await sql(db, "INSERT INTO admin_enroll_codes VALUES ('e1', ?, 9, NULL)", a.id);
    expect(await setRole(db, role(a, "user"))).toBe("changed");
    expect(await sql(db, "SELECT credential_id FROM admin_passkeys")).toEqual([
      { credential_id: "c2" },
    ]);
    expect(await count(db, "admin_enroll_codes")).toBe(0);
    expect(await sql(db, "SELECT reason, before, after, result FROM admin_audit")).toEqual([
      { reason: "#1 test", before: "user", after: "admin", result: "ok" },
      { reason: "#1 test", before: null, after: "admin", result: "refused" },
      { reason: "#7 test", before: "user", after: "admin", result: "ok" },
      { reason: "#1 test", before: "admin", after: "user", result: "ok" },
    ]);
    expect(await sql(db, "SELECT kind, target_id FROM deletions")).toEqual([
      { kind: "role_removed", target_id: a.id },
    ]);
  });

  it("needs the number twice, a reason and an issue", async () => {
    const world = await newWorld();
    const a = await join(world, "sub-a");
    for (const bad of [
      { confirmAccountNo: "0000-0000" },
      { reason: " " },
      { issue: 0 },
      { role: "owner" },
      { accountNo: "x", confirmAccountNo: "x" },
    ]) {
      await expect(setRole(world.db, role(a, "admin", bad))).rejects.toThrow(RangeError);
    }
    expect(await isAdmin(world.db, a.id)).toBe(false);
  });

  it("is not for a suspended person", async () => {
    const world = await newWorld();
    const { db } = world;
    const admin = await joinAdmin(world, "sub-admin");
    const a = await join(world, "sub-a");
    await suspendAccount(db, act(admin, a));
    expect(await setRole(db, role(a, "admin"))).toBe("refused");
    await expect(sql(db, "UPDATE users SET role = 'admin' WHERE id = ?", a.id)).rejects.toThrow(
      /suspended_cannot_be_admin/,
    );
  });

  it("two administrators removing each other at once leave one", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await joinAdmin(world, "sub-a");
    const b = await joinAdmin(world, "sub-b");
    const both = await Promise.all([a, b].map((p) => setRole(db, role(p, "user"))));
    expect(both.sort()).toEqual(["changed", "refused"]);
    expect(await sql(db, "SELECT count(*) AS n FROM users WHERE role = 'admin'")).toEqual([
      { n: 1 },
    ]);
  });

  it("the last one cannot be removed, suspended, deleted or replaced", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await joinAdmin(world, "sub-a");
    const u = await join(world, "sub-u");
    expect(await setRole(db, role(a, "user"))).toBe("refused");
    expect(await deleteAccount(db, a.id, NOW)).toBe("admin");
    const attempts: Array<[string, RegExp]> = [
      [`UPDATE users SET role = 'user' WHERE id = '${a.id}'`, /last_admin/],
      ["UPDATE users SET role = 'user'", /last_admin/],
      [`DELETE FROM users WHERE id = '${a.id}'`, /admin_cannot_be_deleted/],
      [
        `INSERT OR REPLACE INTO users VALUES ('${a.id}','X','x','user',1,1,'2027-01')`,
        /admin_cannot|row_exists/,
      ],
      [
        `INSERT OR REPLACE INTO users VALUES ('n','${a.accountNo}','x','user',1,1,'2027-01')`,
        /admin_cannot|row_exists/,
      ],
      [`UPDATE OR REPLACE users SET id = '${a.id}' WHERE id = '${u.id}'`, /user_ids_are_fixed/],
      [
        `UPDATE OR REPLACE users SET account_no = '${a.accountNo}' WHERE id = '${u.id}'`,
        /user_ids_are_fixed/,
      ],
      [`INSERT INTO blocks VALUES ('google','${a.hash}',1,1,NULL,1)`, /admin_cannot_be_suspended/],
    ];
    for (const [text, message] of attempts)
      await expect(sql(db, text), text).rejects.toThrow(message);
    await sql(db, `INSERT INTO blocks VALUES ('google','${a.hash}',1,NULL,5,1)`);
    await expect(sql(db, "UPDATE blocks SET suspended_at = 1")).rejects.toThrow(
      /admin_cannot_be_susp/,
    );
    expect(await isAdmin(db, a.id)).toBe(true);
  });

  it("there is no row number to move to, and the owner of a sign-in method is fixed", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await joinAdmin(world, "sub-a");
    const u = await join(world, "sub-u");
    await expect(
      sql(
        db,
        `UPDATE OR REPLACE users SET rowid = (SELECT rowid FROM users WHERE id = '${a.id}')
         WHERE id = '${u.id}'`,
      ),
    ).rejects.toThrow(/no such column: rowid/);
    await expect(
      sql(db, `UPDATE identities SET user_id = '${u.id}' WHERE user_id = '${a.id}'`),
    ).rejects.toThrow(/identity_owner_is_fixed/);
    expect(await isAdmin(db, a.id)).toBe(true);
    expect(await count(db, "users")).toBe(2);
  });

  it("cannot be changed through what the Worker imports", () => {
    expect(Object.keys(api).filter((name) => /role|describeAccount/i.test(name))).toEqual([]);
  });
});

describe("audit rows", () => {
  it("cannot be changed, replaced or removed for a year", async () => {
    const { db } = await newWorld();
    const add = (at: number) =>
      sql(
        db,
        "INSERT INTO admin_audit (at, actor, action, result) VALUES (?, 'x', 'y', 'ok') RETURNING seq",
        at,
      );
    const [row] = await add(NOW);
    await add(NOW - 365 * DAY);
    const before = await sql(db, "SELECT * FROM admin_audit");
    for (const text of [
      "UPDATE admin_audit SET result = 'failed'",
      "UPDATE OR REPLACE admin_audit SET seq = 2 WHERE seq = 1",
      "DELETE FROM admin_audit",
      "DELETE FROM admin_audit WHERE seq = 2",
      `INSERT OR REPLACE INTO admin_audit (seq, at, actor, action, result) VALUES (${row?.seq}, 1, 'z', 'z', 'ok')`,
    ]) {
      await expect(sql(db, text), text).rejects.toThrow(/audit_is_append_only/);
    }
    expect(await sql(db, "SELECT * FROM admin_audit")).toEqual(before);
    await add(NOW - 367 * DAY);
    await api.sweepRecords(db, NOW);
    expect(await sql(db, "SELECT * FROM admin_audit")).toEqual(before);
  });

  it("carry the database's time, whatever time the caller gives", async () => {
    const world = await newWorld();
    const { db } = world;
    const admin = await joinAdmin(world, "sub-admin");
    const a = await join(world, "sub-a");
    await suspendAccount(db, { ...act(admin, a), now: 1 });
    await suspendAccount(db, { ...act(admin, admin), now: 1 });
    const stale = { ...role(a, "admin"), now: 1 };
    await setRole(db, stale);
    await resumeAccount(db, act(admin, a));
    await setRole(db, stale);
    const rows = await sql<{ at: number }>(db, "SELECT at FROM admin_audit");
    expect(rows).toHaveLength(5);
    for (const { at } of rows) expect(Math.abs(at - Date.now() / 1000)).toBeLessThan(600);
    await expect(sql(db, "DELETE FROM admin_audit")).rejects.toThrow(/append_only/);
  });

  it("outlive both accounts", async () => {
    const world = await newWorld();
    const { db } = world;
    const admin = await joinAdmin(world, "sub-admin");
    const a = await join(world, "sub-a");
    await suspendAccount(db, act(admin, a));
    await deleteAccount(db, a.id, NOW);
    expect(await sql(db, "SELECT target FROM admin_audit")).toEqual([{ target: a.accountNo }]);
  });
});
