import { describe, expect, it } from "vitest";
import type { Db } from "../src/index.js";
import { dump, freshDb, sql, tablesOf, useDatabases } from "./support/db.js";

useDatabases();

/**
 * REPLACE removes every other row that has one of the new row's keys, and
 * says nothing: DELETE triggers stay silent while `recursive_triggers` is off.
 * So each key of each table is tried here, the hidden row number included:
 * person 2 writes a row that carries a key of person 1's row. The keys are
 * read from the database, so a new table or index has to be closed or listed.
 */
type Cells = Record<string, string | number | null>;

/** Row 1 is the victim's, row 2 the attacker's, row 3 a new one of theirs. */
const ROWS: Record<string, (n: number) => Cells> = {
  hash_keys: (n) => ({ key_version: n, check_value: `c${n}`, created_at: 1 }),
  users: (n) => ({
    id: `u${n}`,
    account_no: `N${n}`,
    notice_version: 1,
    created_at: 1,
    last_login_month: "2027-01",
  }),
  identities: (n) => ({
    provider: "google",
    subject_hash: `h${n}`,
    key_version: 1,
    user_id: person(n),
    created_at: 1,
  }),
  sessions: (n) => ({
    token_hash: `s${n}`,
    user_id: person(n),
    created_at: 1,
    last_seen_day: "2027-01-01",
    expires_at: 9,
  }),
  auth_flows: (n) => ({ flow_hash: `f${n}`, purpose: "login", expires_at: 9 }),
  // 1 to 3 have no owner: an owned result is also kept by its foreign key.
  results: (n) => ({
    id: `r${n}`,
    theme_key: `t${n}`,
    theme: "T",
    stage: "quick",
    rules_version: "r1",
    manifest_key: `m${n}`,
    manifest_sha: "s",
    papers: 1,
    state: "stopped",
    built_at: 1,
    blocks_seen: 0,
  }),
  result_items: (n) => ({ result_id: `r${n}`, item_key: `paper:${n}` }),
  item_blocks: (n) => ({
    seq: n,
    item_key: `paper:${n}`,
    scope: "all",
    ref: `ref-${n}`,
    created_at: 1,
  }),
  lineages: (n) => ({
    id: `l${n}`,
    user_id: person(n),
    result_id: `r${n + 10}`,
    title: "T",
    created_at: 1,
  }),
  requests: (n) => ({
    id: `private-${n}`,
    lineage_id: `w${n}`,
    user_id: person(n),
    theme_key: `asked-${n}`,
    title: "T",
    state: n === 3 ? "failed" : "waiting",
    created_at: 1,
    updated_at: 1,
  }),
  charges: (n) => ({
    id: `private-${n}`,
    provider: "google",
    subject_hash: `h${n}`,
    key_version: 1,
    month: "2027-01",
    kind: "build",
    state: "held",
    created_at: 1,
    updated_at: 1,
  }),
  blocks: (n) => ({
    provider: "google",
    subject_hash: `h${n}`,
    key_version: 1,
    suspended_at: n === 1 ? 5 : null,
    updated_at: 1,
  }),
  settings: () => ({ only_row: 1 }),
  deletions: (n) => ({ seq: n + 100, kind: "user", target_id: `gone-${n}`, at: 1 }),
  admin_passkeys: (n) => ({
    credential_id: `p${n}`,
    user_id: person(n),
    public_key: "k",
    created_at: 1,
  }),
  admin_enroll_codes: (n) => ({ code_hash: `e${n}`, user_id: person(n), expires_at: 9 }),
  admin_sessions: (n) => ({
    token_hash: `as${n}`,
    session_hash: `s${Math.min(n, 2)}`,
    user_id: person(n),
    last_used_at: 1,
    expires_at: 9,
  }),
  reports: (n) => ({ id: `rep${n}`, lineage_id: `l${Math.min(n, 2)}`, created_at: 1 }),
  admin_views: (n) => ({
    id: `v${n}`,
    admin_id: person(n),
    result_id: "r11",
    reason: "takedown",
    ref: "x",
    opened_at: 1,
    expires_at: 2,
  }),
  admin_audit: (n) => ({ seq: n, at: 4_000_000_000, actor: "a", action: "b", result: "ok" }),
};
const person = (n: number) => `u${Math.min(n, 2)}`;

/** Still possible, each for the reason the README gives. */
const OPEN = [
  "INSERT blocks (provider, subject_hash)",
  "INSERT hash_keys (key_version)",
  "INSERT requests (user_id)",
  "INSERT result_items (result_id, item_key)",
  "INSERT settings (only_row)",
  "UPDATE hash_keys (key_version)",
  ...["rowid", "_rowid_", "oid"].flatMap((name) => [
    `INSERT hash_keys (${name})`,
    `INSERT settings (${name})`,
    `UPDATE hash_keys (${name})`,
  ]),
].sort();

const literal = (v: string | number | null) => (typeof v === "string" ? `'${v}'` : String(v));
const insert = (table: string, cells: Cells, verb = "INSERT") =>
  `${verb} INTO ${table} (${Object.keys(cells)}) VALUES (${Object.values(cells).map(literal)})`;

async function seeded(last?: string): Promise<Db> {
  const db = await freshDb(last);
  const there = await tablesOf(db);
  await sql(db, "DELETE FROM settings");
  const results = ROWS.results as (n: number) => Cells;
  const all = [11, 12, 13].map((n) => insert("results", results(n)));
  for (const [table, row] of Object.entries(ROWS)) {
    if (!there.includes(table)) continue;
    for (const n of table === "settings" ? [1] : [1, 2]) all.push(insert(table, row(n)));
  }
  await db.batch(all.map((s) => db.prepare(s)));
  return db;
}

interface Key {
  table: string;
  columns: string[];
  /** A partial index covers open requests only. */
  partial: boolean;
  /** The column that is the row number, if the table names it. */
  number?: string;
}

async function keysOf(db: Db): Promise<Key[]> {
  const keys: Key[] = [];
  for (const table of await tablesOf(db)) {
    const found = await sql<{ name: string; partial: number }>(
      db,
      `SELECT name, partial FROM pragma_index_list('${table}') WHERE "unique" = 1`,
    );
    for (const { name, partial } of found) {
      const columns = await sql<{ name: string }>(
        db,
        `SELECT name FROM pragma_index_info('${name}') ORDER BY seqno`,
      );
      keys.push({ table, columns: columns.map((c) => c.name), partial: partial === 1 });
    }
    const [made] = await sql<{ sql: string }>(
      db,
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
      table,
    );
    if (/WITHOUT ROWID/.test(String(made?.sql))) continue;
    const number = /(\w+)\s+INTEGER PRIMARY KEY/.exec(String(made?.sql))?.[1];
    // The row number answers to these names too, whatever the column is called.
    for (const name of [...(number ? [number] : []), "rowid", "_rowid_", "oid"]) {
      keys.push({ table, columns: [name], partial: false, number });
    }
  }
  return keys;
}

/** The statements that take row 1's key, by name. */
function attacks({ table, columns, partial, number }: Key): Array<[string, string]> {
  const row = ROWS[table] as (n: number) => Cells;
  const first = (number && row(1)[number]) || 1;
  const taken = { rowid: first, _rowid_: first, oid: first, ...row(1) } as Cells;
  const theirs = Object.fromEntries(columns.map((c) => [c, taken[c] as string | number]));
  const name = `${table} (${columns.join(", ")})`;
  const fresh: Cells = { ...row(3), ...(partial ? { state: "waiting" } : {}) };
  if (number) delete fresh[number];
  Object.assign(fresh, theirs);
  const own = Object.entries(row(2))[0] as [string, string | number];
  const key = table === "blocks" || table === "identities" ? "subject_hash = 'h2'" : null;
  const sets = Object.entries(theirs).map(([c, v]) => `${c} = ${literal(v)}`);
  return [
    [`INSERT ${name}`, insert(table, fresh, "INSERT OR REPLACE")],
    [
      `UPDATE ${name}`,
      `UPDATE OR REPLACE ${table} SET ${sets.join(", ")}
       WHERE ${key ?? (table === "result_items" ? "result_id = 'r2'" : `${own[0]} = ${literal(own[1])}`)}`,
    ],
  ];
}

/** Which attacks the database accepts. Nothing stays: each is rolled back. */
async function accepted(db: Db): Promise<string[]> {
  const open: string[] = [];
  const end = "UPDATE settings SET month_cap = -1";
  for (const key of await keysOf(db)) {
    for (const [name, text] of attacks(key)) {
      if (name.startsWith("UPDATE settings")) continue; // It has one row.
      const answer = await db.batch([db.prepare(text), db.prepare(end)]).then(
        () => "no end",
        (error: Error) => error.message,
      );
      if (/month_cap/.test(answer)) open.push(name);
      else if (!/_exists|_fixed|append_only/.test(answer)) open.push(`${name}: ${answer}`);
    }
  }
  return open.sort();
}

describe("REPLACE cannot take the place of somebody else's row", () => {
  it.each(["OFF", "ON"])("by any key of any table, recursive_triggers %s", async (mode) => {
    const db = await seeded();
    await sql(db, `PRAGMA recursive_triggers = ${mode}`);
    const before = await dump(db);
    expect(await accepted(db)).toEqual(OPEN);
    // Once more without the rollback: a refused statement changes nothing.
    for (const key of await keysOf(db)) {
      for (const [name, text] of attacks(key)) {
        if (OPEN.includes(name) || name.startsWith("UPDATE settings")) continue;
        await expect(sql(db, text), name).rejects.toThrow();
      }
    }
    expect(await dump(db)).toEqual(before);
    await sql(db, "PRAGMA recursive_triggers = OFF");
  });

  it("the same search finds the holes that 0003 closed", async () => {
    const open = await accepted(await seeded("0002_admin.sql"));
    expect(open).toEqual(
      expect.arrayContaining([
        "INSERT users (id)",
        "INSERT users (account_no)",
        "INSERT requests (id)",
        "INSERT requests (lineage_id)",
        "INSERT deletions (seq)",
        "INSERT item_blocks (seq)",
        "UPDATE deletions (rowid)",
        "UPDATE item_blocks (oid)",
        "INSERT sessions (rowid)",
        "INSERT results (manifest_key)",
        "INSERT admin_passkeys (rowid)",
      ]),
    );
    expect(open.length).toBeGreaterThan(40);
  });

  it("a count keeps its person, month and kind, and stays released", async () => {
    const db = await seeded();
    const set = (what: string) => sql(db, `UPDATE charges SET ${what} WHERE id = 'private-1'`);
    const before = await dump(db);
    for (const what of [
      "id = 'private-9'",
      "provider = 'other'",
      "month = '2027-02'",
      "kind = 'reuse'",
      "subject_hash = 'h2'",
      "subject_hash = 'h2', key_version = 0",
      "key_version = 0",
      // Nobody registered a third key, so nobody's hash can come from it.
      "subject_hash = 'h2', key_version = 3",
    ]) {
      await expect(set(what), what).rejects.toThrow(/row_key_is_fixed/);
    }
    expect(await dump(db)).toEqual(before);
    // A new version of the hash key moves the count with its person.
    await set("subject_hash = 'h1-new', key_version = 2");
    // The ledger can say of a spent count that nothing was started (#1203).
    await set("state = 'spent'");
    await set("state = 'released'");
    await set("state = 'released', updated_at = 2");
    for (const state of ["held", "spent", "refunded"]) {
      await expect(set(`state = '${state}'`), state).rejects.toThrow(/charge_is_released/);
    }
  });

  it("an item is stopped once per request, and a lifted stop stays as it was", async () => {
    const db = await seeded();
    const stop = (more: Cells = {}) =>
      sql(
        db,
        insert("item_blocks", { item_key: "p", scope: "all", ref: "r", created_at: 1, ...more }),
      );
    const change = (what: string) =>
      sql(db, `UPDATE item_blocks SET ${what} WHERE item_key = 'p' AND seq = 3`);
    await stop();
    await expect(stop()).rejects.toThrow(/row_exists/);
    // The log would end with a lift, while the first one still holds.
    await expect(stop({ lifted_at: 5 })).rejects.toThrow(/row_exists/);
    await stop({ ref: "r2" });
    await stop({ scope: "quote" });
    for (const what of ["item_key = 'q'", "scope = 'quote'", "ref = 'r3'", "rowid = 9"]) {
      await expect(change(what), what).rejects.toThrow(/row_key_is_fixed/);
    }
    await change("lifted_at = 5");
    await stop();
    for (const what of ["lifted_at = NULL", "lifted_at = 6"]) {
      await expect(change(what), what).rejects.toThrow(/row_key_is_fixed/);
    }
    expect(
      await sql(
        db,
        "SELECT seq, lifted_at FROM item_blocks WHERE item_key = 'p' AND ref = 'r' AND scope = 'all' ORDER BY seq",
      ),
    ).toEqual([
      { seq: 3, lifted_at: 5 },
      { seq: 6, lifted_at: null },
    ]);
  });

  it("nor does it drop a person's own lineage without a trace", async () => {
    const db = await seeded();
    await sql(db, insert("lineages", { ...ROWS.lineages?.(3) }));
    const before = await dump(db);
    for (const text of [
      insert("lineages", { ...ROWS.lineages?.(4), result_id: "r12" }, "INSERT OR REPLACE"),
      insert("lineages", { ...ROWS.lineages?.(4), id: "l2", result_id: "r1" }, "INSERT OR REPLACE"),
      "UPDATE OR REPLACE lineages SET result_id = 'r12' WHERE id = 'l3'",
    ]) {
      await expect(sql(db, text), text).rejects.toThrow(/row_exists/);
    }
    expect(await dump(db)).toEqual(before);
  });

  it("a cleared suspension is in the restore log, whichever way it was cleared", async () => {
    const db = await seeded();
    const blocks = { ...ROWS.blocks?.(1), suspended_at: null };
    await sql(db, insert("blocks", blocks, "INSERT OR REPLACE"));
    expect(
      await sql(db, "SELECT kind, target_id, value FROM deletions ORDER BY seq DESC LIMIT 1"),
    ).toEqual([
      {
        kind: "block_set",
        target_id: "google:1:h1",
        value: '{"suspended_at":null,"month_limit":null}',
      },
    ]);
  });
});
