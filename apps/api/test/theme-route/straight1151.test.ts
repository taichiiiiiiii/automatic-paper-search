// #1151 (design 57 §19.9.18): a request that is not held goes from V's release
// straight to the publish job. Every check of the separate one is made there,
// before the first write; nothing that is refused stays behind.

import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POLL_MS, V_POLL_MS, V_POLLS } from "../../src/theme-route/drive.js";
import { createVisitorWorld, ID, LINEAGE, SLUG, type VisitorWorld } from "./visitor-world.js";
import { createWorld, Engine, FILES, MIN, T0, THEMES } from "./world.js";

const channel = vi.hoisted(() => ({ closed: false }));
vi.mock("../../src/durable/publisher-object.js", async (original) => {
  const real = await original<typeof import("../../src/durable/publisher-object.js")>();
  return {
    ...real,
    get PROD_PUBLISH_CHANNELS() {
      return channel.closed ? ["shadow"] : real.PROD_PUBLISH_CHANNELS;
    },
  };
});

const BLOCKED = JSON.stringify({
  schema: "paperpilot-theme-suppressions-v1",
  suppressions: [
    { slug_sha256: createHash("sha256").update(SLUG).digest("hex"), date: "2027-01-31" },
  ],
});
const CANARY = { v: 1, mode: "canary", slugs: [SLUG], hold: true };

let w: VisitorWorld;
let engine: Engine;
/** What the Publisher's read answers besides the truth, from V's end on. */
let inspected: Record<string, unknown> | "down" | null;
beforeEach(() => {
  vi.useFakeTimers({ now: T0, toFake: ["Date"] });
  channel.closed = false;
  inspected = null;
  w = createVisitorWorld();
  engine = new Engine();
  const real = w.hands.publisher as unknown as (op: string, b: unknown) => Promise<Response>;
  const publisher = async (op: string, body: unknown) => {
    const res = await real(op, body);
    if (op !== "prod_publish_inspect" || inspected === null) return res;
    if (inspected === "down") return new Response("{}", { status: 503 });
    return Response.json({ ...((await res.json()) as object), ...inspected });
  };
  w.deps.publisher = publisher as never;
  w.deps.build.publisher = publisher as never;
});
afterEach(() => {
  vi.useRealTimers();
});

/** Runs `act` once, right after V has ended with its release. */
const atVsEnd = (act: () => unknown) => {
  const { settle } = w;
  let done = false;
  w.settle = async () => {
    await settle();
    if (done || !w.v.run?.endedAt) return;
    done = true;
    await act();
  };
};
const checks = () => engine.ran.filter((s) => s.startsWith("check-"));
const breaker = async () => (await w.ledger("breaker")).body.breaker;
/** Nothing of this request was written: no version, no git object, no R2 object. */
const nothingWritten = () => {
  expect(w.ops).not.toContain("register_version_internal");
  expect(w.prod.puts).toEqual([]);
  expect(w.gh.writes().filter((r) => r.path.startsWith("/repos/"))).toEqual([]);
};

describe("which requests go straight", () => {
  it("one that is not held: no separate check, one look at the Publisher, published", async () => {
    await w.take();
    expect(await w.drive(engine)).toEqual({ outcome: "visible" });
    expect(engine.ran).toContain("straight");
    expect(checks()).toEqual([]);
    expect(w.logs.join()).not.toContain("prod-publish-check");
    expect(w.publishes()).toBe(1);
  });
  it("a held one is checked first, then waits, then is published", async () => {
    await w.take(1, CANARY);
    const { settle } = w;
    w.settle = async () => {
      await settle();
      const row = (await w.row())!;
      if (engine.ran.includes("hold-2") && row.hold)
        await w.ledger("release", {
          request_id: ID,
          epoch: 1,
          version_id: row.version_id,
          run_id: 7,
        });
    };
    expect(await w.drive(engine)).toEqual({ outcome: "visible" });
    expect(checks()).toEqual(["check-1"]);
    expect(engine.ran.indexOf("check-1")).toBeLessThan(engine.ran.indexOf("ledger-verified"));
  });
  it("the ledger does not answer: checked, not lost", async () => {
    await w.take();
    atVsEnd(() => {
      w.loseLedger = (op) => (op === "lookup" && !engine.ran.includes("check-1") ? "before" : null);
    });
    expect(await w.drive(engine)).toEqual({ outcome: "visible" });
    expect(checks()).toEqual(["check-1"]);
  });
});

describe("refused by the publish job before its first write: handed over, nothing left", () => {
  const edit = (prefix: string, change: (text: string) => string | null) => {
    const key = [...w.shadow.data.keys()].find((k) => k.startsWith(prefix))!;
    const next = change(w.shadow.data.get(key)!);
    if (next === null) w.shadow.data.delete(key);
    else w.shadow.data.set(key, next);
  };
  type Case = [
    name: string,
    act: () => unknown,
    reason: string,
    detail: string | null,
    told: boolean,
  ];
  const cases: Case[] = [
    ["develop moved", () => w.push({ "README.md": "2" }), "not_fast_forward", null, false],
    [
      "the proof does not fit",
      () => edit("candidates/", () => "{}"),
      "publish_failed",
      "verify_source_changed",
      true,
    ],
    [
      "an object is missing",
      () => edit("objects/", () => null),
      "publish_failed",
      "object_missing",
      true,
    ],
    [
      "V's manifest is not there",
      () => edit("releases/", () => null),
      "publish_failed",
      "manifest_missing",
      false,
    ],
    [
      "V built on another commit than the row says",
      () => {
        const row = w.state.map.get(`inflight:${SLUG}`) as Record<string, unknown>;
        w.state.map.set(`inflight:${SLUG}`, { ...row, t: "f".repeat(40) });
      },
      "publish_failed",
      "verify_other_tip",
      true,
    ],
    [
      "30 minutes are over",
      () => vi.setSystemTime(w.a.run!.startedAt + 31 * MIN),
      "publish_failed",
      "verify_request_expired",
      false,
    ],
    [
      "the channel is closed",
      () => (channel.closed = true),
      "publish_failed",
      "prod_channel_closed",
      false,
    ],
  ];
  it.each(cases)("%s", async (_name, act, reason, detail, told) => {
    await w.take();
    atVsEnd(act);
    expect(await w.drive(engine)).toEqual({ outcome: "github" });
    channel.closed = false;
    expect(checks()).toEqual([]);
    nothingWritten();
    const row = await w.row();
    expect(row).toMatchObject({ state: "github:sent", handoff: { from: "applying", reason } });
    expect((row!.handoff as { detail?: string }).detail ?? null).toBe(detail);
    expect(row).not.toHaveProperty("stuck");
    expect(await breaker()).toBe(told ? "open" : "closed");
    // One lease was taken at most, and it is given back.
    expect(w.publisherState().versions).toEqual({});
    expect(w.builds()).toEqual([{ theme: "Alpha Net", request_id: ID, new_only: "true" }]);
    await w.patrolUntilDone();
    expect(await w.row()).toMatchObject({ state: "visible" });
    expect(w.publishes()).toBe(1);
  });

  it.each([
    ["the theme", { [LINEAGE]: "{}\n" }, "committed"],
    ["another name of it", { [`${THEMES}alphanet/lineage.json`]: "{}\n" }, "alias"],
    ["the block list", { "data/config/theme_suppressions.json": BLOCKED }, "suppressed"],
  ])("develop has %s by now: never built again", async (_name, files, end) => {
    await w.take();
    atVsEnd(() => w.push(files as Record<string, string>));
    await w.drive(engine, { step: "apply-1", when: "after" });
    expect(await w.row()).toMatchObject({ state: end });
    nothingWritten();
    expect(w.builds()).toEqual([]);
    expect(await breaker()).toBe("closed");
  });
});

describe("GitHub does not answer during the job's reads", () => {
  const reads = /\/git\/trees\//;
  it("once: the same request again a minute later, published once", async () => {
    await w.take();
    atVsEnd(() => {
      w.gh.faults = [{ path: reads, status: 502, times: 1 }];
    });
    expect(await w.drive(engine)).toEqual({ outcome: "visible" });
    expect(engine.ran).toContain("apply-2");
    expect(w.publishes()).toBe(1);
    expect(w.builds()).toEqual([]);
  });
  it("any more: the attempts are used up, then it is handed over", async () => {
    await w.take();
    atVsEnd(() => {
      w.gh.faults = [{ path: reads, method: "GET", status: 502, times: 999 }];
    });
    // The hand-over itself has to look at develop: it goes on once GitHub is back.
    const { settle } = w;
    w.settle = async () => {
      await settle();
      if (engine.ran.includes("apply-5")) w.gh.faults = [];
    };
    expect(await w.drive(engine)).toEqual({ outcome: "github" });
    nothingWritten();
    expect(w.builds()).toHaveLength(1);
    expect(await breaker()).toBe("closed");
  });
});

describe("what the job would only wait for: the separate check, as before", () => {
  const cases: Array<[string, Record<string, unknown> | "down", string, string, number]> = [
    [
      "another job's lease",
      { lease: { channel: "shadow", kind: "publish", request_id: null, until: T0 + 90 * MIN } },
      "publisher_busy",
      "busy",
      4,
    ],
    ["a hold on everything", { holds: ["*"] }, "check_failed", "rollback_hold", 1],
    ["a hold on the theme", { holds: [SLUG] }, "check_failed", "theme_held", 1],
    [
      "an unattributable failure",
      { unattributable_since: 1 },
      "check_failed",
      "blocked_by_unattributable_failure",
      1,
    ],
    [
      "another bound tip",
      { reverted_tip: "e".repeat(40) },
      "check_failed",
      "tip_not_reverted_tip",
      1,
    ],
    ["a run used twice", { proof_reused: true }, "check_failed", "verify_proof_reused", 1],
    ["a version in flight", { in_flight: true }, "check_failed", "prod_version_in_flight", 1],
    ["no answer", "down", "check_failed", "publisher_unreadable", 4],
  ];
  it.each(cases)("%s", async (_name, answer, reason, detail, tries) => {
    await w.take();
    atVsEnd(() => {
      inspected = answer;
    });
    expect(await w.drive(engine)).toEqual({ outcome: "github" });
    expect(checks()).toHaveLength(tries);
    expect(w.ops).not.toContain("enqueue_container");
    nothingWritten();
    expect(await w.row()).toMatchObject({ handoff: { from: "building", reason, detail } });
    expect(await breaker()).toBe("closed");
  });
  it("a hold on another theme keeps nobody", async () => {
    await w.take();
    atVsEnd(() => {
      inspected = { holds: ["beta"] };
    });
    expect(await w.drive(engine)).toEqual({ outcome: "visible" });
    expect(checks()).toEqual([]);
  });
  it("PUBLISHER_ENABLED is gone: handed over before `applying`", async () => {
    await w.take();
    atVsEnd(() => {
      w.deps.config = null;
      w.deps.build.config = null;
    });
    await w.drive(engine, { step: "hand-off-1", when: "after" });
    expect(await w.row()).toMatchObject({ handoff: { from: "building", reason: "publisher_off" } });
  });
  it("the breaker is open: the row does not move on", async () => {
    await w.take();
    atVsEnd(() => w.ledger("breaker_open", { reason: "x" }));
    expect(await w.drive(engine)).toEqual({ outcome: "github" });
    expect(w.ops).not.toContain("enqueue_container");
    expect(await w.row()).toMatchObject({ handoff: { reason: "breaker_open" } });
  });
});

describe("an instance that began on the version before this one", () => {
  /** Its history: a saved check, no `straight`, no `a_ended` in any look. */
  const asBefore = (e: Engine, check?: unknown) => {
    e.saved.delete("straight");
    for (const [name, value] of e.saved) {
      const look = (value as { value?: Record<string, unknown> } | null)?.value;
      if (/^wait-\d+$/.test(name) && look) delete look.a_ended;
    }
    if (check) e.saved.set("check-1", { lost: false, value: check });
  };
  it.each(["ledger-verified", "hold-1", "ledger-applying", "apply-1", "visible-1", "tests-1"])(
    "cut after %s: its saved check is used, it goes on by itself",
    async (step) => {
      await w.take();
      expect(await w.drive(engine, { step, when: "after" })).toBe("cut");
      asBefore(engine, { error: "dry_run", tip: (await w.row())!.t });
      await w.later(30_000);
      expect(await w.drive(engine)).toEqual({ outcome: "visible" });
      expect(checks()).toEqual([]);
      expect(await w.row()).toMatchObject({ state: "visible", epoch: 1 });
      expect(w.publishes()).toBe(1);
    },
  );
  it("cut in the hand-over after a refused check: handed over, once", async () => {
    await w.take();
    atVsEnd(() => {
      inspected = { holds: ["*"] };
    });
    w.searchDown = true;
    expect(await w.drive(engine, { step: "hand-off-1", when: "after" })).toBe("cut");
    asBefore(engine);
    // The hold is over by now: the row has left `building`, its saved check still counts.
    inspected = null;
    w.searchDown = false;
    await w.later(30_000);
    expect(await w.drive(engine)).toEqual({ outcome: "github" });
    expect(await w.row()).toMatchObject({ state: "github:sent", epoch: 1 });
    expect(w.builds()).toHaveLength(1);
  });
  it("cut between the check and the move: it goes straight, and the job refuses by itself", async () => {
    await w.take();
    atVsEnd(() => w.push({ "README.md": "2" }));
    expect(await w.drive(engine, { step: "straight", when: "before" })).toBe("cut");
    asBefore(engine, { error: "not_fast_forward", tip: null });
    expect(await w.drive(engine)).toEqual({ outcome: "github" });
    nothingWritten();
    expect(await w.row()).toMatchObject({ handoff: { reason: "not_fast_forward" } });
  });
});

describe("the looks at V", () => {
  const gaps = async (settle: () => void) => {
    const r = createWorld();
    await r.take(1);
    const e = new Engine();
    const seen: number[] = [];
    let last: number | null = null;
    e.onSleep = () => {
      if (r.a.run && last !== null) seen.push(Date.now() - last);
      last = Date.now();
      settleWith(r);
    };
    const settleWith = (x: typeof r) => {
      w = x as never;
      settle();
    };
    await r.drive(e);
    return seen;
  };
  const endA = () => {
    if (w.a.run && !w.a.run.endedAt && Date.now() - w.a.run.startedAt >= 2 * MIN)
      w.a.end("exited", { candidate: { state: "written" } });
  };
  it("every 10 seconds until A has ended, then every 2; a V that hangs: 60 of them, then 10 again", async () => {
    const seen = await gaps(endA);
    const first = seen.indexOf(V_POLL_MS);
    expect([POLL_MS, V_POLL_MS, V_POLLS]).toEqual([10_000, 2_000, 60]);
    expect(new Set(seen.slice(0, first))).toEqual(new Set([POLL_MS]));
    expect(seen.slice(first, first + V_POLLS)).toEqual(Array(V_POLLS).fill(V_POLL_MS));
    // The deadline of the pair still ends it.
    expect(new Set(seen.slice(first + V_POLLS))).toEqual(new Set([POLL_MS]));
    expect(seen.length).toBeLessThan(160);
  });
  it("A still works: never faster", async () => {
    expect(new Set(await gaps(() => {}))).toEqual(new Set([POLL_MS]));
  });
});

describe("the reads of the publish job", () => {
  it("T's objects once each; develop's tip again right before the update; six at once", async () => {
    await w.take();
    await w.drive(engine, { step: "ledger-applying", when: "after" });
    const before = w.gh.requests.length;
    const open = { now: 0, most: 0 };
    const counted =
      <A extends unknown[], R>(call: (...args: A) => Promise<R>) =>
      async (...args: A) => {
        open.now += 1;
        open.most = Math.max(open.most, open.now);
        try {
          await new Promise((resolve) => setTimeout(resolve, 1));
          return await call(...args);
        } finally {
          open.now -= 1;
        }
      };
    w.deps.fetch = counted(w.deps.fetch);
    w.deps.bucket = {
      ...w.deps.bucket,
      get: counted((k) => w.shadow.get(k)),
      head: counted((k) => w.shadow.head(k)),
    };
    w.deps.prodBucket = {
      get: (k) => w.prod.get(k),
      head: counted((k) => w.prod.head(k)),
      put: counted((k, v, o) => w.prod.put(k, v as string, o as never)),
    };
    await w.drive(engine, { step: "apply-1", when: "after" });
    expect(await w.row()).toMatchObject({ state: "committed", published_by: "self" });
    const job = w.gh.requests.slice(before);
    const objects = job.filter(
      (r) => r.method === "GET" && /\/git\/(commits|trees|blobs)\//.test(r.path),
    );
    expect(objects.length).toBeGreaterThan(5);
    expect(new Set(objects.map((r) => r.path)).size).toBe(objects.length);
    const update = job.findIndex((r) => r.method === "PATCH");
    expect(job[update - 1]).toMatchObject({ method: "GET" });
    expect(job[update - 1]!.path).toMatch(/\/git\/ref\/heads\/develop$/);
    expect(open.most).toBeGreaterThan(1);
    expect(open.most).toBeLessThanOrEqual(6);
  });
  it("the prod manifest is written after every object it names", async () => {
    await w.take();
    await w.drive(engine);
    expect(w.prod.puts.at(-1)).toMatch(/^releases\/prod\//);
    const manifest = JSON.parse(w.prod.data.get(w.prod.puts.at(-1)!)!) as {
      files: Record<string, { sha256: string }>;
    };
    for (const f of Object.values(manifest.files))
      expect(w.prod.puts).toContain(`objects/sha256/${f.sha256}`);
  });
  it("an object that can not be copied: no manifest, no update of develop", async () => {
    await w.take();
    await w.drive(engine, { step: "ledger-applying", when: "after" });
    w.deps.prodBucket = {
      get: (k) => w.prod.get(k),
      head: (k) => w.prod.head(k),
      put: async (k, v, o) => {
        if (k.startsWith("objects/")) throw new Error("R2 is down");
        return w.prod.put(k, v as string, o as never);
      },
    };
    await w.drive(engine, { step: "apply-1", when: "after" });
    expect(w.prod.puts).toEqual([]);
    expect(w.gh.requests.filter((r) => r.method === "PATCH")).toEqual([]);
  });
});

describe("the preflight's two looks side by side", () => {
  const drift = "apps/pipeline/src/gate.ts";
  it.each([
    [
      "the theme is there and the gate's code changed",
      { [LINEAGE]: "{}\n", [drift]: "2" },
      "would_refuse",
      "theme_not_new",
    ],
    ["only the code changed", { [drift]: "2" }, "would_hand_over", "image_stale"],
  ])("%s", async (_name, files, outcome, reason) => {
    const r = createWorld();
    await r.take(1);
    r.gh.refs.set(
      "heads/develop",
      r.gh.seedCommit([r.gh.refs.get("heads/develop")!], files as never),
    );
    expect(await r.drive(engine)).toMatchObject({ outcome, reason });
  });
  it("the theme is there, and the other look fails: still refused, as before", async () => {
    const r = createWorld();
    await r.take(1);
    r.gh.refs.set(
      "heads/develop",
      r.gh.seedCommit([r.gh.refs.get("heads/develop")!], { [LINEAGE]: "{}\n" }),
    );
    r.gh.faults = [{ path: /\/compare\//, status: 500, times: 99 }];
    expect(await r.drive(engine)).toMatchObject({
      outcome: "would_refuse",
      reason: "theme_not_new",
    });
  });
  it("the drift can not be read: never read as `no drift`", async () => {
    const r = createWorld();
    await r.take(1);
    r.gh.refs.set(
      "heads/develop",
      r.gh.seedCommit([r.gh.refs.get("heads/develop")!], { "README.md": "2" }),
    );
    r.gh.faults = [{ path: /\/compare\//, status: 500, times: 99 }];
    expect(await r.drive(engine)).toMatchObject({
      reason: "preflight_failed",
      detail: "step_failed",
    });
    expect(r.a.starts).toEqual([]);
    expect(Object.keys(FILES).length).toBeGreaterThan(0);
  });
});
