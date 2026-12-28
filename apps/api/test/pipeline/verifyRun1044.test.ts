// #1044 (design 57 §19.6 PR-d, D-57-31 / D-57-32): the VERIFY run, as the
// pipeline Worker sees it.
//  - the start body's `gate` {mode: "verify", tip, tree, code: "image",
//    verify_run, verify_slot, verify_manifest} (strict; no CLI args or
//    switches; the image form only; never itself) → the wrapper's env (only
//    the mode: the source stays in the DO's record) and ONLY codeload;
//  - the start resolves A from R2 (A's DO-written run manifest + release):
//    A missing / still running / failed / refused / not this T / not a plain
//    theme build is refused with nothing written (each refusal tested);
//  - the run-result host serves only A's pinned release (sha256) and the
//    objects it names (CX7), only before V's gate phase;
//  - V's release / gate.json / run manifest carry the DO's marker (CX8: no
//    Container request can set or change it), and only when the gated
//    candidate is A's byte for byte (CX7); a retry V' against the same A works
//    after A's slot was reused (CX10); an old or drifted image writes no
//    release (CX9);
//  - the shadow readers and the Publisher's manifest check refuse a verify
//    release (and a half marker); the publish / ingest / replay forms are
//    unchanged.

import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SERVED_REPO_PREFIX } from "@paperpilot/core/served-paths";
import { describe, expect, it, vi } from "vitest";
import {
  PIPELINE_GATE_CODE_ENV,
  PIPELINE_GATE_MODE_ENV,
  PIPELINE_GATE_MODE_VERIFY,
  type PipelineEnv,
  type PipelineRunSpec,
  parseFeatures,
  parseRunSpec,
  parseStoredFeatures,
  pipelineContainerEnv,
} from "../../src/pipeline/container-env.js";
import {
  type ContainerControl,
  type PipelineRunRecord,
  pipelineStatus,
  type RunStore,
  recordRunSummary,
  startPipelineRun,
} from "../../src/pipeline/container-run.js";
import { recordRunImageCode } from "../../src/pipeline/run-code.js";
import {
  finalizeShadowManifest,
  InflightOutputs,
  recordRunOutput,
  type ShadowBucket,
  sha256Hex,
} from "../../src/pipeline/run-output.js";
import {
  finalizeShadowRelease,
  PIPELINE_RELEASE_MAX_OBJECT_BYTES,
  type ReleaseDraft,
  recordReleaseDraft,
  recordReleaseObject,
  releaseFilesDigest,
  releaseStatus,
} from "../../src/pipeline/run-release.js";
import {
  type GateVerdictSummary,
  parseGateVerdictSummary,
  parseRunSummary,
  RUN_SUMMARY_SCHEMA,
  type RunSummary,
} from "../../src/pipeline/run-result.js";
import {
  PIPELINE_VERIFY_MANIFEST_PATH,
  PIPELINE_VERIFY_OBJECT_PREFIX,
  serveVerifySource,
  VERIFY_OBJECT_MAX_BYTES,
  verifySourceForRun,
} from "../../src/pipeline/run-verify.js";
import { checkVersionManifest } from "../../src/publisher/manifest-check.js";
import {
  hasVerifyMarker,
  loadShadowRunRelease,
  ShadowBuildRefusal,
} from "../../src/publisher/shadow-build.js";

vi.setConfig({ testTimeout: 60_000 });

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const pipelineModule = async <T>(rel: string) =>
  (await import(/* @vite-ignore */ pathToFileURL(join(repoRoot, rel)).href)) as T;

const ENV: PipelineEnv = {
  EGRESS_S2_API_KEY: "s2-secret-AAAA1111",
  PACER_TOKEN: "pacer-secret-EEEE5555",
  EGRESS_PACER_ORIGIN: "https://paperpilot-themes.example.workers.dev",
};
const TIP = "a1".repeat(20);
const TREE = "b2".repeat(20);
const GATED_TREE = "e5".repeat(20);
const CODE = "c0".repeat(32);
const A_RUN = "theme-a-1044";
const V_RUN = "verify-v-1044";
const A_STARTED = Date.parse("2026-12-28T01:00:00Z");
const PUB = SERVED_REPO_PREFIX;
const enc = (s: string) => new TextEncoder().encode(s);
const THEME = `${PUB}themes/speculative-decoding/lineage.json`;
const AGG_Q = `${PUB}themes/_quality.json`;
const A_BYTES: Record<string, Uint8Array> = {
  [`${PUB}lineage-quality-v1.json`]: enc('{"rows":[]}\n'),
  [`${PUB}themes/themes-manifest.json`]: enc('{"themes":["speculative-decoding"]}\n'),
  [AGG_Q]: enc('{"generated_at":"2026-12-28T01:00:00Z"}\n'),
  [THEME]: enc('{"nodes":[1],"edges":[]}\n'),
};

// ------------------------------------------------------------ fakes

function container() {
  const calls: Array<[string, ...unknown[]]> = [];
  let running = false;
  const c: ContainerControl & { calls: typeof calls } = {
    calls,
    get running() {
      return running;
    },
    images: { base: "registry.cloudflare.com/x@sha256:1" },
    start(options) {
      calls.push(["start", options]);
      running = true;
    },
    monitor: () => new Promise<void>(() => {}),
    destroy: async () => {
      running = false;
    },
    setInactivityTimeout: async () => {},
    interceptOutboundHttp: async (addr, b) => {
      calls.push(["http", addr, b]);
    },
    interceptOutboundHttps: async (addr, b) => {
      calls.push(["https", addr, b]);
    },
    interceptAllOutboundHttp: async (b) => {
      calls.push(["all-http", b]);
    },
  };
  return c;
}

function memoryStore(initial: PipelineRunRecord | null = null) {
  let record: PipelineRunRecord | null = initial;
  const consumed: string[] = [];
  const store: RunStore & { peek: () => PipelineRunRecord | null; consumed: string[] } = {
    get: async () => record,
    put: async (r) => {
      record = structuredClone(r);
    },
    clear: async () => {
      record = null;
    },
    setAlarm: async () => {},
    deleteAlarm: async () => {},
    consumeRunId: async (id) => {
      consumed.push(id);
    },
    runIdConsumed: async () => false,
    peek: () => record,
    consumed,
  };
  return store;
}

const entrypoints = {
  egressFor: (host: string) => ({ registeredHost: host }) as unknown as Fetcher,
  deny: { deny: true } as unknown as Fetcher,
  runResult: (runId: string) => ({ runResult: runId }) as unknown as Fetcher,
};

/** An R2 stand-in with put (create-only), get, head, list and per-key metadata. */
function fakeBucket() {
  const objects = new Map<string, { bytes: Uint8Array; meta?: Record<string, string> }>();
  let failGet = false;
  const bucket = {
    objects,
    failGets(on: boolean) {
      failGet = on;
    },
    text: (k: string) => {
      const o = objects.get(k);
      return o === undefined ? undefined : new TextDecoder().decode(o.bytes);
    },
    keys: () => [...objects.keys()],
    set(key: string, bytes: Uint8Array) {
      objects.set(key, { bytes });
    },
    async put(
      key: string,
      value: ArrayBuffer | Uint8Array | string,
      options?: { onlyIf?: Headers; customMetadata?: Record<string, string> },
    ) {
      const onlyIf = options?.onlyIf;
      if (onlyIf instanceof Headers && onlyIf.get("if-none-match") === "*" && objects.has(key))
        return null;
      const bytes = typeof value === "string" ? enc(value) : new Uint8Array(value as ArrayBuffer);
      objects.set(key, {
        bytes,
        ...(options?.customMetadata ? { meta: options.customMetadata } : {}),
      });
      return {};
    },
    async get(key: string) {
      if (failGet) throw new Error("r2 down");
      const o = objects.get(key);
      if (o === undefined) return null;
      return {
        size: o.bytes.byteLength,
        body: new Response(new Uint8Array(o.bytes)).body!,
        customMetadata: o.meta,
        text: async () => new TextDecoder().decode(o.bytes),
        arrayBuffer: async () => o.bytes.slice().buffer,
      };
    },
    async head(key: string) {
      const o = objects.get(key);
      return o === undefined ? null : { size: o.bytes.byteLength, customMetadata: o.meta };
    },
    list: async ({ prefix }: { prefix: string }) => ({
      objects: [...objects.keys()].filter((k) => k.startsWith(prefix)),
    }),
  };
  return bucket;
}
type Bucket = ReturnType<typeof fakeBucket>;

const verdictOf = (over: Partial<GateVerdictSummary> = {}): GateVerdictSummary => ({
  verdict: "pass",
  mode: "publish",
  failures: 0,
  attributed: 0,
  first_failed: null,
  changed: true,
  tree: GATED_TREE,
  files_sha256: "0".repeat(64),
  ms: 70_000,
  reason: null,
  tarball_bytes: 210_000_000,
  unpacked_bytes: 706_000_000,
  fetch_ms: 40_000,
  restore_ms: 20_000,
  gate_ms: 10_000,
  overlap: false,
  retried: false,
  wait_ms: null,
  ...over,
});
const summaryOf = (gv: GateVerdictSummary, over: Partial<RunSummary> = {}): RunSummary => ({
  schema: RUN_SUMMARY_SCHEMA,
  exitCode: 0,
  status: null,
  nodes: null,
  edges: null,
  gate: null,
  duration: 70_500,
  gate_verdict: gv,
  image_code: CODE,
  ...over,
});

async function draftOf(bytes: Record<string, Uint8Array>): Promise<ReleaseDraft> {
  const files: Record<string, string> = {};
  for (const p of Object.keys(bytes).sort()) files[p] = await sha256Hex(bytes[p]!);
  return {
    schema: "pipeline-release-draft-v1",
    tip: TIP,
    tree: GATED_TREE,
    files_sha256: await releaseFilesDigest(files),
    files,
    inputs: {},
    as_of: "2026-12-28T01:05:00Z",
    as_of_inputs: { event_time: "2026-12-28T01:05:00Z", tip_as_of: null },
    removed: [],
  };
}

/** Runs one gated run through the DO's own code paths: objects, draft, summary, release, run manifest. */
async function gatedRun(
  bucket: Bucket,
  rec: PipelineRunRecord,
  bytes: Record<string, Uint8Array>,
  opts: { verdict?: Partial<GateVerdictSummary>; summary?: Partial<RunSummary> } = {},
) {
  const store = memoryStore(rec);
  if (rec.gate?.code === "image")
    expect(await recordRunImageCode(store, rec.runId, CODE, () => 1)).toMatchObject({ ok: true });
  for (const b of Object.values(bytes)) {
    const r = await recordReleaseObject({ store, bucket }, rec.runId, await sha256Hex(b), b);
    expect(r.ok).toBe(true);
  }
  const draft = await draftOf(bytes);
  expect(await recordReleaseDraft(store, rec.runId, draft)).toEqual({ ok: true });
  const gv = verdictOf({ files_sha256: draft.files_sha256, ...opts.verdict });
  expect(await recordRunSummary(store, rec.runId, summaryOf(gv, opts.summary))).toEqual({
    ok: true,
  });
  const deps = {
    store,
    bucket,
    inflight: new InflightOutputs(),
    now: () => rec.startedAt + 60_000,
  };
  const out = await finalizeShadowRelease(deps, rec.runId);
  await finalizeShadowManifest(deps, rec.runId);
  return { out, store, draft };
}

const aRecord = (features?: Record<string, string>): PipelineRunRecord => ({
  runId: A_RUN,
  lane: "quick",
  startedAt: A_STARTED,
  slot: "shadow-0",
  gate: { tip: TIP, tree: TREE, code: "image" },
  int8Kernel: "x64-vnni",
  ...(features ? { features } : {}),
});

/** Theme build A, its release and run manifest written by the DO's code. */
async function themeBuildA(bucket: Bucket, features?: Record<string, string>) {
  const r = await gatedRun(bucket, aRecord(features), A_BYTES);
  expect(r.out).toMatchObject({ state: "written" });
  return { key: r.out!.key!, draft: r.draft };
}

/**
 * Theme build A started through the REAL start (parseRunSpec: the body's int
 * features are JSON numbers; startPipelineRun stores the parsed all-string
 * form in the run record and so in A's run manifest), then the DO's own code
 * paths. The hand-written string records above never went through the parser.
 */
async function themeBuildAStarted(bucket: Bucket, features: Record<string, unknown>) {
  const c = container();
  const store = memoryStore();
  const started = await startPipelineRun(
    {
      container: c,
      entrypoints,
      store,
      env: ENV,
      gate: { starting: false },
      now: () => A_STARTED,
      bucket,
    },
    {
      ...specOf({
        runId: A_RUN,
        lane: "quick",
        args: [],
        features,
        gate: { tip: TIP, tree: TREE, code: "image" },
      }),
      slot: "shadow-0",
    },
  );
  expect(started.status).toBe(202);
  const rec = { ...store.peek()!, int8Kernel: "x64-vnni" as const };
  const r = await gatedRun(bucket, rec, A_BYTES);
  expect(r.out).toMatchObject({ state: "written" });
  return { key: r.out!.key!, draft: r.draft };
}

const VERIFY = (key: string, over: Record<string, unknown> = {}) => ({
  mode: "verify",
  tip: TIP,
  tree: TREE,
  code: "image",
  verify_run: A_RUN,
  verify_slot: "shadow-0",
  verify_manifest: key,
  ...over,
});
const BODY = { runId: V_RUN, lane: "background", args: [] as string[] };
const specOf = (body: unknown): PipelineRunSpec => {
  const r = parseRunSpec(body);
  if (!r.ok) throw new Error(r.error);
  return r.spec;
};

async function startV(
  bucket: Bucket,
  gate: Record<string, unknown>,
  runId = V_RUN,
  slot = "shadow-1",
) {
  const c = container();
  const store = memoryStore();
  const r = await startPipelineRun(
    { container: c, entrypoints, store, env: ENV, gate: { starting: false }, now: () => 5, bucket },
    { ...specOf({ ...BODY, runId, gate }), slot: slot as "shadow-1" },
  );
  return { r, c, store };
}

// ------------------------------------------------------------ the start body

describe("#1044: the start body's verify gate", () => {
  const KEY = "releases/shadow/20261228T010000Z-v-20261228T010000Z-abc123.json";
  it("accepts exactly the verify form with the image code; refuses every other shape", () => {
    expect(parseRunSpec({ ...BODY, gate: VERIFY(KEY) })).toEqual({
      ok: true,
      spec: {
        runId: V_RUN,
        lane: "background",
        args: [],
        gate: {
          mode: "verify",
          tip: TIP,
          tree: TREE,
          code: "image",
          verify_run: A_RUN,
          verify_slot: "shadow-0",
          verify_manifest: KEY,
        },
      },
    });
    for (const over of [
      { verify_run: undefined },
      { verify_run: "bad id!" },
      { verify_slot: "shadow-2" },
      { verify_manifest: "releases/shadow/x.json" },
      { verify_manifest: `../${KEY}` },
      { overlap: false },
      { promoted: TIP },
      { cursor: TIP },
      { code: "tree!" },
    ])
      expect(parseRunSpec({ ...BODY, gate: VERIFY(KEY, over) }), JSON.stringify(over)).toEqual({
        ok: false,
        error: "invalid_gate",
      });
    const noCode = { ...VERIFY(KEY) } as Record<string, unknown>;
    delete noCode.code;
    expect(parseRunSpec({ ...BODY, gate: noCode })).toEqual({
      ok: false,
      error: "verify_needs_image",
    });
    expect(parseRunSpec({ ...BODY, gate: VERIFY(KEY, { code: "tree" }) })).toEqual({
      ok: false,
      error: "verify_needs_image",
    });
    expect(parseRunSpec({ ...BODY, args: ["--theme", "X"], gate: VERIFY(KEY) })).toEqual({
      ok: false,
      error: "verify_with_args",
    });
    expect(parseRunSpec({ ...BODY, features: { arxiv_html: "on" }, gate: VERIFY(KEY) })).toEqual({
      ok: false,
      error: "verify_with_args",
    });
    expect(parseRunSpec({ ...BODY, runId: A_RUN, gate: VERIFY(KEY) })).toEqual({
      ok: false,
      error: "verify_self",
    });
  });

  it("the env names only the mode (pinned to the wrapper's, which reads it back); A stays in the DO", async () => {
    const w = await pipelineModule<{
      RUN_GATE_MODE_VERIFY: string;
      RUN_VERIFY_MANIFEST_PATH: string;
      RUN_VERIFY_OBJECT_PREFIX: string;
      GATE_ERROR_REASONS: readonly string[];
      verifyGateRequest(env: Record<string, string | undefined>): unknown;
      ingestGateRequest(env: Record<string, string | undefined>): unknown;
    }>("apps/pipeline/src/lineage/theme/containerGate.ts");
    expect(PIPELINE_GATE_MODE_VERIFY).toBe(w.RUN_GATE_MODE_VERIFY);
    expect(PIPELINE_VERIFY_MANIFEST_PATH).toBe(w.RUN_VERIFY_MANIFEST_PATH);
    expect(PIPELINE_VERIFY_OBJECT_PREFIX).toBe(w.RUN_VERIFY_OBJECT_PREFIX);
    const env = pipelineContainerEnv(ENV, specOf({ ...BODY, gate: VERIFY(KEY) }));
    if (!env.ok) throw new Error(env.error);
    expect(env.env[PIPELINE_GATE_MODE_ENV]).toBe("verify");
    expect(env.env[PIPELINE_GATE_CODE_ENV]).toBe("image");
    const text = JSON.stringify(env.env);
    for (const leak of [A_RUN, KEY, "shadow-0"]) expect(text).not.toContain(leak);
    expect(w.verifyGateRequest(env.env)).toEqual({ tip: TIP, tree: TREE });
    expect(w.ingestGateRequest(env.env)).toBeNull();
  });

  it("the publish, ingest and replay forms' env is unchanged (no verify name)", () => {
    for (const gate of [
      { tip: TIP, tree: TREE },
      { tip: TIP, tree: TREE, code: "image" },
      { mode: "ingest", tip: TIP, tree: TREE, cursor: TIP, cursor_tree: TREE },
      {
        mode: "replay",
        tip: TIP,
        tree: TREE,
        promoted: GATED_TREE,
        promoted_tree: CODE.slice(0, 40),
      },
    ]) {
      const args = gate.mode === undefined ? ["--theme", "X"] : [];
      const env = pipelineContainerEnv(ENV, specOf({ ...BODY, args, gate }));
      if (!env.ok) throw new Error(env.error);
      expect(Object.values(env.env)).not.toContain("verify");
      expect(Object.keys(env.env).some((k) => k.includes("VERIFY"))).toBe(false);
    }
  });
});

// ------------------------------------------------------------ the start resolves A

describe("#1044: the start resolves A from R2 (refusals write nothing)", () => {
  it("a passing theme build A: 202, only codeload, the DO records the marker (A's features, shadow-only ones)", async () => {
    const bucket = fakeBucket();
    const { key, draft } = await themeBuildA(bucket, {
      arxiv_html: "on",
      s2_readahead_early: "on",
    });
    const { r, c, store } = await startV(bucket, VERIFY(key));
    expect(r.status).toBe(202);
    expect(c.calls.filter((x) => x[0] === "https").map((x) => x[1])).toEqual([
      "codeload.github.com",
      "*",
    ]);
    const rec = store.peek()!;
    expect(rec.gate).toMatchObject({ mode: "verify", verify_run: A_RUN, verify_manifest: key });
    expect(rec.verify).toEqual({
      run: A_RUN,
      slot: "shadow-0",
      manifest_key: key,
      manifest_sha256: await sha256Hex(bucket.objects.get(key)!.bytes),
      tree: GATED_TREE,
      files_sha256: draft.files_sha256,
      features: { arxiv_html: "on", s2_readahead_early: "on" },
      shadow_only: ["s2_readahead_early"],
      int8_kernel: "x64-vnni",
    });
    // an `off` shadow-only switch is not counted as used
    const b2 = fakeBucket();
    const a2 = await themeBuildA(b2, { s2_readahead_early: "off" });
    const v2 = await startV(b2, VERIFY(a2.key));
    expect(v2.store.peek()!.verify!.shadow_only).toEqual([]);
  });

  it("review M1: an A started through parseRunSpec with an int feature is accepted (the stored form is all strings)", async () => {
    const bucket = fakeBucket();
    const { key } = await themeBuildAStarted(bucket, {
      arxiv_html: "on",
      arxiv_html_max_fetches: 40,
      crossref_references: "on",
      dblp_venues: "on",
      s2_descendant_search: "off",
    });
    // what A's DO stored: every value a string
    const rm = JSON.parse(bucket.text(`shadow/shadow-0/${A_RUN}/manifest.json`)!);
    expect(rm.features).toEqual({
      arxiv_html: "on",
      arxiv_html_max_fetches: "40",
      crossref_references: "on",
      dblp_venues: "on",
      s2_descendant_search: "off",
    });
    const { r, store } = await startV(bucket, VERIFY(key));
    expect(r.status).toBe(202);
    expect(store.peek()!.verify).toMatchObject({
      features: rm.features,
      shadow_only: [],
    });
    // a shadow-only switch A ran with is recorded in shadow_only
    const b2 = fakeBucket();
    const a2 = await themeBuildAStarted(b2, {
      arxiv_html_max_fetches: 120,
      s2_readahead_early: "on",
    });
    const v2 = await startV(b2, VERIFY(a2.key));
    expect(v2.r.status).toBe(202);
    expect(v2.store.peek()!.verify).toMatchObject({
      features: { arxiv_html_max_fetches: "120", s2_readahead_early: "on" },
      shadow_only: ["s2_readahead_early"],
    });
    // the same bytes as a start BODY are the other form: the two parsers differ on purpose
    expect(parseFeatures(rm.features)).toBeNull();
    expect(parseStoredFeatures(rm.features)).toEqual(rm.features);
  });

  it("parseStoredFeatures: only the stored all-string form; the start body's form and anything out of bounds is refused", () => {
    expect(parseStoredFeatures(undefined)).toEqual({});
    expect(parseStoredFeatures({})).toEqual({});
    const stored = { arxiv_html: "off", arxiv_html_max_fetches: "1", s2_readahead_early: "on" };
    expect(parseStoredFeatures(stored)).toEqual(stored);
    expect(parseStoredFeatures({ arxiv_html_max_fetches: "120" })).toEqual({
      arxiv_html_max_fetches: "120",
    });
    for (const bad of [
      null,
      "on",
      [],
      new Map(),
      Object.create(null),
      { __proto__x: "on" },
      { toString: "on" },
      { unknown_feature: "on" },
      { arxiv_html: "yes" },
      { arxiv_html: true },
      { arxiv_html: 1 },
      { arxiv_html_max_fetches: 40 },
      { arxiv_html_max_fetches: "0" },
      { arxiv_html_max_fetches: "040" },
      { arxiv_html_max_fetches: "121" },
      { arxiv_html_max_fetches: "10000" },
      { arxiv_html_max_fetches: "1e2" },
      { arxiv_html_max_fetches: "4.0" },
      { arxiv_html_max_fetches: " 4" },
      { arxiv_html_max_fetches: "" },
    ])
      expect(parseStoredFeatures(bad), JSON.stringify(bad)).toBeNull();
  });

  it("review M1: A's stored features that are not a valid stored form are verify_source_invalid", async () => {
    for (const features of [
      { arxiv_html_max_fetches: 40 },
      { arxiv_html_max_fetches: "121" },
      { arxiv_html: "maybe" },
      { not_a_feature: "on" },
    ]) {
      const bucket = fakeBucket();
      const { key } = await themeBuildA(bucket);
      const mk = `shadow/shadow-0/${A_RUN}/manifest.json`;
      bucket.set(mk, enc(JSON.stringify({ ...JSON.parse(bucket.text(mk)!), features })));
      const { r, store } = await startV(bucket, VERIFY(key));
      expect(r, JSON.stringify(features)).toEqual({
        status: 422,
        body: { ok: false, error: "verify_source_invalid" },
      });
      expect(store.peek()).toBeNull();
    }
  });

  const refused = async (
    bucket: Bucket,
    gate: Record<string, unknown>,
    status: number,
    error: string,
  ) => {
    const { r, c, store } = await startV(bucket, gate);
    expect(r, error).toEqual({ status, body: { ok: false, error } });
    expect(store.peek(), error).toBeNull();
    expect(store.consumed, error).toEqual([]);
    expect(c.calls, error).toEqual([]);
  };

  it("A missing / not ended with a summary (no run manifest): verify_source_missing", async () => {
    const bucket = fakeBucket();
    await refused(
      bucket,
      VERIFY("releases/shadow/20261228T010000Z-v-20261228T010000Z-abc123.json"),
      409,
      "verify_source_missing",
    );
    // A still running: objects and draft stored, no summary yet
    const store = memoryStore(aRecord());
    for (const b of Object.values(A_BYTES))
      await recordReleaseObject({ store, bucket }, A_RUN, await sha256Hex(b), b);
    await refused(
      bucket,
      VERIFY("releases/shadow/20261228T010000Z-v-20261228T010000Z-abc123.json"),
      409,
      "verify_source_missing",
    );
  });

  it("A failed or its gate did not pass: verify_source_not_passed; A passed but its release was skipped: verify_source_release_skipped", async () => {
    for (const [why, opts, error] of [
      ["exit 1", { summary: { exitCode: 1 } }, "verify_source_not_passed"],
      [
        "gate fail",
        { verdict: { verdict: "fail", failures: 1, first_failed: "G3" } },
        "verify_source_not_passed",
      ],
      [
        "release skipped (gate_code_unconfirmed)",
        { summary: { image_code: "d".repeat(64) } },
        "verify_source_release_skipped",
      ],
    ] as const) {
      const bucket = fakeBucket();
      const a = await gatedRun(bucket, aRecord(), A_BYTES, opts as never);
      // exit 1 with a passing gate still writes A's release: the run
      // manifest's exit code is what refuses it; the others write none.
      if (why === "exit 1") expect(a.out?.state, why).toBe("written");
      else expect(a.out?.state, why).toBe("skipped");
      const { versionId, key } = await (
        await import("../../src/pipeline/run-release.js")
      ).releaseIdentity("shadow-0", A_RUN, A_STARTED);
      expect(versionId).toBeTruthy();
      await refused(bucket, VERIFY(key), 409, error);
    }
  });

  it("the key is not A's, A gated another T, or A's files are not its verdict's: verify_source_mismatch", async () => {
    const bucket = fakeBucket();
    const { key } = await themeBuildA(bucket);
    await refused(
      bucket,
      VERIFY("releases/shadow/20261228T010000Z-v-20261228T010000Z-abc123.json"),
      409,
      "verify_source_mismatch",
    );
    await refused(bucket, VERIFY(key, { tip: "f".repeat(40) }), 409, "verify_source_mismatch");
    // A's release on another slot's name (the slot is part of the key)
    await refused(bucket, VERIFY(key, { verify_slot: "shadow-1" }), 409, "verify_source_missing");
    // the release's files rewritten (not A's verdict's digest)
    const m = JSON.parse(bucket.text(key)!);
    m.files[THEME].sha256 = "9".repeat(64);
    bucket.set(key, enc(JSON.stringify(m)));
    await refused(bucket, VERIFY(key), 409, "verify_source_mismatch");
  });

  it("A is not a plain theme build (replay / verify / ingest / removals / malformed): verify_source_invalid", async () => {
    for (const mutate of [
      (m: Record<string, unknown>) => {
        m.replay = { promoted: TIP, promoted_tree: TREE };
      },
      (m: Record<string, unknown>) => {
        m.verify = { run: "x" };
      },
      (m: Record<string, unknown>) => {
        m.kind = "ingest";
      },
      (m: Record<string, unknown>) => {
        m.removed = [`${PUB}themes/x/lineage.json`];
      },
      (m: Record<string, unknown>) => {
        (m.files as Record<string, unknown>)["apps/web/x.ts"] = (
          m.files as Record<string, unknown>
        )[THEME];
      },
    ]) {
      const bucket = fakeBucket();
      const { key } = await themeBuildA(bucket);
      const m = JSON.parse(bucket.text(key)!);
      mutate(m);
      bucket.set(key, enc(JSON.stringify(m)));
      await refused(bucket, VERIFY(key), 422, "verify_source_invalid");
    }
    // a verify run's own run manifest (V is never an A)
    const bucket = fakeBucket();
    const { key } = await themeBuildA(bucket);
    const runKey = `shadow/shadow-0/${A_RUN}/manifest.json`;
    const rm = JSON.parse(bucket.text(runKey)!);
    rm.verify = { run: "z" };
    bucket.set(runKey, enc(JSON.stringify(rm)));
    await refused(bucket, VERIFY(key), 422, "verify_source_invalid");
  });

  it("R2 failing is 503 verify_check_failed (fail closed)", async () => {
    const bucket = fakeBucket();
    const { key } = await themeBuildA(bucket);
    bucket.failGets(true);
    await refused(bucket, VERIFY(key), 503, "verify_check_failed");
  });
});

// ------------------------------------------------------------ serving the source

describe("#1044: the run-result host serves only A's pinned release (CX7)", () => {
  const req = (path: string, method = "GET") =>
    new Request(`http://run-result.paperpilot.internal${path}`, { method });

  it("the manifest and its objects, each checked; never another object; never after the gate phase", async () => {
    const bucket = fakeBucket();
    const { key } = await themeBuildA(bucket);
    const { store } = await startV(bucket, VERIFY(key));
    const lookup = async () => verifySourceForRun(await store.get(), V_RUN);
    const serve = (path: string, method?: string) =>
      serveVerifySource(
        req(path, method),
        new URL(`http://run-result.paperpilot.internal${path}`),
        lookup,
        bucket,
      );
    const m = await serve(PIPELINE_VERIFY_MANIFEST_PATH);
    expect(m.status).toBe(200);
    const mb = new Uint8Array(await m.arrayBuffer());
    expect(m.headers.get("x-paperpilot-sha256")).toBe(await sha256Hex(mb));
    expect(new TextDecoder().decode(mb)).toBe(bucket.text(key));
    const themeSha = await sha256Hex(A_BYTES[THEME]!);
    const o = await serve(`${PIPELINE_VERIFY_OBJECT_PREFIX}${themeSha}`);
    expect(o.status).toBe(200);
    expect(new Uint8Array(await o.arrayBuffer())).toEqual(A_BYTES[THEME]);
    // an object that is in R2 but not named by A's release (another run's)
    const foreign = enc("another run's bytes\n");
    const fsha = await sha256Hex(foreign);
    bucket.set(`objects/sha256/${fsha}`, foreign);
    expect((await serve(`${PIPELINE_VERIFY_OBJECT_PREFIX}${fsha}`)).status).toBe(404);
    // an object whose stored bytes are not its name
    bucket.set(`objects/sha256/${themeSha}`, enc('{"nodes":[2],"edges":[]}\n'));
    expect(await (await serve(`${PIPELINE_VERIFY_OBJECT_PREFIX}${themeSha}`)).json()).toMatchObject(
      {
        error: "object_corrupt",
      },
    );
    // A's release rewritten after V's start
    bucket.set(key, enc(`${bucket.text(key)} `));
    expect(await (await serve(PIPELINE_VERIFY_MANIFEST_PATH)).json()).toMatchObject({
      error: "verify_source_changed",
    });
    expect((await serve(PIPELINE_VERIFY_MANIFEST_PATH, "POST")).status).toBe(405);
    // after the gate phase (or the summary) nothing more is served
    const rec = store.peek()!;
    await store.put({ ...rec, gatePhaseAt: 9 });
    expect(await (await serve(PIPELINE_VERIFY_MANIFEST_PATH)).json()).toMatchObject({
      error: "gate_phase_started",
    });
    // a run that is not a verify run has no source
    expect(verifySourceForRun({ runId: "x", gate: { mode: "replay" } }, "x")).toEqual({
      ok: false,
      error: "not_verify",
    });
    // half a record (verify mode without the DO's marker) has none either (CX8)
    expect(verifySourceForRun({ runId: "x", gate: { mode: "verify" } }, "x")).toEqual({
      ok: false,
      error: "not_verify",
    });
  });

  it("an object up to the release's own cap (20 MiB) is served; the Worker's and the wrapper's caps are the release's", async () => {
    expect(VERIFY_OBJECT_MAX_BYTES).toBe(PIPELINE_RELEASE_MAX_OBJECT_BYTES);
    expect(VERIFY_OBJECT_MAX_BYTES).toBe(20 * 1024 * 1024);
    const g = await pipelineModule<{ VERIFY_OBJECT_MAX_BYTES: number }>(
      "apps/pipeline/src/lineage/theme/containerGate.ts",
    );
    expect(g.VERIFY_OBJECT_MAX_BYTES).toBe(VERIFY_OBJECT_MAX_BYTES);
    // a valid A whose theme file is 12 MiB (over the old 8 MiB cap)
    const big = new Uint8Array(12 * 1024 * 1024).fill(97);
    const bucket = fakeBucket();
    const a = await gatedRun(bucket, aRecord(), { ...A_BYTES, [THEME]: big });
    expect(a.out).toMatchObject({ state: "written" });
    const { store } = await startV(bucket, VERIFY(a.out!.key!));
    const sha = await sha256Hex(big);
    const r = await serveVerifySource(
      req(`${PIPELINE_VERIFY_OBJECT_PREFIX}${sha}`),
      new URL(`http://run-result.paperpilot.internal${PIPELINE_VERIFY_OBJECT_PREFIX}${sha}`),
      async () => verifySourceForRun(await store.get(), V_RUN),
      bucket,
    );
    expect(r.status).toBe(200);
    expect((await r.arrayBuffer()).byteLength).toBe(big.byteLength);
  });
});

// ------------------------------------------------------------ V's release

/** V: started from A's release (the real start), then the DO's code paths. */
async function verifyRun(
  bucket: Bucket,
  key: string,
  vBytes: Record<string, Uint8Array> = A_BYTES,
  opts: { verdict?: Partial<GateVerdictSummary>; summary?: Partial<RunSummary> } = {},
  runId = V_RUN,
) {
  const { r, store } = await startV(bucket, VERIFY(key), runId);
  expect(r.status).toBe(202);
  const rec = store.peek()!;
  return gatedRun(bucket, { ...rec, startedAt: A_STARTED + 600_000 }, vBytes, opts);
}

describe("#1044: V's release carries the DO's marker, only for A's candidate", () => {
  it("written with `verify` (+ the confirmed image form); R2 metadata from the record", async () => {
    const bucket = fakeBucket();
    const { key, draft } = await themeBuildA(bucket);
    const { out, store } = await verifyRun(bucket, key);
    expect(out).toMatchObject({ state: "written" });
    const m = JSON.parse(bucket.text(out!.key!)!);
    expect(m.kind).toBe("publish");
    expect(m.gate_code).toBe("image");
    expect(m.verify).toEqual({ ...store.peek()!.verify, aggregates_match: true });
    expect(m.verify.files_sha256).toBe(draft.files_sha256);
    const meta = bucket.objects.get(out!.key!)!.meta!;
    expect(meta).toMatchObject({
      verify_run: A_RUN,
      verify_slot: "shadow-0",
      verify_manifest: key,
      verify_manifest_sha256: m.verify.manifest_sha256,
      verify_shadow_only: "[]",
    });
    // V's own run manifest carries the marker (so V is never an A)
    const rm = JSON.parse(bucket.text(`shadow/shadow-1/${V_RUN}/manifest.json`)!);
    expect(rm.verify).toEqual(store.peek()!.verify);
  });

  it("/status shows verify and aggregates_match for a verify run only; every other form's release status is unchanged", async () => {
    const bucket = fakeBucket();
    const a = await gatedRun(bucket, aRecord(), A_BYTES);
    const plain = (await pipelineStatus({ container: { running: false }, store: a.store }))
      .release!;
    expect(Object.keys(plain)).toEqual([
      "state",
      "reason",
      "key",
      "version_id",
      "files_sha256",
      "objects",
      "existed",
      "bytes",
      "draft",
    ]);
    expect(plain).toMatchObject({ state: "written", key: a.out!.key });
    // V before its release: the marker is there, the comparison is not
    const started = await startV(bucket, VERIFY(a.out!.key!));
    const pending = releaseStatus(started.store.peek()!)!;
    expect(pending).toMatchObject({ state: "pending", aggregates_match: null });
    expect(pending.verify).toEqual(started.store.peek()!.verify);
    // V with A's aggregates, and with aggregates V rebuilt differently
    const same = await verifyRun(bucket, a.out!.key!);
    const sameStatus = (await pipelineStatus({ container: { running: false }, store: same.store }))
      .release!;
    expect(sameStatus).toMatchObject({ state: "written", aggregates_match: true });
    expect(sameStatus.verify).toMatchObject({
      run: A_RUN,
      slot: "shadow-0",
      manifest_key: a.out!.key,
    });
    const diff = await verifyRun(
      bucket,
      a.out!.key!,
      { ...A_BYTES, [AGG_Q]: enc('{"generated_at":"2026-12-28T01:10:00Z"}\n') },
      {},
      "verify-v-agg",
    );
    expect(
      (await pipelineStatus({ container: { running: false }, store: diff.store })).release,
    ).toMatchObject({ state: "written", aggregates_match: false });
    // the other gate forms never carry the two keys
    for (const gate of [
      { tip: TIP, tree: TREE, mode: "ingest" as const },
      { tip: TIP, tree: TREE, mode: "replay" as const, promoted: TIP, promoted_tree: TREE },
    ]) {
      const st = releaseStatus({ ...aRecord(), gate })!;
      expect(Object.keys(st)).not.toContain("verify");
      expect(Object.keys(st)).not.toContain("aggregates_match");
    }
  });

  it("aggregates V rebuilt differently are V's (aggregates_match false); a theme file that differs is candidate_mismatch (CX7)", async () => {
    const bucket = fakeBucket();
    const { key } = await themeBuildA(bucket);
    const agg = await verifyRun(bucket, key, {
      ...A_BYTES,
      [AGG_Q]: enc('{"generated_at":"2026-12-28T01:10:00Z"}\n'),
    });
    expect(agg.out).toMatchObject({ state: "written" });
    expect(JSON.parse(bucket.text(agg.out!.key!)!).verify.aggregates_match).toBe(false);
    const forged = await verifyRun(
      bucket,
      key,
      { ...A_BYTES, [THEME]: enc('{"nodes":[9],"edges":[]}\n') },
      {},
      "verify-v-forged",
    );
    expect(forged.out).toMatchObject({ state: "skipped", reason: "candidate_mismatch" });
    const more = await verifyRun(
      bucket,
      key,
      { ...A_BYTES, [`${PUB}themes/zzz/lineage.json`]: enc("{}\n") },
      {},
      "verify-v-more",
    );
    expect(more.out).toMatchObject({ state: "skipped", reason: "candidate_mismatch" });
  });

  it("A's release changed after V's start: verify_source_changed", async () => {
    const bucket = fakeBucket();
    const { key } = await themeBuildA(bucket);
    const { r, store } = await startV(bucket, VERIFY(key));
    expect(r.status).toBe(202);
    bucket.set(key, enc(`${bucket.text(key)}\n`));
    const out = await gatedRun(bucket, store.peek()!, A_BYTES);
    expect(out.out).toMatchObject({ state: "skipped", reason: "verify_source_changed" });
  });

  it("CX8: a verify record without the DO's marker writes nothing; a summary or upload cannot add one", async () => {
    const bucket = fakeBucket();
    const { key } = await themeBuildA(bucket);
    const { store } = await startV(bucket, VERIFY(key));
    const rec = { ...store.peek()! };
    delete rec.verify;
    const out = await gatedRun(bucket, rec, A_BYTES);
    expect(out.out).toMatchObject({ state: "skipped", reason: "verify_marker_missing" });
    // the summary channel is strict: a `verify` key refuses the whole summary
    expect(parseRunSummary({ ...summaryOf(verdictOf()), verify: { run: A_RUN } })).toBeNull();
    // gate.json's metadata comes from the record, never the body
    const put = async (record: PipelineRunRecord, body: string) => {
      const s = memoryStore(record);
      const seen: Array<Record<string, string> | undefined> = [];
      const b: ShadowBucket = {
        async put(_k, _v, o) {
          seen.push(o?.customMetadata);
          return {};
        },
        list: async () => ({ objects: [] }),
      };
      const bytes = enc(body);
      expect(
        await recordRunOutput(
          { store: s, bucket: b },
          record.runId,
          "gate.json",
          bytes,
          await sha256Hex(bytes),
        ),
      ).toMatchObject({ ok: true });
      return seen[0]!;
    };
    const claims = JSON.stringify({ verify_run: "forged", verify_manifest: "forged" });
    const v = await put(store.peek()!, claims);
    expect(v.verify_run).toBe(A_RUN);
    expect(v.verify_manifest).toBe(key);
    const plain = await put(
      { runId: "p", lane: "quick", startedAt: 1, slot: "shadow-0", gate: { tip: TIP, tree: TREE } },
      claims,
    );
    expect(Object.keys(plain).filter((k) => k.startsWith("verify_"))).toEqual([]);
  });

  it("CX9: an old image (no verify form: ingest usage) or a drifted image (code_drift) writes no release", async () => {
    const bucket = fakeBucket();
    const { key } = await themeBuildA(bucket);
    const old = await verifyRun(
      bucket,
      key,
      A_BYTES,
      {
        verdict: {
          mode: "ingest",
          verdict: "error",
          reason: "usage",
          changed: null,
          tree: null,
          files_sha256: null,
          failures: 0,
        },
      },
      "verify-v-old",
    );
    expect(old.out?.state).toBe("skipped");
    const drift = await verifyRun(
      bucket,
      key,
      A_BYTES,
      {
        verdict: {
          verdict: "error",
          reason: "code_drift",
          changed: null,
          tree: null,
          files_sha256: null,
        },
      },
      "verify-v-drift",
    );
    expect(drift.out).toMatchObject({ state: "skipped", reason: "gate_not_pass" });
    // an image before #1027 never confirms its code: gate_code_unconfirmed
    const pre = await verifyRun(
      bucket,
      key,
      A_BYTES,
      { summary: { image_code: undefined } },
      "verify-v-pre1027",
    );
    expect(pre.out).toMatchObject({ state: "skipped", reason: "gate_code_unconfirmed" });
    expect(bucket.keys().filter((k) => k.startsWith("releases/")).length).toBe(1); // A's only
  });

  it("CX10: V' started later against the same A works after A's slot was reused", async () => {
    const bucket = fakeBucket();
    const { key } = await themeBuildA(bucket);
    // V on A's own slot first (A's DO record replaced), then a retry V' on the other slot
    const v1 = await startV(bucket, VERIFY(key), "verify-v-1", "shadow-0");
    expect(v1.r.status).toBe(202);
    const v2 = await startV(bucket, VERIFY(key), "verify-v-2", "shadow-1");
    expect(v2.r.status).toBe(202);
    expect(v2.store.peek()!.verify).toEqual(v1.store.peek()!.verify);
  });

  it("the gate-error reasons stay pinned to the wrapper's list", async () => {
    const g = await pipelineModule<{ GATE_ERROR_REASONS: readonly string[] }>(
      "apps/pipeline/src/lineage/theme/containerGate.ts",
    );
    for (const reason of [
      "not_a_candidate",
      "candidate_mismatch",
      "verify_source_failed",
    ] as const) {
      expect(g.GATE_ERROR_REASONS).toContain(reason);
      const err = verdictOf({
        verdict: "error",
        reason,
        changed: null,
        tree: null,
        files_sha256: null,
      });
      expect(parseGateVerdictSummary(err)).toEqual(err);
    }
  });
});

// ------------------------------------------------------------ the readers

describe("#1044: every reader refuses a verify release (and half a marker)", () => {
  it("shadow-build / replay-verdict's loader, the gate.json marker, the Publisher's manifest check", async () => {
    const bucket = fakeBucket();
    const { key } = await themeBuildA(bucket);
    const v = await verifyRun(bucket, key);
    const vKey = v.out!.key!;
    // gate.json of V as the DO writes it (metadata from the record)
    const gj = enc(JSON.stringify({ mode: "publish" }));
    await recordRunOutput(
      {
        store: memoryStore({ ...v.store.peek()!, endedAt: undefined, summary: undefined }),
        bucket,
      },
      V_RUN,
      "gate.json",
      gj,
      await sha256Hex(gj),
    );
    const input = { slot: "shadow-1", run_id: V_RUN, manifest_key: vKey };
    const rb = bucket as never;
    await expect(loadShadowRunRelease(rb, input)).rejects.toMatchObject({ code: "verify_release" });
    await expect(
      loadShadowRunRelease(rb, input, { promoted: TIP, promoted_tree: TREE }),
    ).rejects.toMatchObject({ code: "verify_release" });
    // a manifest stripped of `verify` still fails on V's gate.json marker
    const stripped = JSON.parse(bucket.text(vKey)!);
    delete stripped.verify;
    stripped.int8_kernel = "x64-vnni";
    bucket.set(vKey, enc(JSON.stringify(stripped)));
    await expect(loadShadowRunRelease(rb, input)).rejects.toMatchObject({
      code: "verify_release",
      detail: "gate.json",
    });
    // half a marker on gate.json (one key) is still a verify run
    const gjKey = `shadow/shadow-1/${V_RUN}/gate.json`;
    const half = bucket.objects.get(gjKey)!;
    bucket.objects.set(gjKey, { bytes: half.bytes, meta: { verify_shadow_only: "[]" } });
    await expect(loadShadowRunRelease(rb, input)).rejects.toMatchObject({ code: "verify_release" });
    bucket.set(
      vKey,
      enc(
        `${JSON.stringify({ ...stripped, verify: { ...v.store.peek()!.verify, aggregates_match: true } })}`,
      ),
    );
    expect(hasVerifyMarker({ verify_run: A_RUN })).toBe(true);
    expect(hasVerifyMarker({ replay_promoted: TIP })).toBe(false);
    expect(hasVerifyMarker(undefined)).toBe(false);
    // the Publisher DO never registers a verify release
    const m = JSON.parse(bucket.text(vKey)!);
    const res = await checkVersionManifest(
      {
        channel: "shadow",
        version_id: m.version_id,
        manifest_key: vKey,
        data_commit: m.data_commit,
        build_epoch: m.build_epoch,
        kind: "publish",
      } as never,
      { getText: async () => bucket.text(vKey) ?? null, hasObject: async () => true },
    );
    expect(res.ok).toBe(false);
    expect(JSON.stringify(res)).toContain("a verify release is never registered");
    expect(ShadowBuildRefusal).toBeTypeOf("function");
  });
});
