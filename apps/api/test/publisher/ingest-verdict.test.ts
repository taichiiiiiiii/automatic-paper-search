// design 57 §5.6・§12 PR8e-3c-2 (#968, stage 3): the ingest-verdict job end to
// end — a finished pipeline run of the Container gate's INGEST form in a fake
// private bucket, the REAL Publisher DO (in-memory storage, reading that
// bucket through its RELEASES_BUCKET binding), the fake GitHub with a
// contents: write App token. The cursor is the DO's: counterexamples for the
// binding (a newer but valid cursor, cursor = T, an unrelated cursor, T not
// on develop) all leave it where it was and write nothing to GitHub.
//
// Paths are built from SERVED_REPO_PREFIX (this test reads no repo file, so
// it stays out of the gate's data-only test selection, G8).
import { createHash, generateKeyPairSync } from "node:crypto";
import { INGEST_SHADOW_SCHEMA } from "@paperpilot/core/publisher-app";
import {
  isServedRepoPath,
  SERVED_EXACT_PATHS,
  SERVED_REPO_PREFIX,
  servedFilesDigestText,
} from "@paperpilot/core/served-paths";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  fromRows,
  PUBLISHER_INTERNAL_OPS,
  PUBLISHER_OPS,
  Publisher,
  type PublisherBackend,
} from "../../src/durable/publisher-object.js";
import { PUBLISHER_REPO, publisherAppConfig } from "../../src/publisher/app-config.js";
import { evaluateDailyCheck } from "../../src/publisher/daily-check.js";
import { MAX_REMOVED_BY_LOOKUPS, runIngestVerdict } from "../../src/publisher/ingest-verdict.js";
import { recordIngestVerdict } from "../../src/publisher/ingest-verdict-state.js";
import {
  applyRepair,
  claim,
  emptyPublisherState,
  enqueue,
  GATE_IDS,
  GATE_VERDICT_SCHEMA,
  ledgerCreated,
  type PublisherState,
  prepareCommit,
  type RuleContext,
  refObserved,
  refUpdated,
  registerVersion,
  tick,
} from "../../src/publisher/rules.js";
import type { ReleaseBucket } from "../../src/publisher/shadow-build.js";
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
/** #986 1: what the internal `enqueue_container` op passes (the job is marked). */
const MARKED = { container: true } as const;
const ALPHA = `${SERVED_REPO_PREFIX}themes/alpha/lineage.json`;
const BETA = `${SERVED_REPO_PREFIX}themes/beta/lineage.json`;
const BETA_FEED = `${SERVED_REPO_PREFIX}themes/beta/feed.xml`;
const SLOT = "shadow-0";
const EVENT = "2026-12-26T00:00:00Z";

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
let c0: string;
/** cursor (the DO's), an intermediate develop commit, and T (a human PR deleted beta). */
let C: string;
let C2: string;
let T: string;
/** cf/shadow: a theme-build shadow commit on C. */
let S: string;

const state = (): PublisherState => fromRows(new Map(storage.data));
const repoWrites = () =>
  gh.requests.filter((r) => r.method !== "GET" && r.path.startsWith("/repos/"));
const shadowTip = () => gh.refs.get("heads/cf/shadow");

/** The REAL DO over fresh storage whose stored ingest cursor is `cursor`. */
function boot(cursor: string | null, keep = false) {
  if (!keep) storage = memoryState();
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

const deps = () => ({
  publisher,
  bucket,
  config: publisherAppConfig(APP_ENV)!,
  fetch: gh.fetch,
  now: () => clock,
  sleep: async () => {},
});

/** P of a commit: path → content. */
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

interface Run {
  run: string;
  key: string;
}

let runSeq = 0;
/** Writes a finished ingest run's release (objects, manifest, gate.json) for `tip` gated from `cursor`. */
function writeIngestRun(
  tip: string,
  cursor: string,
  opts: {
    files?: Map<string, string>;
    removed?: string[];
    verdict?: Record<string, unknown>;
    manifest?: Record<string, unknown>;
  } = {},
): Run {
  runSeq += 1;
  const run = `ingest-run-${runSeq}`;
  const vid = `v-20261226T0000${String(runSeq).padStart(2, "0")}Z-abc123`;
  const key = `releases/shadow/20261226T0000${String(runSeq).padStart(2, "0")}Z-${vid}.json`;
  const files = opts.files ?? servedAt(tip);
  const atCursor = servedAt(cursor);
  const removed = opts.removed ?? [...atCursor.keys()].filter((p) => !files.has(p)).sort();
  const entries: Record<string, unknown> = {};
  const bySha: Record<string, string> = {};
  for (const [p, c] of [...files].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const s = sha256(c);
    bucket.set(`objects/sha256/${s}`, c);
    entries[p] = {
      sha256: s,
      size: Buffer.byteLength(c, "utf8"),
      git_blob: gitBlob(c),
      content_type: p.endsWith(".xml") ? "application/xml" : "application/json",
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
      kind: "ingest",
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
      ...opts.manifest,
    }),
  );
  bucket.set(
    `shadow/${SLOT}/${run}/gate.json`,
    JSON.stringify({
      schema: GATE_VERDICT_SCHEMA,
      mode: "ingest",
      verdict: "pass",
      tip,
      base: cursor,
      cursor,
      tree: treeWith(tip, files),
      files_sha256: sha256(servedFilesDigestText(bySha)),
      gates: GATE_IDS.map((g) => ({ id: g, status: "passed" })),
      failures: [],
      removed,
      removed_by: removed.map((path) => ({ path, commit: null, landed: null, app: null })),
      ...opts.verdict,
    }),
  );
  return { run, key };
}

const input = (r: Run) => ({ slot: SLOT, run_id: r.run, manifest_key: r.key });

/** A GitHub writer's ingest-shadow row for `commit` (the runner reports one aggregate mismatch). */
async function writerRow(commit: string, runId = "4242") {
  const blobs = Object.fromEntries(
    [...gh.flat(gh.commits.get(commit)!.tree)]
      .filter(([p]) => isServedRepoPath(p))
      .map(([p, e]) => [p, e.sha]),
  );
  const digest = sha256(servedFilesDigestText(blobs));
  const aggregates = Object.fromEntries(SERVED_EXACT_PATHS.map((p) => [p, "match"]));
  aggregates[SERVED_EXACT_PATHS[1]!] = "mismatch";
  const r = await publisher("record_ingest_shadow", {
    notice: {
      schema: INGEST_SHADOW_SCHEMA,
      source: "theme-feeds",
      run_id: runId,
      run_attempt: 1,
      commit,
      served_blobs_sha256: digest,
      served_files: Object.keys(blobs).length,
      as_of: EVENT,
      aggregates,
      error: null,
    },
    publisher: {
      on_develop: true,
      served_blobs_sha256: digest,
      served_files: Object.keys(blobs).length,
      error: null,
    },
  });
  expect(r.status).toBe(200);
}

beforeEach(() => {
  clock = Date.UTC(2026, 11, 26, 1, 0, 0);
  runSeq = 0;
  gh = new FakeGitHub({ owner: PUBLISHER_REPO.owner, repo: PUBLISHER_REPO.repo });
  gh.appLogin = BOT;
  const base: Record<string, string> = {
    "apps/web/app/page.tsx": "page",
    [ALPHA]: '{"theme":"alpha"}\n',
    [BETA]: '{"theme":"beta"}\n',
    [BETA_FEED]: "<feed/>\n",
  };
  for (const p of SERVED_EXACT_PATHS) base[p] = `{"agg":"${p}","n":1}\n`;
  c0 = gh.seedCommit([], base);
  C = gh.seedCommit([c0], { "README.md": "c" });
  C2 = gh.seedCommit([C], { [ALPHA]: '{"theme":"alpha","v":2}\n' });
  T = gh.seedCommit([C2], { [BETA]: null, [BETA_FEED]: null }, { login: "alice" });
  gh.refs.set("heads/develop", T);
  S = gh.seedCommit([c0, C], { [ALPHA]: '{"theme":"alpha","build":1}\n' }, { base: C, login: BOT });
  gh.refs.set("heads/cf/shadow", S);
  bucket = new FakeBucket();
  boot(C);
});

describe("runIngestVerdict: the happy path records, commits and advances the cursor", () => {
  it("commits T's tree on [cf/shadow, T], flips, moves the DO cursor to T, writes the verdict onto T's rows", async () => {
    await writerRow(T);
    const before = state().ingest_stats;
    const r = writeIngestRun(T, C);
    const out = await runIngestVerdict(deps(), input(r));
    expect(out).toMatchObject({
      ok: true,
      state: "committed",
      tip: T,
      cursor: T,
      run_id: r.run,
      rows: 1,
      aggregate_changes: [],
      removed: [BETA_FEED, BETA].sort(),
      removed_by_known: true,
    });
    if (!out.ok) return;
    // The served diff vs cf/shadow: alpha (the theme build's bytes go back to develop's) and beta's deletion.
    expect(out.changed).toEqual([ALPHA, BETA_FEED, BETA].sort());
    const x = gh.commits.get(out.commit_sha!)!;
    expect(shadowTip()).toBe(out.commit_sha);
    expect(x.parents).toEqual([S, T]);
    expect(x.tree).toBe(gh.commits.get(T)!.tree);
    expect(x.message).toBe(`data(publisher): ingest ingest (${out.version_id})`);
    // No tree POST: T's tree is committed as it is; develop never written.
    expect(repoWrites().some((w) => w.path.endsWith("/git/trees"))).toBe(false);
    expect(repoWrites().every((w) => !/heads\/develop/.test(w.path))).toBe(true);
    expect(gh.refs.get("heads/develop")).toBe(T);
    const s = state();
    expect(s.cursor.shadow).toBe(T);
    expect(s.versions[out.version_id!]).toMatchObject({ kind: "ingest", state: "flipped" });
    expect(s.pointer.shadow!.version_id).toBe(out.version_id);
    const item = Object.values(s.queue)[0]!;
    expect(item).toMatchObject({ kind: "ingest", state: "done", outcome: "done" });
    // The row: the runner's report kept, the rebuild half replaced by the Container's.
    const row = s.ingest_shadows["theme-feeds:4242:1"]!;
    expect(row.runner_report).toMatchObject({ rebuild_match: false, match: false });
    expect(row.runner_report!.aggregates![SERVED_EXACT_PATHS[1]!]).toBe("mismatch");
    expect(row.github.aggregates![SERVED_EXACT_PATHS[1]!]).toBe("mismatch");
    expect(row.container_verdict).toMatchObject({
      run_id: r.run,
      cursor: C,
      rebuild_match: true,
      outcome: "committed",
      commit_sha: out.commit_sha,
    });
    expect(row.rebuild_match).toBe(true);
    expect(row.match).toBe(true);
    // The counts moved by the row's change (measured stays, matched +1).
    expect(s.ingest_stats.all).toEqual({ ...before.all, matched: before.all!.matched + 1 });
    // D-57-15: removed_by re-fetched from GitHub (the human PR's commit, not the App).
    const v = s.ingest_verdicts[r.run]!;
    expect(v.removed_by).toEqual(
      [BETA_FEED, BETA].sort().map((path) => ({
        path,
        commit: { sha: T, author: "alice", author_email: "alice@example.com", app: false },
        landed: null,
        app: false,
      })),
    );
    expect(v.removed_by_known).toBe(true);
    // The Publisher's manifest: this version, data_commit = X, created once.
    const vrow = s.versions[out.version_id!]!;
    const man = JSON.parse(await (await bucket.get(vrow.manifest_key!))!.text());
    expect(man).toMatchObject({ kind: "ingest", data_commit: out.commit_sha, removed: v.removed });
  });

  for (const int8_kernel of ["x64-maddubs", "unknown", undefined]) {
    it(`#947: an ingest computes no embeddings: int8_kernel ${int8_kernel ?? "(none)"} never refuses it`, async () => {
      await writerRow(T);
      const r = writeIngestRun(T, C, { manifest: { int8_kernel } });
      const out = await runIngestVerdict(deps(), input(r));
      expect(out).toMatchObject({ ok: true, state: "committed", tip: T, cursor: T });
    });
  }

  it("a rebuilt aggregate is committed on T (only the aggregates may differ from T's blobs)", async () => {
    const files = servedAt(T);
    files.set(SERVED_EXACT_PATHS[0]!, '{"agg":"rebuilt"}\n');
    const r = writeIngestRun(T, C, { files });
    const out = await runIngestVerdict(deps(), input(r));
    expect(out).toMatchObject({
      ok: true,
      state: "committed",
      aggregate_changes: [SERVED_EXACT_PATHS[0]],
    });
    if (!out.ok) return;
    expect(gh.fileAt(out.commit_sha!, SERVED_EXACT_PATHS[0]!)).toBe('{"agg":"rebuilt"}\n');
    expect(state().ingest_verdicts[r.run]!.rebuild_match).toBe(false);
    // #973 5/6 (D-57-20/21): the version keeps the cursor proof and names the
    // aggregate that only the Container vouches for (refused off shadow).
    expect(state().versions[out.version_id!]).toMatchObject({
      cursor_from: C,
      aggregates_unverified: [SERVED_EXACT_PATHS[0]],
    });
  });

  it("cf/shadow's tip is the pointer's commit and a later release leaves P alone: no commit, done(unchanged), the cursor moves to T2", async () => {
    // A first run commits + flips X' (pointer = cf/shadow's tip, cursor T); the cursor is NOT put back.
    const first = await runIngestVerdict(deps(), input(writeIngestRun(T, C)));
    expect(first).toMatchObject({ ok: true, state: "committed", cursor: T });
    const X = shadowTip();
    // A later develop commit T2 that does not touch P: the next release is gated from T.
    const T2 = gh.seedCommit([T], { "README.md": "t2" });
    gh.refs.set("heads/develop", T2);
    const writes = repoWrites().length;
    const r = writeIngestRun(T2, T);
    const out = await runIngestVerdict(deps(), input(r));
    expect(out).toMatchObject({
      ok: true,
      state: "unchanged",
      commit_sha: null,
      changed: [],
      tip: T2,
    });
    expect(repoWrites()).toHaveLength(writes);
    expect(shadowTip()).toBe(X);
    const s = state();
    expect(s.cursor.shadow).toBe(T2);
    expect(Object.values(s.queue).find((i) => i.payload.run_id === r.run)).toMatchObject({
      state: "done",
      outcome: "unchanged",
    });
  });

  it("idempotent: the same run again answers already_applied, writes nothing, keeps the cursor", async () => {
    const r = writeIngestRun(T, C);
    const first = await runIngestVerdict(deps(), input(r));
    expect(first).toMatchObject({ ok: true, state: "committed" });
    const writes = repoWrites().length;
    const tip = shadowTip();
    const again = await runIngestVerdict(deps(), input(r));
    expect(again).toMatchObject({ ok: true, state: "already_applied", tip: T, run_id: r.run });
    expect(repoWrites()).toHaveLength(writes);
    expect(shadowTip()).toBe(tip);
    const s = state();
    expect(s.cursor.shadow).toBe(T);
    expect(Object.values(s.queue)).toHaveLength(1);
    // The same run id with another manifest key is not "applied" silently.
    const other = await runIngestVerdict(deps(), {
      ...input(r),
      manifest_key: writeIngestRun(T, T).key,
    });
    expect(other).toMatchObject({ ok: false });
  });

  it("a writer's row that arrives after the verdict picks it up", async () => {
    const r = writeIngestRun(T, C);
    expect(await runIngestVerdict(deps(), input(r))).toMatchObject({ ok: true });
    await writerRow(T, "5151");
    const row = state().ingest_shadows["theme-feeds:5151:1"]!;
    expect(row.container_verdict?.run_id).toBe(r.run);
    expect(row.runner_report?.rebuild_match).toBe(false);
    expect(row.match).toBe(true);
  });
});

describe("the cursor binding: counterexamples leave the cursor and GitHub untouched", () => {
  const refusedWithoutWrites = async (r: Run, error: string, cursor: string) => {
    const out = await runIngestVerdict(deps(), input(r));
    expect(out).toMatchObject({ ok: false, stage: "job", error, item_outcome: "failed" });
    expect(repoWrites()).toHaveLength(0);
    expect(shadowTip()).toBe(S);
    const s = state();
    expect(s.cursor.shadow).toBe(cursor);
    expect(Object.keys(s.ingest_verdicts ?? {})).toHaveLength(0);
    expect(Object.values(s.queue)[0]).toMatchObject({ kind: "ingest", state: "failed" });
    return out;
  };

  it("a newer but valid cursor (C ≤ C2 ≤ T) is refused: gate.json's cursor must be the DO's", async () => {
    const out = await refusedWithoutWrites(writeIngestRun(T, C2), "cursor_mismatch", C);
    if (!out.ok) expect(out.detail).toContain(C.slice(0, 12));
  });

  it("cursor = T is refused while the DO's cursor is elsewhere", async () => {
    await refusedWithoutWrites(writeIngestRun(T, T, { removed: [] }), "cursor_mismatch", C);
  });

  it("cursor = T is accepted when the DO's cursor is T", async () => {
    boot(T);
    const out = await runIngestVerdict(deps(), input(writeIngestRun(T, T, { removed: [] })));
    expect(out).toMatchObject({ ok: true, state: "committed", removed: [] });
    expect(state().cursor.shadow).toBe(T);
  });

  it("an unrelated cursor (not an ancestor of T) is refused even when the DO holds it", async () => {
    const U = gh.seedCommit([c0], { "README.md": "side" });
    boot(U);
    await refusedWithoutWrites(writeIngestRun(T, U), "cursor_not_ancestor", U);
  });

  it("T not on develop is refused (compare T...develop is not ahead/identical)", async () => {
    const side = gh.seedCommit([C], { [ALPHA]: '{"theme":"alpha","pr":1}\n' });
    await refusedWithoutWrites(writeIngestRun(side, C), "tip_not_on_develop", C);
  });

  it("no stored cursor: refused (the first cursor comes from a flipped shadow version)", async () => {
    boot(null);
    const out = await runIngestVerdict(deps(), input(writeIngestRun(T, C)));
    expect(out).toMatchObject({ ok: false, error: "cursor_unset", item_outcome: "failed" });
    expect(repoWrites()).toHaveLength(0);
    expect(state().cursor.shadow ?? null).toBeNull();
  });

  it("a release file that is not T's blob (other than the aggregates) is refused", async () => {
    const files = servedAt(T);
    files.set(ALPHA, '{"theme":"alpha","forged":1}\n');
    await refusedWithoutWrites(writeIngestRun(T, C, { files }), "release_not_tip", C);
  });

  it("a removed list that is not P(cursor) − P(T) on GitHub is refused", async () => {
    await refusedWithoutWrites(writeIngestRun(T, C, { removed: [BETA] }), "removed_mismatch", C);
  });

  it("a failed ref update leaves the cursor (and the queue item) behind", async () => {
    gh.faults.push({
      method: "PATCH",
      path: /git\/refs\/heads\/cf\/shadow/,
      status: 422,
      times: 1,
    });
    const out = await runIngestVerdict(deps(), input(writeIngestRun(T, C)));
    expect(out).toMatchObject({ ok: false, stage: "job" });
    const s = state();
    expect(s.cursor.shadow).toBe(C);
    expect(shadowTip()).toBe(S);
    expect(Object.keys(s.ingest_verdicts ?? {})).toHaveLength(0);
  });
});

describe("release re-checks before the claim (nothing written)", () => {
  it("a publish-form run, a verdict whose base is not its cursor, a digest mismatch, a missing object", async () => {
    const cases: Array<[Run, string]> = [
      [writeIngestRun(T, C, { manifest: { kind: "publish" } }), "not_an_ingest_run"],
      [writeIngestRun(T, C, { verdict: { base: C2 } }), "verdict_base_not_cursor"],
      [
        writeIngestRun(T, C, { verdict: { files_sha256: "0".repeat(64) } }),
        "verdict_files_mismatch",
      ],
      [writeIngestRun(T, C, { verdict: { mode: "publish" } }), "verdict_invalid"],
      [writeIngestRun(T, C, { verdict: { removed: [] } }), "verdict_removed_mismatch"],
    ];
    for (const [r, error] of cases) {
      const out = await runIngestVerdict(deps(), input(r));
      expect(out).toMatchObject({ ok: false, stage: "release", error });
    }
    expect(storage.data.get("cursor:shadow")).toBe(C);
    expect(Object.keys(state().queue)).toHaveLength(0);
    expect(gh.requests).toHaveLength(0);
  });
});

describe("D-57-15 removed_by: re-fetched (bounded) or unknown", () => {
  it("a failed lookup records commit null, app null and removed_by_known false (never app false)", async () => {
    gh.faults.push({ method: "GET", path: /\/commits\?/, status: 500, times: 10 });
    const r = writeIngestRun(T, C);
    const out = await runIngestVerdict(deps(), input(r));
    expect(out).toMatchObject({ ok: true, removed_by_known: false });
    const v = state().ingest_verdicts[r.run]!;
    expect(v.removed_by.every((e) => e.commit === null && e.app === null)).toBe(true);
  });

  it("the App's own deletion is marked app: true (information only)", async () => {
    const T2 = gh.seedCommit([T], { [ALPHA]: null }, { login: BOT });
    gh.refs.set("heads/develop", T2);
    const r = writeIngestRun(T2, C);
    const out = await runIngestVerdict(deps(), input(r));
    expect(out).toMatchObject({ ok: true });
    const v = state().ingest_verdicts[r.run]!;
    expect(v.removed_by.find((e) => e.path === ALPHA)).toMatchObject({ app: true });
    expect(MAX_REMOVED_BY_LOOKUPS).toBeGreaterThan(0);
  });
});

describe("DO rules: the binding is the DO's, atomic, and the tripwire stays", () => {
  const ctx = (channels: Array<"shadow" | "prod"> = ["shadow"]) => ({
    now: clock,
    newId: (() => {
      let n = 0;
      return () => `id${++n}`;
    })(),
    channels,
  });
  const payload = { slot: SLOT, run_id: "r1", manifest_key: "releases/shadow/x.json" };
  const verdict = (cursor: string) => ({
    ...payload,
    tip: T,
    cursor,
    tree: gh.commits.get(T)!.tree,
    files_sha256: "a".repeat(64),
    aggregate_changes: [],
    rebuild_match: true,
    removed: [],
    removed_count: 0,
    removed_by: [],
    removed_by_known: true,
  });

  it("record_ingest_verdict refuses a cursor other than the stored one and changes nothing", () => {
    const s = emptyPublisherState();
    s.cursor.shadow = C;
    const c = ctx();
    expect(enqueue(s, c, { kind: "ingest", channel: "shadow", payload }, MARKED).status).toBe(200);
    const lease = claim(s, c).body.lease_id as string;
    const before = JSON.stringify(s);
    for (const cur of [C2, T]) {
      const r = recordIngestVerdict(s, c, {
        lease_id: lease,
        outcome: "unchanged",
        verdict: verdict(cur),
      });
      expect(r.body).toMatchObject({ ok: false, error: "cursor_mismatch", cursor: C });
      expect(JSON.stringify(s)).toBe(before);
    }
    // A committed outcome without a version of this job is refused the same way (nothing flips).
    const r = recordIngestVerdict(s, c, {
      lease_id: lease,
      outcome: "committed",
      version_id: "v-20261226T000000Z-abcdef",
      expected_epoch: 0,
      verdict: verdict(C),
    });
    expect(r.body).toMatchObject({ ok: false, error: "unknown_version" });
    expect(JSON.stringify(s)).toBe(before);
    // The stored cursor: accepted, cursor = T.
    const ok = recordIngestVerdict(s, c, {
      lease_id: lease,
      outcome: "unchanged",
      verdict: verdict(C),
    });
    expect(ok.status).toBe(200);
    expect(s.cursor.shadow).toBe(T);
    expect(s.ingest_verdicts.r1).toMatchObject({ outcome: "unchanged", cursor: C, tip: T });
  });

  it("all or nothing: a flip that does not move the cursor to T leaves no trace", () => {
    const s = emptyPublisherState();
    s.cursor.shadow = C;
    const c = ctx();
    enqueue(s, c, { kind: "ingest", channel: "shadow", payload }, MARKED);
    const claimed = claim(s, c).body;
    const lease = claimed.lease_id as string;
    const vid = "v-20261226T000000Z-abcdef";
    const tree = gh.commits.get(T)!.tree;
    const gate = {
      schema: GATE_VERDICT_SCHEMA,
      mode: "ingest" as const,
      verdict: "pass" as const,
      tip: T,
      tree,
      files_sha256: "a".repeat(64),
      gates: GATE_IDS.map((id) => ({ id, status: "passed" })),
    };
    expect(
      registerVersion(s, c, lease, { version_id: vid, base_tip: T, will_commit: true, gate })
        .status,
    ).toBe(200);
    const X = "e".repeat(40);
    expect(
      ledgerCreated(s, c, lease, {
        version_id: vid,
        commit_sha: X,
        parent_shas: [S, T],
        commit_tree: tree,
      }).status,
    ).toBe(200);
    expect(
      prepareCommit(
        s,
        c,
        lease,
        { version_id: vid, manifest_key: `releases/shadow/20261226T000000Z-${vid}.json` },
        { ok: true, reasons: [], files_sha256: "a".repeat(64) },
      ).status,
    ).toBe(200);
    expect(refUpdated(s, c, lease, { version_id: vid }).status).toBe(200);
    // A ledger row whose second parent is not T: the flip would not advance the cursor.
    s.ledger[X]!.parent_shas = [S, C2];
    const before = JSON.stringify(s);
    const r = recordIngestVerdict(s, c, {
      lease_id: lease,
      outcome: "committed",
      version_id: vid,
      expected_epoch: claimed.epoch as number,
      verdict: { ...verdict(C), files_sha256: "a".repeat(64), tree },
    });
    expect(r.body).toMatchObject({ ok: false, error: "cursor_not_advanced" });
    expect(JSON.stringify(s)).toBe(before);
    expect(s.versions[vid]!.state).toBe("committed");
  });

  it("record_ingest_verdict is internal: the operator bearer's /api/publisher/:op cannot reach it", () => {
    expect(PUBLISHER_OPS as readonly string[]).not.toContain("record_ingest_verdict");
    expect(PUBLISHER_INTERNAL_OPS as readonly string[]).toContain("record_ingest_verdict");
  });

  it("container_verdict_unprotected: a Container ingest run is still refused on a non-shadow channel", () => {
    const s = emptyPublisherState();
    const c = ctx(["shadow", "prod"]);
    expect(enqueue(s, c, { kind: "ingest", channel: "prod", payload }, MARKED).status).toBe(200);
    const lease = claim(s, c).body.lease_id as string;
    const r = registerVersion(s, c, lease, {
      version_id: "v-20261226T000000Z-abcdef",
      base_tip: T,
      will_commit: true,
      // #973 6: even with every aggregate GitHub's own bytes, the tripwire refuses.
      aggregates_unverified: [],
      gate: {
        schema: GATE_VERDICT_SCHEMA,
        mode: "ingest",
        verdict: "pass",
        tip: T,
        tree: gh.commits.get(T)!.tree,
        files_sha256: "a".repeat(64),
        gates: GATE_IDS.map((id) => ({ id, status: "passed" })),
      },
    });
    expect(r).toMatchObject({ status: 409, body: { error: "container_verdict_unprotected" } });
  });

  it("an ingest payload that names a run must have exactly the run's three keys", () => {
    const s = emptyPublisherState();
    const c = ctx();
    expect(
      enqueue(
        s,
        c,
        { kind: "ingest", channel: "shadow", payload: { ...payload, cursor: C } },
        MARKED,
      ).status,
    ).toBe(400);
    expect(enqueue(s, c, { kind: "ingest", channel: "shadow", payload: {} }).status).toBe(200);
  });
});

describe("POST /api/publisher-jobs/ingest-verdict", () => {
  const handler = () =>
    createPublisherJobsHandler({
      publisher: () => publisher,
      fetch: gh.fetch,
      now: () => clock,
      sleep: async () => {},
    });
  const env = (over: Record<string, unknown> = {}) =>
    ({ ...APP_ENV, PUBLISHER_TOKEN: "tok", RELEASES_BUCKET: bucket, ...over }) as unknown as Env;
  const req = (body: unknown, auth: string) =>
    new Request("https://api.test/api/publisher-jobs/ingest-verdict", {
      method: "POST",
      headers: { authorization: auth, "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  it("404 unless PUBLISHER_ENABLED is exactly 1; 401 without the PUBLISHER_TOKEN bearer", async () => {
    const r = writeIngestRun(T, C);
    for (const flag of [undefined, "", "0", "true"]) {
      const res = await handler()(
        req(input(r), "Bearer tok"),
        env({ PUBLISHER_ENABLED: flag }),
        "ingest-verdict",
      );
      expect(res.status).toBe(404);
    }
    expect((await handler()(req(input(r), "Bearer nope"), env(), "ingest-verdict")).status).toBe(
      401,
    );
    expect(gh.requests).toHaveLength(0);
    expect(storage.data.get("cursor:shadow")).toBe(C);
  });

  it("the bearer path runs the job (200) and a bad body is 400", async () => {
    const r = writeIngestRun(T, C);
    const ok = await handler()(req(input(r), "Bearer tok"), env(), "ingest-verdict");
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true, state: "committed", cursor: T });
    const bad = await handler()(req({ slot: SLOT }, "Bearer tok"), env(), "ingest-verdict");
    expect(bad.status).toBe(400);
  });
});

describe("#973 1b/1c/3: repair, `unchanged` against the pointer, plain vs run ingest items", () => {
  const ctx = (now: () => number) => ({
    get now() {
      return now();
    },
    newId: (() => {
      let n = 0;
      return () => `id${++n}`;
    })(),
    channels: ["shadow" as const],
  });
  const payload = { slot: SLOT, run_id: "r1", manifest_key: "releases/shadow/x.json" };
  const vid = "v-20261226T000000Z-abcdef";
  const X = "e".repeat(40);
  const FILES = "a".repeat(64);
  const verdict = () => ({
    ...payload,
    tip: T,
    cursor: C,
    tree: gh.commits.get(T)!.tree,
    files_sha256: FILES,
    aggregate_changes: [],
    rebuild_match: true,
    removed: [],
    removed_count: 0,
    removed_by: [],
    removed_by_known: true,
  });
  /** The job got as far as `refUpdated` (cf/shadow moved to X) and stopped before record. */
  function committedNotRecorded() {
    let now = 1_000_000;
    const s = emptyPublisherState();
    s.cursor.shadow = C;
    const c = ctx(() => now);
    enqueue(s, c, { kind: "ingest", channel: "shadow", payload }, MARKED);
    const claimed = claim(s, c).body;
    const lease = claimed.lease_id as string;
    const tree = gh.commits.get(T)!.tree;
    const gate = {
      schema: GATE_VERDICT_SCHEMA,
      mode: "ingest" as const,
      verdict: "pass" as const,
      tip: T,
      tree,
      files_sha256: FILES,
      gates: GATE_IDS.map((id) => ({ id, status: "passed" })),
    };
    registerVersion(s, c, lease, {
      version_id: vid,
      base_tip: T,
      will_commit: true,
      gate,
      cursor_from: C, // #973 5: the job compared C...T on GitHub
    });
    ledgerCreated(s, c, lease, {
      version_id: vid,
      commit_sha: X,
      parent_shas: [S, T],
      commit_tree: tree,
    });
    prepareCommit(
      s,
      c,
      lease,
      { version_id: vid, manifest_key: `releases/shadow/20261226T000000Z-${vid}.json` },
      { ok: true, reasons: [], files_sha256: FILES },
    );
    refUpdated(s, c, lease, { version_id: vid });
    return {
      s,
      c,
      lease,
      tree,
      epoch: claimed.epoch as number,
      advance: (ms: number) => (now += ms),
    };
  }

  it("1b: commit, then record never ran: +5 min the repair supersedes (rebuild alert), the cursor stays", () => {
    const k = committedNotRecorded();
    expect(k.s.versions[vid]!.state).toBe("committed");
    k.advance(5 * 60_000 + 1);
    const r = applyRepair(k.s, k.c, vid, { ok: true, reasons: [], files_sha256: FILES });
    expect(r.body).toMatchObject({ action: "superseded" });
    expect(String((r.body.reasons as string[]).join(";"))).toContain("flips only in its job");
    expect(k.s.versions[vid]!.state).toBe("superseded");
    expect(k.s.cursor.shadow).toBe(C);
    expect(
      Object.values(k.s.queue).some((i) => i.kind === "rebuild" && i.state === "pending"),
    ).toBe(true);
  });

  it("1c: `unchanged` is refused (409, retryable) while a shadow version is committed but not flipped", () => {
    const k = committedNotRecorded();
    const before = JSON.stringify(k.s);
    const r = recordIngestVerdict(k.s, k.c, {
      lease_id: k.lease,
      outcome: "unchanged",
      verdict: verdict(),
    });
    expect(r).toMatchObject({ status: 409, body: { error: "shadow_ref_ahead_of_pointer" } });
    expect(JSON.stringify(k.s)).toBe(before);
    expect(k.s.cursor.shadow).toBe(C);
  });

  it("1c: also refused when the pointer is not on the newest live Publisher commit; accepted once it is", () => {
    const k = committedNotRecorded();
    k.s.versions[vid]!.state = "flipped"; // flipped elsewhere, the pointer still names nothing
    const r1 = recordIngestVerdict(k.s, k.c, {
      lease_id: k.lease,
      outcome: "unchanged",
      verdict: verdict(),
    });
    expect(r1).toMatchObject({ status: 409, body: { error: "shadow_ref_ahead_of_pointer" } });
    k.s.pointer.shadow = { version_id: vid, epoch: k.epoch };
    const r2 = recordIngestVerdict(k.s, k.c, {
      lease_id: k.lease,
      outcome: "unchanged",
      verdict: verdict(),
    });
    expect(r2.status).toBe(200);
    expect(k.s.cursor.shadow).toBe(T);
  });

  /** The Worker dies on `record_ingest_verdict` (after cf/shadow moved to X); the lease then expires. */
  async function strandedAtX(waitMin = 60) {
    let dropped = 0;
    const real = publisher;
    const flaky: PublisherBackend = (op, body) => {
      if (op === "record_ingest_verdict") {
        dropped += 1;
        throw new Error("worker stopped");
      }
      return real(op, body);
    };
    const r = writeIngestRun(T, C);
    const d = { ...deps(), publisher: flaky };
    await expect(runIngestVerdict(d, input(r))).rejects.toThrow("worker stopped");
    expect(dropped).toBe(1);
    const X = shadowTip()!;
    expect(X).not.toBe(S);
    expect(gh.commits.get(X)!.tree).toBe(gh.commits.get(T)!.tree);
    const s = state();
    expect(Object.values(s.versions)).toMatchObject([{ state: "committed", publisher_commit: X }]);
    expect(s.cursor.shadow).toBe(C);
    clock += waitMin * 60_000; // the lease expires
    return { r, X };
  }

  it("#973 stranded X: the same run again commits X' [X, T] over it, flips, cursor = T (no 409 loop)", async () => {
    const { r, X } = await strandedAtX();
    const out = await runIngestVerdict(deps(), input(r));
    expect(out).toMatchObject({ ok: true, state: "committed", tip: T, cursor: T, changed: [] });
    if (!out.ok) return;
    const x2 = out.commit_sha!;
    expect(x2).not.toBe(X);
    expect(shadowTip()).toBe(x2);
    expect(gh.commits.get(x2)!.parents).toEqual([X, T]);
    expect(gh.commits.get(x2)!.tree).toBe(gh.commits.get(T)!.tree);
    const s = state();
    expect(s.cursor.shadow).toBe(T);
    expect(s.versions[out.version_id!]).toMatchObject({ state: "flipped", publisher_commit: x2 });
    expect(s.pointer.shadow!.version_id).toBe(out.version_id);
    expect(s.ingest_verdicts[r.run]).toMatchObject({ outcome: "committed", commit_sha: x2 });
  });

  it("#973 (a): a theme that matches stranded X but differs from the pointer is still held (theme_held, nothing written)", async () => {
    const { r, X } = await strandedAtX();
    // alpha is held; X (T's tree) already serves alpha's bytes, so the diff vs cf/shadow has none.
    const hold = {
      channel: "shadow",
      slug: "alpha",
      reason: "gate",
      version_id: null,
      created_at: clock,
    };
    storage.data.set("hold:shadow|alpha", hold);
    boot(null, true);
    const writes = repoWrites().length;
    const out = await runIngestVerdict(deps(), input(r));
    expect(out).toMatchObject({ ok: false, error: "theme_held", detail: "alpha" });
    expect(repoWrites()).toHaveLength(writes);
    expect(shadowTip()).toBe(X);
    const s = state();
    expect(s.cursor.shadow).toBe(C);
    expect(s.pointer.shadow!.version_id).toBeNull();
    expect(Object.values(s.versions)).toHaveLength(1);
  });

  it("#973 (b)+(d): production order: repair supersedes X, the first re-run defers the rebuild, the second commits X' [X, T], flips; the daily check finds nothing", async () => {
    const { r, X } = await strandedAtX(16); // lease (15 min) over, ingest not yet starved (30 min)
    await pub.alarm(); // lease expiry + the repair of the stuck commit (+5 min)
    const afterRepair = state();
    expect(Object.values(afterRepair.versions)).toMatchObject([
      { state: "superseded", publisher_commit: X },
    ]);
    expect(
      Object.values(afterRepair.queue).some((i) => i.kind === "rebuild" && i.state === "pending"),
    ).toBe(true);
    // 1st re-run: the rebuild item is claimed first; this job has no stage-3 handler for it.
    const writes = repoWrites().length;
    const first = await runIngestVerdict(deps(), input(r));
    expect(first).toMatchObject({ ok: false, error: "no_stage3_handler" });
    expect(repoWrites()).toHaveLength(writes);
    expect(state().cursor.shadow).toBe(C);
    // 2nd re-run (inside the defer's 60 s wait): the rebuild is not claimable, the run's own item commits X' [X, T] and flips.
    const second = await runIngestVerdict(deps(), input(r));
    expect(second).toMatchObject({ ok: true, state: "committed", cursor: T });
    if (!second.ok) return;
    const x2 = second.commit_sha!;
    expect(gh.commits.get(x2)!.parents).toEqual([X, T]);
    const s = state();
    expect(s.cursor.shadow).toBe(T);
    expect(s.pointer.shadow!.version_id).toBe(second.version_id);
    const input2 = {
      app_commits: [X, x2].map((sha) => ({
        sha,
        ref: "refs/heads/cf/shadow",
        parents: gh.commits.get(sha)!.parents,
        by_app: true,
        files: [],
      })),
      ledger: Object.values(s.ledger),
      shadow: { previous_tip: null, current_tip: x2, contains_previous: null },
    };
    expect(evaluateDailyCheck(input2)).toEqual([]);
  });

  /** Repair supersedes stranded X (+ its rebuild), `between` runs, then the two re-runs flip X'. */
  async function repairedThenFlipped(between: () => Promise<void> = async () => {}) {
    const { r, X } = await strandedAtX(16);
    await pub.alarm();
    const xVersion = Object.values(state().versions)[0]!.version_id;
    const queued = rebuilds();
    expect(queued).toMatchObject([
      { state: "pending", payload: { slug: null, reason: `repair refused ${xVersion}` } },
    ]);
    await between();
    expect(await runIngestVerdict(deps(), input(r))).toMatchObject({ error: "no_stage3_handler" });
    const out = await runIngestVerdict(deps(), input(r));
    expect(out).toMatchObject({ ok: true, state: "committed", cursor: T });
    return { X, xVersion, repairItem: queued[0]!.item_id };
  }
  /** The re-run commits X2 [X, T] and the Worker dies on the record again; the repair refuses X2. */
  async function strandedAtX2(r: ReturnType<typeof writeIngestRun>, X: string) {
    const real = publisher;
    const flaky: PublisherBackend = (op, body) => {
      if (op === "record_ingest_verdict") throw new Error("the Worker died");
      return real(op, body);
    };
    await runIngestVerdict({ ...deps(), publisher: flaky }, input(r)).catch(() => null);
    expect(gh.commits.get(shadowTip()!)!.parents).toEqual([X, T]);
    const x2 = Object.values(state().versions).find((v) => v.publisher_commit === shadowTip())!;
    expect(x2.state).toBe("committed");
    clock += 16 * 60_000;
    await pub.alarm();
    expect(state().versions[x2.version_id]!.state).toBe("superseded");
    return x2.version_id;
  }
  const rebuilds = () => Object.values(state().queue).filter((i) => i.kind === "rebuild");
  const operatorRebuild = async (slug: string | null) => {
    const res = await publisher("enqueue", {
      kind: "rebuild",
      channel: "shadow",
      payload: { slug },
    });
    expect(res.status).toBe(200);
    return (await res.json()) as { item_id: string; merged: boolean };
  };

  it("#973: the flip of X' closes the rebuild X's repair queued; the next release T2 passes on its first call, no code_drift_timeout", async () => {
    const { repairItem } = await repairedThenFlipped();
    expect(rebuilds()).toMatchObject([
      { item_id: repairItem, state: "done", outcome: "settled_by_flip", lease_id: null },
    ]);
    expect(rebuilds()[0]!.finished_at).toBe(clock);
    // Past the defer's wait and the 30 min drift limit: a leftover rebuild would be claimed first.
    clock += 40 * 60_000;
    await pub.alarm();
    const T2 = gh.seedCommit([T], { "README.md": "t2" });
    gh.refs.set("heads/develop", T2);
    const out = await runIngestVerdict(deps(), input(writeIngestRun(T2, T)));
    expect(out).toMatchObject({ ok: true, state: "unchanged", tip: T2 });
    const s = state();
    expect(s.cursor.shadow).toBe(T2);
    expect(s.alerts.filter((a) => a.kind === "code_drift_timeout")).toEqual([]);
    expect(Object.values(s.queue).filter((i) => i.state !== "done")).toEqual([]);
  });

  it("#973: stranded twice (X, then X2 on X): the flip closes the one rebuild both repairs asked for", async () => {
    const { r, X } = await strandedAtX(16);
    await pub.alarm();
    expect(await runIngestVerdict(deps(), input(r))).toMatchObject({ error: "no_stage3_handler" });
    const again = await strandedAtX2(r, X);
    const [item] = rebuilds();
    expect(rebuilds()).toHaveLength(1);
    expect(item!.payload.also).toEqual([`repair refused ${again}`]);
    // The run's item has waited over 30 min by now: the starvation guard claims it first.
    expect(await runIngestVerdict(deps(), input(r))).toMatchObject({ ok: true, cursor: T });
    expect(rebuilds()).toMatchObject([{ state: "done", outcome: "settled_by_flip" }]);
  });

  it("#973: an operator's rebuild stays pending: its own item (slug) and one merged into the repair's item", async () => {
    let own = "";
    const { repairItem } = await repairedThenFlipped(async () => {
      own = (await operatorRebuild("beta")).item_id;
      expect(await operatorRebuild(null)).toMatchObject({ merged: true });
      // The slug item would be claimed (and deferred) first too; it is not what this test times.
      storage.data.set(`queue:${own}`, {
        ...(storage.data.get(`queue:${own}`) as object),
        not_before: clock + 60_000,
      });
      boot(null, true);
    });
    const byId = state().queue;
    expect(byId[own]).toMatchObject({ state: "pending" });
    expect(byId[repairItem]).toMatchObject({ state: "pending", payload: { also: ["operator"] } });
  });

  it("#973 (d): flipping X' [X, T] settles X's committed version as superseded, with no rebuild", async () => {
    const k = committedNotRecorded();
    const lease = k.lease;
    // X's version is `committed`; the next job's commit X' has first parent X.
    const vid2 = "v-20261226T000100Z-abcdef";
    const X2 = "f".repeat(40);
    const tree = k.tree;
    const gate = {
      schema: GATE_VERDICT_SCHEMA,
      mode: "ingest" as const,
      verdict: "pass" as const,
      tip: T,
      tree,
      files_sha256: FILES,
      gates: GATE_IDS.map((id) => ({ id, status: "passed" })),
    };
    // The first job's lease ends, a second job claims the item again.
    k.advance(60 * 60_000);
    tick(k.s, k.c);
    const c2 = claim(k.s, k.c).body;
    const lease2 = c2.lease_id as string;
    registerVersion(k.s, k.c, lease2, {
      version_id: vid2,
      base_tip: T,
      will_commit: true,
      gate,
      cursor_from: C,
    });
    ledgerCreated(k.s, k.c, lease2, {
      version_id: vid2,
      commit_sha: X2,
      parent_shas: [X, T],
      commit_tree: tree,
    });
    prepareCommit(
      k.s,
      k.c,
      lease2,
      { version_id: vid2, manifest_key: `releases/shadow/20261226T000100Z-${vid2}.json` },
      { ok: true, reasons: [], files_sha256: FILES },
    );
    refUpdated(k.s, k.c, lease2, { version_id: vid2 });
    expect(lease).not.toBe(lease2);
    const rebuildsBefore = Object.values(k.s.queue).filter((i) => i.kind === "rebuild").length;
    const rec = recordIngestVerdict(k.s, k.c, {
      lease_id: lease2,
      outcome: "committed",
      version_id: vid2,
      expected_epoch: c2.epoch as number,
      verdict: verdict(),
    });
    expect(rec.body).toMatchObject({ ok: true });
    expect(k.s.versions[vid2]!.state).toBe("flipped");
    expect(k.s.versions[vid]!.state).toBe("superseded");
    expect(Object.values(k.s.queue).filter((i) => i.kind === "rebuild")).toHaveLength(
      rebuildsBefore,
    );
  });

  /**
   * The leased job's commit X lies on `rows` (nearest first): X → rows[0] → rows[1] → … → S.
   * Every row was committed 16 min ago; `X` is the newest ledger commit.
   */
  type ChainRow = { id: string; kind?: "ingest" | "publish"; state?: string; flipped?: boolean };
  const shaOf = (i: number) => (i + 1).toString(16).padStart(40, "0");
  function onChain(rows: ChainRow[]) {
    const k = committedNotRecorded();
    const at = k.c.now - 16 * 60_000;
    k.s.ledger[X]!.parent_shas = [shaOf(0), T];
    rows.forEach((row, i) => {
      k.s.versions[row.id] = {
        ...structuredClone(k.s.versions[vid]!),
        version_id: row.id,
        kind: row.kind ?? "ingest",
        state: (row.state ?? "committed") as PublisherState["versions"][string]["state"],
        publisher_commit: shaOf(i),
        data_commit: shaOf(i),
        committed_at: at,
        flipped_at: row.flipped ? at : null,
      };
      k.s.ledger[shaOf(i)] = {
        ...structuredClone(k.s.ledger[X]!),
        commit_sha: shaOf(i),
        seq: -1 - i,
        version_id: row.id,
        parent_shas: [i + 1 < rows.length ? shaOf(i + 1) : S, T],
      };
    });
    const manifest = { ok: true, reasons: [], files_sha256: FILES };
    return {
      ...k,
      stateOf: (id: string) => k.s.versions[id]!.state,
      repair: (id: string) => applyRepair(k.s, k.c, id, manifest),
      rebuilds: () => Object.values(k.s.queue).filter((i) => i.kind === "rebuild"),
      record: (c: RuleContext = k.c) =>
        recordIngestVerdict(k.s, c, {
          lease_id: k.lease,
          outcome: "committed",
          version_id: vid,
          expected_epoch: k.epoch,
          verdict: verdict(),
        }),
    };
  }

  it("#973: from the chain's second step on, a committed version that is not `ingest` is left to the repair (superseded with a rebuild), and the chain stops there", () => {
    const k = onChain([{ id: "x1" }, { id: "p", kind: "publish" }, { id: "x0" }]);
    expect(k.record().status).toBe(200);
    expect(k.stateOf(vid)).toBe("flipped");
    expect(k.stateOf("x1")).toBe("superseded");
    expect(k.stateOf("p")).toBe("committed");
    expect(k.stateOf("x0")).toBe("committed");
    expect(k.rebuilds()).toEqual([]);
    // Not stranded for good: the repair settles it the normal way, never by a flip.
    const repaired = k.repair("p").body;
    expect(repaired).toMatchObject({ action: "superseded" });
    expect((repaired.reasons as string[]).map((r) => r.slice(0, 2))).toEqual(
      expect.arrayContaining(["2:", "3:"]),
    );
    expect(k.rebuilds()).toMatchObject([
      { state: "pending", payload: { reason: "repair refused p" } },
    ]);
    expect(k.s.pointer.shadow!.version_id).toBe(vid);
  });

  it("#973: the chain's first step still settles any kind (the flipped commit replaces it) but goes no further than a version that is not `ingest`", () => {
    const k = onChain([{ id: "p", kind: "publish" }, { id: "x0" }]);
    expect(k.record().status).toBe(200);
    expect(k.stateOf("p")).toBe("superseded");
    expect(k.stateOf("x0")).toBe("committed");
    expect(k.rebuilds()).toEqual([]);
  });

  it("#973: the chain stops at a version that was flipped once", () => {
    const k = onChain([{ id: "x1" }, { id: "f", state: "flipped", flipped: true }, { id: "x0" }]);
    k.s.pointer.shadow = { version_id: "f", epoch: k.epoch };
    expect(k.record().status).toBe(200);
    expect(k.stateOf("x1")).toBe("superseded");
    // The flip itself superseded the pointer's version; what lies below it is not touched.
    expect(k.stateOf("f")).toBe("superseded");
    expect(k.stateOf("x0")).toBe("committed");
  });

  /** x1 → gone (abandoned, found on the ref: S6) → y; both committed ones refused by repair. */
  function abandonedMidChain(kind: "ingest" | "publish") {
    const k = onChain([{ id: "x1" }, { id: "gone", state: "abandoned", kind }, { id: "y" }]);
    expect(k.repair("x1").body).toMatchObject({ action: "superseded" });
    const seen = refObserved(k.s, k.c, k.lease, {
      channel: "shadow",
      commits: { [shaOf(1)]: true },
    });
    expect(seen.body).toMatchObject({ commits: { [shaOf(1)]: "abandoned" } });
    expect(k.repair("y").body).toMatchObject({ action: "superseded" });
    expect(k.rebuilds()).toMatchObject([
      {
        state: "pending",
        payload: {
          reason: "repair refused x1",
          also: ["abandoned gone found on ref", "repair refused y"],
        },
      },
    ]);
    return k;
  }

  it("#986 2: an abandoned INGEST found on the ref mid-chain is a link: the flip settles its rebuild and the repair rebuilds below it", () => {
    // Before #986 the walk stopped at `gone`: the rebuild stayed pending (y's reason and
    // gone's S6 reason), was claimed ahead of the next job and ended in a timeout alert.
    const k = abandonedMidChain("ingest");
    expect(k.record().status).toBe(200);
    expect(k.stateOf(vid)).toBe("flipped");
    expect(k.stateOf("gone")).toBe("abandoned");
    expect(k.rebuilds()).toMatchObject([{ state: "done", outcome: "settled_by_flip" }]);
  });

  it("#986 2: an abandoned version of another kind (a theme build's bytes) still stops the walk and keeps its rebuild", () => {
    const k = abandonedMidChain("publish");
    expect(k.record().status).toBe(200);
    expect(k.rebuilds()).toMatchObject([{ state: "pending" }]);
  });

  it("#986 2: an abandoned ingest whose commit is NOT known on the ref stops the walk", () => {
    const k = onChain([{ id: "x1" }, { id: "gone", state: "abandoned" }, { id: "y" }]);
    k.s.ledger[shaOf(1)]!.state = "not_on_ref";
    expect(k.repair("x1").body).toMatchObject({ action: "superseded" });
    expect(k.repair("y").body).toMatchObject({ action: "superseded" });
    expect(k.record().status).toBe(200);
    expect(k.rebuilds()).toMatchObject([
      { state: "pending", payload: { reason: "repair refused x1", also: ["repair refused y"] } },
    ]);
  });

  it.each([
    { n: 20, last: "repair refused x19", state: "done" },
    { n: 21, last: "more", state: "pending" },
    { n: 25, last: "more", state: "pending" },
  ])(
    "#973: `also` is bounded at 20: $n stranded versions leave the rebuild $state",
    ({ n, last, state }) => {
      const ids = Array.from({ length: n }, (_, i) => `x${i}`);
      const k = onChain(ids.map((id) => ({ id })));
      for (const id of ids) expect(k.repair(id).body).toMatchObject({ action: "superseded" });
      const [item] = k.rebuilds();
      expect(k.rebuilds()).toHaveLength(1);
      const also = item!.payload.also as string[];
      expect(also).toHaveLength(Math.min(n - 1, 20));
      expect(also.at(-1)).toBe(last);
      // "more" stands for reasons that were not kept: nothing settles it.
      expect(k.record().status).toBe(200);
      expect(k.rebuilds()).toMatchObject([{ state }]);
    },
  );

  it("#973: `done` refused after the flip and the settling: the state does not change", () => {
    const k = onChain([{ id: "x1" }, { id: "x0" }]);
    expect(k.repair("x0").body).toMatchObject({ action: "superseded" });
    const before = JSON.stringify(k.s);
    // The lease runs out between the settling and `done`, seen on the copy the steps run on.
    let copy: PublisherState | undefined;
    const clone = structuredClone;
    const spy = vi.spyOn(globalThis, "structuredClone").mockImplementation((v) => {
      const out = clone(v);
      if (v === (k.s as unknown)) copy = out as unknown as PublisherState;
      return out;
    });
    try {
      const rec = k.record({
        ...k.c,
        get now() {
          return copy?.versions.x1?.state === "superseded" ? k.c.now + 60 * 60_000 : k.c.now;
        },
      });
      expect(rec).toMatchObject({ status: 409, body: { error: "stale_lease" } });
    } finally {
      spy.mockRestore();
    }
    // Every step before `done` did run, on the copy only.
    expect(copy!.versions[vid]!.state).toBe("flipped");
    expect(copy!.cursor.shadow).toBe(T);
    expect(Object.values(copy!.queue).find((i) => i.kind === "rebuild")!.state).toBe("done");
    expect(JSON.stringify(k.s)).toBe(before);
  });

  it("#973 1c backstop: after the real repair supersedes X (pointer behind), the DO refuses `unchanged` and writes nothing", () => {
    const k = committedNotRecorded();
    k.advance(5 * 60_000 + 1);
    const r = applyRepair(k.s, k.c, vid, { ok: true, reasons: [], files_sha256: FILES });
    expect(r.body).toMatchObject({ action: "superseded" });
    // The lease is still the job's: the (stale-view) `unchanged` is refused, not recorded.
    k.s.queue[Object.keys(k.s.queue)[0]!]!.lease_until = k.c.now + 60_000;
    const before = JSON.stringify(k.s);
    const rec = recordIngestVerdict(k.s, k.c, {
      lease_id: k.lease,
      outcome: "unchanged",
      verdict: verdict(),
    });
    expect(rec).toMatchObject({ status: 409, body: { error: "shadow_ref_ahead_of_pointer" } });
    expect(JSON.stringify(k.s)).toBe(before);
    expect(k.s.cursor.shadow).toBe(C);
  });

  it("claim returns pointer_commit: null with no pointer, the pointer version's Publisher commit once flipped", async () => {
    const k = committedNotRecorded();
    k.advance(60 * 60_000);
    expect(claim(k.s, k.c).body.pointer_commit).toBeNull();
    k.s.versions[vid]!.state = "flipped";
    k.s.pointer.shadow = { version_id: vid, epoch: k.epoch };
    k.advance(60 * 60_000);
    expect(claim(k.s, k.c).body).toMatchObject({ pointer_version_id: vid, pointer_commit: X });
  });

  it("3: a run payload and a plain {} ingest item never merge, either way; equal forms still merge", () => {
    const c = ctx(() => 1);
    const a = emptyPublisherState();
    expect(enqueue(a, c, { kind: "ingest", channel: "shadow", payload: {} }).status).toBe(200);
    const before = JSON.stringify(a);
    expect(enqueue(a, c, { kind: "ingest", channel: "shadow", payload }, MARKED)).toMatchObject({
      status: 409,
      body: { error: "plain_ingest_pending" },
    });
    expect(JSON.stringify(a)).toBe(before);
    expect(enqueue(a, c, { kind: "ingest", channel: "shadow", payload: {} }).body).toMatchObject({
      merged: true,
    });
    const b = emptyPublisherState();
    expect(enqueue(b, c, { kind: "ingest", channel: "shadow", payload }, MARKED).status).toBe(200);
    expect(enqueue(b, c, { kind: "ingest", channel: "shadow", payload: {} })).toMatchObject({
      status: 409,
      body: { error: "plain_ingest_pending" },
    });
    expect(Object.keys(b.queue)).toHaveLength(1);
  });
});

/** #990 4: the DO says `container:false` for the claimed item → defer, read nothing. */
function claimMarkedPlain(): { afterClaim: () => { gh: number; r2: number } } {
  let claimedAt: { gh: number; r2: number } | null = null;
  let r2 = 0;
  const realGet = bucket.get.bind(bucket);
  bucket.get = async (key: string) => {
    r2 += 1;
    return realGet(key);
  };
  const real = publisher;
  publisher = async (op, body) => {
    const res = await real(op, body);
    if (op !== "claim") return res;
    const j = (await res.json()) as { item?: { container?: boolean } | null };
    if (j.item) j.item.container = false;
    claimedAt = { gh: gh.requests.length, r2 };
    return new Response(JSON.stringify(j), { status: res.status });
  };
  return {
    afterClaim: () => ({
      gh: gh.requests.length - claimedAt!.gh,
      r2: r2 - claimedAt!.r2,
    }),
  };
}

describe("#990 4: claim says container:false", () => {
  it("defers with no_stage3_handler and reads neither GitHub nor R2 after the claim", async () => {
    const r = writeIngestRun(T, C);
    const probe = claimMarkedPlain();
    const out = await runIngestVerdict(deps(), input(r));
    expect(out).toMatchObject({ ok: false, stage: "job", error: "no_stage3_handler" });
    expect(probe.afterClaim()).toEqual({ gh: 0, r2: 0 });
    expect(repoWrites()).toEqual([]);
    expect(shadowTip()).toBe(S);
    expect(Object.values(state().queue).map((i) => i.state)).toEqual(["pending"]);
  });
});

describe("#990 3: ingest_run_pending names pending_run_id to the operator", () => {
  const pendA = async () => {
    const a = writeIngestRun(T, C);
    const enq = await publisher("enqueue_container", {
      kind: "ingest",
      channel: "shadow",
      payload: { ...input(a) },
    });
    expect(enq.status).toBe(200);
    return a;
  };

  it("runIngestVerdict(B) while A is pending: enqueue stage, pending_run_id = A", async () => {
    const a = await pendA();
    const b = writeIngestRun(T, C);
    const out = await runIngestVerdict(deps(), input(b));
    expect(out).toMatchObject({
      ok: false,
      stage: "enqueue",
      error: "ingest_run_pending",
      pending_run_id: a.run,
    });
  });

  it("the route's 409 body carries pending_run_id", async () => {
    const a = await pendA();
    const b = writeIngestRun(T, C);
    const res = await createPublisherJobsHandler({
      publisher: () => publisher,
      fetch: gh.fetch,
      now: () => clock,
      sleep: async () => {},
    })(
      new Request("https://api.test/api/publisher-jobs/ingest-verdict", {
        method: "POST",
        headers: { authorization: "Bearer tok", "content-type": "application/json" },
        body: JSON.stringify(input(b)),
      }),
      {
        ...APP_ENV,
        PUBLISHER_ENABLED: "1",
        PUBLISHER_TOKEN: "tok",
        RELEASES_BUCKET: bucket,
      } as unknown as Env,
      "ingest-verdict",
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "ingest_run_pending", pending_run_id: a.run });
  });
});
