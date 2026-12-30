// #892 (follow-ups of the #890 / PR #891 review, design 57 §12 PR8d):
//  - recordReleaseObject awaits nothing but storage between its read and its
//    write of the run record: a Durable Object's input gate stays closed only
//    across storage calls, so a WebCrypto await in between lets a second
//    upload of the same run read the same record, and the later put() drops
//    the earlier entry (the manifest then fails with objects_missing);
//  - the shadow manifest is an observation: never registered with the
//    Publisher DO, and its `data_commit` (= T) is not the commit holding the
//    bytes (the verdict's tree is T plus the candidate; they are bound by
//    `files_sha256` and the verdict's `tree`);
//  - the pipeline Worker's import graph (every file under src/pipeline/,
//    followed transitively) reaches nothing of the Publisher, GitHub or the
//    pointer.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SERVED_REPO_PREFIX } from "@paperpilot/core/served-paths";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PipelineRunRecord } from "../../src/pipeline/container-run.js";
import { type ShadowBucket, sha256Hex } from "../../src/pipeline/run-output.js";
import {
  buildShadowReleaseManifest,
  type ReleaseDraft,
  recordReleaseObject,
  releaseFilesDigest,
} from "../../src/pipeline/run-release.js";
import { parseJsonc } from "../helpers/jsonc.js";

const here = dirname(fileURLToPath(import.meta.url));
const apiRoot = resolve(here, "../..");
const enc = (s: string) => new TextEncoder().encode(s);
const TIP = "a1".repeat(20);
const START_TREE = "b2".repeat(20);
const GATED_TREE = "c3".repeat(20);
// Built from the core prefix: this file reads no published data.
const THEME = `${SERVED_REPO_PREFIX}themes/speculative-decoding/lineage.json`;
const FEED = `${SERVED_REPO_PREFIX}themes/speculative-decoding/feed.xml`;
const BYTES: Record<string, Uint8Array> = {
  [THEME]: enc('{"nodes":[],"edges":[]}\n'),
  [FEED]: enc("<feed/>\n"),
};

const gatedRecord = (): PipelineRunRecord => ({
  runId: "gate-sd-1",
  lane: "background",
  startedAt: Date.parse("2026-12-23T10:00:00Z"),
  slot: "shadow-0",
  gate: { tip: TIP, tree: START_TREE },
});

function memoryStore(initial: PipelineRunRecord | null, trace?: string[]) {
  let record = initial;
  return {
    get: async () => {
      trace?.push("get");
      return record === null ? null : structuredClone(record);
    },
    put: async (r: PipelineRunRecord) => {
      trace?.push("put");
      record = structuredClone(r);
    },
    peek: () => record,
  };
}

const bucket: ShadowBucket = {
  put: async () => ({}),
  list: async () => ({ objects: [] }),
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("#892: recordReleaseObject has no non-storage await between read and write", () => {
  it("git_blob (WebCrypto) is computed before store.get(), never between get() and put()", async () => {
    const trace: string[] = [];
    const store = memoryStore(gatedRecord(), trace);
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, "digest").mockImplementation(async (alg, data) => {
      trace.push(`digest:${typeof alg === "string" ? alg : (alg as { name: string }).name}`);
      return digest(alg, data);
    });
    const b = BYTES[THEME]!;
    const r = await recordReleaseObject({ store, bucket }, "gate-sd-1", await sha256Hex(b), b);
    expect(r.ok).toBe(true);
    // the first read is followed directly by its write (the reservation)
    const first = trace.indexOf("get");
    expect(trace.slice(0, first)).toContain("digest:SHA-1");
    expect(trace[first + 1]).toBe("put");
  });

  it("a second upload that runs during the git_blob await keeps both entries", async () => {
    // Model the input gate opening at the WebCrypto await: the whole upload
    // of another file of the same run happens there. Before #892 the first
    // upload had already read the record and its put() dropped the second.
    const store = memoryStore(gatedRecord());
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    const other = BYTES[FEED]!;
    const otherSha = await sha256Hex(other);
    let injected = false;
    vi.spyOn(crypto.subtle, "digest").mockImplementation(async (alg, data) => {
      if (!injected && alg === "SHA-1") {
        injected = true;
        const r = await recordReleaseObject({ store, bucket }, "gate-sd-1", otherSha, other);
        expect(r.ok).toBe(true);
      }
      return digest(alg, data);
    });
    const b = BYTES[THEME]!;
    const sha = await sha256Hex(b);
    expect((await recordReleaseObject({ store, bucket }, "gate-sd-1", sha, b)).ok).toBe(true);
    expect(injected).toBe(true);
    const objects = store.peek()?.release?.objects ?? [];
    expect(objects.map((o) => o.sha256).sort()).toEqual([sha, otherSha].sort());
    expect(objects.every((o) => o.stored)).toBe(true);
  });
});

describe("#892: the shadow manifest is an observation, not a commit of its bytes", () => {
  it("data_commit = base_tip = T while the bytes are the verdict's tree; nothing names a commit of them", async () => {
    const files: Record<string, string> = {};
    for (const [p, b] of Object.entries(BYTES)) files[p] = await sha256Hex(b);
    const draft: ReleaseDraft = {
      schema: "pipeline-release-draft-v1",
      tip: TIP,
      tree: GATED_TREE,
      files_sha256: await releaseFilesDigest(files),
      files,
      inputs: {},
      as_of: "2026-12-23T01:02:03Z",
      as_of_inputs: { event_time: "2026-12-23T01:02:03Z", tip_as_of: null },
      removed: [],
    };
    const objects = await Promise.all(
      Object.values(BYTES).map(async (b) => ({
        sha256: await sha256Hex(b),
        bytes: b.byteLength,
        git_blob: "0".repeat(40),
        stored: true,
      })),
    );
    const m = buildShadowReleaseManifest({
      runId: "gate-sd-1",
      versionId: "v-20261223T100000Z-abcdef",
      draft,
      objects,
      createdAt: Date.parse("2026-12-23T10:06:00Z"),
    });
    expect(m).not.toBeNull();
    // T is where the gate ran, not where these bytes live (the gated tree
    // differs from T's tree whenever the run changed a theme)
    expect(m!.data_commit).toBe(TIP);
    expect(m!.base_tip).toBe(TIP);
    expect(draft.tree).not.toBe(START_TREE);
    // no commit of its own, no pointer epoch, no parent: nothing to register
    expect(m!.publisher_commit).toBeNull();
    expect(m!.build_epoch).toBe(0);
    expect(m!.parent_version_id).toBeNull();
    expect(m!.channel).toBe("shadow");
    // the bytes are bound only by their hashes
    expect(
      Object.keys(m!)
        .filter((k) => /commit/.test(k))
        .sort(),
    ).toEqual(["data_commit", "publisher_commit"]);
    expect(m!.files[THEME]!.sha256).toBe(files[THEME]);
  });

  it("the pipeline Worker has no binding that could register it (only its own DO, the Pacer, the shadow bucket)", () => {
    const pipe = parseJsonc(
      readFileSync(join(apiRoot, "wrangler.pipeline.jsonc"), "utf8"),
    ) as Record<string, unknown>;
    const dos = (pipe.durable_objects as { bindings: Array<Record<string, string>> }).bindings;
    expect(dos.map((d) => `${d.name}:${d.class_name}`).sort()).toEqual([
      "PACER:Pacer",
      "PIPELINE:PipelineContainer",
    ]);
    for (const k of ["services", "kv_namespaces", "queues", "d1_databases", "workflows"])
      expect(pipe[k], k).toBeUndefined();
    expect(JSON.stringify(pipe)).not.toMatch(/publisher|PUBLISHER/i);
  });
});

// --------------------------------------------------- transitive import graph

const SPEC_RE = /(?:\bfrom\s*|\bimport\s*\(\s*|^\s*import\s+)"([^"]+)"/gm;
const TYPE_ONLY_RE = /^\s*(?:import|export)\s+type\b/;

function listTs(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? listTs(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : [],
  );
}

function resolveRelative(from: string, spec: string): string {
  const base = resolve(dirname(from), spec);
  for (const c of [base.replace(/\.js$/, ".ts"), `${base}.ts`, join(base, "index.ts"), base])
    if (existsSync(c) && c.endsWith(".ts")) return c;
  throw new Error(`${relative(apiRoot, from)}: cannot resolve ${spec}`);
}

/** Every file reachable from src/pipeline/**, with whether a runtime
 * (non type-only) import reaches it, and every bare specifier seen. */
function importGraph() {
  const roots = listTs(join(apiRoot, "src/pipeline"));
  const runtime = new Set<string>(roots);
  const seen = new Set<string>();
  const bare = new Map<string, string>();
  const edges: Array<[string, string]> = [];
  const queue: Array<[string, boolean]> = roots.map((f) => [f, true]);
  while (queue.length > 0) {
    const [file, isRuntime] = queue.shift()!;
    const key = `${file}|${isRuntime}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (isRuntime) runtime.add(file);
    const src = readFileSync(file, "utf8");
    // one statement per match: look back to its line start for `import type`
    for (const m of src.matchAll(SPEC_RE)) {
      const spec = m[1]!;
      const stmtStart = src.lastIndexOf(";", m.index) + 1;
      const typeOnly = TYPE_ONLY_RE.test(
        src.slice(stmtStart, m.index).replace(/^\s*\/\/.*$/gm, ""),
      );
      if (!spec.startsWith(".")) {
        bare.set(spec, relative(apiRoot, file));
        continue;
      }
      const to = resolveRelative(file, spec);
      edges.push([file, to]);
      queue.push([to, isRuntime && !typeOnly]);
    }
  }
  const files = new Set(edges.map(([, t]) => t).concat(roots));
  return { files, runtime, bare, edges };
}

describe("#892: the pipeline Worker's import graph, transitively", () => {
  it("reaches no Publisher / GitHub / pointer module from any file under src/pipeline/", () => {
    const { files, runtime, bare, edges } = importGraph();
    const rel = (f: string) => relative(apiRoot, f);
    // the walk really followed something beyond src/pipeline/
    expect([...files].some((f) => rel(f).startsWith("src/egress/"))).toBe(true);
    for (const f of files) {
      expect(rel(f), `${rel(f)} is reachable`).not.toMatch(
        /^src\/(publisher|pages-function|watchdog)\/|github|pointer/i,
      );
    }
    for (const [from, to] of edges)
      expect(rel(to), `${rel(from)} → ${rel(to)}`).not.toMatch(/publisher|github/i);
    // code that can run (not only types) never names the Publisher or a ref
    // write; GitHub's host is named only by the egress policy (GET-only,
    // collect's star counts and the gate's tarball), never under src/pipeline/
    for (const f of runtime) {
      const src = readFileSync(f, "utf8");
      expect(src, rel(f)).not.toMatch(/refs\/heads|\/git\/refs|PUBLISHER/);
      if (rel(f).startsWith("src/pipeline/")) expect(src, rel(f)).not.toMatch(/api\.github\.com/);
    }
    // bare specifiers: only the Workers runtime and core's served paths / site /
    // run-timing (#570: pure name lists and number parsers, no imports) / slug
    // (#1108: the theme name's pattern, pure as well)
    for (const [spec, from] of bare)
      expect(
        /^(cloudflare:workers|node:[a-z_/]+|@paperpilot\/core\/(?:served-paths|site|run-timing|slug)|@cloudflare\/containers)$/.test(
          spec,
        ),
        `${from} imports ${spec}`,
      ).toBe(true);
  });
});
