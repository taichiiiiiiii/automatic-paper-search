import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  ACCOUNTS_ROOT,
  dropEverything,
  freshDb,
  MIGRATIONS,
  migrationText,
  sql,
  statementsOf,
  tablesOf,
  useDatabases,
} from "../support/db.js";
import { confirmPractice, PRACTICE, practiceConfig, wrangler } from "../support/practice.js";

useDatabases();

/**
 * The last step of a practice: an empty database with the final schema, put
 * there the way production will get it, by `wrangler d1 migrations apply`.
 */
it("leaves the schema, its first settings row and nothing else", async () => {
  const db = await freshDb();
  await dropEverything(db);
  expect(await tablesOf(db)).toEqual([]);

  const dir = mkdtempSync(join(tmpdir(), "accounts-practice-"));
  try {
    cpSync(join(ACCOUNTS_ROOT, "migrations"), join(dir, "migrations"), { recursive: true });
    writeFileSync(join(dir, "wrangler.json"), JSON.stringify(practiceConfig()));
    confirmPractice(dir);
    const apply = () => wrangler(dir, "d1", "migrations", "apply", PRACTICE.name, "--remote");
    const schema = () => sql(db, "SELECT type, name, sql FROM sqlite_master ORDER BY type, name");
    expect(apply()).toContain(MIGRATIONS.at(-1));
    const first = await schema();
    expect(apply()).toContain("No migrations to apply");
    expect(await schema()).toEqual(first);

    const wanted = MIGRATIONS.flatMap((m) => statementsOf(migrationText(m)));
    for (const type of ["table", "index", "trigger"]) {
      const made = wanted.flatMap(
        (s) => new RegExp(`^CREATE (?:UNIQUE )?${type} (\\w+)`, "i").exec(s)?.[1] ?? [],
      );
      const there = first
        .filter((o) => o.type === type && o.sql !== null)
        .map((o) => String(o.name))
        .filter((n) => !/^(sqlite_|_cf_|d1_migrations)/.test(n));
      expect(there.sort(), type).toEqual(made.sort());
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const counts: Record<string, number> = {};
  for (const t of [...(await tablesOf(db)), "sqlite_sequence"]) {
    counts[t] = Number((await sql<{ n: number }>(db, `SELECT count(*) AS n FROM ${t}`))[0]?.n);
  }
  console.log(JSON.stringify(counts));
  // wrangler's list of applied files keeps its own number.
  const { d1_migrations, settings, sqlite_sequence, ...others } = counts;
  expect([d1_migrations, settings, sqlite_sequence]).toEqual([MIGRATIONS.length, 1, 1]);
  expect(Object.values(others).filter((n) => n !== 0)).toEqual([]);
});
