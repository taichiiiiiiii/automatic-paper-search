import { describe, expect, it } from "vitest";
import { type Db, isAdmin } from "../src/index.js";
import { dump, sql, useDatabases } from "./support/db.js";
import { count, join, joinAdmin, NOW, newWorld } from "./support/world.js";

useDatabases();

/**
 * SQLite runs DELETE triggers for a row that REPLACE removes only while
 * `recursive_triggers` is on. The guards must hold either way, so they are
 * BEFORE INSERT and BEFORE UPDATE triggers, which run before the removal.
 */
const MODES = ["OFF", "ON"] as const;

/** One transaction with the setting. It stays on afterwards, on D1 too. */
const run = (db: Db, mode: string, text: string) =>
  db.batch([db.prepare(`PRAGMA recursive_triggers = ${mode}`), db.prepare(text)]);

describe("a sign-in method never moves to another account", () => {
  it.each(MODES)("the setting changes what REPLACE fires (%s)", async (mode) => {
    const { db } = await newWorld();
    await sql(db, "CREATE TABLE t (k TEXT PRIMARY KEY, v TEXT)");
    await sql(db, "CREATE TABLE fired (v TEXT)");
    await sql(
      db,
      "CREATE TRIGGER t_gone AFTER DELETE ON t BEGIN INSERT INTO fired VALUES (OLD.v); END",
    );
    await sql(db, "INSERT INTO t VALUES ('k', 'old')");
    await run(db, mode, "INSERT OR REPLACE INTO t VALUES ('k', 'new')");
    expect(await count(db, "fired")).toBe(mode === "ON" ? 1 : 0);
  });

  it.each(MODES)("by any kind of REPLACE or upsert, recursive_triggers %s", async (mode) => {
    const world = await newWorld();
    const { db } = world;
    const a = await joinAdmin(world, "sub-a");
    const u = await join(world, "sub-u");
    const before = await dump(db);
    const values = `VALUES ('google', '${a.hash}', 1, '${u.id}', ${NOW})`;
    for (const text of [
      `INSERT OR REPLACE INTO identities ${values}`,
      `REPLACE INTO identities ${values}`,
      `INSERT INTO identities ${values} ON CONFLICT DO UPDATE SET user_id = excluded.user_id`,
      `INSERT INTO identities ${values}`,
      `UPDATE OR REPLACE identities SET subject_hash = '${a.hash}' WHERE user_id = '${u.id}'`,
      `UPDATE OR REPLACE identities SET user_id = '${u.id}' WHERE user_id = '${a.id}'`,
    ]) {
      await expect(run(db, mode, text), text).rejects.toThrow(/identity_owner_is_fixed/);
    }
    expect(await dump(db)).toEqual(before);
    expect(await isAdmin(db, a.id)).toBe(true);
  });

  it("nor can a row number name somebody else's row", async () => {
    const world = await newWorld();
    const { db } = world;
    await joinAdmin(world, "sub-a");
    const u = await join(world, "sub-u");
    await expect(
      sql(
        db,
        `INSERT OR REPLACE INTO identities (rowid, provider, subject_hash, key_version, user_id, created_at)
         VALUES (1, 'google', 'new-hash', 1, '${u.id}', 1)`,
      ),
    ).rejects.toThrow(/rowid/);
    expect(await count(db, "identities")).toBe(2);
  });

  it("a person's own row can still change its hash, and get a second method", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    await sql(db, `INSERT INTO identities VALUES ('google', 'second', 1, '${a.id}', 1)`);
    await sql(db, "UPDATE identities SET subject_hash = 'third' WHERE subject_hash = 'second'");
    await sql(db, `INSERT OR REPLACE INTO identities VALUES ('google', 'third', 1, '${a.id}', 2)`);
    expect(await count(db, "identities")).toBe(2);
  });
});
