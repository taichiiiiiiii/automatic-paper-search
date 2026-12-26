// #845 (design 56 §4.1 stage 2): the shadow run's output tree → the private
// R2 bucket, through the run-result channel only. Pins: the binding lives
// only in wrangler.pipeline.jsonc; uploads are allow-listed, size-capped,
// sha256-checked and secret-free; a run stores each name once, only while
// it is the running run, never over an existing object; /status and the
// manifest carry key + sha256; the wrapper and the Worker agree.
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  PIPELINE_RESULT_HOST,
  type PipelineEnv,
  type PipelineRunSpec,
} from "../../src/pipeline/container-env.js";
import {
  type ContainerControl,
  type PipelineRunRecord,
  pipelineStatus,
  startPipelineRun,
} from "../../src/pipeline/container-run.js";
import { handlePipelineRequest, type PipelineSlotBackend } from "../../src/pipeline/routes.js";
import {
  buildShadowManifest,
  PIPELINE_OUTPUT_FILES,
  PIPELINE_OUTPUT_MAX_FILE_BYTES,
  PIPELINE_OUTPUT_MAX_RUN_BYTES,
  PIPELINE_OUTPUT_PATH_PREFIX,
  PIPELINE_OUTPUT_SHA_HEADER,
  PIPELINE_SHADOW_BUCKET,
  PIPELINE_SHADOW_MANIFEST_SCHEMA,
  parseOutputRequest,
  recordRunOutput,
  type ShadowBucket,
  sha256Hex,
  shadowStatus,
  writeShadowManifest,
} from "../../src/pipeline/run-output.js";
import { handleRunResult, RUN_SUMMARY_SCHEMA } from "../../src/pipeline/run-result.js";
import { parseJsonc } from "../helpers/jsonc.js";

const here = dirname(fileURLToPath(import.meta.url));
const apiRoot = resolve(here, "../..");
const repoRoot = resolve(apiRoot, "../..");
const readJsonc = (p: string) =>
  parseJsonc(readFileSync(join(apiRoot, p), "utf8")) as Record<string, unknown>;

const SECRET = "s2-secret-AAAA1111-very-real";
const SECRETS = [SECRET, "pipeline-token-QQQQ7777"];
const enc = (s: string) => new TextEncoder().encode(s);
const LINEAGE = enc('{"nodes":[],"edges":[],"meta":{"theme":"Flash Attention"}}\n');
const urlOf = (name: string) =>
  `http://${PIPELINE_RESULT_HOST}${PIPELINE_OUTPUT_PATH_PREFIX}${name}`;

async function put(
  name: string,
  bytes: Uint8Array,
  init: { sha?: string; method?: string; contentType?: string; url?: string } = {},
): Promise<Request> {
  return new Request(init.url ?? urlOf(name), {
    method: init.method ?? "PUT",
    headers: {
      "content-type": init.contentType ?? "application/octet-stream",
      [PIPELINE_OUTPUT_SHA_HEADER]: init.sha ?? (await sha256Hex(bytes)),
    },
    ...((init.method ?? "PUT") === "GET" ? {} : { body: bytes as unknown as BodyInit }),
  });
}

function memoryBucket(existing: string[] = []) {
  const objects = new Map<string, { value: Uint8Array | string; options: unknown }>();
  for (const k of existing) objects.set(k, { value: "old", options: {} });
  let failPut = false;
  const bucket: ShadowBucket & {
    objects: typeof objects;
    failNextPut: () => void;
  } = {
    objects,
    failNextPut: () => {
      failPut = true;
    },
    // #847: R2's conditional put (If-None-Match: *) — no head().
    list: async ({ prefix }) => ({
      objects: [...objects.keys()].filter((k) => k.startsWith(prefix)),
    }),
    put: async (key, value, options) => {
      if (failPut) {
        failPut = false;
        throw new Error("r2 down");
      }
      if (options?.onlyIf?.get("if-none-match") === "*" && objects.has(key)) return null;
      objects.set(key, {
        value: value instanceof ArrayBuffer ? new Uint8Array(value) : value,
        options,
      });
      return { key };
    },
  };
  return bucket;
}

function memoryStore(initial: PipelineRunRecord | null = null) {
  let rec = initial;
  return {
    get: async () => rec,
    put: async (r: PipelineRunRecord) => {
      rec = structuredClone(r);
    },
    clear: async () => {
      rec = null;
    },
    setAlarm: async () => {},
    deleteAlarm: async () => {},
    peek: () => rec,
  };
}

const RUNNING: PipelineRunRecord = {
  runId: "shadow-fa-1",
  lane: "background",
  startedAt: 1,
  slot: "shadow-0",
};

describe("#845 wrangler config: the R2 binding is only in the pipeline Worker", () => {
  it("wrangler.pipeline.jsonc binds SHADOW_R2 to the private shadow bucket", () => {
    const cfg = readJsonc("wrangler.pipeline.jsonc");
    expect(cfg.r2_buckets).toEqual([{ binding: "SHADOW_R2", bucket_name: PIPELINE_SHADOW_BUCKET }]);
    expect(PIPELINE_SHADOW_BUCKET).toBe("paperpilot-pipeline-shadow");
  });

  it("production wrangler.jsonc (Workers Builds) never binds SHADOW_R2; the bucket only as RELEASES_BUCKET (#961)", () => {
    const text = readFileSync(join(apiRoot, "wrangler.jsonc"), "utf8");
    expect(text).not.toContain("SHADOW_R2");
    expect(readJsonc("wrangler.jsonc").r2_buckets).toEqual([
      { binding: "RELEASES_BUCKET", bucket_name: PIPELINE_SHADOW_BUCKET },
      // #963 4: the prod channel's own private bucket (never in the pipeline config).
      { binding: "PROD_RELEASES_BUCKET", bucket_name: "paperpilot-releases-prod" },
    ]);
    // nor the preview config
    expect(readFileSync(join(apiRoot, "wrangler.preview.jsonc"), "utf8")).not.toContain(
      PIPELINE_SHADOW_BUCKET,
    );
  });

  it("no new public surface: the routes never touch R2 or the output path", () => {
    const routes = readFileSync(join(apiRoot, "src/pipeline/routes.ts"), "utf8");
    expect(routes).not.toMatch(/SHADOW_R2|storeOutput|run-output|\/v1\/output/);
    const worker = readFileSync(join(apiRoot, "src/pipeline/worker.ts"), "utf8");
    // storeOutput is reached only from the RunResult entrypoint (intercept).
    expect(worker).toContain("this.stub(props).storeOutput(props.runId, name, bytes, sha256)");
    expect(worker).toContain("bucket: this.env.SHADOW_R2");
  });
});

describe("#845 parseOutputRequest", () => {
  it("accepts an allow-listed name with matching sha256", async () => {
    const r = await parseOutputRequest(
      await put("lineage.json", LINEAGE),
      new URL(urlOf("lineage.json")),
      SECRETS,
    );
    expect(r).toMatchObject({ ok: true, name: "lineage.json", sha256: await sha256Hex(LINEAGE) });
  });

  it.each([
    ["a name off the allow-list", "notes.txt", {}, 404],
    ["the manifest (written by the DO only)", "manifest.json", {}, 404],
    ["a nested path", "x/lineage.json", {}, 404],
    ["a dot-dot path", "..%2Flineage.json", {}, 404],
    ["a query", "lineage.json?x=1", {}, 404],
    ["POST", "lineage.json", { method: "POST" }, 405],
    ["a JSON content type", "lineage.json", { contentType: "application/json" }, 415],
    ["a malformed sha", "lineage.json", { sha: "abc" }, 400],
    ["a wrong sha", "lineage.json", { sha: "0".repeat(64) }, 400],
  ])("refuses %s", async (_n, name, init, status) => {
    const url = urlOf(name);
    const r = await parseOutputRequest(
      await put(name, LINEAGE, { ...init, url }),
      new URL(url),
      [],
    );
    expect(r).toMatchObject({ ok: false, status });
  });

  it("refuses https and another host", async () => {
    for (const url of [
      `https://${PIPELINE_RESULT_HOST}${PIPELINE_OUTPUT_PATH_PREFIX}lineage.json`,
      `http://evil.example${PIPELINE_OUTPUT_PATH_PREFIX}lineage.json`,
    ]) {
      const r = await parseOutputRequest(
        await put("lineage.json", LINEAGE, { url }),
        new URL(url),
        [],
      );
      expect(r).toMatchObject({ ok: false, status: 404 });
    }
  });

  it("refuses a file over the per-file cap (413)", async () => {
    const big = new Uint8Array(PIPELINE_OUTPUT_MAX_FILE_BYTES + 1);
    const r = await parseOutputRequest(
      await put("lineage.json", big),
      new URL(urlOf("lineage.json")),
      [],
    );
    expect(r).toMatchObject({ ok: false, status: 413, error: "too_large" });
  });

  it("refuses bytes that contain a Worker secret (422) and never echoes it", async () => {
    const leaky = enc(`{"x":"${SECRET}"}`);
    const r = await parseOutputRequest(
      await put("result.json", leaky),
      new URL(urlOf("result.json")),
      SECRETS,
    );
    expect(r).toEqual({ ok: false, status: 422, error: "secret_in_output" });
    // a short "secret" (< 8 chars) is not scanned for (no false hits)
    const ok = await parseOutputRequest(
      await put("result.json", enc('{"a":"1"}')),
      new URL(urlOf("result.json")),
      ["1"],
    );
    expect(ok.ok).toBe(true);
  });
});

describe("#845 recordRunOutput", () => {
  it("stores shadow/<slot>/<runId>/<name> with the sha256, marks it stored", async () => {
    const store = memoryStore(structuredClone(RUNNING));
    const bucket = memoryBucket();
    const sha = await sha256Hex(LINEAGE);
    const r = await recordRunOutput({ store, bucket }, "shadow-fa-1", "lineage.json", LINEAGE, sha);
    const key = "shadow/shadow-0/shadow-fa-1/lineage.json";
    expect(r).toEqual({ ok: true, key, sha256: sha, bytes: LINEAGE.byteLength });
    expect(bucket.objects.get(key)?.options).toMatchObject({
      sha256: sha,
      httpMetadata: { contentType: "application/json" },
      customMetadata: { runId: "shadow-fa-1", sha256: sha },
    });
    expect(store.peek()?.outputs).toEqual([
      { name: "lineage.json", key, sha256: sha, bytes: LINEAGE.byteLength, stored: true },
    ]);
  });

  it("refuses: another run, an ended run, no slot, no bucket, a duplicate name", async () => {
    const sha = await sha256Hex(LINEAGE);
    const call = (rec: PipelineRunRecord | null, bucket?: ShadowBucket, runId = "shadow-fa-1") =>
      recordRunOutput({ store: memoryStore(rec), bucket }, runId, "lineage.json", LINEAGE, sha);
    expect(await call(null, memoryBucket())).toEqual({ ok: false, error: "stale_run" });
    expect(await call(RUNNING, memoryBucket(), "other")).toEqual({ ok: false, error: "stale_run" });
    expect(await call({ ...RUNNING, endedAt: 2 }, memoryBucket())).toEqual({
      ok: false,
      error: "run_ended",
    });
    const { slot: _s, ...noSlot } = RUNNING;
    expect(await call(noSlot, memoryBucket())).toEqual({ ok: false, error: "no_slot" });
    expect(await call(RUNNING, undefined)).toEqual({ ok: false, error: "no_bucket" });
    const store = memoryStore(structuredClone(RUNNING));
    const bucket = memoryBucket();
    await recordRunOutput({ store, bucket }, "shadow-fa-1", "lineage.json", LINEAGE, sha);
    expect(
      await recordRunOutput({ store, bucket }, "shadow-fa-1", "lineage.json", LINEAGE, sha),
    ).toEqual({ ok: false, error: "duplicate" });
  });

  it("never overwrites an existing object (a reused runId), and releases the name", async () => {
    const store = memoryStore(structuredClone(RUNNING));
    const bucket = memoryBucket(["shadow/shadow-0/shadow-fa-1/lineage.json"]);
    const sha = await sha256Hex(LINEAGE);
    expect(
      await recordRunOutput({ store, bucket }, "shadow-fa-1", "lineage.json", LINEAGE, sha),
    ).toEqual({ ok: false, error: "exists" });
    expect(bucket.objects.get("shadow/shadow-0/shadow-fa-1/lineage.json")?.value).toBe("old");
    expect(store.peek()?.outputs).toEqual([]);
  });

  it("an R2 failure releases the reserved entry (the wrapper may not retry, but nothing is half-recorded)", async () => {
    const store = memoryStore(structuredClone(RUNNING));
    const bucket = memoryBucket();
    bucket.failNextPut();
    const sha = await sha256Hex(LINEAGE);
    expect(
      await recordRunOutput({ store, bucket }, "shadow-fa-1", "lineage.json", LINEAGE, sha),
    ).toEqual({ ok: false, error: "r2_failed" });
    expect(store.peek()?.outputs).toEqual([]);
    expect(
      (await recordRunOutput({ store, bucket }, "shadow-fa-1", "lineage.json", LINEAGE, sha)).ok,
    ).toBe(true);
  });

  it("caps the bytes per run across files", async () => {
    const store = memoryStore(structuredClone(RUNNING));
    const bucket = memoryBucket();
    const big = new Uint8Array(PIPELINE_OUTPUT_MAX_FILE_BYTES);
    const sha = await sha256Hex(big);
    expect(PIPELINE_OUTPUT_MAX_RUN_BYTES).toBe(2 * PIPELINE_OUTPUT_MAX_FILE_BYTES);
    expect(
      (await recordRunOutput({ store, bucket }, "shadow-fa-1", "lineage.json", big, sha)).ok,
    ).toBe(true);
    expect(
      (await recordRunOutput({ store, bucket }, "shadow-fa-1", "result.json", big, sha)).ok,
    ).toBe(true);
    expect(
      await recordRunOutput(
        { store, bucket },
        "shadow-fa-1",
        "feed.xml",
        enc("x"),
        await sha256Hex(enc("x")),
      ),
    ).toEqual({ ok: false, error: "too_large" });
  });
});

describe("#845 the slot, /status and the manifest", () => {
  const FULL_ENV: PipelineEnv = {
    EGRESS_PACER_ORIGIN: "https://paperpilot-themes.example.workers.dev",
    PACER_TOKEN: "pacer-secret-EEEE5555",
  };
  function fakeContainer(): ContainerControl {
    return {
      running: false,
      images: { base: "registry/pipeline:1" },
      start() {
        (this as { running: boolean }).running = true;
      },
      monitor: () => new Promise(() => {}),
      destroy: async () => {},
      setInactivityTimeout: async () => {},
      interceptOutboundHttp: async () => {},
      interceptOutboundHttps: async () => {},
      interceptAllOutboundHttp: async () => {},
    };
  }

  it("the start route passes the body's slot; the run record keeps it", async () => {
    const specs: PipelineRunSpec[] = [];
    const backend = (_slot: string): PipelineSlotBackend => ({
      start: async (spec) => {
        specs.push(spec);
        return { status: 202, body: { ok: true } };
      },
      status: async () => ({}),
      stop: async () => ({}),
    });
    const res = await handlePipelineRequest(
      new Request("https://p.example/api/pipeline/start", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer tok-12345678" },
        body: JSON.stringify({ slot: "shadow-1", runId: "r1", args: [], slot_extra: 1 }),
      }),
      { PIPELINE_ENABLED: "1", PIPELINE_TOKEN: "tok-12345678" },
      backend,
    );
    expect(res.status).toBe(202);
    expect(specs).toEqual([{ runId: "r1", lane: "background", args: [], slot: "shadow-1" }]);

    const store = memoryStore();
    await startPipelineRun(
      {
        container: fakeContainer(),
        entrypoints: { egressFor: () => ({}) as Fetcher, deny: {} as Fetcher },
        store,
        env: FULL_ENV,
        gate: { starting: false },
        now: () => 5,
      },
      { runId: "r1", lane: "background", args: [], slot: "shadow-1" },
    );
    expect(store.peek()).toEqual({
      runId: "r1",
      lane: "background",
      startedAt: 5,
      slot: "shadow-1",
    });
  });

  it("/status shows the R2 prefix and the stored objects (key + sha256), nothing in flight", async () => {
    const sha = await sha256Hex(LINEAGE);
    const store = memoryStore({
      ...RUNNING,
      outputs: [
        {
          name: "lineage.json",
          key: "shadow/shadow-0/shadow-fa-1/lineage.json",
          sha256: sha,
          bytes: 9,
          stored: true,
        },
        {
          name: "result.json",
          key: "shadow/shadow-0/shadow-fa-1/result.json",
          sha256: sha,
          bytes: 3,
          stored: false,
        },
      ],
      manifestKey: "shadow/shadow-0/shadow-fa-1/manifest.json",
    });
    const st = await pipelineStatus({ container: { running: false }, store });
    expect(st.r2).toEqual({
      bucket: "paperpilot-pipeline-shadow",
      prefix: "shadow/shadow-0/shadow-fa-1/",
      objects: [{ key: "shadow/shadow-0/shadow-fa-1/lineage.json", sha256: sha, bytes: 9 }],
      manifest: "shadow/shadow-0/shadow-fa-1/manifest.json",
    });
    // a run started before #845 has no slot: no R2 view
    expect(shadowStatus({ runId: "old" })).toBeNull();
    expect(
      (await pipelineStatus({ container: { running: false }, store: memoryStore() })).r2,
    ).toBeNull();
  });

  it("the manifest lists the stored files with sha256 and is written once", async () => {
    const sha = await sha256Hex(LINEAGE);
    const rec: PipelineRunRecord = {
      ...RUNNING,
      features: { arxiv_html: "on" },
      summary: {
        schema: RUN_SUMMARY_SCHEMA,
        exitCode: 0,
        status: "ok",
        nodes: 15,
        edges: 51,
        gate: "blocked",
        duration: 195_000,
      },
      outputs: [
        {
          name: "lineage.json",
          key: "shadow/shadow-0/shadow-fa-1/lineage.json",
          sha256: sha,
          bytes: 9,
          stored: true,
        },
      ],
    };
    const m = buildShadowManifest(rec);
    expect(m).toMatchObject({
      schema: PIPELINE_SHADOW_MANIFEST_SCHEMA,
      slot: "shadow-0",
      runId: "shadow-fa-1",
      features: { arxiv_html: "on" },
      summary: { nodes: 15, edges: 51 },
      files: [
        {
          name: "lineage.json",
          key: "shadow/shadow-0/shadow-fa-1/lineage.json",
          sha256: sha,
          bytes: 9,
        },
      ],
    });
    const bucket = memoryBucket();
    expect(await writeShadowManifest(bucket, m)).toBe("shadow/shadow-0/shadow-fa-1/manifest.json");
    expect(await writeShadowManifest(bucket, m)).toBeNull();
    expect(await writeShadowManifest(undefined, m)).toBeNull();
    expect(buildShadowManifest({ runId: "x", lane: "q", startedAt: 1 })).toBeNull();
  });
});

describe("#845 RunResult entrypoint: outputs", () => {
  const props = { doId: "do-1", runId: "shadow-fa-1" };
  const summaryDeliver = async () => ({ ok: true }) as const;

  it("routes an output PUT to the sink (201 with key + sha256)", async () => {
    const got: unknown[] = [];
    const res = await handleRunResult(await put("lineage.json", LINEAGE), props, summaryDeliver, {
      secrets: SECRETS,
      deliver: async (p, name, bytes, sha256) => {
        got.push([p, name, bytes.byteLength, sha256]);
        return {
          ok: true,
          key: `shadow/shadow-0/shadow-fa-1/${name}`,
          sha256,
          bytes: bytes.byteLength,
        };
      },
    });
    expect(res.status).toBe(201);
    const sha = await sha256Hex(LINEAGE);
    expect(await res.json()).toEqual({
      ok: true,
      key: "shadow/shadow-0/shadow-fa-1/lineage.json",
      sha256: sha,
    });
    expect(got).toEqual([[props, "lineage.json", LINEAGE.byteLength, sha]]);
  });

  it("without props, with a bad request or a refused store: no store / the right status", async () => {
    let calls = 0;
    const sink = (error?: "exists" | "too_large" | "no_bucket" | "r2_failed") => ({
      secrets: SECRETS,
      deliver: async () => {
        calls += 1;
        return error === undefined
          ? ({ ok: true, key: "k", sha256: "s", bytes: 1 } as const)
          : ({ ok: false, error } as const);
      },
    });
    expect(
      (await handleRunResult(await put("lineage.json", LINEAGE), undefined, summaryDeliver, sink()))
        .status,
    ).toBe(403);
    expect(
      (await handleRunResult(await put("notes.txt", LINEAGE), props, summaryDeliver, sink()))
        .status,
    ).toBe(404);
    expect(
      (await handleRunResult(await put("result.json", enc(SECRET)), props, summaryDeliver, sink()))
        .status,
    ).toBe(422);
    expect(calls).toBe(0);
    for (const [error, status] of [
      ["exists", 409],
      ["too_large", 413],
      ["no_bucket", 503],
      ["r2_failed", 502],
    ] as const)
      expect(
        (
          await handleRunResult(
            await put("lineage.json", LINEAGE),
            props,
            summaryDeliver,
            sink(error),
          )
        ).status,
      ).toBe(status);
  });

  it("without the output sink the path stays a 404 (the #841 behaviour)", async () => {
    const res = await handleRunResult(await put("lineage.json", LINEAGE), props, summaryDeliver);
    expect(res.status).toBe(404);
  });
});

describe("#845 the wrapper and the Worker agree", () => {
  interface WrapperOutputs {
    RUN_OUTPUT_PATH_PREFIX: string;
    RUN_OUTPUT_SHA_HEADER: string;
    RUN_OUTPUT_SIDE_FILES: readonly string[];
    RUN_OUTPUT_GATE_FILE: string;
    RUN_OUTPUT_MAX_FILE_BYTES: number;
    RUN_OUTPUT_MAX_RUN_BYTES: number;
    outputUrl(resultUrl: string, name: string): string;
  }
  const load = async () =>
    (await import(
      /* @vite-ignore */ pathToFileURL(
        join(repoRoot, "apps/pipeline/src/lineage/theme/containerRunCli.ts"),
      ).href
    )) as WrapperOutputs;

  it("path, header, caps and the allow-list", async () => {
    const w = await load();
    expect(w.RUN_OUTPUT_PATH_PREFIX).toBe(PIPELINE_OUTPUT_PATH_PREFIX);
    expect(w.RUN_OUTPUT_SHA_HEADER).toBe(PIPELINE_OUTPUT_SHA_HEADER);
    expect(w.RUN_OUTPUT_MAX_FILE_BYTES).toBe(PIPELINE_OUTPUT_MAX_FILE_BYTES);
    expect(w.RUN_OUTPUT_MAX_RUN_BYTES).toBe(PIPELINE_OUTPUT_MAX_RUN_BYTES);
    expect(
      ["result.json", "lineage.json", ...w.RUN_OUTPUT_SIDE_FILES, w.RUN_OUTPUT_GATE_FILE].sort(),
    ).toEqual([...PIPELINE_OUTPUT_FILES].sort());
    expect(w.outputUrl(`http://${PIPELINE_RESULT_HOST}/v1/summary`, "lineage.json")).toBe(
      urlOf("lineage.json"),
    );
  });
});
