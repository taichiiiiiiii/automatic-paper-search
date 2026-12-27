// #999 (design 57 §7 in its stage-3 form, D-57-25/26): the shadow rollback job
// and the A3 drill end to end — finished pipeline runs (an ingest-form run and
// a theme build) in a fake private bucket, the REAL Publisher DO (in-memory
// storage, reading that bucket through RELEASES_BUCKET), the fake GitHub with
// a contents: write App token. Every terminal path of the rollback job ends
// the item and the record (never `reverting` without a live item); prod and
// the public ops never reach the job or the drill.
//
// Paths are built from SERVED_REPO_PREFIX (this test reads no repo file, so
// it stays out of the gate's data-only test selection, G8).
import { createHash, generateKeyPairSync } from "node:crypto";
import {
  isServedRepoPath,
  SERVED_EXACT_PATHS,
  SERVED_REPO_PREFIX,
  servedFilesDigestText,
  servedThemeSlug,
} from "@paperpilot/core/served-paths";
import { beforeEach, describe, expect, it } from "vitest";
import {
  fromRows,
  PUBLISHER_INTERNAL_OPS,
  PUBLISHER_OPS,
  Publisher,
  type PublisherBackend,
} from "../../src/durable/publisher-object.js";
import { PUBLISHER_REPO, publisherAppConfig } from "../../src/publisher/app-config.js";
import { allowListProblems } from "../../src/publisher/commit-client.js";
import { runIngestVerdict } from "../../src/publisher/ingest-verdict.js";
import {
  PLAN_INPUT_MISSING,
  parseRollbackRunInput,
  RESTORE_NEEDS_CANDIDATE_GATE,
  runRollbackRun,
} from "../../src/publisher/rollback-run.js";
import {
  containerVerdictJob,
  drillSkipFlip,
  emptyPublisherState,
  GATE_IDS,
  GATE_VERDICT_SCHEMA,
  PUBLISHER_LIMITS,
  type PublisherState,
  type QueueItem,
  ROLLBACK_JOB_CHANNEL,
  type RollbackRecord,
  rollbackPlanInput,
  rollbackRunPrecheck,
  type VersionRow,
} from "../../src/publisher/rules.js";
import { type ReleaseBucket, runShadowBuild } from "../../src/publisher/shadow-build.js";
import { createPublisherHandler } from "../../src/routes/publisher.js";
import { createPublisherJobsHandler } from "../../src/routes/publisher-jobs.js";
import type { Env } from "../../src/types.js";
import { FakeGitHub } from "./fake-github.js";
import { memoryState } from "./harness.js";

const KEY = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
}).privateKey;
const APP_ENV = {
  PUBLISHER_ENABLED: "1",
  GITHUB_APP_PRIVATE_KEY: KEY,
  GITHUB_APP_ID: "6393265",
  GITHUB_APP_INSTALLATION_ID: "197390234",
};
const BOT = "paperpilot-publisher-taichiiiiiiii[bot]";
const ALPHA = `${SERVED_REPO_PREFIX}themes/alpha/lineage.json`;
const BETA = `${SERVED_REPO_PREFIX}themes/beta/lineage.json`;
const GAMMA = `${SERVED_REPO_PREFIX}themes/gamma/lineage.json`;
const SLOT = "shadow-0";
const EVENT = "2026-12-26T00:00:00Z";
const MIN = 60_000;

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const gitBlob = (s: string) =>
  createHash("sha1")
    .update(`blob ${Buffer.byteLength(s, "utf8")}\0`)
    .update(s, "utf8")
    .digest("hex");

class FakeBucket implements ReleaseBucket {
  data = new Map<string, Uint8Array>();
  set(key: string, text: string) {
    this.data.set(key, new TextEncoder().encode(text));
  }
  async get(key: string) {
    const b = this.data.get(key);
    if (!b) return null;
    return {
      text: async () => new TextDecoder().decode(b),
      arrayBuffer: async () => b.slice().buffer as ArrayBuffer,
    };
  }
  async head(key: string) {
    return this.data.has(key) ? { key } : null;
  }
  async put(key: string, value: string, options?: { onlyIf?: Headers }) {
    if (options?.onlyIf?.get("if-none-match") === "*" && this.data.has(key)) return null;
    this.set(key, value);
    return { key };
  }
}

let gh: FakeGitHub;
let bucket: FakeBucket;
let storage: ReturnType<typeof memoryState>;
let pub: Publisher;
let publisher: PublisherBackend;
let clock: number;
/** develop: c0 → C (the tip the shadow versions are built from). */
let c0: string;
let C: string;
/** A hook run on every GitHub request (fault timing: e.g. move the clock at the ref update). */
let onRequest: (method: string, path: string) => void;

const state = (): PublisherState => fromRows(new Map(storage.data));
const repoWrites = () =>
  gh.requests.filter((r) => r.method !== "GET" && r.path.startsWith("/repos/"));
const shadowTip = () => gh.refs.get("heads/cf/shadow");

function boot(cursor: string | null) {
  storage = memoryState();
  if (cursor !== null) storage.data.set("cursor:shadow", cursor);
  pub = new Publisher(
    storage.state,
    { RELEASES_BUCKET: bucket },
    { now: () => clock, channels: ["shadow"] },
  );
  publisher = (op, body) =>
    pub.fetch(
      new Request(`https://publisher.internal/${op}`, {
        method: op === "state" ? "GET" : "POST",
        headers: { "content-type": "application/json" },
        ...(op === "state" ? {} : { body: JSON.stringify(body) }),
      }),
    );
}

const fetchWithHook = async (url: string, init: RequestInit = {}) => {
  onRequest(init.method ?? "GET", new URL(url).pathname);
  return gh.fetch(url, init);
};

const deps = () => ({
  publisher,
  bucket,
  config: publisherAppConfig(APP_ENV)!,
  fetch: fetchWithHook,
  now: () => clock,
  sleep: async () => {},
});

async function op(name: string, body: unknown = {}) {
  const r = await publisher(name as never, body);
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
}

function servedAt(commit: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const [p] of gh.flat(gh.commits.get(commit)!.tree)) {
    if (isServedRepoPath(p)) out.set(p, gh.fileAt(commit, p)!);
  }
  return out;
}

function treeWith(tip: string, files: Map<string, string>): string {
  const flat = gh.flat(gh.commits.get(tip)!.tree);
  for (const [p, c] of files) flat.set(p, { mode: "100644", sha: gh.putBlob(c) });
  return gh.build(flat);
}

let runSeq = 0;
interface Run {
  run: string;
  key: string;
}

/** A finished pipeline run's release: `ingest` (T as it is, gated from `cursor`) or `publish` (a theme build on T). */
function writeRun(
  kind: "ingest" | "publish",
  tip: string,
  cursor: string,
  files: Map<string, string> = servedAt(tip),
  /** #947: the run record's kernel class; `null` = a release from before the field existed (no key). */
  int8Kernel: string | null = "x64-vnni",
): Run {
  runSeq += 1;
  const n = String(runSeq).padStart(2, "0");
  const run = `${kind}-run-${n}`;
  const vid = `v-20261226T0000${n}Z-abc1${n}`;
  const key = `releases/shadow/20261226T0000${n}Z-${vid}.json`;
  const removed =
    kind === "ingest" ? [...servedAt(cursor).keys()].filter((p) => !files.has(p)).sort() : [];
  const entries: Record<string, unknown> = {};
  const bySha: Record<string, string> = {};
  for (const [p, c] of [...files].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const s = sha256(c);
    bucket.set(`objects/sha256/${s}`, c);
    entries[p] = {
      sha256: s,
      size: Buffer.byteLength(c, "utf8"),
      git_blob: gitBlob(c),
      content_type: "application/json",
    };
    bySha[p] = s;
  }
  const id = `shadow-run-${run}`;
  bucket.set(
    key,
    JSON.stringify({
      schema: "paperpilot-release-v1",
      channel: "shadow",
      version_id: vid,
      parent_version_id: null,
      kind,
      queue_item_id: id,
      request_id: id,
      base_tip: tip,
      data_commit: tip,
      publisher_commit: null,
      build_epoch: 0,
      image: null,
      inputs: {},
      as_of: EVENT,
      as_of_inputs: { event_time: EVENT, tip_as_of: EVENT },
      files: entries,
      removed,
      gates: GATE_IDS.map((g) => ({ id: g, result: "passed", ms: 0 })),
      held_themes: [],
      created_at: EVENT,
      // #947: the pipeline DO's record of the Container's startup report.
      ...(int8Kernel !== null ? { int8_kernel: int8Kernel } : {}),
    }),
  );
  bucket.set(
    `shadow/${SLOT}/${run}/gate.json`,
    JSON.stringify({
      schema: GATE_VERDICT_SCHEMA,
      mode: kind,
      verdict: "pass",
      tip,
      base: kind === "ingest" ? cursor : tip,
      ...(kind === "ingest" ? { cursor } : {}),
      tree: treeWith(tip, files),
      files_sha256: sha256(servedFilesDigestText(bySha)),
      gates: GATE_IDS.map((g) => ({ id: g, status: "passed" })),
      failures: [],
      findings: [],
      removed,
      removed_by: removed.map((path) => ({ path, commit: null, landed: null, app: null })),
    }),
  );
  return { run, key };
}

const runInput = (r: Run) => ({ slot: SLOT, run_id: r.run, manifest_key: r.key });
const rbInput = (rollbackId: string, r: Run) => ({
  channel: "shadow",
  rollback_id: rollbackId,
  ...runInput(r),
});

/** The shadow channel's history: Vp = an ingest of C, Vb = a theme build of C that changed alpha. */
async function shadowHistory(
  themeFiles?: Map<string, string>,
  /** #947: Vp's run record class (`null` = Vp's release predates the field). */
  vpKernel: string | null = "x64-vnni",
) {
  const vp = await runIngestVerdict(
    deps(),
    runInput(writeRun("ingest", C, c0, undefined, vpKernel)),
  );
  expect(vp).toMatchObject({ ok: true, state: "committed" });
  const files = themeFiles ?? new Map([...servedAt(C), [ALPHA, '{"theme":"alpha","build":1}\n']]);
  const vb = await runShadowBuild(deps(), runInput(writeRun("publish", C, C, files)));
  expect(vb).toMatchObject({ ok: true, state: "flipped" });
  if (!vp.ok || !vb.ok) throw new Error("history");
  return {
    vp: vp.version_id!,
    vpCommit: vp.commit_sha!,
    vb: vb.version_id!,
    vbCommit: vb.commit_sha!,
  };
}

async function startRollback(to: string) {
  const r = await op("rollback", { channel: "shadow", to_version_id: to });
  expect(r.status).toBe(200);
  return r.body.rollback_id as string;
}

/** #1015 4: a registered version's manifest as #947's deploy left the older ones — no `int8_kernel` key. */
async function dropKernelField(versionId: string) {
  const key = state().versions[versionId]!.manifest_key!;
  const m = JSON.parse(await (await bucket.get(key))!.text()) as Record<string, unknown>;
  delete m.int8_kernel;
  bucket.set(key, `${JSON.stringify(m, null, 2)}\n`);
}

const manifestOf = async (versionId: string) =>
  JSON.parse(
    await (await bucket.get(state().versions[versionId]!.manifest_key!))!.text(),
  ) as Record<string, unknown>;

/** The record never stays `reverting` without a live item (pending / leased). */
function expectSettled(rollbackId: string) {
  const s = state();
  const r = s.rollbacks[rollbackId]!;
  const item = s.queue[r.queue_item_id];
  if (r.state === "reverting") expect(["pending", "leased"]).toContain(item?.state);
  else expect(item?.state === "pending" || item?.state === "leased").toBe(false);
}

beforeEach(() => {
  clock = Date.UTC(2026, 11, 27, 1, 0, 0);
  runSeq = 0;
  onRequest = () => {};
  gh = new FakeGitHub({ owner: PUBLISHER_REPO.owner, repo: PUBLISHER_REPO.repo });
  gh.appLogin = BOT;
  const base: Record<string, string> = {
    "apps/web/app/page.tsx": "page",
    [ALPHA]: '{"theme":"alpha"}\n',
    [BETA]: '{"theme":"beta"}\n',
  };
  for (const p of SERVED_EXACT_PATHS) base[p] = `{"agg":"${p}","n":1}\n`;
  c0 = gh.seedCommit([], base);
  C = gh.seedCommit([c0], { "README.md": "c" });
  gh.refs.set("heads/develop", C);
  bucket = new FakeBucket();
  boot(c0);
});

describe("rollback-run: the A5 path (pointer back at once, Vr on cf/shadow, hold cleared)", () => {
  it("rollback → pointer on Vp at once; the job commits Vr = T's tree on [cf/shadow, T], flips it and clears '*'", async () => {
    const h = await shadowHistory();
    const rb = await startRollback(h.vp);
    // §7 step 1: the pointer is back on Vp before any job runs; the hold stands.
    expect(state().pointer.shadow!.version_id).toBe(h.vp);
    expect(state().holds["shadow|*"]).toBeDefined();
    const out = await runRollbackRun(deps(), rbInput(rb, writeRun("ingest", C, C)));
    expect(out).toMatchObject({ ok: true, state: "reverted", tip: C, rollback_id: rb });
    if (!out.ok) return;
    const x = gh.commits.get(out.commit_sha!)!;
    expect(shadowTip()).toBe(out.commit_sha);
    expect(x.parents).toEqual([h.vbCommit, C]);
    expect(x.tree).toBe(gh.commits.get(C)!.tree);
    expect(x.message).toBe(`data(publisher): rollback rollback (${out.version_id})`);
    expect(out.changed).toEqual([ALPHA]);
    expect(gh.refs.get("heads/develop")).toBe(C);
    const s = state();
    expect(s.pointer.shadow!.version_id).toBe(out.version_id);
    expect(s.versions[out.version_id!]).toMatchObject({ kind: "rollback", state: "flipped" });
    expect(s.holds["shadow|*"]).toBeUndefined();
    expect(s.rollbacks[rb]).toMatchObject({ state: "done", revert_version_id: out.version_id });
    expect(s.cursor.shadow).toBe(C);
    const man = JSON.parse(
      await (await bucket.get(s.versions[out.version_id!]!.manifest_key!))!.text(),
    );
    expect(man).toMatchObject({ kind: "rollback", parent_version_id: h.vp, data_commit: x.sha });
    expectSettled(rb);
    // Ingest runs again after the hold (the next ingest-verdict is not deferred).
    const again = await runIngestVerdict(deps(), runInput(writeRun("ingest", C, C)));
    expect(again).toMatchObject({ ok: true, state: "unchanged" });
  });

  it("cf/shadow already serves T at the pointer's commit: done(unchanged), no commit, record done without Vr", async () => {
    const h = await shadowHistory();
    const rb = await startRollback(h.vp);
    // A human moved cf/shadow back to Vp's commit (it serves exactly T).
    gh.refs.set("heads/cf/shadow", h.vpCommit);
    const writes = repoWrites().length;
    const out = await runRollbackRun(deps(), rbInput(rb, writeRun("ingest", C, C)));
    expect(out).toMatchObject({ ok: true, state: "unchanged", commit_sha: null });
    expect(repoWrites()).toHaveLength(writes);
    const s = state();
    expect(s.rollbacks[rb]).toMatchObject({ state: "done", revert_version_id: null });
    expect(s.holds["shadow|*"]).toBeUndefined();
    expect(s.pointer.shadow!.version_id).toBe(h.vp);
    expect(s.alerts.some((a) => a.kind === "rollback_unchanged")).toBe(true);
    expectSettled(rb);
  });

  it("#1015 4: the target is a shadow version from before #947 (no int8_kernel): rollback and the job read it, A5 runs, nothing is refused for the kernel", async () => {
    // A history written on 2026-12-26, before the field existed: neither Vp's nor
    // Vb's manifest carries `int8_kernel`. #947 refuses a NEW publish/rebuild
    // version without the record (int8-kernel947.test.ts); the shadow history
    // stays readable (`int8KernelProblem(m, "accept")`), so a rollback onto it
    // is not a kernel refusal.
    const h = await shadowHistory(undefined, null);
    await dropKernelField(h.vb);
    for (const v of [h.vp, h.vb])
      expect(Object.hasOwn(await manifestOf(v), "int8_kernel"), v).toBe(false);
    const rb = await startRollback(h.vp);
    expect(state().pointer.shadow!.version_id).toBe(h.vp);
    expect(state().holds["shadow|*"]).toBeDefined();
    const out = await runRollbackRun(deps(), rbInput(rb, writeRun("ingest", C, C)));
    expect(out).toMatchObject({ ok: true, state: "reverted", tip: C, rollback_id: rb });
    if (!out.ok) return;
    expect(shadowTip()).toBe(out.commit_sha);
    expect(gh.commits.get(out.commit_sha!)!.parents).toEqual([h.vbCommit, C]);
    const s = state();
    expect(s.pointer.shadow!.version_id).toBe(out.version_id);
    expect(s.holds["shadow|*"]).toBeUndefined();
    expect(s.rollbacks[rb]).toMatchObject({ state: "done", revert_version_id: out.version_id });
    expect(s.cursor.shadow).toBe(C);
    expect(JSON.stringify(s.alerts)).not.toContain("int8_kernel");
    expectSettled(rb);
  });
});

describe("rollback-run: the stuck / held ends keep Vp and the hold", () => {
  it("a path Vp has that develop removed after the bad version (S3) → stuck, nothing committed", async () => {
    const h = await shadowHistory(
      new Map([...servedAt(C), [BETA, '{"theme":"beta","build":1}\n']]),
    );
    const rb = await startRollback(h.vp);
    const T2 = gh.seedCommit([C], { [BETA]: null });
    gh.refs.set("heads/develop", T2);
    const writes = repoWrites().length;
    const out = await runRollbackRun(deps(), rbInput(rb, writeRun("ingest", T2, C)));
    expect(out).toMatchObject({ ok: false, error: "rollback_stuck", item_outcome: "stuck" });
    if (out.ok) return;
    expect(out.refused).toEqual([
      { path: BETA, reason: "removed on develop after the bad version" },
    ]);
    expect(repoWrites()).toHaveLength(writes);
    const s = state();
    expect(s.rollbacks[rb]!.state).toBe("stuck");
    expect(s.holds["shadow|*"]).toBeDefined();
    expect(s.pointer.shadow!.version_id).toBe(h.vp);
    expectSettled(rb);
  });

  it("develop changed a path the bad version changed (restore needed) → stuck with the candidate-gate reason", async () => {
    const h = await shadowHistory();
    const rb = await startRollback(h.vp);
    const T2 = gh.seedCommit([C], { [ALPHA]: '{"theme":"alpha","v":2}\n' });
    gh.refs.set("heads/develop", T2);
    const writes = repoWrites().length;
    const out = await runRollbackRun(deps(), rbInput(rb, writeRun("ingest", T2, C)));
    expect(out).toMatchObject({ ok: false, error: "rollback_stuck" });
    if (out.ok) return;
    expect(out.refused).toEqual([{ path: ALPHA, reason: RESTORE_NEEDS_CANDIDATE_GATE }]);
    expect(repoWrites()).toHaveLength(writes);
    expect(state().rollbacks[rb]!.state).toBe("stuck");
    expectSettled(rb);
  });

  it("a bad ingest added a theme develop still serves → held (no commit), the hold stays", async () => {
    const vp = await runIngestVerdict(deps(), runInput(writeRun("ingest", C, c0)));
    if (!vp.ok) throw new Error("vp");
    const T1 = gh.seedCommit([C], { [GAMMA]: '{"theme":"gamma"}\n' });
    gh.refs.set("heads/develop", T1);
    const vb = await runIngestVerdict(deps(), runInput(writeRun("ingest", T1, C)));
    expect(vb).toMatchObject({ ok: true, state: "committed" });
    const rb = await startRollback(vp.version_id!);
    const writes = repoWrites().length;
    const out = await runRollbackRun(deps(), rbInput(rb, writeRun("ingest", T1, T1)));
    expect(out).toMatchObject({
      ok: false,
      error: "rollback_held",
      item_outcome: "held",
      held_slugs: ["gamma"],
    });
    expect(repoWrites()).toHaveLength(writes);
    const s = state();
    expect(s.rollbacks[rb]).toMatchObject({ state: "held", held_slugs: ["gamma"] });
    expect(s.holds["shadow|*"]).toBeDefined();
    expectSettled(rb);
  });

  it("a bad version's manifest is gone → stuck (the plan's input is never guessed)", async () => {
    const h = await shadowHistory();
    const rb = await startRollback(h.vp);
    bucket.data.delete(state().versions[h.vb]!.manifest_key!);
    const out = await runRollbackRun(deps(), rbInput(rb, writeRun("ingest", C, C)));
    expect(out).toMatchObject({ ok: false, error: "rollback_stuck" });
    if (out.ok) return;
    expect(out.refused).toEqual([{ path: `bad version ${h.vb}`, reason: PLAN_INPUT_MISSING }]);
    expect(state().rollbacks[rb]!.state).toBe("stuck");
    expectSettled(rb);
  });
});

describe("rollback-run: failed / retry ends", () => {
  it("T not on develop → failed: the DO marks the record stuck (Vp, hold, alert); nothing written", async () => {
    const h = await shadowHistory();
    const rb = await startRollback(h.vp);
    const side = gh.seedCommit([C], { "README.md": "side" });
    const writes = repoWrites().length;
    const out = await runRollbackRun(deps(), rbInput(rb, writeRun("ingest", side, C)));
    expect(out).toMatchObject({ ok: false, error: "tip_not_on_develop", item_outcome: "failed" });
    expect(repoWrites()).toHaveLength(writes);
    const s = state();
    expect(s.rollbacks[rb]!.state).toBe("stuck");
    expect(s.holds["shadow|*"]).toBeDefined();
    expect(s.alerts.some((a) => a.kind === "rollback_stuck")).toBe(true);
    expectSettled(rb);
  });

  it("retryable GitHub errors hand the item back; when the attempts run out the record is stuck", async () => {
    const h = await shadowHistory();
    const rb = await startRollback(h.vp);
    const r = writeRun("ingest", C, C);
    gh.faults = [{ method: "GET", path: /\/compare\//, status: 503, times: 99 }];
    // develop's tip IS T here, so tipOnDevelop needs no compare; the cursor check does (cursor = T → none).
    // Fail the tree read instead.
    gh.faults = [{ method: "GET", path: /\/git\/trees\//, status: 503, times: 99 }];
    const outs = [];
    for (let i = 0; i < 3; i += 1) outs.push(await runRollbackRun(deps(), rbInput(rb, r)));
    expect(outs[0]).toMatchObject({ ok: false, error: "github_503", item_outcome: "retry" });
    expect(outs[1]).toMatchObject({ ok: false, error: "github_503", item_outcome: "retry" });
    expect(outs[2]).toMatchObject({ ok: false, error: "github_503" });
    const s = state();
    expect(s.rollbacks[rb]!.state).toBe("stuck");
    expectSettled(rb);
    const fourth = await runRollbackRun(deps(), rbInput(rb, r));
    expect(fourth).toMatchObject({ ok: false, stage: "precheck", error: "rollback_not_reverting" });
  });

  it("crash between the ref update and the DO write (lease lost): the next call resolves X and lands Vr' on top", async () => {
    const h = await shadowHistory();
    const rb = await startRollback(h.vp);
    const r = writeRun("ingest", C, C);
    let jumped = false;
    onRequest = (method, path) => {
      if (!jumped && method === "PATCH" && path.endsWith("/git/refs/heads/cf/shadow")) {
        jumped = true;
        clock += 16 * MIN; // the lease (15 min) runs out while the ref update is in flight
      }
    };
    const first = await runRollbackRun(deps(), rbInput(rb, r));
    expect(first).toMatchObject({ ok: false, stage: "job" });
    const X = shadowTip();
    expect(X).not.toBe(h.vbCommit); // the ref moved
    expect(state().rollbacks[rb]!.state).toBe("reverting");
    expectSettled(rb);
    onRequest = () => {};
    const second = await runRollbackRun(deps(), rbInput(rb, r));
    expect(second).toMatchObject({ ok: true, state: "reverted" });
    if (!second.ok) return;
    expect(gh.commits.get(second.commit_sha!)!.parents[0]).toBe(X);
    const s = state();
    expect(s.rollbacks[rb]).toMatchObject({ state: "done", revert_version_id: second.version_id });
    expect(s.holds["shadow|*"]).toBeUndefined();
    // The first Vr never flips (a rollback version flips only in its job).
    const firstVr = Object.values(s.versions).find(
      (v) => v.kind === "rollback" && v.version_id !== second.version_id,
    );
    expect(firstVr?.flipped_at ?? null).toBeNull();
    expectSettled(rb);
  });
});

describe("rollback-run: a live lease and a moved cursor", () => {
  it("another call holds the item's lease → rollback_running (nothing written); after it expires the job runs", async () => {
    const h = await shadowHistory();
    const rb = await startRollback(h.vp);
    const claimed = await op("claim", {});
    expect(claimed.body.item).toMatchObject({ kind: "rollback" });
    const r = writeRun("ingest", C, C);
    const writes = repoWrites().length;
    expect(await runRollbackRun(deps(), rbInput(rb, r))).toMatchObject({
      ok: false,
      stage: "precheck",
      error: "rollback_running",
    });
    expect(repoWrites()).toHaveLength(writes);
    clock += 16 * MIN; // the other call died: its lease runs out, the claim's tick reclaims the item
    expect(await runRollbackRun(deps(), rbInput(rb, r))).toMatchObject({
      ok: true,
      state: "reverted",
    });
    expectSettled(rb);
  });

  it("the claim's cursor differs from the verdict's (moved after the precheck) → retry, nothing written", async () => {
    const h = await shadowHistory();
    const rb = await startRollback(h.vp);
    const real = publisher;
    const wrapped: PublisherBackend = async (name, body) => {
      const res = await real(name, body);
      if (name !== "claim") return res;
      const b = (await res.json()) as Record<string, unknown>;
      return Response.json({ ...b, cursor: c0 }, { status: res.status });
    };
    const requests = gh.requests.length;
    const out = await runRollbackRun(
      { ...deps(), publisher: wrapped },
      rbInput(rb, writeRun("ingest", C, C)),
    );
    expect(out).toMatchObject({ ok: false, error: "cursor_moved", item_outcome: "retry" });
    // Refused before any GitHub request (no token minted, nothing read or written).
    expect(gh.requests).toHaveLength(requests);
    expect(state().rollbacks[rb]!.state).toBe("reverting");
    expectSettled(rb);
  });
});

describe("rollback-run: refusals before the claim write nothing", () => {
  it("prod, a bad body, a drill key, an unknown rollback, a cursor mismatch, a second call after done", async () => {
    const h = await shadowHistory();
    const rb = await startRollback(h.vp);
    const r = writeRun("ingest", C, C);
    const before = JSON.stringify([...storage.data]);
    const writes = repoWrites().length;
    const cases: Array<[unknown, string, string]> = [
      [{ ...rbInput(rb, r), channel: "prod" }, "input", "channel_not_shadow"],
      [{ ...rbInput(rb, r), drill: "skip_flip" }, "input", "invalid_body"],
      [runInput(r), "input", "invalid_body"],
      [{ ...rbInput(rb, r), rollback_id: "x" }, "input", "bad_rollback_id"],
      [rbInput("r-unknown0000000", r), "precheck", "unknown_rollback"],
      [rbInput(rb, writeRun("ingest", C, c0)), "precheck", "cursor_mismatch"],
      [rbInput(rb, writeRun("publish", C, C)), "release", "not_an_ingest_run"],
    ];
    for (const [body, stage, error] of cases) {
      const out = await runRollbackRun(deps(), body);
      expect(out, error).toMatchObject({ ok: false, stage, error });
    }
    expect(JSON.stringify([...storage.data])).toBe(before);
    expect(repoWrites()).toHaveLength(writes);
    // After it is done, a second call refuses at the precheck.
    expect(await runRollbackRun(deps(), rbInput(rb, r))).toMatchObject({ ok: true });
    expect(await runRollbackRun(deps(), rbInput(rb, r))).toMatchObject({
      ok: false,
      stage: "precheck",
      error: "rollback_not_reverting",
    });
  });

  it("the input parser refuses every channel but shadow", () => {
    for (const channel of ["prod", "develop", "", null, 1]) {
      expect(() =>
        parseRollbackRunInput({
          channel,
          rollback_id: "r-abc",
          slot: SLOT,
          run_id: "x",
          manifest_key: "releases/shadow/20261226T000001Z-v-20261226T000001Z-abc101.json",
        }),
      ).toThrow(/channel_not_shadow/);
    }
  });
});

// ---------------------------------------------------------------- DO rules

function hand(s: PublisherState, channel: "shadow" | "prod", kind: QueueItem["kind"], extra = {}) {
  const item = {
    item_id: "q-1",
    kind,
    channel,
    state: "leased",
    lease_id: "L",
    lease_until: Number.MAX_SAFE_INTEGER,
    attempts: 1,
    payload: { rollback_id: "r-1" },
    request_id: "shadow-run-x",
    enqueued_at: 0,
    claim_epoch: 0,
    container: true,
    ...extra,
  } as unknown as QueueItem;
  s.queue[item.item_id] = item;
  s.rollbacks["r-1"] = {
    rollback_id: "r-1",
    channel,
    to_version_id: "v-20261226T000000Z-aaaaaa",
    from_version_id: null,
    bad_version_ids: [],
    slug: null,
    queue_item_id: item.item_id,
    started_at: 0,
    state: "reverting",
    revert_version_id: null,
    request_ids: [],
  } as RollbackRecord;
  return item;
}

describe("DO rules of the rollback job and the drill refuse prod and other kinds", () => {
  const ctx = { now: 1, newId: () => "n" };
  it("rollback_run_precheck / rollback_plan_input refuse a prod record or item", () => {
    const s = emptyPublisherState();
    hand(s, "prod", "rollback", { state: "pending", lease_id: null, lease_until: null });
    expect(rollbackRunPrecheck(s, ctx, { rollback_id: "r-1" })).toMatchObject({
      status: 409,
      body: { error: "rollback_job_shadow_only" },
    });
    const s2 = emptyPublisherState();
    hand(s2, "prod", "rollback");
    expect(rollbackPlanInput(s2, ctx, "L", {})).toMatchObject({
      status: 409,
      body: { error: "rollback_job_shadow_only" },
    });
    const s3 = emptyPublisherState();
    hand(s3, "shadow", "ingest");
    expect(rollbackPlanInput(s3, ctx, "L", {})).toMatchObject({
      status: 409,
      body: { error: "not_a_rollback_job" },
    });
  });

  it("drill_skip_flip: prod, a rollback, an unmarked publish, an uncommitted version are refused", () => {
    const version = (s: PublisherState, channel: "shadow" | "prod", st: VersionRow["state"]) => {
      s.versions["v-20261226T000001Z-bbbbbb"] = {
        version_id: "v-20261226T000001Z-bbbbbb",
        channel,
        kind: "publish",
        state: st,
        base_tip: "a".repeat(40),
        data_commit: "b".repeat(40),
        publisher_commit: "b".repeat(40),
        build_epoch: 0,
        queue_item_id: "q-1",
        lease_id: "L",
        request_id: "shadow-run-x",
        manifest_key: "k",
        themes: [],
        will_commit: true,
        created_at: 0,
        committed_at: 0,
        flipped_at: null,
        flip_seq: null,
        built_seq: 0,
        gate: null,
      } as unknown as VersionRow;
    };
    const req = { version_id: "v-20261226T000001Z-bbbbbb" };
    const cases: Array<[() => PublisherState, string]> = [
      [
        () => {
          const s = emptyPublisherState();
          hand(s, "prod", "publish");
          version(s, "prod", "committed");
          return s;
        },
        "drill_shadow_only",
      ],
      [
        () => {
          // A prod item that names a shadow version (each guard on its own).
          const s = emptyPublisherState();
          hand(s, "prod", "publish");
          version(s, "shadow", "committed");
          return s;
        },
        "drill_shadow_only",
      ],
      [
        () => {
          const s = emptyPublisherState();
          hand(s, "shadow", "rollback");
          version(s, "shadow", "committed");
          return s;
        },
        "drill_theme_build_only",
      ],
      [
        () => {
          const s = emptyPublisherState();
          hand(s, "shadow", "publish", { container: false, request_id: "req-1" });
          version(s, "shadow", "committed");
          return s;
        },
        "drill_theme_build_only",
      ],
      [
        () => {
          const s = emptyPublisherState();
          hand(s, "shadow", "publish");
          version(s, "shadow", "built");
          return s;
        },
        "drill_not_committed",
      ],
    ];
    for (const [make, error] of cases) {
      const s = make();
      const before = JSON.stringify(s);
      expect(drillSkipFlip(s, ctx, "L", req), error).toMatchObject({
        status: 409,
        body: { error },
      });
      expect(JSON.stringify(s)).toBe(before);
    }
    // The positive control: a shadow theme-build item with its committed version.
    const ok = emptyPublisherState();
    hand(ok, "shadow", "publish");
    version(ok, "shadow", "committed");
    expect(drillSkipFlip(ok, ctx, "L", req)).toMatchObject({ status: 200 });
    expect(ok.queue["q-1"]).toMatchObject({ state: "failed", outcome: "drill: skip_flip" });
    expect(ok.alerts.map((a) => a.kind)).toEqual(["drill_skip_flip"]);
  });

  it("the new ops are internal only (the public route answers 404) and the empty-change Vr is allowed for rollback only", async () => {
    for (const name of ["rollback_run_precheck", "rollback_plan_input", "drill_skip_flip"]) {
      expect(PUBLISHER_OPS as readonly string[]).not.toContain(name);
      expect(PUBLISHER_INTERNAL_OPS as readonly string[]).toContain(name);
      const handler = createPublisherHandler({ publisher: () => publisher });
      const res = await handler(
        new Request(`https://api/api/publisher/${name}`, {
          method: "POST",
          headers: { authorization: "Bearer t", "content-type": "application/json" },
          body: "{}",
        }),
        { PUBLISHER_ENABLED: "1", PUBLISHER_TOKEN: "t" } as unknown as Env,
        name,
      );
      expect(res.status).toBe(404);
    }
    expect(allowListProblems("rollback", [])).toEqual([]);
    expect(allowListProblems("publish", [])).not.toEqual([]);
    expect(allowListProblems("rebuild", [])).not.toEqual([]);
  });
});

// ---------------------------------------------------------------- A3 drill

describe("shadow-build drill skip_flip (A3: commit succeeded, flip failed → the repair alarm flips)", () => {
  it("commits, leaves the version unflipped with an alert; the repair alarm flips it after 5 min", async () => {
    const vp = await runIngestVerdict(deps(), runInput(writeRun("ingest", C, c0)));
    if (!vp.ok) throw new Error("vp");
    const files = new Map([...servedAt(C), [ALPHA, '{"theme":"alpha","build":2}\n']]);
    const r = writeRun("publish", C, C, files);
    const out = await runShadowBuild(deps(), { ...runInput(r), drill: "skip_flip" });
    expect(out).toMatchObject({
      ok: false,
      stage: "job",
      error: "drill_skip_flip",
      item_outcome: "failed",
    });
    if (out.ok) return;
    expect(shadowTip()).toBe(out.commit_sha);
    let s = state();
    expect(s.versions[out.version_id!]).toMatchObject({ state: "committed", flipped_at: null });
    expect(s.pointer.shadow!.version_id).toBe(vp.version_id);
    expect(s.alerts.some((a) => a.kind === "drill_skip_flip")).toBe(true);
    expect(s.requests[`shadow-run-${r.run}`]!.status).toBe("failed");
    // Before the grace: nothing; after it, the alarm's repair pass flips V.
    expect(await pub.runRepair()).toEqual([]);
    clock += 5 * MIN;
    const repaired = await pub.runRepair();
    expect(repaired.map((x) => x.body.action)).toEqual(["flipped"]);
    s = state();
    expect(s.pointer.shadow!.version_id).toBe(out.version_id);
    expect(s.requests[`shadow-run-${r.run}`]!.status).toBe("published");
    expect(s.alerts.some((a) => a.kind === "request_published_after_failure")).toBe(true);
    // No item is left pending or leased.
    expect(
      Object.values(s.queue).filter((i) => i.state === "pending" || i.state === "leased"),
    ).toEqual([]);
  });

  it("refused: a bad drill value, a busy queue (nothing written); other jobs refuse the key", async () => {
    await runIngestVerdict(deps(), runInput(writeRun("ingest", C, c0)));
    const r = writeRun("publish", C, C, new Map([...servedAt(C), [ALPHA, '{"b":3}\n']]));
    expect(await runShadowBuild(deps(), { ...runInput(r), drill: "skip-flip" })).toMatchObject({
      ok: false,
      stage: "input",
      error: "bad_drill",
    });
    // A pending item (an older theme build) makes the queue busy.
    await op("enqueue_container", {
      kind: "publish",
      channel: "shadow",
      request_id: "shadow-run-older",
      payload: { slot: SLOT, run_id: "older", manifest_key: r.key, event_time: EVENT },
    });
    const before = JSON.stringify([...storage.data]);
    const writes = repoWrites().length;
    expect(await runShadowBuild(deps(), { ...runInput(r), drill: "skip_flip" })).toMatchObject({
      ok: false,
      stage: "enqueue",
      error: "drill_queue_busy",
    });
    expect(JSON.stringify([...storage.data])).toBe(before);
    expect(repoWrites()).toHaveLength(writes);
    const ingest = writeRun("ingest", C, C);
    expect(
      await runIngestVerdict(deps(), { ...runInput(ingest), drill: "skip_flip" }),
    ).toMatchObject({
      ok: false,
      stage: "input",
      error: "invalid_body",
    });
  });

  it("the route: 404 while PUBLISHER_ENABLED is off, 401 without the bearer; rollback-run is a listed job", async () => {
    const handler = createPublisherJobsHandler({ publisher: () => publisher, fetch: gh.fetch });
    const env = {
      ...APP_ENV,
      PUBLISHER_TOKEN: "tok",
      RELEASES_BUCKET: bucket,
    } as unknown as Env;
    const req = (auth: string | null) =>
      new Request("https://api/api/publisher-jobs/rollback-run", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(auth ? { authorization: `Bearer ${auth}` } : {}),
        },
        body: JSON.stringify({ channel: "prod" }),
      });
    expect(
      (await handler(req("tok"), { ...env, PUBLISHER_ENABLED: "0" } as Env, "rollback-run")).status,
    ).toBe(404);
    expect((await handler(req(null), env, "rollback-run")).status).toBe(401);
    const bad = await handler(req("tok"), env, "rollback-run");
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: "invalid_body" });
  });
});

// ------------------------------------------------------------ #1001 lows

/** A backend that answers `stop` ops itself (a Worker that died / a DO refusal) and passes the rest on. */
function intercept(
  fake: (opName: string, body: Record<string, unknown>) => Response | undefined,
  seen: Array<{ op: string; body: Record<string, unknown> }> = [],
): PublisherBackend {
  const inner = publisher;
  return async (name, body) => {
    seen.push({ op: name, body: body as Record<string, unknown> });
    return fake(name, body as Record<string, unknown>) ?? inner(name, body as never);
  };
}

describe("#1001 1: a stop between flip and done leaves no rollback item behind", () => {
  it("flip ok, done never called → the item is already done; no lease expiry, no pending item, the next claim skips it", async () => {
    const h = await shadowHistory();
    const rb = await startRollback(h.vp);
    const stopped = intercept((name) => {
      if (name === "done") throw new Error("worker stopped before done");
      return undefined;
    });
    await expect(
      runRollbackRun({ ...deps(), publisher: stopped }, rbInput(rb, writeRun("ingest", C, C))),
    ).rejects.toThrow("worker stopped");
    let s = state();
    const itemId = s.rollbacks[rb]!.queue_item_id;
    expect(s.rollbacks[rb]!.state).toBe("done");
    expect(s.queue[itemId]).toMatchObject({ state: "done", outcome: "done" });
    clock += 31 * MIN; // the lease would have run out
    const next = await op("claim", {}); // the claim ticks first: expired leases are reclaimed
    s = state();
    expect(s.queue[itemId]).toMatchObject({ state: "done", outcome: "done" });
    expect((next.body.item as { kind?: string } | null | undefined)?.kind).not.toBe("rollback");
    expect(
      Object.values(state().queue).some((i) => i.kind === "rollback" && i.state === "pending"),
    ).toBe(false);
  });

  it("done(done) after the flip is ok (idempotent) for the same lease; another lease is still stale", async () => {
    const h = await shadowHistory();
    const rb = await startRollback(h.vp);
    const seen: Array<{ op: string; body: Record<string, unknown> }> = [];
    const out = await runRollbackRun(
      { ...deps(), publisher: intercept(() => undefined, seen) },
      rbInput(rb, writeRun("ingest", C, C)),
    );
    expect(out).toMatchObject({ ok: true, state: "reverted" });
    const lease = seen.find((x) => x.op === "flip")!.body.lease_id;
    expect(await op("done", { lease_id: lease, outcome: "done" })).toMatchObject({ status: 200 });
    expect((await op("done", { lease_id: "l-other", outcome: "done" })).status).toBe(409);
    expect((await op("done", { lease_id: lease, outcome: "retry" })).status).toBe(409);
  });
});

describe("#1001 2: a refused done(stuck|held) leaves the plan's refusals / held themes behind", () => {
  it("DO answers 409 stuck_after_commit → done(failed) carries refused + held; the record and the alert keep them", async () => {
    const h = await shadowHistory(
      new Map([...servedAt(C), [BETA, '{"theme":"beta","build":1}\n']]),
    );
    const rb = await startRollback(h.vp);
    const T2 = gh.seedCommit([C], { [BETA]: null });
    gh.refs.set("heads/develop", T2);
    const seen: Array<{ op: string; body: Record<string, unknown> }> = [];
    const refusing = intercept(
      (name, body) =>
        name === "done" && body.outcome === "stuck"
          ? new Response(JSON.stringify({ error: "stuck_after_commit" }), { status: 409 })
          : undefined,
      seen,
    );
    const out = await runRollbackRun(
      { ...deps(), publisher: refusing },
      rbInput(rb, writeRun("ingest", T2, C)),
    );
    expect(out).toMatchObject({
      ok: false,
      error: "stuck_stuck_after_commit",
      item_outcome: "failed",
    });
    const failed = seen.find((x) => x.op === "done" && x.body.outcome === "failed")!;
    expect(failed.body.refused).toEqual([
      { path: BETA, reason: "removed on develop after the bad version" },
    ]);
    expect(failed.body.held_slugs).toEqual([]);
    const s = state();
    expect(s.rollbacks[rb]!.state).toBe("stuck");
    expect(s.rollbacks[rb]!.stuck_refusals).toEqual([
      { path: BETA, reason: "removed on develop after the bad version" },
    ]);
    expect(s.alerts.find((a) => a.kind === "job_failed")!.detail).toContain(BETA);
  });

  it("a refused done(held) keeps the held themes on the record and the alert", async () => {
    const vp = await runIngestVerdict(deps(), runInput(writeRun("ingest", C, c0)));
    if (!vp.ok) throw new Error("vp");
    const T1 = gh.seedCommit([C], { [GAMMA]: '{"theme":"gamma"}\n' });
    gh.refs.set("heads/develop", T1);
    await runIngestVerdict(deps(), runInput(writeRun("ingest", T1, C)));
    const rb = await startRollback(vp.version_id!);
    const refusing = intercept((name, body) =>
      name === "done" && body.outcome === "held"
        ? new Response(JSON.stringify({ error: "rollback_version_flipped" }), { status: 409 })
        : undefined,
    );
    const out = await runRollbackRun(
      { ...deps(), publisher: refusing },
      rbInput(rb, writeRun("ingest", T1, T1)),
    );
    expect(out).toMatchObject({ ok: false, held_slugs: ["gamma"] });
    const s = state();
    expect(s.rollbacks[rb]).toMatchObject({ state: "stuck", held_slugs: ["gamma"] });
    expect(s.alerts.find((a) => a.kind === "job_failed")!.detail).toContain("held: gamma");
  });
});

describe("#1001 3: stage-4 guards", () => {
  it("ROLLBACK_JOB_CHANNEL is shadow (D-57-21 aggregate trust, D-57-22 verdict binding come first for prod)", () => {
    expect(ROLLBACK_JOB_CHANNEL).toBe("shadow");
  });

  it("the rollback job's Vr row carries container: true", async () => {
    const h = await shadowHistory();
    const rb = await startRollback(h.vp);
    const out = await runRollbackRun(deps(), rbInput(rb, writeRun("ingest", C, C)));
    if (!out.ok) throw new Error("run");
    const s = state();
    expect(s.versions[out.version_id!]!.container).toBe(true);
  });
});

describe("#1001 4: the cursor's move is reported", () => {
  it("an unmoved cursor reports no removed paths", async () => {
    // The cursor already is C = T: nothing was dropped.
    const h = await shadowHistory();
    const rb = await startRollback(h.vp);
    const out = await runRollbackRun(deps(), rbInput(rb, writeRun("ingest", C, C)));
    expect(out).toMatchObject({ ok: true, state: "reverted", removed: [], removed_count: 0 });
  });

  it("a verdict that removed paths names them (and their count) in the answer", async () => {
    const h = await shadowHistory();
    const rb = await startRollback(h.vp);
    // Develop moved on: T4 no longer serves BETA (no bad version touched it). The DO cursor is C.
    const T4 = gh.seedCommit([C], { [BETA]: null });
    gh.refs.set("heads/develop", T4);
    const out = await runRollbackRun(deps(), rbInput(rb, writeRun("ingest", T4, C)));
    expect(out).toMatchObject({ ok: true, state: "reverted", removed: [BETA], removed_count: 1 });
    expect(state().cursor.shadow).toBe(T4);
  });
});

describe("#1001 5: a narrowed rollback still serves T's whole tree (D-57-25)", () => {
  it("slug-scoped rollback: Vr = T's tree on every path, not only the slug's directory", async () => {
    const h = await shadowHistory(
      new Map([
        ...servedAt(C),
        [ALPHA, '{"theme":"alpha","build":1}\n'],
        [BETA, '{"theme":"beta","build":1}\n'],
      ]),
    );
    const r = await op("rollback", { channel: "shadow", to_version_id: h.vp, slug: "alpha" });
    expect(r.status).toBe(200);
    const rb = r.body.rollback_id as string;
    const out = await runRollbackRun(deps(), rbInput(rb, writeRun("ingest", C, C)));
    expect(out).toMatchObject({ ok: true, state: "reverted" });
    if (!out.ok) return;
    expect(gh.commits.get(out.commit_sha!)!.tree).toBe(gh.commits.get(C)!.tree);
    expect(out.changed).toEqual([ALPHA, BETA].sort());
    const s = state();
    expect(s.rollbacks[rb]).toMatchObject({ slug: "alpha", state: "done" });
    expect(s.holds["shadow|*"]).toBeUndefined();
  });

  it("bad_version_ids narrowed to one of two bad versions: Vr = T's tree, the other version's paths are served as T too", async () => {
    const h = await shadowHistory();
    const vc = await runShadowBuild(
      deps(),
      runInput(
        writeRun(
          "publish",
          C,
          C,
          new Map([
            ...servedAt(C),
            [ALPHA, '{"theme":"alpha","build":1}\n'],
            [BETA, '{"theme":"beta","build":2}\n'],
          ]),
        ),
      ),
    );
    if (!vc.ok) throw new Error("vc");
    const r = await op("rollback", {
      channel: "shadow",
      to_version_id: h.vp,
      bad_version_ids: [vc.version_id],
    });
    expect(r.status).toBe(200);
    expect(r.body.bad_version_ids).toEqual([vc.version_id]);
    const rb = r.body.rollback_id as string;
    const out = await runRollbackRun(deps(), rbInput(rb, writeRun("ingest", C, C)));
    expect(out).toMatchObject({ ok: true, state: "reverted" });
    if (!out.ok) return;
    expect(gh.commits.get(out.commit_sha!)!.tree).toBe(gh.commits.get(C)!.tree);
    // ALPHA came from the (not named) first build, BETA from the named one: both end as T serves them.
    expect(out.changed).toEqual([ALPHA, BETA].sort());
    expect(state().rollbacks[rb]).toMatchObject({ state: "done" });
  });
});

// ------------------------------------------------------------ #1003 lows

describe("#1003 1: the flip was applied but its answer was lost", () => {
  /** Passes every op on; the first `times` flips reach the DO (when `applied`) but answer `lost()`. */
  function losingFlip(opts: { times: number; applied: boolean; lost: () => Response }) {
    const seen: Array<{ op: string; body: Record<string, unknown> }> = [];
    const inner = publisher;
    let left = opts.times;
    const backend: PublisherBackend = async (name, body) => {
      seen.push({ op: name, body: body as Record<string, unknown> });
      if (name === "flip" && left > 0) {
        left -= 1;
        if (opts.applied) await inner(name, body);
        return opts.lost();
      }
      return inner(name, body);
    };
    return { backend, seen, count: (n: string) => seen.filter((x) => x.op === n).length };
  }
  const throws = (): Response => {
    throw new Error("network connection lost");
  };
  const bare502 = () => new Response("bad gateway", { status: 502 });

  for (const [name, lost] of [
    ["the call throws", throws],
    ["a bare 502", bare502],
  ] as const) {
    it(`${name}: the same flip again is answered ok, the job says reverted, flipped once`, async () => {
      const h = await shadowHistory();
      const rb = await startRollback(h.vp);
      const epoch = state().pointer.shadow!.epoch;
      const l = losingFlip({ times: 1, applied: true, lost });
      const out = await runRollbackRun(
        { ...deps(), publisher: l.backend },
        rbInput(rb, writeRun("ingest", C, C)),
      );
      expect(out).toMatchObject({ ok: true, state: "reverted" });
      if (!out.ok) return;
      expect(l.count("flip")).toBe(2);
      const s = state();
      expect(s.rollbacks[rb]).toMatchObject({ state: "done", revert_version_id: out.version_id });
      expect(s.pointer.shadow).toEqual({ version_id: out.version_id, epoch: epoch + 1 });
      expect(s.holds["shadow|*"]).toBeUndefined();
      expectSettled(rb);
    });
  }

  it("the flip never reached the DO: the second one applies it", async () => {
    const h = await shadowHistory();
    const rb = await startRollback(h.vp);
    const l = losingFlip({ times: 1, applied: false, lost: bare502 });
    const out = await runRollbackRun(
      { ...deps(), publisher: l.backend },
      rbInput(rb, writeRun("ingest", C, C)),
    );
    expect(out).toMatchObject({ ok: true, state: "reverted" });
    expect(l.count("flip")).toBe(2);
    expect(state().rollbacks[rb]!.state).toBe("done");
    expectSettled(rb);
  });

  it("no flip ever answers: the item goes back (never stuck on a guess); the next call lands Vr' on top", async () => {
    const h = await shadowHistory();
    const rb = await startRollback(h.vp);
    const r = writeRun("ingest", C, C);
    const l = losingFlip({ times: 99, applied: false, lost: throws });
    const first = await runRollbackRun({ ...deps(), publisher: l.backend }, rbInput(rb, r));
    expect(first).toMatchObject({ ok: false, error: "flip_no_answer", item_outcome: "retry" });
    expect(l.count("flip")).toBe(3);
    const X = shadowTip(); // the ref serves Vr, the DO never recorded the flip
    expect(X).not.toBe(h.vbCommit);
    expect(state().rollbacks[rb]!.state).toBe("reverting");
    expect(state().holds["shadow|*"]).toBeDefined();
    expectSettled(rb);
    const second = await runRollbackRun(deps(), rbInput(rb, r));
    expect(second).toMatchObject({ ok: true, state: "reverted" });
    if (!second.ok) return;
    expect(gh.commits.get(second.commit_sha!)!.parents[0]).toBe(X);
    expect(state().rollbacks[rb]).toMatchObject({
      state: "done",
      revert_version_id: second.version_id,
    });
    expectSettled(rb);
  });

  it("a refusal with an answer is not repeated (409 epoch_mismatch → one flip, retry)", async () => {
    const h = await shadowHistory();
    const rb = await startRollback(h.vp);
    const l = losingFlip({
      times: 99,
      applied: false,
      lost: () => Response.json({ error: "epoch_mismatch" }, { status: 409 }),
    });
    const out = await runRollbackRun(
      { ...deps(), publisher: l.backend },
      rbInput(rb, writeRun("ingest", C, C)),
    );
    expect(out).toMatchObject({ ok: false, error: "flip_epoch_mismatch", item_outcome: "retry" });
    expect(l.count("flip")).toBe(1);
  });

  it("the DO repeats ok only for the same lease, version and epoch, and writes nothing", async () => {
    const h = await shadowHistory();
    const rb = await startRollback(h.vp);
    const l = losingFlip({ times: 0, applied: true, lost: bare502 });
    const out = await runRollbackRun(
      { ...deps(), publisher: l.backend },
      rbInput(rb, writeRun("ingest", C, C)),
    );
    expect(out).toMatchObject({ ok: true, state: "reverted" });
    const same = l.seen.find((x) => x.op === "flip")!.body;
    const before = JSON.stringify([...storage.data]);
    expect(await op("flip", same)).toEqual({
      status: 200,
      body: expect.objectContaining({
        epoch: (same.expected_epoch as number) + 1,
        idempotent: true,
      }),
    });
    for (const other of [
      { lease_id: "l-other" },
      { lease_id: null },
      { version_id: h.vp },
      { version_id: h.vb },
      { version_id: "v-20261227T000000Z-ffffff" },
      { expected_epoch: (same.expected_epoch as number) + 1 },
    ]) {
      expect(await op("flip", { ...same, ...other }), JSON.stringify(other)).toMatchObject({
        status: 409,
        body: { error: "stale_lease" },
      });
    }
    expect(JSON.stringify([...storage.data])).toBe(before);
  });

  it("a theme build's lease gets no such answer after its done (rollback items only)", async () => {
    await runIngestVerdict(deps(), runInput(writeRun("ingest", C, c0)));
    const l = losingFlip({ times: 0, applied: true, lost: bare502 });
    const files = new Map([...servedAt(C), [ALPHA, '{"theme":"alpha","build":1}\n']]);
    const vb = await runShadowBuild(
      { ...deps(), publisher: l.backend },
      runInput(writeRun("publish", C, C, files)),
    );
    expect(vb).toMatchObject({ ok: true, state: "flipped" });
    expect(await op("flip", l.seen.find((x) => x.op === "flip")!.body)).toMatchObject({
      status: 409,
      body: { error: "stale_lease" },
    });
  });
});

describe("#1003 2: registerVersion and flip judge by the item, not by Vr's container mark", () => {
  it("Vr's row says container: true while its item (what registerVersion and flip judge by) does not", async () => {
    const h = await shadowHistory();
    const rb = await startRollback(h.vp);
    const out = await runRollbackRun(deps(), rbInput(rb, writeRun("ingest", C, C)));
    if (!out.ok) throw new Error("run");
    const s = state();
    const vr = s.versions[out.version_id!]!;
    expect(vr.container).toBe(true);
    expect(containerVerdictJob(s.queue[vr.queue_item_id]!)).toBe(false);
  });
});

describe("#1003 3/4: what a failed rollback item leaves on the record", () => {
  const slugs = (prefix: string, n: number) =>
    Array.from({ length: n }, (_, i) => `${prefix}${String(i).padStart(3, "0")}`);
  const max = PUBLISHER_LIMITS.maxHeldSlugs;

  /** A stopped rollback that already held `max` themes, retried and claimed again. */
  async function retriedWithHeld() {
    const h = await shadowHistory();
    const rb = await startRollback(h.vp);
    const first = await op("claim", {});
    const stuck = await op("done", {
      lease_id: first.body.lease_id,
      outcome: "stuck",
      refused: [{ path: ALPHA, reason: "first" }],
      held_slugs: slugs("a", max),
    });
    expect(stuck.status).toBe(200);
    expect((await op("retry_rollback", { rollback_id: rb })).status).toBe(200);
    const again = await op("claim", {});
    expect(again.body.item).toMatchObject({ kind: "rollback" });
    return { rb, lease: again.body.lease_id };
  }

  // #1024 2: the cut keeps the NEWEST maxHeldSlugs in insertion order (the
  // record's older themes first, this job's last), so the 5 oldest of the
  // record drop and this job's 5 stay. Sorted-first (the old way) dropped
  // every theme whose name sorted after the record's — the latest job's.
  const newest = () => [...slugs("a", max).slice(5), ...slugs("b", 5)];

  it("done(failed): the merged held_slugs keep the newest maxHeldSlugs (oldest 5 drop, this job's 5 stay)", async () => {
    const { rb, lease } = await retriedWithHeld();
    const d = await op("done", {
      lease_id: lease,
      outcome: "failed",
      held_slugs: slugs("b", 5),
    });
    expect(d.status).toBe(200);
    expect(state().rollbacks[rb]!.held_slugs).toEqual(newest());
  });

  it("done(stuck): the merged held_slugs are cut the same way", async () => {
    const { rb, lease } = await retriedWithHeld();
    const d = await op("done", {
      lease_id: lease,
      outcome: "stuck",
      refused: [{ path: ALPHA, reason: "second" }],
      held_slugs: slugs("b", 5),
    });
    expect(d.status).toBe(200);
    expect(state().rollbacks[rb]!.held_slugs).toEqual(newest());
    expect(d.body.held_slugs).toEqual(newest());
  });

  it("#1024 2 (review): this job's themes survive the cut even when the record already named them", async () => {
    const { rb, lease } = await retriedWithHeld();
    // the record holds a000..a199; this job holds 5 of those again plus 5 new
    const again = [...slugs("a", 5), ...slugs("b", 5)];
    const d = await op("done", {
      lease_id: lease,
      outcome: "stuck",
      refused: [{ path: ALPHA, reason: "second" }],
      held_slugs: again,
    });
    expect(d.status).toBe(200);
    const kept = state().rollbacks[rb]!.held_slugs!;
    expect(kept).toHaveLength(max);
    // every theme this job holds is still named, at the tail; a005..a009 dropped instead
    expect(kept.slice(-again.length)).toEqual(again);
    expect(kept).toEqual([...slugs("a", max).slice(10), ...again]);
  });

  it("#1024 2: the cut list still clears — clear_rollback_hold needs the checked tip only, not a named slug", async () => {
    const { rb, lease } = await retriedWithHeld();
    const d = await op("done", {
      lease_id: lease,
      outcome: "stuck",
      refused: [{ path: ALPHA, reason: "second" }],
      held_slugs: slugs("b", 5),
    });
    expect(d.status).toBe(200);
    const kept = state().rollbacks[rb]!.held_slugs!;
    expect(kept).toHaveLength(max);
    expect(kept).not.toContain(slugs("a", 1)[0]); // the oldest theme is no longer named
    // the clear is bound to the checked tip whatever the list says (#805/#878 (a))
    const bare = await op("clear_rollback_hold", {
      channel: "shadow",
      rollback_id: rb,
      confirm_ref_reverted: true,
    });
    expect([bare.status, bare.body.error]).toEqual([409, "reverted_tip_required"]);
    const checked = await op("clear_rollback_hold", {
      channel: "shadow",
      rollback_id: rb,
      reverted_tip: c0,
    });
    expect(checked.status).toBe(200);
    expect(checked.body).toMatchObject({ ok: true, rollback_id: rb, reverted_tip: c0 });
    const s = state();
    expect(s.holds["shadow|*"]).toBeUndefined();
    expect(s.reverted_tips.shadow).toMatchObject({ rollback_id: rb, tip: c0 });
  });

  it("done(failed): the record keeps refused + held and the one job_failed alert names both", async () => {
    const h = await shadowHistory();
    const rb = await startRollback(h.vp);
    const c = await op("claim", {});
    await op("done", {
      lease_id: c.body.lease_id,
      outcome: "failed",
      refused: [{ path: ALPHA, reason: "why" }],
      held_slugs: ["gamma"],
    });
    const s = state();
    expect(s.rollbacks[rb]).toMatchObject({
      state: "stuck",
      stuck_refusals: [{ path: ALPHA, reason: "why" }],
      held_slugs: ["gamma"],
    });
    const failed = s.alerts.filter((a) => a.kind === "job_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]!.detail).toContain(`; held: gamma; refused: ${ALPHA} (why)`);
  });
});

describe("#1024 2: the rollback job cuts its plan's held themes the way the DO does (the last maxHeldSlugs stay)", () => {
  const max = PUBLISHER_LIMITS.maxHeldSlugs;
  /** Vp = an ingest of C; a bad ingest of T1 = C + 201 added themes − beta (S3 refusal). */
  async function manyHeldHistory() {
    const vp = await runIngestVerdict(deps(), runInput(writeRun("ingest", C, c0)));
    if (!vp.ok) throw new Error("vp");
    const added: Record<string, string> = {};
    for (let i = 0; i <= max; i++) {
      const slug = `t${String(i).padStart(3, "0")}`;
      added[`${SERVED_REPO_PREFIX}themes/${slug}/lineage.json`] = `{"theme":"${slug}"}\n`;
    }
    const T1 = gh.seedCommit([C], { ...added, [BETA]: null });
    gh.refs.set("heads/develop", T1);
    await runIngestVerdict(deps(), runInput(writeRun("ingest", T1, C)));
    const rb = await startRollback(vp.version_id!);
    // the plan sorts its held themes (core `planRevert`), so "last" = the highest name
    const all = Object.keys(added).map((p) => servedThemeSlug(p)!);
    expect(all).toHaveLength(max + 1);
    return { rb, T1, all };
  }

  it("done(stuck) carries the plan's last maxHeldSlugs themes; the record keeps them, the first drops", async () => {
    const { rb, T1, all } = await manyHeldHistory();
    const seen: Array<{ op: string; body: Record<string, unknown> }> = [];
    const out = await runRollbackRun(
      { ...deps(), publisher: intercept(() => undefined, seen) },
      rbInput(rb, writeRun("ingest", T1, T1)),
    );
    // the answer names the whole plan; what the job SENDS the DO is cut
    expect(out).toMatchObject({
      ok: false,
      error: "rollback_stuck",
      item_outcome: "stuck",
      held_slugs: all,
    });
    const stuck = seen.find((x) => x.op === "done" && x.body.outcome === "stuck")!;
    expect(stuck.body.held_slugs).toEqual(all.slice(1));
    expect(state().rollbacks[rb]).toMatchObject({ state: "stuck", held_slugs: all.slice(1) });
    expectSettled(rb);
  });

  it("a refused done(stuck) → done(failed) carries the same last maxHeldSlugs themes", async () => {
    const { rb, T1, all } = await manyHeldHistory();
    const seen: Array<{ op: string; body: Record<string, unknown> }> = [];
    const refusing = intercept(
      (name, body) =>
        name === "done" && body.outcome === "stuck"
          ? new Response(JSON.stringify({ error: "stuck_after_commit" }), { status: 409 })
          : undefined,
      seen,
    );
    const out = await runRollbackRun(
      { ...deps(), publisher: refusing },
      rbInput(rb, writeRun("ingest", T1, T1)),
    );
    expect(out).toMatchObject({
      ok: false,
      error: "stuck_stuck_after_commit",
      item_outcome: "failed",
    });
    const failed = seen.find((x) => x.op === "done" && x.body.outcome === "failed")!;
    expect(failed.body.held_slugs).toEqual(all.slice(1));
    expect(state().rollbacks[rb]).toMatchObject({ state: "stuck", held_slugs: all.slice(1) });
    expectSettled(rb);
  });
});
