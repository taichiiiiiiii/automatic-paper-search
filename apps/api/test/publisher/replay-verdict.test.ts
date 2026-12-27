// design 57 §5.6 (#992, stage 3 acceptance A1): the replay-verdict job end to
// end — a finished pipeline run of the Container gate's REPLAY form in a fake
// private bucket, the REAL Publisher DO (in-memory storage), the fake GitHub
// with a contents: read App token. One row per promote commit P; the
// counterexamples (P not on develop, P^ not the verdict's T, P not a theme
// promote, a second replay of the same P, a "match" the parts do not
// support) record nothing or count nothing.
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
import { beforeEach, describe, expect, it } from "vitest";
import {
  fromRows,
  PUBLISHER_INTERNAL_OPS,
  PUBLISHER_OPS,
  Publisher,
  type PublisherBackend,
} from "../../src/durable/publisher-object.js";
import { PUBLISHER_REPO, publisherAppConfig } from "../../src/publisher/app-config.js";
import {
  MAX_REPLAY_GAP_SEEN,
  MAX_REPLAY_SEEN,
  recordReplay,
  recordReplayGap,
  replaySummary,
} from "../../src/publisher/replay-state.js";
import {
  equalExceptGeneratedAt,
  REPLAY_QUALITY_PATH,
  REPLAY_TABLE_PATH,
  runReplayVerdict,
} from "../../src/publisher/replay-verdict.js";
import {
  emptyPublisherState,
  GATE_IDS,
  GATE_VERDICT_SCHEMA,
  type PublisherState,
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
const PUB = SERVED_REPO_PREFIX;
const ALPHA = `${PUB}themes/alpha/lineage.json`;
const ALPHA_FEED = `${PUB}themes/alpha/feed.xml`;
const BETA = `${PUB}themes/beta/lineage.json`;
const MANIFEST = `${PUB}themes/themes-manifest.json`;
const SLOT = "shadow-1";
const AS_OF_T = "2026-12-20T00:00:00Z";
const AS_OF_P = "2026-12-26T09:00:00Z";

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const gitBlob = (s: string) =>
  createHash("sha1")
    .update(`blob ${Buffer.byteLength(s, "utf8")}\0`)
    .update(s, "utf8")
    .digest("hex");

const table = (asOf: string, tiers: Record<string, string>) =>
  `${JSON.stringify(
    {
      schema_version: "lineage-quality-v1",
      as_of: asOf,
      collections: Object.entries(tiers).map(([slug, t]) => ({
        collection_id: `theme:${slug}`,
        kind: "theme",
        slug,
        publication_tier: t,
      })),
    },
    null,
    2,
  )}\n`;
const quality = (generatedAt: string, ratio = "0.0") =>
  `{\n  "generated_at": "${generatedAt}",\n  "themes": {\n    "alpha": { "node_count": 75, "template_ratio": ${ratio} }\n  }\n}\n`;

class FakeBucket implements ReleaseBucket {
  data = new Map<string, Uint8Array>();
  meta = new Map<string, Record<string, string>>();
  set(key: string, text: string, meta?: Record<string, string>) {
    this.data.set(key, new TextEncoder().encode(text));
    if (meta) this.meta.set(key, meta);
  }
  async get(key: string) {
    const b = this.data.get(key);
    if (!b) return null;
    return {
      customMetadata: this.meta.get(key),
      size: b.byteLength,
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
/** develop: c0 → T → P (GitHub's promote of alpha). */
let c0: string;
let T: string;
let P: string;

const state = (): PublisherState => fromRows(new Map(storage.data));
const repoWrites = () =>
  gh.requests.filter((r) => r.method !== "GET" && r.path.startsWith("/repos/"));

function boot() {
  storage = memoryState();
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
});

function servedAt(commit: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const [p] of gh.flat(gh.commits.get(commit)!.tree)) {
    if (isServedRepoPath(p)) out.set(p, gh.fileAt(commit, p)!);
  }
  return out;
}

interface Run {
  run: string;
  key: string | null;
}

let runSeq = 0;
/**
 * Writes a finished replay run gated on `tip`: by default the release is P's
 * served bytes, the verdict passes with P's tree and P's as_of.
 */
function writeReplayRun(
  tip: string,
  opts: {
    files?: Map<string, string>;
    verdict?: Record<string, unknown>;
    fail?: boolean;
    /** The pair the pipeline DO marks the run with (default: P and P's tree; null: a theme build). */
    marker?: { promoted: string; tree: string } | null;
    /** #947: the manifest's int8_kernel (default: none, a pre-#947 release). */
    int8Kernel?: string;
  } = {},
): Run {
  const marker =
    opts.marker === undefined ? { promoted: P, tree: gh.commits.get(P)!.tree } : opts.marker;
  const meta =
    marker === null
      ? undefined
      : { replay_promoted: marker.promoted, replay_promoted_tree: marker.tree };
  runSeq += 1;
  const run = `replay-run-${runSeq}`;
  const vid = `v-20261226T1000${String(runSeq).padStart(2, "0")}Z-abc123`;
  const key = `releases/shadow/20261226T1000${String(runSeq).padStart(2, "0")}Z-${vid}.json`;
  if (opts.fail) {
    bucket.set(
      `shadow/${SLOT}/${run}/gate.json`,
      JSON.stringify({
        schema: GATE_VERDICT_SCHEMA,
        mode: "publish",
        verdict: "fail",
        tip,
        base: tip,
        cursor: null,
        as_of: AS_OF_P,
        tree: null,
        files_sha256: null,
        changed: null,
        gates: GATE_IDS.map((g) => ({ id: g, status: g === "G3" ? "failed" : "not_run" })),
        failures: [{ slug: "alpha", gate: "G3", detail: "shrinks" }],
        removed: null,
        ...opts.verdict,
      }),
      meta,
    );
    return { run, key: null };
  }
  const files = opts.files ?? servedAt(P);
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
      kind: "publish",
      queue_item_id: id,
      request_id: id,
      base_tip: tip,
      data_commit: tip,
      publisher_commit: null,
      build_epoch: 0,
      image: null,
      inputs: {},
      as_of: AS_OF_P,
      as_of_inputs: { event_time: AS_OF_P, tip_as_of: AS_OF_T },
      files: entries,
      removed: [],
      gates: GATE_IDS.map((g) => ({ id: g, result: "passed", ms: 0 })),
      held_themes: [],
      created_at: AS_OF_P,
      ...(marker !== null
        ? { replay: { promoted: marker.promoted, promoted_tree: marker.tree } }
        : {}),
      ...(opts.int8Kernel !== undefined ? { int8_kernel: opts.int8Kernel } : {}),
    }),
  );
  bucket.set(
    `shadow/${SLOT}/${run}/gate.json`,
    JSON.stringify({
      schema: GATE_VERDICT_SCHEMA,
      mode: "publish",
      verdict: "pass",
      tip,
      base: tip,
      cursor: null,
      as_of: AS_OF_P,
      tree: gh.commits.get(P)!.tree,
      files_sha256: sha256(servedFilesDigestText(bySha)),
      changed: true,
      gates: GATE_IDS.map((g) => ({ id: g, status: "passed" })),
      failures: [],
      removed: [],
      ...opts.verdict,
    }),
    meta,
  );
  return { run, key };
}

/** A replay run of `p` (its marker is p's pair), gated on `tip`. */
const replayOf = (tip: string, p: string) =>
  writeReplayRun(tip, { marker: { promoted: p, tree: gh.commits.get(p)!.tree } });

const input = (r: Run, promoted = P) => ({
  slot: SLOT,
  run_id: r.run,
  promoted,
  ...(r.key !== null ? { manifest_key: r.key } : {}),
});
const withFile = (path: string, content: string) => {
  const files = servedAt(P);
  files.set(path, content);
  return files;
};

beforeEach(() => {
  clock = Date.UTC(2026, 11, 26, 10, 0, 0);
  runSeq = 0;
  gh = new FakeGitHub({ owner: PUBLISHER_REPO.owner, repo: PUBLISHER_REPO.repo });
  const base: Record<string, string> = {
    "apps/web/app/page.tsx": "page",
    [ALPHA]: '{"theme":"alpha","v":1}\n',
    [ALPHA_FEED]: "<feed/>\n",
    [BETA]: '{"theme":"beta"}\n',
    [MANIFEST]: '{"themes":["alpha","beta"],"n":1}\n',
    [REPLAY_QUALITY_PATH]: quality("2026-12-20T00:00:00Z"),
    [REPLAY_TABLE_PATH]: table(AS_OF_T, { alpha: "unaudited", beta: "unaudited" }),
  };
  c0 = gh.seedCommit([], base);
  T = gh.seedCommit([c0], { "README.md": "t" });
  P = gh.seedCommit(
    [T],
    {
      [ALPHA]: '{"theme":"alpha","v":2}\n',
      [ALPHA_FEED]: "<feed>2</feed>\n",
      [MANIFEST]: '{"generated_at":"2026-12-26T09:00:41Z","themes":["alpha","beta"],"n":2}\n',
      [REPLAY_QUALITY_PATH]: quality("2026-12-26T09:00:41.120000+00:00"),
      [REPLAY_TABLE_PATH]: table(AS_OF_P, { alpha: "unaudited", beta: "unaudited" }),
    },
    { login: "github-actions[bot]" },
  );
  gh.refs.set("heads/develop", P);
  bucket = new FakeBucket();
  boot();
});

describe("runReplayVerdict: a replay that reproduces P is a match", () => {
  it("every served byte equal: recorded, exact match, streak 1, nothing written to GitHub or the queue", async () => {
    const r = writeReplayRun(T);
    const out = await runReplayVerdict(deps(), input(r));
    expect(out).toMatchObject({
      ok: true,
      state: "recorded",
      promoted: P,
      run_id: r.run,
      match: true,
      match_exact: true,
      verdict: "pass",
      differing: [],
      masked: [],
      tier_match: true,
      tree_match: true,
      as_of_match: true,
      streak: 1,
      streak_exact: 1,
    });
    expect(repoWrites()).toEqual([]);
    // the token was contents: read and revoked
    const s = state();
    expect(Object.keys(s.queue)).toEqual([]);
    expect(Object.keys(s.versions)).toEqual([]);
    expect(s.replays[P]).toMatchObject({
      base: T,
      slugs: ["alpha"],
      tiers: { alpha: { github: "unaudited", container: "unaudited" } },
      compared: servedAt(P).size,
      recorded_at: clock,
    });
    const view = (await (await publisher("state", {})).json()) as {
      replay: Record<string, unknown>;
    };
    expect(view.replay).toMatchObject({
      replayed: 1,
      matched: 1,
      matched_exact: 1,
      matched_masked: 0,
      streak: 1,
      streak_exact: 1,
      best_streak: 1,
    });
  });

  for (const int8Kernel of ["x64-maddubs", "unknown", undefined]) {
    it(`#947: a replay computes no embeddings: int8_kernel ${int8Kernel ?? "(none)"} never refuses it`, async () => {
      const r = writeReplayRun(T, int8Kernel === undefined ? {} : { int8Kernel });
      const out = await runReplayVerdict(deps(), input(r));
      expect(out).toMatchObject({ ok: true, state: "recorded", match: true });
    });
  }

  it("_quality.json differing only in generated_at is a masked match, counted apart (#970)", async () => {
    const r = writeReplayRun(T, {
      files: withFile(REPLAY_QUALITY_PATH, quality("2026-12-26T09:00:00Z")),
    });
    const out = await runReplayVerdict(deps(), input(r));
    expect(out).toMatchObject({
      ok: true,
      match: true,
      match_exact: false,
      masked: [REPLAY_QUALITY_PATH],
      differing: [],
      streak: 1,
      streak_exact: 0,
    });
    expect(state().replay_stats.all).toMatchObject({
      matched: 1,
      matched_masked: 1,
      matched_exact: 0,
    });
  });

  it("the mask is byte-strict: any other difference in _quality.json is a mismatch", async () => {
    // 0.0 vs 0 parses equal but is another byte: never masked.
    const r = writeReplayRun(T, {
      files: withFile(REPLAY_QUALITY_PATH, quality("2026-12-26T09:00:00Z", "0")),
    });
    const out = await runReplayVerdict(deps(), input(r));
    expect(out).toMatchObject({
      ok: true,
      match: false,
      differing: [REPLAY_QUALITY_PATH],
      masked: [],
    });
    expect(equalExceptGeneratedAt('{"generated_at":"a","x":1}', '{"generated_at":"b","x":1}')).toBe(
      true,
    );
    // a nested generated_at first: not the top-level key, not masked
    expect(
      equalExceptGeneratedAt(
        '{"t":{"generated_at":"a"},"generated_at":"z"}',
        '{"t":{"generated_at":"b"},"generated_at":"z"}',
      ),
    ).toBe(false);
    expect(equalExceptGeneratedAt('{"x":1}', '{"x":1}')).toBe(false);
  });

  it("a masked difference in any other aggregate is a mismatch (only _quality.json is masked)", async () => {
    // the manifest differing only in its own generated_at is still a difference
    const r = writeReplayRun(T, {
      files: withFile(
        MANIFEST,
        '{"generated_at":"2026-12-26T09:00:00Z","themes":["alpha","beta"],"n":2}\n',
      ),
    });
    const out = await runReplayVerdict(deps(), input(r));
    expect(out).toMatchObject({ ok: true, match: false, differing: [MANIFEST], masked: [] });
  });
});

describe("runReplayVerdict: what is not a match", () => {
  it("a theme byte differs: mismatch, alert, the streak back to 0 (best kept)", async () => {
    await runReplayVerdict(deps(), input(writeReplayRun(T)));
    const P2 = gh.seedCommit(
      [P],
      { [ALPHA_FEED]: "<feed>3</feed>\n" },
      { login: "github-actions[bot]" },
    );
    gh.refs.set("heads/develop", P2);
    const prevP = P;
    P = P2;
    const files = servedAt(P2);
    files.set(ALPHA_FEED, "<feed>other</feed>\n");
    const out = await runReplayVerdict(deps(), input(writeReplayRun(prevP, { files })));
    expect(out).toMatchObject({
      ok: true,
      state: "recorded",
      match: false,
      differing: [ALPHA_FEED],
    });
    const s = state();
    expect(s.replay_stats.all).toMatchObject({
      replayed: 2,
      matched: 1,
      mismatched: 1,
      streak: 0,
      best_streak: 1,
    });
    expect(
      s.alerts.some((a) => a.kind === "replay_mismatch" && a.detail.includes(P2.slice(0, 12))),
    ).toBe(true);
  });

  it("a served file only one side has is a difference (the release drops or adds a path)", async () => {
    const files = servedAt(P);
    files.delete(BETA);
    files.set(`${PUB}themes/alpha/new-papers.json`, "[]\n");
    const out = await runReplayVerdict(deps(), input(writeReplayRun(T, { files })));
    expect(out).toMatchObject({
      ok: true,
      match: false,
      differing: [`${PUB}themes/alpha/new-papers.json`, BETA].sort(),
    });
  });

  it("the tier: P's theme without a row in P's quality table is no match, even with every byte equal", async () => {
    // P's own table lacks alpha's row; the replay reproduces it byte for byte.
    P = gh.seedCommit(
      [T],
      {
        [ALPHA]: '{"theme":"alpha","v":2}\n',
        [REPLAY_TABLE_PATH]: table(AS_OF_P, { beta: "unaudited" }),
      },
      { login: "github-actions[bot]" },
    );
    gh.refs.set("heads/develop", P);
    const out = await runReplayVerdict(deps(), input(writeReplayRun(T)));
    expect(out).toMatchObject({ ok: true, match: false, differing: [], tier_match: false });
    expect(state().replays[P]!.tiers).toEqual({ alpha: { github: null, container: null } });
  });

  it("the tier differs (the replay's table blocks the theme): no match, both tiers recorded", async () => {
    const r = writeReplayRun(T, {
      files: withFile(REPLAY_TABLE_PATH, table(AS_OF_P, { alpha: "blocked", beta: "unaudited" })),
    });
    const out = await runReplayVerdict(deps(), input(r));
    expect(out).toMatchObject({ ok: true, match: false, tier_match: false });
    expect(state().replays[P]!.tiers).toEqual({
      alpha: { github: "unaudited", container: "blocked" },
    });
  });

  it("as_of: the verdict's as_of is not P's → no match, even with every byte equal", async () => {
    const out = await runReplayVerdict(
      deps(),
      input(writeReplayRun(T, { verdict: { as_of: "2026-12-26T09:00:01Z" } })),
    );
    expect(out).toMatchObject({ ok: true, match: false, differing: [], as_of_match: false });
  });

  it("the gated tree differs from P's tree: recorded (tree_match false), the served bytes decide the match", async () => {
    const out = await runReplayVerdict(
      deps(),
      input(writeReplayRun(T, { verdict: { tree: gh.commits.get(T)!.tree } })),
    );
    expect(out).toMatchObject({ ok: true, match: true, tree_match: false });
  });

  it("a failing Container verdict (GitHub passed P): recorded as a mismatch with the first failed gate", async () => {
    const out = await runReplayVerdict(deps(), input(writeReplayRun(T, { fail: true })));
    expect(out).toMatchObject({ ok: true, state: "recorded", verdict: "fail", match: false });
    expect(state().replays[P]).toMatchObject({
      verdict: "fail",
      first_failed: "G3",
      compared: 0,
      tier_match: null,
      tiers: { alpha: { github: "unaudited", container: null } },
    });
    expect(state().replay_stats.all).toMatchObject({ mismatched: 1, streak: 0 });
  });
});

describe("runReplayVerdict: refusals record nothing", () => {
  const nothingRecorded = () => {
    const s = state();
    expect(Object.keys(s.replays ?? {})).toEqual([]);
    expect(s.replay_stats?.all?.replayed ?? 0).toBe(0);
    expect(repoWrites()).toEqual([]);
  };

  it("P not reachable from develop", async () => {
    const side = gh.seedCommit([T], { [ALPHA]: '{"theme":"alpha","v":9}\n' });
    const out = await runReplayVerdict(deps(), input(replayOf(T, side), side));
    expect(out).toMatchObject({ ok: false, stage: "github", error: "promoted_not_on_develop" });
    nothingRecorded();
  });

  it("P^ is not the verdict's T (a run gated on another base)", async () => {
    const out = await runReplayVerdict(deps(), input(writeReplayRun(c0)));
    expect(out).toMatchObject({ ok: false, stage: "github", error: "base_not_parent" });
    nothingRecorded();
    // and a run that gated P itself
    const self = await runReplayVerdict(deps(), input(writeReplayRun(P)));
    expect(self).toMatchObject({ ok: false, error: "base_not_parent" });
    nothingRecorded();
  });

  it("P is a merge (two parents)", async () => {
    const M = gh.seedCommit([T, c0], { [ALPHA]: '{"theme":"alpha","v":2}\n' });
    gh.refs.set("heads/develop", M);
    const out = await runReplayVerdict(deps(), input(replayOf(T, M), M));
    expect(out).toMatchObject({ ok: false, error: "promoted_not_single_parent" });
    nothingRecorded();
  });

  it("a file whose OLD mode was 100755 (100755 → 100644, same or new bytes) is not a promote", async () => {
    const T2 = gh.seedCommit([c0], {
      [ALPHA]: { content: '{"theme":"alpha","v":1}\n', mode: "100755" },
    });
    for (const content of ['{"theme":"alpha","v":1}\n', '{"theme":"alpha","v":2}\n']) {
      const X = gh.seedCommit([T2], { [ALPHA]: content });
      gh.refs.set("heads/develop", X);
      const out = await runReplayVerdict(deps(), input(replayOf(T2, X), X));
      expect(out, content).toMatchObject({ ok: false, error: "not_a_promote" });
      nothingRecorded();
    }
  });

  it("P is not a theme promote: code, a non-served path in a theme dir, a deletion, no theme file", async () => {
    const cases: Array<Record<string, string | { content: string; mode: "100755" } | null>> = [
      { [ALPHA]: '{"theme":"alpha","v":2}\n', "apps/web/app/page.tsx": "changed" },
      { [ALPHA]: '{"theme":"alpha","v":2}\n', [`${PUB}themes/alpha/notes.md`]: "x" },
      { [ALPHA]: '{"theme":"alpha","v":2}\n', [BETA]: null },
      { [MANIFEST]: '{"themes":[],"n":9}\n' },
      { [ALPHA]: { content: '{"theme":"alpha","v":2}\n', mode: "100755" } },
    ];
    for (const changes of cases) {
      const X = gh.seedCommit([T], changes);
      gh.refs.set("heads/develop", X);
      const out = await runReplayVerdict(deps(), input(replayOf(T, X), X));
      expect(out, JSON.stringify(changes)).toMatchObject({ ok: false, error: "not_a_promote" });
      nothingRecorded();
    }
  });

  it("bad bodies and release shapes", async () => {
    const r = writeReplayRun(T);
    for (const [body, error] of [
      [{ ...input(r), extra: 1 }, "invalid_body"],
      [{ ...input(r), promoted: "x" }, "bad_promoted"],
      [{ ...input(r), slot: "prod" }, "bad_slot"],
      [{ ...input(r), manifest_key: "releases/prod/x.json" }, "bad_manifest_key"],
    ] as const) {
      expect(await runReplayVerdict(deps(), body)).toMatchObject({
        ok: false,
        stage: "input",
        error,
      });
    }
    // a pass without its release key, a fail with one, an unchanged pass, an ingest verdict
    expect(
      await runReplayVerdict(deps(), { slot: SLOT, run_id: r.run, promoted: P }),
    ).toMatchObject({
      ok: false,
      stage: "release",
      error: "manifest_key_required",
    });
    const f = writeReplayRun(T, { fail: true });
    expect(await runReplayVerdict(deps(), { ...input(f), manifest_key: r.key! })).toMatchObject({
      ok: false,
      error: "release_without_pass",
    });
    expect(
      await runReplayVerdict(deps(), input(writeReplayRun(T, { verdict: { changed: false } }))),
    ).toMatchObject({ ok: false, error: "verdict_unchanged" });
    expect(
      await runReplayVerdict(
        deps(),
        input(writeReplayRun(T, { verdict: { mode: "ingest", cursor: T } })),
      ),
    ).toMatchObject({ ok: false, error: "not_a_replay" });
    expect(
      await runReplayVerdict(deps(), input(writeReplayRun(T, { verdict: { base: c0 } }))),
    ).toMatchObject({ ok: false, error: "verdict_invalid" });
    expect(
      await runReplayVerdict(deps(), { slot: SLOT, run_id: "no-such-run", promoted: P }),
    ).toMatchObject({ ok: false, error: "verdict_missing" });
    nothingRecorded();
  });
});

describe("#992 Opus FAIL: only a run STARTED as P's replay is P's replay", () => {
  const nothing = () => {
    expect(Object.keys(state().replays ?? {})).toEqual([]);
    expect(state().replay_stats?.all?.replayed ?? 0).toBe(0);
    expect(repoWrites()).toEqual([]);
  };

  it("a theme-build run on T = P^ (no marker) is not_a_replay: nothing recorded, so P can still be replayed", async () => {
    const build = writeReplayRun(T, { marker: null });
    const out = await runReplayVerdict(deps(), input(build));
    expect(out).toMatchObject({ ok: false, stage: "release", error: "not_a_replay" });
    nothing();
    // a failing theme-build verdict neither
    const failed = await runReplayVerdict(
      deps(),
      input(writeReplayRun(T, { marker: null, fail: true })),
    );
    expect(failed).toMatchObject({ ok: false, error: "not_a_replay" });
    nothing();
    // the real replay is still recorded afterwards (no already_applied forever)
    const real = await runReplayVerdict(deps(), input(writeReplayRun(T)));
    expect(real).toMatchObject({ ok: true, state: "recorded", match: true });
  });

  it("a replay of P' submitted as P is not_a_replay (pass and fail)", async () => {
    const other = "b".repeat(40);
    const otherTree = "c".repeat(40);
    for (const fail of [false, true]) {
      const r = writeReplayRun(T, { marker: { promoted: other, tree: otherTree }, fail });
      const out = await runReplayVerdict(deps(), input(r));
      expect(out).toMatchObject({ ok: false, stage: "release", error: "not_a_replay" });
    }
    nothing();
  });

  it("P's own commit with another tree in the marker is not_a_replay", async () => {
    const r = writeReplayRun(T, { marker: { promoted: P, tree: "d".repeat(40) } });
    expect(await runReplayVerdict(deps(), input(r))).toMatchObject({
      ok: false,
      error: "not_a_replay",
    });
    nothing();
  });

  it("the manifest must carry the same pair as gate.json (a pass without it, or with another, is refused)", async () => {
    const r = writeReplayRun(T);
    const m = JSON.parse(new TextDecoder().decode(bucket.data.get(r.key!)!)) as Record<
      string,
      unknown
    >;
    delete m.replay;
    bucket.set(r.key!, JSON.stringify(m));
    expect(await runReplayVerdict(deps(), input(r))).toMatchObject({ error: "not_a_replay" });
    m.replay = { promoted: P, promoted_tree: "e".repeat(40) };
    bucket.set(r.key!, JSON.stringify(m));
    expect(await runReplayVerdict(deps(), input(r))).toMatchObject({ error: "not_a_replay" });
    nothing();
  });

  it("an unusable verdict is counted as a gap next to the streak; not_a_replay is not", async () => {
    await runReplayVerdict(deps(), input(writeReplayRun(T, { marker: null })));
    expect(state().replay_stats?.all?.gaps ?? 0).toBe(0);
    const noObj = { slot: SLOT, run_id: "nope", promoted: P };
    expect(await runReplayVerdict(deps(), noObj)).toMatchObject({ error: "verdict_missing" });
    expect(state().replay_stats?.all?.gaps).toBe(1);
    const sum = await publisher("state", {});
    const body = (await sum.json()) as { replay: { gaps: number; streak: number } };
    expect(body.replay).toMatchObject({ gaps: 1, streak: 0 });
    expect((await publisher("record_replay_gap", { code: "not_a_replay" })).status).toBe(400);
  });
});

describe("#997 low fixes", () => {
  it("3: an oversized gate.json is refused by its size before the body is read", async () => {
    const r = writeReplayRun(T);
    const gateKey = `shadow/${SLOT}/${r.run}/gate.json`;
    const real = bucket.get.bind(bucket);
    let read = false;
    bucket.get = async (key: string) => {
      const o = await real(key);
      if (o === null || key !== gateKey) return o;
      return {
        ...o,
        size: 600 * 1024,
        text: async () => {
          read = true;
          return o.text();
        },
      };
    };
    expect(await runReplayVerdict(deps(), input(r))).toMatchObject({
      ok: false,
      error: "too_large",
    });
    expect(read).toBe(false);
  });

  it("2: already_applied for an evicted row is unknown (null / evicted), not a pass", async () => {
    // the DO answers a seen-set hit whose row the bound evicted with `record: null`
    const evicting: typeof publisher = async (op, body) =>
      op === "record_replay"
        ? new Response(
            JSON.stringify({ ok: true, recorded: false, already_applied: true, record: null }),
          )
        : publisher(op, body);
    const again = await runReplayVerdict(
      { ...deps(), publisher: evicting },
      input(writeReplayRun(T)),
    );
    expect(again).toMatchObject({
      ok: true,
      state: "already_applied",
      evicted: true,
      match: null,
      match_exact: null,
      verdict: null,
    });
  });

  it("4: gaps are counted once per (P, run); a repeated call adds nothing, a new run does", () => {
    const s = emptyPublisherState();
    const c = { now: clock, newId: () => "id" } as never;
    const gap = (run_id: string, promoted = P) =>
      recordReplayGap(s, c, { code: "verdict_missing", promoted, run_id });
    for (let i = 0; i < 5; i += 1) expect(gap("nope").status).toBe(200);
    expect(replaySummary(s)).toMatchObject({ gaps: 1 });
    gap("other");
    gap("nope", "c".repeat(40));
    expect(replaySummary(s)).toMatchObject({ gaps: 3 });
    expect(replaySummary(s)).not.toHaveProperty("gap_seen");
    for (let i = 0; i < MAX_REPLAY_GAP_SEEN + 5; i += 1) gap(`r${i}`);
    expect(s.replay_stats.all!.gap_seen).toHaveLength(MAX_REPLAY_GAP_SEEN);
  });
});

describe("one row per P: a second replay is already_applied", () => {
  it("counts nothing again, whatever the second run's result", async () => {
    const first = await runReplayVerdict(deps(), input(writeReplayRun(T)));
    expect(first).toMatchObject({ ok: true, state: "recorded", match: true });
    const before = structuredClone(state().replay_stats);
    // a later, differing run for the same P cannot replace (or break) the first
    const files = servedAt(P);
    files.set(ALPHA, '{"theme":"alpha","v":"other"}\n');
    const again = await runReplayVerdict(deps(), input(writeReplayRun(T, { files })));
    expect(again).toMatchObject({
      ok: true,
      state: "already_applied",
      run_id: "replay-run-1",
      match: true,
    });
    expect(state().replay_stats).toEqual(before);
    expect(state().replays[P]!.run_id).toBe("replay-run-1");
  });
});

describe("the DO's record_replay", () => {
  const ctx = () => ({ now: clock, newId: () => "id" }) as never;
  const good = () => ({
    promoted: P,
    base: T,
    slot: SLOT,
    run_id: "r1",
    verdict: "pass",
    first_failed: null,
    slugs: ["alpha"],
    tree_match: true,
    compared: 7,
    differing: [],
    differing_count: 0,
    masked: [],
    tiers: { alpha: { github: "unaudited", container: "unaudited" } },
    tier_match: true,
    as_of_match: true,
    match: true,
    match_exact: true,
  });

  it("accepts a consistent row and refuses one whose verdict the parts do not support", () => {
    expect(recordReplay(emptyPublisherState(), ctx(), { record: good() }).status).toBe(200);
    for (const bad of [
      { ...good(), differing: [ALPHA], differing_count: 1 },
      { ...good(), differing: [ALPHA], differing_count: 1, match_exact: false },
      {
        ...good(),
        tier_match: null,
        tiers: { alpha: { github: null, container: null } },
        match_exact: false,
      },
      { ...good(), match: false, match_exact: false },
      { ...good(), tier_match: false },
      { ...good(), tiers: { alpha: { github: "unaudited", container: "blocked" } } },
      { ...good(), as_of_match: null },
      { ...good(), compared: 0 },
      { ...good(), masked: [MANIFEST], match_exact: false },
      { ...good(), match_exact: false },
      { ...good(), verdict: "fail", first_failed: "G3" },
      { ...good(), recorded_at: 1 },
      { ...good(), base: P },
      { ...good(), slugs: ["beta", "alpha"], tiers: {} },
    ]) {
      expect(
        recordReplay(emptyPublisherState(), ctx(), { record: bad }),
        JSON.stringify(bad),
      ).toEqual({
        status: 400,
        body: { ok: false, error: "bad_replay_record" },
      });
    }
  });

  it("is internal: not an operator op (no bearer writes a row)", () => {
    expect((PUBLISHER_OPS as readonly string[]).includes("record_replay")).toBe(false);
    expect((PUBLISHER_INTERNAL_OPS as readonly string[]).includes("record_replay")).toBe(true);
  });

  it("a P whose row the bound evicted is not counted again (compact seen set); gaps never touch the streak", () => {
    const s = emptyPublisherState();
    const rec = (p: string) => recordReplay(s, ctx(), { record: { ...good(), promoted: p } });
    const p = "1".repeat(40);
    expect(rec(p).body).toMatchObject({ recorded: true, streak: 1 });
    delete s.replays[p]; // what the row bound does
    expect(rec(p).body).toMatchObject({ recorded: false, already_applied: true });
    expect(s.replay_stats.all).toMatchObject({ replayed: 1, streak: 1 });
    expect(s.replays[p]).toBeUndefined();
    expect(replaySummary(s)).toMatchObject({ seen_count: 1, gaps: 0, streak: 1 });
    expect(replaySummary(s)).not.toHaveProperty("seen");
    expect(recordReplayGap(s, ctx(), { code: "verdict_missing" }).status).toBe(200);
    expect(recordReplayGap(s, ctx(), { code: "not_a_replay" }).status).toBe(400);
    expect(replaySummary(s)).toMatchObject({ gaps: 1, streak: 1 });
    // the seen set is bounded
    for (let i = 0; i < MAX_REPLAY_SEEN + 5; i += 1) rec(`${i}`.padStart(8, "0").padEnd(40, "b"));
    expect(s.replay_stats.all!.seen).toHaveLength(MAX_REPLAY_SEEN);
  });

  it("the streaks: masked matches continue `streak` and end `streak_exact`", () => {
    const s = emptyPublisherState();
    const rec = (i: number, over: Record<string, unknown> = {}) =>
      recordReplay(s, ctx(), {
        record: { ...good(), promoted: `${i}`.padEnd(40, "a"), ...over },
      });
    rec(1);
    rec(2, { masked: [REPLAY_QUALITY_PATH], match_exact: false });
    rec(3);
    expect(s.replay_stats.all).toMatchObject({
      streak: 3,
      streak_exact: 1,
      best_streak: 3,
      best_streak_exact: 1,
      matched_masked: 1,
    });
  });
});

describe("the listing: theme-on-demand's P is pending until replayed", () => {
  it("state.replay.pending lists the ingest-shadow rows of theme-on-demand without a replay", async () => {
    const blobs = Object.fromEntries(
      [...gh.flat(gh.commits.get(P)!.tree)]
        .filter(([p]) => isServedRepoPath(p))
        .map(([p, e]) => [p, e.sha]),
    );
    const digest = sha256(servedFilesDigestText(blobs));
    const rr = await publisher("record_ingest_shadow", {
      notice: {
        schema: INGEST_SHADOW_SCHEMA,
        source: "theme-on-demand",
        run_id: "777",
        run_attempt: 1,
        commit: P,
        served_blobs_sha256: digest,
        served_files: Object.keys(blobs).length,
        as_of: AS_OF_P,
        aggregates: Object.fromEntries(SERVED_EXACT_PATHS.map((p) => [p, "match"])),
        error: null,
      },
      publisher: {
        on_develop: true,
        served_blobs_sha256: digest,
        served_files: Object.keys(blobs).length,
        error: null,
      },
    });
    expect(rr.status).toBe(200);
    const view = async () =>
      (
        (await (await publisher("state", {})).json()) as {
          replay: { pending: string[]; pending_count: number };
        }
      ).replay;
    expect(await view()).toMatchObject({ pending: [P], pending_count: 1 });
    await runReplayVerdict(deps(), input(writeReplayRun(T)));
    expect(await view()).toMatchObject({ pending: [], pending_count: 0 });
  });
});

describe("the route POST /api/publisher-jobs/replay-verdict", () => {
  const handler = () =>
    createPublisherJobsHandler({ publisher: () => publisher, fetch: gh.fetch, now: () => clock });
  const env = (over: Record<string, unknown> = {}) =>
    ({ ...APP_ENV, PUBLISHER_TOKEN: "tok", RELEASES_BUCKET: bucket, ...over }) as unknown as Env;
  const req = (body: unknown, bearer: string) =>
    new Request("https://api.test/api/publisher-jobs/replay-verdict", {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  it("404 unless PUBLISHER_ENABLED is exactly 1; 401 without the PUBLISHER_TOKEN bearer; 200 with the outcome", async () => {
    const r = writeReplayRun(T);
    for (const flag of [undefined, "", "0", "true"]) {
      const res = await handler()(
        req(input(r), "tok"),
        env({ PUBLISHER_ENABLED: flag }),
        "replay-verdict",
      );
      expect(res.status).toBe(404);
    }
    expect((await handler()(req(input(r), "nope"), env(), "replay-verdict")).status).toBe(401);
    // the ingest token never opens it
    expect(
      (
        await handler()(
          req(input(r), "ingest-token-0123456789"),
          env({ PUBLISHER_INGEST_TOKEN: "ingest-token-0123456789" }),
          "replay-verdict",
        )
      ).status,
    ).toBe(401);
    nothingYet();
    const ok = await handler()(req(input(r), "tok"), env(), "replay-verdict");
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true, state: "recorded", match: true, streak: 1 });
    const bad = await handler()(
      req({ ...input(r), promoted: "x" }, "tok"),
      env(),
      "replay-verdict",
    );
    expect(bad.status).toBe(400);
    const side = gh.seedCommit([T], { [ALPHA]: "x" });
    const refused = await handler()(
      req(input(replayOf(T, side), side), "tok"),
      env(),
      "replay-verdict",
    );
    expect(refused.status).toBe(409);
  });

  const nothingYet = () => expect(Object.keys(state().replays ?? {})).toEqual([]);
});
