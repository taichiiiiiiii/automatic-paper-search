// #890 (design 57 §12 PR8d): a gated shadow run's release version in the
// shadow bucket, as the pipeline Worker writes it.
//  - objects/sha256/<hex> for every served file (create-only, content
//    address: an existing object is success), only for a run started with
//    `gate`, only while it runs and before its summary;
//  - releases/shadow/<stamp>-<version>.json, written by the Durable Object
//    after the summary and the in-flight writes, ONLY when the verdict is
//    `pass` and the draft is bound to it (tree, files_sha256) and complete
//    (every file's object stored by this run) — report only otherwise;
//  - the manifest passes the pipeline's full validator and the Publisher
//    DO's `checkVersionManifest` (the `prepare_commit` digest);
//  - no pointer, no Publisher DO, no ref update: the pipeline Worker has no
//    path to any of them.
// #889: the gate verdict's phase numbers (strict, bounded; under 1 KiB).

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SERVED_REPO_PREFIX } from "@paperpilot/core/served-paths";
import { describe, expect, it, vi } from "vitest";
import { parseManifestFiles } from "../../src/pages-function/serve.js";
import { PIPELINE_RESULT_HOST } from "../../src/pipeline/container-env.js";
import { type PipelineRunRecord, pipelineStatus } from "../../src/pipeline/container-run.js";
import { recordGatePhase } from "../../src/pipeline/gate-phase.js";
import { recordRunKernel } from "../../src/pipeline/run-kernel.js";
import {
  InflightOutputs,
  PIPELINE_OUTPUT_SHA_HEADER,
  type ShadowBucket,
  sha256Hex,
} from "../../src/pipeline/run-output.js";
import {
  buildShadowReleaseManifest,
  finalizeShadowRelease,
  gitBlobSha,
  PIPELINE_RELEASE_DRAFT_PATH,
  PIPELINE_RELEASE_MAX_DRAFT_BYTES,
  PIPELINE_RELEASE_OBJECT_PREFIX,
  parseReleaseDraft,
  parseReleaseRequest,
  type ReleaseDraft,
  recordReleaseDraft,
  recordReleaseObject,
  releaseFilesDigest,
  releaseIdentity,
  releaseStatus,
} from "../../src/pipeline/run-release.js";
import {
  type GateVerdictSummary,
  handleRunResult,
  MAX_SUMMARY_BYTES,
  parseGateVerdictSummary,
  parseRunSummary,
  RUN_SUMMARY_SCHEMA,
  type RunSummary,
} from "../../src/pipeline/run-result.js";
import { checkVersionManifest } from "../../src/publisher/manifest-check.js";
import { parseJsonc } from "../helpers/jsonc.js";

vi.setConfig({ testTimeout: 30_000 });

const here = dirname(fileURLToPath(import.meta.url));
const apiRoot = resolve(here, "../..");
const repoRoot = resolve(apiRoot, "../..");
const enc = (s: string) => new TextEncoder().encode(s);
const TIP = "a1".repeat(20);
const START_TREE = "b2".repeat(20);
const GATED_TREE = "c3".repeat(20);
const SECRET = "s2-secret-AAAA1111-very-real";

// Paths built from the core prefix: this file reads no published data, so it
// stays out of the data-only test selection every promote runs.
const PUB = SERVED_REPO_PREFIX;
const Q = `${PUB}lineage-quality-v1.json`;
const MANIFEST = `${PUB}themes/themes-manifest.json`;
const QUALITY = `${PUB}themes/_quality.json`;
const THEME = `${PUB}themes/speculative-decoding/lineage.json`;
const FEED = `${PUB}themes/speculative-decoding/feed.xml`;
const BYTES: Record<string, Uint8Array> = {
  [Q]: enc('{"rows":[]}\n'),
  [MANIFEST]: enc('{"themes":["speculative-decoding"]}\n'),
  [QUALITY]: enc('{"generated_at":"2026-12-23T00:00:00Z"}\n'),
  [THEME]: enc('{"nodes":[],"edges":[]}\n'),
  [FEED]: enc("<feed/>\n"),
};

async function filesOf(paths: readonly string[] = Object.keys(BYTES)) {
  const files: Record<string, string> = {};
  for (const p of paths) files[p] = await sha256Hex(BYTES[p]!);
  return files;
}

async function draftOf(over: Partial<ReleaseDraft> = {}): Promise<ReleaseDraft> {
  const files = over.files ?? (await filesOf());
  return {
    schema: "pipeline-release-draft-v1",
    tip: TIP,
    tree: GATED_TREE,
    files_sha256: await releaseFilesDigest(files),
    files,
    inputs: { "data/config/lineage-quality-policy-v1.json": "d4".repeat(20) },
    as_of: "2026-12-23T01:02:03Z",
    as_of_inputs: { event_time: "2026-12-23T01:02:03Z", tip_as_of: "2026-12-22T00:00:00Z" },
    removed: [],
    ...over,
  };
}

const gateVerdict = (over: Partial<GateVerdictSummary> = {}): GateVerdictSummary => ({
  verdict: "pass",
  mode: "publish",
  failures: 0,
  attributed: 0,
  first_failed: null,
  changed: true,
  tree: GATED_TREE,
  files_sha256: "0".repeat(64),
  ms: 83_220,
  reason: null,
  tarball_bytes: 105_124_103,
  unpacked_bytes: 353_157_120,
  fetch_ms: 21_900,
  restore_ms: 9_800,
  gate_ms: 51_000,
  ...over,
});

const summaryOf = (gv?: GateVerdictSummary): RunSummary => ({
  schema: RUN_SUMMARY_SCHEMA,
  exitCode: 0,
  status: "ok",
  nodes: 15,
  edges: 51,
  gate: "unaudited",
  duration: 195_000,
  ...(gv !== undefined ? { gate_verdict: gv } : {}),
});

function memoryStore(initial: PipelineRunRecord | null) {
  let record = initial;
  return {
    get: async () => record,
    put: async (r: PipelineRunRecord) => {
      record = structuredClone(r);
    },
    peek: () => record,
  };
}

/** An R2 stand-in honouring the create-only condition (`If-None-Match: *`). */
function fakeBucket(
  opts: { failPut?: (key: string) => boolean; delay?: () => Promise<void> } = {},
) {
  const objects = new Map<string, { bytes: Uint8Array; options: unknown }>();
  const puts: string[] = [];
  const bucket: ShadowBucket & {
    objects: typeof objects;
    puts: string[];
    text(key: string): string | undefined;
  } = {
    objects,
    puts,
    text: (key) => {
      const o = objects.get(key);
      return o === undefined ? undefined : new TextDecoder().decode(o.bytes);
    },
    async put(key, value, options) {
      if (opts.delay) await opts.delay();
      if (opts.failPut?.(key)) throw new Error("r2 down");
      puts.push(key);
      const onlyIf = options?.onlyIf;
      if (onlyIf instanceof Headers && onlyIf.get("if-none-match") === "*" && objects.has(key))
        return null;
      const bytes = typeof value === "string" ? enc(value) : new Uint8Array(value as ArrayBuffer);
      objects.set(key, { bytes, options });
      return {};
    },
    list: async () => ({ objects: [] }),
  };
  return bucket;
}

const gatedRecord = (over: Partial<PipelineRunRecord> = {}): PipelineRunRecord => ({
  runId: "gate-sd-1",
  lane: "background",
  startedAt: Date.parse("2026-12-23T10:00:00Z"),
  slot: "shadow-0",
  gate: { tip: TIP, tree: START_TREE },
  // #947: the wrapper's startup report (a theme build's release needs x64-vnni).
  int8Kernel: "x64-vnni",
  ...over,
});

async function uploadAll(
  store: ReturnType<typeof memoryStore>,
  bucket: ShadowBucket,
  runId = "gate-sd-1",
  paths: readonly string[] = Object.keys(BYTES),
) {
  for (const p of paths) {
    const r = await recordReleaseObject(
      { store, bucket },
      runId,
      await sha256Hex(BYTES[p]!),
      BYTES[p]!,
    );
    expect(r.ok, p).toBe(true);
  }
}

async function finalize(store: ReturnType<typeof memoryStore>, bucket: ShadowBucket | undefined) {
  return finalizeShadowRelease(
    {
      store,
      bucket,
      inflight: new InflightOutputs(),
      now: () => Date.parse("2026-12-23T10:06:00Z"),
    },
    "gate-sd-1",
  );
}

/** The pipeline's full validator (apps/pipeline release/version/manifest.ts). */
const pipelineManifest = async () =>
  (await import(
    /* @vite-ignore */ pathToFileURL(
      join(repoRoot, "apps/pipeline/src/release/version/manifest.ts"),
    ).href
  )) as {
    parseManifest(bytes: string): { ok: boolean; errors?: string[]; manifest?: unknown };
    parseManifestKey(key: string): { channel: string; versionId: string } | null;
    gitBlobSha(bytes: Uint8Array): string;
  };

describe("#890: bindings stay in the pipeline config; no pointer / Publisher / ref path", () => {
  it("SHADOW_R2 is bound only in wrangler.pipeline.jsonc; the production Worker binds the bucket only as RELEASES_BUCKET (#961)", () => {
    const prod = parseJsonc(readFileSync(join(apiRoot, "wrangler.jsonc"), "utf8")) as Record<
      string,
      unknown
    >;
    const pipe = parseJsonc(
      readFileSync(join(apiRoot, "wrangler.pipeline.jsonc"), "utf8"),
    ) as Record<string, unknown>;
    expect(JSON.stringify(prod)).not.toContain("SHADOW_R2");
    // #961: the Publisher side (DO manifest reader + shadow-build job) reads the
    // same private bucket; the pipeline Worker still cannot reach the Publisher.
    expect(prod.r2_buckets).toEqual([
      { binding: "RELEASES_BUCKET", bucket_name: "paperpilot-pipeline-shadow" },
      // #963 4: the prod channel's own private bucket (never in the pipeline config).
      { binding: "PROD_RELEASES_BUCKET", bucket_name: "paperpilot-releases-prod" },
    ]);
    expect(pipe.r2_buckets).toEqual([
      { binding: "SHADOW_R2", bucket_name: "paperpilot-pipeline-shadow" },
    ]);
  });

  it("the release module and the pipeline Worker import nothing of the Publisher, GitHub or the pointer", () => {
    for (const f of ["src/pipeline/run-release.ts", "src/pipeline/worker.ts"]) {
      const src = readFileSync(join(apiRoot, f), "utf8");
      const imports = [...src.matchAll(/from "([^"]+)"/g)].map((m) => m[1]!);
      for (const i of imports) expect(i, `${f} imports ${i}`).not.toMatch(/publisher|github/);
      expect(src).not.toMatch(/api\.github\.com|refs\/heads|PUBLISHER/);
    }
  });
});

describe("#890: release uploads over the run-result host", () => {
  const objUrl = (sha: string) =>
    `http://${PIPELINE_RESULT_HOST}${PIPELINE_RELEASE_OBJECT_PREFIX}${sha}`;
  const req = (url: string, body: Uint8Array, sha: string, init: Partial<RequestInit> = {}) =>
    new Request(url, {
      method: "PUT",
      headers: { "content-type": "application/octet-stream", [PIPELINE_OUTPUT_SHA_HEADER]: sha },
      body: body as unknown as BodyInit,
      ...init,
    });

  it("an object is named by its sha256; a draft is strict JSON; anything else is refused", async () => {
    const b = BYTES[THEME]!;
    const sha = await sha256Hex(b);
    const parse = (r: Request) => parseReleaseRequest(r, new URL(r.url), [SECRET]);
    expect(await parse(req(objUrl(sha), b, sha))).toMatchObject({
      ok: true,
      kind: "object",
      sha256: sha,
    });
    const other = "f".repeat(64);
    expect(await parse(req(objUrl(other), b, other))).toMatchObject({
      status: 400,
      error: "sha256_mismatch",
    });
    expect(await parse(req(objUrl(sha), b, other))).toMatchObject({
      status: 400,
      error: "sha256_mismatch",
    });
    expect(await parse(req(objUrl("abc"), b, sha))).toMatchObject({ status: 404 });
    expect(await parse(req(`${objUrl(sha)}?x=1`, b, sha))).toMatchObject({ status: 404 });
    expect(
      await parse(req(`http://${PIPELINE_RESULT_HOST}/v1/release/other`, b, sha)),
    ).toMatchObject({
      status: 404,
    });
    expect(await parse(req(objUrl(sha), b, sha, { method: "POST" }))).toMatchObject({
      status: 405,
    });
    expect(
      await parse(
        req(objUrl(sha), b, sha, {
          headers: { "content-type": "application/json", [PIPELINE_OUTPUT_SHA_HEADER]: sha },
        }),
      ),
    ).toMatchObject({ status: 415 });
    const secret = enc(`{"k":"${SECRET}"}`);
    const ssha = await sha256Hex(secret);
    expect(await parse(req(objUrl(ssha), secret, ssha))).toMatchObject({
      status: 422,
      error: "secret_in_output",
    });
    const draft = enc(JSON.stringify(await draftOf()));
    const dsha = await sha256Hex(draft);
    const durl = `http://${PIPELINE_RESULT_HOST}${PIPELINE_RELEASE_DRAFT_PATH}`;
    expect(await parse(req(durl, draft, dsha))).toMatchObject({ ok: true, kind: "draft" });
    const bad = enc(JSON.stringify({ ...(await draftOf()), extra: 1 }));
    expect(await parse(req(durl, bad, await sha256Hex(bad)))).toMatchObject({
      status: 400,
      error: "invalid_draft",
    });
    const huge = new Uint8Array(PIPELINE_RELEASE_MAX_DRAFT_BYTES + 1);
    expect(await parse(req(durl, huge, await sha256Hex(huge)))).toMatchObject({ status: 413 });
  });

  it("parseReleaseDraft: P paths with the aggregates, config inputs, as_of = max(event, tip), removed not served", async () => {
    const ok = await draftOf();
    expect(parseReleaseDraft(ok)).toEqual(ok);
    const files = await filesOf();
    const noAgg = { ...files };
    delete noAgg[QUALITY];
    for (const bad of [
      { ...ok, extra: 1 },
      { ...ok, schema: "x" },
      { ...ok, tip: TIP.toUpperCase() },
      { ...ok, files: {} },
      { ...ok, files: noAgg },
      { ...ok, files: { ...files, [`${PUB}conferences/x.json`]: "1".repeat(64) } },
      { ...ok, files: { ...files, [THEME]: "nothex" } },
      { ...ok, inputs: { "data/config/../x.json": "d4".repeat(20) } },
      { ...ok, inputs: { "apps/api/x.ts": "d4".repeat(20) } },
      { ...ok, as_of: "2026-12-22T00:00:00Z" },
      { ...ok, as_of: "2026-12-23T01:02:03.5Z" },
      { ...ok, as_of_inputs: { event_time: ok.as_of } },
      { ...ok, removed: [THEME] },
      {
        ...ok,
        removed: [`${PUB}themes/z-theme/lineage.json`, `${PUB}themes/a-theme/lineage.json`],
      },
    ]) {
      expect(parseReleaseDraft(bad), JSON.stringify(bad).slice(0, 120)).toBeNull();
    }
    // the tip's as_of later than the event time wins
    const tipLater = await draftOf({
      as_of: "2026-12-24T00:00:00Z",
      as_of_inputs: { event_time: "2026-12-23T01:02:03Z", tip_as_of: "2026-12-24T00:00:00Z" },
    });
    expect(parseReleaseDraft(tipLater)).toEqual(tipLater);
  });

  it("objects/drafts only for the running gated run before its summary; the draft's tip is the gate's", async () => {
    const b = BYTES[THEME]!;
    const sha = await sha256Hex(b);
    const bucket = fakeBucket();
    const plain = memoryStore(gatedRecord({ gate: undefined }));
    expect(await recordReleaseObject({ store: plain, bucket }, "gate-sd-1", sha, b)).toEqual({
      ok: false,
      error: "no_gate",
    });
    const store = memoryStore(gatedRecord());
    expect(await recordReleaseObject({ store, bucket }, "other", sha, b)).toEqual({
      ok: false,
      error: "stale_run",
    });
    expect(await recordReleaseObject({ store, bucket: undefined }, "gate-sd-1", sha, b)).toEqual({
      ok: false,
      error: "no_bucket",
    });
    expect(
      await recordReleaseDraft(store, "gate-sd-1", await draftOf({ tip: "e5".repeat(20) })),
    ).toEqual({
      ok: false,
      error: "tip_mismatch",
    });
    expect(await recordReleaseDraft(store, "gate-sd-1", await draftOf())).toEqual({ ok: true });
    expect(await recordReleaseDraft(store, "gate-sd-1", await draftOf())).toEqual({
      ok: false,
      error: "duplicate",
    });
    await store.put({ ...store.peek()!, summary: summaryOf() });
    expect(await recordReleaseObject({ store, bucket }, "gate-sd-1", sha, b)).toEqual({
      ok: false,
      error: "summary_recorded",
    });
    expect(bucket.puts).toEqual([]);
  });

  it("an object is create-only under objects/sha256/<hex>; an existing one is success (idempotent)", async () => {
    const b = BYTES[THEME]!;
    const sha = await sha256Hex(b);
    const bucket = fakeBucket();
    const s1 = memoryStore(gatedRecord());
    expect(await recordReleaseObject({ store: s1, bucket }, "gate-sd-1", sha, b)).toMatchObject({
      ok: true,
      key: `objects/sha256/${sha}`,
      existed: false,
    });
    const put = bucket.objects.get(`objects/sha256/${sha}`)!;
    expect(put.options).toMatchObject({ sha256: sha });
    expect((put.options as { onlyIf: Headers }).onlyIf.get("if-none-match")).toBe("*");
    // a retry within the run answers ok without a second write
    expect(await recordReleaseObject({ store: s1, bucket }, "gate-sd-1", sha, b)).toMatchObject({
      ok: true,
    });
    expect(bucket.puts.length).toBe(1);
    // another run finds it stored: success, marked existed, bytes unchanged
    const s2 = memoryStore(gatedRecord({ runId: "gate-sd-2" }));
    expect(await recordReleaseObject({ store: s2, bucket }, "gate-sd-2", sha, b)).toMatchObject({
      ok: true,
      existed: true,
    });
    expect(s2.peek()?.release?.objects).toEqual([
      {
        sha256: sha,
        bytes: b.byteLength,
        git_blob: await gitBlobSha(b),
        stored: true,
        existed: true,
      },
    ]);
    // git's blob id (git hash-object)
    const pm = await pipelineManifest();
    expect(await gitBlobSha(b)).toBe(pm.gitBlobSha(b));
    // a failed write leaves no entry
    const s3 = memoryStore(gatedRecord({ runId: "gate-sd-3" }));
    const down = fakeBucket({ failPut: () => true });
    expect(await recordReleaseObject({ store: s3, bucket: down }, "gate-sd-3", sha, b)).toEqual({
      ok: false,
      error: "r2_failed",
    });
    expect(s3.peek()?.release?.objects).toEqual([]);
  });

  it("handleRunResult routes /v1/release/* to the release sink (201) and refusals to their status", async () => {
    const b = BYTES[THEME]!;
    const sha = await sha256Hex(b);
    const seen: unknown[] = [];
    const res = await handleRunResult(
      req(objUrl(sha), b, sha),
      { doId: "d", runId: "gate-sd-1" },
      async () => ({ ok: true }),
      undefined,
      {
        secrets: [SECRET],
        deliver: async (props, upload) => {
          seen.push([props, upload.kind]);
          return { ok: true, key: `objects/sha256/${sha}`, sha256: sha, bytes: b.byteLength };
        },
      },
    );
    expect(res.status).toBe(201);
    expect(seen).toEqual([[{ doId: "d", runId: "gate-sd-1" }, "object"]]);
    const refused = await handleRunResult(
      req(objUrl(sha), b, sha),
      { doId: "d", runId: "gate-sd-1" },
      async () => ({ ok: true }),
      undefined,
      { secrets: [], deliver: async () => ({ ok: false, error: "summary_recorded" }) },
    );
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ ok: false, error: "summary_recorded" });
    const none = await handleRunResult(
      req(objUrl(sha), b, sha),
      {},
      async () => ({ ok: true }),
      undefined,
      { secrets: [], deliver: async () => ({ ok: true }) },
    );
    expect(none.status).toBe(403);
  });
});

describe("#890: the manifest after the summary — only for a bound, complete pass", () => {
  it("writes releases/shadow/<stamp>-<version>.json that both validators accept, bound to the verdict", async () => {
    const bucket = fakeBucket();
    const store = memoryStore(gatedRecord());
    await uploadAll(store, bucket);
    const draft = await draftOf();
    expect(await recordReleaseDraft(store, "gate-sd-1", draft)).toEqual({ ok: true });
    await store.put({
      ...store.peek()!,
      summary: summaryOf(gateVerdict({ files_sha256: draft.files_sha256 })),
    });
    const r = await finalize(store, bucket);
    const { versionId, key } = await releaseIdentity(
      "shadow-0",
      "gate-sd-1",
      gatedRecord().startedAt,
    );
    expect(r).toMatchObject({ state: "written", key, version_id: versionId });
    expect(key).toBe(`releases/shadow/20261223T100000Z-${versionId}.json`);
    expect(versionId).toMatch(/^v-20261223T100000Z-[0-9a-f]{6}$/);
    // objects first, the manifest last
    expect(bucket.puts.at(-1)).toBe(key);
    expect(bucket.puts.slice(0, -1).every((k) => k.startsWith("objects/sha256/"))).toBe(true);
    const text = bucket.text(key)!;
    const manifest = JSON.parse(text);
    expect(manifest).toMatchObject({
      schema: "paperpilot-release-v1",
      channel: "shadow",
      kind: "publish",
      base_tip: TIP,
      data_commit: TIP,
      publisher_commit: null,
      build_epoch: 0,
      parent_version_id: null,
      image: null,
      held_themes: [],
      removed: [],
    });
    expect(
      manifest.gates.map((g: { id: string; result: string }) => `${g.id}:${g.result}`),
    ).toEqual(
      ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10"].map((g) => `${g}:passed`),
    );
    expect(manifest.files[THEME]).toEqual({
      sha256: await sha256Hex(BYTES[THEME]!),
      size: BYTES[THEME]!.byteLength,
      git_blob: await gitBlobSha(BYTES[THEME]!),
      content_type: "application/json",
    });
    expect(manifest.files[FEED].content_type).toBe("application/xml");
    // the pipeline's full validator (§3.3) and key parser
    const pm = await pipelineManifest();
    expect(pm.parseManifest(text)).toMatchObject({ ok: true });
    expect(pm.parseManifestKey(key)).toMatchObject({ channel: "shadow", versionId });
    // the Publisher DO's check: its digest is the verdict's files_sha256
    const reader = {
      getText: async (k: string) => bucket.text(k) ?? null,
      hasObject: async (sha: string) => bucket.objects.has(`objects/sha256/${sha}`),
    };
    const check = await checkVersionManifest(
      {
        version_id: versionId,
        channel: "shadow",
        kind: "publish",
        data_commit: TIP,
        build_epoch: 0,
        manifest_key: key,
      },
      reader,
    );
    expect(check).toEqual({ ok: true, reasons: [], files_sha256: draft.files_sha256 });
    // the Pages Function reads the same files (PR7 parseManifestFiles)
    const served = parseManifestFiles(text, { channel: "shadow", version_id: versionId });
    expect(served && Object.fromEntries(served)).toEqual(draft.files);
    // /status
    const st = await pipelineStatus({ container: { running: false }, store });
    expect(st.release).toMatchObject({
      state: "written",
      key,
      version_id: versionId,
      files_sha256: draft.files_sha256,
      objects: 5,
      existed: 0,
      draft: true,
    });
    // finalizing again changes nothing (once per run)
    const again = await finalize(store, bucket);
    expect(again?.state).toBe("written");
    expect(bucket.puts.filter((k) => k === key).length).toBe(1);
  });

  it("report only: no manifest for fail / error / no verdict / no draft / unbound or incomplete drafts", async () => {
    const cases: Array<{
      name: string;
      gv?: (d: ReleaseDraft) => GateVerdictSummary;
      draft?: (d: ReleaseDraft) => Promise<ReleaseDraft | null>;
      upload?: readonly string[];
      reason: string;
    }> = [
      {
        name: "fail",
        gv: () =>
          gateVerdict({
            verdict: "fail",
            failures: 1,
            first_failed: "G3",
            tree: null,
            files_sha256: null,
          }),
        reason: "gate_not_pass",
      },
      {
        name: "error",
        gv: () =>
          gateVerdict({
            verdict: "error",
            reason: "timed_out",
            tree: null,
            files_sha256: null,
            changed: null,
            gate_ms: null,
          }),
        reason: "gate_not_pass",
      },
      { name: "no verdict", reason: "no_gate_verdict" },
      {
        name: "no draft",
        gv: (d) => gateVerdict({ files_sha256: d.files_sha256 }),
        draft: async () => null,
        reason: "no_draft",
      },
      {
        name: "another tree",
        gv: (d) => gateVerdict({ files_sha256: d.files_sha256, tree: "e5".repeat(20) }),
        reason: "tree_mismatch",
      },
      {
        name: "verdict digest differs",
        gv: () => gateVerdict({ files_sha256: "9".repeat(64) }),
        reason: "files_mismatch",
      },
      {
        name: "draft digest is not its files'",
        gv: (d) => gateVerdict({ files_sha256: d.files_sha256 }),
        draft: async (d) => ({ ...d, files: { ...d.files, [THEME]: "7".repeat(64) } }),
        reason: "files_mismatch",
      },
      {
        name: "an object was not stored",
        gv: (d) => gateVerdict({ files_sha256: d.files_sha256 }),
        upload: [Q, MANIFEST, QUALITY, FEED],
        reason: "objects_missing",
      },
    ];
    for (const c of cases) {
      const bucket = fakeBucket();
      const store = memoryStore(gatedRecord());
      await uploadAll(store, bucket, "gate-sd-1", c.upload ?? Object.keys(BYTES));
      const base = await draftOf();
      const draft = c.draft ? await c.draft(base) : base;
      if (draft !== null)
        expect(await recordReleaseDraft(store, "gate-sd-1", draft)).toEqual({ ok: true });
      await store.put({ ...store.peek()!, summary: summaryOf(c.gv?.(base)) });
      const r = await finalize(store, bucket);
      expect(r, c.name).toMatchObject({ state: "skipped", reason: c.reason });
      expect(
        bucket.puts.some((k) => k.startsWith("releases/")),
        c.name,
      ).toBe(false);
      expect(
        (await pipelineStatus({ container: { running: false }, store })).release,
      ).toMatchObject({
        state: "skipped",
        reason: c.reason,
        key: null,
      });
    }
  });

  it("a run without gate has no release; a second write to the same key is `exists`, never an overwrite", async () => {
    const plain = memoryStore(gatedRecord({ gate: undefined }));
    expect(await finalize(plain, fakeBucket())).toBeNull();
    expect(releaseStatus(plain.peek())).toBeNull();
    const bucket = fakeBucket();
    const store = memoryStore(gatedRecord());
    await uploadAll(store, bucket);
    const draft = await draftOf();
    await recordReleaseDraft(store, "gate-sd-1", draft);
    await store.put({
      ...store.peek()!,
      summary: summaryOf(gateVerdict({ files_sha256: draft.files_sha256 })),
    });
    const { key } = await releaseIdentity("shadow-0", "gate-sd-1", gatedRecord().startedAt);
    await bucket.put(key, "{}\n", {});
    expect(await finalize(store, bucket)).toMatchObject({ state: "exists", key });
    expect(bucket.text(key)).toBe("{}\n");
  });

  it("the manifest waits for object writes still in flight (objects before the manifest)", async () => {
    let release!: () => void;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    const order: string[] = [];
    const bucket = fakeBucket();
    const slow: ShadowBucket = {
      ...bucket,
      put: async (key, value, options) => {
        if (key.startsWith("objects/") && key.endsWith((await sha256Hex(BYTES[FEED]!)).slice(-8)))
          await gate;
        order.push(key.split("/")[0]!);
        return bucket.put(key, value, options);
      },
    };
    const store = memoryStore(gatedRecord());
    const inflight = new InflightOutputs();
    await uploadAll(store, slow, "gate-sd-1", [Q, MANIFEST, QUALITY, THEME]);
    const pending = inflight.track(
      recordReleaseObject(
        { store, bucket: slow },
        "gate-sd-1",
        await sha256Hex(BYTES[FEED]!),
        BYTES[FEED]!,
      ),
    );
    const draft = await draftOf();
    await recordReleaseDraft(store, "gate-sd-1", draft);
    await store.put({
      ...store.peek()!,
      summary: summaryOf(gateVerdict({ files_sha256: draft.files_sha256 })),
    });
    const done = finalizeShadowRelease(
      { store, bucket: slow, inflight, now: () => 0 },
      "gate-sd-1",
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(order.includes("releases")).toBe(false);
    release();
    await pending;
    expect(await done).toMatchObject({ state: "written" });
    expect(order.at(-1)).toBe("releases");
  });

  it("buildShadowReleaseManifest needs every file's stored object", async () => {
    const draft = await draftOf();
    const objects = await Promise.all(
      Object.keys(BYTES).map(async (p) => ({
        sha256: await sha256Hex(BYTES[p]!),
        bytes: BYTES[p]!.byteLength,
        git_blob: await gitBlobSha(BYTES[p]!),
        stored: p !== THEME,
      })),
    );
    expect(
      buildShadowReleaseManifest({
        runId: "r",
        versionId: "v-20261223T100000Z-abcdef",
        draft,
        objects,
        createdAt: 0,
      }),
    ).toBeNull();
  });
});

describe("#889: the gate verdict's phase numbers", () => {
  it("parse strictly: bounded integers or null; a verdict has all five; an error what it reached", () => {
    const ok = gateVerdict();
    expect(parseGateVerdictSummary(ok)).toEqual(ok);
    const err = gateVerdict({
      verdict: "error",
      reason: "fetch_failed",
      tree: null,
      files_sha256: null,
      changed: null,
      tarball_bytes: null,
      unpacked_bytes: null,
      fetch_ms: null,
      restore_ms: null,
      gate_ms: null,
    });
    expect(parseGateVerdictSummary(err)).toEqual(err);
    for (const bad of [
      { ...ok, tarball_bytes: -1 },
      { ...ok, unpacked_bytes: 1.5 },
      { ...ok, fetch_ms: "1" },
      { ...ok, restore_ms: 10 * 60 * 60 * 1000 },
      { ...ok, tarball_bytes: 5 * 1024 * 1024 * 1024 },
      { ...ok, gate_ms: null },
      { ...ok, extra_ms: 1 },
    ]) {
      expect(parseGateVerdictSummary(bad), JSON.stringify(bad)).toBeNull();
    }
    const { gate_ms: _, ...missing } = ok;
    expect(parseGateVerdictSummary(missing)).toBeNull();
  });

  it("the largest gate_verdict stays under 1 KiB and the largest summary under the body cap", () => {
    const max = gateVerdict({
      verdict: "fail",
      failures: 1_000_000,
      attributed: 1_000_000,
      first_failed: "input",
      tree: "f".repeat(40),
      files_sha256: "f".repeat(64),
      ms: 10_800_000,
      tarball_bytes: 4 * 1024 * 1024 * 1024,
      unpacked_bytes: 4 * 1024 * 1024 * 1024,
      fetch_ms: 10_800_000,
      restore_ms: 10_800_000,
      gate_ms: 10_800_000,
    });
    expect(parseGateVerdictSummary(max)).toEqual(max);
    expect(new TextEncoder().encode(JSON.stringify(max)).byteLength).toBeLessThanOrEqual(1024);
    const summary = {
      ...summaryOf(max),
      status: "degraded_classification",
      nodes: 1_000_000,
      edges: 1_000_000,
      duration: 10_800_000,
      restore: 1_800_000,
      embedding_drift: {
        vectors: 1_000_000,
        recomputed: 1_000_000,
        max_abs_diff: 0.123456789012345,
        min_cosine: -0.123456789012345,
        gate_papers: 1_000_000,
        gate_changed: 1_000_000,
        warn: false,
        ms: 10_800_000,
      },
      batch_sensitivity: {
        batches: 1_000_000,
        multi: 1_000_000,
        max_abs_diff: 0.123456789012345,
        min_cosine: -0.123456789012345,
        gate_changed: 1_000_000,
        ms: 10_800_000,
      },
    };
    expect(parseRunSummary(summary)).not.toBeNull();
    expect(new TextEncoder().encode(JSON.stringify(summary)).byteLength).toBeLessThan(
      MAX_SUMMARY_BYTES,
    );
  });
});

describe("#947 (D-57-28): a theme build's release only from an x64-vnni Container", () => {
  async function passingRun(over: Partial<PipelineRunRecord>) {
    const bucket = fakeBucket();
    const store = memoryStore(gatedRecord(over));
    await uploadAll(store, bucket);
    const draft = await draftOf();
    expect(await recordReleaseDraft(store, "gate-sd-1", draft)).toEqual({ ok: true });
    await store.put({
      ...store.peek()!,
      summary: summaryOf(gateVerdict({ files_sha256: draft.files_sha256 })),
    });
    return { bucket, store };
  }
  const manifests = (bucket: ReturnType<typeof fakeBucket>) =>
    bucket.puts.filter((k) => k.startsWith("releases/"));

  it("x64-vnni: written, and the manifest carries the record's class (both validators accept it)", async () => {
    const { bucket, store } = await passingRun({ int8Kernel: "x64-vnni" });
    const r = await finalize(store, bucket);
    expect(r).toMatchObject({ state: "written" });
    const text = bucket.text(r!.key!)!;
    expect(JSON.parse(text).int8_kernel).toBe("x64-vnni");
    expect((await pipelineManifest()).parseManifest(text)).toMatchObject({ ok: true });
  });

  it("x64-maddubs, unknown and no report: skipped with the reason, no manifest, /status says why", async () => {
    for (const [over, reason] of [
      [{ int8Kernel: "x64-maddubs" }, "int8_kernel_not_vnni"],
      [{ int8Kernel: "unknown" }, "int8_kernel_unknown"],
      [{ int8Kernel: undefined }, "int8_kernel_unrecorded"],
    ] as const) {
      const { bucket, store } = await passingRun(over);
      const r = await finalize(store, bucket);
      expect(r, reason).toMatchObject({ state: "skipped", reason });
      expect(manifests(bucket), reason).toEqual([]);
      const st = await pipelineStatus({ container: { running: false }, store });
      expect(st.release, reason).toMatchObject({ state: "skipped", reason, key: null });
    }
  });

  it("the class comes from the record, never the draft or the verdict: a draft claiming x64-vnni changes nothing", async () => {
    const { bucket, store } = await passingRun({ int8Kernel: "x64-maddubs" });
    const rec = store.peek()!;
    await store.put({
      ...rec,
      release: {
        ...rec.release!,
        draft: { ...rec.release!.draft!, int8_kernel: "x64-vnni" } as never,
      },
    });
    expect(await finalize(store, bucket)).toMatchObject({
      state: "skipped",
      reason: "int8_kernel_not_vnni",
    });
    expect(manifests(bucket)).toEqual([]);
  });

  it("the gated tree's own commands cannot supply the class: after the gate-phase lock a report is refused and the release is skipped", async () => {
    const bucket = fakeBucket();
    const store = memoryStore(gatedRecord({ int8Kernel: undefined }));
    // the wrapper's report never arrived; the gate phase starts
    expect((await recordGatePhase(store, "gate-sd-1", () => 5)).ok).toBe(true);
    // code in T posts the report itself
    expect(await recordRunKernel(store, "gate-sd-1", "x64-vnni", () => 6)).toEqual({
      ok: false,
      error: "gate_phase_started",
    });
    await uploadAll(store, bucket);
    const draft = await draftOf();
    expect(await recordReleaseDraft(store, "gate-sd-1", draft)).toEqual({ ok: true });
    await store.put({
      ...store.peek()!,
      summary: summaryOf(gateVerdict({ files_sha256: draft.files_sha256 })),
    });
    expect(await finalize(store, bucket)).toMatchObject({
      state: "skipped",
      reason: "int8_kernel_unrecorded",
    });
    expect(manifests(bucket)).toEqual([]);
  });

  it("#1015 1: the verdict comes first — a failing gate says gate_not_pass, whatever the kernel", async () => {
    // Before #1015 the kernel refusal came first, so a build whose gate FAILED on a
    // non-vnni (or unreported) Container read as a kernel problem: the gate's own
    // verdict is the primary reason, the kernel refusal is for a passing build.
    for (const over of [
      { int8Kernel: "x64-maddubs" },
      { int8Kernel: "unknown" },
      { int8Kernel: undefined },
    ] as Partial<PipelineRunRecord>[]) {
      const bucket = fakeBucket();
      const store = memoryStore(gatedRecord(over));
      await store.put({ ...store.peek()!, summary: summaryOf(gateVerdict({ verdict: "fail" })) });
      expect(await finalize(store, bucket), String(over.int8Kernel)).toMatchObject({
        state: "skipped",
        reason: "gate_not_pass",
      });
      expect(manifests(bucket), String(over.int8Kernel)).toEqual([]);
    }
  });
});
