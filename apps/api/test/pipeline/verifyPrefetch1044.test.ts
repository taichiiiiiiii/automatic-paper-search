// #1044 second half (design 57 §19.7.3, `verify.prefetch`): V starts with A
// on the other slot, fetches and restores T while A generates, then waits for
// A's release. What the pipeline Worker does:
//  - the start body `gate.prefetch: true` (strict; no verify_manifest; the
//    other slot only) → the env names only the switch; the record carries the
//    wait, never a marker, until A's release resolves;
//  - every end state of the wait (A runs / completes / fails / is stopped /
//    is refused / gives no release / is replaced / never appears / runs past
//    its bound; A's DO unreachable; R2 blinks; V's DO reset; V before A; V
//    after A's release; concurrent steps) — the release is served only after
//    the first half's resolver accepted it, and an ended wait frees the slot
//    with no release;
//  - V's ceiling counts its own work from the resolution; every other form's
//    ceiling, alarm, env, record and manifest is unchanged;
//  - the DO-to-DO wiring in worker.ts (verifyPeek, verifySourceFor, alarm).

import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SERVED_REPO_PREFIX } from "@paperpilot/core/served-paths";
import { describe, expect, it, vi } from "vitest";
import {
  PIPELINE_GATE_MODE_ENV,
  PIPELINE_GATE_VERIFY_PREFETCH_ENV,
  PIPELINE_GATE_VERIFY_PREFETCH_ON,
  PIPELINE_MAX_RUN_MS,
  type PipelineEnv,
  type PipelineRunSpec,
  parseRunSpec,
  pipelineContainerEnv,
} from "../../src/pipeline/container-env.js";
import {
  type ContainerControl,
  PIPELINE_SETTLE_MS,
  PIPELINE_START_STEP_TIMEOUT_MS,
  type PipelineRunRecord,
  pipelineAlarm,
  RUN_ID_TOMBSTONE_TTL_MS,
  type RunStore,
  recordRunSummary,
  startPipelineRun,
} from "../../src/pipeline/container-run.js";
import { recordRunImageCode } from "../../src/pipeline/run-code.js";
import {
  buildShadowManifest,
  finalizeShadowManifest,
  InflightOutputs,
  sha256Hex,
} from "../../src/pipeline/run-output.js";
import {
  finalizeShadowRelease,
  type ReleaseDraft,
  recordReleaseDraft,
  recordReleaseObject,
  releaseFilesDigest,
  releaseIdentity,
} from "../../src/pipeline/run-release.js";
import {
  type GateVerdictSummary,
  RUN_SUMMARY_SCHEMA,
  type RunSummary,
} from "../../src/pipeline/run-result.js";
import {
  PIPELINE_VERIFY_MANIFEST_PATH,
  PIPELINE_VERIFY_OBJECT_PREFIX,
  resolveVerifySource,
  serveVerifySource,
} from "../../src/pipeline/run-verify.js";
import {
  advanceVerifyWait,
  PIPELINE_VERIFY_PREFETCH_MAX_RUN_MS,
  peekVerifySource,
  runCeiling,
  VERIFY_APPEAR_MS,
  VERIFY_END_GRACE_MS,
  VERIFY_FINALIZE_MS,
  VERIFY_POLL_MS,
  VERIFY_POST_WAIT_MS,
  VERIFY_RESOLVE_TIMEOUT_MS,
  VERIFY_STALE_SOURCE_MS,
  VERIFY_START_WINDOW_MS,
  VERIFY_WAIT_GRACE_MS,
  VERIFY_WAIT_MAX_MS,
  type VerifyPeek,
  verifyLookupWithWait,
} from "../../src/pipeline/run-verify-wait.js";

vi.setConfig({ testTimeout: 60_000 });

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const pipelineModule = async <T>(rel: string) =>
  (await import(/* @vite-ignore */ pathToFileURL(join(repoRoot, rel)).href)) as T;

vi.mock("cloudflare:workers", () => {
  class DurableObject {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  }
  class WorkerEntrypoint {}
  return { DurableObject, WorkerEntrypoint };
});

const ENV: PipelineEnv = {
  EGRESS_S2_API_KEY: "s2-secret-AAAA1111",
  PACER_TOKEN: "pacer-secret-EEEE5555",
  EGRESS_PACER_ORIGIN: "https://paperpilot-themes.example.workers.dev",
};
const TIP = "a1".repeat(20);
const TREE = "b2".repeat(20);
const GATED_TREE = "e5".repeat(20);
const CODE = "c0".repeat(32);
const A_RUN = "theme-a-1044p";
const V_RUN = "verify-v-1044p";
const T0 = Date.parse("2026-12-28T01:00:00Z");
const PUB = SERVED_REPO_PREFIX;
const enc = (s: string) => new TextEncoder().encode(s);
const A_BYTES: Record<string, Uint8Array> = {
  [`${PUB}lineage-quality-v1.json`]: enc('{"rows":[]}\n'),
  [`${PUB}themes/themes-manifest.json`]: enc('{"themes":["speculative-decoding"]}\n'),
  [`${PUB}themes/_quality.json`]: enc('{"generated_at":"2026-12-28T01:00:00Z"}\n'),
  [`${PUB}themes/speculative-decoding/lineage.json`]: enc('{"nodes":[1],"edges":[]}\n'),
};

// ------------------------------------------------------------ fakes

function container(running = true) {
  let on = running;
  const destroyed: string[] = [];
  const c: ContainerControl & { destroyed: string[] } = {
    destroyed,
    get running() {
      return on;
    },
    images: { base: "registry.cloudflare.com/x@sha256:1" },
    start() {
      on = true;
    },
    monitor: () => new Promise<void>(() => {}),
    destroy: async (e?: unknown) => {
      destroyed.push(e instanceof Error ? e.message : String(e));
      on = false;
    },
    setInactivityTimeout: async () => {},
    interceptOutboundHttp: async () => {},
    interceptOutboundHttps: async () => {},
    interceptAllOutboundHttp: async () => {},
  };
  return c;
}

function memoryStore(initial: PipelineRunRecord | null = null) {
  let record: PipelineRunRecord | null = initial === null ? null : structuredClone(initial);
  const alarms: number[] = [];
  const consumed = new Map<string, number>();
  let puts = 0;
  const store: RunStore & {
    peek: () => PipelineRunRecord | null;
    alarms: number[];
    consumed: Map<string, number>;
    puts: () => number;
  } = {
    get: async () => (record === null ? null : structuredClone(record)),
    put: async (r) => {
      puts++;
      record = structuredClone(r);
    },
    clear: async () => {
      record = null;
    },
    setAlarm: async (at) => {
      alarms.push(at);
    },
    deleteAlarm: async () => {},
    consumeRunId: async (id) => {
      consumed.set(id, Date.now());
    },
    runIdConsumed: async (id) => consumed.has(id),
    peek: () => record,
    alarms,
    consumed,
    puts: () => puts,
  };
  return store;
}

function fakeBucket() {
  const objects = new Map<string, { bytes: Uint8Array; meta?: Record<string, string> }>();
  let failGet = false;
  return {
    objects,
    failGets(on: boolean) {
      failGet = on;
    },
    text: (k: string) => {
      const o = objects.get(k);
      return o === undefined ? undefined : new TextDecoder().decode(o.bytes);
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

const aRecord = (startedAt = T0, over: Partial<PipelineRunRecord> = {}): PipelineRunRecord => ({
  runId: A_RUN,
  lane: "quick",
  startedAt,
  slot: "shadow-0",
  gate: { tip: TIP, tree: TREE, code: "image" },
  int8Kernel: "x64-vnni",
  ...over,
});

/** A's slot Durable Object: its store (record) + consumed runIds, answering peeks like worker.ts. */
function slotA(initial: PipelineRunRecord | null = null) {
  const store = memoryStore(initial);
  const peek = async (_slot: string, runId: string): Promise<VerifyPeek> =>
    peekVerifySource(store.peek(), runId, store.consumed.get(runId) ?? null);
  return { store, peek };
}

/** A ends through the DO's own code paths (objects, draft, summary, release, run manifest). */
async function finishA(
  bucket: Bucket,
  a: ReturnType<typeof slotA>,
  opts: {
    verdict?: Partial<GateVerdictSummary>;
    summary?: Partial<RunSummary>;
    noImageCode?: boolean;
    endedAt?: number;
  } = {},
) {
  const rec = a.store.peek()!;
  if (!opts.noImageCode)
    expect(await recordRunImageCode(a.store, rec.runId, CODE, () => 1)).toMatchObject({
      ok: true,
    });
  for (const b of Object.values(A_BYTES))
    expect(
      (await recordReleaseObject({ store: a.store, bucket }, rec.runId, await sha256Hex(b), b)).ok,
    ).toBe(true);
  const draft = await draftOf(A_BYTES);
  expect(await recordReleaseDraft(a.store, rec.runId, draft)).toEqual({ ok: true });
  const gv = verdictOf({ files_sha256: draft.files_sha256, ...opts.verdict });
  expect(await recordRunSummary(a.store, rec.runId, summaryOf(gv, opts.summary))).toEqual({
    ok: true,
  });
  const deps = {
    store: a.store,
    bucket,
    inflight: new InflightOutputs(),
    now: () => rec.startedAt + 60_000,
  };
  const out = await finalizeShadowRelease(deps, rec.runId);
  await finalizeShadowManifest(deps, rec.runId);
  if (opts.endedAt !== undefined) {
    const cur = a.store.peek()!;
    await a.store.put({ ...cur, endedAt: opts.endedAt, outcome: "exited", exitCode: 0 });
  }
  return { out, draft };
}

const PREFETCH = (over: Record<string, unknown> = {}) => ({
  mode: "verify",
  prefetch: true,
  tip: TIP,
  tree: TREE,
  code: "image",
  verify_run: A_RUN,
  verify_slot: "shadow-0",
  ...over,
});
const BODY = { runId: V_RUN, lane: "background", args: [] as string[] };
const specOf = (body: unknown): PipelineRunSpec => {
  const r = parseRunSpec(body);
  if (!r.ok) throw new Error(r.error);
  return r.spec;
};

const entrypoints = {
  egressFor: (host: string) => ({ registeredHost: host }) as unknown as Fetcher,
  deny: { deny: true } as unknown as Fetcher,
  runResult: (runId: string) => ({ runResult: runId }) as unknown as Fetcher,
};

/** V started through the real start (prefetch), at `at`. */
async function startV(bucket: Bucket, at: number, gate = PREFETCH(), slot = "shadow-1") {
  const c = container(false);
  const store = memoryStore();
  const r = await startPipelineRun(
    {
      container: c,
      entrypoints,
      store,
      env: ENV,
      gate: { starting: false },
      now: () => at,
      bucket,
    },
    { ...specOf({ ...BODY, gate }), ...(slot === "" ? {} : { slot: slot as "shadow-1" }) },
  );
  return { r, c, store };
}

/** One wait step of V at `now` (a poll or an alarm). */
function stepper(
  v: ReturnType<typeof memoryStore>,
  a: { peek: (slot: string, runId: string) => Promise<VerifyPeek> },
  bucket: Bucket | undefined,
) {
  return (now: number) =>
    advanceVerifyWait(
      { store: v, peek: a.peek as never, bucket: bucket as never, now: () => now },
      V_RUN,
    );
}

// ------------------------------------------------------------ the start body

describe("#1044 prefetch: the start body", () => {
  it("accepts exactly {mode, prefetch: true, tip, tree, verify_run, verify_slot} with the image code", () => {
    expect(parseRunSpec({ ...BODY, gate: PREFETCH() })).toEqual({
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
          prefetch: true,
        },
      },
    });
    for (const over of [
      { prefetch: false },
      { prefetch: "true" },
      { prefetch: 1 },
      { prefetch: null },
      { verify_manifest: "releases/shadow/20261228T010000Z-v-20261228T010000Z-abc123.json" },
      { verify_slot: "shadow-2" },
      { verify_run: "bad id!" },
      { overlap: false },
      { cursor: TIP },
    ])
      expect(parseRunSpec({ ...BODY, gate: PREFETCH(over) }), JSON.stringify(over)).toEqual({
        ok: false,
        error: "invalid_gate",
      });
    expect(parseRunSpec({ ...BODY, gate: PREFETCH({ code: "tree" }) })).toEqual({
      ok: false,
      error: "verify_needs_image",
    });
    expect(parseRunSpec({ ...BODY, args: ["--x"], gate: PREFETCH() })).toEqual({
      ok: false,
      error: "verify_with_args",
    });
    expect(parseRunSpec({ ...BODY, runId: A_RUN, gate: PREFETCH() })).toEqual({
      ok: false,
      error: "verify_self",
    });
  });

  it("the switch, the poll interval and the wait bound are the wrapper's (pinned equal)", async () => {
    const w = await pipelineModule<{
      RUN_GATE_VERIFY_PREFETCH_ENV: string;
      RUN_GATE_VERIFY_PREFETCH_ON: string;
      VERIFY_POLL_MS: number;
      VERIFY_WAIT_MAX_MS: number;
      verifyGateRequest(env: Record<string, string | undefined>): unknown;
    }>("apps/pipeline/src/lineage/theme/containerGate.ts");
    expect(PIPELINE_GATE_VERIFY_PREFETCH_ENV).toBe(w.RUN_GATE_VERIFY_PREFETCH_ENV);
    expect(PIPELINE_GATE_VERIFY_PREFETCH_ON).toBe(w.RUN_GATE_VERIFY_PREFETCH_ON);
    expect(VERIFY_POLL_MS).toBe(w.VERIFY_POLL_MS);
    expect(VERIFY_WAIT_MAX_MS).toBe(w.VERIFY_WAIT_MAX_MS);
    const env = pipelineContainerEnv(ENV, specOf({ ...BODY, gate: PREFETCH() }));
    if (!env.ok) throw new Error(env.error);
    expect(w.verifyGateRequest(env.env)).toEqual({ tip: TIP, tree: TREE, prefetch: true });
  });

  it("the env adds only the switch (pinned to the wrapper's); the first-half env is unchanged", async () => {
    const env = pipelineContainerEnv(ENV, specOf({ ...BODY, gate: PREFETCH() }));
    if (!env.ok) throw new Error(env.error);
    expect(env.env[PIPELINE_GATE_VERIFY_PREFETCH_ENV]).toBe(PIPELINE_GATE_VERIFY_PREFETCH_ON);
    expect(env.env[PIPELINE_GATE_MODE_ENV]).toBe("verify");
    for (const leak of [A_RUN, "shadow-0"]) expect(JSON.stringify(env.env)).not.toContain(leak);
    const key = (await releaseIdentity("shadow-0", A_RUN, T0)).key;
    const first = pipelineContainerEnv(
      ENV,
      specOf({
        ...BODY,
        gate: {
          mode: "verify",
          tip: TIP,
          tree: TREE,
          code: "image",
          verify_run: A_RUN,
          verify_slot: "shadow-0",
          verify_manifest: key,
        },
      }),
    );
    if (!first.ok) throw new Error(first.error);
    const { [PIPELINE_GATE_VERIFY_PREFETCH_ENV]: sw, ...rest } = env.env;
    expect(sw).toBe("on");
    expect(rest).toEqual(first.env);
    expect(PIPELINE_GATE_VERIFY_PREFETCH_ENV in first.env).toBe(false);
  });

  it("the start writes the wait (no marker, nothing read from R2), alarm in PIPELINE_SETTLE_MS; same or no slot = 409", async () => {
    const bucket = fakeBucket();
    bucket.failGets(true); // a prefetch start reads nothing of A from R2
    const { r, store } = await startV(bucket, T0);
    expect(r.status).toBe(202);
    const rec = store.peek()!;
    expect(rec.gate).toEqual({
      mode: "verify",
      tip: TIP,
      tree: TREE,
      code: "image",
      verify_run: A_RUN,
      verify_slot: "shadow-0",
      prefetch: true,
    });
    expect(rec.verify).toBeUndefined();
    expect(rec.verifyWait).toEqual({ polls: 0, peek_failures: 0 });
    expect(store.alarms).toEqual([T0 + PIPELINE_SETTLE_MS]);
    for (const slot of ["shadow-0", ""]) {
      const b = fakeBucket();
      const s2 = await startV(b, T0, PREFETCH(), slot);
      expect(s2.r).toEqual({ status: 409, body: { ok: false, error: "verify_prefetch_slot" } });
      expect(s2.store.peek()).toBeNull();
      expect(s2.store.consumed.size).toBe(0);
    }
  });
});

// ------------------------------------------------------------ the wait's end states

describe("#1044 prefetch: the wait (every end state)", () => {
  it("A runs: 202; A completes with a release: the first half's resolver, the same marker as a first-half start", async () => {
    const bucket = fakeBucket();
    const a = slotA(aRecord(T0 + 2_000));
    a.store.consumed.set(A_RUN, T0 + 1_000);
    const { store: v } = await startV(bucket, T0);
    const step = stepper(v, a, bucket);
    expect(await step(T0 + 10_000)).toEqual({ state: "waiting", retryAfterMs: VERIFY_POLL_MS });
    expect(v.peek()!.verifyWait).toMatchObject({
      polls: 1,
      source_seen_at: T0 + 10_000,
      source_started_at: T0 + 2_000,
    });
    // A summarized, its release + run manifest written (manifestKey set by finalizeShadowManifest)
    await finishA(bucket, a);
    expect(await step(T0 + 300_000)).toEqual({ state: "not_waiting" });
    const rec = v.peek()!;
    const key = (await releaseIdentity("shadow-0", A_RUN, T0 + 2_000)).key;
    const expected = await resolveVerifySource(bucket, {
      tip: TIP,
      verify_run: A_RUN,
      verify_slot: "shadow-0",
      verify_manifest: key,
    });
    if (!expected.ok) throw new Error(expected.error);
    expect(rec.verify).toEqual(expected.marker);
    expect(rec.verifyWait!.resolved_at).toBe(T0 + 300_000);
    // its ceiling now counts from the resolution
    expect(v.alarms.at(-1)).toBe(T0 + 300_000 + VERIFY_POST_WAIT_MS);
    expect(runCeiling(rec)).toBe(T0 + 300_000 + VERIFY_POST_WAIT_MS);
    // the run-result host serves the manifest only now
    const lookup = () =>
      verifyLookupWithWait(
        { store: v, peek: a.peek as never, bucket, now: () => T0 + 301_000 },
        V_RUN,
      );
    const res = await serveVerifySource(
      new Request(`http://run-result.paperpilot.internal${PIPELINE_VERIFY_MANIFEST_PATH}`),
      new URL(`http://run-result.paperpilot.internal${PIPELINE_VERIFY_MANIFEST_PATH}`),
      lookup,
      bucket as never,
    );
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bucket.objects.get(key)!.bytes);
  });

  it("while waiting the manifest answers 202 (retry-after) and an object 409; nothing from R2 is served", async () => {
    const bucket = fakeBucket();
    const a = slotA(aRecord(T0));
    a.store.consumed.set(A_RUN, T0);
    const { store: v } = await startV(bucket, T0);
    const lookup = () =>
      verifyLookupWithWait(
        { store: v, peek: a.peek as never, bucket, now: () => T0 + 5_000 },
        V_RUN,
      );
    const host = "http://run-result.paperpilot.internal";
    const m = await serveVerifySource(
      new Request(`${host}${PIPELINE_VERIFY_MANIFEST_PATH}`),
      new URL(`${host}${PIPELINE_VERIFY_MANIFEST_PATH}`),
      lookup,
      bucket as never,
    );
    expect(m.status).toBe(202);
    expect(m.headers.get("retry-after")).toBe("5");
    expect(await m.json()).toEqual({ ok: false, error: "verify_waiting", retryAfter: 5 });
    const o = await serveVerifySource(
      new Request(`${host}${PIPELINE_VERIFY_OBJECT_PREFIX}${"0".repeat(64)}`),
      new URL(`${host}${PIPELINE_VERIFY_OBJECT_PREFIX}${"0".repeat(64)}`),
      lookup,
      bucket as never,
    );
    expect(o.status).toBe(409);
    expect(await o.json()).toEqual({ ok: false, error: "verify_waiting" });
  });

  it("A fails or is stopped before any summary: verify_source_not_passed at once; 409; no release; the alarm frees the slot", async () => {
    for (const outcome of ["failed", "stopped", "timed_out"] as const) {
      const bucket = fakeBucket();
      const a = slotA(aRecord(T0, { endedAt: T0 + 40_000, outcome }));
      a.store.consumed.set(A_RUN, T0);
      const { store: v } = await startV(bucket, T0);
      expect(await stepper(v, a, bucket)(T0 + 45_000)).toEqual({
        state: "ended",
        error: "verify_source_not_passed",
      });
      const rec = v.peek()!;
      expect(rec.verify).toBeUndefined();
      expect(rec.verifyWait).toMatchObject({
        ended_at: T0 + 45_000,
        error: "verify_source_not_passed",
      });
      expect(v.alarms.at(-1)).toBe(T0 + 45_000 + VERIFY_END_GRACE_MS);
      // later polls get the same refusal (409), never A's bytes
      const lookup = await verifyLookupWithWait(
        { store: v, peek: a.peek as never, bucket, now: () => T0 + 50_000 },
        V_RUN,
      );
      expect(lookup).toEqual({ ok: false, error: "verify_source_not_passed" });
      // a summary V's wrapper might still post never yields a release
      const gv = verdictOf({ files_sha256: (await draftOf(A_BYTES)).files_sha256 });
      await recordRunSummary(v, V_RUN, summaryOf(gv), () => T0 + 51_000);
      const rel = await finalizeShadowRelease(
        { store: v, bucket, inflight: new InflightOutputs(), now: () => T0 + 52_000 },
        V_RUN,
      );
      expect(rel).toMatchObject({ state: "skipped", reason: "verify_marker_missing" });
      expect([...bucket.objects.keys()].some((k) => k.startsWith("releases/"))).toBe(false);
    }
  });

  it("the alarm destroys a V whose wrapper did not exit within VERIFY_END_GRACE_MS of the end (slot free)", async () => {
    const bucket = fakeBucket();
    const a = slotA(aRecord(T0, { endedAt: T0 + 40_000, outcome: "failed", exitCode: 1 }));
    a.store.consumed.set(A_RUN, T0);
    const { store: v } = await startV(bucket, T0);
    const c = container(true);
    const advance = (runId: string) =>
      advanceVerifyWait({ store: v, peek: a.peek as never, bucket, now: () => T0 + 45_000 }, runId);
    // first alarm: the step ends the wait; within the grace the Container keeps running
    await pipelineAlarm({
      container: c,
      store: v,
      gate: { starting: false },
      now: () => T0 + 45_000,
      advanceVerify: advance,
    });
    expect(v.peek()!.verifyWait!.error).toBe("verify_source_not_passed");
    expect(c.running).toBe(true);
    expect(v.peek()!.endedAt).toBeUndefined();
    // after the grace: destroyed, record closed
    await pipelineAlarm({
      container: c,
      store: v,
      gate: { starting: false },
      now: () => T0 + 45_000 + VERIFY_END_GRACE_MS,
      advanceVerify: advance,
    });
    expect(c.running).toBe(false);
    expect(c.destroyed).toEqual(["pipeline run stopped"]);
    expect(v.peek()).toMatchObject({
      endedAt: T0 + 45_000 + VERIFY_END_GRACE_MS,
      outcome: "stopped",
    });
  });

  it("A refused (never consumed): verify_source_missing at VERIFY_APPEAR_MS; A whose start failed after the checks: at VERIFY_START_WINDOW_MS", async () => {
    const bucket = fakeBucket();
    const none = slotA(null);
    const { store: v } = await startV(bucket, T0);
    const step = stepper(v, none, bucket);
    expect((await step(T0 + VERIFY_APPEAR_MS - 1)).state).toBe("waiting");
    expect(await step(T0 + VERIFY_APPEAR_MS)).toEqual({
      state: "ended",
      error: "verify_source_missing",
    });
    // consumed (tombstone) but no record: start in progress, then failed
    const b2 = fakeBucket();
    const half = slotA(null);
    half.store.consumed.set(A_RUN, T0 + 3_000);
    const { store: v2 } = await startV(b2, T0);
    const s2 = stepper(v2, half, b2);
    expect((await s2(T0 + 3_000 + VERIFY_START_WINDOW_MS - 1)).state).toBe("waiting");
    expect(await s2(T0 + 3_000 + VERIFY_START_WINDOW_MS)).toEqual({
      state: "ended",
      error: "verify_source_missing",
    });
  });

  it("A's gate fails / A passes but its release was skipped: the resolver's refusal ends the wait", async () => {
    const bucket = fakeBucket();
    const a = slotA(aRecord(T0));
    a.store.consumed.set(A_RUN, T0);
    await finishA(bucket, a, {
      verdict: { verdict: "fail", failures: 1, attributed: 1, first_failed: "G3" as never },
    });
    const { store: v } = await startV(bucket, T0 + 1_000);
    expect(await stepper(v, a, bucket)(T0 + 400_000)).toEqual({
      state: "ended",
      error: "verify_source_not_passed",
    });
    const b2 = fakeBucket();
    const a2 = slotA(aRecord(T0));
    a2.store.consumed.set(A_RUN, T0);
    const fin = await finishA(b2, a2, { noImageCode: true }); // gate_code_unconfirmed → skipped
    expect(fin.out).toMatchObject({ state: "skipped", reason: "gate_code_unconfirmed" });
    const { store: v2 } = await startV(b2, T0 + 1_000);
    expect(await stepper(v2, a2, b2)(T0 + 400_000)).toEqual({
      state: "ended",
      error: "verify_source_release_skipped",
    });
  });

  it("A summarized but its run manifest never comes: waits VERIFY_FINALIZE_MS, then the resolver decides (missing)", async () => {
    const bucket = fakeBucket();
    const a = slotA(aRecord(T0, { summary: summaryOf(verdictOf()) }));
    a.store.consumed.set(A_RUN, T0);
    const { store: v } = await startV(bucket, T0);
    const step = stepper(v, a, bucket);
    expect((await step(T0 + 100_000)).state).toBe("waiting");
    expect(v.peek()!.verifyWait!.source_summary_seen_at).toBe(T0 + 100_000);
    expect((await step(T0 + 100_000 + VERIFY_FINALIZE_MS - 1)).state).toBe("waiting");
    expect(await step(T0 + 100_000 + VERIFY_FINALIZE_MS)).toEqual({
      state: "ended",
      error: "verify_source_missing",
    });
  });

  it("A replaced by another run on its slot: after A completed, the release still resolves; before A ever came, verify_source_replaced", async () => {
    const bucket = fakeBucket();
    const a = slotA(aRecord(T0));
    a.store.consumed.set(A_RUN, T0);
    await finishA(bucket, a);
    // another run takes A's slot (A's record is gone, its tombstone stays)
    await a.store.put({ ...aRecord(T0 + 600_000), runId: "other-run" });
    a.store.consumed.set("other-run", T0 + 600_000);
    const { store: v } = await startV(bucket, T0 + 10_000);
    expect(await stepper(v, a, bucket)(T0 + 700_000)).toEqual({ state: "not_waiting" });
    expect(v.peek()!.verify?.run).toBe(A_RUN);
    // A replaced with no release: the resolver ends it (A's run manifest says not passed)
    const b3 = fakeBucket();
    const a3 = slotA(aRecord(T0));
    a3.store.consumed.set(A_RUN, T0);
    await finishA(b3, a3, {
      verdict: { verdict: "fail", failures: 1, attributed: 1, first_failed: "G3" as never },
    });
    await a3.store.put({ ...aRecord(T0 + 600_000), runId: "other-run" });
    const { store: v3 } = await startV(b3, T0 + 10_000);
    expect(await stepper(v3, a3, b3)(T0 + 700_000)).toEqual({
      state: "ended",
      error: "verify_source_not_passed",
    });
    // another run started on A's slot after V, A never came
    const b2 = fakeBucket();
    const other = slotA({ ...aRecord(T0 + 5_000), runId: "other-run" });
    const { store: v2 } = await startV(b2, T0);
    expect(await stepper(v2, other, b2)(T0 + 6_000)).toEqual({
      state: "ended",
      error: "verify_source_replaced",
    });
  });

  it("A is not a theme build or gates another T: ended at the first peek (invalid / mismatch)", async () => {
    for (const [over, error] of [
      [
        { gate: { tip: TIP, tree: TREE, mode: "ingest" as const, cursor: TIP, cursor_tree: TREE } },
        "verify_source_invalid",
      ],
      [{ gate: undefined }, "verify_source_invalid"],
      [
        { snapshot: { prefix: "snapshots/x/y/", sha256: "0".repeat(64), size: 1 } as never },
        "verify_source_invalid",
      ],
      [{ gate: { tip: "f".repeat(40), tree: TREE } }, "verify_source_mismatch"],
    ] as const) {
      const bucket = fakeBucket();
      const a = slotA(aRecord(T0, over as Partial<PipelineRunRecord>));
      a.store.consumed.set(A_RUN, T0);
      const { store: v } = await startV(bucket, T0);
      expect(await stepper(v, a, bucket)(T0 + 5_000), error).toEqual({ state: "ended", error });
    }
  });

  it("the bound: A's ceiling (its lane limit) + 5 min, never past VERIFY_WAIT_MAX_MS from V's start", async () => {
    const bucket = fakeBucket();
    const a = slotA(aRecord(T0 + 60_000));
    a.store.consumed.set(A_RUN, T0 + 60_000);
    const { store: v } = await startV(bucket, T0);
    const step = stepper(v, a, bucket);
    const bound = T0 + 60_000 + PIPELINE_MAX_RUN_MS + VERIFY_WAIT_GRACE_MS;
    expect((await step(bound - 1)).state).toBe("waiting");
    expect(await step(bound)).toEqual({ state: "ended", error: "verify_wait_timeout" });
    expect(VERIFY_WAIT_MAX_MS).toBe(
      VERIFY_APPEAR_MS + VERIFY_START_WINDOW_MS + PIPELINE_MAX_RUN_MS + VERIFY_WAIT_GRACE_MS,
    );
    expect(VERIFY_START_WINDOW_MS).toBe(2 * PIPELINE_START_STEP_TIMEOUT_MS);
  });

  it("A's DO unreachable: a failed peek is a wait (counted) until the bound; R2 blinking during the resolve is a wait", async () => {
    const bucket = fakeBucket();
    const failing = {
      peek: async (): Promise<VerifyPeek> => Promise.reject(new Error("do reset")),
    };
    const { store: v } = await startV(bucket, T0);
    const step = stepper(v, failing, bucket);
    expect((await step(T0 + 5_000)).state).toBe("waiting");
    expect(v.peek()!.verifyWait).toMatchObject({ polls: 1, peek_failures: 1 });
    expect(await step(T0 + VERIFY_WAIT_MAX_MS)).toEqual({
      state: "ended",
      error: "verify_wait_timeout",
    });
    // a peek that never answers is bounded too
    const hang = { peek: () => new Promise<VerifyPeek>(() => {}) };
    const { store: vh } = await startV(fakeBucket(), T0);
    const r = await advanceVerifyWait(
      {
        store: vh,
        peek: hang.peek as never,
        bucket: undefined,
        now: () => T0 + 5_000,
        peekTimeoutMs: 20,
      },
      V_RUN,
    );
    expect(r.state).toBe("waiting");
    expect(vh.peek()!.verifyWait!.peek_failures).toBe(1);
    // R2 down when A is done: no end, a later step resolves
    const b2 = fakeBucket();
    const a = slotA(aRecord(T0));
    a.store.consumed.set(A_RUN, T0);
    await finishA(b2, a);
    const { store: v2 } = await startV(b2, T0);
    b2.failGets(true);
    expect((await stepper(v2, a, b2)(T0 + 400_000)).state).toBe("waiting");
    b2.failGets(false);
    expect((await stepper(v2, a, b2)(T0 + 405_000)).state).toBe("not_waiting");
    expect(v2.peek()!.verify?.run).toBe(A_RUN);
  });

  it("V's DO reset during the wait: a fresh object on the same storage continues from the stored wait", async () => {
    const bucket = fakeBucket();
    const a = slotA(aRecord(T0));
    a.store.consumed.set(A_RUN, T0);
    const { store: v } = await startV(bucket, T0);
    expect((await stepper(v, a, bucket)(T0 + 5_000)).state).toBe("waiting");
    await finishA(bucket, a);
    // a new instance: new deps, same storage (the record is all the wait has)
    const fresh = memoryStore(v.peek());
    expect((await stepper(fresh, a, bucket)(T0 + 400_000)).state).toBe("not_waiting");
    expect(fresh.peek()!.verifyWait).toMatchObject({ polls: 2, source_seen_at: T0 + 5_000 });
    expect(fresh.peek()!.verify?.run).toBe(A_RUN);
  });

  it("V before A: waits while A is absent, then A starts and completes; V after A's release: resolved at its first poll", async () => {
    const bucket = fakeBucket();
    const a = slotA(null);
    const { store: v } = await startV(bucket, T0);
    const step = stepper(v, a, bucket);
    expect((await step(T0 + 60_000)).state).toBe("waiting");
    a.store.consumed.set(A_RUN, T0 + 90_000);
    await a.store.put(aRecord(T0 + 90_000));
    expect((await step(T0 + 120_000)).state).toBe("waiting");
    await finishA(bucket, a);
    expect((await step(T0 + 600_000)).state).toBe("not_waiting");
    expect(v.peek()!.verifyWait).toMatchObject({ source_started_at: T0 + 90_000, polls: 3 });
    // V finished its prefetch after A's release exists
    const b2 = fakeBucket();
    const a2 = slotA(aRecord(T0));
    a2.store.consumed.set(A_RUN, T0);
    await finishA(b2, a2, { endedAt: T0 + 300_000 });
    const { store: v2 } = await startV(b2, T0 + 1_000);
    expect((await stepper(v2, a2, b2)(T0 + 310_000)).state).toBe("not_waiting");
    expect(v2.peek()!.verifyWait).toMatchObject({ polls: 1, resolved_at: T0 + 310_000 });
  });

  it("two steps at once (a poll and the alarm): one resolution, written once", async () => {
    const bucket = fakeBucket();
    const a = slotA(aRecord(T0));
    a.store.consumed.set(A_RUN, T0);
    await finishA(bucket, a);
    const { store: v } = await startV(bucket, T0);
    const step = stepper(v, a, bucket);
    const [x, y] = await Promise.all([step(T0 + 400_000), step(T0 + 400_001)]);
    expect([x.state, y.state]).toEqual(["not_waiting", "not_waiting"]);
    expect(v.peek()!.verify?.run).toBe(A_RUN);
  });

  it("a resolved prefetch V's release is the first half's (marker, candidate check), and its summary time is stamped", async () => {
    const bucket = fakeBucket();
    const a = slotA(aRecord(T0));
    a.store.consumed.set(A_RUN, T0);
    const { store: v } = await startV(bucket, T0);
    // A still runs at V's first peek, then finishes: the bracket of L2's start
    expect((await stepper(v, a, bucket)(T0 + 100_000)).state).toBe("waiting");
    await finishA(bucket, a);
    await stepper(v, a, bucket)(T0 + 400_000);
    expect(await recordRunImageCode(v, V_RUN, CODE, () => 1)).toMatchObject({ ok: true });
    for (const b of Object.values(A_BYTES))
      expect(
        (await recordReleaseObject({ store: v, bucket }, V_RUN, await sha256Hex(b), b)).ok,
      ).toBe(true);
    const draft = await draftOf(A_BYTES);
    expect(await recordReleaseDraft(v, V_RUN, draft)).toEqual({ ok: true });
    expect(
      await recordRunSummary(
        v,
        V_RUN,
        summaryOf(verdictOf({ files_sha256: draft.files_sha256 })),
        () => T0 + 450_000,
      ),
    ).toEqual({ ok: true });
    expect(v.peek()!.verifyWait!.summary_at).toBe(T0 + 450_000);
    const deps = { store: v, bucket, inflight: new InflightOutputs(), now: () => T0 + 451_000 };
    const rel = await finalizeShadowRelease(deps, V_RUN);
    expect(rel).toMatchObject({ state: "written", aggregates_match: true });
    const m = JSON.parse(bucket.text(rel!.key!)!);
    expect(m.verify).toMatchObject({ run: A_RUN, slot: "shadow-0", aggregates_match: true });
    await finalizeShadowManifest(deps, V_RUN);
    const rm = JSON.parse(bucket.text(`shadow/shadow-1/${V_RUN}/manifest.json`)!);
    expect(rm.verify.run).toBe(A_RUN);
    expect(rm.verify_wait).toMatchObject({
      resolved_at: T0 + 400_000,
      summary_at: T0 + 450_000,
      source_seen_at: T0 + 100_000,
      source_summary_unseen_at: T0 + 100_000,
      source_summary_seen_at: T0 + 400_000,
    });
  });
});

// ------------------------------------------------------------ ceilings; other forms unchanged

describe("#1044 prefetch: ceilings and the unchanged forms", () => {
  it("runCeiling: 90 min for every other form; a prefetch V's longest wait + its work, then resolution + 45 min", () => {
    const g = { tip: TIP, tree: TREE };
    expect(runCeiling({ startedAt: T0 })).toBe(T0 + PIPELINE_MAX_RUN_MS);
    for (const gate of [
      g,
      { ...g, mode: "ingest" },
      { ...g, mode: "replay" },
      { ...g, mode: "verify" },
    ])
      expect(runCeiling({ startedAt: T0, gate })).toBe(T0 + PIPELINE_MAX_RUN_MS);
    const p = { startedAt: T0, gate: { ...g, mode: "verify", prefetch: true as const } };
    expect(runCeiling(p)).toBe(T0 + PIPELINE_VERIFY_PREFETCH_MAX_RUN_MS);
    expect(PIPELINE_VERIFY_PREFETCH_MAX_RUN_MS).toBe(VERIFY_WAIT_MAX_MS + VERIFY_POST_WAIT_MS);
    expect(
      runCeiling({ ...p, verifyWait: { polls: 3, peek_failures: 0, resolved_at: T0 + 600_000 } }),
    ).toBe(T0 + 600_000 + VERIFY_POST_WAIT_MS);
    // a runId tombstone outlives the longest run (late intercepts never bind to a retry)
    expect(RUN_ID_TOMBSTONE_TTL_MS).toBeGreaterThan(PIPELINE_VERIFY_PREFETCH_MAX_RUN_MS);
  });

  it("a waiting V is timed_out only at its own ceiling; the first-half V and a theme build keep 90 min", async () => {
    const bucket = fakeBucket();
    const { store: v } = await startV(bucket, T0);
    // stop the wait from ending first: A is running and alive the whole time
    const a = slotA(aRecord(T0));
    a.store.consumed.set(A_RUN, T0);
    const c = container(true);
    await pipelineAlarm({
      container: c,
      store: v,
      gate: { starting: false },
      now: () => T0 + PIPELINE_MAX_RUN_MS,
    });
    expect(v.peek()!.endedAt).toBeUndefined();
    expect(c.running).toBe(true);
    await pipelineAlarm({
      container: c,
      store: v,
      gate: { starting: false },
      now: () => T0 + PIPELINE_VERIFY_PREFETCH_MAX_RUN_MS,
    });
    expect(v.peek()).toMatchObject({ outcome: "timed_out" });
    // a theme build (no prefetch) at 90 min
    const t = memoryStore(aRecord(T0));
    const c2 = container(true);
    await pipelineAlarm({
      container: c2,
      store: t,
      gate: { starting: false },
      now: () => T0 + PIPELINE_MAX_RUN_MS,
    });
    expect(t.peek()).toMatchObject({ outcome: "timed_out" });
  });

  it("the alarm of every other form takes no wait step and reads nothing more (advanceVerify never called)", async () => {
    const calls: string[] = [];
    const t = memoryStore(aRecord(T0));
    const c = container(true);
    await pipelineAlarm({
      container: c,
      store: t,
      gate: { starting: false },
      now: () => T0 + 60_000,
      advanceVerify: async (id) => {
        calls.push(id);
      },
    });
    expect(calls).toEqual([]);
    expect(t.alarms).toEqual([T0 + 60_000 + PIPELINE_SETTLE_MS]);
  });

  it("records, summaries and run manifests of the other forms are unchanged (no verifyWait, no verify_wait, no summary_at)", async () => {
    const t = memoryStore(aRecord(T0));
    await recordRunSummary(t, A_RUN, summaryOf(verdictOf()), () => T0 + 1);
    expect(Object.keys(t.peek()!).sort()).toEqual(
      ["gate", "int8Kernel", "lane", "runId", "slot", "startedAt", "summary"].sort(),
    );
    const m = buildShadowManifest({ ...t.peek()!, slot: "shadow-0" } as never)!;
    expect(Object.hasOwn(m, "verify_wait")).toBe(false);
    expect(Object.hasOwn(m, "verify")).toBe(false);
  });
});

// ------------------------------------------------------------ worker.ts wiring

describe("#1044 prefetch: worker.ts (DO-to-DO peek, verifySourceFor, alarm)", () => {
  function fakeCtx(name: string, running: boolean) {
    const storage = new Map<string, unknown>();
    let alarm: number | null = null;
    const c = container(running);
    return {
      name,
      c,
      storage,
      get alarm() {
        return alarm;
      },
      ctx: {
        container: c,
        id: { toString: () => name },
        storage: {
          get: async (k: string) => structuredClone(storage.get(k)),
          put: async (k: string, v: unknown) => {
            storage.set(k, structuredClone(v));
          },
          delete: async (k: string) => storage.delete(k),
          list: async () => new Map(),
          setAlarm: async (at: number) => {
            alarm = at;
          },
          deleteAlarm: async () => {
            alarm = null;
          },
        },
        blockConcurrencyWhile: <T>(fn: () => Promise<T>) => fn(),
        waitUntil: () => {},
        exports: { Egress: () => ({}), EgressDeny: {}, RunResult: () => ({}) },
      },
    };
  }

  it("V's DO peeks A's slot object, resolves from R2 and serves; A's end without a summary ends V", async () => {
    const { PipelineContainer } = await import("../../src/pipeline/worker.js");
    const bucket = fakeBucket();
    // A's DO: a theme build, its runId consumed, finished with a release
    const aSide = fakeCtx("shadow-0", false);
    const aStore = slotA(aRecord(T0));
    aStore.store.consumed.set(A_RUN, T0);
    await finishA(bucket, aStore, { endedAt: T0 + 300_000 });
    aSide.storage.set("run", aStore.store.peek());
    aSide.storage.set(`consumed-run:${A_RUN}`, T0);
    const vSide = fakeCtx("shadow-1", true);
    const { store: vStore } = await startV(fakeBucket(), T0 + 1_000);
    vSide.storage.set("run", vStore.peek());
    const objects = new Map<string, unknown>();
    const env = {
      SHADOW_R2: bucket,
      PIPELINE: {
        idFromName: (n: string) => ({ toString: () => n }),
        idFromString: (s: string) => ({ toString: () => s }),
        get: (id: { toString(): string }) => objects.get(id.toString()),
      },
    };
    const aDo = new PipelineContainer(aSide.ctx as never, env as never);
    const vDo = new PipelineContainer(vSide.ctx as never, env as never);
    objects.set("shadow-0", aDo);
    objects.set("shadow-1", vDo);
    const peek = await aDo.verifyPeek(A_RUN);
    expect(peek).toEqual({
      run: {
        startedAt: T0,
        tip: TIP,
        theme_build: true,
        ended: true,
        summary: true,
        ended_at: T0 + 300_000,
        manifest: true,
      },
      consumed_at: T0,
      other_started_at: null,
    });
    await expect(aDo.verifyPeek("bad id!")).rejects.toThrow(/bad runId/);
    const found = await vDo.verifySourceFor(V_RUN);
    expect(found.ok).toBe(true);
    expect((vSide.storage.get("run") as PipelineRunRecord).verify?.run).toBe(A_RUN);

    // A that ended with no summary: V's alarm ends the wait, and after the grace destroys V
    const a2 = fakeCtx("shadow-0", false);
    a2.storage.set("run", aRecord(T0, { endedAt: T0 + 30_000, outcome: "stopped" }));
    a2.storage.set(`consumed-run:${A_RUN}`, T0);
    const v2 = fakeCtx("shadow-1", true);
    const { store: v2Store } = await startV(fakeBucket(), T0 + 1_000);
    v2.storage.set("run", v2Store.peek());
    const objs2 = new Map<string, unknown>();
    const env2 = {
      ...env,
      PIPELINE: { ...env.PIPELINE, get: (id: { toString(): string }) => objs2.get(id.toString()) },
    };
    objs2.set("shadow-0", new PipelineContainer(a2.ctx as never, env2 as never));
    const vDo2 = new PipelineContainer(v2.ctx as never, env2 as never);
    objs2.set("shadow-1", vDo2);
    await vDo2.alarm();
    const after = v2.storage.get("run") as PipelineRunRecord;
    expect(after.verifyWait?.error).toBe("verify_source_not_passed");
    expect(after.verify).toBeUndefined();
    expect(await vDo2.verifySourceFor(V_RUN)).toEqual({
      ok: false,
      error: "verify_source_not_passed",
    });
  });
});

// ------------------------------------------------------------ review fixes (M1, L-b, L-d, L-e, L-f)

describe("#1044 prefetch review: L2's time fields, small guards", () => {
  it("M1: A finishing between two peeks: the second stamps source_summary_seen_at (manifest branch too), the first left the unseen bracket", async () => {
    const bucket = fakeBucket();
    const a = slotA(aRecord(T0));
    a.store.consumed.set(A_RUN, T0);
    const { store: v } = await startV(bucket, T0);
    const step = stepper(v, a, bucket);
    expect((await step(T0 + 10_000)).state).toBe("waiting");
    expect((await step(T0 + 15_000)).state).toBe("waiting");
    expect(v.peek()!.verifyWait).toMatchObject({
      source_seen_at: T0 + 10_000,
      source_summary_unseen_at: T0 + 15_000,
    });
    expect(v.peek()!.verifyWait!.source_summary_seen_at).toBeUndefined();
    await finishA(bucket, a); // summary AND manifest written at once
    expect((await step(T0 + 20_000)).state).toBe("not_waiting");
    const w = v.peek()!.verifyWait!;
    expect(w.source_summary_seen_at).toBe(T0 + 20_000);
    expect(w.source_summary_unseen_at).toBe(T0 + 15_000);
    expect(w.resolved_at).toBe(T0 + 20_000);
  });

  it("M1: A finished before V's restore ended: the first peek stamps seen (no unseen); a summary without a manifest stamps it too", async () => {
    const bucket = fakeBucket();
    const a = slotA(aRecord(T0));
    a.store.consumed.set(A_RUN, T0);
    await finishA(bucket, a);
    const { store: v } = await startV(bucket, T0 + 1_000);
    expect((await stepper(v, a, bucket)(T0 + 50_000)).state).toBe("not_waiting");
    const w = v.peek()!.verifyWait!;
    expect(w).toMatchObject({ source_seen_at: T0 + 50_000, source_summary_seen_at: T0 + 50_000 });
    expect(Object.hasOwn(w, "source_summary_unseen_at")).toBe(false);
    // summary only (manifest not yet): the field exists and the unseen bracket stops
    const b2 = fakeBucket();
    const a2 = slotA(aRecord(T0));
    a2.store.consumed.set(A_RUN, T0);
    const { store: v2 } = await startV(b2, T0);
    const step2 = stepper(v2, a2, b2);
    await step2(T0 + 5_000);
    await a2.store.put(aRecord(T0, { summary: summaryOf(verdictOf()) }));
    await step2(T0 + 10_000);
    await step2(T0 + 12_000);
    expect(v2.peek()!.verifyWait).toMatchObject({
      source_summary_unseen_at: T0 + 5_000,
      source_summary_seen_at: T0 + 10_000,
    });
  });

  it("M1: a poll and the alarm racing: the first-seen fields are neither moved nor lost by the slower step", async () => {
    const bucket = fakeBucket();
    const { store: v } = await startV(bucket, T0);
    const open = peekVerifySource(aRecord(T0), A_RUN, T0);
    const done = peekVerifySource(aRecord(T0, { summary: summaryOf(verdictOf()) }), A_RUN, T0);
    let release!: () => void;
    const hold = new Promise<void>((r) => {
      release = r;
    });
    let n = 0;
    const peek = async (): Promise<VerifyPeek> => {
      n++;
      if (n === 1) {
        await hold; // the alarm's peek was taken before A's summary, and lands last
        return open;
      }
      return done;
    };
    const mk = (now: number) =>
      advanceVerifyWait(
        { store: v, peek: peek as never, bucket: bucket as never, now: () => now },
        V_RUN,
      );
    const slow = mk(T0 + 300_000);
    expect((await mk(T0 + 200_000)).state).toBe("waiting");
    release();
    expect((await slow).state).toBe("waiting");
    const w = v.peek()!.verifyWait!;
    expect(w.source_seen_at).toBe(T0 + 200_000);
    expect(w.source_summary_seen_at).toBe(T0 + 200_000);
    expect(Object.hasOwn(w, "source_summary_unseen_at")).toBe(false);
    expect(w.polls).toBe(2);
    // and the other way round: a late slow step with an unseen stamp moves the bracket only forward
    const { store: v2 } = await startV(fakeBucket(), T0);
    let release2!: () => void;
    const hold2 = new Promise<void>((r) => {
      release2 = r;
    });
    let m = 0;
    const peek2 = async (): Promise<VerifyPeek> => {
      m++;
      if (m === 1) await hold2;
      return open;
    };
    const mk2 = (now: number) =>
      advanceVerifyWait(
        { store: v2, peek: peek2 as never, bucket: bucket as never, now: () => now },
        V_RUN,
      );
    const slow2 = mk2(T0 + 100_000);
    await mk2(T0 + 150_000);
    release2();
    await slow2;
    expect(v2.peek()!.verifyWait).toMatchObject({
      source_seen_at: T0 + 150_000,
      source_summary_unseen_at: T0 + 150_000,
    });
  });

  it("L-b: a start that begins during the alarm's wait step is re-armed, not stopped (even at the ceiling)", async () => {
    const bucket = fakeBucket();
    const { store: v } = await startV(bucket, T0);
    const c = container(true);
    const gate = { starting: false };
    const at = T0 + PIPELINE_VERIFY_PREFETCH_MAX_RUN_MS + 1_000; // past the ceiling: only the re-check keeps it open
    const r = await pipelineAlarm({
      container: c,
      store: v,
      gate,
      now: () => at,
      advanceVerify: async () => {
        gate.starting = true; // another start began while the step awaited A and R2
      },
    });
    expect(r).toEqual({ ok: true, rescheduled: true });
    expect(c.destroyed).toEqual([]);
    expect(v.peek()!.endedAt).toBeUndefined();
    const last = v.alarms.at(-1)!;
    expect(last).toBeGreaterThan(at);
    expect(last).toBeLessThanOrEqual(at + PIPELINE_SETTLE_MS);
  });

  it("L-d: a prefetch V refuses an A that ended long before V started (verify_prefetch_stale_source); one just inside the bound is not stale", async () => {
    const bucket = fakeBucket();
    const vAt = T0 + 3 * 60 * 60_000;
    const a = slotA(
      aRecord(T0, {
        summary: summaryOf(verdictOf()),
        endedAt: T0 + 60_000,
        outcome: "exited",
        exitCode: 0,
      }),
    );
    a.store.consumed.set(A_RUN, T0);
    const { store: v } = await startV(bucket, vAt);
    expect(await stepper(v, a, bucket)(vAt + 10_000)).toEqual({
      state: "ended",
      error: "verify_prefetch_stale_source",
    });
    expect(v.peek()!.verify).toBeUndefined();
    // control: A ended within the bound before V's start is a normal A
    const b2 = fakeBucket();
    const a2 = slotA(
      aRecord(T0, {
        summary: summaryOf(verdictOf()),
        endedAt: T0 + 60_000,
        outcome: "exited",
        exitCode: 0,
      }),
    );
    a2.store.consumed.set(A_RUN, T0);
    const { store: v2 } = await startV(b2, T0 + 60_000 + VERIFY_STALE_SOURCE_MS);
    expect((await stepper(v2, a2, b2)(T0 + 70_000 + VERIFY_STALE_SOURCE_MS)).state).not.toBe(
      "ended",
    );
  });

  it("L-e: the start refuses a prefetch V whose runId is its verify_run (even past the parser)", async () => {
    const bucket = fakeBucket();
    const c = container(false);
    const store = memoryStore();
    const spec = {
      ...specOf({ ...BODY, gate: PREFETCH() }),
      runId: A_RUN,
      slot: "shadow-1" as const,
    };
    const r = await startPipelineRun(
      {
        container: c,
        entrypoints,
        store,
        env: ENV,
        gate: { starting: false },
        now: () => T0,
        bucket,
      },
      spec,
    );
    expect(r).toEqual({ status: 409, body: { ok: false, error: "verify_self" } });
    expect(store.peek()).toBeNull();
    expect(store.consumed.size).toBe(0);
    expect(c.running).toBe(false);
  });

  it("L-f: an R2 read that never answers holds a wait step only VERIFY_RESOLVE_TIMEOUT_MS; the wait goes on and a later step resolves", async () => {
    expect(VERIFY_RESOLVE_TIMEOUT_MS).toBeLessThan(VERIFY_POLL_MS * 10);
    const real = fakeBucket();
    const a = slotA(aRecord(T0));
    a.store.consumed.set(A_RUN, T0);
    await finishA(real, a);
    const { store: v } = await startV(real, T0);
    const hung = { get: () => new Promise(() => {}), head: () => new Promise(() => {}) };
    const t = Date.now();
    const r = await advanceVerifyWait(
      {
        store: v,
        peek: a.peek as never,
        bucket: hung as never,
        now: () => T0 + 400_000,
        resolveTimeoutMs: 20,
      },
      V_RUN,
    );
    expect(r.state).toBe("waiting");
    expect(Date.now() - t).toBeLessThan(5_000);
    expect(v.peek()!.verify).toBeUndefined();
    expect((await stepper(v, a, real)(T0 + 405_000)).state).toBe("not_waiting");
    expect(v.peek()!.verify?.run).toBe(A_RUN);
  });
});
