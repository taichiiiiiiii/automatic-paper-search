// #947 (design 57 D-57-28): the Publisher's side of "a version whose build
// computed embeddings is published only from an x64-vnni machine".
//
// The DO's own manifest read-back (`checkVersionManifest`, §4.3 condition 4:
// prepare_commit, rollback onto, the out-of-lease repair) checks the
// manifest's `int8_kernel` for publish/rebuild versions. The prod bucket is
// bound only to the production Worker (#963 4), so neither the pipeline
// Worker nor its Container can write the field there. Old manifests (no
// field): prod refuses them, shadow keeps reading its history.

import { SERVED_EXACT_PATHS } from "@paperpilot/core/served-paths";
import { describe, expect, it } from "vitest";
import {
  checkVersionManifest,
  EMBEDDING_KINDS,
  int8KernelProblem,
  type ReleaseReader,
} from "../../src/publisher/manifest-check.js";
import { PUBLISHER_LIMITS, type VersionRow } from "../../src/publisher/rules.js";
import { themePath, World } from "./harness.js";

const SHA = "e".repeat(64);
const AGGS = [...SERVED_EXACT_PATHS];

function row(channel: "prod" | "shadow", kind: VersionRow["kind"]) {
  return {
    version_id: "v-20261227T000000Z-000947",
    channel,
    kind,
    data_commit: "a".repeat(40),
    build_epoch: 1,
    manifest_key: `releases/${channel}/20261227T000000Z-v-20261227T000000Z-000947.json`,
  } as const;
}

function reader(extra: Record<string, unknown>, channel: "prod" | "shadow"): ReleaseReader {
  const files = Object.fromEntries(AGGS.map((p) => [p, { sha256: SHA }]));
  const text = JSON.stringify({
    schema: "paperpilot-release-v1",
    version_id: "v-20261227T000000Z-000947",
    channel,
    data_commit: "a".repeat(40),
    build_epoch: 1,
    files,
    ...extra,
  });
  return { getText: async () => text, hasObject: async () => true };
}

const check = async (
  channel: "prod" | "shadow",
  kind: VersionRow["kind"],
  extra: Record<string, unknown>,
) => checkVersionManifest(row(channel, kind), reader(extra, channel));

describe("#947: the DO's manifest check refuses computed versions off x64-vnni", () => {
  it("only publish / rebuild carry computed embeddings", () => {
    expect([...EMBEDDING_KINDS].sort()).toEqual(["publish", "rebuild"]);
  });

  it("prod publish/rebuild: x64-vnni accepted; maddubs, unknown, a bad value and NO field refused", async () => {
    for (const kind of ["publish", "rebuild"] as const) {
      expect(await check("prod", kind, { int8_kernel: "x64-vnni" })).toMatchObject({
        ok: true,
        reasons: [],
      });
      for (const [extra, reason] of [
        [{ int8_kernel: "x64-maddubs" }, "int8_kernel_not_vnni"],
        [{ int8_kernel: "unknown" }, "int8_kernel_unknown"],
        [{ int8_kernel: "X64-VNNI" }, "int8_kernel_invalid"],
        [{ int8_kernel: null }, "int8_kernel_invalid"],
        [{}, "int8_kernel_unrecorded"],
      ] as const) {
        const r = await check("prod", kind, extra);
        expect(r.ok, `${kind} ${JSON.stringify(extra)}`).toBe(false);
        expect(r.reasons).toContain(reason);
      }
    }
  });

  it("shadow history stays readable: a publish manifest from before #947 passes; a recorded non-vnni does not", async () => {
    expect(await check("shadow", "publish", {})).toMatchObject({ ok: true });
    expect(await check("shadow", "publish", { int8_kernel: "x64-vnni" })).toMatchObject({
      ok: true,
    });
    for (const k of ["x64-maddubs", "unknown"]) {
      const r = await check("shadow", "publish", { int8_kernel: k });
      expect(r.ok, k).toBe(false);
    }
  });

  it("ingest / rollback compute no embeddings: any recorded class (or none) passes, only a malformed one fails", async () => {
    for (const channel of ["prod", "shadow"] as const)
      for (const kind of ["ingest", "rollback", "handback"] as const) {
        for (const extra of [{}, { int8_kernel: "x64-maddubs" }, { int8_kernel: "unknown" }])
          expect((await check(channel, kind, extra)).ok, `${channel} ${kind}`).toBe(true);
        expect((await check(channel, kind, { int8_kernel: 7 })).reasons).toContain(
          "int8_kernel_invalid",
        );
      }
  });

  it("int8KernelProblem: absent = accept or refuse as asked; the value decides otherwise", () => {
    expect(int8KernelProblem({}, "accept")).toBeNull();
    expect(int8KernelProblem({}, "refuse")).toBe("int8_kernel_unrecorded");
    expect(int8KernelProblem({ int8_kernel: "x64-vnni" }, "refuse")).toBeNull();
    expect(int8KernelProblem({ int8_kernel: "x64-maddubs" }, "accept")).toBe(
      "int8_kernel_not_vnni",
    );
    expect(int8KernelProblem({ int8_kernel: "unknown" }, "accept")).toBe("int8_kernel_unknown");
  });
});

describe("#947: on prod the refusal leaves nothing stranded (World: the real DO + the §5.1 job)", () => {
  async function bootstrap(w: World) {
    // An ingest version computes nothing: it flips with no kernel recorded.
    w.int8Kernel = undefined;
    await w.enqueueIngest();
    expect(await w.runJob()).toBe("ingest:flipped-no-commit");
  }

  it("a publish built with no recorded kernel is refused at prepare_commit (before the ref) and retried; a vnni rebuild publishes", async () => {
    const w = new World();
    await bootstrap(w);
    const before = w.pointer();
    const tipBefore = w.git.tip("develop");
    w.int8Kernel = undefined;
    await w.enqueuePublish("r947", "gamma", "gamma-body");
    expect(await w.runJob()).toBe("publish:prepare-manifest_invalid");
    expect(w.pointer()).toEqual(before);
    expect(w.git.tip("develop")).toBe(tipBefore); // the ref was never moved
    // the item is back in the queue (retry), not leased and not lost
    const pending = Object.values(w.state().queue).filter((q) => q.request_id === "r947");
    expect(pending.map((q) => q.state)).toEqual(["pending"]);
    // a maddubs build is refused the same way
    w.int8Kernel = "x64-maddubs";
    expect(await w.runJob()).toBe("publish:prepare-manifest_invalid");
    expect(w.pointer()).toEqual(before);
    // the next attempt from an x64-vnni build goes through
    w.int8Kernel = "x64-vnni";
    expect(await w.runJob()).toBe("publish:flipped");
    expect(w.servedNow()!.get(themePath("gamma"))).toBe("gamma-body");
    expect(w.state().requests.r947!.status).toBe("published");
    await w.assertInvariants();
  });

  it("when every attempt is refused the item ends failed (an alert), never in progress", async () => {
    const w = new World();
    await bootstrap(w);
    w.int8Kernel = "unknown";
    await w.enqueuePublish("r947b", "gamma", "gamma-body");
    for (let i = 0; i < PUBLISHER_LIMITS.maxAttempts + 2; i += 1) await w.runJob();
    const s = w.state();
    expect(s.requests.r947b!.status).toBe("failed");
    // terminal: neither pending nor leased (the next claim never sees it again)
    const mine = Object.values(s.queue).filter((q) => q.request_id === "r947b");
    expect(mine.map((q) => q.state)).toEqual(["failed"]);
    expect((await w.call("claim")).body.item ?? null).toBeNull();
    await w.assertInvariants();
  });

  it("a committed prod version whose manifest lost its kernel is superseded by the repair and rebuilt", async () => {
    const w = new World();
    await bootstrap(w);
    w.int8Kernel = "x64-vnni";
    await w.enqueuePublish("r947c", "gamma", "gamma-body");
    expect(await w.runJob({ crash: "before_flip" })).toBe("publish:crash-before-flip");
    const v = Object.values(w.state().versions).find(
      (x) => x.request_id === "r947c" && x.state === "committed",
    )!;
    // the manifest as an old (pre-#947) writer would have left it
    const key = w.manifestKeys.get(v.version_id)!;
    const m = JSON.parse(w.r2.manifests.get(key)!) as Record<string, unknown>;
    delete m.int8_kernel;
    w.r2.manifests.set(key, JSON.stringify(m));
    const before = w.pointer();
    w.clock.advance(PUBLISHER_LIMITS.repairGraceMs + PUBLISHER_LIMITS.leaseMs);
    const [r] = await w.pub.runRepair();
    expect(r!.body.action).toBe("superseded");
    expect(w.pointer()).toEqual(before);
    await w.drain();
    expect(w.servedNow()!.get(themePath("gamma"))).toBe("gamma-body");
    await w.assertInvariants();
  });

  it("rollback onto a prod version whose manifest has no kernel is refused (422), nothing changes", async () => {
    const w = new World();
    await bootstrap(w);
    w.int8Kernel = "x64-vnni";
    await w.enqueuePublish("r947d", "gamma", "gamma-1");
    expect(await w.runJob()).toBe("publish:flipped");
    const vp = w.pointer().version_id!;
    await w.enqueuePublish("r947e", "gamma", "gamma-2");
    expect(await w.runJob()).toBe("publish:flipped");
    const key = w.manifestKeys.get(vp)!;
    const m = JSON.parse(w.r2.manifests.get(key)!) as Record<string, unknown>;
    delete m.int8_kernel;
    w.r2.manifests.set(key, JSON.stringify(m));
    const before = w.pointer();
    const rb = await w.call("rollback", { channel: "prod", to_version_id: vp });
    expect(rb.status).toBe(422);
    expect(JSON.stringify(rb.body)).toContain("int8_kernel_unrecorded");
    expect(w.pointer()).toEqual(before);
    await w.assertInvariants();
  });
});
