import {
  createAccount,
  createRequest,
  type Db,
  finishBuild,
  type Keyring,
  type NewResult,
  openKeyring,
  resolveSubject,
  startBuild,
} from "../../src/index.js";
import { registerHashKey } from "../../src/operator/hash-keys.js";
import { freshDb, sql } from "./db.js";

// Made-up values only. Nothing here is anybody's.
export const KEY_1 = "test-only-hash-key-number-one-0001";
export const KEY_2 = "test-only-hash-key-number-two-0002";
/** The triggers read the database's clock, so the tests stay near it. */
export const NOW = Math.floor(Date.now() / 1000);
export const MONTH = new Date(NOW * 1000).toISOString().slice(0, 7);

export interface World {
  db: Db;
  ring: Keyring;
}

export async function newWorld(last?: string): Promise<World> {
  const db = await freshDb(last);
  await registerHashKey(db, 1, KEY_1, NOW);
  await sql(db, "UPDATE settings SET accepting = 1");
  return { db, ring: await openKeyring(db, new Map([[1, KEY_1]])) };
}

export interface Person {
  id: string;
  accountNo: string;
  hash: string;
}

/** Signs a made-up subject up, as the sign-in callback and /welcome/ would. */
export async function join({ db, ring }: World, sub: string, now = NOW): Promise<Person> {
  const { subject } = await resolveSubject(db, ring, "google", sub);
  const made = await createAccount(db, { subject, displayName: "", noticeVersion: 1, now });
  if (made.status !== "created") throw new Error(`account: ${made.status}`);
  return { id: made.userId, accountNo: made.accountNo, hash: subject.hash };
}

export async function joinAdmin(world: World, sub: string): Promise<Person> {
  const person = await join(world, sub);
  await sql(world.db, "UPDATE users SET role = 'admin' WHERE id = ?", person.id);
  return person;
}

export const ask = (db: Db, userId: string, themeKey: string, more: object = {}) =>
  createRequest(db, {
    userId,
    themeKey,
    title: themeKey.replaceAll("-", " "),
    now: NOW,
    ...more,
  });

/** Asks and expects a yes. */
export async function asked(db: Db, userId: string, themeKey: string, more: object = {}) {
  const made = await ask(db, userId, themeKey, more);
  if (made.status !== "created") throw new Error(`request: ${made.reason}`);
  return made.requestId;
}

export function resultFor(themeKey: string, id: string, more: Partial<NewResult> = {}): NewResult {
  return {
    id,
    themeKey,
    theme: `Canonical ${themeKey}`,
    stage: "quick",
    rulesVersion: "r1",
    manifestKey: `results/${id}/manifest.json`,
    manifestSha: "0".repeat(64),
    papers: 20,
    builtAt: NOW + 200,
    blocksSeen: 0,
    items: [`paper:${id}-1`, `paper:${id}-2`, "author:A1"],
    ...more,
  };
}

/** The whole way: ask, start, finish. Returns the lineage's ID. */
export async function built(
  db: Db,
  userId: string,
  themeKey: string,
  resultId: string,
  more: object = {},
): Promise<string> {
  const requestId = await asked(db, userId, themeKey, more);
  // Never made from the request's number: it stays in `charges` with the hash.
  const buildId = crypto.randomUUID();
  await startBuild(db, { requestId, buildId, now: NOW });
  const outcome = await finishBuild(db, {
    buildId,
    result: resultFor(themeKey, resultId),
    now: NOW + 210,
  });
  if (outcome !== "stored") throw new Error(`build: ${outcome}`);
  const found = await sql<{ id: string }>(
    db,
    "SELECT id FROM lineages WHERE user_id = ? AND result_id = ?",
    userId,
    resultId,
  );
  return found[0]?.id as string;
}

export const chargeStates = async (db: Db): Promise<string[]> =>
  (await sql<{ state: string }>(db, "SELECT state FROM charges ORDER BY state")).map(
    (c) => c.state,
  );

export async function count(db: Db, table: string): Promise<number> {
  return Number((await sql<{ n: number }>(db, `SELECT count(*) AS n FROM ${table}`))[0]?.n);
}
