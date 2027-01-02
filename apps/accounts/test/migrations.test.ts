import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { deleteAccount, deleteLineage, listLineages, suspendAccount } from "../src/index.js";
import {
  ACCOUNTS_ROOT,
  apiRequire,
  dump,
  freshDb,
  MIGRATIONS,
  migrate,
  migrationText,
  ON_D1,
  sql,
  statementsOf,
  tablesOf,
  useDatabases,
} from "./support/db.js";
import { built, count, join as joinUp, NOW, newWorld } from "./support/world.js";

useDatabases();

/**
 * A file that was applied to any D1 never changes again (design 58 §5.8).
 * Before the first database exists a change here is still allowed.
 */
const PINNED: Record<string, string> = {
  "0001_init.sql": "36ed95cfbbee7d643f14aa2cfd6711cb7bcfb213b651268195cad4c361b31dce",
  "0002_admin.sql": "5cb8a53ae4d2f44e883f839b9c93f5806270f34a69393cf2407f0056263e6bbd",
  "0003_guards.sql": "759b26a1a3f3bb3c4d8a52038d312d8fbf385986a3d3669cfda4a1dd7e5deaf0",
};

const FIRST_TABLES = [
  "auth_flows",
  "blocks",
  "charges",
  "deletions",
  "hash_keys",
  "identities",
  "item_blocks",
  "lineages",
  "requests",
  "result_items",
  "results",
  "sessions",
  "settings",
  "users",
];
const ADMIN_TABLES = [
  "admin_audit",
  "admin_enroll_codes",
  "admin_passkeys",
  "admin_sessions",
  "admin_views",
  "reports",
];

describe("migrations", () => {
  it("are numbered without a gap and have not changed", () => {
    expect(MIGRATIONS.map((m) => Number(m.slice(0, 4)))).toEqual(MIGRATIONS.map((_, i) => i + 1));
    const now = Object.fromEntries(
      MIGRATIONS.map((m) => [m, createHash("sha256").update(migrationText(m)).digest("hex")]),
    );
    expect(now).toEqual(PINNED);
  });

  it("never drop a parent table and never use REPLACE", () => {
    for (const m of MIGRATIONS) {
      const text = statementsOf(migrationText(m)).join("\n");
      expect(text).not.toMatch(/\bREPLACE\b/i);
      expect(text).not.toMatch(/DROP\s+TABLE\s+(IF\s+EXISTS\s+)?["'`[]?(users|lineages)\b/i);
    }
  });

  it("apply to an empty database", async () => {
    const db = await freshDb();
    expect(await tablesOf(db)).toEqual([...ADMIN_TABLES, ...FIRST_TABLES].sort());
    expect(await sql(db, "SELECT * FROM settings")).toEqual([
      { only_row: 1, accepting: 0, month_cap: 10, default_user_limit: 3 },
    ]);
  });

  it("have no column for a password, a mail address or a Google name", async () => {
    const db = await freshDb();
    for (const t of await tablesOf(db)) {
      const columns = await sql<{ name: string }>(db, `SELECT name FROM pragma_table_info('${t}')`);
      for (const { name } of columns) expect(name).not.toMatch(/pass(word|wd)|e?mail|picture|_ip$/);
    }
  });

  it("apply to a filled database without changing a row", async () => {
    const world = await newWorld("0001_init.sql");
    const { db } = world;
    const a = await joinUp(world, "sub-a");
    const b = await joinUp(world, "sub-b");
    await built(db, a.id, "graph-nets", "res-1");
    await built(db, b.id, "speech", "res-2");
    await sql(
      db,
      "INSERT INTO item_blocks (item_key, scope, ref, created_at) VALUES ('paper:x','all','r-1',1)",
    );
    await deleteAccount(db, b.id, NOW);
    const before = await dump(db);
    expect(before.length).toBeGreaterThan(10);
    for (const m of MIGRATIONS.slice(1)) {
      await migrate(db, m);
      expect(await dump(db), m).toEqual(before);
    }
    expect(await sql(db, "PRAGMA foreign_key_check")).toEqual([]);
  });

  it("the person's own paths work before and after each migration", async () => {
    for (const last of MIGRATIONS) {
      const world = await newWorld(last);
      const person = await joinUp(world, "sub-a");
      const lineageId = await built(world.db, person.id, "graph-nets", "res-1");
      expect(await listLineages(world.db, person.id)).toHaveLength(1);
      expect(await deleteLineage(world.db, { userId: person.id, lineageId })).not.toBeNull();
      expect(await deleteAccount(world.db, person.id, NOW)).toBe("deleted");
    }
  });

  it("code that needs 0002 changes nothing without it", async () => {
    const world = await newWorld("0001_init.sql");
    const admin = await joinUp(world, "sub-admin");
    await sql(world.db, "UPDATE users SET role = 'admin' WHERE id = ?", admin.id);
    const target = await joinUp(world, "sub-a");
    await expect(
      suspendAccount(world.db, {
        actorId: admin.id,
        targetAccountNo: target.accountNo,
        reason: "test",
        now: NOW,
      }),
    ).rejects.toThrow();
    expect(await count(world.db, "blocks")).toBe(0);
  });

  it.runIf(ON_D1)(
    "apply with `wrangler d1 migrations apply`, once",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "accounts-migrate-"));
      try {
        cpSync(join(ACCOUNTS_ROOT, "migrations"), join(dir, "migrations"), { recursive: true });
        writeFileSync(
          join(dir, "wrangler.json"),
          JSON.stringify({
            name: "accounts-test",
            compatibility_date: "2026-04-21",
            d1_databases: [{ binding: "DB", database_name: "practice", database_id: "practice" }],
          }),
        );
        const cli = join(dirname(apiRequire.resolve("wrangler/package.json")), "bin/wrangler.js");
        const run = (...args: string[]) =>
          execFileSync(process.execPath, [cli, "d1", ...args, "--local", "-c", "wrangler.json"], {
            cwd: dir,
            encoding: "utf8",
            env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" },
          });
        run("migrations", "apply", "practice");
        const query =
          "SELECT (SELECT count(*) FROM sqlite_master WHERE type='trigger') AS triggers, (SELECT count(*) FROM settings) AS settings, (SELECT count(*) FROM d1_migrations) AS applied";
        const out = run("execute", "practice", "--json", "--command", query);
        const triggers = MIGRATIONS.flatMap((m) => statementsOf(migrationText(m))).filter((s) =>
          s.startsWith("CREATE TRIGGER"),
        ).length;
        expect(JSON.parse(out)[0].results).toEqual([
          { triggers, settings: 1, applied: MIGRATIONS.length },
        ]);
        expect(run("migrations", "apply", "practice")).toContain("No migrations to apply");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    120_000,
  );
});
