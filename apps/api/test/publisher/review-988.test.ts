// #988 (the rest of the #987 review):
//  1. on cf/shadow an ingest flip X' over a failed theme build's commit X keeps that
//     request failed (`request_commit_superseded_by_ingest`); prod is unchanged.
//  2. an ingest of another run id while a run is pending is 409 `ingest_run_pending`.
//  3. claim returns the DO's Container mark (`item.container`).

import { describe, expect, it } from "vitest";
import {
  claim,
  done,
  emptyPublisherState,
  enqueue,
  flip,
  ledgerCreated,
  pointerOf,
  prepareCommit,
  type RuleContext,
  refUpdated,
  registerVersion,
} from "../../src/publisher/rules.js";
import { GATE_FILES, passedGate, prodFresh } from "./harness.js";

const T0 = Date.UTC(2026, 11, 26);
const SHA = (c: string) => c.repeat(40);
const T = SHA("2");
const EVENT = "2026-12-26T00:00:00Z";
const vid = (n: number) => `v-20261226T000000Z-${n.toString(16).padStart(6, "0")}`;
const MARKED = { container: true } as const;
const run = (id: string) => ({
  slot: "shadow-0",
  run_id: id,
  manifest_key: `releases/shadow/${id}.json`,
});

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

describe("#988 1: a failed theme build under an ingest flip", () => {
  function scenario(channel: "shadow" | "prod") {
    const s = emptyPublisherState();
    s.cursor[channel] = SHA("1");
    const c = ctxAt(T0);
    const rid = channel === "shadow" ? "shadow-run-p" : "req-p";
    enqueue(
      s,
      c,
      { kind: "publish", channel, request_id: rid, payload: { event_time: EVENT } },
      channel === "shadow" ? MARKED : {},
    );
    const l1 = claim(s, c).body.lease_id as string;
    const gate = passedGate(T, "publish", { files_sha256: GATE_FILES });
    const proofs = channel === "shadow" ? { cursor_from: SHA("1"), aggregates_unverified: [] } : {};
    expect(
      registerVersion(s, c, l1, {
        version_id: vid(1),
        base_tip: T,
        will_commit: true,
        themes: ["beta"],
        gate,
        ...proofs,
        ...(channel === "prod" ? prodFresh(s, T) : {}),
      }).status,
    ).toBe(200);
    ledgerCreated(s, c, l1, {
      version_id: vid(1),
      commit_sha: SHA("e"),
      parent_shas: channel === "shadow" ? [SHA("5"), T] : [T],
      commit_tree: SHA("e"),
    });
    prepareCommit(
      s,
      c,
      l1,
      { version_id: vid(1), manifest_key: `releases/${channel}/20261226T000000Z-${vid(1)}.json` },
      { ok: true, reasons: [], files_sha256: GATE_FILES },
    );
    const r1 = refUpdated(s, c, l1, { version_id: vid(1) });
    expect(r1.status, JSON.stringify(r1.body)).toBe(200);
    expect(done(s, c, l1, { outcome: "failed" }).status).toBe(200);
    expect(s.requests[rid]!.status).toBe("failed");
    // The ingest flip X' on top.
    enqueue(s, c, { kind: "ingest", channel });
    const l2 = claim(s, { ...c, now: T0 + 60_000 }).body.lease_id as string;
    const c2 = { ...c, now: T0 + 60_000 };
    expect(
      registerVersion(s, c2, l2, {
        version_id: vid(2),
        base_tip: T,
        will_commit: channel === "shadow",
        gate: passedGate(T, "ingest", { files_sha256: GATE_FILES }),
        ...(channel === "shadow" ? { cursor_from: SHA("1"), aggregates_unverified: [] } : {}),
        ...(channel === "prod" ? prodFresh(s, T) : {}),
      }).status,
    ).toBe(200);
    if (channel === "shadow") {
      ledgerCreated(s, c2, l2, {
        version_id: vid(2),
        commit_sha: SHA("f"),
        parent_shas: channel === "shadow" ? [SHA("e"), T] : [SHA("e")],
        commit_tree: SHA("e"),
      });
      prepareCommit(
        s,
        c2,
        l2,
        { version_id: vid(2), manifest_key: `releases/${channel}/20261226T000100Z-${vid(2)}.json` },
        { ok: true, reasons: [], files_sha256: GATE_FILES },
      );
      refUpdated(s, c2, l2, { version_id: vid(2) });
    } else {
      prepareCommit(
        s,
        c2,
        l2,
        { version_id: vid(2), manifest_key: `releases/prod/20261226T000100Z-${vid(2)}.json` },
        { ok: true, reasons: [], files_sha256: GATE_FILES },
      );
    }
    const f = flip(s, c2, l2, { version_id: vid(2), expected_epoch: pointerOf(s, channel).epoch });
    return { s, rid, f };
  }

  it("shadow: the request stays failed and the alert is raised", () => {
    const { s, rid, f } = scenario("shadow");
    expect(f, JSON.stringify(f.body)).toMatchObject({ status: 200 });
    expect(s.requests[rid]!.status).toBe("failed");
    expect(Object.values(s.alerts).map((a) => a.kind)).toContain(
      "request_commit_superseded_by_ingest",
    );
    expect(Object.values(s.alerts).map((a) => a.kind)).not.toContain(
      "request_published_after_failure",
    );
  });

  it("prod (ref = develop): unchanged — the request is published after the failure", () => {
    const { s, rid, f } = scenario("prod");
    expect(f, JSON.stringify(f.body)).toMatchObject({ status: 200 });
    expect(s.requests[rid]!.status).toBe("published");
    expect(Object.values(s.alerts).map((a) => a.kind)).toContain("request_published_after_failure");
  });
});

describe("#988 2: ingest runs with different run ids", () => {
  it("409 ingest_run_pending; the same run merges", () => {
    const s = emptyPublisherState();
    const c = ctxAt(T0);
    const a = enqueue(s, c, { kind: "ingest", channel: "shadow", payload: run("rA") }, MARKED);
    expect(a.status).toBe(200);
    expect(
      enqueue(s, c, { kind: "ingest", channel: "shadow", payload: run("rB") }, MARKED),
    ).toMatchObject({ status: 409, body: { error: "ingest_run_pending" } });
    const same = enqueue(s, c, { kind: "ingest", channel: "shadow", payload: run("rA") }, MARKED);
    expect(same).toMatchObject({ status: 200, body: { merged: true } });
    expect(Object.keys(s.queue)).toHaveLength(1);
  });
});

describe("#988 3: claim returns the Container mark", () => {
  it("true for a marked job, false for a plain one", () => {
    for (const marked of [true, false]) {
      const s = emptyPublisherState();
      const c = ctxAt(T0);
      enqueue(
        s,
        c,
        marked
          ? { kind: "ingest", channel: "shadow", payload: run("rA") }
          : { kind: "ingest", channel: "shadow" },
        marked ? MARKED : {},
      );
      const item = claim(s, c).body.item as { container?: boolean };
      expect(item.container).toBe(marked);
    }
  });
});
