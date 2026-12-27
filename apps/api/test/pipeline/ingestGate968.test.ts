// #968 (design 57 §12 PR8e-3c): the Container gate's INGEST form, as the
// pipeline Worker sees it.
//  - the start body's `gate` {mode: "ingest", tip, tree, cursor, cursor_tree}
//    (strict; no CLI args or switches: an ingest run has no theme CLI) → the
//    wrapper's env (names pinned to the wrapper's), the run record, and ONLY
//    the gate's tarball host (no Pacer, no API host);
//  - the summary's `gate_verdict.mode` "ingest" parses; /status shows it;
//  - the release of a passing ingest verdict is kind `ingest` and passes the
//    pipeline's full manifest validator; a verdict whose form is not the
//    start's writes no release (`mode_mismatch`).

import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SERVED_REPO_PREFIX } from "@paperpilot/core/served-paths";
import { describe, expect, it, vi } from "vitest";
import {
  PIPELINE_GATE_CURSOR_ENV,
  PIPELINE_GATE_CURSOR_TREE_ENV,
  PIPELINE_GATE_MODE_ENV,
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
  pipelineStatus,
  type RunStore,
  recordRunSummary,
  startPipelineRun,
} from "../../src/pipeline/container-run.js";
import { InflightOutputs, type ShadowBucket, sha256Hex } from "../../src/pipeline/run-output.js";
import {
  finalizeShadowRelease,
  type ReleaseDraft,
  recordReleaseDraft,
  recordReleaseObject,
  releaseFilesDigest,
} from "../../src/pipeline/run-release.js";
import {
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
const CURSOR = "c3".repeat(20);
const CURSOR_TREE = "d4".repeat(20);
const INGEST = { mode: "ingest", tip: TIP, tree: TREE, cursor: CURSOR, cursor_tree: CURSOR_TREE };
const BODY = { runId: "ingest-968", lane: "background", args: [] as string[] };

const wrapperEnv = async () =>
  (await import(
    /* @vite-ignore */ pathToFileURL(
      join(repoRoot, "apps/pipeline/src/lineage/theme/containerGateEnv.ts"),
    ).href
  )) as {
    RUN_GATE_MODE_ENV: string;
    RUN_GATE_MODE_INGEST: string;
    RUN_GATE_CURSOR_ENV: string;
    RUN_GATE_CURSOR_TREE_ENV: string;
    ingestGateRequest(env: Record<string, string | undefined>): unknown;
  };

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

describe("#968: the start body's ingest gate", () => {
  it("accepts exactly {mode: ingest, tip, tree, cursor, cursor_tree}; refuses every other shape", () => {
    expect(parseRunSpec({ ...BODY, gate: INGEST })).toEqual({
      ok: true,
      spec: { runId: "ingest-968", lane: "background", args: [], gate: INGEST },
    });
    // cursor == T: one tree, the same one
    const same = { ...INGEST, cursor: TIP, cursor_tree: TREE };
    expect(parseRunSpec({ ...BODY, gate: same })).toMatchObject({ ok: true });
    for (const gate of [
      { ...INGEST, mode: "publish" },
      { ...INGEST, mode: "INGEST" },
      { ...INGEST, cursor: undefined },
      { mode: "ingest", tip: TIP, tree: TREE },
      { ...INGEST, overlap: false },
      { ...INGEST, base: CURSOR },
      { ...INGEST, cursor: CURSOR.toUpperCase() },
      { ...INGEST, cursor_tree: `${CURSOR_TREE}0` },
      { ...INGEST, cursor: TIP, cursor_tree: CURSOR_TREE },
    ]) {
      expect(parseRunSpec({ ...BODY, gate }), JSON.stringify(gate)).toEqual({
        ok: false,
        error: "invalid_gate",
      });
    }
    // no theme CLI runs: no CLI arguments, no evidence switches
    expect(parseRunSpec({ ...BODY, args: ["--theme", "X"], gate: INGEST })).toEqual({
      ok: false,
      error: "ingest_with_args",
    });
    expect(parseRunSpec({ ...BODY, features: { arxiv_html: "on" }, gate: INGEST })).toEqual({
      ok: false,
      error: "ingest_with_args",
    });
    expect(
      parseRunSpec({ ...BODY, gate: INGEST, snapshot: "snapshots/flash-attention/acc-1/" }),
    ).toEqual({ ok: false, error: "gate_with_snapshot" });
  });

  it("puts the ingest form in the wrapper's env (names pinned to the wrapper's, which reads it back)", async () => {
    const w = await wrapperEnv();
    expect(PIPELINE_GATE_MODE_ENV).toBe(w.RUN_GATE_MODE_ENV);
    expect(PIPELINE_GATE_CURSOR_ENV).toBe(w.RUN_GATE_CURSOR_ENV);
    expect(PIPELINE_GATE_CURSOR_TREE_ENV).toBe(w.RUN_GATE_CURSOR_TREE_ENV);
    for (const n of [
      PIPELINE_GATE_MODE_ENV,
      PIPELINE_GATE_CURSOR_ENV,
      PIPELINE_GATE_CURSOR_TREE_ENV,
    ])
      expect(n.startsWith("PAPERPILOT_RUN_")).toBe(true);
    const env = pipelineContainerEnv(ENV, specOf({ ...BODY, gate: INGEST }));
    if (!env.ok) throw new Error(env.error);
    expect(env.env[PIPELINE_GATE_MODE_ENV]).toBe(w.RUN_GATE_MODE_INGEST);
    expect(env.env[PIPELINE_GATE_TIP_ENV]).toBe(TIP);
    expect(env.env[PIPELINE_GATE_TREE_ENV]).toBe(TREE);
    expect(env.env[PIPELINE_GATE_CURSOR_ENV]).toBe(CURSOR);
    expect(env.env[PIPELINE_GATE_CURSOR_TREE_ENV]).toBe(CURSOR_TREE);
    expect(w.ingestGateRequest(env.env)).toEqual({
      tip: TIP,
      tree: TREE,
      cursor: CURSOR,
      cursorTree: CURSOR_TREE,
    });
    // the publish form names no ingest variable
    const pub = pipelineContainerEnv(
      ENV,
      specOf({ ...BODY, args: ["--theme", "X"], gate: { tip: TIP, tree: TREE } }),
    );
    if (!pub.ok) throw new Error(pub.error);
    expect(
      Object.keys(pub.env).filter((k) => k.includes("GATE_MODE") || k.includes("CURSOR")),
    ).toEqual([]);
    expect(w.ingestGateRequest(pub.env)).toBeNull();
  });

  it("an ingest run registers ONLY the gate's tarball host (no Pacer, no API host) and records the request", async () => {
    const hostsOf = (c: ReturnType<typeof container>) =>
      c.calls.filter((x) => x[0] === "https").map((x) => x[1]);
    const c = container();
    const store = memoryStore();
    const r = await startPipelineRun(
      { container: c, entrypoints, store, env: ENV, gate: { starting: false }, now: () => 1 },
      { ...specOf({ ...BODY, gate: INGEST }), slot: "shadow-0" },
    );
    expect(r.status).toBe(202);
    // "*" is the catch-all deny of every run
    expect(hostsOf(c)).toEqual(["codeload.github.com", "*"]);
    expect(c.calls.find((x) => x[0] === "https" && x[1] === "*")?.[2]).toBe(entrypoints.deny);
    expect(store.peek()?.gate).toEqual(INGEST);
    // a publish-form gated run still has the CLI's hosts plus codeload
    const p = container();
    await startPipelineRun(
      {
        container: p,
        entrypoints,
        store: memoryStore(),
        env: ENV,
        gate: { starting: false },
        now: () => 1,
      },
      {
        ...specOf({
          ...BODY,
          runId: "pub-968",
          args: ["--theme", "X"],
          gate: { tip: TIP, tree: TREE },
        }),
        slot: "shadow-1",
      },
    );
    expect(hostsOf(p)).toContain("codeload.github.com");
    expect(hostsOf(p).length).toBeGreaterThan(1);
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
const REMOVED = [`${PUB}themes/old-theme/feed.xml`, `${PUB}themes/old-theme/lineage.json`];

const ingestVerdict = (over: Partial<GateVerdictSummary> = {}): GateVerdictSummary => ({
  verdict: "pass",
  mode: "ingest",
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

async function ingestDraft(): Promise<ReleaseDraft> {
  const files: Record<string, string> = {};
  for (const p of Object.keys(BYTES).sort()) files[p] = await sha256Hex(BYTES[p]!);
  return {
    schema: "pipeline-release-draft-v1",
    tip: TIP,
    tree: GATED_TREE,
    files_sha256: await releaseFilesDigest(files),
    files,
    inputs: { "data/config/lineage-quality-policy-v1.json": "f6".repeat(20) },
    // the ingest form: event time = T's as_of (§3.4)
    as_of: "2026-12-22T00:00:00Z",
    as_of_inputs: { event_time: "2026-12-22T00:00:00Z", tip_as_of: "2026-12-22T00:00:00Z" },
    removed: REMOVED,
  };
}

const record = (
  gate: PipelineRunRecord["gate"],
  int8Kernel?: PipelineRunRecord["int8Kernel"],
): PipelineRunRecord => ({
  runId: "ingest-968",
  lane: "background",
  startedAt: Date.parse("2026-12-26T10:00:00Z"),
  slot: "shadow-0",
  gate,
  ...(int8Kernel !== undefined ? { int8Kernel } : {}),
});

async function release(
  gate: PipelineRunRecord["gate"],
  gv: GateVerdictSummary,
  int8Kernel?: PipelineRunRecord["int8Kernel"],
) {
  const store = memoryStore(record(gate, int8Kernel));
  const bucket = fakeBucket();
  for (const b of Object.values(BYTES)) {
    const r = await recordReleaseObject({ store, bucket }, "ingest-968", await sha256Hex(b), b);
    expect(r.ok).toBe(true);
  }
  const draft = await ingestDraft();
  expect(await recordReleaseDraft(store, "ingest-968", draft)).toEqual({ ok: true });
  const withVerdict = { ...gv, files_sha256: draft.files_sha256 };
  expect(await recordRunSummary(store, "ingest-968", summaryOf(withVerdict))).toEqual({ ok: true });
  const out = await finalizeShadowRelease(
    {
      store,
      bucket,
      inflight: new InflightOutputs(),
      now: () => Date.parse("2026-12-26T10:01:10Z"),
    },
    "ingest-968",
  );
  return { out, bucket, store };
}

describe("#968: an ingest run's verdict summary and release", () => {
  it("gate_verdict.mode ingest parses (and only publish / ingest); /status shows it", async () => {
    expect(parseGateVerdictSummary(ingestVerdict())).toEqual(ingestVerdict());
    expect(parseGateVerdictSummary({ ...ingestVerdict(), mode: "rollback" })).toBeNull();
    const { store } = await release(INGEST as PipelineRunRecord["gate"], ingestVerdict());
    const st = await pipelineStatus({ container: { running: false }, store });
    expect(st.summary?.gate_verdict?.mode).toBe("ingest");
  });

  it("a passing ingest verdict writes a kind `ingest` release (removed kept) that the pipeline's validator accepts", async () => {
    const { out, bucket } = await release(INGEST as PipelineRunRecord["gate"], ingestVerdict());
    expect(out).toMatchObject({ state: "written" });
    const text = bucket.text(out!.key!)!;
    const manifest = JSON.parse(text);
    expect(manifest).toMatchObject({
      kind: "ingest",
      channel: "shadow",
      base_tip: TIP,
      data_commit: TIP,
      publisher_commit: null,
      removed: REMOVED,
      request_id: "shadow-run-ingest-968",
    });
    const pm = (await import(
      /* @vite-ignore */ pathToFileURL(
        join(repoRoot, "apps/pipeline/src/release/version/manifest.ts"),
      ).href
    )) as { parseManifest(t: string): { ok: boolean; errors?: string[] } };
    expect(pm.parseManifest(text)).toMatchObject({ ok: true });
  });

  it("#947: an ingest computes no embeddings: written on any kernel, the recorded class in the manifest; #1015 2: no report = no key", async () => {
    for (const k of ["x64-maddubs", "unknown", undefined, "x64-vnni"] as const) {
      const { out, bucket } = await release(
        INGEST as PipelineRunRecord["gate"],
        ingestVerdict(),
        k,
      );
      expect(out, String(k)).toMatchObject({ state: "written" });
      const text = bucket.text(out!.key!)!;
      const m = JSON.parse(text) as Record<string, unknown>;
      // #1015 2: `unknown` is the Container's own "I could not classify this CPU"
      // report; a run that reported nothing must not read the same — no key.
      if (k === undefined) expect(Object.hasOwn(m, "int8_kernel"), String(k)).toBe(false);
      else expect(m.int8_kernel, String(k)).toBe(k);
      const pm = (await import(
        /* @vite-ignore */ pathToFileURL(
          join(repoRoot, "apps/pipeline/src/release/version/manifest.ts"),
        ).href
      )) as { parseManifest(t: string): { ok: boolean; errors?: string[] } };
      expect(pm.parseManifest(text)).toMatchObject({ ok: true });
    }
  });

  it("a verdict whose form is not the start's writes no release (mode_mismatch), both ways", async () => {
    const a = await release(
      INGEST as PipelineRunRecord["gate"],
      ingestVerdict({ mode: "publish" }),
    );
    expect(a.out).toMatchObject({ state: "skipped", reason: "mode_mismatch" });
    expect(a.bucket.keys().some((k) => k.startsWith("releases/"))).toBe(false);
    const b = await release({ tip: TIP, tree: TREE }, ingestVerdict());
    expect(b.out).toMatchObject({ state: "skipped", reason: "mode_mismatch" });
    expect(b.bucket.keys().some((k) => k.startsWith("releases/"))).toBe(false);
  });
});
