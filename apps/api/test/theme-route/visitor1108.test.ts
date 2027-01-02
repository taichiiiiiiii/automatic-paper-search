// #1108 PR 6 (design 57 §19.9.4, §19.9.8, §19.9.13, §19.9.15): a visitor's
// request, cut off before and after every step, then (a) resumed, (b) left to
// the patrol, (c) taken over while the old Workflow comes back late. In all of
// them: at most one publish, one end, nothing left running.

import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handOff, ownRow } from "../../src/theme-route/handoff.js";
import { V_SLOT } from "../../src/theme-route/publish.js";
import {
  createVisitorWorld,
  ENDED,
  ID,
  LINEAGE,
  SLUG,
  type VisitorWorld,
} from "./visitor-world.js";
import { type Cut, Engine, idOf, MIN, T0, THEMES } from "./world.js";

/** The list of taken-down themes, with this request's theme on it. */
const BLOCK_LIST = "data/config/theme_suppressions.json";
const BLOCKED = JSON.stringify({
  schema: "paperpilot-theme-suppressions-v1",
  suppressions: [
    { slug_sha256: createHash("sha256").update(SLUG).digest("hex"), date: "2027-01-31" },
  ],
});

let w: VisitorWorld;
let engine: Engine;
const fresh = (opts?: Parameters<typeof createVisitorWorld>[0]) => {
  vi.setSystemTime(T0);
  w = createVisitorWorld(opts);
  engine = new Engine();
};
beforeEach(() => {
  vi.useFakeTimers({ now: T0, toFake: ["Date"] });
  fresh();
});
afterEach(() => {
  vi.useRealTimers();
});

const state = async () => (await w.row())?.state;
const refUpdates = () => w.gh.requests.filter((r) => r.method === "PATCH");
/** What must hold however the request went. */
async function sound(end: string) {
  expect(await state()).toBe(end);
  expect(w.publishes()).toBeLessThanOrEqual(1);
  expect(w.running()).toBe(0);
  const s = w.publisherState();
  expect(Object.values(s.versions).filter((v) => v.flipped_at !== null).length).toBeLessThanOrEqual(
    1,
  );
  // No operator is called for a request that GitHub takes over.
  expect(JSON.stringify(s)).not.toContain("prod_request_failed");
  expect(s.alerts.map((a) => a.kind)).not.toContain("prod_request_expired");
  expect(s.alerts.map((a) => a.kind)).not.toContain("job_failed");
  for (const b of w.builds().filter((i) => i.request_id === ID)) expect(b.new_only).toBe("true");
}

describe("the reception's hand-over", () => {
  const why = { reason: "workflow_not_created", detail: null } as const;
  it("`accepted`: once, and the instance that exists after all ends at its first look", async () => {
    await w.take();
    expect(await handOff(w.hands, w.params, why, "accepted")).toEqual({ to: "github" });
    expect(await w.drive(engine)).toEqual({ outcome: "lost" });
    expect(w.a.starts).toEqual([]);
    expect(w.builds()).toHaveLength(1);
    await w.patrolUntilDone();
    await sound("visible");
  });
  it("a Workflow that has moved the row goes on alone", async () => {
    await w.take();
    await w.drive(engine, { step: "wait-1", when: "before" });
    expect(await handOff(w.hands, w.params, why, "accepted")).toEqual({ to: "lost" });
    expect(await state()).toBe("building");
    expect(w.builds()).toEqual([]);
    expect(await w.drive(engine)).toEqual({ outcome: "visible" });
    expect(w.publishes()).toBe(1);
  });
});

describe("a held canary (§19.9.8 condition 1)", () => {
  const CANARY = { v: 1, mode: "canary", slugs: [SLUG], hold: true };
  const release = async (over: Record<string, unknown> = {}) => {
    const { version_id } = (await w.row()) as { version_id: string };
    return (await w.ledger("release", { request_id: ID, epoch: 1, version_id, run_id: 7, ...over }))
      .body;
  };
  const whenHeld = (at: string, act: () => Promise<unknown>) => {
    const { settle } = w;
    let done = false;
    w.settle = async () => {
      await settle();
      if (done || !engine.ran.includes(at)) return;
      done = true;
      await act();
    };
  };
  it("waits at `verified` with its Containers stopped, goes on after the release", async () => {
    await w.take(1, CANARY);
    let seen: unknown;
    whenHeld("hold-3", async () => {
      expect(await state()).toBe("verified");
      // What the 30 minutes count from (`release`).
      expect((await w.row())!.started_at).toBe(w.a.run!.startedAt);
      expect(w.running()).toBe(0);
      expect(w.publishes()).toBe(0);
      expect(await release({ version_id: "another" })).toMatchObject({ error: "other_version" });
      expect(await release({ epoch: 2 })).toMatchObject({ ok: false });
      seen = await release();
      expect(await release()).toMatchObject({ ok: true, changed: false });
    });
    expect(await w.drive(engine)).toEqual({ outcome: "visible" });
    expect(seen).toMatchObject({ ok: true, changed: true });
    expect(await w.row()).toMatchObject({ released: { run_id: 7 } });
    await sound("visible");
    expect(w.builds()).toEqual([]);
  });
  it("not released within 30 minutes of A's start: GitHub, never the publish job", async () => {
    await w.take(1, CANARY);
    await w.drive(engine);
    expect(await w.row()).toMatchObject({
      state: "github:sent",
      handoff: { from: "verified", reason: "hold_expired" },
    });
    expect(w.ops).not.toContain("enqueue_container");
    const waited = Date.now() - T0;
    expect(waited).toBeGreaterThanOrEqual(30 * MIN);
    expect(waited).toBeLessThan(32 * MIN);
    expect(await release()).toMatchObject({ ok: false });
    await w.patrolUntilDone();
    await sound("visible");
  });
  it("V's verdict comes one look late: checked again, then held as usual (#1162)", async () => {
    await w.take(1, CANARY);
    const { settle } = w;
    let late: [string, string] | null = null;
    w.settle = async () => {
      await settle();
      const key = [...w.shadow.data.keys()].find((k) => k.endsWith("/gate.json"));
      if (late === null && key !== undefined) {
        late = [key, w.shadow.data.get(key)!];
        w.shadow.data.delete(key);
      } else if (late !== null && engine.ran.includes("check-1")) w.shadow.data.set(...late);
    };
    whenHeld("hold-2", () => release());
    expect(await w.drive(engine)).toEqual({ outcome: "visible" });
    expect(engine.ran).toContain("check-2");
    expect(engine.ran).not.toContain("check-3");
    await sound("visible");
    expect(w.builds()).toEqual([]);
  });
  it("the breaker ends the wait", async () => {
    await w.take(1, CANARY);
    whenHeld("hold-2", () => w.ledger("breaker_open", { reason: "x" }));
    await w.drive(engine);
    expect(await w.row()).toMatchObject({ handoff: { from: "verified", reason: "breaker_open" } });
  });
  it.each(["hold-1", "hold-2"])(
    "cut off at %s: resumed it still waits; the patrol hands over",
    async (step) => {
      for (const resumed of [true, false]) {
        fresh();
        await w.take(1, CANARY);
        expect(await w.drive(engine, { step, when: "after" })).toBe("cut");
        if (resumed) {
          whenHeld("hold-4", () => release());
          expect(await w.drive(engine)).toEqual({ outcome: "visible" });
        } else {
          await w.patrolUntilDone();
          expect(w.ops).not.toContain("enqueue_container");
        }
        await sound("visible");
      }
    },
  );
});

describe("a request that passes", () => {
  it("publishes once, waits for the site, starts the tests, and ends as visible", async () => {
    await w.take();
    expect(await w.drive(engine)).toEqual({ outcome: "visible" });
    await sound("visible");
    expect(w.publishes()).toBe(1);
    expect(refUpdates()).toHaveLength(1);
    expect(w.builds()).toEqual([]);
    expect(await w.row()).toMatchObject({
      published_by: "self",
      marks: { after: expect.any(Number) },
    });
    expect(w.started("tests.yml")).toBe(1);
    // The push had started it.
    expect(w.started("pages.yml")).toBe(1);
    expect(w.alerts).toEqual([]);
    expect(new Set(w.ops)).not.toContain("rollback");
    // The patrol finds nothing to do.
    await w.later(30 * MIN);
    await w.patrol();
    expect(w.alerts).toEqual([]);
  });
  it("the slot the row's release is read from is the pipeline's", () => {
    expect(w.v.name).toBe(V_SLOT);
  });
});

/** One name of each numbered family, the first and the second of it. */
const family = (names: string[]) => [...new Set(names)].filter((n) => !/-(?:[3-9]|\d\d+)$/.test(n));

type World = () => Promise<void> | void;
const SCENES: Record<string, { set: World; end: string; steps: string[] }> = {
  "it passes": {
    set: () => {},
    end: "visible",
    steps: [
      "preflight",
      "ledger-building",
      "start-1",
      "wait-1",
      "wait-2",
      "start-v-1",
      "straight",
      "ledger-verified",
      "stop-1",
      "hold-1",
      "ledger-applying",
      "apply-1",
      "visible-1",
      "visible-2",
      "after-row",
      "after-rebuild",
      "after-tests",
      "after-mark",
      "tests-1",
      "tests-2",
    ],
  },
  "develop moved while it was built": {
    set: () => {
      const { settle } = w;
      let moved = false;
      w.settle = async () => {
        await settle();
        if (!moved && w.v.run) {
          moved = true;
          w.push({ "README.md": "2" });
        }
      };
    },
    end: "visible",
    steps: [
      "preflight",
      "ledger-building",
      "start-1",
      "wait-1",
      "wait-2",
      "start-v-1",
      "straight",
      "ledger-verified",
      "stop-1",
      "hold-1",
      "ledger-applying",
      // The job refuses before it writes, and hands over in the same step (#1151).
      "apply-1",
    ],
  },
};

describe.each(Object.entries(SCENES))("cut off at any step: %s", (name, scene) => {
  const begin = async () => {
    await scene.set();
    await w.take();
  };
  const drive = (e: Engine, cut?: Cut) => w.drive(e, cut);
  /** What is left once the instance has ended: GitHub's build, the site. */
  const toTheEnd = async () => {
    await w.patrolUntilDone();
    await sound(scene.end);
    expect(w.publishes()).toBe(1);
  };

  it("the list is the uncut run's", async () => {
    await begin();
    await drive(engine);
    expect(family(engine.ran)).toEqual(scene.steps);
    await toTheEnd();
    expect(w.builds().filter((b) => b.request_id === ID)).toHaveLength(
      name === "it passes" ? 0 : 1,
    );
  });

  const cuts = scene.steps.flatMap((step) =>
    (["before", "after"] as const).map((when) => ({ step, when })),
  );
  it.each(cuts)("$when $step: (a) resumed", async (cut) => {
    await begin();
    expect(await drive(engine, cut)).toBe("cut");
    await w.later(30_000);
    expect(await drive(engine)).not.toBe("cut");
    await toTheEnd();
  });
  it.each(cuts)("$when $step: (a) resumed, the cut counted as a failed try", async (cut) => {
    await begin();
    expect(await drive(engine, cut)).toBe("cut");
    await w.later(30_000);
    engine.refuse = cut.step;
    await drive(engine).catch(() => undefined);
    await toTheEnd();
  });
  it.each(cuts)("$when $step: (b) left to the patrol", async (cut) => {
    await begin();
    expect(await drive(engine, cut)).toBe("cut");
    await toTheEnd();
    if (scene.steps.indexOf(cut.step) >= scene.steps.indexOf("after-row") && name === "it passes")
      return;
    expect(w.instances.get(ID)?.status).toBe(
      (await w.row())?.epoch === 1 ? "running" : "terminated",
    );
  });
  it.each(cuts)("$when $step: (c) the old Workflow comes back late", async (cut) => {
    await begin();
    expect(await drive(engine, cut)).toBe("cut");
    await w.later(10 * MIN);
    await w.patrol();
    await drive(engine).catch(() => undefined);
    await w.patrol();
    await toTheEnd();
  });
});

it("the patrol stops Containers that still run, and hands over", async () => {
  await w.take();
  // Neither ends by itself.
  const { settle } = w;
  w.settle = async () => {
    if (!w.a.run || w.a.run.endedAt) await settle();
  };
  await w.drive(engine, { step: "wait-12", when: "before" });
  expect(w.running()).toBe(2);
  await w.later(10 * MIN);
  await w.patrol();
  expect(w.running()).toBe(0);
  expect(await w.row()).toMatchObject({
    state: "github:sent",
    epoch: 2,
    handoff: { from: "building", reason: "workflow_lost", detail: "silent_in_building" },
  });
  await w.patrolUntilDone();
  await sound("visible");
});

describe("the publish loses a call (§19.9.13: registered, prepared, landed, flipped)", () => {
  /** The Publisher ops of one publish, from the passing run. */
  const OPS = [
    "enqueue_container",
    "claim_request",
    "register_version_internal",
    "prepare_commit",
    "ref_updated",
    "flip",
    "done",
  ];
  it("the list is a part of the passing run's", async () => {
    await w.take();
    await w.drive(engine);
    expect(OPS.filter((op) => !w.ops.includes(op))).toEqual([]);
  });
  const cases = OPS.flatMap((op) =>
    (["before", "after"] as const).flatMap((when) =>
      ([true, false] as const).map((patrol) => ({ op, when, patrol })),
    ),
  );
  it.each(cases)("$op, lost $when; the patrol alone: $patrol", async ({ op, when, patrol }) => {
    await w.take();
    let lost = false;
    w.losePublisher = (now) => {
      if (lost || now !== op) return null;
      lost = true;
      return when;
    };
    const r = await w.drive(engine, patrol ? { step: "apply-1", when: "after" } : undefined);
    expect(lost).toBe(true);
    if (patrol) expect(r).toBe("cut");
    await w.patrolUntilDone();
    await sound("visible");
    expect(w.publishes()).toBe(1);
  });
  it.each([
    { landed: true, patrol: true },
    { landed: true, patrol: false },
    { landed: false, patrol: true },
    { landed: false, patrol: false },
  ])("the develop update's answer is lost: $landed, $patrol", async ({ landed, patrol }) => {
    await w.take();
    w.gh.faults = [{ method: "PATCH", status: 502, apply: landed }];
    await w.drive(engine, patrol ? { step: "apply-1", when: "after" } : undefined);
    await w.patrolUntilDone();
    await sound("visible");
    expect(w.publishes()).toBe(1);
    expect(w.gh.fileAt(w.develop(), LINEAGE)!.includes("github")).toBe(
      w.builds().some((b) => b.request_id === ID),
    );
  });
});

describe("the review's counterexamples, GitHub's checkout before and after X", () => {
  it("1: the update's answer is lost late, X did not land: after 30 minutes GitHub builds it", async () => {
    await w.take();
    w.gh.faults = [{ method: "PATCH", status: 502, times: 99 }];
    await w.drive(engine);
    await w.patrolUntilDone(80);
    await sound("visible");
    expect(w.builds()).toHaveLength(1);
    expect(w.gh.fileAt(w.develop(), LINEAGE)).toContain("github");
  });
  it.each([false, true])(
    "2: two starts, the second checks out after the first published: %s",
    async (after) => {
      await w.take();
      w.a.startErrors = Array(20).fill("unavailable");
      // The first start is made, its answer is lost, and the search misses it.
      w.loseDispatch = true;
      const start = w.hands.github.start;
      w.deps.github = {
        ...w.hands.github,
        start: (file, inputs) => start(file, inputs),
        runs: (file, since) => {
          for (const r of w.runs1) w.hidden.add(r.id);
          return w.hands.github.runs(file, since);
        },
      };
      await w.drive(engine, { step: "hand-off-1", when: "after" });
      expect(w.builds()).toHaveLength(1);
      if (after) await w.later(9 * MIN);
      await w.later(10 * MIN);
      w.hidden = new Set(w.runs1.map((r) => r.id));
      await w.patrol();
      w.hidden.clear();
      await w.patrolUntilDone();
      await sound("visible");
      expect(w.publishes()).toBe(1);
    },
  );
  it.each([false, true])(
    "3: a request without the ledger, checked out after X: %s",
    async (after) => {
      await w.take();
      const dispatch = () =>
        w.startRun("theme-on-demand.yml", {
          theme: "Alpha Net",
          request_id: idOf(2, "theme"),
          new_only: "true",
        });
      if (!after) dispatch();
      await w.drive(engine, { step: "visible-1", when: "before" });
      if (after) dispatch();
      await w.later(9 * MIN);
      await w.patrolUntilDone();
      await sound("visible");
      expect(w.publishes()).toBe(1);
    },
  );
  it("4: a slow A is never taken over", async () => {
    await w.take();
    const { settle } = w;
    w.settle = async () => {
      if (w.a.run && Date.now() - w.a.run.startedAt < 12 * MIN) await w.patrol();
      else await settle();
    };
    expect(await w.drive(engine)).toEqual({ outcome: "visible" });
    expect((await w.row())!.epoch).toBe(1);
    expect(w.builds()).toEqual([]);
  });
  it.each([false, true])(
    "5: X landed and the repair refused the version; a build checked out after X: %s",
    async (after) => {
      await w.take();
      // The flip never arrives; the version is superseded behind the job's back.
      w.losePublisher = (op) => (op === "flip" ? "before" : null);
      const build = () =>
        w.startRun("theme-on-demand.yml", {
          theme: "Alpha Net",
          request_id: "x",
          new_only: "true",
        });
      if (!after) build();
      await w.drive(engine, { step: "apply-1", when: "after" });
      const rows = w.storage.data as Map<string, unknown>;
      for (const [k, v] of rows) {
        const version = v as { channel?: string; state?: string; flipped_at?: unknown } | null;
        if (version?.channel === "prod" && version.state === "committed")
          rows.set(k, { ...version, state: "superseded" });
      }
      w.losePublisher = null;
      w.boot();
      if (after) build();
      await w.patrolUntilDone();
      await sound("visible");
      expect(w.publishes()).toBe(1);
      expect(w.builds().filter((b) => b.request_id === ID)).toEqual([]);
      const { breaker } = (await w.ledger("breaker")).body;
      expect(breaker).toBe("open");
      expect(w.alerts.join()).toContain("prod_commit_superseded");
    },
  );
});

describe("the hand-over", () => {
  const failA = () => {
    w.a.startErrors = Array(20).fill("unavailable");
  };
  it("a failed search starts nothing; the next look that works does, once", async () => {
    await w.take();
    failA();
    w.searchDown = true;
    await w.drive(engine, { step: "hand-off-2", when: "after" });
    expect(await state()).toBe("github:pending");
    expect(w.builds()).toEqual([]);
    await w.later(10 * MIN);
    await w.patrol();
    expect(w.builds()).toEqual([]);
    w.searchDown = false;
    await w.later(5 * MIN);
    await w.patrol();
    expect(w.builds()).toEqual([{ theme: "Alpha Net", request_id: ID, new_only: "true" }]);
    await w.patrol();
    await w.patrolUntilDone();
    expect(w.builds()).toHaveLength(1);
    await sound("visible");
  });
  it("the wait counts from the last start, not from the move", async () => {
    await w.take();
    failA();
    w.searchDown = true;
    await w.drive(engine, { step: "hand-off-4", when: "after" });
    expect(await state()).toBe("github:pending");
    expect(w.builds()).toEqual([]);
    // More than 2 minutes after the move: the first start, and its answer is lost.
    w.searchDown = false;
    w.loseDispatch = true;
    w.lagging(90_000);
    await w.drive(engine);
    expect(w.builds()).toHaveLength(1);
    expect(await w.row()).toMatchObject({ state: "github:sent", run_id: expect.any(Number) });
  });
  it("a start whose answer was lost is not repeated while GitHub's list may be behind", async () => {
    await w.take();
    failA();
    w.loseDispatch = true;
    const began = () => w.runs1.find((r) => r.file === "theme-on-demand.yml")?.created_at;
    const { settle } = w;
    w.settle = async () => {
      await settle();
      const at = began();
      w.hidden = new Set(
        at !== undefined && Date.now() - at < 90_000 ? w.runs1.map((r) => r.id) : [],
      );
    };
    const { runs } = w.hands.github;
    w.deps.github = {
      ...w.hands.github,
      runs: (file, since) => {
        const at = began();
        if (at !== undefined && Date.now() - at < 90_000)
          w.hidden = new Set(w.runs1.map((r) => r.id));
        return runs(file, since);
      },
    };
    await w.drive(engine);
    expect(w.builds()).toHaveLength(1);
    expect(await w.row()).toMatchObject({ state: "github:sent", run_id: expect.any(Number) });
  });
  it.each([
    [`${THEMES}${SLUG}/lineage.json`, "{}\n", "visible", {}],
    [`${THEMES}alphanet/lineage.json`, "{}\n", "alias", { alias_of: "alphanet" }],
    [BLOCK_LIST, BLOCKED, "suppressed", {}],
  ])("a late start reads develop once more: %s", async (path, content, end, fields) => {
    await w.take();
    failA();
    // GitHub takes no start; meanwhile somebody else publishes.
    w.deps.github = { ...w.hands.github, start: async () => false };
    await w.drive(engine, { step: "hand-off-1", when: "after" });
    expect(await state()).toBe("github:pending");
    w.push({ [path]: content });
    await w.patrolUntilDone();
    expect(await w.row()).toMatchObject({ state: end, ...fields });
    expect(w.builds()).toEqual([]);
  });
  it("a run the reception started without the ledger's answer is found and recorded", async () => {
    await w.take();
    await w.later(5 * MIN);
    w.startRun("theme-on-demand.yml", { theme: "Alpha Net", request_id: ID, new_only: "true" });
    w.instances.delete(ID); // the Workflow was never created
    await w.later(5 * MIN);
    await w.patrol();
    expect(await w.row()).toMatchObject({ state: "github:sent", run_id: expect.any(Number) });
    await w.patrolUntilDone();
    expect(w.builds()).toHaveLength(1);
    await sound("visible");
  });
  it.each([
    [{ [`${THEMES}${SLUG}/lineage.json`]: "{}\n" }, "visible", {}],
    [{ [`${THEMES}alphanet/lineage.json`]: "{}\n" }, "alias", { alias_of: "alphanet" }],
    [{ [BLOCK_LIST]: BLOCKED }, "suppressed", {}],
  ])("develop is read again right before it: %j", async (files, end, fields) => {
    await w.take();
    failA();
    await w.drive(engine, { step: "hand-off-1", when: "before" });
    w.push(files as Record<string, string>);
    await w.drive(engine);
    await w.patrolUntilDone();
    expect(await w.row()).toMatchObject({ state: end, ...fields });
    expect(w.builds()).toEqual([]);
  });
  it("develop can not be read: it waits, and after an hour a person is asked", async () => {
    await w.take();
    failA();
    w.gh.faults = [{ path: /git\/ref\/heads\/develop/, status: 500, times: 9999 }];
    await w.drive(engine);
    for (let i = 0; i < 16; i += 1) {
      await w.later(5 * MIN);
      await w.patrol();
    }
    expect(w.builds()).toEqual([]);
    expect(await w.row()).toMatchObject({ stuck: { reason: "unreadable" } });
    expect(w.alerts).toHaveLength(1);
    // The cause is gone: the row goes on by itself.
    w.gh.faults = [];
    await w.patrolUntilDone();
    await sound("visible");
  });
  it.each([
    ["success, nothing written", "nothing", "failed"],
    ["failed", "failure", "failed"],
  ])(
    "the GitHub build ended (%s): closed, so a retry starts a new one",
    async (_n, result, end) => {
      await w.take();
      failA();
      w.results["theme-on-demand.yml"] = [result as string];
      await w.drive(engine);
      expect(await state()).toBe("github:sent");
      await w.later(8 * MIN);
      await w.patrol();
      // Lists may be behind.
      expect(await state()).toBe("github:sent");
      await w.later(6 * MIN);
      await w.patrol();
      expect(await state()).toBe(end);
      expect((await w.take(2)).claimed).toBe(true);
    },
  );
  it("handed over, on develop, not on the site: the patrol follows it to stuck", async () => {
    await w.take();
    failA();
    w.results["pages.yml"] = ["failure", "failure", "failure"];
    await w.drive(engine);
    for (let i = 0; i < 12; i += 1) {
      await w.later(5 * MIN);
      await w.patrol();
    }
    expect(await w.row()).toMatchObject({ state: "committed", stuck: { reason: "pages_failed" } });
    expect((await w.ledger("breaker")).body.breaker).toBe("open");
    expect(w.alerts.length).toBeGreaterThan(0);
  });
});

describe("the site does not show it (§19.9.8)", () => {
  const cases = [true, false];
  it.each(cases)(
    "pages.yml never started: started once after 5 minutes (alone: %s)",
    async (alone) => {
      await w.take();
      w.pagesOnPush = false;
      await w.drive(engine, alone ? { step: "apply-1", when: "after" } : undefined);
      await w.patrolUntilDone();
      expect(w.started("pages.yml")).toBe(1);
      await sound("visible");
      expect((await w.ledger("breaker")).body.breaker).toBe("closed");
    },
  );
  it.each(cases)("one failure: one re-run, no breaker (alone: %s)", async (alone) => {
    await w.take();
    w.results["pages.yml"] = ["failure"];
    await w.drive(engine, alone ? { step: "apply-1", when: "after" } : undefined);
    await w.patrolUntilDone();
    expect(w.started("pages.yml")).toBe(2);
    await sound("visible");
    expect((await w.ledger("breaker")).body.breaker).toBe("closed");
  });
  it.each(cases)(
    "two failures: stuck, breaker, alert; the next goes to GitHub (alone: %s)",
    async (alone) => {
      await w.take();
      w.results["pages.yml"] = ["failure", "failure", "failure"];
      const since = Date.now();
      await w.drive(engine, alone ? { step: "apply-1", when: "after" } : undefined);
      for (let i = 0; i < 9; i += 1) {
        await w.later(5 * MIN);
        await w.patrol();
      }
      expect(Date.now() - since).toBeGreaterThan(0);
      expect(await w.row()).toMatchObject({
        state: "committed",
        stuck: { reason: "pages_failed" },
      });
      expect(w.started("pages.yml")).toBe(2);
      // One alert, with both words of it.
      expect(w.alerts).toHaveLength(1);
      expect(w.alerts[0]).toContain("`pages_failed_twice`、`stuck: pages_failed`");
      expect(
        (
          await w.ledger("take", {
            request_id: idOf(3, "theme"),
            theme: "Other Net",
            slug: "other-net",
            setting: { v: 1, mode: "cloudflare" },
          })
        ).body,
      ).toMatchObject({ route: "github", reason: "breaker_open", new_only: true });
      // Repaired by a person: the patrol closes the row.
      w.site.add(SLUG);
      await w.later(5 * MIN);
      await w.patrol();
      expect(await state()).toBe("visible");
    },
  );
  it.each(cases)("green, but nothing deployed: one re-run (alone: %s)", async (alone) => {
    await w.take();
    w.results["pages.yml"] = ["stale"];
    await w.drive(engine, alone ? { step: "apply-1", when: "after" } : undefined);
    await w.patrolUntilDone();
    expect(w.started("pages.yml")).toBe(2);
    await sound("visible");
    expect((await w.ledger("breaker")).body.breaker).toBe("closed");
  });
  // #1148: pages.yml puts an App commit on the site first and runs the full tests
  // afterwards, so the run goes on for minutes, and may end red, with the theme live.
  const liveAfter = (ms: number) => {
    w.deps.onSite = async () => {
      const [run] = w.runs1.filter((r) => r.file === "pages.yml");
      return run !== undefined && Date.now() - run.created_at >= ms;
    };
    w.hands.onSite = w.deps.onSite;
  };
  it("live while pages.yml still runs: visible then", async () => {
    await w.take();
    liveAfter(1.5 * MIN);
    expect(await w.drive(engine)).toEqual({ outcome: "visible" });
    const run = w.runs1.find((r) => r.file === "pages.yml");
    const row = await w.row();
    expect(Number(row?.moved_at) - Number(run?.created_at)).toBeLessThan(2 * MIN);
    expect(w.started("pages.yml")).toBe(1);
    await sound("visible");
  });
  it("live, and the full tests are red only then: no re-run, no breaker, no mark", async () => {
    await w.take();
    w.results["pages.yml"] = ["failure"];
    liveAfter(1.5 * MIN);
    expect(await w.drive(engine)).toEqual({ outcome: "visible" });
    const [run] = w.runs1.filter((r) => r.file === "pages.yml");
    await w.later(10 * MIN);
    await w.patrol();
    expect(run?.conclusion).toBe("failure");
    expect(w.started("pages.yml")).toBe(1);
    await sound("visible");
    expect((await w.row())?.stuck ?? null).toBeNull();
    expect((await w.ledger("breaker")).body.breaker).toBe("closed");
  });
  it("green, and the site is 3 minutes behind: no re-run", async () => {
    await w.take();
    const done = () => w.runs1.find((r) => r.file === "pages.yml" && r.conclusion === "success");
    w.deps.onSite = async (slug) =>
      w.site.has(slug) && Date.now() - (done()?.updated_at ?? Date.now()) >= 3 * MIN;
    expect(await w.drive(engine)).toEqual({ outcome: "visible" });
    expect(w.started("pages.yml")).toBe(1);
  });
  it.each(cases)("green twice without a deploy: no third run, stuck (alone: %s)", async (alone) => {
    await w.take();
    w.results["pages.yml"] = Array(9).fill("stale");
    await w.drive(engine, alone ? { step: "apply-1", when: "after" } : undefined);
    for (let i = 0; i < 9; i += 1) {
      await w.later(5 * MIN);
      await w.patrol();
    }
    expect(w.started("pages.yml")).toBe(2);
    expect(await w.row()).toMatchObject({ state: "committed", stuck: { reason: "not_visible" } });
    expect(w.alerts).toHaveLength(1);
  });
  it.each(cases)("30 minutes and still not there (alone: %s)", async (alone) => {
    await w.take();
    w.hands.onSite = async () => false;
    w.deps.onSite = async () => false;
    await w.drive(engine, alone ? { step: "apply-1", when: "after" } : undefined);
    for (let i = 0; i < 9; i += 1) {
      await w.later(5 * MIN);
      await w.patrol();
    }
    expect(await w.row()).toMatchObject({ state: "committed", stuck: { reason: "not_visible" } });
    expect(w.alerts).toHaveLength(1);
  });
  it("the alert fails: the next round sends it", async () => {
    await w.take();
    w.hands.onSite = async () => false;
    w.deps.onSite = async () => false;
    let up = false;
    w.deps.tell = async () => {
      if (!up) throw new Error("down");
    };
    await w.drive(engine);
    expect(w.alerts).toEqual([]);
    up = true;
    await w.patrol();
    expect(w.alerts).toHaveLength(1);
  });
});

describe("PUBLISHER_ENABLED is taken away", () => {
  it("before the publish: a Workflow with its old env publishes nothing and waits; 30 minutes, then told", async () => {
    await w.take();
    await w.drive(engine, { step: "ledger-applying", when: "after" });
    w.doEnabled = false;
    w.boot();
    // Its own config still says "on".
    expect(await w.drive(engine)).toEqual({ outcome: "stuck" });
    expect(refUpdates()).toEqual([]);
    expect(w.ops).not.toContain("claim_request");
    expect(await w.row()).toMatchObject({ state: "applying", stuck: { reason: "publisher_off" } });
    expect(w.builds()).toEqual([]);
    expect(w.alerts).toHaveLength(1);
    w.doEnabled = true;
    w.boot();
    await w.patrolUntilDone();
    await sound("visible");
  });
  it("between the claim and the develop update: develop is not written", async () => {
    await w.take();
    w.losePublisher = (op) => {
      if (op === "prepare_commit") {
        w.doEnabled = false;
        w.boot();
      }
      return null;
    };
    await w.drive(engine, { step: "apply-1", when: "after" });
    expect(refUpdates()).toEqual([]);
    expect(w.has(w.develop())).toBe(false);
  });
});

describe("the end of the Publisher's request", () => {
  it("not_fast_forward after `applying`: one GitHub build, no second pair, no operator alert", async () => {
    await w.take();
    await w.drive(engine, { step: "ledger-applying", when: "after" });
    w.push({ "README.md": "2" });
    await w.drive(engine);
    expect(await w.row()).toMatchObject({
      state: "github:sent",
      handoff: { from: "applying", reason: "not_fast_forward", publisher: "failed" },
    });
    w.results["theme-on-demand.yml"] = ["failure"];
    await w.patrolUntilDone();
    await sound("failed");
    expect(w.builds()).toHaveLength(1);
    expect(w.a.starts).toHaveLength(1);
  });
  it("tries used up: the row keeps the last code, and it is not `other`", async () => {
    await w.take();
    await w.drive(engine, { step: "ledger-applying", when: "after" });
    w.gh.faults = [{ method: "POST", path: /git\/trees$/, status: 500, times: 99 }];
    await w.drive(engine);
    expect(await w.row()).toMatchObject({
      handoff: { from: "applying", reason: "publish_failed", detail: "github_500" },
    });
    expect((await w.ledger("breaker")).body.breaker).toBe("closed");
    w.gh.faults = [];
    await w.patrolUntilDone();
    await sound("visible");
  });
  it("a refusal of the proof is told at once, not after three", async () => {
    // On both sides: the breaker here, the Publisher's own finding there.
    await w.take();
    await w.drive(engine, { step: "ledger-applying", when: "after" });
    const key = [...w.shadow.data.keys()].find((k) => k.startsWith("candidates/"))!;
    w.shadow.data.set(key, "{}");
    await w.drive(engine);
    expect((await w.ledger("breaker")).body.breaker).toBe("open");
    expect(w.alerts.join()).toContain("publish_proof_refused");
    expect(JSON.stringify(w.publisherState())).toContain("prod_request_failed");
    await w.patrolUntilDone();
    expect(await state()).toBe("visible");
    expect(w.publishes()).toBe(1);
    expect(w.builds()).toHaveLength(1);
  });
  it.each([
    ["gate.json", "verdict_missing"],
    ["manifest.json", "verify_run_manifest_missing"],
  ])(
    "V's %s never came: GitHub's turn and one finding, the breaker stays closed (#1162)",
    async (file, code) => {
      await w.take();
      await w.drive(engine, { step: "ledger-applying", when: "after" });
      const key = [...w.shadow.data.keys()].find(
        (k) => k.startsWith("shadow/") && k.endsWith(`/${file}`),
      )!;
      w.shadow.data.delete(key);
      await w.drive(engine);
      expect(w.ops.filter((o) => o === "claim_request")).toHaveLength(3);
      expect(await w.row()).toMatchObject({
        state: "github:sent",
        handoff: { from: "applying", reason: "publish_failed", detail: code, publisher: "failed" },
      });
      expect((await w.ledger("breaker")).body.breaker).toBe("closed");
      const findings = w.publisherState().daily_findings;
      expect(Object.keys(findings).filter((k) => k.includes("prod_request_failed"))).toHaveLength(
        1,
      );
      await w.patrolUntilDone();
      expect(await state()).toBe("visible");
      expect(w.publishes()).toBe(1);
      expect(w.builds()).toHaveLength(1);
      expect((await w.ledger("breaker")).body.breaker).toBe("closed");
    },
  );
});

describe("after it is on the site", () => {
  it.each([
    [{ nodes: 10 }, { expand: "true", request_id: `expand-${ID}` }],
    [{ truncated: true }, { expand: "false", request_id: `arxiv-rebuild-${ID}` }],
    [
      { nodes: 10, truncated: true },
      { expand: "true", request_id: `expand-${ID}` },
    ],
  ])("%j asks for one follow-up, without new_only", async (opts, inputs) => {
    fresh(opts);
    await w.take();
    await w.drive(engine);
    expect(w.builds()).toEqual([{ theme: "Alpha Net", ...inputs }]);
  });
  it("a follow-up whose answer was lost is not started again while the list is behind", async () => {
    fresh({ nodes: 10 });
    await w.take();
    w.loseDispatch = true;
    w.lagging(90_000);
    expect(await w.drive(engine)).toEqual({ outcome: "visible" });
    expect(w.builds()).toHaveLength(1);
    expect(await w.row()).toMatchObject({ marks: { after: expect.any(Number) } });
  });
  it("nor when the Workflow is cut right after the start", async () => {
    fresh({ nodes: 10 });
    await w.take();
    w.lagging(90_000);
    expect(await w.drive(engine, { step: "after-rebuild", when: "after" })).toBe("cut");
    await w.later(30_000);
    expect(await w.drive(engine)).toEqual({ outcome: "visible" });
    expect(w.builds()).toHaveLength(1);
  });
  it("a follow-up GitHub did not take is started by the next try", async () => {
    fresh({ nodes: 10 });
    await w.take();
    let refused = 0;
    const { start } = w.hands.github;
    w.deps.github = {
      ...w.hands.github,
      start: async (file, inputs) => {
        if (file !== "theme-on-demand.yml" || refused > 0) return start(file, inputs);
        refused += 1;
        return false;
      },
    };
    await w.drive(engine);
    expect(refused).toBe(1);
    expect(w.builds()).toHaveLength(1);
  });
  it("the full tests fail: the breaker opens; a cancelled run does not count", async () => {
    await w.take();
    w.results["tests.yml"] = ["failure"];
    await w.drive(engine);
    expect(w.alerts.join()).toContain("tests_failed_after_publish");
    fresh();
    await w.take();
    w.results["tests.yml"] = ["cancelled"];
    await w.drive(engine);
    // Not a failure, but nobody knows: told by the Workflow, and not again by the patrol.
    expect(w.alerts).toHaveLength(1);
    for (let i = 0; i < 4; i += 1) {
      await w.later(5 * MIN);
      await w.patrol();
    }
    expect(w.alerts).toHaveLength(1);
    expect(w.alerts[0]).toContain("結果が分かりません");
    expect((await w.ledger("breaker")).body.breaker).toBe("closed");
  });
  it.each([
    ["success", "closed", []],
    ["failure", "open", [expect.stringContaining("tests_failed_after_publish")]],
    ["cancelled", "closed", [expect.stringContaining("結果が分かりません")]],
  ])(
    "the Workflow died while it waited for them (%s): the patrol looks",
    async (result, breaker, alerts) => {
      await w.take();
      w.results["tests.yml"] = [result as string];
      expect(await w.drive(engine, { step: "tests-1", when: "before" })).toBe("cut");
      for (let i = 0; i < 12; i += 1) {
        await w.later(5 * MIN);
        await w.patrol();
      }
      expect(w.alerts).toEqual(alerts);
      expect((await w.ledger("breaker")).body.breaker).toBe(breaker);
      expect(w.started("tests.yml")).toBe(1);
    },
  );
  it("the Workflow died first: the owner is told once that this part is missing", async () => {
    await w.take();
    await w.drive(engine, { step: "after-row", when: "before" });
    for (let i = 0; i < 12; i += 1) {
      await w.later(5 * MIN);
      await w.patrol();
    }
    expect(w.alerts).toHaveLength(1);
    expect(w.alerts[0]).toContain("tests.yml");
  });
});

it("closing the breaker is told once, and only when the opening was", async () => {
  await w.ledger("breaker_open", { reason: "x" });
  await w.patrol();
  await w.ledger("breaker_close", { seq: 1, reason: "a private reason" });
  await w.patrol();
  await w.patrol();
  expect(w.alerts).toHaveLength(2);
  expect(w.alerts[1]).toContain("閉じました");
  expect(w.alerts[1]).not.toContain("private");
  // `note` never opens an issue (alert.yml).
  expect(w.alertKinds).toEqual(["problem", "note"]);
  expect(ENDED).toContain("closed");
});

it("a row is its owner's only while the epoch is his (the survivor of the #1118 mutations)", async () => {
  await w.take();
  expect(await ownRow(w.hands, w.params)).toMatchObject({ state: "accepted", epoch: 1 });
  await w.later(10 * MIN);
  const { heartbeat_at } = (await w.row()) as { heartbeat_at: number };
  const seen = { request_id: ID, epoch: 1, state: "accepted", heartbeat_at };
  expect((await w.ledger("takeover", seen)).body).toMatchObject({ epoch: 2 });
  expect(await ownRow(w.hands, w.params)).toBeNull();
  expect(await ownRow(w.hands, { ...w.params, epoch: 2 })).toMatchObject({ epoch: 2 });
});
