// #992 (design 57 §5.6, D-57-24): the Container gate's REPLAY form, as the
// pipeline Worker sees it.
//  - the start body's `gate` {mode: "replay", tip, tree, promoted, promoted_tree}
//    (strict; no CLI args or switches: a replay run has no theme CLI) → the
//    wrapper's env (names pinned to the wrapper's, which reads them back), the
//    run record, and ONLY the gate's tarball host (no Pacer, no API host);
//  - its verdict is the publish form on T = P^: a passing one writes a kind
//    `publish` release that the pipeline's validator accepts, an ingest-form
//    verdict writes none (`mode_mismatch`); `not_a_promote` is a known reason.

import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SERVED_REPO_PREFIX } from "@paperpilot/core/served-paths";
import { describe, expect, it, vi } from "vitest";
import {
  PIPELINE_GATE_MODE_ENV,
  PIPELINE_GATE_MODE_REPLAY,
  PIPELINE_GATE_PROMOTED_ENV,
  PIPELINE_GATE_PROMOTED_TREE_ENV,
  PIPELINE_GATE_TIP_ENV,
  PIPELINE_GATE_TREE_ENV,
  type PipelineEnv,
  type PipelineRunSpec,
  parseRunSpec,
  pipelineContainerEnv,
} from "../../src/pipeline/container-env.js";
import {
  type ContainerControl,
  type PipelineRunRecord,
  type RunStore,
  recordRunSummary,
  startPipelineRun,
} from "../../src/pipeline/container-run.js";
import {
  InflightOutputs,
  recordRunOutput,
  type ShadowBucket,
  sha256Hex,
} from "../../src/pipeline/run-output.js";
import {
  finalizeShadowRelease,
  type ReleaseDraft,
  recordReleaseDraft,
  recordReleaseObject,
  releaseFilesDigest,
} from "../../src/pipeline/run-release.js";
import {
  GATE_ERROR_REASONS,
  type GateVerdictSummary,
  parseGateVerdictSummary,
  RUN_SUMMARY_SCHEMA,
  type RunSummary,
} from "../../src/pipeline/run-result.js";

vi.setConfig({ testTimeout: 60_000 });

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const ENV: PipelineEnv = {
  EGRESS_S2_API_KEY: "s2-secret-AAAA1111",
  PACER_TOKEN: "pacer-secret-EEEE5555",
  EGRESS_PACER_ORIGIN: "https://paperpilot-themes.example.workers.dev",
};
const TIP = "a1".repeat(20);
const TREE = "b2".repeat(20);
const P = "c3".repeat(20);
const P_TREE = "d4".repeat(20);
const REPLAY = { mode: "replay", tip: TIP, tree: TREE, promoted: P, promoted_tree: P_TREE };
const BODY = { runId: "replay-992", lane: "background", args: [] as string[] };

const pipelineModule = async <T>(rel: string) =>
  (await import(/* @vite-ignore */ pathToFileURL(join(repoRoot, rel)).href)) as T;
const wrapperEnv = () =>
  pipelineModule<{
    RUN_GATE_MODE_ENV: string;
    RUN_GATE_MODE_REPLAY: string;
    RUN_GATE_PROMOTED_ENV: string;
    RUN_GATE_PROMOTED_TREE_ENV: string;
    replayGateRequest(env: Record<string, string | undefined>): unknown;
    ingestGateRequest(env: Record<string, string | undefined>): unknown;
  }>("apps/pipeline/src/lineage/theme/containerGateEnv.ts");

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
    peek: () => record,
  };
  return store;
}

const entrypoints = {
  egressFor: (host: string) => ({ registeredHost: host }) as unknown as Fetcher,
  deny: { deny: true } as unknown as Fetcher,
  runResult: (runId: string) => ({ runResult: runId }) as unknown as Fetcher,
};

const specOf = (body: unknown): PipelineRunSpec => {
  const r = parseRunSpec(body);
  if (!r.ok) throw new Error(r.error);
  return r.spec;
};

describe("#992: the start body's replay gate", () => {
  it("accepts exactly {mode: replay, tip, tree, promoted, promoted_tree}; refuses every other shape", () => {
    expect(parseRunSpec({ ...BODY, gate: REPLAY })).toEqual({
      ok: true,
      spec: { runId: "replay-992", lane: "background", args: [], gate: REPLAY },
    });
    for (const gate of [
      { ...REPLAY, mode: "REPLAY" },
      { ...REPLAY, promoted: undefined },
      { mode: "replay", tip: TIP, tree: TREE },
      { ...REPLAY, overlap: false },
      { ...REPLAY, cursor: TIP },
      { ...REPLAY, promoted: P.toUpperCase() },
      { ...REPLAY, promoted_tree: `${P_TREE}0` },
      // P is never its own base, and a P with T's tree changed nothing
      { ...REPLAY, promoted: TIP },
      { ...REPLAY, promoted_tree: TREE },
      // the ingest form's keys under the replay mode, and the other way round
      { mode: "replay", tip: TIP, tree: TREE, cursor: P, cursor_tree: P_TREE },
      { mode: "ingest", tip: TIP, tree: TREE, promoted: P, promoted_tree: P_TREE },
    ]) {
      expect(parseRunSpec({ ...BODY, gate }), JSON.stringify(gate)).toEqual({
        ok: false,
        error: "invalid_gate",
      });
    }
    expect(parseRunSpec({ ...BODY, args: ["--theme", "X"], gate: REPLAY })).toEqual({
      ok: false,
      error: "replay_with_args",
    });
    expect(parseRunSpec({ ...BODY, features: { arxiv_html: "on" }, gate: REPLAY })).toEqual({
      ok: false,
      error: "replay_with_args",
    });
    expect(
      parseRunSpec({ ...BODY, gate: REPLAY, snapshot: "snapshots/flash-attention/acc-1/" }),
    ).toEqual({ ok: false, error: "gate_with_snapshot" });
  });

  it("puts the replay form in the wrapper's env (names pinned to the wrapper's, which reads it back)", async () => {
    const w = await wrapperEnv();
    expect(PIPELINE_GATE_MODE_ENV).toBe(w.RUN_GATE_MODE_ENV);
    expect(PIPELINE_GATE_MODE_REPLAY).toBe(w.RUN_GATE_MODE_REPLAY);
    expect(PIPELINE_GATE_PROMOTED_ENV).toBe(w.RUN_GATE_PROMOTED_ENV);
    expect(PIPELINE_GATE_PROMOTED_TREE_ENV).toBe(w.RUN_GATE_PROMOTED_TREE_ENV);
    for (const n of [PIPELINE_GATE_PROMOTED_ENV, PIPELINE_GATE_PROMOTED_TREE_ENV])
      expect(n.startsWith("PAPERPILOT_RUN_")).toBe(true);
    const env = pipelineContainerEnv(ENV, specOf({ ...BODY, gate: REPLAY }));
    if (!env.ok) throw new Error(env.error);
    expect(env.env[PIPELINE_GATE_MODE_ENV]).toBe("replay");
    expect(env.env[PIPELINE_GATE_TIP_ENV]).toBe(TIP);
    expect(env.env[PIPELINE_GATE_TREE_ENV]).toBe(TREE);
    expect(env.env[PIPELINE_GATE_PROMOTED_ENV]).toBe(P);
    expect(env.env[PIPELINE_GATE_PROMOTED_TREE_ENV]).toBe(P_TREE);
    expect(w.replayGateRequest(env.env)).toEqual({
      tip: TIP,
      tree: TREE,
      promoted: P,
      promotedTree: P_TREE,
    });
    // a replay is not an ingest run, and an unknown mode is never a build
    expect(w.ingestGateRequest(env.env)).toBeNull();
    expect(w.ingestGateRequest({ ...env.env, [PIPELINE_GATE_MODE_ENV]: "replays" })).toBe(
      "invalid",
    );
    expect(w.replayGateRequest({ ...env.env, [PIPELINE_GATE_PROMOTED_ENV]: TIP })).toBe("invalid");
    expect(w.replayGateRequest({ ...env.env, [PIPELINE_GATE_PROMOTED_TREE_ENV]: "x" })).toBe(
      "invalid",
    );
    // the publish form names no replay variable
    const pub = pipelineContainerEnv(
      ENV,
      specOf({ ...BODY, args: ["--theme", "X"], gate: { tip: TIP, tree: TREE } }),
    );
    if (!pub.ok) throw new Error(pub.error);
    expect(Object.keys(pub.env).filter((k) => k.includes("PROMOTED"))).toEqual([]);
    expect(w.replayGateRequest(pub.env)).toBeNull();
  });

  it("a replay run registers ONLY the gate's tarball host (no Pacer, no API host) and records the request", async () => {
    const c = container();
    const store = memoryStore();
    const r = await startPipelineRun(
      { container: c, entrypoints, store, env: ENV, gate: { starting: false }, now: () => 1 },
      { ...specOf({ ...BODY, gate: REPLAY }), slot: "shadow-0" },
    );
    expect(r.status).toBe(202);
    expect(c.calls.filter((x) => x[0] === "https").map((x) => x[1])).toEqual([
      "codeload.github.com",
      "*",
    ]);
    expect(store.peek()?.gate).toEqual(REPLAY);
  });
});

// ------------------------------------------------------------ summary + release

const PUB = SERVED_REPO_PREFIX;
const enc = (s: string) => new TextEncoder().encode(s);
const BYTES: Record<string, Uint8Array> = {
  [`${PUB}lineage-quality-v1.json`]: enc('{"rows":[]}\n'),
  [`${PUB}themes/themes-manifest.json`]: enc('{"themes":["speculative-decoding"]}\n'),
  [`${PUB}themes/_quality.json`]: enc('{"generated_at":"2026-12-22T00:00:00Z"}\n'),
  [`${PUB}themes/speculative-decoding/lineage.json`]: enc('{"nodes":[],"edges":[]}\n'),
};
const GATED_TREE = "e5".repeat(20);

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

const summaryOf = (gv: GateVerdictSummary): RunSummary => ({
  schema: RUN_SUMMARY_SCHEMA,
  exitCode: 0,
  status: null,
  nodes: null,
  edges: null,
  gate: null,
  duration: 70_500,
  gate_verdict: gv,
});

function fakeBucket() {
  const objects = new Map<string, Uint8Array>();
  const bucket: ShadowBucket & { text(key: string): string | undefined; keys(): string[] } = {
    text: (k) => {
      const o = objects.get(k);
      return o === undefined ? undefined : new TextDecoder().decode(o);
    },
    keys: () => [...objects.keys()],
    async put(key, value, options) {
      const onlyIf = options?.onlyIf;
      if (onlyIf instanceof Headers && onlyIf.get("if-none-match") === "*" && objects.has(key))
        return null;
      objects.set(
        key,
        typeof value === "string" ? enc(value) : new Uint8Array(value as ArrayBuffer),
      );
      return {};
    },
    list: async () => ({ objects: [] }),
  };
  return bucket;
}

async function replayDraft(): Promise<ReleaseDraft> {
  const files: Record<string, string> = {};
  for (const p of Object.keys(BYTES).sort()) files[p] = await sha256Hex(BYTES[p]!);
  return {
    schema: "pipeline-release-draft-v1",
    tip: TIP,
    tree: GATED_TREE,
    files_sha256: await releaseFilesDigest(files),
    files,
    inputs: { "data/config/lineage-quality-policy-v1.json": "f6".repeat(20) },
    // the replay: event time = P's quality as_of
    as_of: "2026-12-22T00:00:00Z",
    as_of_inputs: { event_time: "2026-12-22T00:00:00Z", tip_as_of: "2026-12-22T00:00:00Z" },
    removed: [],
  };
}

const record = (
  gate: PipelineRunRecord["gate"],
  // #947: a theme build's release needs the x64-vnni startup report (null = none recorded).
  int8Kernel: PipelineRunRecord["int8Kernel"] | null = "x64-vnni",
): PipelineRunRecord => ({
  runId: "replay-992",
  lane: "background",
  startedAt: Date.parse("2026-12-26T10:00:00Z"),
  slot: "shadow-0",
  gate,
  ...(int8Kernel !== null ? { int8Kernel } : {}),
});

async function release(
  gate: PipelineRunRecord["gate"],
  gv: GateVerdictSummary,
  int8Kernel: PipelineRunRecord["int8Kernel"] | null = "x64-vnni",
) {
  const store = memoryStore(record(gate, int8Kernel));
  const bucket = fakeBucket();
  for (const b of Object.values(BYTES)) {
    const r = await recordReleaseObject({ store, bucket }, "replay-992", await sha256Hex(b), b);
    expect(r.ok).toBe(true);
  }
  const draft = await replayDraft();
  expect(await recordReleaseDraft(store, "replay-992", draft)).toEqual({ ok: true });
  const withVerdict = { ...gv, files_sha256: draft.files_sha256 };
  expect(await recordRunSummary(store, "replay-992", summaryOf(withVerdict))).toEqual({ ok: true });
  const out = await finalizeShadowRelease(
    {
      store,
      bucket,
      inflight: new InflightOutputs(),
      now: () => Date.parse("2026-12-26T10:01:10Z"),
    },
    "replay-992",
  );
  return { out, bucket, store };
}

describe("#992: a replay run's verdict summary and release", () => {
  it("not_a_promote is a known no-verdict reason (pinned equal to the wrapper's list)", async () => {
    const g = await pipelineModule<{ GATE_ERROR_REASONS: readonly string[] }>(
      "apps/pipeline/src/lineage/theme/containerGate.ts",
    );
    expect([...GATE_ERROR_REASONS]).toEqual([...g.GATE_ERROR_REASONS]);
    const err = verdictOf({
      verdict: "error",
      reason: "not_a_promote",
      changed: null,
      tree: null,
      files_sha256: null,
    });
    expect(parseGateVerdictSummary(err)).toEqual(err);
  });

  it("a passing replay verdict (publish form on T) writes a kind `publish` release that the pipeline's validator accepts", async () => {
    const { out, bucket } = await release(REPLAY as PipelineRunRecord["gate"], verdictOf());
    expect(out).toMatchObject({ state: "written" });
    const text = bucket.text(out!.key!)!;
    expect(JSON.parse(text)).toMatchObject({
      kind: "publish",
      channel: "shadow",
      base_tip: TIP,
      data_commit: TIP,
      publisher_commit: null,
      removed: [],
      request_id: "shadow-run-replay-992",
    });
    const pm = await pipelineModule<{ parseManifest(t: string): { ok: boolean } }>(
      "apps/pipeline/src/release/version/manifest.ts",
    );
    expect(pm.parseManifest(text)).toMatchObject({ ok: true });
  });

  it("#992 Opus FAIL: the replay's manifest carries the START body's (promoted, promoted_tree); a theme build's does not", async () => {
    const { out, bucket } = await release(REPLAY as PipelineRunRecord["gate"], verdictOf());
    const m = JSON.parse(bucket.text(out!.key!)!) as Record<string, unknown>;
    expect(m.replay).toEqual({ promoted: P, promoted_tree: P_TREE });
    expect(m.kind).toBe("publish"); // the kind alone cannot tell it apart: the marker does
    // a plain publish-form run (a theme build's gate) has no marker
    const plain = await release({ tip: TIP, tree: TREE }, verdictOf());
    expect(plain.out).toMatchObject({ state: "written" });
    expect(Object.hasOwn(JSON.parse(plain.bucket.text(plain.out!.key!)!), "replay")).toBe(false);
    // a replay start without the pair writes nothing
    const half = await release(
      { mode: "replay", tip: TIP, tree: TREE } as PipelineRunRecord["gate"],
      verdictOf(),
    );
    expect(half.out).toMatchObject({ state: "skipped", reason: "replay_marker_missing" });
  });

  it("#947: a replay computes no embeddings: its release is written on any kernel (or none), and records it; #1015 2: no report = no key", async () => {
    for (const k of ["x64-maddubs", "unknown", null, "x64-vnni"] as const) {
      const { out, bucket } = await release(REPLAY as PipelineRunRecord["gate"], verdictOf(), k);
      expect(out, String(k)).toMatchObject({ state: "written" });
      const m = JSON.parse(bucket.text(out!.key!)!) as Record<string, unknown>;
      // #1015 2: `unknown` is a report of its own; a run that reported nothing has no key.
      if (k === null) expect(Object.hasOwn(m, "int8_kernel"), String(k)).toBe(false);
      else expect(m.int8_kernel, String(k)).toBe(k);
      expect(m.replay).toEqual({ promoted: P, promoted_tree: P_TREE });
    }
    // the same publish form without the replay marker is a theme build: refused off x64-vnni
    for (const [k, reason] of [
      ["x64-maddubs", "int8_kernel_not_vnni"],
      ["unknown", "int8_kernel_unknown"],
      [null, "int8_kernel_unrecorded"],
    ] as const) {
      const plain = await release({ tip: TIP, tree: TREE }, verdictOf(), k);
      expect(plain.out, String(k)).toMatchObject({ state: "skipped", reason });
      // no manifest was written: only the run's objects are in the bucket
      expect(plain.bucket.keys().filter((key) => key.startsWith("releases/"))).toEqual([]);
    }
  });

  it("#992 Opus FAIL: the DO puts the pair on a replay run's gate.json as R2 customMetadata (from the record, never the upload)", async () => {
    const put = async (gate: PipelineRunRecord["gate"], body: string) => {
      const store = memoryStore(record(gate));
      const seen: Array<Record<string, string> | undefined> = [];
      const bucket: ShadowBucket = {
        async put(_k, _v, o) {
          seen.push(o?.customMetadata);
          return {};
        },
        list: async () => ({ objects: [] }),
      };
      const bytes = enc(body);
      const r = await recordRunOutput(
        { store, bucket },
        "replay-992",
        "gate.json",
        bytes,
        await sha256Hex(bytes),
      );
      expect(r).toMatchObject({ ok: true });
      return seen[0];
    };
    // even a gate.json whose body claims another pair is marked with the record's pair
    const claimed = JSON.stringify({ promoted: "f".repeat(40), promoted_tree: "e".repeat(40) });
    expect(await put(REPLAY as PipelineRunRecord["gate"], claimed)).toMatchObject({
      replay_promoted: P,
      replay_promoted_tree: P_TREE,
    });
    const plain = await put({ tip: TIP, tree: TREE }, claimed);
    expect(plain).not.toHaveProperty("replay_promoted");
    expect(plain).not.toHaveProperty("replay_promoted_tree");
  });

  it("an ingest-form verdict on a replay start writes no release (mode_mismatch)", async () => {
    const a = await release(REPLAY as PipelineRunRecord["gate"], verdictOf({ mode: "ingest" }));
    expect(a.out).toMatchObject({ state: "skipped", reason: "mode_mismatch" });
    expect(a.bucket.keys().some((k) => k.startsWith("releases/"))).toBe(false);
  });
});
