// #1013 (design 57 D-57-20 on prod, D-57-29; before stage 4): the prod
// cursor moves only with the job's proof, and prod `done(unchanged)` is the
// Worker's internal op only.
//  1. Every prod flip (in the job, the out-of-lease repair — both go through
//     `applyFlip` → `advanceCursor`) moves the cursor only when the version's
//     `cursor_from` equals the DO's prod cursor. No / a stale proof: the flip
//     stands, the cursor stays, `prod_cursor_not_advanced`.
//  2. The public `done` refuses prod `unchanged` (409 `unchanged_internal_only`);
//     `done_internal` requires the proof (400 `cursor_from_required`) for the
//     cursor stored now (409 `cursor_moved`, nothing written: the job retries).
//  3. Seeding (D-57-29): the first prod cursor comes only from a flip whose
//     version proved "no cursor yet" (`cursor_from: null`) — never from an
//     `unchanged` on an empty channel (409 `unchanged_without_pointer`).
//  4. `register_version_internal` on prod: a stale proof is 409 `cursor_moved`
//     (no row), and the retry from a fresh claim registers.
// Prod stays closed: STAGE3_CHANNELS = shadow, the #1054 provenance rule.

import { describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import {
  Publisher,
  type PublisherBackend,
  STAGE3_CHANNELS,
} from "../../src/durable/publisher-object.js";
import {
  applyRepair,
  claim,
  done,
  donePublic,
  emptyPublisherState,
  enqueue,
  flip,
  ledgerCreated,
  PUBLISHER_LIMITS,
  type PublisherState,
  prepareCommit,
  type RuleContext,
  refUpdated,
  registerVersion,
  registerVersionInternal,
} from "../../src/publisher/rules.js";
import type { Env } from "../../src/types.js";
import { GATE_FILES, GATE_TREE, memoryState, passedGate, prodFresh } from "./harness.js";

const T0 = Date.UTC(2026, 11, 27);
const SHA = (c: string) => c.repeat(40);
const OK = { ok: true, reasons: [], files_sha256: GATE_FILES };
const OLD = SHA("1"); // an older develop commit
const NEW = SHA("2"); // the prod cursor the DO holds
const LATER = SHA("3"); // a descendant of NEW (the T a job builds from)
const X = SHA("c"); // the Publisher commit on develop (parent LATER)
const vid = (n: number) => `v-20261227T000000Z-${n.toString(16).padStart(6, "0")}`;
const mkey = (n: number) => `releases/prod/20261227T000000Z-${vid(n)}.json`;

function ctxAt(now: number): RuleContext {
  let n = 0;
  return {
    now,
    newId: () => {
      n += 1;
      return `id${n}`;
    },
    channels: ["shadow", "prod"],
  };
}

/** A claimed prod ingest job with the DO's prod cursor at `cursor`. */
function claimed(cursor: string | null, s: PublisherState = emptyPublisherState()) {
  if (cursor !== null) s.cursor.prod = cursor;
  const c = ctxAt(T0);
  enqueue(s, c, { kind: "ingest", channel: "prod" });
  const cl = claim(s, c).body;
  return {
    s,
    c,
    lease: cl.lease_id as string,
    epoch: cl.epoch as number,
    claimCursor: cl.cursor as string | null,
  };
}
type Job = ReturnType<typeof claimed>;

/** A flipped prod version row (what a pointer must name before a first cursor is accepted). */
function servedVersion(baseTip: string, state = "flipped"): PublisherState["versions"][string] {
  return {
    version_id: vid(9),
    channel: "prod",
    kind: "ingest",
    state,
    base_tip: baseTip,
    data_commit: baseTip,
    publisher_commit: null,
  } as unknown as PublisherState["versions"][string];
}

const notAdvanced = (s: PublisherState) =>
  s.alerts.filter((a) => a.kind === "prod_cursor_not_advanced");

const reg = (j: Job, tip: string, willCommit: boolean, proof: Record<string, unknown>) => ({
  version_id: vid(1),
  base_tip: tip,
  will_commit: willCommit,
  gate: passedGate(tip, "ingest"),
  ...prodFresh(j.s, tip), // D-57-23: prod's freshness proof (separate field)
  ...proof,
});

/** register (no commit: the cursor target is T) → prepare → flip. */
function noCommitFlip(j: Job, tip: string, proof: Record<string, unknown>, between?: () => void) {
  const r = registerVersion(j.s, j.c, j.lease, reg(j, tip, false, proof));
  if (r.status !== 200) return r;
  expect(
    prepareCommit(j.s, j.c, j.lease, { version_id: vid(1), manifest_key: mkey(1) }, OK).status,
  ).toBe(200);
  between?.();
  return flip(j.s, j.c, j.lease, { version_id: vid(1), expected_epoch: j.epoch });
}

/** register → ledger (X, parent T) → prepare → ref updated: the job may die here. */
function committed(j: Job, tip: string, proof: Record<string, unknown>) {
  expect(registerVersion(j.s, j.c, j.lease, reg(j, tip, true, proof)).status).toBe(200);
  expect(
    ledgerCreated(j.s, j.c, j.lease, {
      version_id: vid(1),
      commit_sha: X,
      parent_shas: [tip],
      commit_tree: GATE_TREE,
    }).status,
  ).toBe(200);
  expect(
    prepareCommit(j.s, j.c, j.lease, { version_id: vid(1), manifest_key: mkey(1) }, OK).status,
  ).toBe(200);
  expect(refUpdated(j.s, j.c, j.lease, { version_id: vid(1) }).status).toBe(200);
}

describe("#1013 1: a prod flip moves the cursor only with a proof for the stored cursor", () => {
  it("counterexample (fails before #1013): no proof → the flip stands, the cursor stays", () => {
    const j = claimed(NEW);
    expect(noCommitFlip(j, OLD, {}).status).toBe(200);
    expect(j.s.versions[vid(1)]!.state).toBe("flipped");
    expect(j.s.cursor.prod).toBe(NEW); // was: OLD (the cursor went back)
    expect(notAdvanced(j.s)).toHaveLength(1);
  });

  it("the proven forward move NEW → T (no commit) and NEW → X (commit, parent T)", () => {
    const a = claimed(NEW);
    expect(noCommitFlip(a, LATER, { cursor_from: NEW }).status).toBe(200);
    expect(a.s.cursor.prod).toBe(LATER);
    expect(notAdvanced(a.s)).toEqual([]);
    const b = claimed(NEW);
    committed(b, LATER, { cursor_from: NEW });
    expect(flip(b.s, b.c, b.lease, { version_id: vid(1), expected_epoch: b.epoch }).status).toBe(
      200,
    );
    expect(b.s.cursor.prod).toBe(X);
  });

  it("stale proof at register → 409 cursor_moved, no row; retry from a fresh claim registers", () => {
    const j = claimed(NEW);
    expect(noCommitFlip(j, LATER, { cursor_from: OLD })).toMatchObject({
      status: 409,
      body: { error: "cursor_moved", cursor: NEW },
    });
    expect(j.s.versions[vid(1)]).toBeUndefined();
    // null claims "no cursor yet": refused while the DO has one
    const k = claimed(NEW);
    expect(noCommitFlip(k, LATER, { cursor_from: null })).toMatchObject({
      status: 409,
      body: { error: "cursor_moved" },
    });
    // the forward path: the job ends `retry` (public op), claims again, proves from the new cursor
    expect(done(j.s, j.c, j.lease, { outcome: "retry" }).status).toBe(200);
    const again = claim(j.s, j.c).body;
    expect(again.cursor).toBe(NEW);
    const j2: Job = {
      ...j,
      lease: again.lease_id as string,
      epoch: again.epoch as number,
      claimCursor: again.cursor as string,
    };
    expect(noCommitFlip(j2, LATER, { cursor_from: j2.claimCursor }).status).toBe(200);
    expect(j2.s.cursor.prod).toBe(LATER);
  });

  it("missing proof on the internal op → 400 cursor_from_required, no row", () => {
    const j = claimed(NEW);
    const body = reg(j, LATER, false, {});
    expect(registerVersionInternal(j.s, j.c, j.lease, body)).toMatchObject({
      status: 400,
      body: { error: "cursor_from_required" },
    });
    expect(Object.keys(j.s.versions)).toHaveLength(0);
    expect(registerVersionInternal(j.s, j.c, j.lease, { ...body, cursor_from: NEW }).status).toBe(
      200,
    );
  });

  it("the cursor moved between register and flip: the flip goes on, the cursor stays", () => {
    const j = claimed(NEW);
    const r = noCommitFlip(j, LATER, { cursor_from: NEW }, () => {
      j.s.cursor.prod = OLD; // another path moved it meanwhile
    });
    expect(r.status).toBe(200);
    expect(j.s.cursor.prod).toBe(OLD);
    expect(notAdvanced(j.s)).toHaveLength(1);
  });

  it("seeding (D-57-29): proof null on an unset prod cursor — the first flip seeds it", () => {
    const j = claimed(null);
    expect(noCommitFlip(j, LATER, { cursor_from: null }).status).toBe(200);
    expect(j.s.cursor.prod).toBe(LATER);
  });
});

describe("#1013 1: the out-of-lease repair flip takes the same rule (crash between ref and flip)", () => {
  const later = (j: Job) => ({ ...j.c, now: T0 + PUBLISHER_LIMITS.repairGraceMs + 60_000 });

  it("the job died after the ref update: the repair flips and moves the cursor with the stored proof", () => {
    const j = claimed(NEW);
    committed(j, LATER, { cursor_from: NEW });
    const r = applyRepair(j.s, later(j), vid(1), OK);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(j.s.versions[vid(1)]!.state).toBe("flipped");
    expect(j.s.cursor.prod).toBe(X);
    expect(notAdvanced(j.s)).toEqual([]);
  });

  it("a stale proof at repair: the version still flips (bytes are on develop), the cursor stays + alert", () => {
    const j = claimed(NEW);
    committed(j, LATER, { cursor_from: NEW });
    j.s.cursor.prod = OLD;
    const r = applyRepair(j.s, later(j), vid(1), OK);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(j.s.versions[vid(1)]!.state).toBe("flipped");
    expect(j.s.cursor.prod).toBe(OLD);
    expect(notAdvanced(j.s)).toHaveLength(1);
  });
});

describe("#1013 2: prod done(unchanged) is internal-only and needs the proof", () => {
  it("counterexample (fails before #1013): the public done cannot move the prod cursor", () => {
    const j = claimed(NEW);
    expect(donePublic(j.s, j.c, j.lease, { outcome: "unchanged", tip: OLD })).toMatchObject({
      status: 409,
      body: { error: "unchanged_internal_only" },
    });
    expect(j.s.cursor.prod).toBe(NEW);
    expect(Object.values(j.s.queue)[0]!.state).toBe("leased"); // nothing written
    // retry / failed stay public: the item is never stranded by the refusal
    expect(donePublic(j.s, j.c, j.lease, { outcome: "retry" }).status).toBe(200);
    expect(Object.values(j.s.queue)[0]!.state).toBe("pending");
  });

  it("the internal op: missing proof 400, stale proof 409 (nothing written), the right proof moves it", () => {
    const j = claimed(NEW);
    expect(done(j.s, j.c, j.lease, { outcome: "unchanged", tip: LATER })).toMatchObject({
      status: 400,
      body: { error: "cursor_from_required" },
    });
    expect(
      done(j.s, j.c, j.lease, { outcome: "unchanged", tip: LATER, cursor_from: OLD }),
    ).toMatchObject({ status: 409, body: { error: "cursor_moved", cursor: NEW } });
    expect(j.s.cursor.prod).toBe(NEW);
    expect(Object.values(j.s.queue)[0]!.state).toBe("leased");
    expect(
      done(j.s, j.c, j.lease, { outcome: "unchanged", tip: LATER, cursor_from: NEW }),
    ).toMatchObject({ status: 200, body: { cursor: LATER } });
    expect(j.s.cursor.prod).toBe(LATER);
    // idempotent: the same call again (a lost answer) is a stale lease; the cursor does not move again
    expect(
      done(j.s, j.c, j.lease, { outcome: "unchanged", tip: OLD, cursor_from: LATER }),
    ).toMatchObject({ status: 409, body: { error: "stale_lease" } });
    expect(j.s.cursor.prod).toBe(LATER);
  });

  it("stale proof → the job retries from a fresh claim and ends unchanged with the new cursor", () => {
    const j = claimed(NEW);
    j.s.cursor.prod = OLD; // moved after the claim
    expect(
      done(j.s, j.c, j.lease, { outcome: "unchanged", tip: LATER, cursor_from: NEW }).status,
    ).toBe(409);
    expect(done(j.s, j.c, j.lease, { outcome: "retry" }).status).toBe(200);
    const again = claim(j.s, j.c).body;
    expect(
      done(j.s, j.c, again.lease_id, {
        outcome: "unchanged",
        tip: LATER,
        cursor_from: again.cursor as string,
      }).status,
    ).toBe(200);
    expect(j.s.cursor.prod).toBe(LATER);
  });

  it("seeding (D-57-29): no unchanged on an empty prod channel; with a pointer, null proves an unset cursor", () => {
    const j = claimed(null);
    expect(
      done(j.s, j.c, j.lease, { outcome: "unchanged", tip: LATER, cursor_from: null }),
    ).toMatchObject({ status: 409, body: { error: "unchanged_without_pointer" } });
    expect(j.s.cursor.prod ?? null).toBeNull();
    // a pointer version whose flip left no cursor (e.g. a handback): the internal op seeds it
    // (#1018: the pointer version must be flipped and the proof comes with a freshness proof)
    j.s.versions[vid(9)] = servedVersion(OLD);
    j.s.pointer.prod = { version_id: vid(9), epoch: 1 };
    expect(
      done(j.s, j.c, j.lease, {
        outcome: "unchanged",
        tip: LATER,
        cursor_from: null,
        ...prodFresh(j.s, LATER),
      }).status,
    ).toBe(200);
    expect(j.s.cursor.prod).toBe(LATER);
  });

  it("shadow is unchanged: the public done(unchanged) without proof still ends the job", () => {
    const s = emptyPublisherState();
    s.cursor.shadow = NEW;
    const c = ctxAt(T0);
    enqueue(s, c, { kind: "ingest", channel: "shadow" });
    const lease = claim(s, c).body.lease_id;
    expect(donePublic(s, c, lease, { outcome: "unchanged", tip: NEW }).status).toBe(200);
  });
});

describe("#1013: through the DO and the route (prod opened by injection only)", () => {
  const TOKEN = "publisher-test-token-0123456789";
  function setup(channels?: readonly ("shadow" | "prod")[]) {
    const { state } = memoryState();
    const publisher = new Publisher(
      state,
      {},
      { now: () => T0, ...(channels ? { channels } : {}) },
    );
    const backend: PublisherBackend = (op, body) =>
      publisher.fetch(
        new Request(`https://publisher.internal/${op}`, {
          method: op === "state" ? "GET" : "POST",
          headers: { "content-type": "application/json" },
          ...(op === "state" ? {} : { body: JSON.stringify(body) }),
        }),
      );
    const app = createApp({
      fetch: async () => {
        throw new Error("no upstream fetch");
      },
      quota: () => {
        throw new Error("quota unused");
      },
      publisher: () => backend,
    });
    const env = {
      GH_OWNER: "o",
      GH_REPO: "r",
      GH_WORKFLOW_FILE: "theme-on-demand.yml",
      GH_REF: "develop",
      DISPATCH_MODE: "live",
      CONFIG_KV: { get: async () => null },
      PUBLISHER_ENABLED: "1",
      PUBLISHER_TOKEN: TOKEN,
    } as unknown as Env;
    const bearer = async (op: string, body: unknown = {}) => {
      const r = await app.request(
        `/api/publisher/${op}`,
        {
          method: op === "state" ? "GET" : "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
          ...(op === "state" ? {} : { body: JSON.stringify(body) }),
        },
        env,
      );
      return {
        status: r.status,
        body: (await r.json().catch(() => ({}))) as Record<string, unknown>,
      };
    };
    const internal = async (op: string, body: unknown) => {
      const r = await backend(op as never, body);
      return { status: r.status, body: (await r.json()) as Record<string, unknown> };
    };
    return { bearer, internal };
  }

  it("prod stays closed in this PR: shadow-only channels (the #1054 provenance rule replaced the tripwire)", async () => {
    expect(STAGE3_CHANNELS).toEqual(["shadow"]);
    // #1054: the tripwire constant is gone; the provenance rule refuses below.
    const { bearer } = setup();
    expect((await bearer("enqueue", { kind: "ingest", channel: "prod" })).status).not.toBe(200);
  });

  it("the bearer's done(unchanged) on prod is 409; the internal op answers by the rule", async () => {
    const { bearer, internal } = setup(["shadow", "prod"]);
    expect((await bearer("enqueue", { kind: "ingest", channel: "prod" })).status).toBe(200);
    const c = await bearer("claim");
    const lease = c.body.lease_id;
    expect(
      await bearer("done", { lease_id: lease, outcome: "unchanged", tip: LATER }),
    ).toMatchObject({ status: 409, body: { error: "unchanged_internal_only" } });
    expect(
      await bearer("done", {
        lease_id: lease,
        outcome: "unchanged",
        tip: LATER,
        cursor_from: null,
      }),
    ).toMatchObject({ status: 400, body: { error: "internal_proof_field" } });
    // the internal op: an empty prod channel is never seeded by `unchanged`
    expect(
      await internal("done_internal", {
        lease_id: lease,
        outcome: "unchanged",
        tip: LATER,
        cursor_from: null,
      }),
    ).toMatchObject({ status: 409, body: { error: "unchanged_without_pointer" } });
    const st = await bearer("state");
    expect((st.body.cursor as Record<string, unknown> | undefined)?.prod ?? null).toBeNull();
    expect((await bearer("done", { lease_id: lease, outcome: "retry" })).status).toBe(200);
  });
});
