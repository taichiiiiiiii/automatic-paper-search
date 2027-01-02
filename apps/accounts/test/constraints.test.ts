import { describe, expect, it } from "vitest";
import type { Db } from "../src/index.js";
import { dump, MIGRATIONS, migrationText, sql, statementsOf, useDatabases } from "./support/db.js";
import { built, join, joinAdmin, newWorld } from "./support/world.js";

useDatabases();

/**
 * Every CHECK, UNIQUE, primary key, foreign key and STRICT type of the schema,
 * one refused statement each. The list is counted against the SQL below, so a
 * rule added to a migration needs a line here. The point is to run it on the
 * real practice database too (#1205); it is the schema, not SQLite, on trial.
 */
const RESULT = (more: Record<string, string> = {}) => {
  const row = {
    id: "'r'",
    theme_key: "'t'",
    theme: "'T'",
    stage: "'quick'",
    rules_version: "'r1'",
    manifest_key: "'m'",
    manifest_sha: "'s'",
    papers: "1",
    state: "'ready'",
    built_at: "1",
    blocks_seen: "0",
    ...more,
  };
  return `INSERT INTO results (${Object.keys(row)}) VALUES (${Object.values(row)})`;
};
const CHARGE = (id: string, kind: string, state: string) =>
  `INSERT INTO charges VALUES (${id},'google','h',1,'2027-01',${kind},${state},1,1)`;
const USER = (id: string, no: string, name = "'x'", role = "'user'") =>
  `INSERT INTO users VALUES (${id},${no},${name},${role},1,1,'2027-01')`;
const REQUEST = (id: string, lineage: string, state = "'waiting'", build = "NULL", user = "'b'") =>
  `INSERT INTO requests VALUES (${id},${lineage},${user},${build},'asked','T',${state},NULL,1,1)`;
const FLOW = (hash: string, purpose: string, session = "'s'", operation = "NULL") =>
  `INSERT INTO auth_flows (flow_hash, purpose, session_hash, operation, expires_at)
   VALUES (${hash},${purpose},${session},${operation},9)`;
const VIEW = (id: string, reason: string, result = "'res-1'", lineage = "'l-a'") =>
  `INSERT INTO admin_views VALUES (${id},'a',${result},${lineage},${reason},'x',1,2)`;

/** `seed` has: users a (admin) and b, session s, result res-1, lineage l-a. */
const CHECKS: Record<string, string> = {
  "users.display_name": USER("'n'", "'N'", "''"),
  "users.role": USER("'n'", "'N'", "'x'", "'owner'"),
  "auth_flows.purpose": FLOW("'f'", "'other'"),
  "auth_flows needs a session": FLOW("'f'", "'delete'", "NULL"),
  "auth_flows needs an operation": FLOW("'f'", "'admin_step_up'"),
  "results.stage": RESULT({ stage: "'last'" }),
  "results.state": RESULT({ state: "'gone'" }),
  "item_blocks.scope":
    "INSERT INTO item_blocks (item_key, scope, ref, created_at) VALUES ('paper:x','some','r',1)",
  "requests.state": REQUEST("'private-1'", "'l-1'", "'done'"),
  "requests: the two numbers differ": REQUEST("'private-1'", "'private-1'"),
  "requests: the build number is not the request's": REQUEST(
    "'private-1'",
    "'l-1'",
    "'building'",
    "'b-1'",
  ),
  "charges.kind": CHARGE("'c'", "'gift'", "'held'"),
  "charges.state": CHARGE("'c'", "'build'", "'open'"),
  "blocks.month_limit": "INSERT INTO blocks VALUES ('google','h',1,NULL,-1,1)",
  "settings.only_row": "INSERT INTO settings (only_row) VALUES (2)",
  "settings.accepting": "UPDATE settings SET accepting = 2",
  "settings.month_cap": "UPDATE settings SET month_cap = -1",
  "settings.default_user_limit": "UPDATE settings SET default_user_limit = -1",
  "deletions.kind": "INSERT INTO deletions (kind, target_id, at) VALUES ('other','x',1)",
  "admin_views.reason": VIEW("'v'", "'curious'"),
  "admin_views: a report names its lineage": VIEW("'v'", "'report'", "'res-1'", "NULL"),
  "admin_audit.result":
    "INSERT INTO admin_audit (at, actor, action, result) VALUES (1,'a','b','maybe')",
};

const UNIQUES: Record<string, string> = {
  "users.account_no": USER("'n'", "(SELECT account_no FROM users WHERE id = 'b')"),
  "lineages (user, result)": "INSERT INTO lineages VALUES ('l-2','a','res-1','T',1)",
  "requests.lineage_id": REQUEST("'private-2'", "'l-open'", "'failed'"),
  "results_manifest (index)": RESULT({ manifest_key: "'results/res-1/manifest.json'" }),
  "requests_one_open (index)": REQUEST("'private-2'", "'l-2'", "'building'", "NULL", "'a'"),
};

/** A second row with the same key, and a row without one. */
const KEYS: Record<string, [string, string | null]> = {
  users: [USER("'b'", "'N'"), USER("NULL", "'N'")],
  hash_keys: ["INSERT INTO hash_keys VALUES (1,'x',1)", null],
  identities: [
    "INSERT INTO identities SELECT * FROM identities WHERE user_id = 'b'",
    "INSERT INTO identities VALUES ('google',NULL,1,'b',1)",
  ],
  sessions: ["INSERT INTO sessions VALUES ('s','a',1,'d',9)", null],
  auth_flows: [FLOW("'f0'", "'login'"), null],
  results: [RESULT({ id: "'res-1'" }), null],
  result_items: ["INSERT INTO result_items VALUES ('res-1','paper:res-1-1')", null],
  item_blocks: [
    "INSERT INTO item_blocks (seq, item_key, scope, ref, created_at) VALUES (1,'paper:x','all','r',1)",
    null,
  ],
  lineages: [
    "INSERT INTO lineages VALUES ('l-a','a','res-2','T',1)",
    "INSERT INTO lineages VALUES (NULL,'b','res-1','T',1)",
  ],
  requests: [REQUEST("'private-open'", "'l-2'", "'failed'"), REQUEST("NULL", "'l-2'", "'failed'")],
  charges: [CHARGE("'c0'", "'build'", "'held'"), CHARGE("NULL", "'build'", "'held'")],
  blocks: [
    "INSERT INTO blocks VALUES ('google','blocked',1,NULL,NULL,1)",
    "INSERT INTO blocks VALUES ('google',NULL,1,NULL,NULL,1)",
  ],
  settings: ["INSERT INTO settings (only_row) VALUES (1)", null],
  deletions: ["INSERT INTO deletions (seq, kind, target_id, at) VALUES (1,'user','x',1)", null],
  admin_passkeys: ["INSERT INTO admin_passkeys VALUES ('p','a','k',0,1)", null],
  admin_enroll_codes: ["INSERT INTO admin_enroll_codes VALUES ('e','a',9,NULL)", null],
  admin_sessions: ["INSERT INTO admin_sessions VALUES ('as','s','a',1,9)", null],
  reports: ["INSERT INTO reports VALUES ('rep','l-a',1,NULL)", null],
  admin_views: [VIEW("'v0'", "'takedown'"), null],
  // Its own trigger answers before the key does.
  admin_audit: [
    "INSERT INTO admin_audit (seq, at, actor, action, result) VALUES (1,1,'a','b','ok')",
    null,
  ],
};

/** A child of nobody. */
const LINKS: Record<string, string> = {
  "identities.key_version": "INSERT INTO identities VALUES ('google','h2',9,'b',1)",
  "identities.user_id": "INSERT INTO identities VALUES ('google','h2',1,'nobody',1)",
  "sessions.user_id": "INSERT INTO sessions VALUES ('s2','nobody',1,'d',9)",
  "auth_flows.session_hash": FLOW("'f'", "'login'", "'none'"),
  "result_items.result_id": "INSERT INTO result_items VALUES ('none','paper:x')",
  "lineages.user_id": "INSERT INTO lineages VALUES ('l-2','nobody','res-1','T',1)",
  "lineages.result_id": "INSERT INTO lineages VALUES ('l-2','b','none','T',1)",
  "lineages.result_id, delete": "DELETE FROM results WHERE id = 'res-1'",
  "requests.user_id": REQUEST("'private-2'", "'l-2'", "'failed'", "NULL", "'nobody'"),
  "admin_passkeys.user_id": "INSERT INTO admin_passkeys VALUES ('p2','nobody','k',0,1)",
  "admin_enroll_codes.user_id": "INSERT INTO admin_enroll_codes VALUES ('e2','nobody',9,NULL)",
  "admin_sessions.session_hash": "INSERT INTO admin_sessions VALUES ('as2','none','a',1,9)",
  "admin_sessions.user_id": "INSERT INTO admin_sessions VALUES ('as2','s','nobody',1,9)",
  "reports.lineage_id": "INSERT INTO reports VALUES ('rep2','none',1,NULL)",
  "admin_views.result_id": VIEW("'v'", "'takedown'", "'none'"),
  "admin_views.lineage_id": VIEW("'v'", "'takedown'", "'res-1'", "'none'"),
};

const TYPES: Record<string, string> = {
  "text in an INTEGER column": "INSERT INTO sessions VALUES ('s2','b','yesterday','d',9)",
  "a fraction in an INTEGER column": "INSERT INTO sessions VALUES ('s2','b',1.5,'d',9)",
  "a blob in a TEXT column": "INSERT INTO sessions VALUES (x'00','b',1,'d',9)",
};

async function seed(last?: string): Promise<Db> {
  const world = await newWorld(last);
  const { db } = world;
  await sql(db, USER("'a'", "'A'", "'x'", "'admin'"));
  await sql(db, USER("'b'", "'B'"));
  await db.batch(
    [
      "INSERT INTO identities VALUES ('google','hash-b',1,'b',1)",
      "INSERT INTO sessions VALUES ('s','a',1,'2027-01-01',9)",
      FLOW("'f0'", "'login'"),
      RESULT({ id: "'res-1'", manifest_key: "'results/res-1/manifest.json'" }),
      RESULT({ id: "'res-2'", manifest_key: "'results/res-2/manifest.json'" }),
      "INSERT INTO result_items VALUES ('res-1','paper:res-1-1')",
      "INSERT INTO item_blocks (item_key, scope, ref, created_at) VALUES ('paper:y','all','r',1)",
      "INSERT INTO lineages VALUES ('l-a','a','res-1','T',1)",
      REQUEST("'private-open'", "'l-open'", "'waiting'", "NULL", "'a'"),
      CHARGE("'c0'", "'build'", "'held'"),
      "INSERT INTO blocks VALUES ('google','blocked',1,5,NULL,1)",
      "INSERT INTO admin_passkeys VALUES ('p','a','k',0,1)",
      "INSERT INTO admin_enroll_codes VALUES ('e','a',9,NULL)",
      "INSERT INTO admin_sessions VALUES ('as','s','a',1,9)",
      "INSERT INTO reports VALUES ('rep','l-a',1,NULL)",
      VIEW("'v0'", "'takedown'"),
      "INSERT INTO admin_audit (at, actor, action, result) VALUES (unixepoch(),'a','b','ok')",
    ].map((s) => db.prepare(s)),
  );
  return db;
}

/** Each statement is refused for its own reason, and none leaves a trace. */
async function refuseAll(
  attempts: Array<[string, string]>,
  reason: RegExp,
  last?: string,
): Promise<void> {
  const db = await seed(last);
  const before = await dump(db);
  const wrong: string[] = [];
  for (const [name, text] of attempts) {
    const answer = await sql(db, text).then(
      () => "accepted",
      (error: Error) => error.message,
    );
    if (!reason.test(answer)) wrong.push(`${name}: ${answer}`);
  }
  expect(wrong).toEqual([]);
  expect(await dump(db)).toEqual(before);
}

describe("the schema refuses", () => {
  const schema = MIGRATIONS.flatMap((m) => statementsOf(migrationText(m)));
  const times = (word: RegExp) => schema.join("\n").match(word)?.length ?? 0;

  it("the lists below have a line for every rule", () => {
    expect(Object.keys(CHECKS)).toHaveLength(times(/\bCHECK\b/g));
    expect(Object.keys(UNIQUES)).toHaveLength(times(/\bUNIQUE\b/g));
    expect(Object.keys(KEYS)).toHaveLength(times(/\bPRIMARY KEY\b/g));
    // One more: RESTRICT is tried from the parent's side too.
    expect(Object.keys(LINKS)).toHaveLength(times(/\bREFERENCES\b/g) + 1);
    const tables = schema.filter((s) => s.startsWith("CREATE TABLE"));
    for (const t of tables) expect(t).toMatch(/\) STRICT(, WITHOUT ROWID)?;$/);
    expect(Object.keys(KEYS).sort()).toEqual(
      tables.map((t) => /^CREATE TABLE (\w+)/.exec(t)?.[1]).sort(),
    );
  });

  it("what a CHECK forbids", () => refuseAll(Object.entries(CHECKS), /CHECK constraint failed/));

  // From 0003 on, the triggers against REPLACE answer before most of the keys.
  const guarded = /UNIQUE constraint failed|row_exists|request_owner_is_fixed|append_only/;

  it("a second row where one is allowed", async () => {
    await refuseAll(Object.entries(UNIQUES), /UNIQUE constraint failed/, "0002_admin.sql");
    await refuseAll(Object.entries(UNIQUES), guarded);
  });

  it("a key twice", async () => {
    const twice = Object.entries(KEYS).map(([t, [text]]) => [t, text] as [string, string]);
    await refuseAll(twice, /UNIQUE constraint failed|audit_is_append_only/, "0002_admin.sql");
    await refuseAll(twice, guarded);
  });

  it("a row without its key, in the tables without a row number", () =>
    refuseAll(
      Object.entries(KEYS).flatMap(([t, [, none]]) =>
        none ? [[t, none] as [string, string]] : [],
      ),
      /NOT NULL constraint failed/,
    ));

  it("a child without its parent, and the delete of an owned result", () =>
    refuseAll(Object.entries(LINKS), /FOREIGN KEY constraint failed/));

  it("a value of another type", () =>
    refuseAll(Object.entries(TYPES), /cannot store \w+ value in \w+ column/));
});

describe("a PRAGMA", () => {
  it("outlives its request, and one of them turns every CHECK off", async () => {
    const { db } = await newWorld();
    const forbidden = CHECKS["settings.accepting"] as string;
    await expect(sql(db, forbidden)).rejects.toThrow(/CHECK/);
    await sql(db, "PRAGMA ignore_check_constraints = ON");
    // Another request, and on D1 it could be another person's. This is why
    // isolation.test.ts allows no PRAGMA in the code and the migrations.
    await sql(db, forbidden);
    expect(await sql(db, "SELECT accepting FROM settings")).toEqual([{ accepting: 2 }]);
    await sql(db, "PRAGMA ignore_check_constraints = OFF");
    await expect(sql(db, forbidden)).rejects.toThrow(/CHECK/);
  });
});

describe("deleting a person", () => {
  it("takes every row below them, and only those", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await joinAdmin(world, "sub-a");
    const b = await join(world, "sub-b");
    for (const [person, n] of [
      [a, 1],
      [b, 2],
    ] as const) {
      const lineage = await built(db, person.id, `theme-${n}`, `res-${n}`);
      await db.batch(
        [
          `INSERT INTO sessions VALUES ('s-${n}','${person.id}',1,'2027-01-01',9)`,
          FLOW(`'f-${n}'`, "'delete'", `'s-${n}'`),
          `INSERT INTO admin_passkeys VALUES ('p-${n}','${person.id}','k',0,1)`,
          `INSERT INTO admin_enroll_codes VALUES ('e-${n}','${person.id}',9,NULL)`,
          `INSERT INTO admin_sessions VALUES ('as-${n}','s-${n}','${person.id}',1,9)`,
          `INSERT INTO reports VALUES ('rep-${n}','${lineage}',1,NULL)`,
          VIEW(`'v-${n}'`, "'report'", `'res-${n}'`, `'${lineage}'`),
          REQUEST(`'private-${n}'`, `'l-${n}'`, "'failed'", "NULL", `'${person.id}'`),
        ].map((s) => db.prepare(s)),
      );
    }
    const below = [
      "identities",
      "sessions",
      "auth_flows",
      "lineages",
      "requests",
      "admin_passkeys",
      "admin_enroll_codes",
      "admin_sessions",
      "reports",
      "admin_views",
    ];
    const before = await dump(db);
    await sql(db, "DELETE FROM users WHERE id = ?", b.id);
    const after = await dump(db);
    const rowsOf = (all: typeof after, table: string) => all.filter(([t]) => t === table);
    for (const t of below) {
      expect(rowsOf(before, t), t).toHaveLength(2);
      expect(rowsOf(after, t), t).toHaveLength(1);
    }
    expect(JSON.stringify(below.map((t) => rowsOf(after, t)))).not.toContain(b.id);
    for (const t of ["charges", "results"]) expect(rowsOf(after, t), t).toHaveLength(2);
  });
});
