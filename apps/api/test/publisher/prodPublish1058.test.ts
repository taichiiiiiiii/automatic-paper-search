// #1058 (design 57 §19.7.5): the stage-4 prod publish job end to end. V's DO-written release in a fake private shadow bucket,
// the REAL Publisher DO (in-memory storage) reading a fake prod bucket, the
// fake GitHub with a contents: write App token.
//
// Both `channels` deps (the DO's and the job's) are given here, open or
// closed. Production code passes neither: its defaults (#1082: open for this
// job only) are pinned in prodScope1082.test.ts, and run through the operator
// route in prodPublishRoute1073.test.ts.
//
// Paths are built from SERVED_REPO_PREFIX / SERVED_EXACT_PATHS (this test
// reads no repo file, so it stays out of the gate's data-only selection).

import { createHash, generateKeyPairSync } from "node:crypto";
import {
  SERVED_EXACT_PATHS,
  SERVED_REPO_PREFIX,
  servedFilesDigestText,
} from "@paperpilot/core/served-paths";
import { beforeEach, describe, expect, it } from "vitest";
import {
  fromRows,
  Publisher,
  type PublisherBackend,
  STAGE3_CHANNELS,
} from "../../src/durable/publisher-object.js";
import { PUBLISHER_REPO, publisherAppConfig } from "../../src/publisher/app-config.js";
import { GitHubReader } from "../../src/publisher/commit-client.js";
import { runPublisherDailyCheck } from "../../src/publisher/daily-run.js";
import { recordDailyCheck } from "../../src/publisher/daily-state.js";
import { createInstallationToken } from "../../src/publisher/github-app.js";
import {
  assertProdWrite,
  ProdClosedError,
  ProdCommitClient,
  ProdRefGuardError,
} from "../../src/publisher/prod-commit.js";
import { proveVerifyProvenance } from "../../src/publisher/prod-provenance.js";
import {
  driveProdPublish,
  type ProdPublishDeps,
  type ProdPublishOutcome,
  prodPublishRerunnable,
  runProdPublish,
} from "../../src/publisher/prod-publish.js";
import {
  defer,
  emptyPublisherState,
  enqueue,
  GATE_IDS,
  GATE_VERDICT_SCHEMA,
  PROD_REQUEST_STRAND_MS,
  type PublisherState,
  type RuleContext,
  refObserved,
  tick,
  unresolvedCommits,
  type VersionRow,
} from "../../src/publisher/rules.js";
import {
  changedFiles,
  type ReleaseBucket,
  type ReleaseFile,
  servedBlobsAt,
} from "../../src/publisher/shadow-build.js";
import {
  decideAlert,
  fingerprint,
  parseState,
  type WatchdogState,
} from "../../src/watchdog/scheduled.js";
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
const MIN = 60_000;
const A_START = Date.UTC(2026, 11, 28, 2, 0, 0);
const THEMES = `${SERVED_REPO_PREFIX}themes/`;
const theme = (slug: string, name = "lineage.json") => `${THEMES}${slug}/${name}`;
const ALPHA = theme("alpha");
const QUALITY = SERVED_EXACT_PATHS[1]!;
const A_RUN = "a-run-1";
const V_RUN = "v-run-1";
const CAND_KEY = "candidates/shadow/20261228T020400Z-c-20261228T020000Z-123456.json";
const A_KEY = "releases/shadow/20261228T020400Z-v-20261228T020000Z-123456.json";
const V_KEY = "releases/shadow/20261228T020500Z-v-20261228T020100Z-abcdef.json";
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const gitBlob = (s: string) =>
  createHash("sha1")
    .update(`blob ${Buffer.byteLength(s, "utf8")}\0`)
    .update(s, "utf8")
    .digest("hex");
const lineage = (nodes: number, edges: number) =>
  `${JSON.stringify(
    {
      nodes: Array.from({ length: nodes }, (_, i) => ({ id: `n${i}` })),
      edges: Array.from({ length: edges }, (_, i) => ({ id: `e${i}` })),
    },
    null,
    2,
  )}\n`;

/** A fake private R2 bucket: get / head / put with create-only `onlyIf`. */
class FakeBucket implements ReleaseBucket {
  data = new Map<string, string>();
  meta = new Map<string, Record<string, string>>();
  puts: string[] = [];
  set(key: string, text: string, meta?: Record<string, string>) {
    this.data.set(key, text);
    if (meta) this.meta.set(key, meta);
  }
  async get(key: string) {
    const t = this.data.get(key);
    if (t === undefined) return null;
    const b = new TextEncoder().encode(t);
    return {
      customMetadata: this.meta.get(key),
      size: b.byteLength,
      text: async () => t,
      arrayBuffer: async () => b.slice().buffer as ArrayBuffer,
    };
  }
  async head(key: string) {
    return this.data.has(key) ? { key } : null;
  }
  async put(key: string, value: string, options?: { onlyIf?: Headers }) {
    if (options?.onlyIf?.get("if-none-match") === "*" && this.data.has(key)) return null;
    this.puts.push(key);
    this.set(key, value);
    return { key };
  }
}

let clock: number;
let gh: FakeGitHub;
let shadowBucket: FakeBucket;
let prodBucket: FakeBucket;
let storage: ReturnType<typeof memoryState>;
let pub: Publisher;
let publisher: PublisherBackend;
let T: string;
/** Every DO op the job sent (in order). */
let ops: string[];
/** When set, the named DO op (and every op after it) never reaches the DO: a crash. */
let crashAt: string | null;
let crashed: boolean;

const OPEN = ["shadow", "prod"] as const;
const state = (): PublisherState => fromRows(new Map(storage.data));
const repoWrites = () =>
  gh.requests.filter((r) => r.method !== "GET" && r.path.startsWith("/repos/"));
const refWrites = () => repoWrites().filter((r) => /\/git\/refs/.test(r.path));
const develop = () => gh.refs.get("heads/develop");
const alerts = (kind?: string) =>
  state().alerts.filter((a) => kind === undefined || a.kind === kind);

interface WorldOpts {
  /** #1151: more served files, the same in T and in V's release. */
  more?: Record<string, string>;
  form?: "candidate" | "release";
  aggregatesMatch?: boolean | null;
  /** T's alpha file with V's bytes but another mode (the #1055 review low). */
  alphaModeAtT?: "100755";
}

/** T on develop, A's candidate / release and V's DO-written records in the shadow bucket. */
function seedWorld(opts: WorldOpts = {}) {
  const form = opts.form ?? "candidate";
  const vAlpha = lineage(3, 2);
  const tFiles: Record<string, string | { mode: "100755"; content: string }> = {
    [SERVED_EXACT_PATHS[0]!]: '[{"slug":"beta"}]\n',
    [SERVED_EXACT_PATHS[1]!]: '{"generated_at":"2026-12-27T00:00:00Z"}\n',
    [SERVED_EXACT_PATHS[2]!]: '{"rows":[]}\n',
    // #1073: alpha is new to T (prod publishes only themes develop lacks).
    ...(opts.alphaModeAtT ? { [ALPHA]: { mode: opts.alphaModeAtT, content: vAlpha } } : {}),
    [theme("beta")]: lineage(5, 5),
    ...opts.more,
  };
  // #1075 review: the new-theme look reads the alias file too (not a served file).
  // #1108: and the block list.
  const atT = {
    ...tFiles,
    "data/config/theme_aliases.json": "{}\n",
    "data/config/theme_suppressions.json":
      '{"schema":"paperpilot-theme-suppressions-v1","suppressions":[]}\n',
  };
  T = gh.seedCommit([], atT as never, { date: iso(A_START - 10 * MIN) });
  gh.refs.set("heads/develop", T);
  const plain = Object.fromEntries(
    Object.entries(tFiles).map(([p, c]) => [p, typeof c === "string" ? c : c.content]),
  );
  const vFiles: Record<string, string> = {
    ...plain,
    [ALPHA]: vAlpha,
    [QUALITY]: '{"generated_at":"2026-12-28T02:04:00Z"}\n',
  };
  const entry = (c: string) => ({
    sha256: sha256(c),
    size: Buffer.byteLength(c),
    git_blob: gitBlob(c),
  });
  for (const c of Object.values(vFiles)) shadowBucket.set(`objects/sha256/${sha256(c)}`, c);
  const eventTime = iso(A_START + 3 * MIN);
  let marker: Record<string, unknown>;
  if (form === "candidate") {
    const candFiles = { [ALPHA]: entry(vAlpha) };
    const c = {
      schema: "paperpilot-candidate-v1",
      kind: "ungated_candidate",
      gated: false,
      channel: "shadow",
      candidate_id: "c-20261228T020000Z-123456",
      run: A_RUN,
      slot: "shadow-0",
      lane: "quick",
      started_at: A_START,
      base_tip: T,
      base_tree: gh.commits.get(T)!.tree,
      slug: "alpha",
      event_time: eventTime,
      files: candFiles,
      files_sha256: sha256(servedFilesDigestText({ [ALPHA]: candFiles[ALPHA]!.sha256 })),
      removed: [],
      int8_kernel: "x64-vnni",
      features: { arxiv_html: "on", arxiv_html_max_fetches: "10" },
      created_at: iso(A_START + 4 * MIN),
    };
    const pinned = `${JSON.stringify(c, null, 2)}\n`;
    shadowBucket.set(CAND_KEY, pinned);
    marker = {
      run: A_RUN,
      slot: "shadow-0",
      manifest_key: CAND_KEY,
      manifest_sha256: sha256(pinned),
      files_sha256: c.files_sha256,
      features: c.features,
      shadow_only: [],
      int8_kernel: "x64-vnni",
      source: "candidate",
    };
  } else {
    // A's aggregates differ from V's when the test asks for a mismatch.
    const aFiles: Record<string, string> =
      opts.aggregatesMatch === false
        ? { ...vFiles, [QUALITY]: '{"generated_at":"2026-12-28T02:03:00Z"}\n' }
        : vFiles;
    const a = {
      schema: "paperpilot-release-v1",
      channel: "shadow",
      version_id: "v-20261228T020000Z-123456",
      parent_version_id: null,
      kind: "publish",
      queue_item_id: `shadow-run-${A_RUN}`,
      request_id: `shadow-run-${A_RUN}`,
      base_tip: T,
      data_commit: T,
      publisher_commit: null,
      build_epoch: 0,
      image: null,
      inputs: {},
      as_of: eventTime,
      as_of_inputs: { event_time: eventTime, tip_as_of: null },
      files: Object.fromEntries(
        Object.entries(aFiles).map(([p, c]) => [
          p,
          { ...entry(c), content_type: "application/json" },
        ]),
      ),
      removed: [],
      gates: GATE_IDS.map((id) => ({ id, result: "passed", ms: 0 })),
      held_themes: [],
      created_at: iso(A_START + 4 * MIN),
      int8_kernel: "x64-vnni",
      gate_code: "image",
      gate_code_record: "b".repeat(64),
    };
    const aBytes = `${JSON.stringify(a, null, 2)}\n`;
    shadowBucket.set(A_KEY, aBytes);
    shadowBucket.set(
      `shadow/shadow-0/${A_RUN}/manifest.json`,
      `${JSON.stringify(
        {
          schema: "pipeline-shadow-manifest-v1",
          slot: "shadow-0",
          runId: A_RUN,
          lane: "quick",
          startedAt: A_START,
          features: { arxiv_html: "on" },
          // A's own words: never read by the job (D-57-31)
          summary: { gate_verdict: { verdict: "pass", files_sha256: "0".repeat(64) } },
          files: [],
          notStored: [],
          gate_code_requested: "image",
        },
        null,
        2,
      )}\n`,
    );
    marker = {
      run: A_RUN,
      slot: "shadow-0",
      manifest_key: A_KEY,
      manifest_sha256: sha256(aBytes),
      tree: "e".repeat(40),
      files_sha256: sha256(
        servedFilesDigestText(
          Object.fromEntries(Object.entries(aFiles).map(([p, c]) => [p, sha256(c)])),
        ),
      ),
      features: { arxiv_html: "on" },
      shadow_only: [],
      int8_kernel: "x64-vnni",
    };
  }
  const aggregatesMatch =
    opts.aggregatesMatch !== undefined ? opts.aggregatesMatch : form === "candidate" ? null : true;
  const release = {
    schema: "paperpilot-release-v1",
    channel: "shadow",
    version_id: "v-20261228T020100Z-abcdef",
    parent_version_id: null,
    kind: "publish",
    queue_item_id: `shadow-run-${V_RUN}`,
    request_id: `shadow-run-${V_RUN}`,
    base_tip: T,
    data_commit: T,
    publisher_commit: null,
    build_epoch: 0,
    image: null,
    inputs: {},
    as_of: eventTime,
    as_of_inputs: { event_time: eventTime, tip_as_of: null },
    files: Object.fromEntries(
      Object.entries(vFiles).map(([p, c]) => [
        p,
        { ...entry(c), content_type: "application/json" },
      ]),
    ),
    removed: [],
    gates: GATE_IDS.map((id) => ({ id, result: "passed", ms: 0 })),
    held_themes: [],
    created_at: iso(A_START + 5 * MIN),
    gate_code: "image",
    gate_code_record: "d".repeat(64),
    verify: { ...marker, aggregates_match: aggregatesMatch },
  };
  shadowBucket.set(V_KEY, `${JSON.stringify(release, null, 2)}\n`);
  shadowBucket.set(
    `shadow/shadow-1/${V_RUN}/manifest.json`,
    `${JSON.stringify(
      {
        schema: "pipeline-shadow-manifest-v1",
        slot: "shadow-1",
        runId: V_RUN,
        lane: "background",
        startedAt: A_START + MIN,
        features: {},
        summary: null,
        files: [],
        notStored: [],
        gate_code_requested: "image",
        verify: structuredClone(marker),
      },
      null,
      2,
    )}\n`,
  );
  const meta: Record<string, string> = {
    runId: V_RUN,
    verify_run: A_RUN,
    verify_slot: "shadow-0",
    verify_manifest: marker.manifest_key as string,
    verify_manifest_sha256: marker.manifest_sha256 as string,
    verify_shadow_only: "[]",
    ...(form === "candidate" ? { verify_source: "candidate" } : {}),
  };
  // The gate's tree is X's: T's tree with V's served files.
  const flat = gh.flat(gh.commits.get(T)!.tree);
  for (const [p, c] of Object.entries(vFiles)) flat.set(p, { mode: "100644", sha: gh.putBlob(c) });
  shadowBucket.set(
    `shadow/shadow-1/${V_RUN}/gate.json`,
    JSON.stringify({
      schema: GATE_VERDICT_SCHEMA,
      mode: "publish",
      verdict: "pass",
      tip: T,
      tree: gh.build(flat),
      files_sha256: sha256(
        servedFilesDigestText(
          Object.fromEntries(Object.entries(vFiles).map(([p, c]) => [p, sha256(c)])),
        ),
      ),
      gates: GATE_IDS.map((id) => ({ id, status: "passed" })),
    }),
    meta,
  );
  return { vAlpha };
}

function newDo(channels: readonly ("shadow" | "prod")[] = OPEN) {
  pub = new Publisher(
    storage.state,
    { RELEASES_BUCKET: shadowBucket, PROD_RELEASES_BUCKET: prodBucket },
    { now: () => clock, channels },
  );
  publisher = async (op, body) => {
    ops.push(op);
    if (crashAt !== null && (crashed || op === crashAt)) {
      crashed = true;
      throw new Error(`crash before ${op}`);
    }
    return pub.fetch(
      new Request(`https://publisher.internal/${op}`, {
        method: op === "state" ? "GET" : "POST",
        headers: { "content-type": "application/json" },
        ...(op === "state" ? {} : { body: JSON.stringify(body) }),
      }),
    );
  };
}

function deps(over: Partial<ProdPublishDeps> = {}): ProdPublishDeps {
  return {
    publisher,
    bucket: shadowBucket,
    prodBucket,
    config: publisherAppConfig(APP_ENV)!,
    fetch: gh.fetch,
    now: () => clock,
    channels: OPEN,
    ...over,
  };
}

const input = (over: Record<string, unknown> = {}) => ({
  request_id: "req-1",
  request_slug: "alpha",
  slot: "shadow-1",
  run_id: V_RUN,
  manifest_key: V_KEY,
  ...over,
});

/** The crash is over: the DO answers again (its stored state is what the job left). */
function revive() {
  crashAt = null;
  crashed = false;
  newDo();
}

beforeEach(() => {
  clock = A_START + 6 * MIN;
  gh = new FakeGitHub({ owner: PUBLISHER_REPO.owner, repo: PUBLISHER_REPO.repo });
  shadowBucket = new FakeBucket();
  prodBucket = new FakeBucket();
  storage = memoryState();
  ops = [];
  crashAt = null;
  crashed = false;
  newDo();
});

describe("#1058/#1082: prod closed again (the shadow-only list)", () => {
  it("the job answers prod_channel_closed and touches nothing", async () => {
    seedWorld();
    expect(STAGE3_CHANNELS).toEqual(["shadow"]);
    const before = gh.requests.length;
    const out = await runProdPublish(deps({ channels: STAGE3_CHANNELS }), input());
    expect(out).toMatchObject({ ok: false, stage: "closed", error: "prod_channel_closed" });
    expect(ops).toEqual([]);
    expect(gh.requests.length).toBe(before);
    expect(prodBucket.puts).toEqual([]);
    expect(shadowBucket.puts).toEqual([]);
    expect(state().queue).toEqual({});
  });

  it("with the job open but the DO closed, the DO refuses the prod item", async () => {
    seedWorld();
    newDo(STAGE3_CHANNELS);
    const out = await runProdPublish(deps(), input());
    expect(out).toMatchObject({ ok: false, stage: "enqueue" });
    expect(repoWrites()).toEqual([]);
    expect(prodBucket.puts).toEqual([]);
    expect(state().pointer.prod?.version_id ?? null).toBeNull();
  });

  it("the develop client refuses to exist, and every write, without the prod channel", async () => {
    const token = await createInstallationToken({
      fetch: gh.fetch,
      appJwt: "a.b.c",
      installationId: "7",
      repo: PUBLISHER_REPO,
      scope: "write",
    });
    expect(() => new ProdCommitClient(gh.fetch, token, PUBLISHER_REPO, STAGE3_CHANNELS)).toThrow(
      ProdClosedError,
    );
    const base = "/repos/o/r";
    const ok = { sha: "1".repeat(40), force: false };
    for (const [m, p, b] of [
      ["POST", `${base}/git/blobs`, {}],
      ["POST", `${base}/git/trees`, {}],
      ["POST", `${base}/git/commits`, {}],
      ["PATCH", `${base}/git/refs/heads/develop`, ok],
    ] as const)
      expect(() => assertProdWrite(base, m, p, b, STAGE3_CHANNELS)).toThrow(ProdClosedError);
    // Open (test only): still develop only, never forced, never a new ref.
    expect(() =>
      assertProdWrite(base, "PATCH", `${base}/git/refs/heads/develop`, ok, OPEN),
    ).not.toThrow();
    for (const [m, p, b] of [
      ["PATCH", `${base}/git/refs/heads/develop`, { ...ok, force: true }],
      ["PATCH", `${base}/git/refs/heads/develop`, { sha: ok.sha }],
      ["PATCH", `${base}/git/refs/heads/cf/shadow`, ok],
      ["PATCH", `${base}/git/refs/heads/main`, ok],
      ["POST", `${base}/git/refs`, { ref: "refs/heads/develop", sha: ok.sha }],
      ["PUT", `${base}/contents/x`, {}],
      ["POST", `${base}/merges`, {}],
    ] as const)
      expect(() => assertProdWrite(base, m, p, b, OPEN)).toThrow(ProdRefGuardError);
  });
});

describe("#1058: V's passed release → proof → register → commit → flip (test-only open)", () => {
  it("publishes: one commit on develop with parent T, the proof on the row, the pointer flipped", async () => {
    seedWorld();
    const out = await runProdPublish(deps(), input());
    expect(out).toMatchObject({ ok: true, state: "flipped", themes: ["alpha"], verify_run: V_RUN });
    if (!out.ok) throw new Error("unreachable");
    const s = state();
    const v = s.versions[out.version_id]!;
    expect(v.channel).toBe("prod");
    expect(v.verify_provenance?.verify.run).toBe(V_RUN);
    expect(v.verify_provenance?.source.run).toBe(A_RUN);
    expect(v.aggregates_unverified).toEqual([]);
    expect(s.pointer.prod?.version_id).toBe(out.version_id);
    expect(s.requests["req-1"]?.status).toBe("published");
    expect(develop()).toBe(out.commit_sha);
    expect(gh.commits.get(out.commit_sha)!.parents).toEqual([T]);
    // Only develop moved, fast-forward, once; cf/shadow untouched; nothing written to the shadow bucket.
    expect(refWrites().map((r) => [r.method, r.path])).toEqual([
      ["PATCH", `/repos/${PUBLISHER_REPO.owner}/${PUBLISHER_REPO.repo}/git/refs/heads/develop`],
    ]);
    expect(refWrites()[0]!.body).toMatchObject({ force: false });
    expect(gh.refs.has("heads/cf/shadow")).toBe(false);
    expect(shadowBucket.puts).toEqual([]);
    // The prod manifest: V's bytes as prod's version, without V's marker.
    const key = v.manifest_key!;
    expect(key.startsWith("releases/prod/")).toBe(true);
    const m = JSON.parse(prodBucket.data.get(key)!) as Record<string, unknown>;
    expect(m).toMatchObject({
      channel: "prod",
      version_id: out.version_id,
      data_commit: out.commit_sha,
    });
    expect(Object.hasOwn(m, "verify")).toBe(false);
    // #1065: where the version came from stays with it (the DO row is pruned after 30 days).
    expect(m.publisher_provenance).toEqual({
      schema: v.verify_provenance!.schema,
      verify: v.verify_provenance!.verify,
      source: v.verify_provenance!.source,
      base_tip: T,
      files_sha256: v.verify_provenance!.files_sha256,
      verdict_at: v.verify_provenance!.verdict_at,
    });
    expect(alerts("job_failed")).toEqual([]);
  });

  it("a second start of the same request writes nothing and raises nothing (already published)", async () => {
    seedWorld();
    expect((await runProdPublish(deps(), input())).ok).toBe(true);
    const writes = repoWrites().length;
    const nAlerts = state().alerts.length;
    const again = await runProdPublish(deps(), input());
    expect(again).toMatchObject({ ok: false, stage: "enqueue", error: "already_published" });
    expect(repoWrites().length).toBe(writes);
    expect(state().alerts.length).toBe(nAlerts);
  });

  it("two jobs at once: the second finds the lease busy and writes nothing", async () => {
    seedWorld();
    let second: Awaited<ReturnType<typeof runProdPublish>> | null = null;
    const out = await runProdPublish(
      deps({
        between: async (step) => {
          if (step === "registered" && second === null)
            second = await runProdPublish(deps(), input());
        },
      }),
      input(),
    );
    expect(out.ok).toBe(true);
    expect(second).toMatchObject({ ok: false, stage: "claim", error: "busy" });
    expect(refWrites().length).toBe(1);
  });

  it("one proof, one request: V's run used by another request is refused, with an alert", async () => {
    seedWorld();
    // req-1 registers a version with V's proof and stops before develop (its item fails).
    const first = await runProdPublish(
      deps({
        between: (step) => {
          if (step === "ledger_created") throw new Error("stop here");
        },
      }),
      input(),
    );
    expect(first).toMatchObject({ ok: false, stage: "job", item_outcome: "failed" });
    expect(develop()).toBe(T);
    const writes = refWrites().length;
    const out = await runProdPublish(deps(), input({ request_id: "req-2" }));
    expect(out).toMatchObject({ ok: false, stage: "job", item_outcome: "failed" });
    expect(out.ok === false && out.error).toBe("verify_proof_reused");
    expect(refWrites().length).toBe(writes);
    expect(state().requests["req-2"]?.status).toBe("failed");
    expect(alerts("job_failed").some((a) => a.detail.includes("verify_proof_reused"))).toBe(true);
    expect(state().pointer.prod?.version_id ?? null).toBeNull();
  });

  it("after a publish, the same V for another request writes nothing (the cursor moved past T)", async () => {
    seedWorld();
    expect((await runProdPublish(deps(), input())).ok).toBe(true);
    const writes = repoWrites().length;
    const out = await runProdPublish(deps(), input({ request_id: "req-2" }));
    expect(out).toMatchObject({ ok: false, stage: "job", item_outcome: "failed" });
    expect(repoWrites().length).toBe(writes);
    expect(state().requests["req-2"]?.status).toBe("failed");
  });

  // #1073: the job refuses a theme T already has, so the rule is pinned on the
  // two functions that compare modes (the proof and the changed files).
  it("the mode counts: T's theme file with V's bytes but mode 100755 is a change of the theme", async () => {
    seedWorld({ alphaModeAtT: "100755" });
    const token = await createInstallationToken({
      fetch: gh.fetch,
      appJwt: "a.b.c",
      installationId: "7",
      repo: PUBLISHER_REPO,
      scope: "read",
    });
    const reader = new GitHubReader(gh.fetch, token, PUBLISHER_REPO);
    const { request_id: _id, ...release } = input();
    const proved = await proveVerifyProvenance(
      { bucket: shadowBucket, github: reader, now: () => clock },
      release,
    );
    expect(proved.themes).toEqual(["alpha"]);
    const changes = await changedFiles(
      shadowBucket,
      { files: proved.release.files as Record<string, ReleaseFile> },
      await servedBlobsAt(reader, T),
    );
    expect(changes.map((c) => c.path)).toContain(ALPHA);
    const out = await runProdPublish(deps(), input());
    expect(out).toMatchObject({ ok: false, error: "theme_not_new", item_outcome: "failed" });
    expect(repoWrites()).toEqual([]);
  });
});

describe("#1058: refusals are told once, never read as success", () => {
  it("aggregates differ (A's vs V's): failed, request failed, one alert; a retry adds none", async () => {
    seedWorld({ form: "release", aggregatesMatch: false });
    const out = await runProdPublish(deps(), input());
    expect(out).toMatchObject({ ok: false, stage: "job", item_outcome: "failed" });
    expect(out.ok === false && out.error).toBe("verify_aggregates_mismatch");
    expect(repoWrites()).toEqual([]);
    expect(prodBucket.puts).toEqual([]);
    expect(state().requests["req-1"]?.status).toBe("failed");
    const told = alerts("job_failed").filter((a) =>
      a.detail.includes("verify_aggregates_mismatch"),
    );
    expect(told).toHaveLength(1);
    const again = await runProdPublish(deps(), input());
    expect(again).toMatchObject({ ok: false, stage: "enqueue", error: "request_already_failed" });
    expect(state().alerts.length).toBe(alerts().length);
    expect(alerts("job_failed")).toHaveLength(1);
  });

  it("right before the ref update: past the request's 30 minutes, develop does not move", async () => {
    seedWorld();
    // Claimed late enough that the lease still holds after the 30 minutes.
    clock = A_START + 20 * MIN;
    const out = await runProdPublish(
      deps({
        between: (step) => {
          if (step === "manifest_written") clock = A_START + 31 * MIN;
        },
      }),
      input(),
    );
    expect(out).toMatchObject({ ok: false, stage: "job", item_outcome: "failed" });
    expect(out.ok === false && out.error).toBe("verify_request_expired");
    expect(develop()).toBe(T);
    expect(refWrites()).toEqual([]);
    expect(state().pointer.prod?.version_id ?? null).toBeNull();
    expect(alerts("job_failed").some((a) => a.detail.includes("verify_request_expired"))).toBe(
      true,
    );
  });

  it("develop moved after the gate (not a fast-forward): no re-apply, failed and told", async () => {
    seedWorld();
    const out = await runProdPublish(
      deps({
        between: (step) => {
          if (step === "prepared")
            gh.refs.set("heads/develop", gh.seedCommit([T], { "README.md": "x" }));
        },
      }),
      input(),
    );
    expect(out).toMatchObject({ ok: false, stage: "job", item_outcome: "failed" });
    expect(refWrites()).toHaveLength(1);
    expect(state().pointer.prod?.version_id ?? null).toBeNull();
    expect(alerts("job_failed")).toHaveLength(1);
  });
});

describe("#1058: a crash between steps has a forward path", () => {
  it("crash after claim (nothing written): the tick ends the request once, with one alert", async () => {
    seedWorld();
    crashAt = "extend";
    await expect(runProdPublish(deps(), input())).rejects.toThrow();
    revive();
    expect(repoWrites()).toEqual([]);
    clock = A_START + 6 * MIN + PROD_REQUEST_STRAND_MS + MIN;
    await pub.alarm();
    await pub.alarm();
    const s = state();
    expect(s.requests["req-1"]?.status).toBe("failed");
    expect(alerts("prod_request_expired")).toHaveLength(1);
    expect(Object.values(s.queue).every((i) => i.state === "failed")).toBe(true);
  });

  it("crash after the prod manifest was written (develop untouched): the next run publishes once", async () => {
    seedWorld();
    crashAt = "prepare_commit";
    await expect(runProdPublish(deps(), input())).rejects.toThrow();
    revive();
    expect(develop()).toBe(T);
    clock += 16 * MIN; // the lease ran out
    const out = await runProdPublish(deps(), input());
    expect(out).toMatchObject({ ok: true, state: "flipped" });
    expect(refWrites()).toHaveLength(1);
    if (out.ok) expect(gh.commits.get(develop()!)!.parents).toEqual([T]);
  });

  it("crash after develop moved, before the DO heard: the next run defers, the repair flips X", async () => {
    seedWorld();
    crashAt = "ref_updated";
    await expect(runProdPublish(deps(), input())).rejects.toThrow();
    revive();
    const X = develop()!;
    expect(X).not.toBe(T);
    clock += 16 * MIN;
    const out = await runProdPublish(deps(), input());
    // ref_observed found X on develop: no second commit.
    expect(out.ok).toBe(false);
    expect(refWrites()).toHaveLength(1);
    clock += 6 * MIN; // the repair's grace after the commit was observed
    await pub.alarm();
    const s = state();
    const flipped = Object.values(s.versions).find(
      (v) => v.channel === "prod" && v.flipped_at !== null,
    );
    expect(flipped?.data_commit).toBe(X);
    expect(s.pointer.prod?.version_id).toBe(flipped?.version_id);
    await pub.alarm();
    expect(state().requests["req-1"]?.status).toBe("published");
    expect(develop()).toBe(X);
  });
});

// ---------------------------------------------------------------- #1065

/** The driver's wait: the clock moves on and the DO's alarm runs (tick + repair). */
const alarmSleep = async (ms: number) => {
  clock += ms;
  await pub.alarm();
};
const PATCH_DEVELOP = /\/git\/refs\/heads\/develop$/;
const prodVersions = () => Object.values(state().versions).filter((v) => v.channel === "prod");
const noFailureAlerts = () => {
  for (const kind of [
    "job_failed",
    "prod_request_expired",
    "code_drift_timeout",
    "prod_commit_unresolved",
  ])
    expect(alerts(kind), kind).toEqual([]);
};

describe("#1065: a lost develop answer keeps the version (prod only)", () => {
  it("unknown answer, X on develop: stays committing, the job waits, the repair flips X, published, no failure alert", async () => {
    seedWorld();
    gh.faults.push({ method: "PATCH", path: PATCH_DEVELOP, status: 502, apply: true });
    const out = await runProdPublish(deps(), input());
    expect(out).toMatchObject({
      ok: false,
      stage: "job",
      error: "ref_update_unknown",
      item_outcome: "deferred",
    });
    const X = develop()!;
    expect(X).not.toBe(T);
    const [v] = prodVersions();
    expect(v?.state).toBe("committing");
    expect(v?.publisher_commit).toBe(X);
    const drove = await driveProdPublish(deps(), input(), { sleep: alarmSleep });
    // The last run did nothing (the request was published by the repair): never `ok: true`.
    expect(drove).toMatchObject({
      ok: false,
      stage: "enqueue",
      error: "already_published",
      driver: "ended",
    });
    const s = state();
    expect(s.pointer.prod?.version_id).toBe(v!.version_id);
    expect(s.requests["req-1"]?.status).toBe("published");
    expect(develop()).toBe(X);
    expect(refWrites()).toHaveLength(1);
    noFailureAlerts();
  });

  it("unknown answer, X NOT on develop: the next run gives the version up and publishes once", async () => {
    seedWorld();
    gh.faults.push({ method: "PATCH", path: PATCH_DEVELOP, status: 502 });
    const out = await runProdPublish(deps(), input());
    expect(out).toMatchObject({ ok: false, error: "ref_update_unknown", item_outcome: "deferred" });
    expect(develop()).toBe(T);
    const first = prodVersions()[0]!;
    const drove = await driveProdPublish(deps(), input(), { sleep: alarmSleep });
    expect(drove).toMatchObject({ ok: true, state: "flipped", driver: "ended" });
    if (!drove.ok) throw new Error("unreachable");
    expect(drove.version_id).not.toBe(first.version_id);
    expect(state().versions[first.version_id]?.state).toBe("abandoned");
    expect(gh.commits.get(develop()!)!.parents).toEqual([T]);
    expect(refWrites()).toHaveLength(2);
    expect(state().requests["req-1"]?.status).toBe("published");
    noFailureAlerts();
  });
});

describe("#1065: a version in flight is found before the 30 minutes are checked", () => {
  /** Claimed at minute 13, develop moved at minute 28, the DO never heard (crash). */
  async function crashAfterDevelopAt28(): Promise<{
    X: string;
    register: Record<string, unknown>;
  }> {
    seedWorld();
    clock = A_START + 13 * MIN;
    let register: Record<string, unknown> | null = null;
    const base = deps();
    crashAt = "ref_updated";
    await expect(
      runProdPublish(
        {
          ...base,
          publisher: async (op, body) => {
            if (op === "register_version_internal") register = body as Record<string, unknown>;
            return publisher(op, body);
          },
          between: (step) => {
            if (step === "prepared") clock = A_START + 28 * MIN;
          },
        },
        input(),
      ),
    ).rejects.toThrow();
    revive();
    clock = A_START + 31 * MIN; // the lease (minute 13 + 15) ran out
    const X = develop()!;
    expect(X).not.toBe(T);
    return { X, register: register! };
  }

  it("re-run at minute 31: the job waits (no verify_request_expired, no alert); the repair publishes X", async () => {
    const { X } = await crashAfterDevelopAt28();
    const out = await runProdPublish(deps(), input());
    expect(out).toMatchObject({
      ok: false,
      stage: "job",
      error: "prod_version_in_flight",
      item_outcome: "deferred",
    });
    expect(state().requests["req-1"]?.status).not.toBe("failed");
    const drove = await driveProdPublish(deps(), input(), { sleep: alarmSleep });
    expect(drove).toMatchObject({ ok: false, error: "already_published", driver: "ended" });
    expect(state().requests["req-1"]?.status).toBe("published");
    expect(develop()).toBe(X);
    expect(refWrites()).toHaveLength(1);
    noFailureAlerts();
  });

  it("the DO's register refuses `prod_version_in_flight` before the request's 30 minutes", async () => {
    const { register } = await crashAfterDevelopAt28();
    const c = await publisher("claim_request" as never, {
      channel: "prod",
      kind: "publish",
      request_id: "req-1",
    });
    const claimed = (await c.json()) as Record<string, unknown>;
    expect(claimed.in_flight).toMatchObject({ state: "committing" });
    const r = await publisher("register_version_internal" as never, {
      ...register,
      lease_id: claimed.lease_id,
      version_id: "v-20261228T023100Z-0a0b0c",
    });
    expect(r.status).toBe(409);
    expect(((await r.json()) as { error?: string }).error).toBe("prod_version_in_flight");
    expect(alerts("job_failed")).toEqual([]);
  });
});

describe("#1065: a prod version left committing is told once", () => {
  it("develop moved, the lease ran out, no later job: one prod_commit_unresolved, then a run settles it", async () => {
    seedWorld();
    crashAt = "ref_updated";
    await expect(runProdPublish(deps(), input())).rejects.toThrow();
    revive();
    const X = develop()!;
    clock += PROD_REQUEST_STRAND_MS - 2 * MIN;
    await pub.alarm();
    expect(alerts("prod_commit_unresolved")).toEqual([]);
    clock += 3 * MIN;
    await pub.alarm();
    await pub.alarm();
    clock += 20 * MIN;
    await pub.alarm();
    const once = alerts("prod_commit_unresolved");
    expect(once).toHaveLength(1);
    expect(once[0]!.detail).toContain(X);
    // Not failed meanwhile (X may be public): the request still waits for a look.
    expect(state().requests["req-1"]?.status).not.toBe("failed");
    expect(alerts("prod_request_expired")).toEqual([]);
    // The forward path: the next run looks X up on develop; the repair flips it.
    const drove = await driveProdPublish(deps(), input(), { sleep: alarmSleep });
    expect(drove).toMatchObject({ ok: false, error: "already_published", driver: "ended" });
    expect(state().requests["req-1"]?.status).toBe("published");
    expect(alerts("prod_commit_unresolved")).toHaveLength(1);
    expect(alerts("job_failed")).toEqual([]);
  });
});

describe("#1065: the job claims its own request's item", () => {
  it("a shadow publish first in line is left untouched; the prod job publishes its own", async () => {
    seedWorld();
    const e = await publisher("enqueue_container" as never, {
      kind: "publish",
      channel: "shadow",
      request_id: "shadow-run-other",
      payload: { slug: "beta", event_time: iso(clock) },
    });
    expect(e.status).toBe(200);
    const before = structuredClone(
      Object.values(state().queue).find((i) => i.channel === "shadow")!,
    );
    const out = await runProdPublish(deps(), input());
    expect(out).toMatchObject({ ok: true, state: "flipped" });
    const after = Object.values(state().queue).find((i) => i.channel === "shadow")!;
    expect(after).toEqual(before);
    expect(ops).toContain("claim_request");
    expect(ops).not.toContain("claim");
    expect(ops).not.toContain("defer");
  });

  it("claim_request: a closed DO refuses; prod publish targets only; nothing else changes", async () => {
    seedWorld();
    newDo(STAGE3_CHANNELS);
    const rows = new Map(storage.data);
    const closed = await publisher("claim_request" as never, {
      channel: "prod",
      kind: "publish",
      request_id: "req-1",
    });
    expect(closed.status).toBe(400);
    expect(((await closed.json()) as { error?: string }).error).toBe("channel_not_allowed");
    expect(new Map(storage.data)).toEqual(rows);
    newDo();
    for (const [body, error] of [
      [{ channel: "shadow", kind: "publish", request_id: "req-1" }, "claim_target_not_prod"],
      [{ channel: "prod", kind: "rebuild", request_id: "req-1" }, "bad_claim_target"],
      [{ channel: "prod", kind: "publish", request_id: "bad id" }, "bad_claim_target"],
    ] as const) {
      const r = await publisher("claim_request" as never, body);
      expect(r.status).toBe(400);
      expect(((await r.json()) as { error?: string }).error).toBe(error);
    }
    const none = await publisher("claim_request" as never, {
      channel: "prod",
      kind: "publish",
      request_id: "req-1",
    });
    expect(await none.json()).toMatchObject({ item: null, reason: "target_missing" });
  });
});

describe("#1065: the driver re-runs the job until it ends, and adds no alert", () => {
  it("V's run record came late: the first run hands the item back, the second publishes", async () => {
    seedWorld();
    const key = `shadow/shadow-1/${V_RUN}/manifest.json`;
    const late = shadowBucket.data.get(key)!;
    shadowBucket.data.delete(key);
    const drove = await driveProdPublish(deps(), input(), {
      sleep: async (ms) => {
        shadowBucket.data.set(key, late);
        await alarmSleep(ms);
      },
    });
    expect(drove).toMatchObject({ ok: true, state: "flipped", runs: 2, driver: "ended" });
    noFailureAlerts();
  });

  it("a run that threw (crash after claim) is re-run after the lease ran out and publishes", async () => {
    seedWorld();
    crashAt = "extend";
    const drove = await driveProdPublish(deps(), input(), {
      sleep: async () => {
        if (crashAt !== null) revive();
        await alarmSleep(16 * MIN);
      },
    });
    expect(drove).toMatchObject({ ok: true, state: "flipped", runs: 2, driver: "ended" });
    expect(refWrites()).toHaveLength(1);
    noFailureAlerts();
  });

  it("stops at once: a closed channel (no call at all) and a refusal (its one alert)", async () => {
    seedWorld();
    const closed = deps({ channels: STAGE3_CHANNELS });
    let slept = 0;
    const sleep = async () => {
      slept += 1;
    };
    const c = await driveProdPublish(closed, input(), { sleep });
    expect(c).toMatchObject({ ok: false, stage: "closed", runs: 1, driver: "ended" });
    expect(ops).toEqual([]);
    seedWorld({ form: "release", aggregatesMatch: false });
    const f = await driveProdPublish(deps(), input(), { sleep });
    expect(f).toMatchObject({ ok: false, stage: "job", item_outcome: "failed", runs: 1 });
    expect(alerts("job_failed")).toHaveLength(1);
    expect(slept).toBe(0);
  });

  it("gives up without success or alert while another job holds the lease", async () => {
    seedWorld();
    await publisher("enqueue_container" as never, {
      kind: "publish",
      channel: "shadow",
      request_id: "shadow-run-other",
      payload: { slug: "beta", event_time: iso(clock) },
    });
    const held = await publisher("claim" as never, {});
    expect(((await held.json()) as { item?: { channel?: string } }).item?.channel).toBe("shadow");
    const nAlerts = state().alerts.length;
    const drove = await driveProdPublish(deps(), input(), {
      maxRuns: 3,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    expect(drove).toMatchObject({ ok: false, stage: "claim", error: "busy", runs: 3 });
    expect(drove.driver).toBe("gave_up");
    expect(state().alerts.length).toBe(nAlerts);
    expect(repoWrites()).toEqual([]);
  });

  it("re-runs exactly the hand-backs and waits", () => {
    const o = (x: Record<string, unknown>) => ({ request_id: "r", ...x }) as ProdPublishOutcome;
    expect(
      prodPublishRerunnable(o({ ok: false, stage: "job", error: "x", item_outcome: "retry" })),
    ).toBe(true);
    expect(
      prodPublishRerunnable(o({ ok: false, stage: "job", error: "x", item_outcome: "deferred" })),
    ).toBe(true);
    expect(
      prodPublishRerunnable(o({ ok: false, stage: "job", error: "x", item_outcome: "failed" })),
    ).toBe(false);
    expect(prodPublishRerunnable(o({ ok: false, stage: "claim", error: "busy" }))).toBe(true);
    expect(
      prodPublishRerunnable(o({ ok: false, stage: "claim", error: "channel_not_allowed" })),
    ).toBe(false);
    for (const stage of ["input", "closed", "enqueue"])
      expect(prodPublishRerunnable(o({ ok: false, stage, error: "x" }))).toBe(false);
    expect(prodPublishRerunnable(o({ ok: true, state: "flipped" }))).toBe(false);
  });
});

describe("#1065: the tick's new rules touch only prod Container rows", () => {
  const ctxAt = (now: number): RuleContext => ({
    now,
    newId: () => "0123456789abcdef",
    channels: OPEN,
  });

  it("a shadow pending Container publish, an item-less prod request and a shadow committing version, all old: untouched, no alert", () => {
    const s = emptyPublisherState();
    const t0 = A_START;
    expect(
      enqueue(
        s,
        ctxAt(t0),
        {
          kind: "publish",
          channel: "shadow",
          request_id: "shadow-run-x",
          payload: { slug: "beta", event_time: iso(t0) },
        },
        { container: true },
      ).status,
    ).toBe(200);
    s.requests["req-orphan"] = {
      request_id: "req-orphan",
      status: "accepted",
      failed_at: null,
      published_at: null,
      published_version_id: null,
    };
    s.timings["req-orphan"] = {
      request_id: "req-orphan",
      accepted_at: t0,
      flipped_at: null,
      attempts: 0,
    };
    s.versions["v-20261228T020000Z-000001"] = {
      version_id: "v-20261228T020000Z-000001",
      channel: "shadow",
      kind: "publish",
      state: "committing",
      base_tip: "1".repeat(40),
      data_commit: "1".repeat(40),
      publisher_commit: "2".repeat(40),
      build_epoch: 0,
      queue_item_id: "q-none",
      lease_id: "l-none",
      request_id: "shadow-run-x",
      manifest_key: null,
      themes: ["beta"],
      will_commit: true,
      created_at: t0,
      committed_at: null,
      flipped_at: null,
      flip_seq: null,
      built_seq: 0,
      gate: null,
      container: true,
    } as unknown as VersionRow;
    const before = structuredClone(s);
    tick(s, ctxAt(t0 + PROD_REQUEST_STRAND_MS + 60 * MIN));
    expect(s.queue).toEqual(before.queue);
    expect(s.requests).toEqual(before.requests);
    expect(s.timings).toEqual(before.timings);
    expect(s.versions).toEqual(before.versions);
    expect(s.alerts).toEqual([]);
  });

  it("a prod request published by a SHADOW version does not close the prod item as published", () => {
    const s = emptyPublisherState();
    expect(
      enqueue(
        s,
        ctxAt(A_START),
        {
          kind: "publish",
          channel: "prod",
          request_id: "req-1",
          payload: { slug: "alpha", event_time: iso(A_START) },
        },
        { container: true },
      ).status,
    ).toBe(200);
    s.requests["req-1"] = {
      ...s.requests["req-1"]!,
      status: "published",
      published_version_id: "v-shadow",
    };
    s.versions["v-shadow"] = { version_id: "v-shadow", channel: "shadow" } as unknown as VersionRow;
    tick(s, ctxAt(A_START + MIN));
    expect(Object.values(s.queue)[0]?.state).toBe("pending");
  });
});

describe("#1065: the remaining crash points", () => {
  it("crash after the commit object, before the ledger: the next run publishes once from T", async () => {
    seedWorld();
    crashAt = "ledger_created";
    await expect(runProdPublish(deps(), input())).rejects.toThrow();
    revive();
    expect(develop()).toBe(T);
    clock += 16 * MIN;
    const out = await runProdPublish(deps(), input());
    expect(out).toMatchObject({ ok: true, state: "flipped" });
    expect(refWrites()).toHaveLength(1);
    expect(gh.commits.get(develop()!)!.parents).toEqual([T]);
    noFailureAlerts();
  });

  it("crash after the flip, before done: the tick closes the item as published, no alert", async () => {
    seedWorld();
    crashAt = "done";
    // #1067: the lost `done` answer is told as such; the request is published.
    expect(await runProdPublish(deps(), input())).toMatchObject({
      ok: false,
      stage: "job",
      error: "done_no_answer",
    });
    revive();
    expect(state().requests["req-1"]?.status).toBe("published");
    clock += 16 * MIN;
    await pub.alarm();
    const items = Object.values(state().queue).filter((i) => i.channel === "prod");
    expect(items.map((i) => [i.state, i.outcome])).toEqual([["done", "published"]]);
    noFailureAlerts();
  });

  it("the request fails meanwhile: prepare_commit refuses, develop does not move, one alert", async () => {
    seedWorld();
    const out = await runProdPublish(
      deps({
        between: (step) => {
          if (step !== "manifest_written") return;
          const rows = storage.data;
          const r = rows.get("request:req-1") as Record<string, unknown>;
          rows.set("request:req-1", { ...r, status: "failed", failed_at: clock });
          newDo();
        },
      }),
      input(),
    );
    expect(out).toMatchObject({ ok: false, stage: "job", item_outcome: "failed" });
    expect(out.ok === false && out.error).toBe("verify_request_failed");
    expect(develop()).toBe(T);
    expect(refWrites()).toEqual([]);
    expect(alerts("job_failed")).toHaveLength(1);
  });
});

// ---------------------------------------------------------------- #1067

// The #1066 review's lows (design 57 §19.7.7). The constants are written out
// (5 minutes, 24 hours) so this block also runs against the source before
// #1067 (the fail-before run).
const YOUNG_MS = 5 * MIN;
const WATCH_MS = 24 * 60 * MIN;
const DEVELOP_REF_READ = /\/git\/ref\/heads\/develop$/;
const failedAlerts = () => {
  for (const kind of ["job_failed", "prod_request_expired", "code_drift_timeout"])
    expect(alerts(kind), kind).toEqual([]);
};

describe("#1067: a version in flight is given up only when a look settled it as not on develop", () => {
  it("the look fails (GitHub 5xx): the job waits, proves nothing, uses no attempt, tells nothing", async () => {
    seedWorld();
    crashAt = "ref_updated";
    await expect(runProdPublish(deps(), input())).rejects.toThrow();
    revive();
    clock += 16 * MIN;
    gh.faults.push({ method: "GET", path: DEVELOP_REF_READ, status: 500, times: 3 });
    ops = [];
    for (let i = 0; i < 3; i += 1) {
      const out = await runProdPublish(deps(), input());
      expect(out).toMatchObject({
        ok: false,
        stage: "job",
        error: "prod_version_in_flight",
        item_outcome: "deferred",
      });
      clock += MIN;
    }
    expect(ops).not.toContain("register_version_internal");
    expect(ops).not.toContain("ref_observed");
    const item = Object.values(state().queue).find((i) => i.channel === "prod")!;
    expect(item.state).toBe("pending");
    expect(state().requests["req-1"]?.status).not.toBe("failed");
    failedAlerts();
    // GitHub answers again: the look finds X, the repair publishes it.
    const drove = await driveProdPublish(deps(), input(), { sleep: alarmSleep });
    expect(drove).toMatchObject({ error: "already_published", request: "published" });
    expect(refWrites()).toHaveLength(1);
    failedAlerts();
  });

  it("not found on develop but younger than 5 minutes: stays committing and waits; older: given up, built anew", async () => {
    seedWorld();
    gh.faults.push({ method: "PATCH", path: PATCH_DEVELOP, status: 502 });
    const first = await runProdPublish(deps(), input());
    expect(first).toMatchObject({ error: "ref_update_unknown", item_outcome: "deferred" });
    const v1 = prodVersions()[0]!;
    expect(v1.state).toBe("committing");
    clock += YOUNG_MS - MIN;
    ops = [];
    const early = await runProdPublish(deps(), input());
    expect(early).toMatchObject({
      ok: false,
      stage: "job",
      error: "prod_version_in_flight",
      item_outcome: "deferred",
    });
    expect(state().versions[v1.version_id]?.state).toBe("committing");
    // no second proof or register while the first update may still land
    expect(ops).not.toContain("register_version_internal");
    expect(refWrites()).toHaveLength(1);
    clock += 2 * MIN;
    const late = await runProdPublish(deps(), input());
    expect(late).toMatchObject({ ok: true, state: "flipped" });
    expect(state().versions[v1.version_id]?.state).toBe("abandoned");
    expect(refWrites()).toHaveLength(2);
    noFailureAlerts();
  });
});

describe("#1067: a lost develop answer at minute 28, re-run at minute 31", () => {
  it("still young: the job waits (no verify_request_expired, no alert); later it is given up and the request fails once", async () => {
    seedWorld();
    // claimed at minute 14; the develop update goes out at minute 28 (within the lease)
    clock = A_START + 14 * MIN;
    gh.faults.push({ method: "PATCH", path: PATCH_DEVELOP, status: 502 });
    const first = await runProdPublish(
      deps({
        between: (step) => {
          if (step === "manifest_written") clock = A_START + 28 * MIN;
        },
      }),
      input(),
    );
    expect(first).toMatchObject({ error: "ref_update_unknown", item_outcome: "deferred" });
    clock = A_START + 31 * MIN;
    ops = [];
    const again = await runProdPublish(deps(), input());
    expect(again).toMatchObject({
      ok: false,
      stage: "job",
      error: "prod_version_in_flight",
      item_outcome: "deferred",
    });
    expect(ops).not.toContain("register_version_internal");
    expect(state().requests["req-1"]?.status).not.toBe("failed");
    expect(alerts("job_failed")).toEqual([]);
    // Past the 5 minutes, not on develop: given up; the request's 30 minutes are over.
    clock = A_START + 34 * MIN;
    const late = await runProdPublish(deps(), input());
    expect(late).toMatchObject({ ok: false, stage: "job", item_outcome: "failed" });
    expect(alerts("job_failed")).toHaveLength(1);
    expect(refWrites()).toHaveLength(1);
  });
});

describe("#1067: the 30 minutes of waits never fail a request whose version is in flight", () => {
  it("40 minutes of failed looks: the item waits (no code_drift_timeout, request open); then X is published", async () => {
    seedWorld();
    crashAt = "ref_updated";
    await expect(runProdPublish(deps(), input())).rejects.toThrow();
    revive();
    const X = develop()!;
    clock += 16 * MIN;
    gh.faults.push({ method: "GET", path: DEVELOP_REF_READ, status: 503, times: 1000 });
    for (let i = 0; i < 40; i += 1) {
      const out = await runProdPublish(deps(), input());
      expect(out, `run ${i}`).toMatchObject({
        error: "prod_version_in_flight",
        item_outcome: "deferred",
      });
      clock += MIN;
      await pub.alarm();
    }
    const item = Object.values(state().queue).find((i) => i.channel === "prod")!;
    expect(item.state).toBe("pending");
    expect(state().requests["req-1"]?.status).not.toBe("failed");
    failedAlerts();
    // The tick told the operator meanwhile (the version stayed committing).
    expect(alerts("prod_commit_unresolved")).toHaveLength(1);
    gh.faults = [];
    const drove = await driveProdPublish(deps(), input(), { sleep: alarmSleep });
    expect(drove).toMatchObject({ driver: "ended", request: "published" });
    expect(state().requests["req-1"]?.status).toBe("published");
    expect(develop()).toBe(X);
    expect(refWrites()).toHaveLength(1);
    failedAlerts();
  });

  it("without a version in flight the 30 minutes still end the item (one code_drift_timeout)", () => {
    const s = emptyPublisherState();
    const ctx = (now: number): RuleContext => ({
      now,
      newId: () => "0123456789abcdef",
      channels: OPEN,
    });
    expect(
      enqueue(
        s,
        ctx(A_START),
        {
          kind: "publish",
          channel: "prod",
          request_id: "req-1",
          payload: { slug: "alpha", event_time: iso(A_START) },
        },
        { container: true },
      ).status,
    ).toBe(200);
    const item = Object.values(s.queue)[0]!;
    item.state = "leased";
    item.lease_id = "l-1";
    item.lease_until = A_START + 31 * MIN;
    item.deferred_since = A_START;
    // a defer at minute 30, through the DO's own rule function
    const r = defer(s, ctx(A_START + 30 * MIN), "l-1", "code_drift");
    expect(r.body).toMatchObject({ state: "failed" });
    expect(s.alerts.map((a) => a.kind)).toEqual(["code_drift_timeout"]);
  });
});

describe("#1067: a prod commit given up is watched on develop for 24 hours", () => {
  it("lands later: the next prod claim finds it, tells once, queues a rebuild", async () => {
    seedWorld();
    gh.faults.push({ method: "PATCH", path: PATCH_DEVELOP, status: 502 });
    await runProdPublish(deps(), input());
    const v1 = prodVersions()[0]!;
    const X1 = v1.publisher_commit!;
    clock += YOUNG_MS + MIN;
    expect(await runProdPublish(deps(), input())).toMatchObject({ ok: true });
    expect(state().ledger[X1]?.state).toBe("not_on_ref");
    // X1 shows up on develop after all (a late update), under a merge.
    const merged = gh.seedCommit([develop()!, X1], {});
    gh.refs.set("heads/develop", merged);
    clock += 60 * MIN;
    await runProdPublish(deps(), input({ request_id: "req-2" }));
    const landed = alerts("prod_abandoned_commit_landed");
    expect(landed).toHaveLength(1);
    expect(landed[0]!.detail).toContain(X1);
    expect(state().ledger[X1]?.state).toBe("on_ref");
    expect(
      Object.values(state().queue).some((i) => i.channel === "prod" && i.kind === "rebuild"),
    ).toBe(true);
    clock += 60 * MIN;
    await runProdPublish(deps(), input({ request_id: "req-3" }));
    expect(alerts("prod_abandoned_commit_landed")).toHaveLength(1);
  });

  it("the claim hands a settled prod commit out for 24 hours only; shadow never", () => {
    const s = emptyPublisherState();
    const t0 = A_START;
    for (const channel of ["prod", "shadow"] as const) {
      const vid = channel === "prod" ? "v-20261228T020000Z-00000a" : "v-20261228T020000Z-00000b";
      const sha = channel === "prod" ? "a".repeat(40) : "b".repeat(40);
      s.versions[vid] = {
        version_id: vid,
        channel,
        kind: "publish",
        state: "abandoned",
        request_id: "req-x",
      } as unknown as VersionRow;
      s.ledger[sha] = {
        commit_sha: sha,
        seq: 1,
        parent_shas: ["c".repeat(40)],
        version_id: vid,
        ref: channel === "prod" ? "refs/heads/develop" : "refs/heads/cf/shadow",
        kind: "publish",
        state: "not_on_ref",
        request_id: "req-x",
        created_at: t0,
      };
    }
    expect(unresolvedCommits(s, "prod", t0 + WATCH_MS - 1)).toEqual(["a".repeat(40)]);
    expect(unresolvedCommits(s, "prod", t0 + WATCH_MS)).toEqual([]);
    expect(unresolvedCommits(s, "prod")).toEqual([]);
    expect(unresolvedCommits(s, "shadow", t0 + MIN)).toEqual([]);
  });
});

describe("#1067: the driver's answer says where the request stands", () => {
  it("published by the repair: not ok (this run did nothing), and not a failure either", async () => {
    seedWorld();
    gh.faults.push({ method: "PATCH", path: PATCH_DEVELOP, status: 502, apply: true });
    await runProdPublish(deps(), input());
    const drove = await driveProdPublish(deps(), input(), { sleep: alarmSleep });
    expect(drove).toMatchObject({
      ok: false,
      error: "already_published",
      driver: "ended",
      request: "published",
    });
  });

  it("flipped / refused / closed / gave up", async () => {
    seedWorld();
    const sleep = async (ms: number) => {
      clock += ms;
    };
    const closed = deps({ channels: STAGE3_CHANNELS });
    expect(await driveProdPublish(closed, input(), { sleep })).toMatchObject({
      request: "not_recorded",
    });
    expect(await driveProdPublish(deps(), input(), { sleep })).toMatchObject({
      ok: true,
      request: "published",
    });
    seedWorld({ form: "release", aggregatesMatch: false });
    expect(await driveProdPublish(deps(), input({ request_id: "req-9" }), { sleep })).toMatchObject(
      { item_outcome: "failed", request: "failed" },
    );
    await publisher("enqueue_container" as never, {
      kind: "publish",
      channel: "shadow",
      request_id: "shadow-run-other",
      payload: { slug: "beta", event_time: iso(clock) },
    });
    await publisher("claim" as never, {});
    expect(
      await driveProdPublish(deps(), input({ request_id: "req-8" }), { sleep, maxRuns: 2 }),
    ).toMatchObject({ driver: "gave_up", request: "open" });
  });
});

// ---------------------------------------------------------------- #1067, before prod opens

// The #1068 review's lows (design 57 §19.7.9). No new export of src is
// imported, so this block also runs against the source before it.
const TOKEN_MINT = /\/access_tokens$/;
const HOUR = 60 * MIN;
const prodItem = () => Object.values(state().queue).find((i) => i.channel === "prod")!;
const noSleep = async (ms: number) => {
  clock += ms;
};

/** develop moved to X, the DO never heard: X's version stays committing, its lease runs out. */
async function leaveCommitting(): Promise<string> {
  crashAt = "ref_updated";
  await runProdPublish(deps(), input()).catch(() => undefined);
  revive();
  clock += 16 * MIN;
  expect(prodVersions()[0]?.state).toBe("committing");
  return develop()!;
}

/** The daily check as the Cron runs it: the problems it hands to the watchdog. */
const daily = () =>
  runPublisherDailyCheck(APP_ENV, { fetch: gh.fetch, nowMs: clock, publisher, log: () => {} });
const LANDED = (sha: string) => `publisher-daily:abandoned_commit_on_ref:${sha}:-`;
const FAILED = (rid: string) => `publisher-daily:prod_request_failed:-:${rid}`;
const UNRESOLVED = (sha: string) => `publisher-daily:prod_commit_unresolved:${sha}:-`;
const ack = (key: string) =>
  publisher("ack_daily_findings" as never, { keys: [key], reason: "looked at develop" });

/** The watchdog's own decision, day after day: how often the issue names `key` as new. */
function watchdogIssue() {
  let st: WatchdogState = parseState(null);
  const told: string[] = [];
  return {
    told,
    day(problems: Awaited<ReturnType<typeof daily>>) {
      const before = new Set(st.alerted_fingerprint.split("\n"));
      const d = decideAlert(problems, st, new Date(clock));
      if (d.action === "problem" && d.reason === "new")
        told.push(...d.notify.map((x) => x.key).filter((k) => !before.has(k)));
      if (d.action !== "none")
        st = {
          ...st,
          alerted_fingerprint: fingerprint(problems),
          alerted_at: new Date(clock).toISOString(),
        };
      return d.action;
    },
  };
}

describe("#1067 before prod: an error never fails a request whose version may be on develop", () => {
  it("the token mint fails three times while X is in flight: waits, no attempt used, no job_failed; then X is published", async () => {
    seedWorld();
    const X = await leaveCommitting();
    gh.faults.push({ method: "POST", path: TOKEN_MINT, status: 500, times: 3 });
    for (let i = 0; i < 3; i += 1) {
      expect(await runProdPublish(deps(), input()), `run ${i}`).toMatchObject({
        ok: false,
        stage: "job",
        error: "prod_version_in_flight",
        item_outcome: "deferred",
      });
      clock += MIN;
    }
    expect(prodItem().state).toBe("pending");
    failedAlerts();
    const drove = await driveProdPublish(deps(), input(), { sleep: alarmSleep });
    expect(drove).toMatchObject({ error: "already_published", request: "published" });
    expect(develop()).toBe(X);
    expect(refWrites()).toHaveLength(1);
    failedAlerts();
  });

  it("a mint GitHub refuses for good (401) waits too; without a version in flight it still fails once", async () => {
    seedWorld();
    await leaveCommitting();
    gh.faults.push({ method: "POST", path: TOKEN_MINT, status: 401 });
    expect(await runProdPublish(deps(), input())).toMatchObject({ item_outcome: "deferred" });
    failedAlerts();
    gh.faults.push({ method: "POST", path: TOKEN_MINT, status: 401 });
    expect(await runProdPublish(deps(), input({ request_id: "req-2" }))).toMatchObject({
      error: "github_401",
      item_outcome: "failed",
    });
    expect(alerts("job_failed")).toHaveLength(1);
  });

  for (const [name, lost] of [
    ["is lost", null],
    ["is a 503", 503],
  ] as const) {
    it(`develop moved and the DO's ref_updated answer ${name}: the job waits, the next look publishes X`, async () => {
      seedWorld();
      const inner = deps().publisher;
      const out = await runProdPublish(
        deps({
          publisher: async (op, body) => {
            if (op !== "ref_updated") return inner(op, body);
            if (lost === null) throw new Error("lost");
            return Response.json({ ok: false, error: "storage_poisoned" }, { status: lost });
          },
        }),
        input(),
      );
      expect(out).toMatchObject({
        ok: false,
        stage: "job",
        error: "prod_version_in_flight",
        item_outcome: "deferred",
      });
      const X = develop()!;
      expect(X).not.toBe(T);
      const drove = await driveProdPublish(deps(), input(), { sleep: alarmSleep });
      expect(drove).toMatchObject({ request: "published" });
      expect(develop()).toBe(X);
      expect(refWrites()).toHaveLength(1);
      failedAlerts();
    });
  }

  it("five runs that die while X is in flight: the item stays pending (no attempts exhausted), then X is published", async () => {
    seedWorld();
    const X = await leaveCommitting();
    for (let i = 0; i < 5; i += 1) {
      crashAt = "ref_observed";
      await runProdPublish(deps(), input()).catch(() => undefined);
      revive();
      expect(prodItem().state, `run ${i}`).toBe("leased");
      clock += 16 * MIN;
      await pub.alarm();
      expect(prodItem().state, `run ${i}`).toBe("pending");
      expect(prodItem().attempts, `run ${i}`).toBe(0);
    }
    expect(state().requests["req-1"]?.status).not.toBe("failed");
    failedAlerts();
    const drove = await driveProdPublish(deps(), input(), { sleep: alarmSleep });
    expect(drove).toMatchObject({ request: "published" });
    expect(develop()).toBe(X);
    failedAlerts();
  });

  it("once the look settled X as not on develop, a later error of the same run is an attempt again", async () => {
    seedWorld();
    gh.faults.push({ method: "PATCH", path: PATCH_DEVELOP, status: 502 });
    await runProdPublish(deps(), input());
    clock += YOUNG_MS + MIN;
    // GitHub goes down right after the look
    const settled = deps().publisher;
    const out = await runProdPublish(
      deps({
        publisher: async (op, body) => {
          const res = await settled(op, body);
          if (op === "ref_observed")
            gh.faults.push({ method: "GET", path: /./, status: 500, times: 50 });
          return res;
        },
      }),
      input(),
    );
    gh.faults.length = 0;
    expect(prodVersions()[0]?.state).toBe("abandoned");
    expect(out).toMatchObject({ ok: false, item_outcome: "retry" });
  });

  it("without a version in flight three dead runs still end the request, with one job_failed", async () => {
    seedWorld();
    for (let i = 0; i < 3; i += 1) {
      crashAt = "extend";
      await runProdPublish(deps(), input()).catch(() => undefined);
      revive();
      clock += 15 * MIN;
      await pub.alarm();
    }
    expect(prodItem().state).toBe("failed");
    expect(alerts("job_failed")).toHaveLength(1);
  });
});

// #1073 + #1067: the job gives `commitVersionWith` two hooks at the same moment. `between`
// marks the version as maybe on develop; then `beforeRefUpdate` may still refuse the update.
describe("#1073/#1067: the look before the develop update and the wait after it, together", () => {
  const READ_DEVELOP = /\/git\/ref\/heads\/develop$/;

  it("the look refuses: nothing was sent, so the version is given up and the item ends (not a wait)", async () => {
    seedWorld();
    const steps: string[] = [];
    const refused = await runProdPublish(
      deps({
        between: (step) => {
          steps.push(step);
          if (step === "prepared")
            gh.refs.set("heads/develop", gh.seedCommit([T], { [ALPHA]: lineage(9, 9) }));
        },
      }),
      input(),
    );
    expect(steps).toContain("prepared");
    expect(refused).toMatchObject({
      ok: false,
      stage: "job",
      error: "theme_not_new",
      item_outcome: "failed",
    });
    expect(refWrites()).toEqual([]);
    expect(prodVersions().map((v) => v.state)).toEqual(["abandoned"]);
    expect(alerts("job_failed")).toHaveLength(1);
  });

  it("the look passes, develop moves and the ref_updated answer is lost: a wait, then X is published once", async () => {
    seedWorld();
    let prepared = -1;
    const inner = deps().publisher;
    const lost = await runProdPublish(
      deps({
        between: (step) => {
          if (step === "prepared") prepared = gh.requests.length;
        },
        publisher: async (op, body) => {
          if (op === "ref_updated") throw new Error("lost");
          return inner(op, body);
        },
      }),
      input(),
    );
    expect(lost).toMatchObject({
      ok: false,
      stage: "job",
      error: "prod_version_in_flight",
      item_outcome: "deferred",
    });
    // The look ran after `prepared` and before the one update.
    const after = gh.requests.slice(prepared);
    const look = after.findIndex((r) => r.method === "GET" && READ_DEVELOP.test(r.path));
    const patch = after.findIndex((r) => r.method === "PATCH");
    expect(look).toBeGreaterThanOrEqual(0);
    expect(patch).toBeGreaterThan(look);
    const X = develop()!;
    expect(X).not.toBe(T);
    const drove = await driveProdPublish(deps(), input(), {
      sleep: alarmSleep,
    });
    expect(drove).toMatchObject({ request: "published" });
    expect(develop()).toBe(X);
    expect(refWrites()).toHaveLength(1);
    failedAlerts();
  });

  it("the look refuses and the DO's abandon answer is lost: a wait, no update, and the next runs end it", async () => {
    seedWorld();
    const land = () => gh.refs.set("heads/develop", gh.seedCommit([T], { [ALPHA]: lineage(9, 9) }));
    const inner = deps().publisher;
    const out = await runProdPublish(
      deps({
        between: (step) => {
          if (step === "prepared") land();
        },
        publisher: async (op, body) => {
          if (op === "abandon") throw new Error("lost");
          return inner(op, body);
        },
      }),
      input(),
    );
    expect(out).toMatchObject({ error: "prod_version_in_flight", item_outcome: "deferred" });
    clock += YOUNG_MS + MIN;
    expect(await runProdPublish(deps(), input())).toMatchObject({
      ok: false,
      error: "theme_not_new",
      item_outcome: "failed",
    });
    expect(refWrites()).toEqual([]);
    expect(alerts("job_failed")).toHaveLength(1);
  });
});

describe("#1151: the copy into the prod bucket", () => {
  it("large objects one at a time, small ones side by side", async () => {
    const big = (c: string) => `"${c.repeat(1_000_001)}"\n`;
    seedWorld({
      more: { [theme("g1")]: big("a"), [theme("g2")]: big("b"), [theme("g3")]: big("c") },
    });
    const held = { big: 0, small: 0 };
    const most = { big: 0, small: 0 };
    const get = async (key: string) => {
      const o = await shadowBucket.get(key);
      const size = o!.size > 1_000_000 ? "big" : "small";
      held[size] += 1;
      most[size] = Math.max(most[size], held[size]);
      await new Promise((resolve) => setTimeout(resolve, 2));
      held[size] -= 1;
      return o;
    };
    // Only the copy is watched: it starts after the commit is made.
    let copying = false;
    const bucket = {
      get: (key: string) => (copying ? get(key) : shadowBucket.get(key)),
      head: (key: string) => shadowBucket.head(key),
      put: () => Promise.reject(new Error("read only")),
    } as unknown as ReleaseBucket;
    const watched = {
      get: (key: string) => prodBucket.get(key),
      head: (key: string) => {
        copying = true;
        return prodBucket.head(key);
      },
      put: (key: string, v: string, o?: { onlyIf?: Headers }) => prodBucket.put(key, v, o),
    } as unknown as ReleaseBucket;
    expect(await runProdPublish(deps({ bucket, prodBucket: watched }), input())).toMatchObject({
      ok: true,
    });
    expect(most.big).toBe(1);
    expect(most.small).toBeGreaterThan(1);
    expect(most.small).toBeLessThanOrEqual(6);
  });
});

describe("#1067 before prod: a prod event reaches the watchdog issue once", () => {
  /** X1 was given up (a lost develop update) and req-1 published X2 instead. */
  async function givenUp(): Promise<string> {
    seedWorld();
    await daily(); // the first run sets the anchor
    gh.faults.push({ method: "PATCH", path: PATCH_DEVELOP, status: 502 });
    await runProdPublish(deps(), input());
    const X1 = prodVersions()[0]!.publisher_commit!;
    clock += YOUNG_MS + MIN;
    expect(await runProdPublish(deps(), input())).toMatchObject({ ok: true });
    expect(state().ledger[X1]?.state).toBe("not_on_ref");
    return X1;
  }
  const land = (sha: string) =>
    gh.refs.set("heads/develop", gh.seedCommit([develop()!, sha], {}, { base: develop()! }));

  it("a late landing a claim finds first: one finding, named once, never again after the ack", async () => {
    const X1 = await givenUp();
    const issue = watchdogIssue();
    land(X1);
    clock += HOUR;
    await runProdPublish(deps(), input({ request_id: "req-2" }));
    const [told] = alerts("prod_abandoned_commit_landed");
    expect(told!.detail).toContain("needs a rebuild");
    expect(told!.detail).not.toContain("a rebuild is queued");
    const problems = await daily();
    // req-2 itself ended failed (V's proof was used): its own finding, #1072 review.
    expect(problems.map((x) => x.key)).toEqual([LANDED(X1), FAILED("req-2")]);
    expect(problems[0]!.message).toContain("作り直しが要る");
    expect(issue.day(problems)).toBe("problem");
    clock += 24 * HOUR;
    expect(issue.day(await daily())).toBe("none");
    expect((await ack(LANDED(X1))).status).toBe(200);
    clock += 24 * HOUR;
    await runProdPublish(deps(), input({ request_id: "req-3" }));
    issue.day(await daily());
    expect(issue.told.filter((k) => k === LANDED(X1))).toHaveLength(1);
    expect(alerts("prod_abandoned_commit_landed")).toHaveLength(1);
  });

  it("the daily check finds it first: a later claim adds no second finding, also after the ack", async () => {
    const X1 = await givenUp();
    const issue = watchdogIssue();
    land(X1);
    clock += HOUR;
    issue.day(await daily());
    expect(issue.told).toEqual([LANDED(X1)]);
    expect((await ack(LANDED(X1))).status).toBe(200);
    clock += HOUR;
    await runProdPublish(deps(), input({ request_id: "req-2" }));
    expect(state().ledger[X1]?.state).toBe("on_ref"); // the claim did look
    expect(Object.keys(state().daily_findings)).not.toContain(LANDED(X1));
    expect(alerts("prod_abandoned_commit_landed")).toEqual([]);
    clock += 24 * HOUR;
    issue.day(await daily());
    expect(issue.told.filter((k) => k === LANDED(X1))).toHaveLength(1);
  });

  it("a commit nobody settles: told every 6 hours in the DO, once in the issue; the ack is not undone by a repeat", async () => {
    seedWorld();
    await daily();
    const X = await leaveCommitting();
    const issue = watchdogIssue();
    clock += PROD_REQUEST_STRAND_MS;
    await pub.alarm();
    expect(alerts("prod_commit_unresolved")).toHaveLength(1);
    clock += 6 * HOUR - MIN;
    await pub.alarm();
    expect(alerts("prod_commit_unresolved")).toHaveLength(1);
    clock += MIN;
    await pub.alarm();
    expect(alerts("prod_commit_unresolved")).toHaveLength(2);
    expect(issue.day(await daily())).toBe("problem");
    expect(issue.told).toEqual([UNRESOLVED(X)]);
    for (let i = 0; i < 4; i += 1) {
      clock += 6 * HOUR;
      await pub.alarm();
    }
    expect(alerts("prod_commit_unresolved")).toHaveLength(6);
    expect(issue.day(await daily())).toBe("none");
    expect((await ack(UNRESOLVED(X))).status).toBe(200);
    clock += 6 * HOUR;
    await pub.alarm();
    expect(alerts("prod_commit_unresolved")).toHaveLength(7);
    expect(Object.keys(state().daily_findings)).not.toContain(UNRESOLVED(X));
    clock += 24 * HOUR;
    issue.day(await daily());
    expect(issue.told.filter((k) => k === UNRESOLVED(X))).toHaveLength(1);
  });

  it("shadow: a landing after the give-up and a stuck commit open no finding and add no field", () => {
    const s = emptyPublisherState();
    const vid = "v-20261228T020000Z-00000b";
    const sha = "b".repeat(40);
    s.versions[vid] = {
      version_id: vid,
      channel: "shadow",
      kind: "publish",
      state: "abandoned",
      request_id: "shadow-run-x",
    } as unknown as VersionRow;
    s.ledger[sha] = {
      commit_sha: sha,
      seq: 1,
      parent_shas: ["c".repeat(40), "d".repeat(40)],
      version_id: vid,
      ref: "refs/heads/cf/shadow",
      kind: "publish",
      state: "created",
      request_id: "shadow-run-x",
      created_at: A_START,
    };
    s.queue["q-1"] = {
      item_id: "q-1",
      kind: "publish",
      channel: "shadow",
      state: "leased",
      lease_id: "l-1",
      lease_until: A_START + 15 * MIN,
    } as never;
    const ctx: RuleContext = { now: A_START, newId: () => "0123456789abcdef", channels: OPEN };
    const row = structuredClone(s.ledger[sha]!);
    refObserved(s, ctx, "l-1", { channel: "shadow", commits: { [sha]: false } });
    expect(s.ledger[sha]).toEqual({ ...row, state: "not_on_ref" });
    refObserved(s, ctx, "l-1", { channel: "shadow", commits: { [sha]: true } });
    expect(s.ledger[sha]).toEqual({ ...row, state: "on_ref" });
    expect(Object.keys(s.versions[vid]!)).not.toContain("landed_alerted_at");
    const version = structuredClone(s.versions[vid]);
    const finding = { key: LANDED(sha), kind: "abandoned_commit_on_ref", sha, path: null };
    const r = recordDailyCheck(s, ctx, {
      expected_tips: null,
      tips: { develop: "e".repeat(40), shadow: null },
      findings: [{ ...finding, message: "m" }],
    });
    expect(r.status).toBe(200);
    expect(Object.keys(s.daily_findings)).toEqual([LANDED(sha)]);
    expect(s.versions[vid]).toEqual(version);
    s.daily_findings = {};
    s.versions[vid]!.state = "committing";
    s.versions[vid]!.created_at = A_START;
    tick(s, { ...ctx, now: A_START + 7 * HOUR });
    expect(s.daily_findings).toEqual({});
    expect(s.alerts.filter((a) => a.kind.startsWith("prod_"))).toEqual([]);
  });
});

describe("#1067 before prod: the landing watch counts from the give-up", () => {
  it("first looked at 30 hours after its ledger row: given up then, and handed out for 24 hours more", async () => {
    seedWorld();
    gh.faults.push({ method: "PATCH", path: PATCH_DEVELOP, status: 502 });
    await runProdPublish(deps(), input());
    const X1 = prodVersions()[0]!.publisher_commit!;
    clock += 30 * HOUR;
    await runProdPublish(deps(), input());
    expect(state().ledger[X1]?.state).toBe("not_on_ref");
    const at = clock;
    expect(unresolvedCommits(state(), "prod", at + WATCH_MS - 1)).toEqual([X1]);
    expect(unresolvedCommits(state(), "prod", at + WATCH_MS)).toEqual([]);
  });
});

describe("#1067 before prod: the driver names the end it saw", () => {
  /** The DO, answering `op` with a 503 on the given calls (1-based) without doing it. */
  const flaky = (name: string, calls: number[]): PublisherBackend => {
    let n = 0;
    return async (op, body) => {
      if (op === name) {
        n += 1;
        if (calls.includes(n))
          return Response.json({ ok: false, error: "storage_poisoned" }, { status: 503 });
      }
      return publisher(op, body);
    };
  };

  it("an enqueue 5xx on the first or a later run is asked again, and the request is published", async () => {
    seedWorld();
    const key = `shadow/shadow-1/${V_RUN}/manifest.json`;
    const late = shadowBucket.data.get(key)!;
    shadowBucket.data.delete(key);
    let slept = 0;
    const drove = await driveProdPublish(
      deps({ publisher: flaky("enqueue_container", [1, 3]) }),
      input(),
      {
        sleep: async (ms) => {
          slept += 1;
          if (slept === 3) shadowBucket.data.set(key, late);
          await alarmSleep(ms);
        },
      },
    );
    expect(drove).toMatchObject({ ok: true, runs: 4, request: "published" });
    noFailureAlerts();
  });

  it("a claim 5xx is asked again too", async () => {
    seedWorld();
    const drove = await driveProdPublish(
      deps({ publisher: flaky("claim_request", [1]) }),
      input(),
      { sleep: alarmSleep },
    );
    expect(drove).toMatchObject({ ok: true, runs: 2, request: "published" });
  });

  it("giving up on an enqueue 5xx: `open` once an earlier run was recorded, `unknown` when none was", async () => {
    seedWorld();
    shadowBucket.data.delete(`shadow/shadow-1/${V_RUN}/manifest.json`);
    const later = await driveProdPublish(
      deps({ publisher: flaky("enqueue_container", [2]) }),
      input(),
      { sleep: noSleep, maxRuns: 2 },
    );
    expect(later).toMatchObject({ stage: "enqueue", driver: "gave_up", request: "open" });
    const never = await driveProdPublish(
      deps({ publisher: flaky("enqueue_container", [1]) }),
      input({ request_id: "req-2" }),
      { sleep: noSleep, maxRuns: 1 },
    );
    expect(never).toMatchObject({ stage: "enqueue", driver: "gave_up", request: "unknown" });
    expect(state().requests["req-2"]).toBeUndefined();
  });

  it("a wait that ended the request (30 minutes) is `failed`, not `deferred`", async () => {
    seedWorld();
    const drove = await driveProdPublish(
      deps({
        publisher: async (op, body) => {
          const res = await publisher(op, body);
          if (op !== "claim_request") return res;
          // as if a rollback hold arrived with the claim, 30 minutes into the waits
          const b = (await res.json()) as { item: { item_id: string } };
          const k = [...storage.data.keys()].find((x) => x.endsWith(b.item.item_id))!;
          const row = storage.data.get(k) as Record<string, unknown>;
          storage.data.set(k, { ...row, deferred_since: clock - 30 * MIN });
          newDo();
          return Response.json({ ...b, holds: [{ slug: "*" }] });
        },
      }),
      input(),
      { sleep: noSleep, maxRuns: 1 },
    );
    expect(alerts("code_drift_timeout")).toHaveLength(1);
    expect(drove).toMatchObject({
      error: "rollback_hold",
      item_outcome: "failed",
      driver: "ended",
      request: "failed",
    });
  });

  it("the third hand-back ended the request: `failed`, not `retry`", async () => {
    seedWorld();
    shadowBucket.data.delete(`shadow/shadow-1/${V_RUN}/manifest.json`);
    const drove = await driveProdPublish(deps(), input(), { sleep: noSleep });
    expect(drove).toMatchObject({
      runs: 3,
      item_outcome: "failed",
      driver: "ended",
      request: "failed",
    });
    expect(alerts("job_failed")).toHaveLength(1);
  });

  for (const [name, lost] of [
    ["lost", null],
    ["a 503", 503],
  ] as const) {
    it(`flipped, but the answer to \`done\` is ${name}: \`published\`, with no failure alert`, async () => {
      seedWorld();
      const drove = await driveProdPublish(
        deps({
          publisher: async (op, body) => {
            if (op !== "done") return publisher(op, body);
            if (lost === null) throw new Error("lost");
            return Response.json({ ok: false, error: "storage_poisoned" }, { status: lost });
          },
        }),
        input(),
        { sleep: noSleep, maxRuns: 1 },
      );
      expect(drove).toMatchObject({ ok: false, driver: "gave_up", request: "published" });
      expect(state().requests["req-1"]?.status).toBe("published");
      noFailureAlerts();
    });
  }
});

// The #1072 review (design 57 §19.7.10): the lows to close before prod opens.
describe("#1067 before the drill: a published request is never told as failed", () => {
  const closed = () => {
    expect([prodItem().state, prodItem().outcome]).toEqual(["done", "published"]);
    expect(state().requests["req-1"]?.status).toBe("published");
    expect(Object.keys(state().daily_findings)).toEqual([]);
    noFailureAlerts();
  };

  it("L1: two real hand-backs, the third run flips and its `done` is lost: published", async () => {
    seedWorld();
    const key = `shadow/shadow-1/${V_RUN}/manifest.json`;
    const kept = shadowBucket.data.get(key)!;
    shadowBucket.data.delete(key);
    for (let i = 0; i < 2; i += 1)
      expect(await runProdPublish(deps(), input())).toMatchObject({ item_outcome: "retry" });
    shadowBucket.data.set(key, kept);
    crashAt = "done";
    expect(await runProdPublish(deps(), input())).toMatchObject({ error: "done_no_answer" });
    revive();
    expect(prodItem().attempts).toBe(3);
    clock += 16 * MIN;
    await pub.alarm();
    closed();
  });

  it("L1: flipped, but the answer to `flip` is a 503: closed as published, not handed back", async () => {
    seedWorld();
    const out = await driveProdPublish(
      deps({
        publisher: async (op, body) => {
          const res = await publisher(op, body);
          return op === "flip" ? Response.json({ ok: false }, { status: 503 }) : res;
        },
      }),
      input(),
      { sleep: noSleep },
    );
    expect(out).toMatchObject({
      ok: false,
      item_outcome: "published",
      runs: 1,
      driver: "ended",
      request: "published",
    });
    closed();
  });

  it("L1: the repair publishes X while a run waits, 31 minutes into the waits: no code_drift_timeout", async () => {
    seedWorld();
    await leaveCommitting();
    expect(await runProdPublish(deps(), input())).toMatchObject({ item_outcome: "deferred" });
    clock += 31 * MIN;
    const out = await runProdPublish(
      deps({
        publisher: async (op, body) => {
          const res = await publisher(op, body);
          if (op === "claim_request") await pub.alarm();
          return res;
        },
      }),
      input(),
    );
    expect(out).toMatchObject({
      ok: false,
      error: "prod_version_in_flight",
      item_outcome: "published",
    });
    closed();
  });

  it("L2: a wait names what really went wrong, in the answer and on the DO's row", async () => {
    seedWorld();
    await leaveCommitting();
    const vid = prodVersions()[0]!.version_id;
    for (const [fault, code] of [
      [{ method: "POST", path: TOKEN_MINT, status: 401 }, "github_401"],
      [{ method: "GET", path: DEVELOP_REF_READ, status: 502 }, "github_502"],
    ] as const) {
      gh.faults.push({ ...fault });
      expect(await runProdPublish(deps(), input()), code).toMatchObject({
        error: "prod_version_in_flight",
        detail: `${vid} (${code})`,
        item_outcome: "deferred",
      });
      expect(prodItem().outcome).toBe(`deferred: prod_version_in_flight (${code})`);
      clock += 2 * MIN;
    }
    // Nothing went wrong: the plain wait, as before.
    expect(await runProdPublish(deps(), input())).toMatchObject({ detail: vid });
    expect(prodItem().outcome).toBe("deferred: prod_version_in_flight");
  });

  it("L2: a refused `ref_updated` names its answer too", async () => {
    seedWorld();
    const out = await runProdPublish(
      deps({
        publisher: async (op, body) =>
          op === "ref_updated"
            ? Response.json({ ok: false, error: "storage_error" }, { status: 500 })
            : publisher(op, body),
      }),
      input(),
    );
    expect(out).toMatchObject({ error: "prod_version_in_flight", item_outcome: "deferred" });
    expect((out as { detail: string }).detail).toMatch(/ \([a-z_]*storage_error\)$/);
  });
});

describe("#1067 before the drill: what must reach the issue does, once", () => {
  const SUPERSEDED = (sha: string) => `publisher-daily:prod_commit_superseded:${sha}:-`;

  it("a refused request: one finding through the daily check, named once, not after the ack", async () => {
    seedWorld({ form: "release", aggregatesMatch: false });
    await daily();
    const issue = watchdogIssue();
    expect(await runProdPublish(deps(), input())).toMatchObject({ item_outcome: "failed" });
    await runProdPublish(deps(), input()); // request_already_failed: nothing more to tell
    clock += HOUR;
    const problems = await daily();
    expect(problems.map((x) => x.key)).toEqual([FAILED("req-1")]);
    expect(issue.day(problems)).toBe("problem");
    expect(issue.told).toEqual([FAILED("req-1")]);
    expect((await ack(FAILED("req-1"))).status).toBe(200);
    clock += 24 * HOUR;
    await runProdPublish(deps(), input());
    issue.day(await daily());
    expect(issue.told.filter((k) => k === FAILED("req-1"))).toHaveLength(1);
  });

  it("X landed, the repair refuses it: told at once, then the request's own end once", async () => {
    seedWorld();
    await daily();
    const X = await leaveCommitting();
    expect(await runProdPublish(deps(), input())).toMatchObject({ item_outcome: "deferred" });
    for (const k of [...prodBucket.data.keys()])
      if (k.startsWith("releases/prod/")) prodBucket.data.delete(k);
    clock += 6 * MIN;
    await pub.alarm();
    expect(prodVersions()[0]?.state).toBe("superseded");
    expect(alerts("prod_commit_superseded")).toHaveLength(1);
    const told = state().daily_findings[SUPERSEDED(X)]!;
    expect(told.message).toMatch(/条件 .*4/);
    expect(told.message).not.toContain("releases/");
    // Forward: the same request again ends it (never as published, never silent).
    expect(await runProdPublish(deps(), input())).toMatchObject({
      ok: false,
      item_outcome: "failed",
    });
    expect(develop()).toBe(X);
    expect(refWrites()).toHaveLength(1);
    expect((await daily()).map((x) => x.key)).toEqual([SUPERSEDED(X), FAILED("req-1")]);
    await ack(SUPERSEDED(X));
    clock += 24 * HOUR;
    await pub.alarm();
    expect(Object.keys(state().daily_findings)).not.toContain(SUPERSEDED(X));
    expect(alerts("prod_commit_superseded")).toHaveLength(1);
  });
});
