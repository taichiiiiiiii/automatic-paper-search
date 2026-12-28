// #1054 (design 57 §19.6 PR-e): prod stays closed after the provenance rule
// replaced the `CONTAINER_OUTPUT_PROTECTED` tripwire. Pins, each on the
// guard that holds TODAY (not on the new rule):
//  - the DO's channels are STAGE3_CHANNELS = shadow: no op (public or
//    internal) creates a prod queue item, version, pointer or cursor, and the
//    rollback op refuses prod;
//  - the pointer read and the Pages Function serve shadow only;
//  - the commit client refuses every write to develop (the prod ref);
//  - every operator job input refuses a prod channel / key;
//  - the out-of-lease repair never flips a prod Container version without
//    the proof, and with no prod release reader nothing flips at all;
//  - no production module sends `verify_provenance` but the stage-4 prod
//    publish job (#1058), and nothing in src reaches that job.
// This test reads only apps/api/src (no data file).

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { Publisher, STAGE3_CHANNELS } from "../../src/durable/publisher-object.js";
import { assertStage3Write, STAGE3_REF } from "../../src/publisher/commit-client.js";
import { parseReplayInput } from "../../src/publisher/replay-verdict.js";
import { parseRollbackRunInput } from "../../src/publisher/rollback-run.js";
import {
  applyRepair,
  CHANNEL_REF,
  emptyPublisherState,
  type VersionRow,
} from "../../src/publisher/rules.js";
import { parseShadowBuildInput } from "../../src/publisher/shadow-build.js";
import { POINTER_READ_CHANNELS } from "../../src/routes/publisher-pointer.js";
import { GATE_FILES, memoryState, passedGate } from "./harness.js";

const T0 = Date.UTC(2026, 11, 28, 3, 0, 0);
const SHA = (c: string) => c.repeat(40);
const SRC = fileURLToPath(new URL("../../src/", import.meta.url));

function srcFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...srcFiles(p));
    else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
}

describe("#1054: prod stays closed", () => {
  it("the DO's channels, the pointer read and the prod ref are what they were", () => {
    expect(STAGE3_CHANNELS).toEqual(["shadow"]);
    expect(POINTER_READ_CHANNELS).toEqual(["shadow"]);
    expect(CHANNEL_REF.prod).toBe("refs/heads/develop");
    expect(STAGE3_REF).toBe("refs/heads/cf/shadow");
  });

  it("the commit client refuses every write to develop", () => {
    const base = "/repos/o/r";
    expect(() =>
      assertStage3Write(base, "PATCH", `${base}/git/refs/heads/develop`, {
        sha: SHA("1"),
        force: false,
      }),
    ).toThrow();
    expect(() =>
      assertStage3Write(base, "POST", `${base}/git/refs`, {
        ref: "refs/heads/develop",
        sha: SHA("1"),
      }),
    ).toThrow();
    expect(() => assertStage3Write(base, "PUT", `${base}/contents/x`, {})).toThrow();
    expect(() => assertStage3Write(base, "POST", `${base}/merges`, {})).toThrow();
  });

  it("no DO op creates anything on prod (public and internal ops, the rollback op)", async () => {
    const { state } = memoryState();
    const publisher = new Publisher(state, {}, { now: () => T0 });
    const call = async (op: string, body: unknown) => {
      const r = await publisher.fetch(
        new Request(`https://publisher.internal/${op}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
      return r.status;
    };
    const prod = { channel: "prod" };
    const publish = {
      ...prod,
      kind: "publish",
      request_id: "req-1",
      payload: { slug: "alpha", event_time: new Date(T0).toISOString() },
    };
    expect(await call("enqueue", publish)).toBe(400);
    expect(await call("enqueue_container", publish)).toBe(400);
    expect(await call("enqueue", { ...prod, kind: "ingest" })).toBe(400);
    expect(await call("enqueue_container", { ...prod, kind: "ingest" })).toBe(400);
    expect(await call("rollback", { ...prod, to_version_id: "v-20261228T000000Z-000001" })).toBe(
      400,
    );
    // nothing to claim, so nothing to register, commit or flip
    expect(await call("claim", {})).not.toBe(500);
    expect(
      await call("register_version_internal", {
        lease_id: "none",
        version_id: "v-20261228T000000Z-000001",
        base_tip: SHA("1"),
        will_commit: true,
        cursor_from: null,
        verify_provenance: {},
      }),
    ).toBe(409);
    await publisher.alarm();
    const s = await (
      await publisher.fetch(new Request("https://publisher.internal/state", { method: "GET" }))
    ).json();
    expect((s as { pointer: Record<string, unknown> }).pointer.prod ?? null).toBeNull();
    expect((s as { cursor: Record<string, unknown> }).cursor.prod ?? null).toBeNull();
    expect((s as { queue: unknown[] }).queue).toEqual([]);
  });

  it("every operator job input refuses prod", () => {
    const ok = {
      slot: "shadow-0",
      run_id: "r1",
      manifest_key: "releases/shadow/20261228T000000Z-v-20261228T000000Z-000001.json",
    };
    expect(() => parseShadowBuildInput({ ...ok, channel: "prod" })).toThrow();
    expect(() => parseRollbackRunInput({ ...ok, channel: "prod", rollback_id: "r-x" })).toThrow();
    expect(() => parseReplayInput({ ...ok, promoted: SHA("1"), channel: "prod" })).toThrow();
  });

  it("the repair never flips a prod Container version without the proof", () => {
    const s = emptyPublisherState();
    const v: VersionRow = {
      version_id: "v-20261228T000000Z-000001",
      channel: "prod",
      kind: "publish",
      state: "committed",
      base_tip: SHA("1"),
      data_commit: SHA("2"),
      publisher_commit: SHA("2"),
      build_epoch: 0,
      queue_item_id: "gone",
      lease_id: "l",
      request_id: "shadow-run-x",
      manifest_key: "releases/prod/20261228T000000Z-v-20261228T000000Z-000001.json",
      themes: ["alpha"],
      will_commit: true,
      created_at: T0 - 3_600_000,
      committed_at: T0 - 3_600_000,
      flipped_at: null,
      flip_seq: null,
      built_seq: 0,
      gate: { ...passedGate(SHA("1"), "publish"), passed: true } as never,
      aggregates_unverified: [],
      container: true,
    };
    s.versions[v.version_id] = v;
    const r = applyRepair(
      s,
      { now: T0, newId: () => "id1", channels: ["shadow", "prod"] },
      v.version_id,
      { ok: true, reasons: [], files_sha256: GATE_FILES },
    );
    expect(r.body).toMatchObject({ action: "superseded" });
    expect((r.body as { reasons: string[] }).reasons).toContain(
      "10: container_verdict_unprotected",
    );
    expect(s.pointer.prod?.version_id ?? null).toBeNull();
  });

  // #1058 replaced the pin "the proof builder has no caller in src": the
  // stage-4 prod publish job (prod-publish.ts) is now its one caller. The pin
  // that replaces it is at least as strong: the builder's only caller, and
  // the only sender of the proof, is that job; NOTHING in src imports the
  // job or its develop client (no route, queue handler, alarm, repair or
  // rollback reaches them); and with production defaults the job refuses
  // before any DO, R2 or GitHub call (prodPublish1058.test.ts runs it).
  it("no production module sends the proof: only the unreachable prod job calls its builder", () => {
    const rel = (p: string) => p.slice(SRC.length);
    const users = srcFiles(SRC)
      .filter((p) => !p.endsWith("prod-provenance.ts"))
      .filter((p) =>
        /from "[./]*(publisher\/)?prod-provenance\.js"|proveVerifyProvenance\(/.test(
          readFileSync(p, "utf8"),
        ),
      )
      .map(rel);
    expect(users).toEqual(["publisher/prod-publish.ts"]);
    const senders = srcFiles(SRC)
      .filter((p) => !p.endsWith("prod-provenance.ts") && !p.endsWith("rules.ts"))
      .filter((p) => readFileSync(p, "utf8").includes("verify_provenance"))
      .map(rel);
    expect(senders).toEqual(["publisher/prod-publish.ts"]);
    // Any module specifier naming the file (static, side-effect or dynamic
    // import), or the names themselves.
    const reachers = srcFiles(SRC)
      .filter((p) => !p.endsWith("prod-publish.ts"))
      .filter((p) =>
        /["'`][./]*(publisher\/)?prod-publish(\.js|\.ts)?["'`]|runProdPublish\b|driveProdPublish\b|prodPublishRerunnable\b/.test(
          readFileSync(p, "utf8"),
        ),
      )
      .map(rel);
    expect(reachers).toEqual([]);
    const clientUsers = srcFiles(SRC)
      .filter((p) => !p.endsWith("prod-commit.ts"))
      .filter((p) =>
        /["'`][./]*(publisher\/)?prod-commit(\.js|\.ts)?["'`]|ProdCommitClient\b/.test(
          readFileSync(p, "utf8"),
        ),
      )
      .map(rel);
    expect(clientUsers).toEqual(["publisher/prod-publish.ts", "publisher/prod-rollback.ts"]);
  });

  // #1067 (D-57-40): the prod rollback job is as unreachable as the publish
  // job, and it alone sends a Vr's evidence.
  it("nothing in src reaches the prod rollback job; only it sends the rollback evidence", () => {
    const rel = (p: string) => p.slice(SRC.length);
    const reachers = srcFiles(SRC)
      .filter((p) => !p.endsWith("prod-rollback.ts"))
      .filter((p) =>
        /["'`][./]*(publisher\/)?prod-rollback(\.js|\.ts)?["'`]|runProdRollback\b|planProdRollback\b|readPublished\b/.test(
          readFileSync(p, "utf8"),
        ),
      )
      .map(rel);
    expect(reachers).toEqual([]);
    const senders = srcFiles(SRC)
      .filter((p) => !p.endsWith("rules.ts"))
      .filter((p) => readFileSync(p, "utf8").includes("rollback_evidence"))
      .map(rel);
    expect(senders).toEqual(["publisher/prod-rollback.ts"]);
  });

  // #1065: the CI step "Production Worker bundle" refuses these literals in
  // the bundle Workers Builds deploys. They must stay the job's, the
  // driver's and the develop client's own (else the check is vacuous or
  // refuses a reachable module).
  it("the bundle markers are the closed job's own literals", () => {
    const rel = (p: string) => p.slice(SRC.length);
    const owners: Record<string, string> = {
      prod_publish_other_item: "publisher/prod-publish.ts",
      "prod-publish-driver": "publisher/prod-publish.ts",
      "the prod commit client": "publisher/prod-commit.ts",
      "prod-rollback-job": "publisher/prod-rollback.ts",
    };
    for (const [marker, owner] of Object.entries(owners)) {
      const hits = srcFiles(SRC)
        .filter((p) => readFileSync(p, "utf8").includes(marker))
        .map(rel);
      expect(hits).toEqual([owner]);
    }
  });
});
