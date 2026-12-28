// design 57 §5.1・§5.6・§12 PR8c (7) (#961, stage 3 PR8e-3a): the theme-build
// shadow job end to end — a gated pipeline run's release in a fake private
// bucket, the REAL Publisher DO (in-memory storage) reading that bucket
// through its RELEASES_BUCKET env binding, the fake GitHub with a
// contents: write App token. cf/shadow is the only ref ever written.
//
// Paths are built from SERVED_REPO_PREFIX (this test reads no repo file, so
// it stays out of the gate's data-only test selection, G8).
import { createHash, generateKeyPairSync } from "node:crypto";
import {
  SERVED_EXACT_PATHS,
  SERVED_REPO_PREFIX,
  servedFilesDigestText,
} from "@paperpilot/core/served-paths";
import { beforeEach, describe, expect, it } from "vitest";
import { fromRows, Publisher, type PublisherBackend } from "../../src/durable/publisher-object.js";
import { PUBLISHER_REPO, publisherAppConfig } from "../../src/publisher/app-config.js";
import { loadIngestRunRelease } from "../../src/publisher/ingest-verdict.js";
import { runRollbackRun } from "../../src/publisher/rollback-run.js";
import {
  aggregateTrustProblem,
  GATE_IDS,
  GATE_VERDICT_SCHEMA,
  type PublisherState,
} from "../../src/publisher/rules.js";
import {
  MAX_FILES,
  type ReleaseBucket,
  runShadowBuild,
  type ShadowBuildDeps,
} from "../../src/publisher/shadow-build.js";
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
const BETA_FEED = `${SERVED_REPO_PREFIX}themes/beta/feed.xml`;
const CONF = `${SERVED_REPO_PREFIX}cvpr-2026/lineage.json`;
const SLOT = "shadow-0";
const RUN = "fa-run-1";
const PIPE_VID = "v-20261226T000000Z-abc123";
const PIPE_KEY = `releases/shadow/20261226T000000Z-${PIPE_VID}.json`;
const EVENT = "2026-12-26T00:00:00Z";

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const gitBlob = (s: string) =>
  createHash("sha1")
    .update(`blob ${Buffer.byteLength(s, "utf8")}\0`)
    .update(s, "utf8")
    .digest("hex");

/** A fake private R2 bucket: get / head / put with create-only `onlyIf`. */
class FakeBucket implements ReleaseBucket {
  data = new Map<string, Uint8Array>();
  puts: string[] = [];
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
    this.puts.push(key);
    this.set(key, value);
    return { key };
  }
  text(key: string): string | null {
    const b = this.data.get(key);
    return b ? new TextDecoder().decode(b) : null;
  }
}

let gh: FakeGitHub;
let bucket: FakeBucket;
let storage: ReturnType<typeof memoryState>;
let pub: Publisher;
let publisher: PublisherBackend;
let clock: number;
let c0: string;
let T: string;
/** The gated tree's served files (T + the candidate + rebuilt aggregates). */
let gated: Map<string, string>;
let gateTree: string;

const state = (): PublisherState => fromRows(new Map(storage.data));
const repoWrites = () =>
  gh.requests.filter((r) => r.method !== "GET" && r.path.startsWith("/repos/"));
const refWrites = () => repoWrites().filter((r) => /\/git\/refs/.test(r.path));
const shadowTip = () => gh.refs.get("heads/cf/shadow");

function deps(over: Partial<ShadowBuildDeps> = {}): ShadowBuildDeps {
  return {
    publisher,
    bucket,
    config: publisherAppConfig(APP_ENV)!,
    fetch: gh.fetch,
    now: () => clock,
    sleep: async () => {},
    ...over,
  };
}

const input = (over: Record<string, unknown> = {}) => ({
  slot: SLOT,
  run_id: RUN,
  manifest_key: PIPE_KEY,
  ...over,
});

/** The git tree id X gets: T's tree with `files` applied (what the gate's `tree` is). */
function treeWith(tip: string, files: Map<string, string>): string {
  const flat = gh.flat(gh.commits.get(tip)!.tree);
  for (const [p, c] of files) flat.set(p, { mode: "100644", sha: gh.putBlob(c) });
  return gh.build(flat);
}

/** Writes the pipeline run's release (objects, manifest, gate.json) for `tip` + `files`. */
function writeRunRelease(
  tip: string,
  files: Map<string, string>,
  opts: { verdict?: Record<string, unknown>; manifest?: Record<string, unknown> } = {},
) {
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
  const id = `shadow-run-${RUN}`;
  bucket.set(
    PIPE_KEY,
    JSON.stringify({
      schema: "paperpilot-release-v1",
      channel: "shadow",
      version_id: PIPE_VID,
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
      as_of: EVENT,
      as_of_inputs: { event_time: EVENT, tip_as_of: null },
      files: entries,
      removed: [],
      gates: GATE_IDS.map((g) => ({ id: g, result: "passed", ms: 0 })),
      held_themes: [],
      created_at: EVENT,
      // #947: the pipeline DO's record of the Container's startup report.
      int8_kernel: "x64-vnni",
      ...opts.manifest,
    }),
  );
  bucket.set(
    `shadow/${SLOT}/${RUN}/gate.json`,
    JSON.stringify({
      schema: GATE_VERDICT_SCHEMA,
      mode: "publish",
      verdict: "pass",
      tip,
      base: tip,
      tree: treeWith(tip, files),
      files_sha256: sha256(servedFilesDigestText(bySha)),
      gates: GATE_IDS.map((g) => ({ id: g, status: "passed" })),
      findings: [],
      ...opts.verdict,
    }),
  );
}

beforeEach(() => {
  clock = Date.UTC(2026, 11, 26, 1, 0, 0);
  gh = new FakeGitHub({ owner: PUBLISHER_REPO.owner, repo: PUBLISHER_REPO.repo });
  gh.appLogin = BOT;
  const base: Record<string, string> = {
    "apps/web/app/page.tsx": "page",
    "data/config/gate.json": "{}",
    [ALPHA]: '{"theme":"alpha"}\n',
    [CONF]: '{"conf":1}\n',
  };
  for (const p of SERVED_EXACT_PATHS) base[p] = `{"agg":"${p}","n":1}\n`;
  c0 = gh.seedCommit([], base);
  T = gh.seedCommit([c0], { "README.md": "readme" });
  gh.refs.set("heads/develop", T);
  bucket = new FakeBucket();
  storage = memoryState();
  // The real DO, its manifest reader built from the env binding (#961).
  pub = new Publisher(
    storage.state,
    { RELEASES_BUCKET: bucket },
    {
      now: () => clock,
      channels: ["shadow"],
    },
  );
  publisher = (op, body) =>
    pub.fetch(
      new Request(`https://publisher.internal/${op}`, {
        method: op === "state" ? "GET" : "POST",
        headers: { "content-type": "application/json" },
        ...(op === "state" ? {} : { body: JSON.stringify(body) }),
      }),
    );
  gated = new Map();
  for (const p of [ALPHA, ...SERVED_EXACT_PATHS]) gated.set(p, gh.fileAt(T, p)!);
  gated.set(BETA, '{"theme":"beta"}\n');
  gated.set(BETA_FEED, "<feed/>\n");
  gated.set(SERVED_EXACT_PATHS[0]!, '{"agg":"manifest","n":2}\n');
  gateTree = treeWith(T, gated);
  writeRunRelease(T, gated);
});

describe("runShadowBuild: a gated run's release → Publisher DO → cf/shadow", () => {
  it("commits only the changed served files on [T^1, T], the tree is the verdict's, the version flips", async () => {
    const out = await runShadowBuild(deps(), input());
    expect(out).toMatchObject({ ok: true, state: "flipped", reapplies: 0, themes: ["beta"] });
    if (!out.ok) return;
    expect(out.changed.sort()).toEqual([BETA_FEED, BETA, SERVED_EXACT_PATHS[0]!].sort());
    // The commit: cf/shadow created, parents [T^1, T], tree = the gated tree, by the App.
    const x = gh.commits.get(out.commit_sha!)!;
    expect(shadowTip()).toBe(out.commit_sha);
    expect(x.parents).toEqual([c0, T]);
    expect(x.tree).toBe(gateTree);
    expect(x.login).toBe(BOT);
    expect(x.message).toBe(`data(publisher): publish beta (${out.version_id})`);
    // Only the changed files were sent (base_tree = T's tree).
    const treePost = repoWrites().find((r) => r.path.endsWith("/git/trees"))!;
    expect((treePost.body as { tree: { path: string }[] }).tree.map((i) => i.path).sort()).toEqual(
      out.changed.sort(),
    );
    // develop untouched; the only ref write is cf/shadow.
    expect(gh.refs.get("heads/develop")).toBe(T);
    expect(refWrites().map((r) => (r.body as { ref?: string }).ref ?? r.path)).toEqual([
      "refs/heads/cf/shadow",
    ]);
    // The DO: flipped shadow version, ledger on_ref, request published, item done.
    const s = state();
    const v = s.versions[out.version_id!]!;
    expect(v).toMatchObject({ state: "flipped", channel: "shadow", kind: "publish", base_tip: T });
    expect(v.publisher_commit).toBe(out.commit_sha);
    expect(s.pointer.shadow).toMatchObject({ version_id: out.version_id });
    expect(s.ledger[out.commit_sha!]).toMatchObject({
      state: "on_ref",
      ref: "refs/heads/cf/shadow",
    });
    expect(s.requests[`shadow-run-${RUN}`]!.status).toBe("published");
    expect(Object.values(s.queue).map((i) => i.state)).toEqual(["done"]);
    expect(s.cursor.shadow).toBe(T);
    // The Publisher's manifest: its own key, data_commit = X, read by the DO (prepare_commit passed).
    const key = bucket.puts.find((k) => k.includes(out.version_id!))!;
    const m = JSON.parse(bucket.text(key)!);
    expect(m).toMatchObject({
      version_id: out.version_id,
      data_commit: out.commit_sha,
      publisher_commit: out.commit_sha,
      build_epoch: 0,
      channel: "shadow",
      base_tip: T,
    });
    expect(v.manifest_key).toBe(key);
    // The pipeline's manifest is never overwritten.
    expect(bucket.puts).toEqual([key]);
    // One contents: write token, revoked afterwards.
    const grants = gh.requests.filter((r) => r.path.endsWith("/access_tokens"));
    expect(grants).toHaveLength(1);
    expect(grants[0]!.body).toEqual({
      repositories: [PUBLISHER_REPO.repo],
      permissions: { contents: "write" },
    });
    expect([...gh.tokens.values()].every((t) => t.revoked)).toBe(true);
  });

  it("§12 PR8c (7)(a): a T that develop cannot reach is refused before any write (no cf/shadow, no DO version)", async () => {
    // A side commit (e.g. a PR branch) with the same served bytes as T.
    const side = gh.seedCommit([c0], { "apps/web/app/page.tsx": "evil" });
    writeRunRelease(side, gated);
    const out = await runShadowBuild(deps(), input());
    expect(out).toMatchObject({
      ok: false,
      stage: "job",
      error: "tip_not_on_develop",
      item_outcome: "failed",
    });
    expect(repoWrites()).toHaveLength(0);
    expect(shadowTip()).toBeUndefined();
    const s = state();
    expect(Object.keys(s.versions)).toHaveLength(0);
    expect(s.requests[`shadow-run-${RUN}`]!.status).toBe("failed");
    expect([...gh.tokens.values()].every((t) => t.revoked)).toBe(true);
  });

  it("an older T that develop has moved past is accepted (ancestor of develop)", async () => {
    const later = gh.seedCommit([T], { "README.md": "later" });
    gh.refs.set("heads/develop", later);
    const out = await runShadowBuild(deps(), input());
    expect(out).toMatchObject({ ok: true, state: "flipped" });
    if (out.ok) expect(gh.commits.get(out.commit_sha!)!.parents).toEqual([c0, T]);
    expect(gh.refs.get("heads/develop")).toBe(later);
  });

  it("an existing cf/shadow: parents [cf/shadow tip, T], a fast-forward PATCH with force: false", async () => {
    const s0 = gh.seedCommit([c0], { "data/state/seen_ids.json": "[1]" }, { login: BOT });
    gh.refs.set("heads/cf/shadow", s0);
    const out = await runShadowBuild(deps(), input());
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(gh.commits.get(out.commit_sha!)!.parents).toEqual([s0, T]);
    const w = refWrites();
    expect(w.map((r) => [r.method, r.path, (r.body as { force?: unknown }).force])).toEqual([
      [
        "PATCH",
        `/repos/${PUBLISHER_REPO.owner}/${PUBLISHER_REPO.repo}/git/refs/heads/cf/shadow`,
        false,
      ],
    ]);
  });

  it("the verdict must bind the release: files digest, tip, passed gates — else nothing is queued or written", async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ files_sha256: "0".repeat(64) }, "verdict_files_mismatch"],
      [{ tip: c0 }, "verdict_tip_mismatch"],
      [{ verdict: "fail" }, "verdict_not_passed"],
      [
        { gates: GATE_IDS.map((g) => ({ id: g, status: g === "G8" ? "failed" : "passed" })) },
        "verdict_not_passed",
      ],
      [{ mode: "ingest" }, "verdict_invalid"],
      [{ tree: null }, "verdict_not_passed"],
    ];
    for (const [verdict, error] of cases) {
      writeRunRelease(T, gated, { verdict });
      const out = await runShadowBuild(deps(), input());
      expect(out, error).toMatchObject({ ok: false, stage: "release", error });
    }
    expect(gh.requests).toHaveLength(0);
    expect(Object.keys(state().queue)).toHaveLength(0);
  });

  it("#947: a theme build's release from a non-x64-vnni Container (or none recorded) is refused before anything is queued or written", async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ int8_kernel: "x64-maddubs" }, "int8_kernel_not_vnni"],
      [{ int8_kernel: "unknown" }, "int8_kernel_unknown"],
      // a release written before #947 (no field) is never committed now
      [{ int8_kernel: undefined }, "int8_kernel_unrecorded"],
      [{ int8_kernel: "avx512_vnni" }, "int8_kernel_invalid"],
      [{ int8_kernel: ["x64-vnni"] }, "int8_kernel_invalid"],
    ];
    for (const [manifest, error] of cases) {
      writeRunRelease(T, gated, { manifest });
      const out = await runShadowBuild(deps(), input());
      expect(out, JSON.stringify(manifest)).toMatchObject({ ok: false, stage: "release", error });
      expect(gh.requests, error).toHaveLength(0);
      expect(Object.keys(state().queue), error).toHaveLength(0);
      expect(shadowTip()).toBeUndefined();
    }
    // the same release from an x64-vnni Container goes through
    writeRunRelease(T, gated, { manifest: { int8_kernel: "x64-vnni" } });
    expect(await runShadowBuild(deps(), input())).toMatchObject({ ok: true, state: "flipped" });
  });

  it("#947: an item queued before the field existed, claimed later, ends failed (not stuck)", async () => {
    // The old run's release: a pre-#947 manifest (no int8_kernel) under its own key.
    writeRunRelease(T, gated, { manifest: { int8_kernel: undefined } });
    const oldVid = "v-20261226T000000Z-0dd947";
    const oldKey = `releases/shadow/20261226T000000Z-${oldVid}.json`;
    const m = JSON.parse(bucket.text(PIPE_KEY)!) as Record<string, unknown>;
    bucket.set(
      oldKey,
      JSON.stringify({
        ...m,
        version_id: oldVid,
        queue_item_id: "shadow-run-old-run",
        request_id: "shadow-run-old-run",
      }),
    );
    bucket.set(`shadow/${SLOT}/old-run/gate.json`, bucket.text(`shadow/${SLOT}/${RUN}/gate.json`)!);
    await publisher("enqueue_container", {
      kind: "publish",
      channel: "shadow",
      request_id: "shadow-run-old-run",
      payload: { slot: SLOT, run_id: "old-run", manifest_key: oldKey, event_time: EVENT },
    });
    // Ours is from an x64-vnni Container: it is queued, but the older item is claimed first.
    writeRunRelease(T, gated);
    const out = await runShadowBuild(deps(), input());
    expect(out).toMatchObject({
      ok: false,
      stage: "job",
      error: "int8_kernel_unrecorded",
      item_outcome: "failed",
      request_id: "shadow-run-old-run",
    });
    const old = Object.values(state().queue).find((q) => q.request_id === "shadow-run-old-run")!;
    expect(old.state).toBe("failed");
    expect(shadowTip()).toBeUndefined();
    expect(repoWrites()).toHaveLength(0);
    // ours is still pending and goes through on the next call
    expect(await runShadowBuild(deps(), input())).toMatchObject({ ok: true, state: "flipped" });
  });

  it("the manifest must be this run's pipeline shadow form", async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ request_id: "shadow-run-other" }, "manifest_invalid"],
      [{ data_commit: c0 }, "manifest_invalid"],
      [{ publisher_commit: T }, "manifest_invalid"],
      [{ removed: [ALPHA] }, "manifest_invalid"],
      [{ kind: "ingest" }, "manifest_invalid"],
      [{ channel: "prod" }, "manifest_invalid"],
      [{ version_id: "v-20261226T000000Z-ffffff" }, "manifest_invalid"],
    ];
    for (const [manifest, error] of cases) {
      writeRunRelease(T, gated, { manifest });
      const out = await runShadowBuild(deps(), input());
      expect(out, JSON.stringify(manifest)).toMatchObject({ ok: false, stage: "release", error });
    }
    for (const bad of [
      input({ slot: "shadow-9" }),
      input({ run_id: "../x" }),
      input({ manifest_key: "releases/prod/20261226T000000Z-v-20261226T000000Z-abc123.json" }),
      { ...input(), extra: 1 },
    ]) {
      expect((await runShadowBuild(deps(), bad)).ok).toBe(false);
    }
    expect(gh.requests).toHaveLength(0);
    expect(Object.keys(state().queue)).toHaveLength(0);
  });

  it("an object whose bytes are not its name is refused before any GitHub write", async () => {
    const s = sha256(gated.get(BETA)!);
    bucket.set(`objects/sha256/${s}`, '{"theme":"tampered"}\n');
    const out = await runShadowBuild(deps(), input());
    expect(out).toMatchObject({
      ok: false,
      stage: "job",
      error: "object_mismatch",
      item_outcome: "failed",
    });
    expect(repoWrites()).toHaveLength(0);
  });

  it("a release that drops one of T's served files (a deletion) is refused", async () => {
    const less = new Map(gated);
    less.delete(ALPHA);
    writeRunRelease(T, less);
    const out = await runShadowBuild(deps(), input());
    expect(out).toMatchObject({ ok: false, error: "release_drops_file" });
    expect(repoWrites()).toHaveLength(0);
  });

  it("a verdict tree that is not the committed tree: the DO refuses the ledger row, cf/shadow is never written", async () => {
    writeRunRelease(T, gated, { verdict: { tree: "d".repeat(40) } });
    const out = await runShadowBuild(deps(), input());
    expect(out).toMatchObject({
      ok: false,
      stage: "job",
      error: "gate_tree_mismatch",
      item_outcome: "failed",
    });
    expect(refWrites()).toHaveLength(0);
    expect(shadowTip()).toBeUndefined();
    expect(Object.values(state().versions).map((v) => v.state)).toEqual(["abandoned"]);
  });

  it("a truncated tree listing is refused (never a partial diff)", async () => {
    gh.truncateTrees = true;
    const out = await runShadowBuild(deps(), input());
    expect(out).toMatchObject({ ok: false, error: "tree_truncated" });
    expect(repoWrites()).toHaveLength(0);
  });

  it("the same run again: already published, nothing new written", async () => {
    expect((await runShadowBuild(deps(), input())).ok).toBe(true);
    const n = repoWrites().length;
    const again = await runShadowBuild(deps(), input());
    expect(again).toMatchObject({ ok: true, state: "already_published" });
    expect(repoWrites()).toHaveLength(n);
  });

  it("a GitHub 5xx on the commit gives the item back (retry), no ref write", async () => {
    gh.faults.push({ method: "POST", path: /\/git\/commits$/, status: 502 });
    const out = await runShadowBuild(deps(), input());
    expect(out).toMatchObject({
      ok: false,
      stage: "job",
      error: "github_502",
      item_outcome: "retry",
    });
    expect(refWrites()).toHaveLength(0);
    const item = Object.values(state().queue)[0]!;
    expect(item.state).toBe("pending");
    // The retry succeeds from the queue.
    clock += 60_000;
    const out2 = await runShadowBuild(deps(), input());
    expect(out2).toMatchObject({ ok: true, state: "flipped" });
  });

  it("the App JWT's time is the clock read right before the token request (#952 note 4)", async () => {
    const reads: number[] = [];
    let t = clock;
    let readsAtMint = -1;
    let jwt = "";
    const out = await runShadowBuild(
      deps({
        now: () => {
          t += 10 * 60_000; // every read is 10 minutes later
          reads.push(t);
          return t;
        },
        fetch: async (url, init) => {
          if (String(url).endsWith("/access_tokens")) {
            readsAtMint = reads.length;
            jwt = new Headers(init?.headers).get("authorization")!.slice("Bearer ".length);
          }
          return gh.fetch(url, init);
        },
      }),
      input(),
    );
    expect(out.ok).toBe(true);
    const iat = JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString()).iat;
    expect(readsAtMint).toBeGreaterThan(0);
    expect(iat).toBe(Math.floor(reads[readsAtMint - 1]! / 1000) - 60);
  });
});

describe("POST /api/publisher-jobs/shadow-build", () => {
  const handler = () =>
    createPublisherJobsHandler({
      publisher: () => publisher,
      fetch: gh.fetch,
      now: () => clock,
      sleep: async () => {},
    });
  const env = (over: Record<string, unknown> = {}) =>
    ({ ...APP_ENV, PUBLISHER_TOKEN: "tok", RELEASES_BUCKET: bucket, ...over }) as unknown as Env;
  const req = (body: unknown, auth = "Bearer tok", method = "POST") =>
    new Request("https://api.test/api/publisher-jobs/shadow-build", {
      method,
      headers: { authorization: auth, "content-type": "application/json" },
      ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
    });

  it("off, unknown job or GET: the plain 404; no DO, no GitHub", async () => {
    for (const flag of [undefined, "", "0", "true"]) {
      const r = await handler()(req(input()), env({ PUBLISHER_ENABLED: flag }), "shadow-build");
      expect(r.status).toBe(404);
    }
    expect((await handler()(req(input()), env(), "nope")).status).toBe(404);
    // #964: the ingest job does not take PUBLISHER_TOKEN (its own token; none configured here).
    expect((await handler()(req(input()), env(), "ingest")).status).toBe(503);
    expect((await handler()(req(null, "Bearer tok", "GET"), env(), "shadow-build")).status).toBe(
      404,
    );
    expect(gh.requests).toHaveLength(0);
    expect(storage.data.size).toBe(0);
  });

  it("fails closed: no token 503, bad bearer 401, no bucket 503, App settings missing 503 (names only)", async () => {
    const h = handler();
    expect(
      (await h(req(input()), env({ PUBLISHER_TOKEN: undefined }), "shadow-build")).status,
    ).toBe(503);
    expect((await h(req(input(), "Bearer nope"), env(), "shadow-build")).status).toBe(401);
    expect((await h(req(input(), ""), env(), "shadow-build")).status).toBe(401);
    const nb = await h(req(input()), env({ RELEASES_BUCKET: undefined }), "shadow-build");
    expect(nb.status).toBe(503);
    expect(await nb.json()).toMatchObject({ error: "releases_unbound" });
    const nk = await h(req(input()), env({ GITHUB_APP_PRIVATE_KEY: undefined }), "shadow-build");
    expect(nk.status).toBe(503);
    const body = await nk.text();
    expect(body).toContain("GITHUB_APP_PRIVATE_KEY");
    expect(body).not.toContain("BEGIN");
    expect(gh.requests).toHaveLength(0);
  });

  it("#997 3: an oversized gate.json is refused by its size, before the body is read", async () => {
    const gateKey = `shadow/${SLOT}/${RUN}/gate.json`;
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
    gh.requests.length = 0;
    const r = await handler()(req(input()), env(), "shadow-build");
    expect(await r.json()).toMatchObject({ ok: false, error: "too_large" });
    expect(read).toBe(false);
    expect(repoWrites()).toEqual([]);
  });

  it("#992 Opus FAIL: a replay run's release is refused (409 replay_release) before any GitHub write or DO row", async () => {
    const PROMOTED = "a".repeat(40);
    const PTREE = "b".repeat(40);
    const gateKey = `shadow/${SLOT}/${RUN}/gate.json`;
    const manifest = bucket.text(PIPE_KEY)!;
    const gate = bucket.text(gateKey)!;
    const cases: Record<string, () => void> = {
      "marker on the manifest": () =>
        bucket.set(
          PIPE_KEY,
          JSON.stringify({
            ...JSON.parse(manifest),
            replay: { promoted: PROMOTED, promoted_tree: PTREE },
          }),
        ),
      "marker on gate.json": () =>
        bucket.set(gateKey, gate, { replay_promoted: PROMOTED, replay_promoted_tree: PTREE }),
      "half a marker on gate.json": () => bucket.set(gateKey, gate, { replay_promoted: PROMOTED }),
      "an empty replay key in the manifest": () =>
        bucket.set(PIPE_KEY, JSON.stringify({ ...JSON.parse(manifest), replay: null })),
    };
    for (const [name, mark] of Object.entries(cases)) {
      bucket.set(PIPE_KEY, manifest);
      bucket.set(gateKey, gate);
      bucket.meta.delete(gateKey);
      mark();
      gh.requests.length = 0;
      const r = await handler()(req(input()), env(), "shadow-build");
      expect(r.status, name).toBe(409);
      expect(await r.json(), name).toMatchObject({ ok: false, error: "replay_release" });
      expect(repoWrites(), name).toEqual([]);
      expect(storage.data.size, name).toBe(0);
    }
    // the unmarked release still builds
    bucket.set(PIPE_KEY, manifest);
    bucket.set(gateKey, gate);
    bucket.meta.delete(gateKey);
    expect((await handler()(req(input()), env(), "shadow-build")).status).toBe(200);
  });

  it("#1044 review: a verify run's release is 409 verify_release on all four jobs, before any GitHub write or DO row", async () => {
    const gateKey = `shadow/${SLOT}/${RUN}/gate.json`;
    const gate = bucket.text(gateKey)!;
    const verify = {
      run: "theme-a-1044",
      slot: "shadow-0",
      manifest_key: `releases/shadow/20261226T000000Z-${PIPE_VID}.json`,
      manifest_sha256: "a".repeat(64),
      tree: "b".repeat(40),
      files_sha256: "c".repeat(64),
      features: {},
      shadow_only: [],
      aggregates_match: true,
    };
    const meta = {
      verify_run: verify.run,
      verify_slot: verify.slot,
      verify_manifest: verify.manifest_key,
      verify_manifest_sha256: verify.manifest_sha256,
      verify_shadow_only: "[]",
    };
    // V as the pipeline DO writes it: `verify` on the manifest, the marker on gate.json
    writeRunRelease(T, gated, { manifest: { verify } });
    bucket.set(gateKey, gate, meta);
    const post = (job: string, body: unknown) => handler()(req(body), env(), job);
    const base = { slot: SLOT, run_id: RUN, manifest_key: PIPE_KEY };
    const bodies: Record<string, unknown> = {
      "shadow-build": base,
      "ingest-verdict": base,
      "replay-verdict": { ...base, promoted: "a".repeat(40) },
      "rollback-run": { channel: "shadow", rollback_id: "r-1044", ...base },
    };
    for (const [job, body] of Object.entries(bodies)) {
      gh.requests.length = 0;
      const r = await post(job, body);
      expect(r.status, job).toBe(409);
      expect(await r.json(), job).toMatchObject({
        ok: false,
        stage: "release",
        error: "verify_release",
      });
      expect(repoWrites(), job).toEqual([]);
      // replay-verdict only counts a gap (a counter, never a row); the rest write nothing
      if (job !== "replay-verdict") expect(storage.data.size, job).toBe(0);
    }
    // the loaders themselves (a rollback's input is the ingest loader's)
    await expect(loadIngestRunRelease(bucket, base as never)).rejects.toMatchObject({
      code: "verify_release",
    });
    const rb = await runRollbackRun(
      {
        publisher,
        bucket,
        config: publisherAppConfig(APP_ENV)!,
        fetch: gh.fetch,
        now: () => clock,
      },
      { channel: "shadow", rollback_id: "r-1044", ...base },
    );
    expect(rb).toMatchObject({ ok: false, stage: "release", error: "verify_release" });
    // the same release without the marker is not refused for it
    writeRunRelease(T, gated);
    bucket.meta.delete(gateKey);
    expect((await post("shadow-build", base)).status).toBe(200);
  });

  it("a bad body is 400; a good one runs the job (200) and answers its outcome", async () => {
    const h = handler();
    expect((await h(req({ slot: SLOT }), env(), "shadow-build")).status).toBe(400);
    const r = await h(req(input()), env(), "shadow-build");
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ ok: true, state: "flipped", themes: ["beta"] });
    expect(gh.refs.get("heads/develop")).toBe(T);
  });
});

describe("#963 follow-ups of the theme-build shadow", () => {
  it("6: every outcome names its request (input error null; release refusal, success, retry the run's)", async () => {
    const bad = await runShadowBuild(deps(), { ...input(), extra: 1 });
    expect(bad).toMatchObject({ ok: false, stage: "input", request_id: null });
    writeRunRelease(T, gated, { verdict: { tip: c0 } });
    const refused = await runShadowBuild(deps(), input());
    expect(refused).toMatchObject({ stage: "release", request_id: `shadow-run-${RUN}` });
    writeRunRelease(T, gated);
    gh.faults.push({ method: "POST", path: /\/git\/commits$/, status: 502 });
    const retry = await runShadowBuild(deps(), input());
    expect(retry).toMatchObject({ item_outcome: "retry", request_id: `shadow-run-${RUN}` });
    clock += 60_000;
    const done = await runShadowBuild(deps(), input());
    expect(done).toMatchObject({ ok: true, state: "flipped", request_id: `shadow-run-${RUN}` });
    const again = await runShadowBuild(deps(), input());
    expect(again).toMatchObject({ state: "already_published", request_id: `shadow-run-${RUN}` });
  });

  it("6: an older pending item claimed first: the answer names THAT item's request", async () => {
    // An older item of another run is pending (its release is gone: it fails), then ours is enqueued.
    await publisher("enqueue_container", {
      kind: "publish",
      channel: "shadow",
      request_id: "shadow-run-old-run",
      payload: { slot: SLOT, run_id: "old-run", manifest_key: PIPE_KEY, event_time: EVENT },
    });
    clock += 1000;
    const out = await runShadowBuild(deps(), input());
    expect(out).toMatchObject({ ok: false, request_id: "shadow-run-old-run" });
  });

  it("5: the same run id but another slot / manifest key: the item's release is loaded again", async () => {
    // A pending item for the same run id on the OTHER slot whose verdict is missing there.
    await publisher("enqueue_container", {
      kind: "publish",
      channel: "shadow",
      request_id: `shadow-run-${RUN}`,
      payload: { slot: "shadow-1", run_id: RUN, manifest_key: PIPE_KEY, event_time: EVENT },
    });
    const out = await runShadowBuild(deps(), input());
    // Before #963 5 the slot-0 release was reused and the slot-1 item was committed with it.
    expect(out).toMatchObject({
      ok: false,
      stage: "job",
      error: "verdict_missing",
      item_outcome: "failed",
    });
    expect(shadowTip()).toBeUndefined();
    expect(repoWrites()).toHaveLength(0);
  });

  it("7: a release over MAX_FILES is refused early (release_too_large), nothing queued or read from GitHub", async () => {
    const big = new Map(gated);
    for (let i = 0; i < MAX_FILES; i += 1)
      big.set(`${SERVED_REPO_PREFIX}themes/t${i}/feed.xml`, `<f${i}/>\n`);
    writeRunRelease(T, big);
    const out = await runShadowBuild(deps(), input());
    expect(out).toMatchObject({ ok: false, stage: "release", error: "release_too_large" });
    expect(gh.requests).toHaveLength(0);
    expect(Object.keys(state().queue)).toHaveLength(0);
    expect(MAX_FILES).toBe(256);
  });
});

describe("#963 1: the stage-4 tripwire in register_version", () => {
  const gate = (tip: string) => ({
    schema: GATE_VERDICT_SCHEMA,
    mode: "publish",
    verdict: "pass",
    tip,
    tree: "e".repeat(40),
    files_sha256: "f".repeat(64),
    gates: GATE_IDS.map((g) => ({ id: g, status: "passed" })),
  });
  const twoChannels = () => {
    const st = memoryState();
    const p = new Publisher(st.state, {}, { now: () => clock, channels: ["shadow", "prod"] });
    return (op: string, body: unknown) =>
      p.fetch(
        new Request(`https://publisher.internal/${op}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
  };
  /**
   * #986: a Container job is enqueued marked (`enqueue_container`) and registered through
   * `register_version_internal` with the Worker's proofs (cursor unset here: null).
   */
  async function registerOn(
    channel: "prod" | "shadow",
    requestId: string,
    payload: Record<string, unknown>,
    extra: Record<string, unknown> = {},
    how: { container: boolean } = { container: true },
  ) {
    const call = twoChannels();
    const e = await call(how.container ? "enqueue_container" : "enqueue", {
      kind: "publish",
      channel,
      request_id: requestId,
      payload,
    });
    expect(e.status).toBe(200);
    const c = (await (await call("claim", {})).json()) as Record<string, unknown>;
    // #963 3 (D-57-23): a prod job always registers through the internal op with its proofs.
    const internal = how.container || channel === "prod";
    const r = await call(internal ? "register_version_internal" : "register_version", {
      lease_id: c.lease_id,
      version_id: "v-20261226T010000Z-aaaaaa",
      base_tip: T,
      will_commit: true,
      themes: ["beta"],
      gate: gate(T),
      ...(internal ? { cursor_from: null } : {}),
      // empty DO state: no prod pointer version yet (pointer_base null)
      ...(channel === "prod" && !how.container
        ? { prod_freshness: { pointer_base: null, develop_tip: T, behind_by: 0, behind_ms: 0 } }
        : {}),
      ...extra,
    });
    return { status: r.status, body: (await r.json()) as Record<string, unknown> };
  }

  it("a Container verdict job on prod is refused (409), without a version row", async () => {
    // #1054: the tripwire constant is gone; the provenance rule refuses below.
    // #973 6: even with every aggregate GitHub's own bytes, the tripwire still refuses.
    const verified = { aggregates_unverified: [] };
    const byRequest = await registerOn(
      "prod",
      `shadow-run-${RUN}`,
      { event_time: EVENT },
      verified,
    );
    expect(byRequest).toMatchObject({
      status: 409,
      body: { error: "container_verdict_unprotected" },
    });
    const byPayload = await registerOn(
      "prod",
      "req-1",
      { manifest_key: PIPE_KEY, event_time: EVENT },
      verified,
    );
    expect(byPayload.body.error).toBe("container_verdict_unprotected");
    // #986 1: a marked job with neither a `shadow-run-` id nor a `manifest_key` (stage 4's
    // Workflow may name its jobs anyhow). Before #986 the heuristic missed it: 200 on prod.
    const unnamed = await registerOn("prod", "stage4-r1", { event_time: EVENT }, verified);
    expect(unnamed).toMatchObject({
      status: 409,
      body: { error: "container_verdict_unprotected" },
    });
  });

  it("#973 6 (D-57-21): a Container aggregate that is not GitHub's bytes is refused off shadow, before the tripwire", async () => {
    // The lying aggregate: the release's _quality.json differs from T's blob.
    const lying = await registerOn(
      "prod",
      `shadow-run-${RUN}`,
      { event_time: EVENT },
      { aggregates_unverified: [SERVED_EXACT_PATHS[1]!] },
    );
    expect(lying).toMatchObject({ status: 409, body: { error: "aggregate_unverified" } });
    // No report at all = not verified (#986 5: the internal op needs the report: 400).
    const silent = await registerOn("prod", "req-1", { manifest_key: PIPE_KEY, event_time: EVENT });
    expect(silent).toMatchObject({
      status: 400,
      body: { error: "aggregates_unverified_required" },
    });
    // A path that is not an aggregate is a bad report (400), never a pass.
    const bad = await registerOn(
      "prod",
      `shadow-run-${RUN}`,
      { event_time: EVENT },
      { aggregates_unverified: [`${SERVED_REPO_PREFIX}themes/beta/lineage.json`] },
    );
    expect(bad).toMatchObject({ status: 400, body: { error: "bad_aggregates_unverified" } });
  });

  it("#973 6: aggregateTrustProblem holds whatever the tripwire says, and never refuses shadow", () => {
    const run = { request_id: `shadow-run-${RUN}`, payload: {} };
    const agg = [SERVED_EXACT_PATHS[2]!];
    expect(aggregateTrustProblem(run, "prod", agg)).toBe("aggregate_unverified");
    expect(aggregateTrustProblem(run, "prod", undefined)).toBe("aggregate_trust_required");
    expect(aggregateTrustProblem(run, "prod", [])).toBeNull();
    expect(aggregateTrustProblem(run, "shadow", agg)).toBeNull();
    // Not a Container verdict job: out of scope (no change for other producers).
    expect(aggregateTrustProblem({ request_id: "req-2", payload: {} }, "prod", agg)).toBeNull();
  });

  it("#973 6: on shadow the unverified aggregates are recorded on the version row (not refused)", async () => {
    const st = memoryState();
    const p = new Publisher(st.state, {}, { now: () => clock, channels: ["shadow", "prod"] });
    const call = (op: string, body: unknown) =>
      p.fetch(
        new Request(`https://publisher.internal/${op}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
    await call("enqueue_container", {
      kind: "publish",
      channel: "shadow",
      request_id: `shadow-run-${RUN}`,
      payload: { event_time: EVENT },
    });
    const c = (await (await call("claim", {})).json()) as Record<string, unknown>;
    const r = await call("register_version_internal", {
      lease_id: c.lease_id,
      version_id: "v-20261226T010000Z-aaaaaa",
      base_tip: T,
      will_commit: true,
      themes: ["beta"],
      gate: gate(T),
      cursor_from: null,
      aggregates_unverified: [SERVED_EXACT_PATHS[1]!, SERVED_EXACT_PATHS[1]!],
    });
    expect(r.status).toBe(200);
    const v = fromRows(new Map(st.data)).versions["v-20261226T010000Z-aaaaaa"]!;
    expect(v.aggregates_unverified).toEqual([SERVED_EXACT_PATHS[1]]);
  });

  it("the same job on shadow, and a non-Container job on prod, register as before", async () => {
    expect(
      (
        await registerOn(
          "shadow",
          `shadow-run-${RUN}`,
          { event_time: EVENT },
          {
            aggregates_unverified: [],
          },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await registerOn(
          "prod",
          "req-2",
          { event_time: EVENT, run_id: "123" },
          {},
          {
            container: false,
          },
        )
      ).status,
    ).toBe(200);
  });
});

describe("#973 5/6: the theme-build shadow keeps the cursor forward and records Container aggregates", () => {
  /** The DO with its shadow cursor at `cursor` (as a flip or unchanged left it). */
  function withCursor(cursor: string) {
    storage.data.set("cursor:shadow", cursor);
    pub = new Publisher(
      storage.state,
      { RELEASES_BUCKET: bucket },
      { now: () => clock, channels: ["shadow"] },
    );
  }

  it("counterexample: a run gated on T while the cursor is already past it is refused (cursor_regress), nothing written", async () => {
    const later = gh.seedCommit([T], { "README.md": "later" });
    gh.refs.set("heads/develop", later);
    withCursor(later);
    const out = await runShadowBuild(deps(), input());
    expect(out).toMatchObject({ ok: false, stage: "job", error: "cursor_regress" });
    expect(refWrites()).toEqual([]);
    expect(repoWrites().filter((r) => !r.path.endsWith("/access_tokens"))).toEqual([]);
    expect(shadowTip()).toBeUndefined();
    const s = state();
    expect(s.cursor.shadow).toBe(later);
    expect(Object.keys(s.versions)).toEqual([]);
  });

  it("a cursor beside T (not on T's history) is refused the same way", async () => {
    const beside = gh.seedCommit([c0], { "README.md": "beside" });
    withCursor(beside);
    const out = await runShadowBuild(deps(), input());
    expect(out).toMatchObject({ ok: false, error: "cursor_regress" });
    expect(state().cursor.shadow).toBe(beside);
  });

  it("a cursor behind T moves forward to T; the version records its proof and its Container aggregates", async () => {
    withCursor(c0);
    const out = await runShadowBuild(deps(), input());
    expect(out).toMatchObject({ ok: true, state: "flipped" });
    if (!out.ok) return;
    // The release rebuilt themes-manifest.json (not T's blob): the Container's word only.
    expect(out.aggregates_unverified).toEqual([SERVED_EXACT_PATHS[0]]);
    const s = state();
    expect(s.cursor.shadow).toBe(T);
    expect(s.versions[out.version_id!]).toMatchObject({
      cursor_from: c0,
      aggregates_unverified: [SERVED_EXACT_PATHS[0]],
    });
  });

  it("an aggregate the release claims unchanged is committed as GitHub's T bytes and counts as verified", async () => {
    // Only the theme changes; every aggregate is T's own blob.
    const only = new Map(gated);
    only.set(SERVED_EXACT_PATHS[0]!, gh.fileAt(T, SERVED_EXACT_PATHS[0]!)!);
    writeRunRelease(T, only);
    const out = await runShadowBuild(deps(), input());
    expect(out).toMatchObject({ ok: true, aggregates_unverified: [] });
    if (!out.ok) return;
    expect(gh.fileAt(out.commit_sha!, SERVED_EXACT_PATHS[0]!)).toBe(
      gh.fileAt(T, SERVED_EXACT_PATHS[0]!),
    );
    expect(state().versions[out.version_id!]!.aggregates_unverified).toEqual([]);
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

describe("#1073: an open prod channel does not disturb the theme-build shadow", () => {
  it("a prod item first in line stays as it is; the shadow run is committed", async () => {
    const open = new Publisher(
      storage.state,
      { RELEASES_BUCKET: bucket },
      { now: () => clock, channels: ["shadow", "prod"] },
    );
    const sent: Array<[string, unknown]> = [];
    const backend: PublisherBackend = (op, body) => {
      sent.push([op, body]);
      return open.fetch(
        new Request(`https://publisher.internal/${op}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
    };
    const enq = await backend("enqueue_container", {
      kind: "publish",
      channel: "prod",
      request_id: "req-1",
      payload: { slug: "alpha", event_time: new Date(clock).toISOString() },
    });
    expect(enq.status).toBe(200);
    const prodItem = () => Object.values(state().queue).find((i) => i.channel === "prod");
    const before = JSON.stringify(prodItem());
    const out = await runShadowBuild(deps({ publisher: backend }), input());
    expect(out).toMatchObject({ ok: true, state: "flipped" });
    expect(JSON.stringify(prodItem())).toBe(before);
    expect(sent.filter(([op]) => op === "claim")).toEqual([["claim", { channel: "shadow" }]]);
  });
});

describe("#990 4: claim says container:false", () => {
  it("defers with no_stage3_handler and reads neither GitHub nor R2 after the claim", async () => {
    const probe = claimMarkedPlain();
    const out = await runShadowBuild(deps(), input());
    expect(out).toMatchObject({ ok: false, stage: "job", error: "no_stage3_handler" });
    expect(probe.afterClaim()).toEqual({ gh: 0, r2: 0 });
    expect(repoWrites()).toEqual([]);
    expect(Object.values(state().queue).map((i) => i.state)).toEqual(["pending"]);
  });
});
