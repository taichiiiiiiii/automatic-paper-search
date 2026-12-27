// #1018 (design 57 D-57-29; the rest of #1016's review, before prod opens):
//  1. The first prod cursor via `done_internal(unchanged, cursor_from: null)`
//     needs a freshness proof (D-57-23) judged by `prodFreshnessProblem`; the
//     public `done` still refuses every proof field.
//  2. The pointer version must exist and be `flipped` before that first cursor
//     (409 `unchanged_pointer_not_flipped`); forward = build + flip, which seeds it.
//  3. A prod flip with no cursor target (no ledger row / parent [0] is not T)
//     never leaves the cursor silently still: one `prod_cursor_not_advanced`
//     per flip (a repeated flip adds none).
// Shadow is unchanged; prod stays closed (STAGE3_CHANNELS, the #1054 provenance rule).

import { describe, expect, it } from "vitest";
import { STAGE3_CHANNELS } from "../../src/durable/publisher-object.js";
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
} from "../../src/publisher/rules.js";
import { GATE_FILES, GATE_TREE, passedGate, prodFresh } from "./harness.js";

const T0 = Date.UTC(2026, 11, 27);
const SHA = (c: string) => c.repeat(40);
const OK = { ok: true, reasons: [], files_sha256: GATE_FILES };
const OLD = SHA("1"); // base_tip of the version the pointer serves
const NEW = SHA("2"); // a prod cursor
const LATER = SHA("3"); // the T a job builds from
const X = SHA("c"); // the Publisher commit (parent LATER)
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

/** A prod state whose pointer names a version row in `state` (null = no row at all). */
function withPointer(state: string | null, kind = "ingest"): PublisherState {
  const s = emptyPublisherState();
  if (state !== null) {
    s.versions[vid(9)] = {
      version_id: vid(9),
      channel: "prod",
      kind,
      state,
      base_tip: OLD,
      data_commit: OLD,
      publisher_commit: null,
    } as unknown as PublisherState["versions"][string];
  }
  s.pointer.prod = { version_id: vid(9), epoch: 1 };
  return s;
}

function claimed(s: PublisherState, cursor: string | null = null) {
  if (cursor !== null) s.cursor.prod = cursor;
  const c = ctxAt(T0);
  enqueue(s, c, { kind: "ingest", channel: "prod" });
  const cl = claim(s, c).body;
  return { s, c, lease: cl.lease_id as string, epoch: cl.epoch as number };
}
type Job = ReturnType<typeof claimed>;

const first = (j: Job, extra: Record<string, unknown>) =>
  done(j.s, j.c, j.lease, { outcome: "unchanged", tip: LATER, cursor_from: null, ...extra });
const queueState = (j: Job) => Object.values(j.s.queue)[0]!.state;
const notAdvanced = (s: PublisherState) =>
  s.alerts.filter((a) => a.kind === "prod_cursor_not_advanced");

describe("#1018 1: the first prod cursor via done_internal(unchanged) needs a freshness proof", () => {
  it("counterexample (fails before #1018): no proof → 409 prod_freshness_required, nothing written", () => {
    const j = claimed(withPointer("flipped"));
    expect(first(j, {})).toMatchObject({ status: 409, body: { error: "prod_freshness_required" } });
    expect(j.s.cursor.prod ?? null).toBeNull(); // was: 200 and the cursor = LATER
    expect(queueState(j)).toBe("leased");
  });

  it("a malformed proof is 400; a stale / far / old one is refused with its reason", () => {
    const j = claimed(withPointer("flipped"));
    const f = prodFresh(j.s, LATER).prod_freshness;
    expect(first(j, { prod_freshness: { ...f, behind_by: -1 } })).toMatchObject({
      status: 400,
      body: { error: "bad_prod_freshness" },
    });
    expect(first(j, { prod_freshness: { ...f, pointer_base: null } })).toMatchObject({
      status: 409,
      body: { error: "pointer_moved", pointer_base: OLD },
    });
    expect(
      first(j, { prod_freshness: { ...f, develop_tip: NEW, behind_by: 51, behind_ms: 1000 } }),
    ).toMatchObject({ status: 409, body: { error: "tip_too_far_behind" } });
    expect(
      first(j, {
        prod_freshness: { ...f, develop_tip: NEW, behind_by: 1, behind_ms: 3 * 60 * 60_000 },
      }),
    ).toMatchObject({ status: 409, body: { error: "tip_too_old" } });
    expect(j.s.cursor.prod ?? null).toBeNull();
    expect(queueState(j)).toBe("leased");
  });

  it("forward path: done(retry) (public), the next claim re-proves, the proof seeds the cursor", () => {
    const j = claimed(withPointer("flipped"));
    expect(first(j, {}).status).toBe(409);
    expect(donePublic(j.s, j.c, j.lease, { outcome: "retry" }).status).toBe(200);
    const again = claim(j.s, j.c).body;
    expect(
      done(j.s, j.c, again.lease_id, {
        outcome: "unchanged",
        tip: LATER,
        cursor_from: null,
        ...prodFresh(j.s, LATER),
      }).status,
    ).toBe(200);
    expect(j.s.cursor.prod).toBe(LATER);
  });

  it("the public done still refuses the proof fields (and prod unchanged)", () => {
    const j = claimed(withPointer("flipped"));
    expect(
      donePublic(j.s, j.c, j.lease, {
        outcome: "unchanged",
        tip: LATER,
        ...prodFresh(j.s, LATER),
      } as never),
    ).toMatchObject({ status: 400, body: { error: "internal_proof_field" } });
    expect(
      donePublic(j.s, j.c, j.lease, { outcome: "unchanged", tip: LATER, cursor_from: null }),
    ).toMatchObject({ status: 400, body: { error: "internal_proof_field" } });
    expect(donePublic(j.s, j.c, j.lease, { outcome: "unchanged", tip: LATER })).toMatchObject({
      status: 409,
      body: { error: "unchanged_internal_only" },
    });
    expect(j.s.cursor.prod ?? null).toBeNull();
  });

  it("a stale cursor proof stays 409 cursor_moved (the freshness check does not hide it)", () => {
    const j = claimed(withPointer("flipped"), NEW);
    expect(first(j, {})).toMatchObject({
      status: 409,
      body: { error: "cursor_moved", cursor: NEW },
    });
  });

  it("shadow is unchanged: a first shadow cursor needs no freshness proof", () => {
    const s = emptyPublisherState();
    const c = ctxAt(T0);
    enqueue(s, c, { kind: "ingest", channel: "shadow" });
    const lease = claim(s, c).body.lease_id;
    expect(done(s, c, lease, { outcome: "unchanged", tip: LATER, cursor_from: null }).status).toBe(
      200,
    );
    expect(s.cursor.shadow).toBe(LATER);
  });
});

describe("#1018 2: the pointer version must be flipped before the first prod cursor", () => {
  for (const [label, state, kind] of [
    ["missing row", null, "ingest"],
    ["built (never flipped)", "built", "ingest"],
    ["handback-first, not flipped", "committed", "handback"],
    ["abandoned", "abandoned", "ingest"],
  ] as const) {
    it(`counterexample (fails before #1018): pointer on a ${label} → 409 unchanged_pointer_not_flipped`, () => {
      const j = claimed(withPointer(state, kind));
      expect(first(j, prodFresh(j.s, LATER))).toMatchObject({
        status: 409,
        body: { error: "unchanged_pointer_not_flipped", pointer_version_id: vid(9), state },
      });
      expect(j.s.cursor.prod ?? null).toBeNull();
      expect(queueState(j)).toBe("leased");
    });
  }

  it("forward path from a handback-first pointer that is not flipped: build + flip seeds the cursor", () => {
    const j = claimed(withPointer("committed", "handback"));
    expect(first(j, prodFresh(j.s, LATER)).status).toBe(409);
    expect(donePublic(j.s, j.c, j.lease, { outcome: "retry" }).status).toBe(200);
    const again = claim(j.s, j.c).body;
    const lease = again.lease_id as string;
    const r = registerVersion(j.s, j.c, lease, {
      version_id: vid(1),
      base_tip: LATER,
      will_commit: false,
      gate: passedGate(LATER, "ingest"),
      cursor_from: null,
      ...prodFresh(j.s, LATER),
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(
      prepareCommit(j.s, j.c, lease, { version_id: vid(1), manifest_key: mkey(1) }, OK).status,
    ).toBe(200);
    const f = flip(j.s, j.c, lease, {
      version_id: vid(1),
      expected_epoch: again.epoch as number,
    });
    expect(f.status, JSON.stringify(f.body)).toBe(200);
    expect(j.s.cursor.prod).toBe(LATER);
    // from here the pointer is flipped: a later first-cursor `unchanged` is no longer refused for it
    expect(j.s.versions[vid(1)]!.state).toBe("flipped");
  });
});

/** register → ledger (X, parent T) → prepare → ref updated: the job may die here. */
function committed(j: Job, from: string | null = NEW) {
  expect(
    registerVersion(j.s, j.c, j.lease, {
      version_id: vid(1),
      base_tip: LATER,
      will_commit: true,
      gate: passedGate(LATER, "ingest"),
      cursor_from: from,
      ...prodFresh(j.s, LATER),
    }).status,
  ).toBe(200);
  expect(
    ledgerCreated(j.s, j.c, j.lease, {
      version_id: vid(1),
      commit_sha: X,
      parent_shas: [LATER],
      commit_tree: GATE_TREE,
    }).status,
  ).toBe(200);
  expect(
    prepareCommit(j.s, j.c, j.lease, { version_id: vid(1), manifest_key: mkey(1) }, OK).status,
  ).toBe(200);
  expect(refUpdated(j.s, j.c, j.lease, { version_id: vid(1) }).status).toBe(200);
}

describe("#1018 3: a prod flip with no cursor target is never silent", () => {
  it("counterexample (fails before #1018): no ledger row → the flip stands, one alert, the cursor stays", () => {
    const j = claimed(emptyPublisherState(), NEW);
    committed(j);
    delete j.s.ledger[X];
    const args = { version_id: vid(1), expected_epoch: j.epoch };
    expect(flip(j.s, j.c, j.lease, args).status).toBe(200);
    expect(j.s.versions[vid(1)]!.state).toBe("flipped");
    expect(j.s.cursor.prod).toBe(NEW);
    expect(notAdvanced(j.s)).toHaveLength(1); // was: none
    expect(notAdvanced(j.s)[0]!.detail).toContain("no ledger row");
    // bounded: the repeated flip (a lost answer) is idempotent and adds nothing
    expect(flip(j.s, j.c, j.lease, args)).toMatchObject({
      status: 200,
      body: { idempotent: true },
    });
    expect(notAdvanced(j.s)).toHaveLength(1);
  });

  it("counterexample (fails before #1018): the ledger parent [0] is not T → one alert", () => {
    const j = claimed(emptyPublisherState(), NEW);
    committed(j);
    j.s.ledger[X]!.parent_shas = [OLD];
    expect(flip(j.s, j.c, j.lease, { version_id: vid(1), expected_epoch: j.epoch }).status).toBe(
      200,
    );
    expect(j.s.cursor.prod).toBe(NEW);
    expect(notAdvanced(j.s)).toHaveLength(1);
    expect(notAdvanced(j.s)[0]!.detail).toContain("not built on");
  });

  it("the out-of-lease repair flip alerts once too", () => {
    const j = claimed(emptyPublisherState(), NEW);
    committed(j);
    // the repair needs the ledger row (a missing one supersedes), so the parent is what differs
    j.s.ledger[X]!.parent_shas = [OLD];
    const later = { ...j.c, now: T0 + PUBLISHER_LIMITS.repairGraceMs + 60_000 };
    const r = applyRepair(j.s, later, vid(1), OK);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(j.s.cursor.prod).toBe(NEW);
    expect(notAdvanced(j.s)).toHaveLength(1);
  });

  it("forward path on an empty cursor: the flipped pointer lets the next ingest seed it", () => {
    const j = claimed(emptyPublisherState());
    committed(j, null);
    delete j.s.ledger[X];
    expect(flip(j.s, j.c, j.lease, { version_id: vid(1), expected_epoch: j.epoch }).status).toBe(
      200,
    );
    expect(j.s.cursor.prod ?? null).toBeNull(); // not silent: the alert says so
    expect(notAdvanced(j.s)).toHaveLength(1);
    expect(done(j.s, j.c, j.lease, { outcome: "done" }).status).toBe(200);
    // the next ingest: the pointer is flipped, so its proof seeds the cursor
    const k = claimed(j.s);
    expect(first(k, prodFresh(k.s, LATER)).status).toBe(200);
    expect(k.s.cursor.prod).toBe(LATER);
  });

  it("with a target the flip moves the cursor and says nothing (no new alert)", () => {
    const j = claimed(emptyPublisherState(), NEW);
    committed(j);
    expect(flip(j.s, j.c, j.lease, { version_id: vid(1), expected_epoch: j.epoch }).status).toBe(
      200,
    );
    expect(j.s.cursor.prod).toBe(X);
    expect(notAdvanced(j.s)).toEqual([]);
  });
});

describe("#1018: prod stays closed", () => {
  it("STAGE3_CHANNELS = shadow (the #1054 provenance rule replaced the tripwire)", () => {
    expect(STAGE3_CHANNELS).toEqual(["shadow"]);
    // #1054: the tripwire constant is gone; the provenance rule refuses below.
  });
});
