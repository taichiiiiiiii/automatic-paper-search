import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll } from "vitest";
import type { Db, Row, Statement, Value } from "../../src/db.js";
import { confirmPractice, ON_PRACTICE, practiceConfig } from "./practice.js";

/**
 * Databases for the tests. Default: node:sqlite in memory, behind the same
 * interface as D1. With ACCOUNTS_TEST_DB=d1: the D1 of workerd on this
 * machine, through the wrangler that apps/api already has. Neither is
 * Cloudflare's own D1. With ACCOUNTS_TEST_DB=practice, never in CI: the real
 * practice database, emptied before every test (see practice.ts).
 */
export const ON_D1 = process.env.ACCOUNTS_TEST_DB === "d1";

export const ACCOUNTS_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
export const REPO_ROOT = join(ACCOUNTS_ROOT, "../..");
export const apiRequire = createRequire(join(REPO_ROOT, "apps/api/package.json"));

export const MIGRATIONS = readdirSync(join(ACCOUNTS_ROOT, "migrations"))
  .filter((f) => f.endsWith(".sql"))
  .sort();
export const migrationText = (name: string) =>
  readFileSync(join(ACCOUNTS_ROOT, "migrations", name), "utf8");

/** Statements end at a line's last `;`, and a trigger at `END;`. */
export function statementsOf(text: string): string[] {
  const out: string[] = [];
  let current = "";
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\s*--.*$/, "");
    if (line.trim() === "") continue;
    current += `${line}\n`;
    const ends = /^CREATE TRIGGER/.test(current) ? /\bEND;$/ : /;$/;
    if (ends.test(line.trim())) {
      out.push(current.trim());
      current = "";
    }
  }
  if (current !== "") throw new Error(`unfinished statement: ${current}`);
  return out;
}

class MemoryStatement implements Statement {
  constructor(
    readonly db: DatabaseSync,
    readonly text: string,
    readonly values: Value[] = [],
  ) {}
  bind(...values: Value[]): Statement {
    return new MemoryStatement(this.db, this.text, values);
  }
  run(): Row[] {
    return this.db.prepare(this.text).all(...this.values) as Row[];
  }
  async all<T = Row>(): Promise<{ results: T[] }> {
    return { results: this.run() as T[] };
  }
}

function memoryDb(): Db {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  return {
    prepare: (text) => new MemoryStatement(db, text),
    async batch<T = Row>(statements: Statement[]) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const results = statements.map((s) => ({ results: (s as MemoryStatement).run() as T[] }));
        db.exec("COMMIT");
        return results;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

const D1_COUNT = 80;
let d1: { env: Record<string, Db>; dispose(): Promise<void> } | null = null;
let used = 0;

/** Call once per test file that needs a database. */
export function useDatabases(): void {
  if (!ON_D1 && !ON_PRACTICE) return;
  const dir = mkdtempSync(join(tmpdir(), "accounts-d1-"));
  beforeAll(async () => {
    const config = join(dir, "wrangler.json");
    writeFileSync(
      config,
      JSON.stringify(
        ON_PRACTICE
          ? practiceConfig()
          : {
              name: "accounts-test",
              compatibility_date: "2026-04-21",
              d1_databases: Array.from({ length: D1_COUNT }, (_, i) => ({
                binding: `DB${i}`,
                database_name: `db${i}`,
                database_id: `db${i}`,
              })),
            },
      ),
    );
    if (ON_PRACTICE) confirmPractice(dir);
    const { getPlatformProxy } = apiRequire("wrangler") as {
      getPlatformProxy(options: object): Promise<NonNullable<typeof d1>>;
    };
    d1 = await getPlatformProxy({ configPath: config, persist: false });
  }, 60_000);
  afterAll(async () => {
    await d1?.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
}

/** An empty database with the migrations up to `last` applied. */
export async function freshDb(last: string = MIGRATIONS.at(-1) as string): Promise<Db> {
  const db = ON_PRACTICE ? d1?.env.DB : ON_D1 ? d1?.env[`DB${used++}`] : memoryDb();
  if (!db) throw new Error("no database: useDatabases(), or raise D1_COUNT");
  if (ON_PRACTICE) await dropEverything(db);
  for (const name of MIGRATIONS.filter((m) => m <= last)) await migrate(db, name);
  return db;
}

/** Children before parents: dropping a parent first would cascade or be refused. */
export async function dropEverything(db: Db): Promise<void> {
  // On D1 these outlive the request that set them (constraints.test.ts).
  for (const name of ["recursive_triggers", "ignore_check_constraints"]) {
    await sql(db, `PRAGMA ${name} = OFF`);
  }
  const links = await sql<{ name: string; parent: string | null }>(
    db,
    `SELECT t.name, f."table" AS parent FROM sqlite_master t
       LEFT JOIN pragma_foreign_key_list(t.name) f
     WHERE t.type = 'table' AND t.name NOT LIKE 'sqlite_%' AND t.name NOT LIKE '_cf_%'`,
  );
  const left = new Set(links.map((l) => l.name));
  const order: string[] = [];
  while (left.size > 0) {
    const free = [...left].filter(
      (t) => !links.some((l) => l.parent === t && l.name !== t && left.has(l.name)),
    );
    if (free.length === 0) throw new Error("tables refer to each other in a circle");
    for (const t of free) left.delete(t);
    order.push(...free);
  }
  if (order.length > 0) await db.batch(order.map((t) => db.prepare(`DROP TABLE "${t}"`)));
}

export async function migrate(db: Db, name: string): Promise<void> {
  await db.batch(statementsOf(migrationText(name)).map((s) => db.prepare(s)));
}

export async function sql<T = Row>(db: Db, text: string, ...values: Value[]): Promise<T[]> {
  const statement = db.prepare(text);
  return (await (values.length > 0 ? statement.bind(...values) : statement).all<T>()).results;
}

export async function tablesOf(db: Db): Promise<string[]> {
  const found = await sql<{ name: string }>(
    db,
    `SELECT name FROM sqlite_master WHERE type = 'table'
       AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name`,
  );
  return found.map((t) => t.name);
}

/** Every row of every table, as [table, row]. */
export async function dump(db: Db): Promise<Array<[string, Row]>> {
  const out: Array<[string, Row]> = [];
  for (const t of await tablesOf(db)) {
    for (const row of await sql(db, `SELECT * FROM ${t}`)) out.push([t, row]);
  }
  return out;
}
