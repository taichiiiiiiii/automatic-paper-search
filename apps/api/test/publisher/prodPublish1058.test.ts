// #1058 (design 57 §19.7.5): the stage-4 prod publish job end to end, with
// prod still closed. V's DO-written release in a fake private shadow bucket,
// the REAL Publisher DO (in-memory storage) reading a fake prod bucket, the
// fake GitHub with a contents: write App token.
//
// The prod channel is opened ONLY by test-only injection: the DO's
// `channels` dep and the job's `channels` dep. Production code passes
// neither (prodClosed1054.test.ts pins that nothing in src reaches the job;
// the first describe below pins the defaults).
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
import { createInstallationToken } from "../../src/publisher/github-app.js";
import {
  assertProdWrite,
  ProdClosedError,
  ProdCommitClient,
  ProdRefGuardError,
} from "../../src/publisher/prod-commit.js";
import { type ProdPublishDeps, runProdPublish } from "../../src/publisher/prod-publish.js";
import {
  GATE_IDS,
  GATE_VERDICT_SCHEMA,
  PROD_REQUEST_STRAND_MS,
  type PublisherState,
} from "../../src/publisher/rules.js";
import type { ReleaseBucket } from "../../src/publisher/shadow-build.js";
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
    [SERVED_EXACT_PATHS[0]!]: '{"themes":["alpha","beta"]}\n',
    [SERVED_EXACT_PATHS[1]!]: '{"generated_at":"2026-12-27T00:00:00Z"}\n',
    [SERVED_EXACT_PATHS[2]!]: '{"rows":[]}\n',
    [ALPHA]: opts.alphaModeAtT ? { mode: opts.alphaModeAtT, content: vAlpha } : lineage(2, 1),
    [theme("beta")]: lineage(5, 5),
  };
  T = gh.seedCommit([], tFiles as never, { date: iso(A_START - 10 * MIN) });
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

describe("#1058: closed by today's constants (production defaults)", () => {
  it("the job without the test-only channels answers prod_channel_closed and touches nothing", async () => {
    seedWorld();
    expect(STAGE3_CHANNELS).toEqual(["shadow"]);
    const before = gh.requests.length;
    const { channels: _open, ...closed } = deps();
    const out = await runProdPublish(closed, input());
    expect(out).toMatchObject({ ok: false, stage: "closed", error: "prod_channel_closed" });
    expect(ops).toEqual([]);
    expect(gh.requests.length).toBe(before);
    expect(prodBucket.puts).toEqual([]);
    expect(shadowBucket.puts).toEqual([]);
    expect(state().queue).toEqual({});
  });

  it("with the job opened but the DO at its default, the DO refuses the prod item", async () => {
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

  it("the mode counts: T's theme file with V's bytes but mode 100755 is a change of the theme", async () => {
    seedWorld({ alphaModeAtT: "100755" });
    const out = await runProdPublish(deps(), input());
    expect(out).toMatchObject({ ok: true, themes: ["alpha"] });
    if (!out.ok) throw new Error("unreachable");
    expect(out.changed).toContain(ALPHA);
    const flat = gh.flat(gh.commits.get(out.commit_sha)!.tree);
    expect(flat.get(ALPHA)?.mode).toBe("100644");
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
