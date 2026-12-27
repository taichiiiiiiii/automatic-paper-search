// #973 items 5–6 (design 57 D-57-20 / D-57-21, required before stage 4), as
// pure DO rules:
//  5. the shadow cursor only moves forward: a move needs the job's proof
//     (`cursor_from` = the cursor it compared T against on GitHub) for
//     exactly the cursor the DO holds — at register, at the flip (in the job
//     and by repair) and at done(unchanged). No proof / a stale proof = the
//     cursor stays and the operator is told (`cursor_not_advanced`).
//  6. a Container verdict decides a non-shadow version only when every
//     aggregate it serves is GitHub's own bytes at T (`aggregates_unverified`
//     empty) — checked before, and independent of, the stage-4 tripwire.
// Paths come from SERVED_EXACT_PATHS (this test reads no repo file, G8).

import { SERVED_EXACT_PATHS } from "@paperpilot/core/served-paths";
import { describe, expect, it } from "vitest";
import {
  CONTAINER_OUTPUT_PROTECTED,
  claim,
  done,
  emptyPublisherState,
  enqueue,
  flip,
  type PublisherState,
  prepareCommit,
  type RuleContext,
  registerVersion,
  repairConditions,
  type VersionRow,
} from "../../src/publisher/rules.js";
import { GATE_FILES, passedGate, prodFresh } from "./harness.js";

const T0 = Date.UTC(2026, 11, 26);
const SHA = (c: string) => c.repeat(40);
const OK = { ok: true, reasons: [], files_sha256: GATE_FILES };
const OLD = SHA("1"); // an older develop commit (an ancestor of NEW)
const NEW = SHA("2"); // the cursor the DO holds
const LATER = SHA("3"); // a descendant of NEW
const QUALITY = SERVED_EXACT_PATHS[1]!;

function ctxAt(now: number, channels: RuleContext["channels"] = ["shadow"]): RuleContext {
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
const vid = (n: number) => `v-20261226T000000Z-${n.toString(16).padStart(6, "0")}`;
const mkey = (n: number, channel = "shadow") =>
  `releases/${channel}/20261226T000000Z-${vid(n)}.json`;

/** A shadow ingest job with the DO cursor at `cursor`, claimed. */
function claimed(cursor: string | null, channel: "shadow" | "prod" = "shadow") {
  const s = emptyPublisherState();
  if (cursor !== null) s.cursor[channel] = cursor;
  const c = ctxAt(T0, ["shadow", "prod"]);
  enqueue(s, c, { kind: "ingest", channel });
  const cl = claim(s, c).body;
  return { s, c, lease: cl.lease_id as string, epoch: cl.epoch as number };
}

/** register (commit-less: data_commit = tip) → prepare → flip; returns the flip answer. */
function registerAndFlip(
  j: ReturnType<typeof claimed>,
  tip: string,
  proof: Record<string, unknown>,
  between?: (s: PublisherState) => void,
) {
  const r = registerVersion(j.s, j.c, j.lease, {
    version_id: vid(1),
    base_tip: tip,
    will_commit: false,
    gate: passedGate(tip, "ingest"),
    ...proof,
  });
  if (r.status !== 200) return r;
  expect(
    prepareCommit(j.s, j.c, j.lease, { version_id: vid(1), manifest_key: mkey(1) }, OK).status,
  ).toBe(200);
  between?.(j.s);
  return flip(j.s, j.c, j.lease, { version_id: vid(1), expected_epoch: j.epoch });
}

const notAdvanced = (s: PublisherState) => s.alerts.filter((a) => a.kind === "cursor_not_advanced");

describe("#973 5 (D-57-20): the shadow cursor never moves back", () => {
  it("counterexample: a version built on an OLDER tip, with no proof, flips but leaves the cursor (was: cursor = OLD)", () => {
    const j = claimed(NEW);
    expect(registerAndFlip(j, OLD, {}).status).toBe(200);
    expect(j.s.versions[vid(1)]!.state).toBe("flipped");
    expect(j.s.cursor.shadow).toBe(NEW);
    expect(notAdvanced(j.s)).toHaveLength(1);
  });

  it("a proof for another cursor than the DO's is refused at register (409 cursor_moved), no row", () => {
    const j = claimed(NEW);
    const r = registerAndFlip(j, OLD, { cursor_from: OLD });
    expect(r).toMatchObject({ status: 409, body: { error: "cursor_moved", cursor: NEW } });
    expect(j.s.versions[vid(1)]).toBeUndefined();
    // null claims "no cursor yet" — also refused while the DO has one.
    const k = claimed(NEW);
    expect(registerAndFlip(k, LATER, { cursor_from: null })).toMatchObject({
      status: 409,
      body: { error: "cursor_moved" },
    });
  });

  it("a bad proof shape is a 400, never a pass", () => {
    const j = claimed(NEW);
    expect(registerAndFlip(j, LATER, { cursor_from: "nope" })).toMatchObject({
      status: 400,
      body: { error: "bad_cursor_from" },
    });
  });

  it("the proven forward move: cursor NEW → LATER, the version keeps its proof", () => {
    const j = claimed(NEW);
    expect(registerAndFlip(j, LATER, { cursor_from: NEW }).status).toBe(200);
    expect(j.s.cursor.shadow).toBe(LATER);
    expect(j.s.versions[vid(1)]!.cursor_from).toBe(NEW);
    expect(notAdvanced(j.s)).toEqual([]);
  });

  it("the first cursor: proof null on an unset cursor seeds it", () => {
    const j = claimed(null);
    expect(registerAndFlip(j, LATER, { cursor_from: null }).status).toBe(200);
    expect(j.s.cursor.shadow).toBe(LATER);
  });

  it("the cursor moved between register and flip: the flip goes on, the cursor stays (stale proof)", () => {
    const j = claimed(OLD);
    const r = registerAndFlip(j, NEW, { cursor_from: OLD }, (s) => {
      s.cursor.shadow = LATER; // e.g. another path moved it meanwhile
    });
    expect(r.status).toBe(200);
    expect(j.s.cursor.shadow).toBe(LATER);
    expect(notAdvanced(j.s)).toHaveLength(1);
  });

  it("done(unchanged): a stale proof is refused (409), no proof keeps the cursor, a proof moves it", () => {
    const a = claimed(NEW);
    expect(
      done(a.s, a.c, a.lease, { outcome: "unchanged", tip: OLD, cursor_from: OLD }),
    ).toMatchObject({ status: 409, body: { error: "cursor_moved" } });
    expect(a.s.cursor.shadow).toBe(NEW);
    expect(a.s.queue[Object.keys(a.s.queue)[0]!]!.state).toBe("leased");

    const b = claimed(NEW);
    expect(done(b.s, b.c, b.lease, { outcome: "unchanged", tip: OLD }).status).toBe(200);
    expect(b.s.cursor.shadow).toBe(NEW);
    expect(notAdvanced(b.s)).toHaveLength(1);

    const c = claimed(NEW);
    expect(
      done(c.s, c.c, c.lease, { outcome: "unchanged", tip: LATER, cursor_from: NEW }),
    ).toMatchObject({ status: 200, body: { cursor: LATER } });
    // unchanged at the stored cursor itself is no move and needs no proof
    const d = claimed(NEW);
    expect(done(d.s, d.c, d.lease, { outcome: "unchanged", tip: NEW }).status).toBe(200);
    expect(notAdvanced(d.s)).toEqual([]);
  });

  it("#1013: prod now takes the same proof (was: moved without one); details in review-1013", () => {
    const run = (proof: Record<string, unknown>) => {
      const j = claimed(NEW, "prod");
      const r = registerVersion(j.s, j.c, j.lease, {
        version_id: vid(1),
        base_tip: LATER,
        will_commit: false,
        gate: passedGate(LATER, "ingest"),
        ...prodFresh(j.s, LATER), // #963 3 (D-57-23): prod's own proof
        ...proof,
      });
      expect(r.status).toBe(200);
      expect(
        prepareCommit(j.s, j.c, j.lease, { version_id: vid(1), manifest_key: mkey(1, "prod") }, OK)
          .status,
      ).toBe(200);
      expect(flip(j.s, j.c, j.lease, { version_id: vid(1), expected_epoch: j.epoch }).status).toBe(
        200,
      );
      return j.s;
    };
    const unproved = run({});
    expect(unproved.cursor.prod).toBe(NEW);
    expect(unproved.alerts.filter((a) => a.kind === "prod_cursor_not_advanced")).toHaveLength(1);
    expect(notAdvanced(unproved)).toEqual([]); // the shadow alert name is not reused
    expect(run({ cursor_from: NEW }).cursor.prod).toBe(LATER);
  });
});

describe("#973 6 (D-57-21): Container aggregates must be GitHub's bytes off shadow", () => {
  function containerOnProd(extra: Record<string, unknown>) {
    const s = emptyPublisherState();
    const c = ctxAt(T0, ["shadow", "prod"]);
    enqueue(
      s,
      c,
      {
        kind: "ingest",
        channel: "prod",
        payload: { slot: "shadow-0", run_id: "r1", manifest_key: "releases/shadow/x.json" },
      },
      { container: true }, // #986 1: what `enqueue_container` passes
    );
    const lease = claim(s, c).body.lease_id as string;
    return registerVersion(s, c, lease, {
      version_id: vid(1),
      base_tip: LATER,
      will_commit: true,
      gate: passedGate(LATER, "ingest"),
      ...extra,
    });
  }

  it("counterexample: a lying aggregate (the release's _quality.json is not T's) is refused first", () => {
    expect(CONTAINER_OUTPUT_PROTECTED).toBe(false);
    expect(containerOnProd({ aggregates_unverified: [QUALITY] })).toMatchObject({
      status: 409,
      body: { error: "aggregate_unverified", aggregates_unverified: [QUALITY] },
    });
    expect(containerOnProd({})).toMatchObject({
      status: 409,
      body: { error: "aggregate_trust_required" },
    });
    // Verified aggregates still meet the closed tripwire.
    expect(containerOnProd({ aggregates_unverified: [] })).toMatchObject({
      status: 409,
      body: { error: "container_verdict_unprotected" },
    });
  });

  it("shadow records the unverified aggregates and goes on (the drill's _quality.json)", () => {
    const j = claimed(NEW);
    const r = registerAndFlip(j, LATER, { cursor_from: NEW, aggregates_unverified: [QUALITY] });
    expect(r.status).toBe(200);
    expect(j.s.versions[vid(1)]!.aggregates_unverified).toEqual([QUALITY]);
  });

  it("the repair refuses a non-shadow Container version with unverified aggregates (outside the lease too)", () => {
    const s = emptyPublisherState();
    const row: VersionRow = {
      version_id: vid(9),
      channel: "prod",
      kind: "publish",
      state: "committed",
      base_tip: LATER,
      data_commit: SHA("9"),
      publisher_commit: SHA("9"),
      build_epoch: 0,
      queue_item_id: "gone",
      lease_id: "l",
      request_id: "shadow-run-r9",
      manifest_key: mkey(9, "prod"),
      themes: [],
      will_commit: true,
      created_at: T0,
      committed_at: T0,
      flipped_at: null,
      flip_seq: null,
      built_seq: 0,
      gate: null,
      aggregates_unverified: [QUALITY],
    };
    s.versions[row.version_id] = row;
    expect(repairConditions(s, row)).toContain("8: aggregate_unverified");
    expect(repairConditions(s, { ...row, aggregates_unverified: [] })).not.toContain(
      "8: aggregate_unverified",
    );
    expect(repairConditions(s, { ...row, channel: "shadow" }).some((r) => r.startsWith("8:"))).toBe(
      false,
    );
  });
});
