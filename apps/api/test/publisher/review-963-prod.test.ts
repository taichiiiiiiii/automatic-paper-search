// #963 3・4 (design 57 D-57-23 ★, stage 4 prerequisites):
//  4. the prod channel has its own private release bucket
//     (`paperpilot-releases-prod`, binding PROD_RELEASES_BUCKET) that only the
//     production Worker binds — never the pipeline Worker — and the DO reads
//     each channel's manifests from that channel's bucket only.
//  3. a prod version is built only from a fresh T: T descends from the
//     base_tip of the version the prod pointer serves, and is at most
//     PROD_FRESHNESS_LIMITS behind the develop tip (commits and time). The
//     job proves it on GitHub (`proveProdFreshness`) and passes the proof
//     through the internal op only; the DO re-checks it at register, ledger,
//     flip and the out-of-lease repair. Shadow is unchanged.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { Publisher } from "../../src/durable/publisher-object.js";
import { GitHubReader } from "../../src/publisher/commit-client.js";
import { createInstallationToken } from "../../src/publisher/github-app.js";
import {
  checkVersionManifest,
  RELEASE_BUCKET_BINDING,
  type ReleaseReader,
  releaseBucketOf,
} from "../../src/publisher/manifest-check.js";
import { ProdFreshnessRefusal, proveProdFreshness } from "../../src/publisher/prod-freshness.js";
import {
  applyRepair,
  claim,
  emptyPublisherState,
  enqueue,
  flip,
  ledgerCreated,
  PROD_FRESHNESS_LIMITS,
  type PublisherState,
  prepareCommit,
  type RuleContext,
  refUpdated,
  registerVersion,
  registerVersionInternal,
  registerVersionPublic,
} from "../../src/publisher/rules.js";
import { parseJsonc } from "../helpers/jsonc.js";
import { FakeGitHub } from "./fake-github.js";
import { GATE_FILES, GATE_TREE, memoryState, passedGate, World } from "./harness.js";

const apiRoot = fileURLToPath(new URL("../../", import.meta.url));
const readJsonc = (name: string) =>
  parseJsonc(readFileSync(`${apiRoot}${name}`, "utf8")) as Record<string, unknown>;

const PROD_BUCKET = "paperpilot-releases-prod";
const SHADOW_BUCKET = "paperpilot-pipeline-shadow";

describe("#963 4: a separate private releases bucket for prod", () => {
  it("only the production Worker binds it; shadow keeps the pipeline's bucket", () => {
    expect(readJsonc("wrangler.jsonc").r2_buckets).toEqual([
      { binding: "RELEASES_BUCKET", bucket_name: SHADOW_BUCKET },
      { binding: "PROD_RELEASES_BUCKET", bucket_name: PROD_BUCKET },
    ]);
    // The pipeline Worker (and the Container behind it) can never write prod releases.
    const pipelineText = readFileSync(`${apiRoot}wrangler.pipeline.jsonc`, "utf8");
    expect(pipelineText).not.toContain(PROD_BUCKET);
    expect(pipelineText).not.toContain("PROD_RELEASES_BUCKET");
    expect(readJsonc("wrangler.pipeline.jsonc").r2_buckets).toEqual([
      { binding: "SHADOW_R2", bucket_name: SHADOW_BUCKET },
    ]);
    expect(readFileSync(`${apiRoot}wrangler.preview.jsonc`, "utf8")).not.toContain(PROD_BUCKET);
  });

  it("each channel reads its own binding; no fallback from one to the other", () => {
    expect(RELEASE_BUCKET_BINDING).toEqual({
      shadow: "RELEASES_BUCKET",
      prod: "PROD_RELEASES_BUCKET",
    });
    const shadow = { name: "shadow" };
    const prod = { name: "prod" };
    expect(releaseBucketOf({ RELEASES_BUCKET: shadow, PROD_RELEASES_BUCKET: prod }, "prod")).toBe(
      prod,
    );
    expect(releaseBucketOf({ RELEASES_BUCKET: shadow }, "prod")).toBeUndefined();
    expect(releaseBucketOf({ PROD_RELEASES_BUCKET: prod }, "shadow")).toBeUndefined();
  });

  it("the DO checks a prod manifest in the prod bucket only (a shadow-bucket copy fails closed)", async () => {
    const reads: string[] = [];
    const bucket = (name: string, has: boolean) => ({
      get: async (key: string) => {
        reads.push(`${name}:get`);
        return has ? { text: async () => `not json ${key}` } : null;
      },
      head: async () => {
        reads.push(`${name}:head`);
        return has ? {} : null;
      },
    });
    const pub = new Publisher(memoryState().state as never, {
      RELEASES_BUCKET: bucket("shadow", true),
      PROD_RELEASES_BUCKET: bucket("prod", false),
    });
    const readers = (pub as unknown as { readers: Record<string, ReleaseReader | null> }).readers;
    const v = {
      version_id: "v-20261226T000000Z-000001",
      channel: "prod",
      manifest_key: "releases/prod/20261226T000000Z-v-20261226T000000Z-000001.json",
    } as never;
    const prodCheck = await checkVersionManifest(v, readers.prod ?? null);
    expect(prodCheck.ok).toBe(false);
    expect(reads).toEqual(["prod:get"]);
    reads.length = 0;
    await checkVersionManifest(v, readers.shadow ?? null);
    expect(reads).toEqual(["shadow:get"]);
    // Without a prod binding the prod reader is null (fails closed); shadow is unaffected.
    const onlyShadow = new Publisher(memoryState().state as never, {
      RELEASES_BUCKET: bucket("shadow", true),
    });
    const r2 = (onlyShadow as unknown as { readers: Record<string, unknown> }).readers;
    expect(r2.prod).toBeNull();
    expect(r2.shadow).not.toBeNull();
  });
});

// ------------------------------------------------------------- DO rules

const T0 = Date.UTC(2026, 11, 26);
const SHA = (c: string) => c.repeat(40);
const OK = { ok: true, reasons: [], files_sha256: GATE_FILES };
const A = SHA("a");
const B = SHA("b");
const X = SHA("c");
const HOUR = 60 * 60_000;
const vid = (n: number) => `v-20261226T000000Z-${n.toString(16).padStart(6, "0")}`;
const mkey = (n: number, channel = "prod") => `releases/${channel}/20261226T000000Z-${vid(n)}.json`;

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

const fresh = (over: Record<string, unknown> = {}) => ({
  pointer_base: null as string | null,
  develop_tip: A,
  behind_by: 0,
  behind_ms: 0,
  ...over,
});

/** A claimed prod publish job (empty state unless `s` is given). */
function claimed(s: PublisherState = emptyPublisherState(), now = T0) {
  const c = ctxAt(now);
  enqueue(s, c, {
    kind: "publish",
    channel: "prod",
    request_id: `p${Object.keys(s.queue).length}`,
    payload: { event_time: "2026-12-26T00:00:00Z" },
  });
  const cl = claim(s, c).body;
  return { s, c, lease: cl.lease_id as string, epoch: cl.epoch as number, claimBody: cl };
}

const reg = (tip: string, extra: Record<string, unknown> = {}) => ({
  version_id: vid(1),
  base_tip: tip,
  will_commit: true,
  themes: ["gamma"],
  gate: passedGate(tip, "publish"),
  ...extra,
});

describe("#963 3 (D-57-23): register_version on prod needs a fresh T", () => {
  it("no proof → 409 prod_freshness_required, no version row; the public op cannot send one", () => {
    const j = claimed();
    expect(registerVersion(j.s, j.c, j.lease, reg(A))).toMatchObject({
      status: 409,
      body: { error: "prod_freshness_required" },
    });
    expect(registerVersionPublic(j.s, j.c, j.lease, reg(A))).toMatchObject({
      status: 409,
      body: { error: "prod_freshness_required" },
    });
    expect(
      registerVersionPublic(j.s, j.c, j.lease, reg(A, { prod_freshness: fresh() })),
    ).toMatchObject({ status: 400, body: { error: "internal_proof_field" } });
    expect(Object.keys(j.s.versions)).toHaveLength(0);
  });

  it("the internal op with a proof registers and stores it with the DO's clock", () => {
    const j = claimed();
    const r = registerVersionInternal(
      j.s,
      j.c,
      j.lease,
      reg(A, { cursor_from: null, prod_freshness: fresh() }),
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(j.s.versions[vid(1)]!.prod_freshness).toEqual({ ...fresh(), checked_at: T0 });
  });

  it("the claim names the pointer version's base_tip; a proof against another base is pointer_moved", () => {
    const s = emptyPublisherState();
    s.versions[vid(9)] = { version_id: vid(9), channel: "prod", base_tip: B } as never;
    s.pointer.prod = { version_id: vid(9), epoch: 0 };
    const j = claimed(s);
    expect(j.claimBody.pointer_base_tip).toBe(B);
    // An old ancestor / a side branch: the job compared against nothing, or another base.
    for (const pb of [null, X]) {
      expect(
        registerVersion(j.s, j.c, j.lease, reg(A, { prod_freshness: fresh({ pointer_base: pb }) })),
      ).toMatchObject({ status: 409, body: { error: "pointer_moved", pointer_base: B } });
    }
    expect(
      registerVersion(j.s, j.c, j.lease, reg(A, { prod_freshness: fresh({ pointer_base: B }) }))
        .status,
    ).toBe(200);
  });

  it("too far behind the develop tip (commits) or too old (time) is refused", () => {
    const N = PROD_FRESHNESS_LIMITS.maxBehindCommits;
    const H = PROD_FRESHNESS_LIMITS.maxBehindMs;
    const run = (n: number, ms: number) => {
      const j = claimed();
      return registerVersion(
        j.s,
        j.c,
        j.lease,
        reg(A, { prod_freshness: fresh({ develop_tip: B, behind_by: n, behind_ms: ms }) }),
      );
    };
    expect(run(N, H).status).toBe(200);
    expect(run(N + 1, 0)).toMatchObject({ status: 409, body: { error: "tip_too_far_behind" } });
    expect(run(1, H + 1)).toMatchObject({ status: 409, body: { error: "tip_too_old" } });
  });

  it("a malformed proof is 400 bad_prod_freshness", () => {
    for (const bad of [
      fresh({ develop_tip: B }), // behind 0 but T is not the tip
      fresh({ behind_by: 2 }), // behind but T is the tip
      fresh({ behind_ms: 5 }), // T is the tip with an age
      fresh({ develop_tip: B, behind_by: 1, behind_ms: -1 }),
      fresh({ develop_tip: B, behind_by: 1.5 }),
      fresh({ pointer_base: "nope" }),
      "fresh",
    ]) {
      const j = claimed();
      expect(registerVersion(j.s, j.c, j.lease, reg(A, { prod_freshness: bad }))).toMatchObject({
        status: 400,
        body: { error: "bad_prod_freshness" },
      });
    }
  });

  it("shadow is unchanged: no proof needed, and a prod proof on shadow is refused", () => {
    const s = emptyPublisherState();
    const c = ctxAt(T0);
    enqueue(s, c, { kind: "ingest", channel: "shadow" });
    const lease = claim(s, c).body.lease_id as string;
    const base = {
      version_id: vid(1),
      base_tip: A,
      will_commit: true,
      gate: passedGate(A, "ingest"),
    };
    expect(
      registerVersion(s, c, lease, { ...base, prod_freshness: fresh() } as never),
    ).toMatchObject({ status: 400, body: { error: "prod_freshness_not_prod" } });
    expect(registerVersion(s, c, lease, base).status).toBe(200);
  });
});

describe("#963 3: the age keeps counting until the flip (ledger, flip, repair)", () => {
  function registered(behindMs = 0) {
    const j = claimed();
    const f =
      behindMs === 0 ? fresh() : fresh({ develop_tip: B, behind_by: 1, behind_ms: behindMs });
    expect(registerVersion(j.s, j.c, j.lease, reg(A, { prod_freshness: f })).status).toBe(200);
    return j;
  }
  const at = (j: ReturnType<typeof claimed>, now: number) => ({ ...j.c, now });

  it("ledger_created refuses a T that went stale since register (no commit on develop)", () => {
    const j = registered(HOUR);
    j.s.queue[Object.keys(j.s.queue)[0]!]!.lease_until = T0 + 10 * HOUR;
    const led = (now: number) =>
      ledgerCreated(j.s, at(j, now), j.lease, {
        version_id: vid(1),
        commit_sha: X,
        parent_shas: [A],
        commit_tree: GATE_TREE,
      });
    expect(led(T0 + HOUR + 1)).toMatchObject({ status: 409, body: { error: "tip_too_old" } });
    expect(j.s.versions[vid(1)]!.publisher_commit).toBeNull();
    expect(led(T0 + HOUR).status).toBe(200);
  });

  it("flip refuses once behind_ms + time since the check passes the limit", () => {
    const j = registered();
    j.s.queue[Object.keys(j.s.queue)[0]!]!.lease_until = T0 + 10 * HOUR;
    const c = at(j, T0);
    expect(
      ledgerCreated(j.s, c, j.lease, {
        version_id: vid(1),
        commit_sha: X,
        parent_shas: [A],
        commit_tree: GATE_TREE,
      }).status,
    ).toBe(200);
    expect(
      prepareCommit(j.s, c, j.lease, { version_id: vid(1), manifest_key: mkey(1) }, OK).status,
    ).toBe(200);
    expect(refUpdated(j.s, c, j.lease, { version_id: vid(1) }).status).toBe(200);
    const late = at(j, T0 + PROD_FRESHNESS_LIMITS.maxBehindMs + 1);
    expect(flip(j.s, late, j.lease, { version_id: vid(1), expected_epoch: j.epoch })).toMatchObject(
      { status: 409, body: { error: "tip_too_old" } },
    );
    expect(j.s.pointer.prod?.version_id ?? null).toBeNull();
    expect(flip(j.s, c, j.lease, { version_id: vid(1), expected_epoch: j.epoch }).status).toBe(200);
  });

  it("the out-of-lease repair supersedes a stale committed version and enqueues a rebuild (forward path)", () => {
    const j = registered();
    const c = at(j, T0);
    ledgerCreated(j.s, c, j.lease, {
      version_id: vid(1),
      commit_sha: X,
      parent_shas: [A],
      commit_tree: GATE_TREE,
    });
    prepareCommit(j.s, c, j.lease, { version_id: vid(1), manifest_key: mkey(1) }, OK);
    expect(refUpdated(j.s, c, j.lease, { version_id: vid(1) }).status).toBe(200);
    // the job died before the flip: the repair finds X on develop
    const r = applyRepair(j.s, at(j, T0 + 3 * HOUR), vid(1), OK);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ action: "superseded" });
    expect(r.body.reasons).toContain("9: tip_too_old");
    expect(r.body.rebuild_item_id).toBeTruthy();
    expect(j.s.versions[vid(1)]!.state).toBe("superseded");
  });
});

describe("#963 3: a prod World — normal jobs pass, a rollback to an old version is not blocked", () => {
  it("publish → (3 h later) rollback to Vp → the pointer is back on Vp; the rollback job builds from the tip", async () => {
    const w = new World();
    await w.enqueueIngest();
    expect(await w.runJob()).toBe("ingest:flipped-no-commit");
    const vp = w.pointer().version_id!;
    await w.enqueuePublish("add", "gamma", "gamma-1");
    expect(await w.runJob()).toBe("publish:flipped");
    w.clock.advance(3 * HOUR);
    const rb = await w.call("rollback", { channel: "prod", to_version_id: vp });
    expect(rb.status, JSON.stringify(rb.body)).toBe(200);
    expect(w.pointer().version_id).toBe(vp);
  });

  it("a job whose T is no longer fresh is refused at register and builds again from the tip", async () => {
    const w = new World();
    await w.enqueueIngest();
    expect(await w.runJob()).toBe("ingest:flipped-no-commit");
    await w.enqueuePublish("p1", "gamma", "gamma-1");
    const c = await w.call("claim");
    const lease = c.body.lease_id as string;
    const T = w.git.tip("develop");
    for (let i = 0; i < PROD_FRESHNESS_LIMITS.maxBehindCommits + 1; i += 1)
      w.git.writeDevelop({ "apps/pipeline/src/x.ts": `code-${i}` }, "human");
    const r = await w.registerAsJob({
      lease_id: lease,
      version_id: w.newVersionId(),
      base_tip: T,
      will_commit: true,
      themes: ["gamma"],
      gate: passedGate(T, "publish"),
    });
    expect(r).toMatchObject({ status: 409, body: { error: "tip_too_far_behind" } });
  });
});

// ------------------------------------------------------------- job side

const REPO = { owner: "owner", repo: "repo" };

async function reader(gh: FakeGitHub): Promise<GitHubReader> {
  const token = await createInstallationToken({
    fetch: gh.fetch,
    appJwt: "a.b.c",
    installationId: "7",
    repo: REPO,
    scope: "read",
  });
  return new GitHubReader(gh.fetch, token, REPO);
}

describe("#963 3: proveProdFreshness (the job's GitHub compare)", () => {
  function develop() {
    const gh = new FakeGitHub();
    const c0 = gh.seedCommit([], { "a.txt": "0" }, { date: "2026-12-26T00:00:00Z" });
    const c1 = gh.seedCommit([c0], { "a.txt": "1" }, { date: "2026-12-26T00:10:00Z" });
    const c2 = gh.seedCommit([c1], { "a.txt": "2" }, { date: "2026-12-26T00:40:00Z" });
    gh.refs.set("heads/develop", c2);
    return { gh, c0, c1, c2 };
  }
  const code = async (p: Promise<unknown>) => {
    try {
      await p;
      return "ok";
    } catch (e) {
      return e instanceof ProdFreshnessRefusal ? e.code : String(e);
    }
  };

  it("T = the tip: behind 0; T behind: commits and develop's time span", async () => {
    const { gh, c0, c1, c2 } = develop();
    const r = await reader(gh);
    expect(await proveProdFreshness(r, { pointerBase: c0, tip: c2 })).toEqual({
      pointer_base: c0,
      develop_tip: c2,
      behind_by: 0,
      behind_ms: 0,
    });
    expect(await proveProdFreshness(r, { pointerBase: c0, tip: c1 })).toEqual({
      pointer_base: c0,
      develop_tip: c2,
      behind_by: 1,
      behind_ms: 30 * 60_000,
    });
    expect(await proveProdFreshness(r, { pointerBase: null, tip: c0 })).toMatchObject({
      behind_by: 2,
      behind_ms: 40 * 60_000,
    });
  });

  it("refuses an old ancestor of the pointer base, a side branch, a T off develop", async () => {
    const { gh, c0, c1, c2 } = develop();
    const side = gh.seedCommit([c0], { "a.txt": "side" }, { date: "2026-12-26T00:20:00Z" });
    const r = await reader(gh);
    // older than what the pointer serves (an ancestor of its base)
    expect(await code(proveProdFreshness(r, { pointerBase: c1, tip: c0 }))).toBe(
      "tip_not_after_pointer",
    );
    // beside the pointer base
    expect(await code(proveProdFreshness(r, { pointerBase: c1, tip: side }))).toBe(
      "tip_not_after_pointer",
    );
    // descends from the base but is not on develop
    expect(await code(proveProdFreshness(r, { pointerBase: c0, tip: side }))).toBe(
      "tip_not_on_develop",
    );
    expect(await code(proveProdFreshness(r, { pointerBase: c2, tip: c2 }))).toBe("ok");
  });

  it("refuses too many commits or too long behind the tip", async () => {
    const { gh, c2 } = develop();
    let head = c2;
    for (let i = 0; i < PROD_FRESHNESS_LIMITS.maxBehindCommits + 1; i += 1)
      head = gh.seedCommit([head], { "a.txt": `n${i}` }, { date: "2026-12-26T00:41:00Z" });
    gh.refs.set("heads/develop", head);
    const r = await reader(gh);
    expect(await code(proveProdFreshness(r, { pointerBase: null, tip: c2 }))).toBe(
      "tip_too_far_behind",
    );
    const late = develop();
    const c3 = late.gh.seedCommit([late.c2], { "a.txt": "3" }, { date: "2026-12-26T03:00:01Z" });
    late.gh.refs.set("heads/develop", c3);
    expect(
      await code(proveProdFreshness(await reader(late.gh), { pointerBase: null, tip: late.c0 })),
    ).toBe("tip_too_old");
  });

  it("its proof is what the DO accepts", async () => {
    const { gh, c0, c1 } = develop();
    const proof = await proveProdFreshness(await reader(gh), { pointerBase: null, tip: c1 });
    const j = claimed();
    expect(
      registerVersionInternal(
        j.s,
        j.c,
        j.lease,
        reg(c1, { cursor_from: null, prod_freshness: proof }),
      ).status,
    ).toBe(200);
    expect(proof.pointer_base).toBeNull();
    expect(c0).not.toBe(c1);
  });
});
