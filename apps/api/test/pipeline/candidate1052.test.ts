// #1052 (design 57 §19.7.4, D-57-36): the gate moves from the theme build A
// to the verify run V. A paired A is started `gate: {mode: "candidate", tip,
// tree}`: it runs the theme CLI only and leaves an UNGATED candidate that the
// DO (never the Container) writes under candidates/. V is started with
// `verify_source: "candidate"`; its verdict is the only one.
//  - the start body's forms (strict) and the wrapper's env (pinned to the wrapper's);
//  - the DO's candidate: every upload refusal and every end state;
//  - V's start re-derives every check of A WITHOUT a verdict of A's (each refusal);
//  - the run-result host serves only the candidate and its objects (from candidates/);
//  - V's release: the DO's marker with `source: "candidate"`, only for A's bytes;
//  - V alone can be retried on the same candidate;
//  - the wait of a candidate V ends at A's start + 30 min (D-57-3);
//  - the publish / ingest / replay / #1044 verify forms are unchanged.

import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SERVED_REPO_PREFIX } from "@paperpilot/core/served-paths";
import { describe, expect, it, vi } from "vitest";
import {
  PIPELINE_CANDIDATE_KEY_RE,
  PIPELINE_GATE_CODE_ENV,
  PIPELINE_GATE_MODE_CANDIDATE,
  PIPELINE_GATE_MODE_ENV,
  PIPELINE_GATE_TIP_ENV,
  PIPELINE_GATE_VERIFY_SOURCE_CANDIDATE,
  PIPELINE_GATE_VERIFY_SOURCE_ENV,
  type PipelineEnv,
  type PipelineRunSpec,
  parseRunSpec,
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
import {
  CANDIDATE_FILE_NAMES,
  CANDIDATE_SKIP_REASONS,
  candidateFilesDigest,
  candidateIdentity,
  finalizeCandidate,
  type ParsedCandidateRequest,
  PIPELINE_CANDIDATE_DRAFT_PATH,
  PIPELINE_CANDIDATE_OBJECT_PREFIX,
  parseCandidateDraft,
  parseCandidateRequest,
  recordCandidateDraft,
  recordCandidateObject,
} from "../../src/pipeline/run-candidate.js";
import { recordRunImageCode } from "../../src/pipeline/run-code.js";
import { recordRunKernel } from "../../src/pipeline/run-kernel.js";
import {
  finalizeShadowManifest,
  InflightOutputs,
  recordRunOutput,
  sha256Hex,
} from "../../src/pipeline/run-output.js";
import {
  finalizeShadowRelease,
  recordReleaseDraft,
  recordReleaseObject,
  releaseFilesDigest,
  releaseStatus,
} from "../../src/pipeline/run-release.js";
import {
  handleRunResult,
  RUN_SUMMARY_SCHEMA,
  type RunSummary,
} from "../../src/pipeline/run-result.js";
import {
  PIPELINE_VERIFY_MANIFEST_PATH,
  PIPELINE_VERIFY_OBJECT_PREFIX,
  resolveVerifyCandidate,
  serveVerifySource,
  verifySourceForRun,
} from "../../src/pipeline/run-verify.js";
import {
  decideVerifyWait,
  PIPELINE_VERIFY_CANDIDATE_MAX_RUN_MS,
  PIPELINE_VERIFY_PREFETCH_MAX_RUN_MS,
  peekVerifySource,
  VERIFY_CANDIDATE_REQUEST_MS,
  VERIFY_CANDIDATE_WAIT_MAX_MS,
  verifyWaitDeadline,
} from "../../src/pipeline/run-verify-wait.js";
import { loadShadowRunRelease } from "../../src/publisher/shadow-build.js";

const PUB = SERVED_REPO_PREFIX;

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
const A_RUN = "theme-a-1052";
const V_RUN = "verify-v-1052";
const A_STARTED = Date.parse("2026-12-20T01:00:00Z");
const EVENT = "2026-12-20T01:10:00Z";
const enc = (s: string) => new TextEncoder().encode(s);
const SLUG = "speculative-decoding";
const DIR = `${PUB}themes/${SLUG}`;
const LINEAGE = `${DIR}/lineage.json`;
const FEED = `${DIR}/feed.xml`;
const A_FILES: Record<string, Uint8Array> = {
  [LINEAGE]: enc('{"nodes":[1],"edges":[]}\n'),
  [FEED]: enc("<feed/>\n"),
};
/** What V's gate writes: T + A's candidate + the aggregates V rebuilt. */
const V_BYTES: Record<string, Uint8Array> = {
  ...A_FILES,
  [`${PUB}lineage-quality-v1.json`]: enc('{"rows":[]}\n'),
  [`${PUB}themes/themes-manifest.json`]: enc('{"themes":["speculative-decoding"]}\n'),
  [`${PUB}themes/_quality.json`]: enc('{"generated_at":"2026-12-20T01:12:00Z"}\n'),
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
  const store: RunStore & { peek: () => PipelineRunRecord | null } = {
    get: async () => record,
    put: async (r) => {
      record = structuredClone(r);
    },
    clear: async () => {
      record = null;
    },
    setAlarm: async () => {},
    deleteAlarm: async () => {},
    consumeRunId: async () => {},
    runIdConsumed: async () => false,
    peek: () => record,
  };
  return store;
}

const entrypoints = {
  egressFor: (host: string) => ({ registeredHost: host }) as unknown as Fetcher,
  deny: { deny: true } as unknown as Fetcher,
  runResult: (runId: string) => ({ runResult: runId }) as unknown as Fetcher,
};

function fakeBucket() {
  const objects = new Map<string, { bytes: Uint8Array; meta?: Record<string, string> }>();
  let failPut = false;
  const bucket = {
    objects,
    failPuts(on: boolean) {
      failPut = on;
    },
    text: (k: string) => {
      const o = objects.get(k);
      return o === undefined ? undefined : new TextDecoder().decode(o.bytes);
    },
    set(key: string, bytes: Uint8Array) {
      objects.set(key, { bytes });
    },
    async put(
      key: string,
      value: ArrayBuffer | Uint8Array | string,
      options?: { onlyIf?: Headers; customMetadata?: Record<string, string> },
    ) {
      if (failPut) throw new Error("r2 down");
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

const summaryOf = (over: Partial<RunSummary> = {}): RunSummary => ({
  schema: RUN_SUMMARY_SCHEMA,
  exitCode: 0,
  status: null,
  nodes: null,
  edges: null,
  gate: null,
  duration: 600_000,
  ...over,
});

const aRecord = (over: Partial<PipelineRunRecord> = {}): PipelineRunRecord => ({
  runId: A_RUN,
  lane: "quick",
  startedAt: A_STARTED,
  slot: "shadow-0",
  gate: { tip: TIP, tree: TREE, mode: "candidate" },
  int8Kernel: "x64-vnni",
  ...over,
});

async function filesOf(bytes: Record<string, Uint8Array>) {
  const files: Record<string, string> = {};
  for (const p of Object.keys(bytes).sort()) files[p] = await sha256Hex(bytes[p]!);
  return files;
}

const draftOf = (files: Record<string, string>, over: Record<string, unknown> = {}) => ({
  schema: "pipeline-candidate-draft-v1" as const,
  tip: TIP,
  slug: SLUG,
  event_time: EVENT,
  files,
  ...over,
});

/**
 * Candidate-mode A through the DO's own code paths: objects, draft, summary
 * (exit 0, no verdict), candidate, run manifest.
 */
async function candidateA(
  bucket: Bucket,
  opts: {
    record?: Partial<PipelineRunRecord>;
    summary?: Partial<RunSummary>;
    bytes?: Record<string, Uint8Array>;
    draft?: Record<string, unknown>;
    skipDraft?: boolean;
  } = {},
) {
  const store = memoryStore(aRecord(opts.record));
  const bytes = opts.bytes ?? A_FILES;
  for (const b of Object.values(bytes)) {
    const r = await recordCandidateObject({ store, bucket }, A_RUN, await sha256Hex(b), b);
    expect(r.ok).toBe(true);
  }
  const files = await filesOf(bytes);
  if (opts.skipDraft !== true)
    expect(
      await recordCandidateDraft(
        store,
        A_RUN,
        parseCandidateDraft(draftOf(files, opts.draft))!,
        () => A_STARTED + 11 * 60_000,
      ),
    ).toEqual({ ok: true });
  expect(await recordRunSummary(store, A_RUN, summaryOf(opts.summary))).toEqual({ ok: true });
  const deps = {
    store,
    bucket,
    inflight: new InflightOutputs(),
    now: () => A_STARTED + 12 * 60_000,
  };
  const out = await finalizeCandidate(deps, A_RUN);
  expect(await finalizeShadowRelease(deps, A_RUN)).toBeNull();
  await finalizeShadowManifest(deps, A_RUN);
  return { out, store, files };
}

const envOf = (spec: PipelineRunSpec): Record<string, string> => {
  const r = pipelineContainerEnv(ENV, spec);
  if (!r.ok) throw new Error("env refused");
  return r.env as Record<string, string>;
};
const specOf = (body: unknown): PipelineRunSpec => {
  const r = parseRunSpec(body);
  if (!r.ok) throw new Error(r.error);
  return r.spec;
};
const BODY = { runId: V_RUN, lane: "background", args: [] as string[] };
const VERIFY = (key: string, over: Record<string, unknown> = {}) => ({
  mode: "verify",
  tip: TIP,
  tree: TREE,
  code: "image",
  verify_run: A_RUN,
  verify_slot: "shadow-0",
  verify_manifest: key,
  verify_source: "candidate",
  ...over,
});

async function startV(bucket: Bucket, gate: Record<string, unknown>, runId = V_RUN) {
  const c = container();
  const store = memoryStore();
  const r = await startPipelineRun(
    { container: c, entrypoints, store, env: ENV, gate: { starting: false }, now: () => 5, bucket },
    { ...specOf({ ...BODY, runId, gate }), slot: "shadow-1" },
  );
  return { r, c, store };
}

/** V's gated run (its release) through the DO's code paths. */
async function vRelease(bucket: Bucket, rec: PipelineRunRecord, bytes = V_BYTES) {
  const store = memoryStore({ ...rec, startedAt: A_STARTED + 60_000, int8Kernel: "x64-vnni" });
  expect(await recordRunImageCode(store, rec.runId, CODE, () => 1)).toMatchObject({ ok: true });
  for (const b of Object.values(bytes))
    expect(
      (await recordReleaseObject({ store, bucket }, rec.runId, await sha256Hex(b), b)).ok,
    ).toBe(true);
  const files = await filesOf(bytes);
  const files_sha256 = await releaseFilesDigest(files);
  expect(
    await recordReleaseDraft(store, rec.runId, {
      schema: "pipeline-release-draft-v1",
      tip: TIP,
      tree: GATED_TREE,
      files_sha256,
      files,
      inputs: {},
      as_of: EVENT,
      as_of_inputs: { event_time: EVENT, tip_as_of: null },
      removed: [],
    }),
  ).toEqual({ ok: true });
  const gv = {
    verdict: "pass" as const,
    mode: "publish" as const,
    failures: 0,
    attributed: 0,
    first_failed: null,
    changed: true,
    tree: GATED_TREE,
    files_sha256,
    ms: 60_000,
    reason: null,
    tarball_bytes: 1,
    unpacked_bytes: 1,
    fetch_ms: 1,
    restore_ms: 1,
    gate_ms: 1,
    overlap: false,
    retried: false,
    wait_ms: null,
  };
  expect(
    await recordRunSummary(
      store,
      rec.runId,
      summaryOf({ duration: 61_000, gate_verdict: gv, image_code: CODE }),
    ),
  ).toEqual({ ok: true });
  const deps = {
    store,
    bucket,
    inflight: new InflightOutputs(),
    now: () => A_STARTED + 13 * 60_000,
  };
  const out = await finalizeShadowRelease(deps, rec.runId);
  await finalizeShadowManifest(deps, rec.runId);
  return { out, store };
}

// ------------------------------------------------------------ the start body

describe("#1052: the start body's candidate forms", () => {
  it("A: exactly {mode: candidate, tip, tree}; never with code, overlap or any other key", () => {
    const ok = parseRunSpec({
      ...BODY,
      runId: A_RUN,
      gate: { mode: "candidate", tip: TIP, tree: TREE },
    });
    expect(ok.ok).toBe(true);
    for (const gate of [
      { mode: "candidate", tip: TIP, tree: TREE, code: "image" },
      { mode: "candidate", tip: TIP, tree: TREE, overlap: false },
      { mode: "candidate", tip: TIP },
      { mode: "candidate", tip: TIP, tree: "x" },
      { mode: "candidate", tip: TIP, tree: TREE, verify_run: A_RUN },
      { mode: "Candidate", tip: TIP, tree: TREE },
    ])
      expect(parseRunSpec({ ...BODY, runId: A_RUN, gate }).ok, JSON.stringify(gate)).toBe(false);
  });

  it("V: verify_source only `candidate`, only with a candidates/ key (or prefetch); a release key never", async () => {
    const { key } = await candidateIdentity("shadow-0", A_RUN, A_STARTED);
    expect(PIPELINE_CANDIDATE_KEY_RE.test(key)).toBe(true);
    expect(parseRunSpec({ ...BODY, gate: VERIFY(key) }).ok).toBe(true);
    const pre = {
      mode: "verify",
      tip: TIP,
      tree: TREE,
      code: "image",
      prefetch: true,
      verify_slot: "shadow-0",
      verify_run: A_RUN,
      verify_source: "candidate",
    };
    const preOk = parseRunSpec({ ...BODY, gate: pre });
    expect(preOk.ok).toBe(true);
    const RELEASE_KEY = "releases/shadow/20261220T010000Z-v-20261220T010000Z-abc123.json";
    for (const gate of [
      VERIFY(RELEASE_KEY),
      VERIFY(key, { verify_source: "release" }),
      VERIFY(key, { verify_source: true }),
      VERIFY(key, { verify_source: undefined }),
      VERIFY(key, { code: undefined }),
    ])
      expect(parseRunSpec({ ...BODY, gate }).ok, JSON.stringify(gate)).toBe(false);
    // the #1044 release form is unchanged (no verify_source)
    const { verify_source: _drop, ...release } = VERIFY(RELEASE_KEY);
    expect(parseRunSpec({ ...BODY, gate: release }).ok).toBe(true);
  });

  it("the env: A names only the candidate mode and T; V the verify mode + source; pinned to the wrapper's", async () => {
    const env = await pipelineModule<Record<string, unknown>>(
      "apps/pipeline/src/lineage/theme/containerGateEnv.ts",
    );
    expect(env.RUN_GATE_MODE_CANDIDATE).toBe(PIPELINE_GATE_MODE_CANDIDATE);
    expect(env.RUN_GATE_VERIFY_SOURCE_ENV).toBe(PIPELINE_GATE_VERIFY_SOURCE_ENV);
    expect(env.RUN_GATE_VERIFY_SOURCE_CANDIDATE).toBe(PIPELINE_GATE_VERIFY_SOURCE_CANDIDATE);
    expect(env.RUN_CANDIDATE_OBJECT_PREFIX).toBe(PIPELINE_CANDIDATE_OBJECT_PREFIX);
    expect(env.RUN_CANDIDATE_DRAFT_PATH).toBe(PIPELINE_CANDIDATE_DRAFT_PATH);
    const cli = await pipelineModule<{ CANDIDATE_FILE_NAMES: readonly string[] }>(
      "apps/pipeline/src/lineage/theme/containerRunCli.ts",
    );
    expect([...cli.CANDIDATE_FILE_NAMES]).toEqual([...CANDIDATE_FILE_NAMES]);
    const a = envOf(
      specOf({ ...BODY, runId: A_RUN, gate: { mode: "candidate", tip: TIP, tree: TREE } }),
    );
    expect(a[PIPELINE_GATE_MODE_ENV]).toBe("candidate");
    expect(a[PIPELINE_GATE_CODE_ENV]).toBeUndefined();
    expect(a[PIPELINE_GATE_VERIFY_SOURCE_ENV]).toBeUndefined();
    const read = env.candidateGateRequest as (e: Record<string, string>) => unknown;
    expect(read(a as Record<string, string>)).toEqual({ tip: TIP, tree: TREE });
    // the wrapper never reads the candidate form as a gate of any kind
    expect((env.ingestGateRequest as (e: unknown) => unknown)(a)).toBeNull();
    expect((env.verifyGateRequest as (e: unknown) => unknown)(a)).toBeNull();
    expect((env.replayGateRequest as (e: unknown) => unknown)(a)).toBeNull();
    const { key } = await candidateIdentity("shadow-0", A_RUN, A_STARTED);
    const v = envOf(specOf({ ...BODY, gate: VERIFY(key) }));
    expect(v[PIPELINE_GATE_VERIFY_SOURCE_ENV]).toBe("candidate");
    expect(JSON.stringify(v)).not.toContain(A_RUN);
    expect((env.verifyGateRequest as (e: unknown) => unknown)(v)).toMatchObject({
      source: "candidate",
    });
  });

  it("unpaired A and the publish / ingest / replay / #1044 verify env carry no #1052 name", () => {
    const RELEASE_KEY = "releases/shadow/20261220T010000Z-v-20261220T010000Z-abc123.json";
    const { verify_source: _d, ...release } = VERIFY(RELEASE_KEY);
    for (const gate of [
      { tip: TIP, tree: TREE },
      { tip: TIP, tree: TREE, code: "image" },
      {
        mode: "ingest",
        tip: TIP,
        tree: TREE,
        cursor: "c3".repeat(20),
        cursor_tree: "d4".repeat(20),
      },
      release,
    ]) {
      const e = envOf(specOf({ ...BODY, gate }));
      expect(e[PIPELINE_GATE_VERIFY_SOURCE_ENV]).toBeUndefined();
      expect(e[PIPELINE_GATE_MODE_ENV]).not.toBe("candidate");
      expect(e[PIPELINE_GATE_TIP_ENV]).toBe(TIP);
    }
  });

  it("a candidate A's start never opens codeload (it fetches no T); a gating A does", async () => {
    const hosts = async (gate: Record<string, unknown>) => {
      const c = container();
      const r = await startPipelineRun(
        {
          container: c,
          entrypoints,
          store: memoryStore(),
          env: ENV,
          gate: { starting: false },
          now: () => 5,
          bucket: fakeBucket(),
        },
        { ...specOf({ ...BODY, runId: A_RUN, gate }), slot: "shadow-0" },
      );
      expect(r.status).toBe(202);
      return c.calls.filter((x) => x[0] === "https").map((x) => x[1]);
    };
    expect(await hosts({ tip: TIP, tree: TREE })).toContain("codeload.github.com");
    expect(await hosts({ mode: "candidate", tip: TIP, tree: TREE })).not.toContain(
      "codeload.github.com",
    );
  });
});

// ------------------------------------------------------------ the DO's candidate

describe("#1052: the DO's candidate (uploads refused, every end state)", () => {
  it("uploads: a candidate run takes no release and no gate.json; a gating run takes no candidate", async () => {
    const bucket = fakeBucket();
    const b = A_FILES[LINEAGE]!;
    const sha = await sha256Hex(b);
    const cand = memoryStore(aRecord());
    expect(await recordReleaseObject({ store: cand, bucket }, A_RUN, sha, b)).toEqual({
      ok: false,
      error: "no_gate",
    });
    const gj = enc('{"verdict":"pass"}');
    expect(
      await recordRunOutput({ store: cand, bucket }, A_RUN, "gate.json", gj, await sha256Hex(gj)),
    ).toEqual({ ok: false, error: "not_gated" });
    const gating = memoryStore(aRecord({ gate: { tip: TIP, tree: TREE } }));
    expect(await recordCandidateObject({ store: gating, bucket }, A_RUN, sha, b)).toEqual({
      ok: false,
      error: "not_candidate",
    });
    expect(await recordCandidateObject({ store: cand, bucket: undefined }, A_RUN, sha, b)).toEqual({
      ok: false,
      error: "no_bucket",
    });
    expect(await recordCandidateObject({ store: cand, bucket }, "other", sha, b)).toEqual({
      ok: false,
      error: "stale_run",
    });
    // at most the four file names' worth of objects
    for (let i = 0; i < 4; i++) {
      const x = enc(`x${i}`);
      expect(
        (await recordCandidateObject({ store: cand, bucket }, A_RUN, await sha256Hex(x), x)).ok,
      ).toBe(true);
    }
    const y = enc("y");
    expect(
      await recordCandidateObject({ store: cand, bucket }, A_RUN, await sha256Hex(y), y),
    ).toEqual({
      ok: false,
      error: "too_many",
    });
    // every object under candidates/, never objects/
    for (const k of bucket.objects.keys())
      expect(k.startsWith("candidates/objects/sha256/")).toBe(true);
    // the kernel report is refused once the candidate upload started (#947)
    const noKernel = memoryStore(aRecord({ int8Kernel: undefined }));
    expect((await recordCandidateObject({ store: noKernel, bucket }, A_RUN, sha, b)).ok).toBe(true);
    expect(await recordRunKernel(noKernel, A_RUN, "x64-vnni", () => 1)).toMatchObject({
      ok: false,
      error: "release_started",
    });
  });

  it("the draft: once, T must be the run's, the event time within the run; after the summary nothing", async () => {
    const store = memoryStore(aRecord());
    const files = await filesOf(A_FILES);
    const now = () => A_STARTED + 11 * 60_000;
    expect(
      await recordCandidateDraft(
        store,
        A_RUN,
        parseCandidateDraft(draftOf(files, { tip: "f0".repeat(20) }))!,
        now,
      ),
    ).toEqual({ ok: false, error: "tip_mismatch" });
    for (const event_time of ["2026-12-20T00:50:00Z", "2026-12-20T01:20:00Z"])
      expect(
        await recordCandidateDraft(
          store,
          A_RUN,
          parseCandidateDraft(draftOf(files, { event_time }))!,
          now,
        ),
      ).toEqual({ ok: false, error: "event_time_out_of_range" });
    expect(
      await recordCandidateDraft(store, A_RUN, parseCandidateDraft(draftOf(files))!, now),
    ).toEqual({ ok: true });
    expect(
      await recordCandidateDraft(store, A_RUN, parseCandidateDraft(draftOf(files))!, now),
    ).toEqual({
      ok: false,
      error: "duplicate",
    });
    await recordRunSummary(store, A_RUN, summaryOf());
    const b = enc("late");
    expect(
      await recordCandidateObject({ store, bucket: fakeBucket() }, A_RUN, await sha256Hex(b), b),
    ).toEqual({
      ok: false,
      error: "summary_recorded",
    });
  });

  it("the draft parser: one theme directory, 1–4 known names with lineage.json, no aggregate, strict keys", async () => {
    const files = await filesOf(A_FILES);
    expect(parseCandidateDraft(draftOf(files))).not.toBeNull();
    const s = files[LINEAGE]!;
    for (const bad of [
      draftOf({ [FEED]: s }),
      draftOf({ ...files, [`${PUB}themes/_quality.json`]: s }),
      draftOf({ ...files, [`${PUB}themes/other/lineage.json`]: s }),
      draftOf({ ...files, [`${DIR}/extra.json`]: s }),
      draftOf(files, { slug: "other" }),
      draftOf(files, { event_time: "2026-12-20T01:10:00.000Z" }),
      { ...draftOf(files), removed: [] },
      draftOf({ [LINEAGE]: "x" }),
    ])
      expect(parseCandidateDraft(bad), JSON.stringify(bad).slice(0, 120)).toBeNull();
  });

  it("the run-result request: PUT, octet-stream, sha256 = name = header, no secret", async () => {
    const b = A_FILES[LINEAGE]!;
    const sha = await sha256Hex(b);
    const url = (p: string) => new URL(`http://run-result.paperpilot.internal${p}`);
    const put = (p: string, body: Uint8Array, h: Record<string, string> = {}) =>
      parseCandidateRequest(
        new Request(url(p), {
          method: "PUT",
          body: body as unknown as BodyInit,
          headers: { "content-type": "application/octet-stream", "x-paperpilot-sha256": sha, ...h },
        }),
        url(p),
        ["s2-secret-AAAA1111"],
      );
    expect(await put(`${PIPELINE_CANDIDATE_OBJECT_PREFIX}${sha}`, b)).toMatchObject({
      ok: true,
      kind: "object",
    });
    expect(await put(`${PIPELINE_CANDIDATE_OBJECT_PREFIX}${"0".repeat(64)}`, b)).toMatchObject({
      ok: false,
      error: "sha256_mismatch",
    });
    expect(
      await put(`${PIPELINE_CANDIDATE_OBJECT_PREFIX}${sha}`, b, { "content-type": "text/plain" }),
    ).toMatchObject({ ok: false, status: 415 });
    const secret = enc("key s2-secret-AAAA1111");
    const ss = await sha256Hex(secret);
    expect(
      await put(`${PIPELINE_CANDIDATE_OBJECT_PREFIX}${ss}`, secret, { "x-paperpilot-sha256": ss }),
    ).toMatchObject({ ok: false, error: "secret_in_output" });
    const d = enc(
      JSON.stringify({ ...draftOf(await filesOf(A_FILES)), gate_verdict: { verdict: "pass" } }),
    );
    const ds = await sha256Hex(d);
    expect(
      await put(PIPELINE_CANDIDATE_DRAFT_PATH, d, { "x-paperpilot-sha256": ds }),
    ).toMatchObject({
      ok: false,
      error: "invalid_draft",
    });
  });

  it("the run-result host routes /v1/candidate/* to the DO (201), its refusals with their status", async () => {
    const bucket = fakeBucket();
    const store = memoryStore(aRecord());
    const b = A_FILES[LINEAGE]!;
    const sha = await sha256Hex(b);
    const sink = {
      secrets: [] as string[],
      deliver: async (_p: unknown, upload: Extract<ParsedCandidateRequest, { ok: true }>) =>
        upload.kind === "draft"
          ? recordCandidateDraft(store, A_RUN, upload.draft, () => A_STARTED + 60_000)
          : recordCandidateObject({ store, bucket }, A_RUN, upload.sha256, upload.bytes),
    };
    const send = (path: string, body: Uint8Array, s256: string) =>
      handleRunResult(
        new Request(`http://run-result.paperpilot.internal${path}`, {
          method: "PUT",
          body: body as unknown as BodyInit,
          headers: { "content-type": "application/octet-stream", "x-paperpilot-sha256": s256 },
        }),
        { doId: "d", runId: A_RUN },
        async () => ({ ok: true }) as never,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        sink,
      );
    expect((await send(`${PIPELINE_CANDIDATE_OBJECT_PREFIX}${sha}`, b, sha)).status).toBe(201);
    const d = enc(JSON.stringify(draftOf({ [LINEAGE]: sha }, { tip: "f0".repeat(20) })));
    const r = await send(PIPELINE_CANDIDATE_DRAFT_PATH, d, await sha256Hex(d));
    expect(r.status).toBe(422);
    expect(await r.json()).toMatchObject({ error: "tip_mismatch" });
    // without the sink (an older Worker wiring) the path is not served
    const none = await handleRunResult(
      new Request(`http://run-result.paperpilot.internal${PIPELINE_CANDIDATE_DRAFT_PATH}`, {
        method: "PUT",
      }),
      { doId: "d", runId: A_RUN },
      async () => ({ ok: true }) as never,
    );
    expect(none.status).toBe(404);
  });

  it("written: the DO's manifest under candidates/shadow/, ungated, with A's files; the run manifest names it", async () => {
    const bucket = fakeBucket();
    const { out, store, files } = await candidateA(bucket);
    const { key, candidateId } = await candidateIdentity("shadow-0", A_RUN, A_STARTED);
    expect(out).toMatchObject({ state: "written", key, candidate_id: candidateId });
    const m = JSON.parse(bucket.text(key)!);
    expect(m).toMatchObject({
      schema: "paperpilot-candidate-v1",
      kind: "ungated_candidate",
      gated: false,
      channel: "shadow",
      run: A_RUN,
      slot: "shadow-0",
      base_tip: TIP,
      base_tree: TREE,
      slug: SLUG,
      event_time: EVENT,
      removed: [],
      int8_kernel: "x64-vnni",
      files_sha256: await candidateFilesDigest(files),
    });
    const rm = JSON.parse(bucket.text(`shadow/shadow-0/${A_RUN}/manifest.json`)!);
    expect(rm.candidate).toEqual({
      state: "written",
      reason: null,
      key,
      files_sha256: m.files_sha256,
    });
    expect(rm.summary.gate_verdict).toBeUndefined();
    const st = await pipelineStatus({ container: { running: false }, store });
    expect(st.release).toBeNull();
    expect(st.candidate).toMatchObject({ state: "written", key, objects: 2, gated: false });
    expect(releaseStatus(store.peek())).toBeNull();
    // finalize again: the same outcome (no second write)
    expect(
      await finalizeCandidate(
        { store, bucket, inflight: new InflightOutputs(), now: () => 1 },
        A_RUN,
      ),
    ).toMatchObject({ state: "written" });
  });

  it("exists: an identical candidate already in R2 is kept (create-only)", async () => {
    const bucket = fakeBucket();
    const { key } = await candidateIdentity("shadow-0", A_RUN, A_STARTED);
    bucket.set(key, enc("{}"));
    const { out } = await candidateA(bucket);
    expect(out).toMatchObject({ state: "exists", key });
    expect(bucket.text(key)).toBe("{}");
  });

  it("every skip reason writes no candidate manifest", async () => {
    const cases: Array<[string, Parameters<typeof candidateA>[1]]> = [
      ["run_failed", { summary: { exitCode: 1 } }],
      ["gate_verdict_present", { summary: { gate_verdict: { verdict: "pass" } as never } }],
      ["int8_kernel_unrecorded", { record: { int8Kernel: undefined } }],
      ["int8_kernel_not_vnni", { record: { int8Kernel: "x64-maddubs" } }],
      ["int8_kernel_unknown", { record: { int8Kernel: "unknown" } }],
      ["no_draft", { skipDraft: true }],
    ];
    const seen = new Set<string>();
    for (const [reason, opts] of cases) {
      const bucket = fakeBucket();
      const { out } = await candidateA(bucket, opts);
      expect(out, reason).toMatchObject({ state: "skipped", reason });
      expect([...bucket.objects.keys()].some((k) => k.startsWith("candidates/shadow/"))).toBe(
        false,
      );
      const rm = JSON.parse(bucket.text(`shadow/shadow-0/${A_RUN}/manifest.json`)!);
      expect(rm.candidate).toMatchObject({ state: "skipped", reason, key: null });
      seen.add(reason);
    }
    // no_summary, objects_missing, event_time_out_of_range, no_bucket, r2_failed: straight records
    const fin = async (rec: PipelineRunRecord, bucket: Bucket | undefined) =>
      finalizeCandidate(
        {
          store: memoryStore(rec),
          bucket,
          inflight: new InflightOutputs(),
          now: () => A_STARTED + 12 * 60_000,
        },
        A_RUN,
      );
    const files = await filesOf(A_FILES);
    const stored = await Promise.all(
      Object.values(A_FILES).map(async (b) => ({
        sha256: await sha256Hex(b),
        bytes: b.byteLength,
        git_blob: "0".repeat(40),
        stored: true,
      })),
    );
    const full = aRecord({
      summary: summaryOf(),
      candidate: { objects: stored, draft: draftOf(files), draft_at: A_STARTED + 11 * 60_000 },
    });
    expect(await fin(aRecord(), fakeBucket())).toMatchObject({ reason: "no_summary" });
    expect(
      await fin(
        { ...full, candidate: { ...full.candidate!, objects: stored.slice(0, 1) } },
        fakeBucket(),
      ),
    ).toMatchObject({ reason: "objects_missing" });
    expect(
      await fin(
        {
          ...full,
          candidate: {
            ...full.candidate!,
            draft: draftOf(files, { event_time: "2026-12-20T00:10:00Z" }),
          },
        },
        fakeBucket(),
      ),
    ).toMatchObject({ reason: "event_time_out_of_range" });
    expect(await fin(full, undefined)).toMatchObject({ reason: "no_bucket" });
    const failing = fakeBucket();
    failing.failPuts(true);
    expect(await fin(full, failing)).toMatchObject({ reason: "r2_failed" });
    for (const r of [
      "no_summary",
      "objects_missing",
      "event_time_out_of_range",
      "no_bucket",
      "r2_failed",
    ])
      seen.add(r);
    expect([...seen].sort()).toEqual([...CANDIDATE_SKIP_REASONS].sort());
    // a run that is not candidate-mode: no candidate at all
    expect(await fin({ ...full, gate: { tip: TIP, tree: TREE } }, fakeBucket())).toBeNull();
  });
});

// ------------------------------------------------------------ V's start

describe("#1052: V's start re-derives every check of A without A's verdict", () => {
  it("a written candidate: 202, the DO's marker with source candidate (A's features, shadow-only ones)", async () => {
    const bucket = fakeBucket();
    const { out, files } = await candidateA(bucket, {
      record: { features: { s2_readahead_early: "on" } },
    });
    const { r, c, store } = await startV(bucket, VERIFY(out!.key!));
    expect(r.status).toBe(202);
    expect(c.calls.filter((x) => x[0] === "https").map((x) => x[1])).toEqual([
      "codeload.github.com",
      "*",
    ]);
    expect(store.peek()!.verify).toEqual({
      run: A_RUN,
      slot: "shadow-0",
      manifest_key: out!.key,
      manifest_sha256: await sha256Hex(bucket.objects.get(out!.key!)!.bytes),
      files_sha256: await candidateFilesDigest(files),
      features: { s2_readahead_early: "on" },
      shadow_only: ["s2_readahead_early"],
      int8_kernel: "x64-vnni",
      source: "candidate",
    });
  });

  it("each refusal (exit code, summary, kind, tip, tree, digest, removals, kernel, event time) writes nothing", async () => {
    const gate = { tip: TIP, tree: TREE, verify_run: A_RUN, verify_slot: "shadow-0" };
    const bucket = fakeBucket();
    const { out } = await candidateA(bucket);
    const key = out!.key!;
    const g = { ...gate, verify_manifest: key };
    expect(await resolveVerifyCandidate(bucket, g)).toMatchObject({ ok: true });
    const rmKey = `shadow/shadow-0/${A_RUN}/manifest.json`;
    const rm0 = bucket.text(rmKey)!;
    const m0 = bucket.text(key)!;
    // biome-ignore lint/suspicious/noExplicitAny: edits of parsed JSON
    const withRun = async (edit: (rm: Record<string, any>) => void) => {
      const rm = JSON.parse(rm0);
      edit(rm);
      bucket.set(rmKey, enc(JSON.stringify(rm)));
      const r = await resolveVerifyCandidate(bucket, g);
      bucket.set(rmKey, enc(rm0));
      return r;
    };
    // biome-ignore lint/suspicious/noExplicitAny: edits of parsed JSON
    const withCand = async (edit: (m: Record<string, any>) => void, fixDigest = false) => {
      const m = JSON.parse(m0);
      edit(m);
      bucket.set(key, enc(JSON.stringify(m)));
      let restoreRm: string | null = null;
      if (fixDigest) {
        const rm = JSON.parse(rm0);
        rm.candidate.files_sha256 = m.files_sha256;
        restoreRm = rm0;
        bucket.set(rmKey, enc(JSON.stringify(rm)));
      }
      const r = await resolveVerifyCandidate(bucket, g);
      bucket.set(key, enc(m0));
      if (restoreRm !== null) bucket.set(rmKey, enc(restoreRm));
      return r;
    };
    expect(await withRun((rm) => (rm.summary.exitCode = 1))).toMatchObject({
      error: "verify_source_not_passed",
    });
    expect(await withRun((rm) => delete rm.summary)).toMatchObject({
      error: "verify_source_not_passed",
    });
    expect(await withRun((rm) => (rm.summary.gate_verdict = { verdict: "pass" }))).toMatchObject({
      error: "verify_source_invalid",
    });
    expect(await withRun((rm) => delete rm.candidate)).toMatchObject({
      error: "verify_source_invalid",
    });
    expect(await withRun((rm) => (rm.verify = {}))).toMatchObject({
      error: "verify_source_invalid",
    });
    expect(
      await withRun(
        (rm) =>
          (rm.candidate = { state: "skipped", reason: "no_draft", key: null, files_sha256: null }),
      ),
    ).toEqual({
      ok: false,
      error: "verify_source_candidate_skipped",
      reason: "no_draft",
    });
    expect(await withRun((rm) => (rm.candidate.files_sha256 = "0".repeat(64)))).toMatchObject({
      error: "verify_source_mismatch",
    });
    expect(await withRun((rm) => (rm.startedAt = A_STARTED + 1000))).toMatchObject({
      error: "verify_source_mismatch",
    });
    expect(await withCand((m) => (m.schema = "paperpilot-release-v1"))).toMatchObject({
      error: "verify_source_invalid",
    });
    expect(await withCand((m) => (m.gated = true))).toMatchObject({
      error: "verify_source_invalid",
    });
    expect(await withCand((m) => (m.kind = "publish"))).toMatchObject({
      error: "verify_source_invalid",
    });
    expect(await withCand((m) => (m.base_tip = "f0".repeat(20)))).toMatchObject({
      error: "verify_source_mismatch",
    });
    expect(await withCand((m) => (m.base_tree = "f0".repeat(20)))).toMatchObject({
      error: "verify_source_mismatch",
    });
    expect(await withCand((m) => (m.run = "other"))).toMatchObject({
      error: "verify_source_mismatch",
    });
    expect(await withCand((m) => (m.removed = [`${DIR}/code-links.json`]))).toMatchObject({
      error: "verify_source_invalid",
    });
    expect(
      await withCand((m) => (m.files[`${PUB}themes/_quality.json`] = m.files[LINEAGE])),
    ).toMatchObject({ error: "verify_source_invalid" });
    expect(await withCand((m) => (m.int8_kernel = "x64-maddubs"))).toMatchObject({
      error: "verify_source_kernel",
    });
    expect(await withCand((m) => (m.event_time = "2026-12-19T00:00:00Z"))).toMatchObject({
      error: "verify_source_invalid",
    });
    expect(await withCand((m) => (m.files_sha256 = "0".repeat(64)))).toMatchObject({
      error: "verify_source_mismatch",
    });
    expect(await withCand((m) => (m.files[FEED].sha256 = "0".repeat(64)), true)).toMatchObject({
      error: "verify_source_mismatch",
    });
    expect(
      await resolveVerifyCandidate(bucket, {
        ...g,
        verify_manifest: "candidates/shadow/20261220T010000Z-c-20261220T010000Z-000000.json",
      }),
    ).toMatchObject({ error: "verify_source_mismatch" });
    expect(await resolveVerifyCandidate(bucket, { ...g, verify_run: "nobody" })).toMatchObject({
      error: "verify_source_missing",
    });
    expect(await resolveVerifyCandidate(undefined, g)).toMatchObject({
      error: "verify_check_failed",
    });
    // the start answers 409 with the error and writes nothing
    bucket.set(
      rmKey,
      enc(
        JSON.stringify({
          ...JSON.parse(rm0),
          summary: { ...JSON.parse(rm0).summary, exitCode: 2 },
        }),
      ),
    );
    const { r, c, store } = await startV(bucket, VERIFY(key));
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).toContain("verify_source_not_passed");
    expect(c.calls).toEqual([]);
    expect(store.peek()).toBeNull();
  });

  it("a gating A (its release) is no candidate source, and a candidate is no release source", async () => {
    const bucket = fakeBucket();
    const { out } = await candidateA(bucket);
    const RELEASE_KEY = "releases/shadow/20261220T010000Z-v-20261220T010000Z-abc123.json";
    // a release V naming the candidate key: refused by the body parser
    const { verify_source: _d, ...release } = VERIFY(out!.key!);
    expect(parseRunSpec({ ...BODY, gate: release }).ok).toBe(false);
    // a candidate V against a release key: refused by the body parser
    expect(parseRunSpec({ ...BODY, gate: VERIFY(RELEASE_KEY) }).ok).toBe(false);
  });
});

// ------------------------------------------------------------ serving + V's release

describe("#1052: the run-result host serves the candidate; V's release is the only verdict", () => {
  const req = (path: string, method = "GET") =>
    new Request(`http://run-result.paperpilot.internal${path}`, { method });

  it("serves the candidate manifest and its objects from candidates/ only", async () => {
    const bucket = fakeBucket();
    const { out } = await candidateA(bucket);
    const { store } = await startV(bucket, VERIFY(out!.key!));
    const serve = (path: string) =>
      serveVerifySource(
        req(path),
        new URL(`http://run-result.paperpilot.internal${path}`),
        async () => verifySourceForRun(await store.get(), V_RUN),
        bucket,
      );
    const m = await serve(PIPELINE_VERIFY_MANIFEST_PATH);
    expect(m.status).toBe(200);
    expect(await m.text()).toBe(bucket.text(out!.key!));
    const sha = await sha256Hex(A_FILES[LINEAGE]!);
    const o = await serve(`${PIPELINE_VERIFY_OBJECT_PREFIX}${sha}`);
    expect(o.status).toBe(200);
    expect(new Uint8Array(await o.arrayBuffer())).toEqual(A_FILES[LINEAGE]);
    // the same bytes under objects/sha256/ only: not served (candidates/ is the only source)
    const k = `candidates/objects/sha256/${sha}`;
    const kept = bucket.objects.get(k)!;
    bucket.objects.delete(k);
    bucket.set(`objects/sha256/${sha}`, A_FILES[LINEAGE]!);
    expect((await serve(`${PIPELINE_VERIFY_OBJECT_PREFIX}${sha}`)).status).not.toBe(200);
    bucket.objects.set(k, kept);
  });

  it("V's release carries `verify.source: candidate`, aggregates_match null; V's other bytes are candidate_mismatch", async () => {
    const bucket = fakeBucket();
    const { out } = await candidateA(bucket);
    const { store } = await startV(bucket, VERIFY(out!.key!));
    const v = await vRelease(bucket, store.peek()!);
    expect(v.out).toMatchObject({ state: "written" });
    const m = JSON.parse(bucket.text(v.out!.key!)!);
    expect(m.verify).toEqual({ ...store.peek()!.verify, aggregates_match: null });
    expect(bucket.objects.get(v.out!.key!)!.meta).toMatchObject({ verify_source: "candidate" });
    // the Publisher boundary (PR-e) is unchanged: a verify release is not a theme build
    await expect(
      loadShadowRunRelease(bucket as never, {
        slot: "shadow-1",
        run_id: V_RUN,
        manifest_key: v.out!.key!,
      }),
    ).rejects.toMatchObject({ code: "verify_release" });
    // V gated other bytes than A's candidate: no release
    const b2 = fakeBucket();
    const a2 = await candidateA(b2);
    const s2 = await startV(b2, VERIFY(a2.out!.key!));
    const other = await vRelease(b2, s2.store.peek()!, {
      ...V_BYTES,
      [FEED]: enc("<feed>other</feed>\n"),
    });
    expect(other.out).toMatchObject({ state: "skipped", reason: "candidate_mismatch" });
  });

  it("V alone is retried on the same candidate (after a V that failed); A is not run again", async () => {
    const bucket = fakeBucket();
    const { out } = await candidateA(bucket);
    const first = await startV(bucket, VERIFY(out!.key!), "verify-v-1052-a");
    expect(first.r.status).toBe(202);
    // V ends without a verdict (its Container failed): nothing published
    const failed = memoryStore({ ...first.store.peek()!, int8Kernel: "x64-vnni" });
    await recordRunSummary(failed, "verify-v-1052-a", summaryOf({ exitCode: 1 }));
    expect(
      await finalizeShadowRelease(
        { store: failed, bucket, inflight: new InflightOutputs(), now: () => 1 },
        "verify-v-1052-a",
      ),
    ).toMatchObject({ state: "skipped" });
    expect([...bucket.objects.keys()].some((k) => k.startsWith("releases/"))).toBe(false);
    const again = await startV(bucket, VERIFY(out!.key!), "verify-v-1052-b");
    expect(again.r.status).toBe(202);
    expect(again.store.peek()!.verify!.manifest_key).toBe(out!.key);
  });
});

// ------------------------------------------------------------ the wait

describe("#1052: the wait of a candidate V ends with the request (D-57-3)", () => {
  const wait = { polls: 0, peek_failures: 0 } as never;
  it("deadline = A's start + 30 min (never past V's start + its longest wait); the #1044 bound unchanged", () => {
    expect(VERIFY_CANDIDATE_REQUEST_MS).toBe(30 * 60_000);
    expect(VERIFY_CANDIDATE_WAIT_MAX_MS).toBe((5 + 4 + 30) * 60_000);
    expect(PIPELINE_VERIFY_CANDIDATE_MAX_RUN_MS).toBe((5 + 4 + 30 + 45) * 60_000);
    expect(PIPELINE_VERIFY_PREFETCH_MAX_RUN_MS).toBe((104 + 45) * 60_000);
    const v = A_STARTED + 30_000;
    expect(
      verifyWaitDeadline(v, { ...(wait as object), source_started_at: A_STARTED } as never, true),
    ).toBe(A_STARTED + 30 * 60_000);
    expect(verifyWaitDeadline(v, wait, true)).toBe(v + VERIFY_CANDIDATE_WAIT_MAX_MS);
    expect(
      verifyWaitDeadline(v, { ...(wait as object), source_started_at: A_STARTED } as never),
    ).toBe(A_STARTED + (90 + 5) * 60_000);
  });

  it("a candidate V needs a candidate-mode A; a release V a gating A; past the bound: verify_wait_timeout", () => {
    const peekOf = (gate: { tip: string; mode?: string }) =>
      peekVerifySource({ runId: A_RUN, startedAt: A_STARTED, gate }, A_RUN, A_STARTED);
    const base = { now: A_STARTED + 60_000, vStartedAt: A_STARTED + 1000, tip: TIP, wait };
    expect(
      decideVerifyWait({ ...base, peek: peekOf({ tip: TIP, mode: "candidate" }), candidate: true })
        .kind,
    ).toBe("wait");
    expect(
      decideVerifyWait({ ...base, peek: peekOf({ tip: TIP }), candidate: true }),
    ).toMatchObject({ kind: "end", error: "verify_source_invalid" });
    expect(
      decideVerifyWait({ ...base, peek: peekOf({ tip: TIP, mode: "candidate" }) }),
    ).toMatchObject({ kind: "end", error: "verify_source_invalid" });
    expect(
      decideVerifyWait({
        ...base,
        now: A_STARTED + 30 * 60_000,
        peek: peekOf({ tip: TIP, mode: "candidate" }),
        candidate: true,
      }),
    ).toMatchObject({ kind: "end", error: "verify_wait_timeout" });
    // the same moment is still within a release V's bound
    expect(
      decideVerifyWait({ ...base, now: A_STARTED + 30 * 60_000, peek: peekOf({ tip: TIP }) }).kind,
    ).toBe("wait");
  });
});
