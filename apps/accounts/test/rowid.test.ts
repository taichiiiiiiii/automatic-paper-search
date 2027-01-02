import { describe, expect, it } from "vitest";
import { dump, sql, useDatabases } from "./support/db.js";
import { asked, built, join, joinAdmin, newWorld } from "./support/world.js";

useDatabases();

/**
 * A table with a hidden row number lets `INSERT OR REPLACE` name somebody
 * else's row by it: the keys differ, so no trigger on the keys sees it, and
 * DELETE triggers stay silent (`recursive_triggers` is off). These tables have
 * no row number, because one lost row there is another person's lineage or
 * request, a suspension, or the last administrator.
 */
describe("a row number cannot name somebody else's row", () => {
  it.each(["lineages", "requests", "blocks", "users"])("%s", async (table) => {
    const world = await newWorld();
    const { db } = world;
    const a = await joinAdmin(world, "sub-a");
    const b = await join(world, "sub-b");
    await built(db, a.id, "graph-nets", "res-1");
    await built(db, b.id, "speech", "res-2");
    await asked(db, a.id, "one-more");
    await sql(db, "INSERT INTO blocks VALUES ('google', 'suspended-hash', 1, 5, NULL, 1)");
    const row: Record<string, string> = {
      lineages: `(rowid, id, user_id, result_id, title, created_at)
        VALUES (1, 'new', '${b.id}', 'res-1', 'T', 1)`,
      requests: `(rowid, id, lineage_id, user_id, theme_key, title, state, created_at, updated_at)
        VALUES (1, 'private-new', 'l-new', '${b.id}', 't', 't', 'waiting', 1, 1)`,
      blocks: `(rowid, provider, subject_hash, key_version, updated_at)
        VALUES (1, 'google', 'new', 1, 1)`,
      users: `(rowid, id, account_no, notice_version, created_at, last_login_month)
        VALUES (1, 'new', 'NEW', 1, 1, '2027-01')`,
    };
    const before = await dump(db);
    let refusal = "accepted";
    try {
      await sql(db, `INSERT OR REPLACE INTO ${table} ${row[table]}`);
    } catch (error) {
      refusal = (error as Error).message;
    }
    // The rows first: this is what an accepted statement would have destroyed.
    expect(await dump(db)).toEqual(before);
    expect(refusal).toMatch(/has no column named rowid/);
  });
});
