import { batch, type Db, first, q, rows, type Statement } from "../db.js";
import { ACCOUNT_NO } from "../ids.js";
import { DAY } from "../limits.js";
import { type Approval, approvedReason } from "./role.js";

/**
 * What is done by hand after the whole database went back in time (design 58
 * §5.9): people who left, lineages that were deleted, roles and suspensions
 * must not come back with it. Only for a command outside the web, like
 * role.ts. No such command exists yet.
 *
 * Every step asks for a final state, so all of it can be run again.
 */

/** One administrator, copied from the database before it is restored. */
export interface AdministratorCopy {
  id: string;
  account_no: string;
  display_name: string;
  notice_version: number;
  created_at: number;
  last_login_month: string;
  identities: Array<{
    provider: string;
    subject_hash: string;
    key_version: number;
    created_at: number;
  }>;
  copied_at: number;
}

/** Run before the restore: afterwards today's administrators may be unknown. */
export async function copyAdministrators(db: Db): Promise<AdministratorCopy[]> {
  const found = await rows<Omit<AdministratorCopy, "identities"> & { identities: string }>(
    q(
      db,
      `SELECT id, account_no, display_name, notice_version, created_at, last_login_month,
         unixepoch() AS copied_at,
         (SELECT json_group_array(json_object('provider', provider, 'subject_hash', subject_hash,
            'key_version', key_version, 'created_at', created_at))
          FROM identities WHERE user_id = users.id) AS identities
       FROM users WHERE role = 'admin' ORDER BY id`,
    ),
  );
  return found.map((a) => ({
    ...a,
    identities: JSON.parse(a.identities) as AdministratorCopy["identities"],
  }));
}

/**
 * A restore can go back to before a key was registered. Without it, whatever
 * was copied under that key would be written and match nobody: a suspended
 * person would sign in as free.
 */
async function needHashKeys(db: Db, versions: readonly number[]): Promise<void> {
  const newest = await first<{ version: number | null }>(
    q(db, "SELECT max(key_version) AS version FROM hash_keys"),
  );
  if (versions.some((v) => v > (newest?.version ?? 0))) {
    throw new RangeError("register the newer hash keys first");
  }
}

/** Gives the accounts their sign-in methods, except those another account has. */
function attachIdentities(db: Db, admins: readonly AdministratorCopy[]): Statement {
  const wanted = admins.flatMap((a) => a.identities.map((i) => ({ ...i, user_id: a.id })));
  return q(
    db,
    `INSERT INTO identities (provider, subject_hash, key_version, user_id, created_at)
     SELECT json_extract(i.value, '$.provider'), json_extract(i.value, '$.subject_hash'),
       json_extract(i.value, '$.key_version'), json_extract(i.value, '$.user_id'),
       json_extract(i.value, '$.created_at')
     FROM json_each(:wanted) i
     WHERE EXISTS (SELECT 1 FROM users WHERE id = json_extract(i.value, '$.user_id'))
       AND NOT EXISTS (SELECT 1 FROM identities x
         WHERE x.provider = json_extract(i.value, '$.provider')
           AND x.subject_hash = json_extract(i.value, '$.subject_hash'))`,
    { wanted: JSON.stringify(wanted) },
  );
}

/**
 * Makes the account of one of today's administrators again if the restored
 * database is older than it: same ID and number, and no role yet.
 * `replayRestoreLog` gives the role. An earlier account of the same person may
 * still hold the sign-in method; the replay removes that account and then
 * attaches the method.
 */
export async function recreateAdministrator(
  db: Db,
  input: {
    administrator: AdministratorCopy;
    /** The number typed a second time. */
    confirmAccountNo: string;
  } & Approval,
): Promise<"created" | "exists"> {
  const { administrator: a } = input;
  if (!ACCOUNT_NO.test(a.account_no)) throw new RangeError("account number");
  if (a.account_no !== input.confirmAccountNo) throw new RangeError("the two numbers differ");
  if (a.identities.length === 0) throw new RangeError("the copy has no sign-in method");
  const reason = approvedReason(input);
  await needHashKeys(
    db,
    a.identities.map((i) => i.key_version),
  );
  const [made] = await batch(db, [
    q(
      db,
      `INSERT INTO admin_audit (at, actor, action, target, reason, result)
       SELECT unixepoch(), 'operator', 'recreate_account', :accountNo, :reason, 'ok'
       WHERE NOT EXISTS (SELECT 1 FROM users WHERE id = :id) RETURNING seq`,
      { id: a.id, accountNo: a.account_no, reason },
    ),
    q(
      db,
      `INSERT INTO users (id, account_no, display_name, notice_version, created_at, last_login_month)
       SELECT :id, :accountNo, :name, :notice, :created, :month
       WHERE NOT EXISTS (SELECT 1 FROM users WHERE id = :id)`,
      {
        id: a.id,
        accountNo: a.account_no,
        name: a.display_name,
        notice: a.notice_version,
        created: a.created_at,
        month: a.last_login_month,
      },
    ),
    attachIdentities(db, [a]),
  ]);
  return made?.[0] ? "created" : "exists";
}

/** A row of `deletions`, as copied before the restore. */
export interface LogRow {
  /** `seq` starts again at a restore, so every restore begins a new generation. */
  generation: number;
  seq: number;
  kind: string;
  target_id: string;
  value: string | null;
  at: number;
}

interface FinalStates {
  users: string[];
  lineages: string[];
  results: Array<{ id: string; state: string }>;
  blocks: Array<{
    provider: string;
    subject_hash: string;
    key_version: number;
    suspended_at: number | null;
    month_limit: number | null;
    /** To the day: a second could tie it to a result that lost its owner. */
    day: number;
  }>;
  items: Array<{ item_key: string; scope: string; ref: string; lifted_at: number | null }>;
}

/**
 * The last word of the log on everything it names. Of a suspension or a stop
 * that was set and lifted only the end counts. Applying each in turn would
 * fail on an administrator who had been suspended before getting the role.
 */
function finalStates(log: readonly LogRow[]): FinalStates {
  const users = new Set<string>();
  const lineages = new Set<string>();
  const results = new Map<string, FinalStates["results"][number]>();
  const blocks = new Map<string, FinalStates["blocks"][number]>();
  const items = new Map<string, FinalStates["items"][number]>();
  const inOrder = [...log].sort((a, b) => a.generation - b.generation || a.seq - b.seq);
  for (const { kind, target_id: target, value, at, seq } of inOrder) {
    if (kind === "user") users.add(target);
    else if (kind === "lineage") lineages.add(target);
    else if (kind === "result_state") results.set(target, { id: target, state: String(value) });
    else if (kind === "block_set") {
      const [, provider, version, hash] = /^([^:]+):(\d+):(.+)$/.exec(target) ?? [];
      if (!provider || !version || !hash) throw new TypeError(`log row ${seq}: target`);
      const { suspended_at, month_limit } = JSON.parse(String(value));
      blocks.set(`${provider}:${hash}`, {
        provider,
        subject_hash: hash,
        key_version: Number(version),
        suspended_at,
        month_limit,
        day: at - (at % DAY),
      });
    } else if (kind === "item_block") {
      // One item can be stopped by several requests, each with its own `ref`.
      const { scope, ref, lifted_at } = JSON.parse(String(value));
      items.set(JSON.stringify([target, scope, ref]), { item_key: target, scope, ref, lifted_at });
    } else if (kind !== "role_removed") {
      // Roles come from the list of administrators, which also knows of a
      // role that was given back.
      throw new TypeError(`log row ${seq}: unknown kind`);
    }
  }
  return {
    users: [...users],
    lineages: [...lineages],
    results: [...results.values()],
    blocks: [...blocks.values()],
    items: [...items.values()],
  };
}

/** The row of `settings`, as copied before the restore. No log has its changes. */
export interface SettingsCopy {
  accepting: number;
  month_cap: number;
  default_user_limit: number;
}

/** How many of each are not as they should be. All 0: the replay is complete. */
export interface ReplayCheck {
  peopleBack: number;
  lineagesBack: number;
  administratorsMissing: number;
  administratorsExtra: number;
  /** Today's administrators who could not sign in. */
  signInMissing: number;
  blocksWrong: number;
  resultsWrong: number;
  itemsWrong: number;
  settingsWrong: number;
  /** Sessions, half-done checks, passkeys, codes and view permits. */
  credentialsLeft: number;
}

const CREDENTIALS = [
  "admin_views",
  "admin_enroll_codes",
  "admin_passkeys",
  "admin_sessions",
  "auth_flows",
  "sessions",
];

/**
 * Applies what happened after the restored moment, in one transaction. Call it
 * with the site closed, after every one of today's administrators has an
 * account (`recreateAdministrator`). It signs everybody out.
 *
 * The order matters, and the tables' own rules stop any other: lift and set
 * suspensions except those of a restored administrator; give the role to
 * today's administrators; take it from all others; set the suspensions left
 * out before; then delete people and lineages.
 */
export async function replayRestoreLog(
  db: Db,
  input: {
    administrators: readonly AdministratorCopy[];
    log: readonly LogRow[];
    settings: SettingsCopy;
    /** The copy of `blocks`: keeps the 12 months after leaving from starting again. */
    blocks?: ReadonlyArray<{ provider: string; subject_hash: string; updated_at: number }>;
  } & Approval,
): Promise<ReplayCheck> {
  const { administrators, log } = input;
  const reason = approvedReason(input);
  const final = finalStates(log);
  const ids = administrators.map((a) => a.id);
  if (ids.length === 0) throw new RangeError("today's administrators are needed");
  if (ids.some((id) => final.users.includes(id))) {
    throw new RangeError("the log says that one of these administrators left");
  }
  // Without it the next check would pass whatever the log says.
  if (administrators.some((a) => !Number.isInteger(a.copied_at))) {
    throw new RangeError("the copy has no time");
  }
  const lost = log.filter((row) => row.kind === "role_removed");
  if (administrators.some((a) => lost.some((l) => l.target_id === a.id && l.at >= a.copied_at))) {
    throw new RangeError("one of these administrators lost the role after the copy was made");
  }
  await needHashKeys(db, [
    ...final.blocks.map((b) => b.key_version),
    ...administrators.flatMap((a) => a.identities.map((i) => i.key_version)),
  ]);
  const admins = JSON.stringify(ids);
  const ready = await first<{ n: number }>(
    q(db, "SELECT count(*) AS n FROM users WHERE id IN (SELECT value FROM json_each(:admins))", {
      admins,
    }),
  );
  if (ready?.n !== new Set(ids).size) throw new RangeError("recreate the administrators first");

  const users = JSON.stringify(final.users);
  const lineages = JSON.stringify(final.lineages);
  const results = JSON.stringify(final.results);
  const blocks = JSON.stringify(final.blocks);
  const items = JSON.stringify(final.items);
  const { accepting, month_cap, default_user_limit } = input.settings;
  const settings = { accepting, monthCap: month_cap, userLimit: default_user_limit };

  const setBlocks = (which: string) =>
    q(
      db,
      `INSERT INTO blocks (provider, subject_hash, key_version, suspended_at, month_limit, updated_at)
       SELECT n.provider, n.subject_hash, n.key_version, n.suspended_at, n.month_limit, n.day
       FROM (${BLOCKS}) n
       WHERE ${which} AND (n.suspended_at IS NOT NULL OR n.month_limit IS NOT NULL
         OR EXISTS (SELECT 1 FROM blocks b
           WHERE b.provider = n.provider AND b.subject_hash = n.subject_hash))
       ON CONFLICT (provider, subject_hash) DO UPDATE SET suspended_at = excluded.suspended_at,
         month_limit = excluded.month_limit, updated_at = excluded.updated_at
       WHERE suspended_at IS NOT excluded.suspended_at OR month_limit IS NOT excluded.month_limit`,
      { blocks },
    );

  const done = await batch(db, [
    q(
      db,
      `INSERT INTO admin_audit (at, actor, action, reason, after, result)
       VALUES (unixepoch(), 'operator', 'restore_replay', :reason, :after, 'ok')`,
      { reason, after: JSON.stringify({ log: log.length }) },
    ),
    ...CREDENTIALS.map((table) => q(db, `DELETE FROM ${table}`)),

    attachIdentities(db, administrators),
    setBlocks(`NOT (n.suspended_at IS NOT NULL AND EXISTS (
      SELECT 1 FROM identities i JOIN users u ON u.id = i.user_id
      WHERE u.role = 'admin' AND i.provider = n.provider AND i.subject_hash = n.subject_hash))`),
    q(
      db,
      `INSERT INTO admin_audit (at, actor, action, target, reason, before, after, result)
       SELECT unixepoch(), 'operator', 'role', account_no, :reason, role,
         CASE role WHEN 'admin' THEN 'user' ELSE 'admin' END, 'ok'
       FROM users
       WHERE (role = 'admin') <> (id IN (SELECT value FROM json_each(:admins))) ORDER BY id`,
      { reason, admins },
    ),
    q(
      db,
      `UPDATE users SET role = 'admin'
       WHERE role <> 'admin' AND id IN (SELECT value FROM json_each(:admins))`,
      { admins },
    ),
    q(
      db,
      `UPDATE users SET role = 'user'
       WHERE role = 'admin' AND id NOT IN (SELECT value FROM json_each(:admins))`,
      { admins },
    ),
    setBlocks("1 = 1"),

    // A lineage deleted later may still have been a request at that moment.
    q(db, "DELETE FROM requests WHERE lineage_id IN (SELECT value FROM json_each(:lineages))", {
      lineages,
    }),
    q(db, "DELETE FROM lineages WHERE id IN (SELECT value FROM json_each(:lineages))", {
      lineages,
    }),
    q(db, "DELETE FROM users WHERE id IN (SELECT value FROM json_each(:users))", { users }),
    // Free now, if an earlier account of the same person had it.
    attachIdentities(db, administrators),
    // Deleting a person began their 12 months today. The copy has the real day,
    // later than the restored one if they came back and left again.
    q(
      db,
      `UPDATE blocks SET updated_at = c.updated_at
       FROM (SELECT json_extract(value, '$.provider') AS provider,
           json_extract(value, '$.subject_hash') AS subject_hash,
           json_extract(value, '$.updated_at') AS updated_at FROM json_each(:copy)) c
       WHERE blocks.provider = c.provider AND blocks.subject_hash = c.subject_hash`,
      { copy: JSON.stringify(input.blocks ?? []) },
    ),

    q(
      db,
      `UPDATE results SET state = n.state FROM (${RESULTS}) n
       WHERE results.id = n.id AND results.state <> n.state`,
      { results },
    ),
    q(
      db,
      `UPDATE item_blocks SET lifted_at = n.lifted_at FROM (${ITEMS}) n
       WHERE item_blocks.item_key = n.item_key AND item_blocks.scope = n.scope
         AND item_blocks.ref = n.ref AND n.lifted_at IS NOT NULL AND item_blocks.lifted_at IS NULL`,
      { items },
    ),
    // A new row, not the old one un-lifted: a quote is stopped in results
    // built before the row's number, and some were built while it was lifted.
    q(
      db,
      `INSERT INTO item_blocks (item_key, scope, ref, created_at)
       SELECT n.item_key, n.scope, n.ref, unixepoch() FROM (${ITEMS}) n
       WHERE n.lifted_at IS NULL AND NOT EXISTS (SELECT 1 FROM item_blocks b
         WHERE b.item_key = n.item_key AND b.scope = n.scope AND b.ref = n.ref
           AND b.lifted_at IS NULL)`,
      { items },
    ),
    q(
      db,
      `UPDATE settings SET accepting = :accepting, month_cap = :monthCap,
         default_user_limit = :userLimit`,
      settings,
    ),

    q(
      db,
      `SELECT
         (SELECT count(*) FROM users WHERE id IN (SELECT value FROM json_each(:users)))
           AS peopleBack,
         (SELECT count(*) FROM lineages WHERE id IN (SELECT value FROM json_each(:lineages)))
           + (SELECT count(*) FROM requests
              WHERE lineage_id IN (SELECT value FROM json_each(:lineages))) AS lineagesBack,
         (SELECT count(*) FROM json_each(:admins) a WHERE NOT EXISTS (
            SELECT 1 FROM users WHERE id = a.value AND role = 'admin')) AS administratorsMissing,
         (SELECT count(*) FROM users WHERE role = 'admin'
            AND id NOT IN (SELECT value FROM json_each(:admins))) AS administratorsExtra,
         (SELECT count(*) FROM json_each(:admins) a WHERE NOT EXISTS (
            SELECT 1 FROM identities WHERE user_id = a.value)) AS signInMissing,
         (SELECT count(*) FROM (${BLOCKS}) n LEFT JOIN blocks b
            ON b.provider = n.provider AND b.subject_hash = n.subject_hash
          WHERE b.suspended_at IS NOT n.suspended_at OR b.month_limit IS NOT n.month_limit)
           AS blocksWrong,
         (SELECT count(*) FROM (${RESULTS}) n JOIN results r ON r.id = n.id
          WHERE r.state <> n.state) AS resultsWrong,
         (SELECT count(*) FROM (${ITEMS}) n WHERE (n.lifted_at IS NULL) <> EXISTS (
            SELECT 1 FROM item_blocks b WHERE b.item_key = n.item_key AND b.scope = n.scope
              AND b.ref = n.ref AND b.lifted_at IS NULL)) AS itemsWrong,
         (SELECT count(*) <> 1 FROM settings WHERE accepting = :accepting
            AND month_cap = :monthCap AND default_user_limit = :userLimit) AS settingsWrong,
         ${CREDENTIALS.map((t) => `(SELECT count(*) FROM ${t})`).join(" + ")} AS credentialsLeft`,
      { users, lineages, admins, blocks, results, items, ...settings },
    ),
  ]);
  return done.at(-1)?.[0] as unknown as ReplayCheck;
}

/** A row of `charges`, as copied before the restore. */
export interface ChargeCopy {
  id: string;
  provider: string;
  subject_hash: string;
  key_version: number;
  month: string;
  kind: string;
  state: string;
  created_at: number;
  updated_at: number;
}

/**
 * Makes the counts what the copy says. First the rows that are there, then the
 * missing ones: the table refuses an upsert, because its guard against REPLACE
 * sees only an INSERT with a number that is taken.
 *
 * Use a copy newer than the restored moment, and do not run it after
 * reopening: the table refuses only to take back a released count.
 */
export async function restoreCharges(db: Db, copy: readonly ChargeCopy[]): Promise<void> {
  await needHashKeys(
    db,
    copy.map((c) => c.key_version),
  );
  const values = { copy: JSON.stringify(copy) };
  await batch(db, [
    q(
      db,
      `UPDATE charges SET subject_hash = c.subject_hash, key_version = c.key_version,
         state = c.state, created_at = c.created_at, updated_at = c.updated_at
       FROM (${CHARGES}) c WHERE charges.id = c.id`,
      values,
    ),
    q(
      db,
      `INSERT INTO charges (${CHARGE_COLUMNS.join(", ")})
       SELECT ${CHARGE_COLUMNS.map((c) => `c.${c}`).join(", ")} FROM (${CHARGES}) c
       WHERE NOT EXISTS (SELECT 1 FROM charges WHERE id = c.id)`,
      values,
    ),
  ]);
}

/** A JSON list of objects as a table with these columns. */
const table = (name: string, columns: readonly string[]) =>
  `SELECT ${columns.map((c) => `json_extract(value, '$.${c}') AS ${c}`).join(", ")} FROM json_each(:${name})`;
const BLOCKS = table("blocks", [
  "provider",
  "subject_hash",
  "key_version",
  "suspended_at",
  "month_limit",
  "day",
]);
const RESULTS = table("results", ["id", "state"]);
const ITEMS = table("items", ["item_key", "scope", "ref", "lifted_at"]);
const CHARGE_COLUMNS = [
  "id",
  "provider",
  "subject_hash",
  "key_version",
  "month",
  "kind",
  "state",
  "created_at",
  "updated_at",
];
const CHARGES = table("copy", CHARGE_COLUMNS);
