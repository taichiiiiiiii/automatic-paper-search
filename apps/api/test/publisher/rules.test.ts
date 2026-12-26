// design 57 §4 rules as pure functions: the queue (one lease, priorities,
// merged ingests, starvation guard), the §5.1 step order as a step-function
// test (ledger → manifest → ref → flip; nothing else is accepted), the
// pointer CAS, the S1/S3 rollback plan, and the storage row round trip.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { fromRows, toRows } from "../../src/durable/publisher-object.js";
import { planRollbackRevert } from "../../src/publisher/plans.js";
import {
  AUDITED_SLUGS,
  claim,
  done,
  emptyPublisherState,
  enqueue,
  excludeTheme,
  flip,
  ledgerCreated,
  nextItem,
  PUBLISHER_LIMITS,
  type PublisherState,
  prepareCommit,
  type RuleContext,
  refUpdated,
  registerVersion,
} from "../../src/publisher/rules.js";
import { GATE_FILES, GATE_TREE, passedGate, prodFresh } from "./harness.js";

const T0 = Date.UTC(2026, 11, 21);
const SHA = (c: string) => c.repeat(40);
// #884: a manifest whose files digest equals the passed verdict's (GATE_FILES).
const OK = { ok: true, reasons: [], files_sha256: GATE_FILES };

function ctxAt(now: number, channels: RuleContext["channels"] = ["prod"]): RuleContext {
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

function vid(n: number) {
  return `v-20261221T000000Z-${n.toString(16).padStart(6, "0")}`;
}
function mkey(n: number, channel = "prod") {
  return `releases/${channel}/20261221T000000Z-${vid(n)}.json`;
}

describe("queue (§4.2)", () => {
  it("merges ingests (at most one pending per channel) and rebuilds per slug", () => {
    const s = emptyPublisherState();
    const c = ctxAt(T0);
    const a = enqueue(s, c, { kind: "ingest", channel: "prod" });
    const b = enqueue(s, c, { kind: "ingest", channel: "prod" });
    expect(b.body).toMatchObject({ merged: true, item_id: a.body.item_id });
    const r1 = enqueue(s, c, { kind: "rebuild", channel: "prod", payload: { slug: "s" } });
    const r2 = enqueue(s, c, { kind: "rebuild", channel: "prod", payload: { slug: "s" } });
    const r3 = enqueue(s, c, { kind: "rebuild", channel: "prod", payload: { slug: "t" } });
    expect(r2.body.item_id).toBe(r1.body.item_id);
    expect(r3.body.item_id).not.toBe(r1.body.item_id);
    expect(Object.keys(s.queue)).toHaveLength(3);
  });

  it("orders rollback > publish (FIFO) > rebuild > ingest, and lets a 30-min ingest overtake publishes once", () => {
    const s = emptyPublisherState();
    const c = ctxAt(T0);
    enqueue(s, c, { kind: "ingest", channel: "prod" });
    enqueue(s, c, { kind: "rebuild", channel: "prod" });
    enqueue(s, c, {
      kind: "publish",
      channel: "prod",
      request_id: "p1",
      payload: { event_time: "2026-12-21T00:00:00Z" },
    });
    enqueue(s, c, {
      kind: "publish",
      channel: "prod",
      request_id: "p2",
      payload: { event_time: "2026-12-21T00:00:00Z" },
    });
    expect(nextItem(s, T0)!.request_id).toBe("p1");
    expect(nextItem(s, T0 + PUBLISHER_LIMITS.ingestStarveMs)!.kind).toBe("ingest");
  });

  it("dedupes a publish by request id and requires its freeze time", () => {
    const s = emptyPublisherState();
    const c = ctxAt(T0);
    expect(enqueue(s, c, { kind: "publish", channel: "prod", request_id: "p" }).status).toBe(400);
    enqueue(s, c, {
      kind: "publish",
      channel: "prod",
      request_id: "p",
      payload: { event_time: "2026-12-21T00:00:00Z" },
    });
    const again = enqueue(s, c, {
      kind: "publish",
      channel: "prod",
      request_id: "p",
      payload: { event_time: "2026-12-21T00:00:00Z" },
    });
    expect(again.body.merged).toBe(true);
  });

  it("refuses the prod channel in a stage-3 (shadow-only) deployment, and rollback via enqueue", () => {
    const s = emptyPublisherState();
    expect(enqueue(s, ctxAt(T0, ["shadow"]), { kind: "ingest", channel: "prod" }).status).toBe(400);
    expect(enqueue(s, ctxAt(T0), { kind: "rollback", channel: "prod" }).status).toBe(400);
  });

  it("an audited theme cannot be excluded (G4 → unattributable)", () => {
    const s = emptyPublisherState();
    const c = ctxAt(T0);
    enqueue(s, c, { kind: "ingest", channel: "prod" });
    const lease = claim(s, c).body.lease_id;
    for (const slug of AUDITED_SLUGS) {
      expect(excludeTheme(s, c, lease, { slug, reason: "G2" }).status).toBe(409);
    }
    expect(excludeTheme(s, c, lease, { slug: "plain", reason: "G2" }).body.requeued).toBe(true);
    expect(excludeTheme(s, c, lease, { slug: "plain", reason: "G2" }).body.requeued).toBe(false);
  });

  it("AUDITED_SLUGS is exactly the theme collections of the audit fixtures", () => {
    const text = readFileSync(
      new URL("../../../../data/config/lineage-audit-fixtures-v1.json", import.meta.url),
      "utf8",
    );
    const fixtures = JSON.parse(text) as { collections: { collection_id: string }[] };
    const themes = fixtures.collections
      .map((c) => c.collection_id)
      .filter((id) => id.startsWith("theme:"))
      .map((id) => id.slice("theme:".length))
      .sort();
    expect([...AUDITED_SLUGS].sort()).toEqual(themes);
  });
});

describe("§5.1 step order as a step function (ledger → manifest → ref → flip)", () => {
  function setup(): { s: PublisherState; c: RuleContext; lease: unknown; epoch: number } {
    const s = emptyPublisherState();
    const c = ctxAt(T0);
    enqueue(s, c, {
      kind: "publish",
      channel: "prod",
      request_id: "p",
      payload: { event_time: "2026-12-21T00:00:00Z" },
    });
    const r = claim(s, c);
    return { s, c, lease: r.body.lease_id, epoch: r.body.epoch as number };
  }

  type Step = "register" | "ledger" | "prepare" | "ref" | "flip";
  const STEPS: Step[] = ["register", "ledger", "prepare", "ref", "flip"];
  function run(x: ReturnType<typeof setup>, step: Step, opts: { manifestOk?: boolean } = {}) {
    const { s, c, lease, epoch } = x;
    switch (step) {
      case "register":
        return registerVersion(s, c, lease, {
          version_id: vid(1),
          base_tip: SHA("a"),
          will_commit: true,
          themes: ["gamma"],
          gate: passedGate(SHA("a"), "publish"),
          ...prodFresh(s, SHA("a")),
        });
      case "ledger":
        return ledgerCreated(s, c, lease, {
          version_id: vid(1),
          commit_sha: SHA("b"),
          parent_shas: [SHA("a")],
          commit_tree: GATE_TREE,
        });
      case "prepare":
        return prepareCommit(
          s,
          c,
          lease,
          { version_id: vid(1), manifest_key: mkey(1) },
          opts.manifestOk === false ? { ok: false, reasons: ["missing"] } : OK,
        );
      case "ref":
        return refUpdated(s, c, lease, { version_id: vid(1) });
      case "flip":
        return flip(s, c, lease, { version_id: vid(1), expected_epoch: epoch });
    }
  }

  it("accepts the steps only in the §5.1 order; every out-of-order step is refused without effect", () => {
    const x = setup();
    for (let i = 0; i < STEPS.length; i += 1) {
      for (const later of STEPS.slice(i + 1)) {
        if (i === 0 && later !== "register") {
          // before register the version does not exist
          expect(run(x, later).status, `${later} before register`).toBeGreaterThanOrEqual(400);
          continue;
        }
        const snapshot = JSON.stringify(x.s);
        const r = run(x, later);
        expect(r.status, `${later} before ${STEPS[i]}`).toBeGreaterThanOrEqual(400);
        expect(JSON.stringify(x.s), `${later} must not change the state`).toBe(snapshot);
      }
      expect(run(x, STEPS[i]!).status, STEPS[i]).toBe(200);
    }
    const v = x.s.versions[vid(1)]!;
    expect(v.state).toBe("flipped");
    expect(x.s.pointer.prod).toEqual({ version_id: vid(1), epoch: 1 });
    expect(x.s.ledger[SHA("b")]!.state).toBe("on_ref");
  });

  it("a commit-less version (data_commit = T) goes register → manifest → flip and can never get a commit", () => {
    const x = setup();
    registerVersion(x.s, x.c, x.lease, {
      version_id: vid(2),
      base_tip: SHA("a"),
      will_commit: false,
      gate: passedGate(SHA("a"), "publish"),
      ...prodFresh(x.s, SHA("a")),
    });
    expect(
      ledgerCreated(x.s, x.c, x.lease, {
        version_id: vid(2),
        commit_sha: SHA("b"),
        parent_shas: [SHA("a")],
      }).body.error,
    ).toBe("registered_without_commit");
    expect(
      prepareCommit(x.s, x.c, x.lease, { version_id: vid(2), manifest_key: mkey(2) }, OK).body
        .state,
    ).toBe("built");
    expect(refUpdated(x.s, x.c, x.lease, { version_id: vid(2) }).status).toBe(409);
    expect(flip(x.s, x.c, x.lease, { version_id: vid(2), expected_epoch: x.epoch }).status).toBe(
      200,
    );
    expect(x.s.versions[vid(2)]!.data_commit).toBe(SHA("a"));
  });

  it("a manifest that does not read back keeps the version `built`: no ref update, no flip (N1)", () => {
    const x = setup();
    run(x, "register");
    run(x, "ledger");
    expect(run(x, "prepare", { manifestOk: false }).status).toBe(422);
    expect(x.s.versions[vid(1)]!.state).toBe("built");
    expect(run(x, "ref").status).toBe(409);
    expect(run(x, "flip").status).toBe(409);
  });

  it("the ledger row needs the tip it was built from as its parent (§5.4 cursor rule)", () => {
    const x = setup();
    run(x, "register");
    const r = ledgerCreated(x.s, x.c, x.lease, {
      version_id: vid(1),
      commit_sha: SHA("b"),
      parent_shas: [SHA("c")],
      commit_tree: GATE_TREE,
    });
    expect(r.body.error).toBe("parent_is_not_base_tip");
  });

  it("shadow commits have two parents [cf/shadow tip, T]", () => {
    const s = emptyPublisherState();
    const c = ctxAt(T0, ["shadow"]);
    enqueue(s, c, { kind: "ingest", channel: "shadow" });
    const lease = claim(s, c).body.lease_id;
    registerVersion(s, c, lease, {
      version_id: vid(1),
      base_tip: SHA("a"),
      will_commit: true,
      gate: passedGate(SHA("a"), "ingest"),
    });
    expect(
      ledgerCreated(s, c, lease, {
        version_id: vid(1),
        commit_sha: SHA("b"),
        parent_shas: [SHA("a")],
        commit_tree: GATE_TREE,
      }).status,
    ).toBe(409);
    expect(
      ledgerCreated(s, c, lease, {
        version_id: vid(1),
        commit_sha: SHA("b"),
        parent_shas: [SHA("d"), SHA("a")],
        commit_tree: GATE_TREE,
      }).status,
    ).toBe(200);
    expect(s.ledger[SHA("b")]!.ref).toBe("refs/heads/cf/shadow");
  });

  it("the flip is a CAS on the epoch", () => {
    const x = setup();
    for (const step of STEPS.slice(0, 4)) run(x, step);
    x.s.pointer.prod!.epoch += 1; // a rollback/repair moved it
    expect(run(x, "flip").body.error).toBe("epoch_mismatch");
    expect(done(x.s, x.c, x.lease, { outcome: "retry" }).status).toBe(200);
    expect(x.s.queue[Object.keys(x.s.queue)[0]!]!.state).toBe("pending");
  });
});

describe("planRollbackRevert (S1/S3)", () => {
  const p = (slug: string) => `data/published/themes/${slug}/lineage.json`;
  const agg = "data/published/themes/themes-manifest.json";

  it("reverts only what the bad versions changed; aggregates are rebuilt, not copied", () => {
    const plan = planRollbackRevert({
      target: { [p("a")]: "a1", [p("b")]: "b1", [agg]: "m1" },
      bad: [
        {
          version_id: "vb",
          kind: "publish",
          parent_files: { [p("a")]: "a1", [p("b")]: "b1", [agg]: "m1" },
          files: { [p("a")]: "a1", [p("b")]: "b2", [p("n")]: "n1", [agg]: "m2" },
        },
      ],
      tip: { [p("a")]: "a-gh", [p("b")]: "b2", [p("n")]: "n1", [agg]: "m3" },
    });
    expect(plan.restore).toEqual({ [p("b")]: "b1" });
    // #802 D-57-16: never removed; the added theme is held
    expect(plan.would_delete).toEqual([p("n")]);
    expect(plan.held_slugs).toEqual(["n"]);
    expect(plan.refuse).toEqual([]);
    expect(plan.requeue_slugs).toEqual([]);
  });

  it("#802: {modify A, add B} restores A and holds B whole; an audited theme's side files restore", () => {
    const f = (slug: string) => `data/published/themes/${slug}/feed.xml`;
    const plan = planRollbackRevert({
      target: {
        [p("a")]: "a1",
        [f("b")]: "bf1",
        [p("flash-attention")]: "fa1",
        [f("flash-attention")]: "ff1",
      },
      bad: [
        {
          version_id: "vb",
          kind: "ingest",
          parent_files: {
            [p("a")]: "a1",
            [f("b")]: "bf1",
            [p("flash-attention")]: "fa1",
            [f("flash-attention")]: "ff1",
          },
          files: {
            [p("a")]: "a2",
            [f("b")]: "bf2",
            [p("b")]: "b-new",
            [p("flash-attention")]: "fa1",
            [f("flash-attention")]: "ff2",
          },
        },
      ],
      tip: {
        [p("a")]: "a2",
        [f("b")]: "bf2",
        [p("b")]: "b-new",
        [p("flash-attention")]: "fa1",
        [f("flash-attention")]: "ff2",
      },
    });
    // b's feed is not restored either: b is held whole (no mix of Vp and the bad version)
    expect(plan.restore).toEqual({ [p("a")]: "a1", [f("flash-attention")]: "ff1" });
    expect(plan.would_delete).toEqual([p("b")]);
    expect(plan.held_slugs).toEqual(["b"]);
    expect(plan.refuse).toEqual([]);
  });

  it("logs a conflict when a later good version changed the same path, Vp still wins", () => {
    const plan = planRollbackRevert({
      target: { [p("b")]: "b1" },
      bad: [
        {
          version_id: "vb",
          kind: "ingest",
          parent_files: { [p("b")]: "b1" },
          files: { [p("b")]: "b2" },
        },
      ],
      later_good: [
        {
          version_id: "vg",
          kind: "publish",
          parent_files: { [p("b")]: "b2" },
          files: { [p("b")]: "b3" },
        },
      ],
      tip: { [p("b")]: "b3" },
    });
    expect(plan.restore).toEqual({ [p("b")]: "b1" });
    expect(plan.conflicts).toEqual([{ path: p("b"), version_ids: ["vg"] }]);
    expect(plan.requeue_slugs).toEqual(["b"]);
  });

  it("refuses (step 3) an audited theme changed since Vp and a path a human removed after the bad version", () => {
    const plan = planRollbackRevert({
      target: { [p("flash-attention")]: "fa1", [p("c")]: "c1" },
      bad: [
        {
          version_id: "vb",
          kind: "ingest",
          parent_files: { [p("flash-attention")]: "fa1", [p("c")]: "c1" },
          files: { [p("flash-attention")]: "fa2", [p("c")]: "c2" },
        },
      ],
      tip: { [p("flash-attention")]: "fa2" },
    });
    expect(plan.refuse.map((r) => r.path)).toEqual([p("c"), p("flash-attention")]);
  });

  it("a one-theme rollback touches only that theme", () => {
    const plan = planRollbackRevert({
      target: { [p("a")]: "a1", [p("b")]: "b1" },
      bad: [
        {
          version_id: "vb",
          kind: "publish",
          parent_files: { [p("a")]: "a1", [p("b")]: "b1" },
          files: { [p("a")]: "a2", [p("b")]: "b2" },
        },
      ],
      tip: { [p("a")]: "a2", [p("b")]: "b2" },
      slug: "a",
    });
    expect(plan.restore).toEqual({ [p("a")]: "a1" });
  });
});

describe("storage rows", () => {
  it("toRows/fromRows round-trips every table", () => {
    const s = emptyPublisherState();
    const c = ctxAt(T0);
    enqueue(s, c, {
      kind: "publish",
      channel: "prod",
      request_id: "p",
      payload: { event_time: "2026-12-21T00:00:00Z" },
    });
    const lease = claim(s, c).body.lease_id;
    expect(
      registerVersion(s, c, lease, {
        version_id: vid(1),
        base_tip: SHA("a"),
        will_commit: true,
        themes: ["g"],
        gate: passedGate(SHA("a"), "publish"),
        ...prodFresh(s, SHA("a")),
      }).status,
    ).toBe(200);
    expect(
      ledgerCreated(s, c, lease, {
        version_id: vid(1),
        commit_sha: SHA("b"),
        parent_shas: [SHA("a")],
        commit_tree: GATE_TREE,
      }).status,
    ).toBe(200);
    excludeTheme(s, c, lease, { slug: "h", reason: "G2" });
    s.alerts.push({ seq: 99, at: T0, kind: "x", channel: "prod", detail: "d" });
    s.unattributable.prod = { since: T0, detail: "G5" };
    s.cursor.prod = SHA("a");
    expect(fromRows(toRows(s))).toEqual(s);
  });
});
