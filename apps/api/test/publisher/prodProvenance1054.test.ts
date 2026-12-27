// #1054 (design 57 §19.6 PR-e, D-57-31/32/37): the DO side of the prod
// channel's Container rule, which replaced the `CONTAINER_OUTPUT_PROTECTED`
// tripwire. Off shadow, a Container verdict decides a version only with a
// verify run's provenance (`verify_provenance`, the Worker job's re-read of
// V's and A's DO-written records); without one the answer is the old 409
// `container_verdict_unprotected`. Every check runs at register; the ones
// that do not depend on time also at the flip and the out-of-lease repair.
// The prod channel is opened here by injecting `channels` only: the DO's
// real channels stay STAGE3_CHANNELS (prodClosed1054.test.ts).
// Paths come from SERVED_EXACT_PATHS (this test reads no repo file).

import { SERVED_EXACT_PATHS } from "@paperpilot/core/served-paths";
import { describe, expect, it } from "vitest";
import {
  claim,
  done,
  emptyPublisherState,
  enqueue,
  flip,
  ledgerCreated,
  type PublisherState,
  parseVerifyProvenance,
  prepareCommit,
  type RuleContext,
  refUpdated,
  registerVersion,
  registerVersionInternal,
  registerVersionPublic,
  repairConditions,
  rollback,
  VERIFY_PROVENANCE_SCHEMA,
  VERIFY_REQUEST_MAX_MS,
  type VersionRow,
  verifyProvenanceProblem,
} from "../../src/publisher/rules.js";
import { GATE_FILES, GATE_TREE, passedGate, prodFresh } from "./harness.js";

const T0 = Date.UTC(2026, 11, 28, 3, 0, 0);
const MIN = 60_000;
const SHA = (c: string) => c.repeat(40);
const HEX = (c: string) => c.repeat(64);
const OK = { ok: true, reasons: [], files_sha256: GATE_FILES };
const T = SHA("3"); // the T V gated
const X = SHA("c"); // the Publisher commit on develop (parent T)
const SLUG = "alpha";
const QUALITY = SERVED_EXACT_PATHS[1]!;
const vid = (n: number) => `v-20261228T000000Z-${n.toString(16).padStart(6, "0")}`;
const mkey = (n: number) => `releases/prod/20261228T000000Z-${vid(n)}.json`;

function ctxAt(now: number, channels: RuleContext["channels"] = ["shadow", "prod"]): RuleContext {
  let n = 0;
  return {
    now,
    newId: () => {
      n += 1;
      return `id${n}`;
    },
    channels,
  };
}

/** A valid proof: a candidate A (quick) started 5 min before T0, V's verdict 1 min before. */
function proof(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: VERIFY_PROVENANCE_SCHEMA,
    verify: {
      run: "v-run-1",
      slot: "shadow-1",
      manifest_key: "releases/shadow/20261228T025900Z-v-20261228T025900Z-abcdef.json",
      manifest_sha256: HEX("a"),
      gate_code_record: HEX("b"),
    },
    source: {
      form: "candidate",
      run: "a-run-1",
      slot: "shadow-0",
      manifest_key: "candidates/shadow/20261228T025800Z-c-20261228T025500Z-123456.json",
      manifest_sha256: HEX("c"),
      lane: "quick",
      started_at: T0 - 5 * MIN,
      slug: SLUG,
    },
    base_tip: T,
    files_sha256: GATE_FILES,
    event_time: new Date(T0 - 4 * MIN).toISOString(),
    verdict_at: T0 - MIN,
    shadow_only: [],
    aggregates_match: null,
    removed: 0,
    dropped: 0,
    int8_kernel: "x64-vnni",
    theme_size: { before: { nodes: 10, edges: 20 }, after: { nodes: 12, edges: 20 } },
    ...over,
  };
}
const withSource = (o: Record<string, unknown>) =>
  proof({ source: { ...(proof().source as Record<string, unknown>), ...o } });

/** A claimed prod publish job marked as a Container job (what `enqueue_container` passes). */
function job(opts: { container?: boolean; now?: number; payload?: Record<string, unknown> } = {}) {
  const s = emptyPublisherState();
  const c = ctxAt(opts.now ?? T0);
  const enq = ctxAt(T0 - 5 * MIN);
  const r = enqueue(
    s,
    enq,
    {
      kind: "publish",
      channel: "prod",
      request_id: "req-1",
      payload: { slug: SLUG, event_time: new Date(T0 - 5 * MIN).toISOString(), ...opts.payload },
    },
    { container: opts.container ?? true },
  );
  expect(r.status).toBe(200);
  const cl = claim(s, c).body;
  return { s, c, lease: cl.lease_id as string, epoch: cl.epoch as number };
}
type Job = ReturnType<typeof job>;

/** `p` null = no proof at all. */
function reg(j: Job, extra: Record<string, unknown> = {}, p: unknown = proof()) {
  return registerVersion(j.s, j.c, j.lease, {
    version_id: vid(1),
    base_tip: T,
    will_commit: true,
    themes: [SLUG],
    gate: passedGate(T, "publish"),
    cursor_from: null,
    aggregates_unverified: [],
    ...prodFresh(j.s, T),
    ...(p === null ? {} : { verify_provenance: p }),
    ...extra,
  } as never);
}

describe("#1054: a prod Container publish registers only with a verify run's provenance", () => {
  it("accepts a complete proof (both source forms) and stores it with the row", () => {
    const j = job();
    expect(reg(j)).toMatchObject({ status: 200 });
    const row = j.s.versions[vid(1)]!;
    expect(row.verify_provenance?.source.form).toBe("candidate");
    expect(row.container).toBe(true);
    const k = job();
    // a release source names a releases/ key, never a candidates/ one
    expect(reg(k, {}, withSource({ form: "release" })).status).toBe(400);
    const release = withSource({
      form: "release",
      manifest_key: "releases/shadow/20261228T025800Z-v-20261228T025500Z-123456.json",
    });
    expect(reg(k, {}, { ...release, aggregates_match: true })).toMatchObject({ status: 200 });
  });

  it("CX8 / tripwire: no proof = 409 container_verdict_unprotected, no row (as before #1054)", () => {
    const j = job();
    expect(reg(j, {}, null)).toMatchObject({
      status: 409,
      body: { error: "container_verdict_unprotected" },
    });
    expect(j.s.versions[vid(1)]).toBeUndefined();
  });

  it("CX8: half a proof or a malformed one is 400 bad_verify_provenance (never a pass)", () => {
    const halves: unknown[] = [
      {},
      (() => {
        const p = proof();
        delete p.source;
        return p;
      })(),
      (() => {
        const p = proof();
        delete p.verify;
        return p;
      })(),
      proof({ extra: 1 }),
      proof({ schema: "x" }),
      proof({ base_tip: "nope" }),
      proof({ aggregates_match: "true" }),
      proof({ shadow_only: "s2_readahead_early" }),
      proof({ verdict_at: -1 }),
      proof({ event_time: "yesterday" }),
      proof({ theme_size: { before: null } }),
      withSource({ form: "replay" }),
      withSource({ run: "v-run-1" }), // A is V itself
      withSource({ manifest_key: "releases/shadow/x.json" }),
    ];
    for (const h of halves) {
      const j = job();
      expect(reg(j, {}, h)).toMatchObject({
        status: 400,
        body: { error: "bad_verify_provenance" },
      });
      expect(j.s.versions[vid(1)]).toBeUndefined();
    }
  });

  const refusals: Array<[string, Record<string, unknown>, string]> = [
    [
      "shadow-only feature (#1037 L3)",
      { shadow_only: ["s2_readahead_early"] },
      "verify_shadow_only",
    ],
    ["aggregates_match false", { aggregates_match: false }, "verify_aggregates_mismatch"],
    ["candidate with a match claim", { aggregates_match: true }, "verify_aggregates_unexpected"],
    ["a removal", { removed: 1 }, "verify_removes_files"],
    ["a served file of T dropped", { dropped: 1 }, "verify_removes_files"],
    [
      "a shrinking theme (nodes)",
      { theme_size: { before: { nodes: 10, edges: 20 }, after: { nodes: 9, edges: 25 } } },
      "verify_theme_shrinks",
    ],
    [
      "a shrinking theme (edges)",
      { theme_size: { before: { nodes: 10, edges: 20 }, after: { nodes: 11, edges: 19 } } },
      "verify_theme_shrinks",
    ],
    ["a background A (D-57-37)", withSource({ lane: "background" }), "verify_lane_not_quick"],
    ["another theme than the version's", withSource({ slug: "beta" }), "verify_theme_mismatch"],
    ["another T", { base_tip: SHA("4") }, "verify_tip_mismatch"],
    ["another verdict digest", { files_sha256: HEX("9") }, "verify_files_mismatch"],
    ["A not on x64-vnni", { int8_kernel: "x64-maddubs" }, "verify_source_kernel"],
    [
      "event time before A started",
      { event_time: new Date(T0 - 20 * MIN).toISOString() },
      "verify_event_time_out_of_range",
    ],
    [
      "event time after V's verdict",
      { event_time: new Date(T0 + 5 * MIN).toISOString() },
      "verify_event_time_out_of_range",
    ],
    ["verdict before A started", { verdict_at: T0 - 10 * MIN }, "verify_event_time_out_of_range"],
  ];
  for (const [what, over, code] of refusals) {
    it(`refuses ${what}: 409 ${code}, nothing registered`, () => {
      const j = job();
      expect(reg(j, {}, proof(over))).toMatchObject({ status: 409, body: { error: code } });
      expect(j.s.versions[vid(1)]).toBeUndefined();
    });
  }

  it("a release source: aggregates must have matched (false refused and told; null refused)", () => {
    const release = withSource({
      form: "release",
      manifest_key: "releases/shadow/20261228T025800Z-v-20261228T025500Z-123456.json",
    });
    const j = job();
    expect(reg(j, {}, { ...release, aggregates_match: false })).toMatchObject({
      status: 409,
      body: { error: "verify_aggregates_mismatch" },
    });
    expect(j.s.alerts.map((a) => a.kind)).toContain("verify_aggregates_mismatch");
    expect(reg(j, {}, { ...release, aggregates_match: null })).toMatchObject({
      status: 409,
      body: { error: "verify_aggregates_unknown" },
    });
  });

  it("the request's theme must be A's theme (payload slug)", () => {
    const j = job({ payload: { slug: "beta" } });
    expect(reg(j)).toMatchObject({ status: 409, body: { error: "verify_theme_not_requested" } });
    const k = job({ payload: { slug: undefined } });
    expect(reg(k)).toMatchObject({ status: 409, body: { error: "verify_theme_not_requested" } });
  });

  it("CX10 / D-57-3: a candidate past the request's 30 minutes never publishes, also via a late V'", () => {
    // the register itself is late
    const late = job({ now: T0 - 5 * MIN + VERIFY_REQUEST_MAX_MS + 1 });
    expect(reg(late)).toMatchObject({ status: 409, body: { error: "verify_request_expired" } });
    // a V' whose verdict came after the 30 minutes, registered at once
    const vLate = T0 - 5 * MIN + VERIFY_REQUEST_MAX_MS + 1;
    const j = job({ now: vLate + 1000 });
    expect(reg(j, {}, proof({ verdict_at: vLate }))).toMatchObject({
      status: 409,
      body: { error: "verify_request_expired" },
    });
    // the request accepted earlier than A's start counts from the request
    const k = job();
    k.s.timings["req-1"]!.accepted_at = T0 - 40 * MIN;
    expect(reg(k)).toMatchObject({ status: 409, body: { error: "verify_request_expired" } });
    // a V' inside the 30 minutes on the same candidate is fine
    const ok = job({ now: T0 + 10 * MIN });
    expect(reg(ok, {}, proof({ verdict_at: T0 + 9 * MIN })).status).toBe(200);
  });

  it("a request the DO already failed never publishes", () => {
    const j = job();
    j.s.requests["req-1"]!.status = "failed";
    expect(reg(j)).toMatchObject({ status: 409, body: { error: "verify_request_failed" } });
  });

  it("the aggregate rule still runs first (D-57-21): unverified aggregates are refused even with a proof", () => {
    const j = job();
    expect(reg(j, { aggregates_unverified: [QUALITY] })).toMatchObject({
      status: 409,
      body: { error: "aggregate_unverified" },
    });
    const k = job();
    expect(reg(k, { aggregates_unverified: undefined })).toMatchObject({
      status: 409,
      body: { error: "aggregate_trust_required" },
    });
  });

  it("the freshness proof is still required on prod (D-57-23)", () => {
    const j = job();
    expect(reg(j, { prod_freshness: undefined })).toMatchObject({
      status: 409,
      body: { error: "prod_freshness_required" },
    });
  });

  it("the proof is internal only: the public register_version refuses the field (400)", () => {
    const j = job({ container: false });
    expect(
      registerVersionPublic(j.s, j.c, j.lease, {
        version_id: vid(1),
        base_tip: T,
        will_commit: true,
        verify_provenance: proof(),
      } as never),
    ).toMatchObject({ status: 400, body: { error: "internal_proof_field" } });
  });

  it("shadow never takes the proof; a non-Container job neither", () => {
    const s = emptyPublisherState();
    const c = ctxAt(T0);
    enqueue(
      s,
      c,
      {
        kind: "publish",
        channel: "shadow",
        request_id: "shadow-run-x",
        payload: { slug: SLUG, event_time: new Date(T0 - MIN).toISOString() },
      },
      { container: true },
    );
    const lease = claim(s, c).body.lease_id as string;
    const base = {
      version_id: vid(1),
      base_tip: T,
      will_commit: true,
      themes: [SLUG],
      gate: passedGate(T, "publish"),
      cursor_from: null,
      aggregates_unverified: [QUALITY],
    };
    expect(
      registerVersion(s, c, lease, { ...base, verify_provenance: proof() } as never),
    ).toMatchObject({ status: 400, body: { error: "verify_provenance_not_prod" } });
    // shadow is unchanged: no proof needed, unverified aggregates recorded
    expect(registerVersion(s, c, lease, base as never).status).toBe(200);
    const j = job({ container: false });
    expect(reg(j)).toMatchObject({
      status: 400,
      body: { error: "verify_provenance_not_container" },
    });
  });

  it("a Container ingest on prod has no verify form: refused with or without a proof", () => {
    const s = emptyPublisherState();
    const c = ctxAt(T0);
    enqueue(
      s,
      c,
      {
        kind: "ingest",
        channel: "prod",
        payload: { slot: "shadow-0", run_id: "r1", manifest_key: "releases/shadow/x.json" },
      },
      { container: true },
    );
    const lease = claim(s, c).body.lease_id as string;
    const base = {
      version_id: vid(1),
      base_tip: T,
      will_commit: true,
      gate: passedGate(T, "ingest"),
      cursor_from: null,
      aggregates_unverified: [],
      ...prodFresh(s, T),
    };
    expect(registerVersion(s, c, lease, base as never)).toMatchObject({
      status: 409,
      body: { error: "container_verdict_unprotected" },
    });
    expect(
      registerVersion(s, c, lease, { ...base, verify_provenance: proof() } as never),
    ).toMatchObject({ status: 409, body: { error: "verify_provenance_not_publish" } });
  });

  it("D-57-25 (2): the row mark of a rollback's Vr counts like the item's (fails before #1054)", () => {
    // An unmarked prod item registered with the rollback's mark (registerVersionInternal
    // passes `container: true` for every rollback item): before #1054 the tripwire looked
    // at the item only and this registered.
    const j = job({ container: false, payload: {} });
    const r = registerVersion(
      j.s,
      j.c,
      j.lease,
      {
        version_id: vid(1),
        base_tip: T,
        will_commit: true,
        gate: passedGate(T, "publish"),
        cursor_from: null,
        aggregates_unverified: [],
        ...prodFresh(j.s, T),
      } as never,
      { container: true },
    );
    expect(r).toMatchObject({ status: 409, body: { error: "container_verdict_unprotected" } });
  });
});

// ------------------------------------------------------------ flip and repair

function committed(j: Job): VersionRow {
  expect(reg(j).status).toBe(200);
  expect(
    ledgerCreated(j.s, j.c, j.lease, {
      version_id: vid(1),
      commit_sha: X,
      parent_shas: [T],
      commit_tree: GATE_TREE,
    }).status,
  ).toBe(200);
  expect(
    prepareCommit(j.s, j.c, j.lease, { version_id: vid(1), manifest_key: mkey(1) }, OK).status,
  ).toBe(200);
  expect(refUpdated(j.s, j.c, j.lease, { version_id: vid(1) }).status).toBe(200);
  return j.s.versions[vid(1)]!;
}

describe("#1054: the flip and the out-of-lease repair re-check the proof", () => {
  it("a row whose proof was altered or lost never flips (in the job)", () => {
    const j = job();
    const v = committed(j);
    const args = { version_id: vid(1), expected_epoch: j.epoch };
    const kept = structuredClone(v.verify_provenance!);
    v.verify_provenance!.shadow_only = ["s2_readahead_early"];
    expect(flip(j.s, j.c, j.lease, args)).toMatchObject({
      status: 409,
      body: { error: "verify_shadow_only" },
    });
    delete v.verify_provenance;
    expect(flip(j.s, j.c, j.lease, args)).toMatchObject({
      status: 409,
      body: { error: "container_verdict_unprotected" },
    });
    expect(j.s.pointer.prod?.version_id ?? null).toBeNull();
    v.verify_provenance = kept;
    expect(flip(j.s, j.c, j.lease, args).status).toBe(200);
    expect(j.s.pointer.prod?.version_id).toBe(vid(1));
  });

  it("repair condition 10: the same rule outside the lease", () => {
    const j = job();
    const v = committed(j);
    expect(repairConditions(j.s, v, T0).filter((r) => r.startsWith("10:"))).toEqual([]);
    delete v.verify_provenance;
    expect(repairConditions(j.s, v, T0)).toContain("10: container_verdict_unprotected");
    v.verify_provenance = parseVerifyProvenance(proof({ dropped: 2 }))!;
    expect(repairConditions(j.s, v, T0)).toContain("10: verify_removes_files");
  });

  it("verifyProvenanceProblem without the time part is what flip/repair run (no clock)", () => {
    const p = parseVerifyProvenance(proof())!;
    const gate = {
      mode: "publish" as const,
      passed: true,
      tip: T,
      tree: GATE_TREE,
      files_sha256: GATE_FILES,
    };
    expect(verifyProvenanceProblem(p, { base_tip: T, themes: [SLUG], gate })).toBeNull();
    expect(verifyProvenanceProblem(p, { base_tip: T, themes: [SLUG, "beta"], gate })).toBe(
      "verify_theme_mismatch",
    );
    expect(
      verifyProvenanceProblem(p, { base_tip: T, themes: [SLUG], gate: { ...gate, passed: false } }),
    ).toBe("verify_files_mismatch");
  });
});

// ------------------------------------------------------------ prod rollback, no cursor

function flippedRow(n: number, seq: number): VersionRow {
  return {
    version_id: vid(n),
    channel: "prod",
    kind: "publish",
    state: "flipped",
    base_tip: SHA(String(n)),
    data_commit: SHA(String(n)),
    publisher_commit: null,
    build_epoch: 0,
    queue_item_id: `gone-${n}`,
    lease_id: "l",
    request_id: null,
    manifest_key: mkey(n),
    themes: [],
    will_commit: false,
    created_at: T0 - 60 * MIN,
    committed_at: null,
    flipped_at: T0 - (60 - seq) * MIN,
    flip_seq: seq,
    built_seq: 0,
    gate: null,
  };
}

describe("#1054 (#1011, D-57-37): a prod rollback that ends unchanged with no cursor", () => {
  function rolledBack(): { s: PublisherState; c: RuleContext; lease: string } {
    const s = emptyPublisherState();
    s.versions[vid(1)] = flippedRow(1, 1); // Vp
    s.versions[vid(2)] = flippedRow(2, 2); // the bad version
    s.pointer.prod = { version_id: vid(2), epoch: 2 };
    s.seq = 10;
    const c = ctxAt(T0);
    const r = rollback(s, c, { channel: "prod", to_version_id: vid(1) }, { epoch: 2 }, OK);
    expect(r.status).toBe(200);
    const lease = claim(s, c).body.lease_id as string;
    return { s, c, lease };
  }

  it("ends the record without a freshness proof, seeds no cursor and tells (fails before #1054)", () => {
    const { s, c, lease } = rolledBack();
    expect(s.cursor.prod ?? null).toBeNull();
    const r = done(s, c, lease, { outcome: "unchanged", tip: T, cursor_from: null });
    // was: 409 prod_freshness_required (the item failed later and the hold stayed)
    expect(r.status).toBe(200);
    expect(s.cursor.prod ?? null).toBeNull();
    expect(s.alerts.filter((a) => a.kind === "prod_cursor_not_advanced")).toHaveLength(1);
    expect(s.pointer.prod?.version_id).toBe(vid(1));
    expect(Object.keys(s.holds)).not.toContain("prod|*");
  });

  it("a prod rollback's Vr (a Container ingest form) never registers (D-57-25 (2))", () => {
    const { s, c, lease } = rolledBack();
    const r = registerVersionInternal(s, c, lease, {
      version_id: vid(3),
      base_tip: T,
      will_commit: true,
      gate: passedGate(T, "ingest"),
      cursor_from: null,
      aggregates_unverified: [],
      ...prodFresh(s, T),
    });
    expect(r).toMatchObject({ status: 409, body: { error: "container_verdict_unprotected" } });
    expect(s.versions[vid(3)]).toBeUndefined();
  });

  it("shadow is unchanged: a shadow rollback unchanged with no cursor still sets it", () => {
    const s = emptyPublisherState();
    for (const n of [1, 2]) s.versions[vid(n)] = { ...flippedRow(n, n), channel: "shadow" };
    // shadow needs a Publisher commit on cf/shadow for the target
    s.versions[vid(1)]!.publisher_commit = X;
    s.ledger[X] = {
      commit_sha: X,
      seq: 1,
      parent_shas: [SHA("1")],
      version_id: vid(1),
      ref: "refs/heads/cf/shadow",
      kind: "publish",
      state: "on_ref",
    } as never;
    s.pointer.shadow = { version_id: vid(2), epoch: 2 };
    const c = ctxAt(T0, ["shadow"]);
    expect(
      rollback(s, c, { channel: "shadow", to_version_id: vid(1) }, { epoch: 2 }, OK).status,
    ).toBe(200);
    const lease = claim(s, c).body.lease_id as string;
    expect(done(s, c, lease, { outcome: "unchanged", tip: T, cursor_from: null }).status).toBe(200);
    expect(s.cursor.shadow).toBe(T);
  });
});
