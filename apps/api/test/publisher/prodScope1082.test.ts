// #1082 (design 57 §19.8.11): exactly what is open on prod. It replaces
// prodClosed1054.test.ts ("prod stays closed"): every pin of that file still
// stands, but for the three DO ops of the operator's publish job.
//  - the DO takes prod in `enqueue_container` and `claim_request` of a
//    publish, and in `ref_observed` under that item's own lease. Every other
//    op (public or internal: rollback, plain enqueue and claim, ingest,
//    rebuild, the rollback's operator ops and reads, the pointer read)
//    refuses prod as before;
//  - the pointer read and the Pages Function serve shadow only;
//  - the stage-3 commit client refuses every write to develop;
//  - every other operator job input refuses a prod channel / key;
//  - the out-of-lease repair never flips a prod Container version without
//    the proof;
//  - the publish job has one way in, the operator route, which passes no
//    channels (prodPublishRoute1073.test.ts runs it, test/bundle/prod-scope.mjs
//    the built Worker);
//  - a shadow sequence answers and stores the same bytes as with prod closed.
// This test reads only apps/api/src (no data file).

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  PROD_PUBLISH_CHANNELS,
  PUBLISHER_INTERNAL_OPS,
  PUBLISHER_OPS,
  Publisher,
  STAGE3_CHANNELS,
} from "../../src/durable/publisher-object.js";
import { SERVING_CHANNELS } from "../../src/pages-function/entry.js";
import { assertStage3Write, STAGE3_REF } from "../../src/publisher/commit-client.js";
import { parseReplayInput } from "../../src/publisher/replay-verdict.js";
import { parseRollbackRunInput } from "../../src/publisher/rollback-run.js";
import {
  applyRepair,
  CHANNEL_REF,
  type Channel,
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

/** The DO as production builds it (no `channels`), or with every op on one list. */
function world(channels?: readonly Channel[], stored: Record<string, unknown> = {}) {
  let clock = T0;
  let n = 0;
  const mem = memoryState();
  for (const [key, row] of Object.entries(stored)) mem.data.set(key, row);
  const publisher = new Publisher(
    mem.state,
    {},
    {
      now: () => clock,
      newId: () => `id${String(n++)}`,
      ...(channels ? { channels } : {}),
    },
  );
  const call = async (op: string, body: unknown = {}) => {
    const r = await publisher.fetch(
      new Request(`https://publisher.internal/${op}`, {
        method: op === "state" ? "GET" : "POST",
        headers: { "content-type": "application/json" },
        ...(op === "state" ? {} : { body: JSON.stringify(body) }),
      }),
    );
    return { status: r.status, body: (await r.json()) as Record<string, unknown> };
  };
  return {
    call,
    publisher,
    rows: () => JSON.stringify([...mem.data]),
    later: (ms: number) => {
      clock += ms;
    },
  };
}

const publishItem = (channel: Channel, id = "req-1") => ({
  channel,
  kind: "publish",
  request_id: id,
  payload: { slug: "alpha", event_time: new Date(T0).toISOString() },
});
const target = (id = "req-1") => ({ channel: "prod", kind: "publish", request_id: id });

describe("#1082: prod is open for the operator's publish job only", () => {
  it("the lists: the publish job's has prod, every other one is shadow", () => {
    expect(PROD_PUBLISH_CHANNELS).toEqual(["shadow", "prod"]);
    expect(STAGE3_CHANNELS).toEqual(["shadow"]);
    expect(SERVING_CHANNELS).toEqual(["shadow"]);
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

  it("the DO: the publish job's enqueue and claim answer; every other op that names prod refuses", async () => {
    const V = "v-20261228T000000Z-000001";
    const prod = { channel: "prod" };
    const refused: Array<[string, unknown, number, string]> = [
      ["enqueue", publishItem("prod"), 400, "channel_not_allowed"],
      ["enqueue", { ...prod, kind: "ingest" }, 400, "channel_not_allowed"],
      ["enqueue", { ...prod, kind: "rebuild" }, 400, "channel_not_allowed"],
      ["enqueue", { ...prod, kind: "handback" }, 400, "channel_not_allowed"],
      ["enqueue", { ...prod, kind: "rollback" }, 400, "channel_not_allowed"],
      ["enqueue_container", { ...prod, kind: "ingest" }, 400, "channel_not_allowed"],
      ["enqueue_container", { ...prod, kind: "rebuild" }, 400, "channel_not_allowed"],
      ["enqueue_container", { ...prod, kind: "rollback" }, 400, "channel_not_allowed"],
      ["claim", prod, 400, "channel_not_allowed"],
      [
        "claim_request",
        { ...prod, kind: "rollback", rollback_id: "r-1" },
        400,
        "channel_not_allowed",
      ],
      ["claim_request", { ...prod, kind: "rebuild", request_id: "req-1" }, 400, "bad_claim_target"],
      ["rollback", { ...prod, to_version_id: V }, 400, "channel_not_allowed"],
      ["clear_rollback_hold", { ...prod, rollback_id: "r-1" }, 400, "channel_not_allowed"],
      ["prod_rollback_inspect", { rollback_id: "r-1" }, 409, "channel_not_allowed"],
      ["prod_rollback_inspect", { to_version_id: V }, 409, "channel_not_allowed"],
      ["pointer_read", prod, 400, "bad_channel"],
    ];
    const w = world();
    expect((await w.call("enqueue", {})).status).toBe(400); // the first write of the empty tables
    const empty = w.rows();
    for (const [op, body, status, error] of refused) {
      const r = await w.call(op, body);
      expect([r.status, r.body.error], `${op} ${JSON.stringify(body)}`).toEqual([status, error]);
    }
    expect(w.rows()).toBe(empty);

    expect((await w.call("enqueue_container", publishItem("prod"))).status).toBe(200);
    // The same refusals with a prod item waiting: none of them reaches it.
    const waiting = w.rows();
    for (const [op, body, status, error] of refused) {
      const r = await w.call(op, body);
      expect([r.status, r.body.error], `${op} ${JSON.stringify(body)}`).toEqual([status, error]);
    }
    expect(w.rows()).toBe(waiting);
    // Neither the public claim nor a shadow job's takes it.
    expect((await w.call("claim")).body).toMatchObject({
      item: null,
      reason: "channel_not_allowed",
    });
    expect((await w.call("claim", { channel: "shadow" })).body).toMatchObject({
      item: null,
      reason: "empty",
    });
    const mine = await w.call("claim_request", target());
    expect(mine.body.item).toMatchObject({ channel: "prod", kind: "publish", request_id: "req-1" });
    // The operator's state view lists shadow's holds only, as before.
    expect((await w.call("state")).body.holds).toEqual({ shadow: [] });
  });

  // A record the closed ops could never have made: each still refuses it.
  it("the operator's ops on a prod rollback record refuse, whatever its state", async () => {
    for (const state of ["reverting", "held", "stuck"]) {
      const record = { rollback_id: "r-1", channel: "prod", state, queue_item_id: "gone" };
      const w = world(undefined, { "rollback:r-1": record });
      for (const op of ["mark_rollback_stuck", "retry_rollback"]) {
        const r = await w.call(op, { rollback_id: "r-1", force: true });
        expect([r.status, r.body.error], `${op} ${state}`).toEqual([400, "channel_not_allowed"]);
      }
      expect(JSON.parse(w.rows())).toContainEqual(["rollback:r-1", record]);
    }
  });

  it("ref_observed takes prod under the prod publish item's lease only", async () => {
    const commits = { [SHA("a")]: true };
    const w = world();
    await w.call("enqueue_container", publishItem("shadow", "shadow-run-1"));
    const shadow = (await w.call("claim", { channel: "shadow" })).body.lease_id;
    expect(typeof shadow).toBe("string");
    const before = w.rows();
    const crossed = await w.call("ref_observed", { lease_id: shadow, channel: "prod", commits });
    expect([crossed.status, crossed.body.error]).toEqual([400, "channel_not_allowed"]);
    expect(
      (await w.call("ref_observed", { lease_id: "none", channel: "prod", commits })).status,
    ).toBe(409);
    expect(w.rows()).toBe(before);

    const p = world();
    await p.call("enqueue_container", publishItem("prod"));
    const lease = (await p.call("claim_request", target())).body.lease_id;
    const own = await p.call("ref_observed", { lease_id: lease, channel: "prod", commits });
    expect(own).toMatchObject({ status: 200, body: { commits: { [SHA("a")]: "not_in_ledger" } } });
    p.later(16 * 60_000); // the lease ran out
    expect(
      (await p.call("ref_observed", { lease_id: lease, channel: "prod", commits })).status,
    ).toBe(409);
  });

  it("the ops' list is what the tests above went through", () => {
    // A new op must be placed: does it name a channel, and may it name prod?
    const byLeaseOrId = [
      "extend",
      "register_version",
      "ledger_created",
      "prepare_commit",
      "ref_updated",
      "abandon",
      "flip",
      "done",
      "defer",
      "exclude_theme",
      "register_version_internal",
      "done_internal",
      "drill_skip_flip",
      "record_ingest_verdict",
      "rollback_plan_input",
    ];
    const noChannel = [
      "ack_daily_findings",
      "reset_daily_anchor",
      "state",
      "daily_check_input",
      "record_daily_check",
      "record_ingest_shadow",
      "precheck_ingest_shadow",
      "record_replay",
      "record_replay_gap",
      "prod_publish_inspect",
      "rollback_run_precheck",
    ];
    const named = [
      "enqueue",
      "enqueue_container",
      "claim",
      "claim_request",
      "ref_observed",
      "rollback",
      "clear_rollback_hold",
      "mark_rollback_stuck",
      "retry_rollback",
      "prod_rollback_inspect",
      "pointer_read",
    ];
    expect([...PUBLISHER_OPS, ...PUBLISHER_INTERNAL_OPS].sort()).toEqual(
      [...byLeaseOrId, ...noChannel, ...named].sort(),
    );
  });

  it("without the job nothing starts: the ops by lease refuse, the alarm makes no prod row", async () => {
    const w = world();
    for (const op of ["register_version_internal", "flip", "done_internal", "exclude_theme"])
      expect((await w.call(op, { lease_id: "none", version_id: "v", slug: "alpha" })).status).toBe(
        409,
      );
    await w.publisher.alarm();
    const s = (await w.call("state")).body as {
      pointer: Record<string, unknown>;
      cursor: Record<string, unknown>;
      queue: unknown[];
    };
    expect(s.pointer.prod ?? null).toBeNull();
    expect(s.cursor.prod ?? null).toBeNull();
    expect(s.queue).toEqual([]);
  });

  it("shadow: the same answers and rows, byte for byte, as with prod closed", async () => {
    const run = async (channels?: readonly Channel[]) => {
      const w = world(channels);
      const seen: string[] = [];
      const step = async (op: string, body?: unknown) => {
        const r = await w.call(op, body);
        seen.push(JSON.stringify([op, r, w.rows()]));
        return r.body;
      };
      await step("enqueue_container", publishItem("shadow", "shadow-run-1"));
      await step("enqueue_container", {
        channel: "shadow",
        kind: "ingest",
        payload: { slot: "shadow-0", run_id: "i-1", manifest_key: "x" },
      });
      await step("enqueue", { channel: "shadow", kind: "rebuild", payload: { slug: "alpha" } });
      const lease_id = (await step("claim", { channel: "shadow" })).lease_id;
      await step("ref_observed", { lease_id, channel: "shadow", commits: { [SHA("a")]: false } });
      await step("extend", { lease_id });
      await step("done", { lease_id, outcome: "retry" });
      await step("claim_request", { ...target("shadow-run-1"), channel: "shadow" });
      const again = (await step("claim")).lease_id;
      await step("defer", { lease_id: again, reason: "code_drift" });
      await step("rollback", { channel: "shadow", to_version_id: "v-20261228T000000Z-000001" });
      await step("pointer_read", { channel: "shadow" });
      for (let i = 0; i < 10; i += 1) {
        w.later(5 * 60_000);
        await w.publisher.alarm();
      }
      await step("state");
      return seen;
    };
    expect(await run()).toEqual(await run(STAGE3_CHANNELS));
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

  // The one chain: app → routes/publisher-jobs → prod-publish-call →
  // prod-publish → prod-commit, each with one importer (no queue handler,
  // alarm, repair, rollback or DO reaches it). No link passes channels.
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
      // theme-route/publish.ts: the type of the outcome (pinned below).
    ).toEqual(["publisher/prod-publish-call.ts", "theme-route/publish.ts"]);
    expect(reaching("/prod-publish.ts", /runProdPublish\b/)).toEqual([
      "publisher/prod-publish-call.ts",
    ]);
    expect(
      reaching(
        "/prod-publish-call.ts",
        /["'`][./]+(publisher\/)?prod-publish-call(\.js|\.ts)?["'`]|runProdPublishCall\b/,
      ),
    ).toEqual(["routes/publisher-jobs.ts", "theme-route/drive.ts", "theme-route/publish.ts"]);
    // #1108 (design 57 §19.9.12): the second place that may publish, a visitor's
    // request. One module calls it; the Workflow's visitor part and the patrol use
    // that module, a rehearsal's part (drive.ts) does not.
    expect(reaching("/prod-publish-call.ts", /runRoutedPublish\b/)).toEqual([
      "theme-route/publish.ts",
    ]);
    expect(reaching("/theme-route/publish.ts", /\bpublishOnce\b/)).toEqual([
      "theme-route/patrol-visitor.ts",
      "theme-route/visitor.ts",
    ]);
    for (const p of ["theme-route/drive.ts", "theme-route/preflight.ts", "theme-route/pair.ts"])
      expect(readFileSync(join(SRC, p), "utf8")).not.toMatch(
        /from "\.\/(?:visitor|visitor-deps|publish|handoff|github|site|after)\.js"/,
      );
    // #1108: the Workflow takes the check alone; the call that can `apply` stays
    // the operator route's.
    expect(reaching("/prod-publish-call.ts", /runProdPublishCall\b/)).toEqual([
      "routes/publisher-jobs.ts",
    ]);
    expect(readFileSync(join(SRC, "theme-route/drive.ts"), "utf8")).toMatch(
      /import \{ checkProdPublish \} from "\.\.\/publisher\/prod-publish-call\.js"/,
    );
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

  // #1082: what opens prod is one constant with three readers. Nothing the
  // route, the app or the Worker entry could be told (env, secret, header,
  // body) reaches `channels`.
  it("no caller passes channels; the opening constant has three readers, the rollback job is not one", () => {
    const code = (p: string) =>
      readFileSync(join(SRC, p), "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
    for (const p of ["index.ts", "app.ts", "routes/publisher-jobs.ts", "types.ts"])
      expect(code(p), p).not.toMatch(/channels|STAGE3_CHANNELS/i);
    // The call reads the job's own default, and hands its dependencies on unchanged.
    expect(code("publisher/prod-publish-call.ts").match(/channels/g)).toHaveLength(1);
    expect(code("publisher/prod-publish-call.ts")).toContain(
      "(deps.channels ?? PROD_PUBLISH_CHANNELS).includes(",
    );
    const all = srcFiles(SRC).map((p) => p.slice(SRC.length));
    // `channels: …` as a value given to someone: only the DO's own rule context.
    const givers = all.filter((p) => /\bchannels:\s*(?!readonly\b)[\w["'(]/.test(code(p)));
    expect(givers).toEqual(["durable/publisher-object.ts"]);
    const lists = all.filter((p) =>
      /\[[^\]]*["']prod["'][^\]]*\]/.test(code(p).replace(/\w\[["']prod["']\]/g, "")),
    );
    // The opening constant, and the rules' own set of names.
    expect(lists).toEqual(["durable/publisher-object.ts", "publisher/rules.ts"]);
    const readers = (name: string) => all.filter((p) => new RegExp(`\\b${name}\\b`).test(code(p)));
    expect(readers("PROD_PUBLISH_CHANNELS")).toEqual([
      "durable/publisher-object.ts",
      "publisher/prod-publish-call.ts",
      "publisher/prod-publish.ts",
    ]);
    expect(readers("STAGE3_CHANNELS")).toEqual([
      "durable/publisher-object.ts",
      "publisher/prod-rollback.ts",
    ]);
    expect(code("publisher/prod-rollback.ts")).toContain("deps.channels ?? STAGE3_CHANNELS");
    // In the DO: the three ops of the job, each behind its own condition.
    const scoped = [...code("durable/publisher-object.ts").matchAll(/this\.publishCtx\((.*?)\),/g)];
    expect(scoped.map((m) => m[1])).toEqual([
      'body.kind === "publish"',
      'body.kind === "publish"',
      "this.holdsProdPublish(lease)",
    ]);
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
