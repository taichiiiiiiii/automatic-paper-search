// #1027 (design 57 §19.6 PR-a, D-57-31): the start body's `gate.code`, as
// the pipeline Worker sees it.
//  - `code` is optional on every gate form, exactly "tree" | "image"; any
//    other value is refused (400 invalid_gate); "tree" is stored as absent,
//    so a default start's record, env and outputs are unchanged;
//  - "image" reaches the wrapper as PAPERPILOT_RUN_GATE_CODE=image (names
//    pinned to the wrapper's, which reads them back);
//  - the form is recorded by the DO from the START BODY and carried into the
//    shadow release manifest, its R2 metadata and gate.json's metadata —
//    never from the Container's summary or an upload;
//  - `code_drift` / `unsafe_tree` are known no-verdict reasons: no release.

import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SERVED_REPO_PREFIX } from "@paperpilot/core/served-paths";
import { describe, expect, it, vi } from "vitest";
import {
  PIPELINE_GATE_CODE_ENV,
  PIPELINE_GATE_CODE_IMAGE,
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
import { handlePipelineRequest, type PipelineSlotBackend } from "../../src/pipeline/routes.js";
import {
  buildShadowManifest,
  GATE_CODE_META,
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

vi.mock("cloudflare:workers", () => {
  class DurableObject {}
  class WorkerEntrypoint {}
  return { DurableObject, WorkerEntrypoint };
});
vi.setConfig({ testTimeout: 60_000 });

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const ENV: PipelineEnv = {
  EGRESS_S2_API_KEY: "s2-secret-AAAA1111",
  PACER_TOKEN: "pacer-secret-EEEE5555",
  EGRESS_PACER_ORIGIN: "https://paperpilot-themes.example.workers.dev",
};
const TIP = "a1".repeat(20);
const TREE = "b2".repeat(20);
const C = "c3".repeat(20);
const C_TREE = "d4".repeat(20);
const RUN = "code-1027";
const PUBLISH = { tip: TIP, tree: TREE };
const INGEST = { mode: "ingest", tip: TIP, tree: TREE, cursor: C, cursor_tree: C_TREE };
const REPLAY = { mode: "replay", tip: TIP, tree: TREE, promoted: C, promoted_tree: C_TREE };
const BODY = { runId: RUN, lane: "background", args: ["--theme", "Flash Attention"] };
const NO_CLI = { runId: RUN, lane: "background", args: [] as string[] };

const pipelineModule = async <T>(rel: string) =>
  (await import(/* @vite-ignore */ pathToFileURL(join(repoRoot, rel)).href)) as T;

const specOf = (body: unknown): PipelineRunSpec => {
  const r = parseRunSpec(body);
  if (!r.ok) throw new Error(r.error);
  return r.spec;
};

describe("#1027: the start body's gate.code", () => {
  it("is optional on every form; `tree` is the default and stored as absent; `image` is kept", () => {
    for (const [body, gate] of [
      [BODY, PUBLISH],
      [NO_CLI, INGEST],
      [NO_CLI, REPLAY],
    ] as const) {
      const plain = parseRunSpec({ ...body, gate });
      expect(plain.ok, JSON.stringify(gate)).toBe(true);
      // code: "tree" is byte-for-byte the start without it
      expect(parseRunSpec({ ...body, gate: { ...gate, code: "tree" } })).toEqual(plain);
      const image = specOf({ ...body, gate: { ...gate, code: "image" } });
      expect(image.gate).toEqual({ ...gate, code: "image" });
    }
  });

  it("any other code is refused: invalid_gate (and the form's own checks still apply)", () => {
    for (const code of ["IMAGE", "Tree", "", " image", null, 1, true, {}, ["image"]]) {
      expect(parseRunSpec({ ...BODY, gate: { ...PUBLISH, code } }), JSON.stringify(code)).toEqual({
        ok: false,
        error: "invalid_gate",
      });
    }
    // `code` does not open the form: an unknown key or a bad sha is still refused
    for (const gate of [
      { ...PUBLISH, code: "image", extra: 1 },
      { tip: TIP.toUpperCase(), tree: TREE, code: "image" },
      { ...REPLAY, promoted: TIP, code: "image" },
    ]) {
      expect(parseRunSpec({ ...NO_CLI, gate }), JSON.stringify(gate)).toEqual({
        ok: false,
        error: "invalid_gate",
      });
    }
  });

  it("an invalid code over HTTP is 400 invalid_gate and starts nothing", async () => {
    const started: PipelineRunSpec[] = [];
    const backend: PipelineSlotBackend = {
      start: async (spec) => {
        started.push(spec);
        return { status: 202, body: { ok: true } };
      },
      status: async () => ({ ok: true }),
      stop: async () => ({ ok: true }),
    };
    const post = (gate: unknown) =>
      handlePipelineRequest(
        new Request("https://x/api/pipeline/start", {
          method: "POST",
          headers: { authorization: "Bearer tok", "content-type": "application/json" },
          body: JSON.stringify({ slot: "shadow-0", ...BODY, gate }),
        }),
        { ...ENV, PIPELINE_ENABLED: "1", PIPELINE_TOKEN: "tok" } as never,
        () => backend,
      );
    for (const code of ["images", 0, null]) {
      const res = await post({ ...PUBLISH, code });
      expect(res.status, JSON.stringify(code)).toBe(400);
      expect(await res.json()).toEqual({ ok: false, error: "invalid_gate" });
    }
    expect(started).toEqual([]);
    const ok = await post({ ...PUBLISH, code: "image" });
    expect(ok.status).toBe(202);
    expect(started.map((s) => s.gate)).toEqual([{ ...PUBLISH, code: "image" }]);
  });

  it("puts only the image form in the wrapper's env (names pinned to the wrapper's, which reads it back)", async () => {
    const w = await pipelineModule<{
      RUN_GATE_CODE_ENV: string;
      RUN_GATE_CODE_IMAGE: string;
      gateCodeRequest(env: Record<string, string | undefined>): string;
    }>("apps/pipeline/src/lineage/theme/containerGateEnv.ts");
    expect(PIPELINE_GATE_CODE_ENV).toBe(w.RUN_GATE_CODE_ENV);
    expect(PIPELINE_GATE_CODE_IMAGE).toBe(w.RUN_GATE_CODE_IMAGE);
    expect(PIPELINE_GATE_CODE_ENV.startsWith("PAPERPILOT_RUN_")).toBe(true);
    for (const [body, gate] of [
      [BODY, PUBLISH],
      [NO_CLI, INGEST],
      [NO_CLI, REPLAY],
    ] as const) {
      const plain = pipelineContainerEnv(ENV, specOf({ ...body, gate }));
      const tree = pipelineContainerEnv(ENV, specOf({ ...body, gate: { ...gate, code: "tree" } }));
      const image = pipelineContainerEnv(
        ENV,
        specOf({ ...body, gate: { ...gate, code: "image" } }),
      );
      if (!plain.ok || !tree.ok || !image.ok) throw new Error("env");
      // the default env is unchanged (no code variable at all)
      expect(tree.env).toEqual(plain.env);
      expect(Object.hasOwn(plain.env, PIPELINE_GATE_CODE_ENV)).toBe(false);
      expect(w.gateCodeRequest(plain.env)).toBe("tree");
      expect(image.env).toEqual({ ...plain.env, [PIPELINE_GATE_CODE_ENV]: "image" });
      expect(w.gateCodeRequest(image.env)).toBe("image");
    }
  });
});

// ------------------------------------------------------------------ the DO's record

function container() {
  let running = false;
  const c: ContainerControl = {
    get running() {
      return running;
    },
    images: { base: "registry.cloudflare.com/x@sha256:1" },
    start() {
      running = true;
    },
    monitor: () => new Promise<void>(() => {}),
    destroy: async () => {
      running = false;
    },
    setInactivityTimeout: async () => {},
    interceptOutboundHttp: async () => {},
    interceptOutboundHttps: async () => {},
    interceptAllOutboundHttp: async () => {},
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

describe("#1027: the DO records the form from the start body", () => {
  it("image is in the run record's gate; tree / absent leaves the record as before", async () => {
    const start = async (gate: unknown) => {
      const store = memoryStore();
      const r = await startPipelineRun(
        {
          container: container(),
          entrypoints,
          store,
          env: ENV,
          gate: { starting: false },
          now: () => 1,
        },
        { ...specOf({ ...BODY, gate }), slot: "shadow-0" },
      );
      expect(r.status).toBe(202);
      return store.peek()?.gate;
    };
    expect(await start({ ...PUBLISH, code: "image" })).toEqual({ ...PUBLISH, code: "image" });
    expect(await start({ ...PUBLISH, code: "tree" })).toEqual(PUBLISH);
    expect(await start(PUBLISH)).toEqual(PUBLISH);
  });
});

// ------------------------------------------------------------------ summary + release

const PUB = SERVED_REPO_PREFIX;
const enc = (s: string) => new TextEncoder().encode(s);
const BYTES: Record<string, Uint8Array> = {
  [`${PUB}lineage-quality-v1.json`]: enc('{"rows":[]}\n'),
  [`${PUB}themes/themes-manifest.json`]: enc('{"themes":["flash-attention"]}\n'),
  [`${PUB}themes/_quality.json`]: enc('{"generated_at":"2026-12-22T00:00:00Z"}\n'),
  [`${PUB}themes/flash-attention/lineage.json`]: enc('{"nodes":[],"edges":[]}\n'),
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
  const meta = new Map<string, Record<string, string> | undefined>();
  const bucket: ShadowBucket & {
    text(key: string): string | undefined;
    keys(): string[];
    meta(key: string): Record<string, string> | undefined;
  } = {
    text: (k) => {
      const o = objects.get(k);
      return o === undefined ? undefined : new TextDecoder().decode(o);
    },
    keys: () => [...objects.keys()],
    meta: (k) => meta.get(k),
    async put(key, value, options) {
      const onlyIf = options?.onlyIf;
      if (onlyIf instanceof Headers && onlyIf.get("if-none-match") === "*" && objects.has(key))
        return null;
      objects.set(
        key,
        typeof value === "string" ? enc(value) : new Uint8Array(value as ArrayBuffer),
      );
      meta.set(key, options?.customMetadata);
      return {};
    },
    list: async () => ({ objects: [] }),
  };
  return bucket;
}

async function draftOf(): Promise<ReleaseDraft> {
  const files: Record<string, string> = {};
  for (const p of Object.keys(BYTES).sort()) files[p] = await sha256Hex(BYTES[p]!);
  return {
    schema: "pipeline-release-draft-v1",
    tip: TIP,
    tree: GATED_TREE,
    files_sha256: await releaseFilesDigest(files),
    files,
    inputs: { "data/config/lineage-quality-policy-v1.json": "f6".repeat(20) },
    as_of: "2026-12-22T00:00:00Z",
    as_of_inputs: { event_time: "2026-12-22T00:00:00Z", tip_as_of: "2026-12-22T00:00:00Z" },
    removed: [],
  };
}

const record = (gate: PipelineRunRecord["gate"]): PipelineRunRecord => ({
  runId: RUN,
  lane: "background",
  startedAt: Date.parse("2026-12-26T10:00:00Z"),
  slot: "shadow-0",
  gate,
  int8Kernel: "x64-vnni",
});

async function release(gate: PipelineRunRecord["gate"], gv: GateVerdictSummary) {
  const store = memoryStore(record(gate));
  const bucket = fakeBucket();
  for (const b of Object.values(BYTES)) {
    const r = await recordReleaseObject({ store, bucket }, RUN, await sha256Hex(b), b);
    expect(r.ok).toBe(true);
  }
  const draft = await draftOf();
  expect(await recordReleaseDraft(store, RUN, draft)).toEqual({ ok: true });
  const withVerdict = gv.verdict === "pass" ? { ...gv, files_sha256: draft.files_sha256 } : gv;
  expect(await recordRunSummary(store, RUN, summaryOf(withVerdict))).toEqual({ ok: true });
  const out = await finalizeShadowRelease(
    {
      store,
      bucket,
      inflight: new InflightOutputs(),
      now: () => Date.parse("2026-12-26T10:01:10Z"),
    },
    RUN,
  );
  return { out, bucket, store };
}

describe("#1027: the form in the release manifest (from the record, never the Container)", () => {
  it("an image-form run's manifest and its R2 metadata say gate_code image; the validator accepts it", async () => {
    const { out, bucket } = await release({ ...PUBLISH, code: "image" }, verdictOf());
    expect(out).toMatchObject({ state: "written" });
    const text = bucket.text(out!.key!)!;
    expect(JSON.parse(text)).toMatchObject({ gate_code: "image", kind: "publish", base_tip: TIP });
    expect(bucket.meta(out!.key!)).toMatchObject({ [GATE_CODE_META]: "image" });
    const pm = await pipelineModule<{
      parseManifest(t: string): { ok: boolean; errors?: string[] };
    }>("apps/pipeline/src/release/version/manifest.ts");
    expect(pm.parseManifest(text)).toMatchObject({ ok: true });
    // only `image` is ever a valid value
    const tree = JSON.stringify({ ...JSON.parse(text), gate_code: "tree" });
    expect(pm.parseManifest(tree)).toMatchObject({ ok: false });
  });

  it("a tree-form run's manifest and metadata carry no gate_code at all (unchanged)", async () => {
    const { out, bucket } = await release(PUBLISH, verdictOf());
    expect(out).toMatchObject({ state: "written" });
    const text = bucket.text(out!.key!)!;
    expect(Object.hasOwn(JSON.parse(text), "gate_code")).toBe(false);
    expect(text).not.toContain("gate_code");
    expect(bucket.meta(out!.key!)).not.toHaveProperty(GATE_CODE_META);
    // the ingest form too
    const ingest = await release(
      INGEST as PipelineRunRecord["gate"],
      verdictOf({ mode: "ingest" }),
    );
    expect(ingest.out).toMatchObject({ state: "written" });
    expect(ingest.bucket.text(ingest.out!.key!)).not.toContain("gate_code");
    const img = await release(
      { ...INGEST, code: "image" } as PipelineRunRecord["gate"],
      verdictOf({ mode: "ingest" }),
    );
    expect(JSON.parse(img.bucket.text(img.out!.key!)!)).toMatchObject({
      gate_code: "image",
      kind: "ingest",
    });
  });

  it("the Container cannot claim the form: a summary with gate_code is refused, an upload's body is ignored", async () => {
    // the verdict summary is strict: an extra key is not a verdict
    expect(parseGateVerdictSummary({ ...verdictOf(), gate_code: "image" })).toBeNull();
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
        RUN,
        "gate.json",
        bytes,
        await sha256Hex(bytes),
      );
      expect(r).toMatchObject({ ok: true });
      return seen[0];
    };
    const claimed = JSON.stringify({ gate_code: "image", code: "image" });
    expect(await put(PUBLISH, claimed)).not.toHaveProperty(GATE_CODE_META);
    expect(await put({ ...PUBLISH, code: "image" }, "{}")).toMatchObject({
      [GATE_CODE_META]: "image",
    });
  });

  it("the run's shadow manifest names the image form only when the record does", () => {
    const base = {
      runId: RUN,
      lane: "background",
      startedAt: 1,
      slot: "shadow-0" as const,
      outputs: [],
    };
    expect(buildShadowManifest({ ...base, gate: { ...PUBLISH, code: "image" } })).toMatchObject({
      gate_code: "image",
    });
    // the record's gate as stored (no `code`: the tree form)
    const tree = PUBLISH as unknown as { code?: string };
    expect(buildShadowManifest({ ...base, gate: tree })).not.toHaveProperty("gate_code");
    expect(buildShadowManifest(base)).not.toHaveProperty("gate_code");
  });

  it("code_drift and unsafe_tree are known no-verdict reasons (pinned to the wrapper's list): no release", async () => {
    const g = await pipelineModule<{ GATE_ERROR_REASONS: readonly string[] }>(
      "apps/pipeline/src/lineage/theme/containerGate.ts",
    );
    expect([...GATE_ERROR_REASONS]).toEqual([...g.GATE_ERROR_REASONS]);
    for (const reason of ["code_drift", "unsafe_tree"] as const) {
      const err = verdictOf({
        verdict: "error",
        reason,
        changed: null,
        tree: null,
        files_sha256: null,
      });
      expect(parseGateVerdictSummary(err), reason).toEqual(err);
      const { out, bucket } = await release({ ...PUBLISH, code: "image" }, err);
      expect(out, reason).toMatchObject({ state: "skipped", reason: "gate_not_pass" });
      expect(
        bucket.keys().some((k) => k.startsWith("releases/")),
        reason,
      ).toBe(false);
    }
  });
});
