// #1073 (design 57 §19.8.4, D-57-41): the operator route of the prod publish
// job, through the real app, with the REAL Publisher DO (in-memory storage)
// and counted fakes for GitHub and both R2 buckets.
//
//  - production constants (#1082: open for this job), through the route: the
//    dry run answers from V's records and writes nothing anywhere; only
//    `apply: true` writes, one run per call;
//  - closed again (the shadow-only list given to the call and the DO, or
//    PUBLISHER_ENABLED off), before a request and in the middle of one;
//  - a second call, a crash and a wait;
//  - only themes develop lacks: at T, right before the develop update, again
//    on a retry, and closed when the look fails;
//  - the shadow jobs' claim takes shadow items only;
//  - the outside calls of one request for a release of 70 files.
//
// Paths are built from SERVED_REPO_PREFIX (this test reads no repo file).

import { createHash, generateKeyPairSync } from "node:crypto";
import {
  SERVED_EXACT_PATHS,
  SERVED_REPO_PREFIX,
  servedFilesDigestText,
} from "@paperpilot/core/served-paths";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import {
  fromRows,
  PROD_PUBLISH_CHANNELS,
  Publisher,
  type PublisherBackend,
  STAGE3_CHANNELS,
} from "../../src/durable/publisher-object.js";
import { PUBLISHER_REPO, publisherAppConfig } from "../../src/publisher/app-config.js";
import type { GitHubReader } from "../../src/publisher/commit-client.js";
import type { FetchLike } from "../../src/publisher/github-app.js";
import { lookForTheme } from "../../src/publisher/prod-new-theme.js";
import {
  checkProdPublish,
  type ProdPublishCallDeps,
  runProdPublishCall,
} from "../../src/publisher/prod-publish-call.js";
import {
  type Channel,
  claim,
  emptyPublisherState,
  enqueue,
  enqueueRebuild,
  GATE_IDS,
  GATE_VERDICT_SCHEMA,
  prodPublishInspect,
  type RuleContext,
} from "../../src/publisher/rules.js";
import type { ReleaseBucket } from "../../src/publisher/shadow-build.js";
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
const TOKEN = "operator-bearer";
const THEMES_DIR = `${SERVED_REPO_PREFIX}themes`.split("/");
const INGEST = "ingest-bearer";
const MIN = 60_000;
const A_START = Date.UTC(2026, 11, 28, 2, 0, 0);
const A_RUN = "a-run-1";
const V_RUN = "v-run-1";
const CAND_KEY = "candidates/shadow/20261228T020400Z-c-20261228T020000Z-123456.json";
const V_KEY = "releases/shadow/20261228T020500Z-v-20261228T020100Z-abcdef.json";
const V_MANIFEST = `shadow/shadow-1/${V_RUN}/manifest.json`;
const OPEN: readonly Channel[] = ["shadow", "prod"];
const theme = (slug: string, name = "lineage.json") =>
  `${SERVED_REPO_PREFIX}themes/${slug}/${name}`;
const ALPHA = theme("alpha");
const ALIASES = "data/config/theme_aliases.json";
const SUPPRESSIONS = "data/config/theme_suppressions.json";
const blockList = (...slugs: string[]) =>
  JSON.stringify({
    schema: "paperpilot-theme-suppressions-v1",
    suppressions: slugs.map((s) => ({ slug_sha256: sha256(s), date: "2026-12-30" })),
  });
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const gitBlob = (s: string) =>
  createHash("sha1")
    .update(`blob ${Buffer.byteLength(s, "utf8")}\0`)
    .update(s, "utf8")
    .digest("hex");
const lineage = (nodes: number, edges: number, pad = "") =>
  `${JSON.stringify({
    nodes: Array.from({ length: nodes }, (_, i) => ({ id: `n${i}` })),
    edges: Array.from({ length: edges }, (_, i) => ({ id: `e${i}` })),
    pad,
  })}\n`;
const digest = (files: Record<string, string>) =>
  sha256(
    servedFilesDigestText(
      Object.fromEntries(Object.entries(files).map(([p, c]) => [p, sha256(c)])),
    ),
  );
const text = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;

/** A fake private R2 bucket that counts every call. */
class CountedBucket implements ReleaseBucket {
  data = new Map<string, string>();
  meta = new Map<string, Record<string, string>>();
  calls: string[] = [];
  set(key: string, value: string, meta?: Record<string, string>) {
    this.data.set(key, value);
    if (meta) this.meta.set(key, meta);
  }
  async get(key: string) {
    this.calls.push("get");
    const t = this.data.get(key);
    if (t === undefined) return null;
    const b = new TextEncoder().encode(t);
    return {
      customMetadata: this.meta.get(key),
      size: b.byteLength,
      text: async () => t,
      arrayBuffer: async () => b.buffer as ArrayBuffer,
    };
  }
  async head(key: string) {
    this.calls.push("head");
    return this.data.has(key) ? { key } : null;
  }
  async put(key: string, value: string, options?: { onlyIf?: Headers }) {
    this.calls.push("put");
    if (options?.onlyIf?.get("if-none-match") === "*" && this.data.has(key)) return null;
    this.set(key, value);
    return { key };
  }
}

let clock: number;
let gh: FakeGitHub;
let fetchImpl: FetchLike;
let shadow: CountedBucket;
let prod: CountedBucket;
let storage: ReturnType<typeof memoryState>;
let pub: Publisher;
let publisher: PublisherBackend;
let ops: string[];
let crashAt: string | null;
/** The crash happened: no later op of that call reaches the DO (until `newDo`). */
let crashed: boolean;
let logs: string[];
let T: string;

const state = () => fromRows(new Map(storage.data));
const rows = () => JSON.stringify([...storage.data]);
const develop = () => gh.refs.get("heads/develop");
const repoWrites = () =>
  gh.requests.filter((r) => r.method !== "GET" && r.path.startsWith("/repos/"));
const refWrites = () => repoWrites().filter((r) => /\/git\/refs/.test(r.path));
const outsideCalls = () =>
  ops.length + gh.requests.length + shadow.calls.length + prod.calls.length;

function newDo(channels?: readonly Channel[]) {
  crashAt = null;
  crashed = false;
  pub = new Publisher(
    storage.state,
    { RELEASES_BUCKET: shadow, PROD_RELEASES_BUCKET: prod },
    { now: () => clock, ...(channels ? { channels } : {}) },
  );
  publisher = async (op, body) => {
    ops.push(op);
    crashed ||= op === crashAt;
    if (crashed) throw new Error(`crash before ${op}`);
    return pub.fetch(
      new Request(`https://publisher.internal/${op}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  };
}

/** T on develop (without alpha), A's candidate and V's DO-written records. */
function seed(
  opts: {
    atT?: Record<string, string>;
    /** At T only: V's release never lists a file that is not served. */
    unserved?: Record<string, string>;
    alpha?: Record<string, string>;
    /** T's `themes-manifest.json`; `ALIASES`: null = the file is not there. */
    manifest?: string;
    aliases?: string | null;
    /** `SUPPRESSIONS` (default empty); null = the file is not there. */
    suppressions?: string | null;
  } = {},
) {
  const vAlpha = opts.alpha ?? { [ALPHA]: lineage(3, 2) };
  const tFiles: Record<string, string> = {
    [SERVED_EXACT_PATHS[0]!]: opts.manifest ?? '[{"slug":"beta"}]\n',
    [SERVED_EXACT_PATHS[1]!]: '{"generated_at":"2026-12-27T00:00:00Z"}\n',
    [SERVED_EXACT_PATHS[2]!]: '{"rows":[]}\n',
    [theme("beta")]: lineage(5, 5),
    ...opts.atT,
  };
  const aliases: Record<string, string> =
    opts.aliases === null ? {} : { [ALIASES]: opts.aliases ?? "{}\n" };
  const suppressions: Record<string, string> =
    opts.suppressions === null ? {} : { [SUPPRESSIONS]: opts.suppressions ?? blockList() };
  T = gh.seedCommit(
    [],
    { ...tFiles, ...aliases, ...suppressions, ...opts.unserved },
    { date: iso(A_START - 10 * MIN) },
  );
  gh.refs.set("heads/develop", T);
  const vFiles: Record<string, string> = {
    ...tFiles,
    ...vAlpha,
    [SERVED_EXACT_PATHS[0]!]: '[{"slug":"alpha"},{"slug":"beta"}]\n',
  };
  for (const c of Object.values(vFiles)) shadow.set(`objects/sha256/${sha256(c)}`, c);
  const entry = (c: string) => ({
    sha256: sha256(c),
    size: Buffer.byteLength(c),
    git_blob: gitBlob(c),
  });
  const eventTime = iso(A_START + 3 * MIN);
  const features = { arxiv_html: "on" };
  const candidate = text({
    schema: "paperpilot-candidate-v1",
    kind: "ungated_candidate",
    gated: false,
    channel: "shadow",
    run: A_RUN,
    slot: "shadow-0",
    lane: "quick",
    started_at: A_START,
    base_tip: T,
    slug: "alpha",
    event_time: eventTime,
    files: Object.fromEntries(Object.entries(vAlpha).map(([p, c]) => [p, entry(c)])),
    files_sha256: digest(vAlpha),
    removed: [],
    int8_kernel: "x64-vnni",
    features,
    created_at: iso(A_START + 4 * MIN),
  });
  shadow.set(CAND_KEY, candidate);
  const marker = {
    run: A_RUN,
    slot: "shadow-0",
    manifest_key: CAND_KEY,
    manifest_sha256: sha256(candidate),
    files_sha256: digest(vAlpha),
    features,
    shadow_only: [],
    int8_kernel: "x64-vnni",
    source: "candidate",
  };
  shadow.set(
    V_KEY,
    text({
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
      verify: { ...marker, aggregates_match: null },
    }),
  );
  shadow.set(
    V_MANIFEST,
    text({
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
      verify: marker,
    }),
  );
  const flat = gh.flat(gh.commits.get(T)!.tree);
  for (const [p, c] of Object.entries(vFiles)) flat.set(p, { mode: "100644", sha: gh.putBlob(c) });
  shadow.set(
    `shadow/shadow-1/${V_RUN}/gate.json`,
    JSON.stringify({
      schema: GATE_VERDICT_SCHEMA,
      mode: "publish",
      verdict: "pass",
      tip: T,
      tree: gh.build(flat),
      files_sha256: digest(vFiles),
      gates: GATE_IDS.map((id) => ({ id, status: "passed" })),
    }),
    {
      runId: V_RUN,
      verify_run: A_RUN,
      verify_slot: "shadow-0",
      verify_manifest: CAND_KEY,
      verify_manifest_sha256: marker.manifest_sha256,
      verify_shadow_only: "[]",
      verify_source: "candidate",
    },
  );
}

const body = (over: Record<string, unknown> = {}) => ({
  request_id: "req-1",
  request_slug: "alpha",
  slot: "shadow-1",
  run_id: V_RUN,
  manifest_key: V_KEY,
  ...over,
});

const env = (over: Record<string, unknown> = {}) =>
  ({
    ...APP_ENV,
    PUBLISHER_TOKEN: TOKEN,
    PUBLISHER_INGEST_TOKEN: INGEST,
    RELEASES_BUCKET: shadow,
    PROD_RELEASES_BUCKET: prod,
    ...over,
  }) as unknown as Env;

/** Through the real app, as in production: the job's own channels (the route passes none). */
async function post(
  payload: unknown,
  opts: { env?: Record<string, unknown>; token?: string; method?: string } = {},
) {
  const app = createApp({
    fetch: ((url: string, init?: RequestInit) => fetchImpl(url, init)) as typeof fetch,
    quota: () => {
      throw new Error("not used");
    },
    publisher: () => publisher,
    now: () => clock,
    log: (m) => logs.push(m),
  });
  const method = opts.method ?? "POST";
  const res = await app.fetch(
    new Request("https://api.test/api/publisher-jobs/prod-publish", {
      method,
      headers: {
        authorization: `Bearer ${opts.token ?? TOKEN}`,
        "content-type": "application/json",
      },
      ...(method === "POST" ? { body: JSON.stringify(payload) } : {}),
    }),
    env(opts.env),
  );
  const raw = await res.text();
  noSecrets(raw);
  return {
    status: res.status,
    json: (raw.startsWith("{") ? JSON.parse(raw) : {}) as Record<string, unknown>,
  };
}

/** No R2 key, token or setting in an answer or a log line. */
function noSecrets(raw: string) {
  for (const s of [raw, ...logs]) {
    expect(s).not.toMatch(/releases\/|candidates\/|objects\/|shadow\/shadow|sha256\//);
    expect(s).not.toMatch(/ghs_|ghp_|PRIVATE KEY|Bearer/);
    for (const secret of [TOKEN, INGEST, "6393265", "197390234", ...gh.tokens.keys()])
      expect(s).not.toContain(secret);
  }
}

/** The call with the channels given (default: open). */
async function openCall(payload: unknown, over: Partial<ProdPublishCallDeps> = {}) {
  const out = await runProdPublishCall(
    {
      publisher,
      bucket: shadow,
      prodBucket: prod,
      config: publisherAppConfig(APP_ENV)!,
      fetch: fetchImpl,
      now: () => clock,
      log: (m) => logs.push(m),
      channels: OPEN,
      ...over,
    },
    payload,
  );
  noSecrets(JSON.stringify(out));
  return out;
}

beforeEach(() => {
  clock = A_START + 6 * MIN;
  gh = new FakeGitHub({ owner: PUBLISHER_REPO.owner, repo: PUBLISHER_REPO.repo });
  fetchImpl = gh.fetch;
  shadow = new CountedBucket();
  prod = new CountedBucket();
  storage = memoryState();
  ops = [];
  logs = [];
  newDo();
});

describe("#1073: the route's gates (production constants)", () => {
  it("off or not POST: the plain 404; a wrong or an ingest token: 401; nothing is called", async () => {
    seed();
    // Off comes before the token: a wrong one must not learn that the route exists.
    for (const flag of [undefined, "", "0", "true"])
      for (const token of [TOKEN, "nope"])
        expect((await post(body(), { env: { PUBLISHER_ENABLED: flag }, token })).status).toBe(404);
    expect((await post(null, { method: "GET" })).status).toBe(404);
    expect((await post(null, { method: "OPTIONS" })).status).toBe(404);
    for (const token of ["nope", INGEST, `${TOKEN}x`])
      expect((await post(body({ apply: true }), { token })).status).toBe(401);
    expect((await post(body(), { env: { PUBLISHER_TOKEN: undefined } })).status).toBe(503);
    expect((await post(body(), { env: { RELEASES_BUCKET: undefined } })).status).toBe(503);
    expect(outsideCalls()).toBe(0);
  });

  it("the body is exact: every other shape is 400 before any call", async () => {
    seed();
    const { slot: _slot, ...noSlot } = body();
    const bad: Array<[unknown, string]> = [
      [null, "invalid_body"],
      [[], "invalid_body"],
      ["x", "invalid_body"],
      [{}, "invalid_body"],
      [noSlot, "invalid_body"],
      [body({ channel: "prod" }), "invalid_body"],
      [body({ channels: ["shadow", "prod"] }), "invalid_body"],
      [body({ dry_run: false }), "invalid_body"],
      [body({ apply: "true" }), "bad_apply"],
      [body({ apply: 1 }), "bad_apply"],
      [body({ apply: null }), "bad_apply"],
      [body({ request_id: "a/b" }), "bad_request_id"],
      [body({ request_id: `shadow-run-${V_RUN}` }), "bad_request_id"],
      [body({ request_slug: "../alpha" }), "bad_request_slug"],
      [body({ slot: "prod-0" }), "bad_slot"],
      [body({ run_id: "a b" }), "bad_run_id"],
      [body({ manifest_key: V_KEY.replace("/shadow/", "/prod/") }), "bad_manifest_key"],
    ];
    for (const [payload, error] of bad) {
      const r = await post(payload);
      expect([r.status, r.json.error], JSON.stringify(payload)).toEqual([400, error]);
      expect(r.json.ok).toBe(false);
    }
    expect(outsideCalls()).toBe(0);
  });
});

describe("#1082: closed again, before a request", () => {
  it("apply: true is refused before any DO, R2 or GitHub call", async () => {
    seed();
    expect(STAGE3_CHANNELS).toEqual(["shadow"]);
    newDo(STAGE3_CHANNELS);
    for (const prodBucket of [prod, null]) {
      const r = await openCall(body({ apply: true }), { channels: STAGE3_CHANNELS, prodBucket });
      expect(r).toEqual({
        ok: false,
        stage: "closed",
        error: "prod_channel_closed",
        request_id: "req-1",
      });
    }
    expect(outsideCalls()).toBe(0);
    expect(storage.data.size).toBe(0);
    // The dry run still answers, and says so.
    expect(await openCall(body(), { channels: STAGE3_CHANNELS })).toMatchObject({
      stage: "dry_run",
      error: "dry_run",
      channel: "closed",
    });
  });
});

describe("#1082: through the route with the production constants (open)", () => {
  it("apply: true publishes once: one fast-forward of develop, prod's pointer, nothing of shadow's", async () => {
    seed();
    expect(PROD_PUBLISH_CHANNELS).toEqual(["shadow", "prod"]);
    const r = await post(body({ apply: true }));
    expect(r.json).toMatchObject({
      ok: true,
      state: "flipped",
      themes: ["alpha"],
      changed: [ALPHA, SERVED_EXACT_PATHS[0]!],
    });
    expect(r.status).toBe(200);
    // develop moved by that one commit on T, never forced; no other ref was written.
    expect(develop()).toBe(r.json.commit_sha);
    expect(gh.commits.get(develop()!)!.parents).toEqual([T]);
    expect(refWrites().map((w) => [w.method, w.path.split("/git/")[1], w.body])).toEqual([
      ["PATCH", "refs/heads/develop", { sha: r.json.commit_sha, force: false }],
    ]);
    // The DO: prod's pointer and cursor; shadow has neither.
    expect(state().pointer.prod?.version_id).toBe(r.json.version_id);
    expect(state().cursor).toEqual({ prod: r.json.commit_sha });
    expect(Object.keys(state().pointer)).toEqual(["prod"]);
    expect(state().requests["req-1"]?.status).toBe("published");
    expect(shadow.calls).not.toContain("put");
    expect([...gh.tokens.values()].every((t) => t.revoked)).toBe(true);
    // The same body again: no second publication.
    const again = await post(body({ apply: true }));
    expect([again.status, again.json.error]).toEqual([409, "already_published"]);
    expect(refWrites()).toHaveLength(1);
  });

  it("without the prod bucket apply is 503 before any call; the switch off is the plain 404", async () => {
    seed();
    const off = await post(body({ apply: true }), { env: { PUBLISHER_ENABLED: undefined } });
    expect(off.status).toBe(404);
    const unbound = await post(body({ apply: true }), { env: { PROD_RELEASES_BUCKET: undefined } });
    expect([unbound.status, unbound.json.error]).toEqual([503, "prod_releases_unbound"]);
    expect(outsideCalls()).toBe(0);
  });

  it("the default (and apply: false) checks everything and writes nothing", async () => {
    seed();
    await publisher("state" as never, {}).catch(() => {});
    const before = rows();
    ops = [];
    for (const payload of [body(), body({ apply: false })]) {
      gh.requests.length = 0;
      ops = [];
      shadow.calls = [];
      const r = await post(payload);
      expect(r.status).toBe(409);
      expect(r.json).toEqual({
        ok: false,
        stage: "dry_run",
        error: "dry_run",
        request_id: "req-1",
        channel: "open",
        plan: {
          theme: "alpha",
          base_tip: T,
          verify_run: V_RUN,
          source_run: A_RUN,
          verdict_at: new Date(A_START + 5 * MIN).toISOString(),
          expires_at: new Date(A_START + 30 * MIN).toISOString(),
          theme_size: { nodes: 3, edges: 2 },
          files: 5,
          develop_tip: T,
          behind_by: 0,
          changed: [ALPHA, SERVED_EXACT_PATHS[0]!],
          published_themes: ["beta"],
          publisher: { lease: null, unattributable_since: null, reverted_tip: null },
        },
      });
      // One read-only op; the DO's rows are byte for byte what they were.
      expect(ops).toEqual(["prod_publish_inspect"]);
      expect(rows()).toBe(before);
      // R2: reads of the shadow bucket only.
      expect(shadow.calls).not.toContain("put");
      expect(prod.calls).toEqual([]);
      // GitHub: only GETs on the repository, with a contents: read token that is revoked.
      expect(repoWrites()).toEqual([]);
      const other = gh.requests.filter((q) => q.method !== "GET");
      expect(other.map((q) => q.method)).toEqual(["POST", "DELETE"]);
      expect((other[0]!.body as { permissions: unknown }).permissions).toEqual({
        contents: "read",
      });
      expect([...gh.tokens.values()].every((t) => t.revoked)).toBe(true);
      expect(develop()).toBe(T);
    }
  });

  it("a refusal is named, still ok: false, and writes nothing", async () => {
    const cases: Array<[string, string, () => void]> = [
      ["the theme is at T", "theme_not_new", () => seed({ atT: { [ALPHA]: lineage(2, 1) } })],
      [
        "V's records are not there yet",
        "manifest_missing",
        () => {
          seed();
          shadow.data.delete(V_KEY);
        },
      ],
      [
        "past the request's 30 minutes",
        "verify_request_expired",
        () => {
          seed();
          clock = A_START + 31 * MIN;
        },
      ],
      [
        "develop moved past T",
        "not_fast_forward",
        () => {
          seed();
          gh.refs.set("heads/develop", gh.seedCommit([T], { "README.md": "x" }));
        },
      ],
      [
        "GitHub does not answer",
        "github_502",
        () => {
          seed();
          gh.faults.push({ method: "GET", path: /\/git\/commits\//, status: 502, times: 9 });
        },
      ],
      [
        "a record names a private key in its error (kept out of the answer)",
        "too_large",
        () => {
          seed();
          shadow.set(V_MANIFEST, " ".repeat(65 * 1024));
        },
      ],
    ];
    for (const [name, error, setup] of cases) {
      clock = A_START + 6 * MIN;
      gh = new FakeGitHub({ owner: PUBLISHER_REPO.owner, repo: PUBLISHER_REPO.repo });
      fetchImpl = gh.fetch;
      setup();
      const r = await post(body());
      expect(r.status, name).toBe(409);
      expect(r.json, name).toMatchObject({ ok: false, stage: "dry_run", error });
      expect(repoWrites(), name).toEqual([]);
      if (error === "too_large") expect(r.json).not.toHaveProperty("detail");
    }
    expect(shadow.calls).not.toContain("put");
    expect(prod.calls).toEqual([]);
    expect(storage.data.size).toBe(0);
  });

  it("the DO's side stands in the way: hold, cursor, a used or failed request", async () => {
    seed();
    const beside = gh.seedCommit([], { "README.md": "beside" });
    const hold = (slug: string) => ({ channel: "prod", slug, version_id: "v", reason: "x", at: 0 });
    const cases: Array<[string, string, unknown]> = [
      ["rollback_hold", "hold:prod:*", hold("*")],
      ["theme_held", "hold:prod:alpha", hold("alpha")],
      ["cursor_regress", "cursor:prod", beside],
      ["request_already_failed", "request:req-1", { request_id: "req-1", status: "failed" }],
      ["already_published", "request:req-1", { request_id: "req-1", status: "published" }],
    ];
    for (const [error, key, row] of cases) {
      storage = memoryState();
      storage.data.set(key, row);
      newDo();
      const before = rows();
      expect((await post(body())).json, error).toMatchObject({ stage: "dry_run", error });
      expect(rows(), error).toBe(before);
    }
    expect(repoWrites()).toEqual([]);
  });

  it("the lease, an unattributable failure and the bound tip are reported, and refuse (#1075 review)", async () => {
    seed();
    const until = clock + 5 * MIN;
    const lease = { channel: "shadow", kind: "ingest", request_id: null };
    const leased = { item_id: "q-1", ...lease, state: "leased", lease_id: "l-1" };
    const since = clock - MIN;
    const other = "a".repeat(40);
    const none = { lease: null, unattributable_since: null, reverted_tip: null };
    const cases: Array<[string, string, unknown, Record<string, unknown>]> = [
      [
        "busy",
        "queue:q-1",
        { ...leased, lease_until: until },
        { lease: { ...lease, until: new Date(until).toISOString() } },
      ],
      ["dry_run", "queue:q-1", { ...leased, lease_until: clock }, {}],
      [
        "blocked_by_unattributable_failure",
        "unattr:prod",
        { since, detail: "releases/shadow/x" },
        { unattributable_since: new Date(since).toISOString() },
      ],
      ["tip_not_reverted_tip", "revtip:prod", { tip: other, since }, { reverted_tip: other }],
      ["dry_run", "revtip:prod", { tip: T, since }, { reverted_tip: T }],
      // Shadow's own block and binding say nothing about prod.
      ["dry_run", "unattr:shadow", { since, detail: "x" }, {}],
      ["dry_run", "revtip:shadow", { tip: other, since }, {}],
    ];
    for (const [error, key, row, now] of cases) {
      storage = memoryState();
      storage.data.set(key, row);
      newDo();
      const before = rows();
      const { json } = await post(body());
      expect(json, `${key} ${error}`).toMatchObject({
        ok: false,
        stage: "dry_run",
        error,
        plan: { publisher: { ...none, ...now } },
      });
      expect(rows(), key).toBe(before);
    }
  });

  it("the DO not answering its read refuses (never 'nothing in the way')", async () => {
    seed();
    const real = publisher;
    const good = {
      pointer_base_tip: null,
      cursor: null,
      holds: [],
      request_status: null,
      in_flight: false,
      proof_reused: false,
      lease: null,
      unattributable_since: null,
      reverted_tip: null,
    };
    publisher = async () => Response.json(good);
    expect((await post(body())).json).toMatchObject({ error: "dry_run" });
    const odd = Object.keys(good).flatMap((k) => [
      { ...good, [k]: undefined },
      { ...good, [k]: 1.5 },
    ]);
    for (const answer of [
      ...odd.map((b) => async () => Response.json(b)),
      async () => Response.json({ ...good, lease: { channel: "prod" } }),
      () => Promise.reject(new Error("no DO")),
      async () => new Response("Not Found", { status: 404 }),
      async () => Response.json({ ok: true }),
      async () => Response.json({ ok: false, error: "storage_poisoned" }, { status: 503 }),
    ]) {
      publisher = answer;
      expect((await post(body())).json).toMatchObject({
        ok: false,
        stage: "dry_run",
        error: "publisher_unreadable",
      });
    }
    publisher = real;
  });
});

describe("#1073: prod_publish_inspect reads only", () => {
  const ask = { request_id: "req-1", verify_run: V_RUN, source_run: A_RUN };

  it("an empty state stays empty, and a bad body is 400", () => {
    const s = emptyPublisherState();
    const before = JSON.stringify(s);
    expect(prodPublishInspect(s, A_START, ask)).toEqual({
      status: 200,
      body: {
        ok: true,
        pointer_base_tip: null,
        cursor: null,
        holds: [],
        request_status: null,
        in_flight: false,
        proof_reused: false,
        lease: null,
        unattributable_since: null,
        reverted_tip: null,
      },
    });
    for (const bad of [
      {},
      { ...ask, x: 1 },
      { ...ask, request_id: "a/b" },
      { ...ask, verify_run: 1 },
    ])
      expect(prodPublishInspect(s, A_START, bad).status).toBe(400);
    expect(JSON.stringify(s)).toBe(before);
  });

  it("the dry run repeats what the DO would refuse (test-only open world)", async () => {
    seed();
    newDo(OPEN);
    expect(await openCall(body({ apply: true }))).toMatchObject({ ok: true, state: "flipped" });
    const before = rows();
    expect(await openCall(body())).toMatchObject({ stage: "dry_run", error: "already_published" });
    // The same V for another request; and prod's cursor is past T by now.
    expect(await openCall(body({ request_id: "req-2" }))).toMatchObject({
      stage: "dry_run",
      error: "verify_proof_reused",
      channel: "open",
    });
    expect(rows()).toBe(before);
    expect(refWrites()).toHaveLength(1);
  });
});

describe("#1108: the check alone, as the Workflow calls it", () => {
  it("answers like the dry run and writes nothing; `apply` is an unknown field", async () => {
    seed();
    const deps = {
      publisher,
      bucket: shadow,
      config: publisherAppConfig(APP_ENV)!,
      fetch: fetchImpl,
      now: () => clock,
    };
    const id = "rehearsal-00000000-0000-4000-8000-000000000001";
    expect(await checkProdPublish(deps, body({ request_id: id }) as never)).toMatchObject({
      ok: false,
      stage: "dry_run",
      error: "dry_run",
      plan: { base_tip: T },
    });
    expect(ops).toEqual(["prod_publish_inspect"]);
    expect(repoWrites()).toEqual([]);
    const before = outsideCalls();
    for (const apply of [true, false])
      expect(await checkProdPublish(deps, body({ apply }) as never)).toMatchObject({
        stage: "input",
        error: "invalid_body",
      });
    expect(outsideCalls()).toBe(before);
    expect(shadow.calls).not.toContain("put");
    expect(develop()).toBe(T);
  });
});

describe("#1073: apply on an open channel runs the job once", () => {
  beforeEach(() => newDo(OPEN));

  it("publishes; the second call of the same body writes nothing and is not a success", async () => {
    seed();
    expect(await openCall(body())).toMatchObject({ stage: "dry_run", error: "dry_run" });
    expect(storage.data.size).toBe(0);
    const out = await openCall(body({ apply: true }));
    expect(out).toMatchObject({ ok: true, state: "flipped", themes: ["alpha"] });
    const writes = repoWrites().length;
    expect(await openCall(body({ apply: true }))).toMatchObject({
      ok: false,
      stage: "enqueue",
      error: "already_published",
    });
    expect(repoWrites()).toHaveLength(writes);
    expect(refWrites()).toHaveLength(1);
  });

  it("a wait is answered, not looped; two calls at once: the second is busy", async () => {
    seed();
    gh.faults.push({ method: "PATCH", path: /develop$/, status: 502, apply: true });
    let second: unknown = null;
    const out = await openCall(body({ apply: true }), {
      between: async (step) => {
        if (step === "registered") second = await openCall(body({ apply: true }));
      },
    });
    expect(out).toMatchObject({ ok: false, error: "ref_update_unknown", item_outcome: "deferred" });
    expect(second).toMatchObject({ ok: false, stage: "claim", error: "busy" });
    expect(ops.filter((o) => o === "claim_request")).toHaveLength(2); // one per call
    expect(await openCall(body())).toMatchObject({ error: "prod_version_in_flight" });
  });

  it("stopped halfway: the same body sent again publishes once", async () => {
    seed();
    crashAt = "prepare_commit";
    await expect(openCall(body({ apply: true }))).rejects.toThrow();
    newDo(OPEN);
    expect(develop()).toBe(T);
    expect(await openCall(body({ apply: true }))).toMatchObject({ stage: "claim", error: "busy" });
    clock += 16 * MIN; // the lease ran out
    expect(await openCall(body({ apply: true }))).toMatchObject({ ok: true });
    expect(refWrites()).toHaveLength(1);
  });

  it("the prod bucket is not bound: refused before the DO records anything", async () => {
    seed();
    expect(await openCall(body({ apply: true }), { prodBucket: null })).toMatchObject({
      ok: false,
      stage: "config",
      error: "prod_releases_unbound",
    });
    expect(outsideCalls()).toBe(0);
  });
});

// Closing is one step, either of two: the PR reverted (the shadow-only list for
// the job and the DO), or PUBLISHER_ENABLED off (the route is gone; the DO keeps
// its constants). The DO's alarm runs in both, so a request that was under way
// ends by the same rules.
describe.each([
  ["the PR reverted", STAGE3_CHANNELS],
  ["PUBLISHER_ENABLED off", undefined],
] as const)("#1082: closed in the middle of a request: %s", (_name, channels) => {
  const close = () => newDo(channels);
  /** What the operator meets after closing: refused, and no op, bucket or GitHub call. */
  async function refused() {
    const before = [outsideCalls(), rows()];
    if (channels) {
      const out = await openCall(body({ apply: true }), { channels });
      expect(out).toMatchObject({ stage: "closed", error: "prod_channel_closed" });
    } else {
      const r = await post(body({ apply: true }), { env: { PUBLISHER_ENABLED: undefined } });
      expect(r.status).toBe(404);
    }
    expect([outsideCalls(), rows()]).toEqual(before);
  }
  async function alarms(minutes: number) {
    for (let i = 0; i < minutes; i += 5) {
      clock += 5 * MIN;
      await pub.alarm();
    }
  }
  const item = () => Object.values(state().queue).find((i) => i.channel === "prod");
  const version = () => Object.values(state().versions).find((v) => v.channel === "prod");
  const told = () => Object.keys(state().daily_findings);
  async function stopAt(op: string) {
    seed();
    crashAt = op;
    await openCall(body({ apply: true })).catch(() => null);
    expect(ops).toContain(op);
    close();
    await refused();
  }

  it.each(["claim_request", "register_version_internal", "prepare_commit"])(
    "stopped at %s: develop never moved; the request fails by itself and is told once",
    async (op) => {
      await stopAt(op);
      expect(develop()).toBe(T);
      expect(state().requests["req-1"]?.status).not.toBe("failed");
      await alarms(65);
      expect(state().requests["req-1"]?.status).toBe("failed");
      expect(item()).toMatchObject({ state: "failed", outcome: "request_expired" });
      expect(told()).toEqual(["publisher-daily:prod_request_failed:-:req-1"]);
      expect(state().pointer.prod?.version_id ?? null).toBeNull();
      expect(refWrites()).toEqual([]);
      await refused();
    },
  );

  it("stopped after develop moved, before the DO heard of it: kept and told; opened again, it ends published", async () => {
    await stopAt("ref_updated");
    const X = develop()!;
    expect(X).not.toBe(T);
    await alarms(60);
    // Nothing looks at develop while closed: neither failed nor published.
    expect(version()).toMatchObject({ state: "committing", publisher_commit: X });
    expect(item()?.state).toBe("pending");
    expect(state().requests["req-1"]?.status).not.toBe("failed");
    expect(told()).toEqual([`publisher-daily:prod_commit_unresolved:${X}:-`]);
    // Opened again within two hours: the same body settles it, the repair publishes it.
    newDo();
    expect((await post(body({ apply: true }))).json).toMatchObject({
      error: "prod_version_in_flight",
      item_outcome: "deferred",
    });
    await alarms(10);
    expect(state().requests["req-1"]?.status).toBe("published");
    expect(state().pointer.prod?.version_id).toBe(version()!.version_id);
    expect(develop()).toBe(X);
    expect(refWrites()).toHaveLength(1);
  });

  it("stopped before the flip: the repair publishes it although prod is closed", async () => {
    await stopAt("flip");
    const X = develop()!;
    expect(version()?.state).toBe("committed");
    await alarms(20);
    expect(version()).toMatchObject({ state: "flipped", publisher_commit: X });
    expect(state().requests["req-1"]?.status).toBe("published");
    expect(item()).toMatchObject({ state: "done" });
    expect(told()).toEqual([]);
    expect(refWrites()).toHaveLength(1);
  });

  it("stopped after the flip: published already; the item closes without an alert", async () => {
    await stopAt("done");
    expect(state().requests["req-1"]?.status).toBe("published");
    await alarms(20);
    expect(item()).toMatchObject({ state: "done" });
    expect(told()).toEqual([]);
  });

  it("closed while the job runs: a claimed job ends its one publication, the next is refused", async () => {
    seed();
    let closed = false;
    const out = await openCall(body({ apply: true }), {
      between: async () => {
        if (!closed) close();
        closed = true;
      },
    });
    expect(closed).toBe(true);
    expect(out).toMatchObject({ ok: true, state: "flipped" });
    expect(refWrites()).toHaveLength(1);
    await refused();
  });
});

describe("#1073 (D-57-41): only a theme develop does not have", () => {
  beforeEach(() => newDo(OPEN));
  const alerts = () => state().alerts.filter((a) => a.kind === "job_failed");

  it("at T, whatever V's records say: failed and told once, nothing written", async () => {
    // Any file at the theme's path counts, also one that is not a served file.
    for (const at of [
      { atT: { [ALPHA]: lineage(2, 1) } },
      { unserved: { [theme("alpha", "notes.txt")]: "x" } },
    ]) {
      storage = memoryState();
      newDo(OPEN);
      seed(at);
      const out = await openCall(body({ apply: true }));
      expect(out).toMatchObject({ ok: false, error: "theme_not_new", item_outcome: "failed" });
      expect(repoWrites()).toEqual([]);
      expect(prod.calls).toEqual([]);
      expect(alerts()).toHaveLength(1);
    }
  });

  it("right before the develop update: a theme that landed meanwhile sends no update", async () => {
    seed();
    const out = await openCall(body({ apply: true }), {
      between: (step) => {
        if (step === "prepared")
          gh.refs.set("heads/develop", gh.seedCommit([T], { [ALPHA]: lineage(9, 9) }));
      },
    });
    expect(out).toMatchObject({ ok: false, error: "theme_not_new", item_outcome: "failed" });
    expect(refWrites()).toEqual([]);
    expect(alerts()).toHaveLength(1);
    expect(state().pointer.prod?.version_id ?? null).toBeNull();
  });

  it("the look before the update fails: no update, handed back; the retry looks again", async () => {
    seed();
    let landed = false;
    const run = () =>
      openCall(body({ apply: true }), {
        between: (step) => {
          if (step !== "prepared") return;
          if (landed) gh.refs.set("heads/develop", gh.seedCommit([T], { [ALPHA]: lineage(9, 9) }));
          else gh.faults.push({ method: "GET", path: /\/git\/ref\/heads\/develop$/, status: 502 });
        },
      });
    expect(await run()).toMatchObject({ ok: false, error: "github_502", item_outcome: "retry" });
    expect(refWrites()).toEqual([]);
    expect(develop()).toBe(T);
    landed = true;
    clock += 2 * MIN;
    expect(await run()).toMatchObject({
      ok: false,
      error: "theme_not_new",
      item_outcome: "failed",
    });
    expect(refWrites()).toEqual([]);
  });

  it("after a failed look the next call publishes once", async () => {
    seed();
    await openCall(body({ apply: true }), {
      between: (step) => {
        if (step === "prepared")
          gh.faults.push({ method: "GET", path: /\/git\/ref\/heads\/develop$/, status: 502 });
      },
    });
    clock += 2 * MIN;
    expect(await openCall(body({ apply: true }))).toMatchObject({ ok: true });
    expect(refWrites()).toHaveLength(1);
  });

  it("a listing that is truncated, malformed or lacks the directory refuses", async () => {
    for (const spoil of [
      (b: Record<string, unknown>) => ({ ...b, truncated: true }),
      (b: Record<string, unknown>) => ({ ...b, tree: undefined }),
      (b: Record<string, unknown>) => ({ ...b, tree: [{ path: "data" }] }),
      (b: Record<string, unknown>) => ({ ...b, tree: [] }),
    ]) {
      seed();
      storage = memoryState();
      newDo(OPEN);
      // The themes directory one level deep: only the rule lists it that way. (The
      // levels above are the proof's too, and read once for both since #1151.)
      let own = gh.commits.get(T)!.tree;
      for (const dir of THEMES_DIR) own = gh.trees.get(own)!.find((e) => e.name === dir)!.sha;
      let spoiled = 0;
      fetchImpl = async (url, init) => {
        const res = await gh.fetch(url, init);
        if (!url.endsWith(`/git/trees/${own}`)) return res;
        spoiled += 1;
        return Response.json(spoil((await res.json()) as Record<string, unknown>));
      };
      const out = await openCall(body({ apply: true }));
      expect(out).toMatchObject({
        ok: false,
        error: "theme_tree_unreadable",
        item_outcome: "failed",
      });
      expect(repoWrites()).toEqual([]);
      expect(spoiled).toBe(1);
    }
  });

  it("so does one above it: the rule by itself", async () => {
    seed();
    const root = gh.commits.get(T)!.tree;
    const config = gh.trees
      .get(gh.trees.get(root)!.find((e) => e.name === "data")!.sha)!
      .find((e) => e.name === "config")!.sha;
    for (const bad of [root, config])
      for (const tree of [undefined, [], [{ path: "data" }]]) {
        const reader = {
          commit: async () => ({ tree: root, parents: [] }),
          get: async (path: string) => {
            const sha = path.split("/").at(-1)!;
            if (path.startsWith("/git/blobs/")) {
              const bytes = Buffer.from(gh.blobs.get(sha)!, "utf8");
              const body = { sha, size: bytes.length, encoding: "base64" };
              return { status: 200, body: { ...body, content: bytes.toString("base64") } };
            }
            const list = gh.trees.get(sha)!.map((e) => ({ ...e, path: e.name }));
            return { status: 200, body: { tree: sha === bad ? tree : list, truncated: false } };
          },
        } as unknown as GitHubReader;
        await expect(lookForTheme(reader, T, "alpha")).rejects.toMatchObject({
          code: "theme_tree_unreadable",
        });
      }
  });

  it("a malformed entry among the themes refuses (it may be the theme itself)", async () => {
    seed();
    let spoiled = 0;
    fetchImpl = async (url, init) => {
      const res = await gh.fetch(url, init);
      if (!/\/git\/trees\/[0-9a-f]{40}$/.test(url)) return res;
      const listing = (await res.json()) as { tree: Array<{ path: string }> };
      if (!listing.tree.some((e) => e.path === "beta")) return Response.json(listing);
      spoiled += 1;
      return Response.json({ ...listing, tree: [...listing.tree, { path: "alpha" }] });
    };
    expect(await openCall(body({ apply: true }))).toMatchObject({
      ok: false,
      error: "theme_tree_unreadable",
      item_outcome: "failed",
    });
    expect(spoiled).toBeGreaterThan(0);
    expect(repoWrites()).toEqual([]);
  });
});

describe("#1067 before the drill: nor another name of a theme develop has", () => {
  beforeEach(() => newDo(OPEN));
  const refused = async (error: string, detail: string | null) => {
    const told = { ok: false, error, ...(detail === null ? {} : { detail }) };
    expect(await openCall(body())).toMatchObject({ ...told, stage: "dry_run" });
    const out = await openCall(body({ apply: true }));
    expect(out).toMatchObject({ ...told, stage: "job", item_outcome: "failed" });
    expect(repoWrites()).toEqual([]);
    expect(prod.calls).toEqual([]);
    expect(state().alerts.filter((a) => a.kind === "job_failed")).toHaveLength(1);
  };
  const fresh = (opts: Parameters<typeof seed>[0]) => {
    storage = memoryState();
    newDo(OPEN);
    seed(opts);
  };

  it("a row of themes-manifest.json without a directory counts as there", async () => {
    seed({ manifest: '[{"slug":"alpha"},{"slug":"beta"}]\n' });
    await refused("theme_not_new", "alpha");
  });

  it("an entry of the alias file that names both, whichever is the key", async () => {
    for (const entry of [
      { alpha: ["BETA"] },
      { beta: ["x", "Alpha"] },
      { gamma: ["Alphas", "beta"] },
    ]) {
      fresh({ aliases: JSON.stringify({ _doc: "text", ...entry }) });
      await refused("theme_alias_published", "beta");
    }
  });

  it("the same name in the plural, or a published theme only the manifest lists", async () => {
    fresh({ atT: { [theme("alphas")]: lineage(1, 0) } });
    await refused("theme_alias_published", "alphas");
    fresh({ manifest: '[{"slug":"al-pha"}]' });
    await refused("theme_alias_published", "al-pha");
  });

  it("topic words, and an entry without a published theme, are no reason", async () => {
    seed({
      aliases: JSON.stringify({
        alpha: ["Gamma"],
        delta: ["beta"],
        _topic_terms: { alpha: ["beta"] },
      }),
    });
    expect(await openCall(body())).toMatchObject({ error: "dry_run" });
    expect(await openCall(body({ apply: true }))).toMatchObject({ ok: true });
  });

  it("an alias or manifest that is missing or malformed refuses", async () => {
    for (const aliases of [null, "{", "[]", "null", '{"x":"beta"}', '{"x":[1]}']) {
      fresh({ aliases });
      await refused("theme_tree_unreadable", null);
    }
    // The directory is there, only the alias file is not.
    fresh({ aliases: null, unserved: { "data/config/other.json": "{}\n" } });
    await refused("theme_tree_unreadable", "no theme_aliases.json");
    for (const manifest of ["{", '{"themes":["beta"]}', '[{"theme":"beta"}]', "[null]"]) {
      fresh({ manifest });
      await refused("theme_tree_unreadable", "themes-manifest.json");
    }
  });

  it("an alias that lands between T and the update sends no update", async () => {
    seed();
    const out = await openCall(body({ apply: true }), {
      between: (step) => {
        if (step === "prepared")
          gh.refs.set("heads/develop", gh.seedCommit([T], { [ALIASES]: '{"alpha":["beta"]}' }));
      },
    });
    expect(out).toMatchObject({ error: "theme_alias_published", item_outcome: "failed" });
    expect(refWrites()).toEqual([]);
  });
});

describe("#1108 (design 57 §19.9.10): nor a theme on the block list", () => {
  beforeEach(() => newDo(OPEN));
  const FILE = "theme_suppressions.json";
  const fresh = (opts: Parameters<typeof seed>[0]) => {
    storage = memoryState();
    newDo(OPEN);
    seed(opts);
  };
  const refused = async (error: string, detail: string) => {
    const told = { ok: false, error, detail };
    expect(await openCall(body())).toMatchObject({ ...told, stage: "dry_run" });
    const out = await openCall(body({ apply: true }));
    expect(out).toMatchObject({ ...told, stage: "job", item_outcome: "failed" });
    expect(repoWrites()).toEqual([]);
    expect(prod.calls).toEqual([]);
  };

  it("at T: the slug itself, its plural, or an alias of it; the detail names the file only", async () => {
    fresh({ suppressions: blockList("alpha") });
    await refused("theme_suppressed", FILE);
    fresh({ suppressions: blockList("alphas") });
    await refused("theme_suppressed", FILE);
    fresh({ suppressions: blockList("gamma-ray"), aliases: '{"Gamma Ray":["Alpha"]}' });
    await refused("theme_suppressed", FILE);
    // Published under another name AND listed: refused as listed, not pointed to the other name.
    fresh({ suppressions: blockList("alpha"), aliases: '{"alpha":["beta"]}' });
    await refused("theme_suppressed", FILE);
  });

  it("another theme on the list is no reason", async () => {
    seed({ suppressions: blockList("gamma") });
    expect(await openCall(body({ apply: true }))).toMatchObject({ ok: true });
  });

  it("missing or malformed: nothing is published", async () => {
    fresh({ suppressions: null });
    await refused("theme_tree_unreadable", `no ${FILE}`);
    for (const suppressions of ["{", "[]", "{}", blockList("x").replace('"date"', '"slug"')]) {
      fresh({ suppressions });
      await refused("theme_tree_unreadable", FILE);
    }
  });

  it("read again at develop's tip right before the update: listed or unreadable sends none", async () => {
    for (const [content, error] of [
      [blockList("alpha"), "theme_suppressed"],
      ["{", "theme_tree_unreadable"],
    ] as const) {
      fresh({});
      const out = await openCall(body({ apply: true }), {
        between: (step) => {
          if (step === "prepared")
            gh.refs.set("heads/develop", gh.seedCommit([T], { [SUPPRESSIONS]: content }));
        },
      });
      expect(out).toMatchObject({ ok: false, error, item_outcome: "failed" });
      expect(refWrites()).toEqual([]);
    }
  });
});

describe("#1067 before the drill: every apply leaves its audit lines", () => {
  const lines = () => logs.filter((l) => l.startsWith("publisher prod-publish apply: "));
  const WHAT = `publisher prod-publish apply: req-1 theme=alpha run=${V_RUN}`;
  const audit = (m: string) => {
    logs.push(m);
  };

  it("through the route: a start and an end; the dry run and a bad body: none", async () => {
    seed();
    await post(body());
    await post(body({ apply: true, request_id: "a/b" }));
    expect(lines()).toEqual([]);
    const r = await post(body({ apply: true }));
    expect(lines()).toEqual([
      `${WHAT} start`,
      `${WHAT} published version=${String(r.json.version_id)} commit=${String(r.json.commit_sha)}`,
    ]);
  });

  it("closed again: a start and an end", async () => {
    seed();
    await openCall(body({ apply: true }), { audit, channels: STAGE3_CHANNELS });
    expect(lines()).toEqual([
      `${WHAT} start`,
      `${WHAT} not published stage=closed error=prod_channel_closed`,
    ]);
  });

  it("open: published, refused and a call that threw", async () => {
    newDo(OPEN);
    seed();
    crashAt = "claim_request";
    await expect(openCall(body({ apply: true }), { audit })).rejects.toThrow();
    expect(lines()).toEqual([`${WHAT} start`, `${WHAT} threw (unexpected)`]);
    newDo(OPEN);
    logs = [];
    const out = await openCall(body({ apply: true }), { audit });
    if (!out.ok) throw new Error(out.error);
    expect(lines()).toEqual([
      `${WHAT} start`,
      `${WHAT} published version=${out.version_id} commit=${out.commit_sha}`,
    ]);
    logs = [];
    shadow.set(V_MANIFEST, " ".repeat(65 * 1024)); // its detail names a private key
    const req2 = body({ apply: true, request_id: "req-2" });
    expect(await openCall(req2, { audit })).toMatchObject({ error: "too_large" });
    expect(lines()[1]).toContain("not published stage=job error=too_large item=failed");
  });
});

describe("#1073: the shadow jobs' claim takes shadow items only", () => {
  let n = 0;
  const ctx = (now: number, channels: readonly Channel[] = OPEN): RuleContext => ({
    now,
    newId: () => `id${n++}`,
    channels,
  });
  const publish = (channel: Channel, id: string, now: number) => ({
    kind: "publish" as const,
    channel,
    request_id: id,
    payload: { slug: "alpha", event_time: iso(now) },
  });

  it("prod items first in line are neither taken nor touched; the order inside shadow holds", () => {
    const s = emptyPublisherState();
    const c = ctx(A_START);
    enqueue(s, c, publish("prod", "p-1", A_START), { container: true });
    enqueueRebuild(s, c, "prod", null, "test");
    enqueue(s, c, { kind: "ingest", channel: "shadow", payload: {} });
    const prodItems = () =>
      JSON.stringify(Object.values(s.queue).filter((i) => i.channel === "prod"));
    const before = prodItems();
    // The ingest no longer waits behind prod's publish and rebuild.
    const first = claim(s, c, "shadow").body as { item: { kind: string; channel: string } };
    expect(first.item).toMatchObject({ kind: "ingest", channel: "shadow" });
    expect(prodItems()).toBe(before);
    // One lease for the whole queue, still.
    expect(claim(s, c, "shadow").body).toMatchObject({ item: null, reason: "busy" });
  });

  it("only prod items: empty; without a channel the claim is what it was; a closed channel is 400", () => {
    const s = emptyPublisherState();
    const c = ctx(A_START);
    enqueue(s, c, publish("prod", "p-1", A_START), { container: true });
    expect(claim(s, c, "shadow").body).toMatchObject({ item: null, reason: "empty" });
    for (const bad of ["other", "", null, 1])
      expect(claim(s, c, bad)).toMatchObject({ status: 400 });
    expect(claim(s, ctx(A_START, ["shadow"]), "prod")).toMatchObject({ status: 400 });
    expect((claim(s, c).body as { item: unknown }).item).toMatchObject({ channel: "prod" });
  });

  it("with shadow items only (today), the answer and every row equal the unfiltered claim's", () => {
    const run = (channel?: string) => {
      n = 0;
      const s = emptyPublisherState();
      const answers: unknown[] = [];
      let now = A_START;
      const step = () => ctx(now, ["shadow"]);
      enqueue(s, step(), { kind: "ingest", channel: "shadow", payload: {} });
      enqueue(s, step(), publish("shadow", "s-1", now), { container: true });
      enqueueRebuild(s, step(), "shadow", null, "test");
      for (let i = 0; i < 4; i += 1) {
        answers.push(claim(s, step(), channel));
        now += 16 * MIN; // the lease runs out, the next claim reclaims
      }
      return { s, answers };
    };
    expect(run("shadow")).toEqual(run());
  });
});

describe("#1073: the outside calls of one request (Workers limit: 10,000)", () => {
  it("a release of 70 files, about 12 MB: the dry run and apply stay far below", async () => {
    const pad = "x".repeat(200 * 1024);
    const others = Object.fromEntries(
      Array.from({ length: 62 }, (_, i) => [theme(`t${i}`), lineage(5, 5, `${i}${pad}`)]),
    );
    const alpha = {
      [ALPHA]: lineage(400, 2000, "y".repeat(900 * 1024)),
      [theme("alpha", "new-papers.json")]: '{"a":1}\n',
      [theme("alpha", "code-links.json")]: '{"b":1}\n',
      [theme("alpha", "feed.xml")]: "<feed/>\n",
    };
    seed({ atT: others, alpha });
    newDo(OPEN);
    const measure = async (payload: unknown) => {
      ops = [];
      gh.requests.length = 0;
      shadow.calls = [];
      prod.calls = [];
      const cpu = process.cpuUsage();
      const out = await openCall(payload);
      const used = process.cpuUsage(cpu);
      const total = outsideCalls();
      console.log(
        `#1073 ${"stage" in out ? out.stage : "apply"}: ${total} calls (do ${ops.length}, github ${gh.requests.length}, r2 ${shadow.calls.length + prod.calls.length}), cpu ${Math.round((used.user + used.system) / 1000)} ms with the fakes`,
      );
      return { out, total };
    };
    const dry = await measure(body());
    expect(dry.out).toMatchObject({ error: "dry_run", plan: { files: 70 } });
    expect(dry.total).toBeLessThan(130);
    // The first prod publish copies every object to the prod bucket.
    const applied = await measure(body({ apply: true }));
    expect(applied.out).toMatchObject({ ok: true });
    expect(prod.data.size).toBe(71);
    expect(applied.total).toBeLessThan(500);
  });
});
