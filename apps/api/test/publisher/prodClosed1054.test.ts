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
//    publish job (#1058); src reaches that job only through the operator
//    route (#1073), which gives it no channels, so it answers
//    `prod_channel_closed` (prodPublishRoute1073.test.ts runs the route,
//    test/bundle/prod-closed.mjs the built Worker).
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
    // #1065/#1067/#1073: the prod job's own ops (the inspect op only reads).
    const target = { ...prod, kind: "publish", request_id: "req-1" };
    expect(await call("claim_request", target)).toBe(400);
    expect(await call("claim", prod)).toBe(400);
    expect(
      await call("prod_publish_inspect", { request_id: "req-1", verify_run: "v", source_run: "a" }),
    ).toBe(200);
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
  // stage-4 prod publish job (prod-publish.ts) is now its one sender. #1073
  // replaced "nothing in src imports the job" by the exact chain: app →
  // routes/publisher-jobs → prod-publish-call → prod-publish → prod-commit,
  // each with one importer (no queue handler, alarm, repair, rollback or DO
  // reaches it), and by the next test: no link of the chain passes
  // channels, so the job runs with STAGE3_CHANNELS and refuses `apply`
  // before any DO, R2 or GitHub call.
  it("the prod job has one way in, the operator route; only it sends the proof", () => {
    const rel = (p: string) => p.slice(SRC.length);
    const users = srcFiles(SRC)
      .filter((p) => !p.endsWith("prod-provenance.ts"))
      .filter((p) =>
        /from "[./]*(publisher\/)?prod-provenance\.js"|proveVerifyProvenance\(/.test(
          readFileSync(p, "utf8"),
        ),
      )
      .map(rel);
    expect(users).toEqual(["publisher/prod-publish-call.ts", "publisher/prod-publish.ts"]);
    const senders = srcFiles(SRC)
      .filter((p) => !p.endsWith("prod-provenance.ts") && !p.endsWith("rules.ts"))
      .filter((p) => readFileSync(p, "utf8").includes("verify_provenance"))
      .map(rel);
    expect(senders).toEqual(["publisher/prod-publish.ts"]);
    // Any module specifier naming the file (static, side-effect or dynamic
    // import), or the names themselves.
    // (`[./]+`: a module path, not the job's name "prod-publish" in the route.)
    const reaching = (own: string, re: RegExp) =>
      srcFiles(SRC)
        .filter((p) => !p.endsWith(own))
        .filter((p) => re.test(readFileSync(p, "utf8")))
        .map(rel);
    expect(
      reaching(
        "/prod-publish.ts",
        /["'`][./]+(publisher\/)?prod-publish(\.js|\.ts)?["'`]|runProdPublish\b/,
      ),
    ).toEqual(["publisher/prod-publish-call.ts"]);
    expect(
      reaching(
        "/prod-publish-call.ts",
        /["'`][./]+(publisher\/)?prod-publish-call(\.js|\.ts)?["'`]|runProdPublishCall\b/,
      ),
    ).toEqual(["routes/publisher-jobs.ts"]);
    // The 45-minute driver has no caller at all.
    expect(reaching("/prod-publish.ts", /driveProdPublish\b|prodPublishRerunnable\b/)).toEqual([]);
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

  // #1073: what keeps the reachable job closed is one constant. Nothing the
  // route, the app or the Worker entry could be told (env, secret, header,
  // body) reaches `channels`, and no code widens the constant.
  it("no caller passes channels; the only list with prod is the rules' own set of names", () => {
    const code = (p: string) =>
      readFileSync(join(SRC, p), "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
    for (const p of ["index.ts", "app.ts", "routes/publisher-jobs.ts", "types.ts"])
      expect(code(p), p).not.toMatch(/channels|STAGE3_CHANNELS/i);
    // The call reads the job's own default, and hands its dependencies on unchanged.
    expect(code("publisher/prod-publish-call.ts").match(/channels/g)).toHaveLength(1);
    expect(code("publisher/prod-publish-call.ts")).toContain(
      "(deps.channels ?? STAGE3_CHANNELS).includes(",
    );
    const all = srcFiles(SRC).map((p) => p.slice(SRC.length));
    // `channels: …` as a value given to someone: only the DO's own rule context.
    const givers = all.filter((p) => /\bchannels:\s*(?!readonly\b)[\w["'(]/.test(code(p)));
    expect(givers).toEqual(["durable/publisher-object.ts"]);
    const lists = all.filter((p) =>
      /\[[^\]]*["']prod["'][^\]]*\]/.test(code(p).replace(/\w\[["']prod["']\]/g, "")),
    );
    expect(lists).toEqual(["publisher/rules.ts"]);
  });

  // #1073: the shadow jobs name their channel, so an open prod never hands them a prod item.
  // Every place the op's name stands (the #1075 review: also with a body from
  // a variable, or the name in one), but for comments and the answers' `stage`.
  it("every `claim` a Worker job sends is for shadow items", () => {
    const named = srcFiles(SRC).flatMap((p) => {
      const code = readFileSync(p, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "")
        .replace(/stage(?::| ===)[^;,)]*"claim"/g, "");
      return [...code.matchAll(/(\S*)\s*["'`]claim["'`]([^;]{0,26})/g)].map(
        (m) => `${p.slice(SRC.length)}: ${m[1]}|${m[2]!.replace(/\s+/g, " ").trim()}`,
      );
    });
    const sent = 'call(deps.publisher,|, { channel: "shadow" })';
    expect(named.sort()).toEqual([
      // The DO: the list of ops and the op itself.
      'durable/publisher-object.ts: "enqueue",|, "extend", "register_',
      "durable/publisher-object.ts: case|: return this.app",
      // The quota object's own `claim`, not the Publisher's.
      "durable/quota-object.ts: ReturnType<InflightBackend[|]> >",
      "durable/quota-object.ts: call(|, slug, requestId)).json()",
      `publisher/ingest-verdict.ts: ${sent}`,
      `publisher/rollback-run.ts: ${sent}`,
      `publisher/shadow-build.ts: ${sent}`,
      "routes/themes.ts: const,|, )",
    ]);
  });

  // #1067 (D-57-40): the prod rollback job has no way in at all, and it
  // alone sends a Vr's evidence.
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

  // #1065: the CI step "Production Worker bundle" reads these literals in the
  // bundle Workers Builds deploys: the driver's and the rollback job's must
  // be absent, the job's and the develop client's present (#1073: the step
  // then runs the bundle). They must stay each module's own.
  it("the bundle markers are each module's own literals", () => {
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
