// #990 (the rest of the #989 review), shadow only:
//  1. `request_commit_superseded_by_ingest` is raised once per request, not on every later flip.
//  2. a later shadow flip that is not the failed request's own version never publishes it.
//  3. 409 `ingest_run_pending` names `pending_run_id`; the same run id with another
//     slot / manifest_key is 409 `run_id_reused`.

import { describe, expect, it } from "vitest";
import {
  claim,
  done,
  emptyPublisherState,
  enqueue,
  flip,
  ledgerCreated,
  type PublisherState,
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

let n = 0;
function ctxAt(now: number): RuleContext {
  return {
    now,
    newId: () => {
      n += 1;
      return `id${n}`;
    },
    channels: ["shadow", "prod"],
  };
}

/** One shadow job end to end: register → commit → ref → (done failed | flip). */
function shadowJob(
  s: PublisherState,
  step: number,
  job: {
    kind: "publish" | "ingest";
    request_id?: string;
    version: number;
    commit: string;
    parent: string;
    cursor_from: string;
    outcome: "failed" | "flip" | "fail_then_flip";
    channel?: "shadow" | "prod";
  },
) {
  const channel = job.channel ?? "shadow";
  const c = ctxAt(T0 + step * 60_000);
  enqueue(
    s,
    c,
    {
      kind: job.kind,
      channel,
      ...(job.request_id ? { request_id: job.request_id } : {}),
      payload: job.kind === "publish" ? { event_time: EVENT } : run(`r${job.version}`),
    },
    channel === "shadow" ? MARKED : undefined,
  );
  const cl = claim(s, c);
  const l = cl.body.lease_id as string;
  expect(l, JSON.stringify([cl.body, Object.values(s.queue)])).toBeTruthy();
  const rv = registerVersion(s, c, l, {
    version_id: vid(job.version),
    base_tip: T,
    will_commit: true,
    ...(job.kind === "publish" ? { themes: ["beta"] } : {}),
    gate: passedGate(T, job.kind, { files_sha256: GATE_FILES }),
    cursor_from: job.cursor_from,
    aggregates_unverified: [],
    ...(channel === "prod" ? prodFresh(s, T) : {}),
  });
  expect(rv.status, JSON.stringify(rv.body)).toBe(200);
  ledgerCreated(s, c, l, {
    version_id: vid(job.version),
    commit_sha: job.commit,
    parent_shas: channel === "shadow" ? [job.parent, T] : [T],
    commit_tree: SHA("e"),
  });
  const pc = prepareCommit(
    s,
    c,
    l,
    {
      version_id: vid(job.version),
      manifest_key: `releases/${channel}/20261226T00${String(step).padStart(2, "0")}00Z-${vid(job.version)}.json`,
    },
    { ok: true, reasons: [], files_sha256: GATE_FILES },
  );
  expect(pc.status, JSON.stringify(pc.body)).toBe(200);
  const ru = refUpdated(s, c, l, { version_id: vid(job.version) });
  expect(ru.status, JSON.stringify(ru.body)).toBe(200);
  if (job.outcome === "fail_then_flip") {
    // The request is marked failed (e.g. a blocked-publish path) while its own version is still live.
    s.requests[job.request_id!]!.status = "failed";
  }
  if (job.outcome === "failed") {
    const d = done(s, c, l, { outcome: "failed" });
    expect(d.status, JSON.stringify(d.body)).toBe(200);
    return null;
  }
  const f = flip(s, c, l, {
    version_id: vid(job.version),
    expected_epoch: pointerOf(s, channel).epoch,
  });
  expect(f.status, JSON.stringify(f.body)).toBe(200);
  expect(done(s, c, l, { outcome: "done" }).status).toBe(200);
  return f;
}

const alertsOf = (s: PublisherState, kind: string) =>
  Object.values(s.alerts).filter((a) => a.kind === kind);

function failedBuild() {
  const s = emptyPublisherState();
  s.cursor.shadow = SHA("1");
  const rid = "shadow-run-p";
  shadowJob(s, 0, {
    kind: "publish",
    request_id: rid,
    version: 1,
    commit: SHA("e"),
    parent: SHA("5"),
    cursor_from: SHA("1"),
    outcome: "failed",
  });
  expect(s.requests[rid]!.status).toBe("failed");
  return { s, rid };
}

describe("#990 1: the superseded alert is raised once per request", () => {
  it("a second ingest flip does not alert again", () => {
    const { s, rid } = failedBuild();
    shadowJob(s, 1, {
      kind: "ingest",
      version: 2,
      commit: SHA("f"),
      parent: SHA("e"),
      cursor_from: SHA("1"),
      outcome: "flip",
    });
    expect(alertsOf(s, "request_commit_superseded_by_ingest")).toHaveLength(1);
    shadowJob(s, 2, {
      kind: "ingest",
      version: 3,
      commit: SHA("d"),
      parent: SHA("f"),
      cursor_from: T,
      outcome: "flip",
    });
    expect(s.requests[rid]!.status).toBe("failed");
    expect(alertsOf(s, "request_commit_superseded_by_ingest")).toHaveLength(1);
  });
});

describe("#990 2: a later shadow publish flip does not publish a failed request", () => {
  it("the failed request stays failed and is alerted as superseded", () => {
    const { s, rid } = failedBuild();
    shadowJob(s, 1, {
      kind: "publish",
      request_id: "shadow-run-q",
      version: 2,
      commit: SHA("f"),
      parent: SHA("e"),
      cursor_from: SHA("1"),
      outcome: "flip",
    });
    expect(s.requests["shadow-run-q"]!.status).toBe("published");
    expect(s.requests[rid]!.status).toBe("failed");
    expect(alertsOf(s, "request_published_after_failure")).toEqual([]);
    expect(alertsOf(s, "request_commit_superseded_by_ingest")).toHaveLength(1);
  });
});

describe("#990 lows: own-version flip and prod are unaffected by the shadow-only rule", () => {
  it("a failed shadow request's own version, flipped later, becomes published with no superseded alert", () => {
    const s = emptyPublisherState();
    s.cursor.shadow = SHA("1");
    const rid = "shadow-run-own";
    shadowJob(s, 0, {
      kind: "publish",
      request_id: rid,
      version: 1,
      commit: SHA("e"),
      parent: SHA("5"),
      cursor_from: SHA("1"),
      outcome: "fail_then_flip",
    });
    expect(s.requests[rid]!.status).toBe("published");
    expect(alertsOf(s, "request_commit_superseded_by_ingest")).toEqual([]);
    expect(s.requests[rid]!.superseded_alerted).toBeUndefined();
  });

  it("a failed prod request and a later prod flip still publishes it; superseded_alerted stays undefined", () => {
    const s = emptyPublisherState();
    s.cursor.prod = SHA("1");
    const rid = "prod-run-p";
    shadowJob(s, 0, {
      kind: "publish",
      channel: "prod",
      request_id: rid,
      version: 1,
      commit: SHA("e"),
      parent: SHA("5"),
      cursor_from: SHA("1"),
      outcome: "failed",
    });
    expect(s.requests[rid]!.status).toBe("failed");
    shadowJob(s, 1, {
      kind: "publish",
      channel: "prod",
      request_id: "prod-run-q",
      version: 2,
      commit: SHA("f"),
      parent: SHA("e"),
      cursor_from: SHA("1"),
      outcome: "flip",
    });
    expect(s.requests[rid]!.status).toBe("published");
    expect(s.requests[rid]!.superseded_alerted).toBeUndefined();
    expect(alertsOf(s, "request_commit_superseded_by_ingest")).toEqual([]);
  });
});

describe("#990 3: ingest run conflicts", () => {
  it("409 ingest_run_pending names pending_run_id", () => {
    const s = emptyPublisherState();
    const c = ctxAt(T0);
    expect(
      enqueue(s, c, { kind: "ingest", channel: "shadow", payload: run("rA") }, MARKED).status,
    ).toBe(200);
    expect(
      enqueue(s, c, { kind: "ingest", channel: "shadow", payload: run("rB") }, MARKED),
    ).toMatchObject({ status: 409, body: { error: "ingest_run_pending", pending_run_id: "rA" } });
  });

  it("the same run id with another slot or manifest_key is 409 run_id_reused; an identical one merges", () => {
    const s = emptyPublisherState();
    const c = ctxAt(T0);
    enqueue(s, c, { kind: "ingest", channel: "shadow", payload: run("rA") }, MARKED);
    for (const payload of [
      { ...run("rA"), slot: "shadow-1" },
      { ...run("rA"), manifest_key: "releases/shadow/other.json" },
    ]) {
      expect(enqueue(s, c, { kind: "ingest", channel: "shadow", payload }, MARKED)).toMatchObject({
        status: 409,
        body: { error: "run_id_reused", pending_run_id: "rA" },
      });
    }
    expect(
      enqueue(s, c, { kind: "ingest", channel: "shadow", payload: run("rA") }, MARKED),
    ).toMatchObject({ status: 200, body: { merged: true } });
    expect(Object.keys(s.queue)).toHaveLength(1);
  });
});
