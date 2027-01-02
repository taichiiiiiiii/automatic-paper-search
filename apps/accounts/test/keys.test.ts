import { describe, expect, it } from "vitest";
import {
  createAccount,
  createFlow,
  createSession,
  deleteAccount,
  type FlowBinding,
  findSession,
  finishBuild,
  openKeyring,
  type RelinkWindow,
  relinkAccount,
  resolveSubject,
  signOut,
  startBuild,
  suspendAccount,
  touchSession,
  useFlow,
} from "../src/index.js";
import { registerHashKey, retireHashKey } from "../src/operator/hash-keys.js";
import { dump, sql, useDatabases } from "./support/db.js";
import {
  ask,
  asked,
  built,
  count,
  join,
  joinAdmin,
  KEY_1,
  KEY_2,
  NOW,
  newWorld,
  resultFor,
  type World,
} from "./support/world.js";

useDatabases();

const DAY = 86_400;
const BOTH = new Map([
  [1, KEY_1],
  [2, KEY_2],
]);

async function rotate({ db }: World): Promise<World> {
  await registerHashKey(db, 2, KEY_2, NOW);
  return { db, ring: await openKeyring(db, BOTH) };
}

describe("hash key versions", () => {
  it("a wrong, missing or unregistered key stops sign-in and sign-up", async () => {
    const world = await newWorld();
    const { db } = world;
    await expect(openKeyring(db, new Map([[1, KEY_2]]))).rejects.toThrow(/check value/);
    await expect(openKeyring(db, new Map())).rejects.toThrow(/missing/);
    await registerHashKey(db, 2, KEY_2, NOW);
    await expect(openKeyring(db, new Map([[2, KEY_2]]))).rejects.toThrow(/1 is missing/);
    await expect(openKeyring(db, new Map([[1, KEY_1]]))).rejects.toThrow(/2 is missing/);
    await expect(openKeyring(db, new Map([[1, KEY_1]]), [2])).rejects.toThrow(/newest/);
    expect((await openKeyring(db, new Map([[2, KEY_2]]), [1])).current).toBe(2);
    await sql(db, "DELETE FROM hash_keys");
    await expect(openKeyring(db, BOTH)).rejects.toThrow(/no hash key/);
    expect(await count(db, "users")).toBe(0);
  });

  it("the stored values contain neither the key nor the subject", async () => {
    const world = await newWorld();
    const a = await join(world, "sub-visible-1234");
    const all = JSON.stringify([
      await sql(world.db, "SELECT * FROM hash_keys"),
      await sql(world.db, "SELECT * FROM identities"),
    ]);
    expect(all).not.toContain("sub-visible-1234");
    expect(all).not.toContain(KEY_1);
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("versions go up one at a time", async () => {
    const { db } = await newWorld();
    await expect(registerHashKey(db, 1, KEY_2, NOW)).rejects.toThrow();
    await expect(registerHashKey(db, 3, KEY_2, NOW)).rejects.toThrow();
    await expect(registerHashKey(db, 2, "short", NOW)).rejects.toThrow();
  });

  it("the same secret is not registered as another version", async () => {
    const { db } = await newWorld();
    await expect(registerHashKey(db, 2, KEY_1, NOW)).rejects.toThrow(/new secret/);
    expect(await count(db, "hash_keys")).toBe(1);
    await registerHashKey(db, 2, KEY_2, NOW);
  });

  it("the next sign-in moves the person, the count and the limit to the new version", async () => {
    const world = await newWorld();
    const a = await join(world, "sub-a");
    for (const i of [1, 2, 3]) await built(world.db, a.id, `t-${i}`, `res-${i}`);
    await sql(world.db, "INSERT INTO blocks VALUES ('google', ?, 1, NULL, 3, 1)", a.hash);
    const next = await rotate(world);
    expect(await retireHashKey(next.db, 1)).toBe(false);
    const { userId, subject } = await resolveSubject(next.db, next.ring, "google", "sub-a");
    expect(userId).toBe(a.id);
    expect(subject.hash).not.toBe(a.hash);
    for (const t of ["identities", "charges", "blocks"]) {
      expect(await sql(next.db, `SELECT DISTINCT subject_hash, key_version FROM ${t}`), t).toEqual([
        { subject_hash: subject.hash, key_version: 2 },
      ]);
    }
    expect(await ask(next.db, a.id, "fourth")).toMatchObject({ reason: "user_month_limit" });
    expect(await resolveSubject(next.db, next.ring, "google", "sub-a")).toEqual({
      userId,
      subject,
    });
    expect(await retireHashKey(next.db, 1)).toBe(true);
    expect(await retireHashKey(next.db, 2)).toBe(false);
  });

  it("a new version that is being built keeps its lineage across a key change", async () => {
    const world = await newWorld();
    const a = await join(world, "sub-a");
    const lineageId = await built(world.db, a.id, "one", "res-1");
    const requestId = await asked(world.db, a.id, "one", { rebuild: true });
    await startBuild(world.db, { requestId, buildId: "b", now: NOW });
    const { db, ring } = await rotate(world);
    expect((await resolveSubject(db, ring, "google", "sub-a")).userId).toBe(a.id);
    const result = resultFor("one", "res-2");
    expect(await finishBuild(db, { buildId: "b", result, now: NOW })).toBe("stored");
    expect(await sql(db, "SELECT id, user_id, result_id FROM lineages")).toEqual([
      { id: lineageId, user_id: a.id, result_id: "res-2" },
    ]);
    expect(await sql(db, "SELECT DISTINCT state, key_version FROM charges")).toEqual([
      { state: "spent", key_version: 2 },
    ]);
  });

  it("leaving while suspended does not help, even across a key change", async () => {
    const world = await newWorld();
    const admin = await joinAdmin(world, "sub-admin");
    const a = await join(world, "sub-a");
    await built(world.db, a.id, "one", "res-1");
    await suspendAccount(world.db, {
      actorId: admin.id,
      targetAccountNo: a.accountNo,
      reason: "test",
      now: NOW,
    });
    await deleteAccount(world.db, a.id, NOW);
    const next = await rotate(world);
    const again = await join(next, "sub-a");
    expect(await ask(next.db, again.id, "two")).toMatchObject({ reason: "suspended" });
    expect(await sql(next.db, "SELECT DISTINCT subject_hash FROM charges")).toEqual([
      { subject_hash: again.hash },
    ]);
    // The restore log says the old hash is free and the new one suspended.
    const log = await sql<{ target_id: string; value: string }>(
      next.db,
      "SELECT target_id, value FROM deletions WHERE kind = 'block_set' ORDER BY seq",
    );
    const last = new Map(log.map((l) => [l.target_id, JSON.parse(l.value).suspended_at]));
    expect(last.get(`google:1:${a.hash}`)).toBeNull();
    expect(last.get(`google:2:${again.hash}`)).toBe(NOW);
  });

  it("rows under both hashes: the stricter one wins", async () => {
    const world = await newWorld();
    const old = (await resolveSubject(world.db, world.ring, "google", "sub-a")).subject.hash;
    const next = await rotate(world);
    const fresh = (await resolveSubject(next.db, next.ring, "google", "sub-a")).subject.hash;
    await sql(next.db, "INSERT INTO blocks VALUES ('google', ?, 1, 50, 5, 1)", old);
    await sql(next.db, "INSERT INTO blocks VALUES ('google', ?, 2, NULL, 2, 9)", fresh);
    await resolveSubject(next.db, next.ring, "google", "sub-a");
    expect(await sql(next.db, "SELECT * FROM blocks")).toEqual([
      {
        provider: "google",
        subject_hash: fresh,
        key_version: 2,
        suspended_at: 50,
        month_limit: 2,
        updated_at: 9,
      },
    ]);
  });

  it("a sign-up that straddles a key change starts over", async () => {
    const world = await newWorld();
    const { subject } = await resolveSubject(world.db, world.ring, "google", "sub-a");
    await rotate(world);
    const made = await createAccount(world.db, {
      subject,
      displayName: "x",
      noticeVersion: 1,
      now: NOW,
    });
    expect(made).toEqual({ status: "stale_key" });
    expect(await count(world.db, "users")).toBe(0);
  });

  it("signing up twice at once makes one account", async () => {
    const world = await newWorld();
    const { subject } = await resolveSubject(world.db, world.ring, "google", "sub-a");
    const input = { subject, displayName: "", noticeVersion: 1, now: NOW };
    const made = await Promise.all([1, 2, 3].map(() => createAccount(world.db, input)));
    expect(made.map((m) => m.status).sort()).toEqual(["created", "exists", "exists"]);
    expect([await count(world.db, "users"), await count(world.db, "identities")]).toEqual([1, 1]);
  });
});

/** An account whose hash key was lost, and a window to relink it. */
async function lost() {
  const world = await newWorld();
  const a = await join(world, "sub-a");
  await built(world.db, a.id, "one", "res-1");
  await sql(world.db, "INSERT INTO blocks VALUES ('google', ?, 1, 50, NULL, 1)", a.hash);
  const token = await createSession(world.db, { userId: a.id, now: NOW - 100 });
  await registerHashKey(world.db, 2, KEY_2, NOW);
  const ring = await openKeyring(world.db, new Map([[2, KEY_2]]), [1]);
  const { subject, userId } = await resolveSubject(world.db, ring, "google", "sub-a");
  expect(userId).toBeNull();
  const session = await findSession(world.db, token, NOW);
  const window: RelinkWindow = {
    incidentAt: NOW - 50,
    opensAt: NOW - 10,
    closesAt: NOW + DAY,
    lostVersions: [1],
  };
  return { db: world.db, ring, a, subject, window, sessionHash: session?.sessionHash as string };
}

describe("relinking after a lost key", () => {
  it("moves identity, counts and suspension once, and records it", async () => {
    const { db, ring, a, subject, window, sessionHash } = await lost();
    const input = { sessionHash, subject, window, now: NOW };
    expect(await relinkAccount(db, input)).toBe("relinked");
    expect((await resolveSubject(db, ring, "google", "sub-a")).userId).toBe(a.id);
    for (const t of ["identities", "charges", "blocks"]) {
      expect(await sql(db, `SELECT DISTINCT key_version FROM ${t}`), t).toEqual([
        { key_version: 2 },
      ]);
    }
    expect(await ask(db, a.id, "two")).toMatchObject({ reason: "suspended" });
    expect(await sql(db, "SELECT action, target, result FROM admin_audit")).toEqual([
      { action: "relink", target: a.accountNo, result: "ok" },
    ]);
    const [audit] = await sql<{ at: number }>(db, "SELECT at FROM admin_audit");
    expect(audit?.at).toBeGreaterThanOrEqual(NOW);
    const other = (await resolveSubject(db, ring, "google", "sub-z")).subject;
    expect(await relinkAccount(db, { ...input, subject: other })).toBe("refused");
    // Not even if the key were lost again inside the same window.
    const again = { ...window, lostVersions: [1, 2] };
    expect(await relinkAccount(db, { ...input, subject: other, window: again })).toBe("refused");
    expect((await resolveSubject(db, ring, "google", "sub-a")).userId).toBe(a.id);
  });

  it("is refused when closed, for a later session, a taken subject or an administrator", async () => {
    const { db, ring, a, subject, window, sessionHash } = await lost();
    const input = { sessionHash, subject, window, now: NOW };
    const refused = async (more: object) =>
      expect(await relinkAccount(db, { ...input, ...more })).toBe("refused");
    await refused({ window: null });
    await refused({ now: window.closesAt });
    await refused({ now: window.opensAt - 1 });
    await refused({ window: { ...window, closesAt: window.opensAt + 14 * DAY + 1 } });
    await refused({ window: { ...window, incidentAt: NOW - 100 } });
    await refused({ window: { ...window, lostVersions: [] } });
    await refused({ sessionHash: "0".repeat(64) });
    const other = await join({ db, ring }, "sub-other");
    await refused({ subject: { ...subject, hash: other.hash } });
    await sql(db, "UPDATE users SET role = 'admin' WHERE id = ?", other.id);
    await sql(db, "UPDATE blocks SET suspended_at = NULL");
    await sql(db, "UPDATE users SET role = 'admin' WHERE id = ?", a.id);
    await refused({});
    expect(await count(db, "admin_audit")).toBe(0);
    expect(await sql(db, "SELECT key_version FROM identities WHERE user_id = ?", a.id)).toEqual([
      { key_version: 1 },
    ]);
  });
});

describe("relinking, closer", () => {
  it("leaves the lineage and a request that is being built as they are", async () => {
    const { db, a, subject, window, sessionHash } = await lost();
    await sql(db, "UPDATE blocks SET suspended_at = NULL");
    const requestId = await asked(db, a.id, "one", { rebuild: true });
    await startBuild(db, { requestId, buildId: "b", now: NOW });
    const before = await sql(db, "SELECT id, user_id FROM lineages");
    expect(await relinkAccount(db, { sessionHash, subject, window, now: NOW })).toBe("relinked");
    const result = resultFor("one", "res-2");
    expect(await finishBuild(db, { buildId: "b", result, now: NOW })).toBe("stored");
    expect(await sql(db, "SELECT id, user_id FROM lineages")).toEqual(before);
    expect(await sql(db, "SELECT DISTINCT state, key_version FROM charges")).toEqual([
      { state: "spent", key_version: 2 },
    ]);
  });

  it("is refused for a session that is idle too long to sign in with", async () => {
    const { db, subject, window, sessionHash } = await lost();
    const later = NOW + 40 * DAY;
    const input = {
      sessionHash,
      subject,
      window: { ...window, opensAt: later - DAY, closesAt: later + DAY },
      now: later,
    };
    expect(await relinkAccount(db, input)).toBe("refused");
    expect(await sql(db, "SELECT key_version FROM identities")).toEqual([{ key_version: 1 }]);
  });

  it("is refused for a subject hashed with an older key, and moves nothing", async () => {
    const { db, subject, window, sessionHash } = await lost();
    const before = await dump(db);
    const old = { ...subject, keyVersion: 1 };
    expect(await relinkAccount(db, { sessionHash, subject: old, window, now: NOW })).toBe(
      "refused",
    );
    expect(await dump(db)).toEqual(before);
  });
});

describe("sessions", () => {
  it("the stored value does not sign anybody in, and a signed-out cookie is dead", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const token = await createSession(db, { userId: a.id, now: NOW });
    const stored = (await sql<{ token_hash: string }>(db, "SELECT token_hash FROM sessions"))[0];
    expect(await findSession(db, stored?.token_hash as string, NOW)).toBeNull();
    expect(await findSession(db, token, NOW)).toMatchObject({ userId: a.id, role: "user" });
    await signOut(db, token);
    expect(await findSession(db, token, NOW)).toBeNull();
  });

  it("a sign-in replaces this browser's session and no other", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const phone = await createSession(db, { userId: a.id, now: NOW });
    const old = await createSession(db, { userId: a.id, now: NOW });
    const fresh = await createSession(db, { userId: a.id, previousToken: old, now: NOW });
    const live = await Promise.all([phone, old, fresh].map((t) => findSession(db, t, NOW)));
    expect(live.map((s) => s !== null)).toEqual([true, false, true]);
  });

  it("ends after 30 idle days and after 90 days in any case", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const token = await createSession(db, { userId: a.id, now: NOW });
    expect(await findSession(db, token, NOW + 29 * DAY)).not.toBeNull();
    expect(await findSession(db, token, NOW + 30 * DAY)).toBeNull();
    for (const d of [25, 50, 75, 89]) {
      const session = await findSession(db, token, NOW + d * DAY);
      if (!session) throw new Error(`gone on day ${d}`);
      await touchSession(db, session, NOW + d * DAY);
    }
    expect(await findSession(db, token, NOW + 90 * DAY)).toBeNull();
  });
});

describe("half-finished steps", () => {
  it("work once, in time, and only for exactly what they were made for", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const sessionOf = async () =>
      (await findSession(db, await createSession(db, { userId: a.id, now: NOW }), NOW))
        ?.sessionHash as string;
    const sessionHash = await sessionOf();
    const made: FlowBinding = {
      purpose: "admin_step_up",
      sessionHash,
      operation: "suspend:7K3M-92QD",
      stateHash: "s1",
    };
    const token = await createFlow(db, made, { challenge: "c" }, NOW, 300);
    const wrong: Array<[FlowBinding, number]> = [
      [{ ...made, purpose: "delete" }, NOW],
      [{ ...made, operation: "suspend:AAAA-AAAA" }, NOW],
      [{ ...made, operation: undefined }, NOW],
      [{ ...made, sessionHash: await sessionOf() }, NOW],
      [{ ...made, sessionHash: undefined }, NOW],
      [{ ...made, stateHash: "s2" }, NOW],
      [made, NOW + 300],
    ];
    for (const [binding, now] of wrong) expect(await useFlow(db, token, binding, now)).toBeNull();
    const both = await Promise.all([1, 2].map(() => useFlow(db, token, made, NOW + 299)));
    expect(both.filter((f) => f !== null)).toMatchObject([{ challenge: "c" }]);
    expect(await useFlow(db, token, made, NOW)).toBeNull();
  });

  it("go with their session, and the table wants a session and an operation", async () => {
    const world = await newWorld();
    const { db } = world;
    const a = await join(world, "sub-a");
    const token = await createSession(db, { userId: a.id, now: NOW });
    const sessionHash = (await findSession(db, token, NOW))?.sessionHash;
    await createFlow(db, { purpose: "delete", sessionHash }, {}, NOW);
    await signOut(db, token);
    expect(await count(db, "auth_flows")).toBe(0);
    await expect(createFlow(db, { purpose: "delete" }, {}, NOW)).rejects.toThrow(/CHECK/);
    await expect(createFlow(db, { purpose: "login" }, {}, NOW, 601)).rejects.toThrow(RangeError);
  });
});
