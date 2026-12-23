/**
 * #870 (owner decision ★A, design 56 §6.2.1): the topic gate embeds ONE
 * text per model batch, so a text's vector no longer depends on which other
 * texts were embedded with it (the q8 model's batch effect, #864). The
 * embedding disk cache moved to a new namespace so vectors computed in
 * batches of 16 are never reused, and frozen pre-#870 snapshot vectors are
 * accepted but ignored (recomputed one at a time).
 *
 * The fake model below behaves like the q8 one: every vector of a call
 * moves with the texts the call holds. Before #870 these tests fail.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  readFrozenEmbeddings,
  SNAPSHOT_EMBEDDINGS_FILE,
} from "../../../src/lineage/shared/offlineReplay.js";
import {
  driftAfterReplay,
  EmbeddingTraceRecorder,
  readEmbeddingTrace,
} from "../../../src/lineage/theme/embeddingDrift.js";
import type { ThemePaper } from "../../../src/lineage/theme/openalexWork.js";
import {
  buildTopicRelevance,
  CachedTopicEmbedder,
  createTransformersEmbedder,
  embeddingCachePath,
  TOPIC_EMBEDDING_BATCH_SIZE,
  TOPIC_EMBEDDING_CACHE_NAMESPACE,
  TOPIC_EMBEDDING_MODEL,
  type TopicEmbedder,
} from "../../../src/lineage/theme/topicEmbedding.js";
import { setTopicGateDecisionObserver, TopicScope } from "../../../src/lineage/theme/topicScope.js";

const DIMS = 8;
function base(t: string): number[] {
  const h = createHash("sha256").update(t).digest();
  return [
    (t.match(/\b(?:graph|graphs|node|nodes|gnn|convolutional|message)\b/gi) ?? []).length,
    (t.match(/\b(?:image|vision|pixel|residual)\b/gi) ?? []).length,
    ...Array.from({ length: DIMS - 2 }, (_, i) => (h[i] as number) / 255),
  ];
}
const unit = (v: number[]) => {
  const n = Math.sqrt(v.reduce((a, b) => a + b * b, 0));
  return v.map((x) => x / n);
};

/** A batch-sensitive feature extractor (like q8): each vector of a call is
 * shifted by an amount derived from ALL the texts of that call. */
function batchyModule(seen: number[][] = []) {
  return async () => ({
    env: { cacheDir: null },
    pipeline: async () => async (texts: string[]) => {
      seen.push([texts.length]);
      const h = createHash("sha256").update(texts.join("\u0001")).digest();
      const shift = ((h[0] as number) / 255) * 0.05;
      return {
        tolist: () => texts.map((t) => unit(base(t).map((x, k) => (k === 3 ? x + shift : x)))),
      };
    },
  });
}
const liveEmbedder = (seen?: number[][]): TopicEmbedder =>
  createTransformersEmbedder({ worker: false, importModule: batchyModule(seen) });

function paper(pid: string, title: string, abstract: string): ThemePaper {
  return {
    paperId: pid,
    title,
    year: 2019,
    venue: "NeurIPS",
    citationCount: 10,
    abstract,
    authors: [],
    externalIds: {},
  };
}
const SEED = paper("seed", "Graph Neural Networks", "Message passing over graph nodes.");
const POOL = [
  paper("gcn", "Graph Convolutional Networks", "Semi-supervised node classification on graphs."),
  paper("gat", "Graph Attention Networks", "Attention over the nodes of a graph."),
  paper("walk", "DeepWalk", "Online learning of social representations."),
  paper("resnet", "Deep Residual Learning", "Image recognition with residual nets."),
  paper("vit", "An Image is Worth 16x16 Words", "Vision transformer on image pixel patches."),
  paper("gnn-lang", "GNN for language", "Graph models of sentence structure."),
];
const scope = () =>
  new TopicScope("Graph Neural Network", ["GNN"], {}, ["graph convolutional network"]);

async function zScores(embedder: TopicEmbedder, pool = POOL): Promise<Record<string, number>> {
  const rel = await buildTopicRelevance({ scope: scope(), seeds: [SEED], pool, embedder });
  return Object.fromEntries(
    [SEED, ...POOL].map((p) => [p.paperId, rel.z(p.paperId) as number] as const),
  );
}

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "embedding-batch-870-"));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  setTopicGateDecisionObserver(null);
});

describe("#870: one text per model batch", () => {
  it("the live embedder sends the model exactly one text per call", async () => {
    expect(TOPIC_EMBEDDING_BATCH_SIZE).toBe(1);
    const seen: number[][] = [];
    await liveEmbedder(seen).embed(Array.from({ length: 37 }, (_, i) => `t${i}`));
    expect(seen).toHaveLength(37);
    expect(seen.every(([n]) => n === 1)).toBe(true);
  });

  it("a text's vector is identical alone, with any neighbours and in any order", async () => {
    const text = "Graph Convolutional Networks. Semi-supervised node classification.";
    const [alone] = await liveEmbedder().embed([text]);
    const others = Array.from({ length: 20 }, (_, i) => `neighbour ${i} image pixel`);
    const withNeighbours = await liveEmbedder().embed([...others.slice(0, 7), text, ...others]);
    const reversed = await liveEmbedder().embed([...others].reverse().concat(text));
    expect(withNeighbours[7]).toEqual(alone);
    expect(reversed.at(-1)).toEqual(alone);
  });

  it("the gate's z-scores do not depend on the disk cache's state (cold vs partly warm)", async () => {
    const cold = await zScores(new CachedTopicEmbedder(liveEmbedder(), null));
    const dir = join(tmp, "emb");
    // Warm the cache with a subset embedded in a different grouping.
    await new CachedTopicEmbedder(liveEmbedder(), dir).embed(
      [POOL[3] as ThemePaper, POOL[0] as ThemePaper, SEED].map((p) => `${p.title}. ${p.abstract}`),
    );
    const warm = new CachedTopicEmbedder(liveEmbedder(), dir);
    expect(await zScores(warm)).toEqual(cold);
    expect(warm.hits).toBeGreaterThan(0);
  });

  it("batch_sensitivity is 0 for a batch-sensitive model (every run batch holds one text)", async () => {
    const recorder = new EmbeddingTraceRecorder(new CachedTopicEmbedder(liveEmbedder(), null));
    setTopicGateDecisionObserver(recorder.decision);
    const rel = await buildTopicRelevance({
      scope: scope(),
      seeds: [SEED],
      pool: POOL,
      embedder: recorder,
    });
    for (const p of POOL) scope().admits(p, 0, rel.z(p.paperId));
    const path = join(tmp, "trace.json");
    recorder.write(path);
    expect(readEmbeddingTrace(path).batch_size).toBe(1);
    const r = await driftAfterReplay(path, {
      modelCacheDir: tmp,
      embedder: liveEmbedder(),
      log: () => {},
    });
    expect(r.embeddingDrift).toMatchObject({ max_abs_diff: 0, gate_changed: 0 });
    expect(r.batchSensitivity).toMatchObject({
      multi: 0,
      max_abs_diff: 0,
      min_cosine: 1,
      gate_changed: 0,
    });
  });
});

describe("#870: the disk cache has a new namespace", () => {
  const { repo, revision } = TOPIC_EMBEDDING_MODEL;

  it("file names carry the namespace; a pre-#870 (batch-of-16) file is never read", async () => {
    expect(TOPIC_EMBEDDING_CACHE_NAMESPACE).toBe("b1");
    const path = embeddingCachePath("/c", repo, revision, "t");
    expect(path).toMatch(/^\/c\/emb_Xenova-bge-small-en-v1\.5_ea104dacec62_b1_[0-9a-f]{64}\.json$/);
    // The pre-#870 name and key: sha256(model \0 revision \0 text).
    const legacyKey = createHash("sha256").update(`${repo}\u0000${revision}\u0000t`).digest("hex");
    const legacyName = `emb_Xenova-bge-small-en-v1.5_ea104dacec62_${legacyKey}.json`;
    expect(path.endsWith(legacyName)).toBe(false);
    const dir = join(tmp, "emb");
    mkdirSync(dir, { recursive: true });
    const stale = Array.from({ length: DIMS }, () => 0.5);
    writeFileSync(join(dir, legacyName), JSON.stringify({ model: repo, revision, vector: stale }));
    const cached = new CachedTopicEmbedder(liveEmbedder(), dir);
    const [v] = await cached.embed(["t"]);
    expect(v).not.toEqual(stale);
    expect(cached.misses).toBe(1);
    expect(readdirSync(dir).sort()).toEqual(
      [legacyName, path.slice("/c/".length)].sort((a, b) => a.localeCompare(b)),
    );
  });

  it("a file in the new name without the namespace field is not trusted", async () => {
    const dir = join(tmp, "emb");
    mkdirSync(dir, { recursive: true });
    const stale = Array.from({ length: DIMS }, () => 0.5);
    writeFileSync(
      embeddingCachePath(dir, repo, revision, "t"),
      JSON.stringify({ model: repo, revision, vector: stale }),
    );
    const [v] = await new CachedTopicEmbedder(liveEmbedder(), dir).embed(["t"]);
    expect(v).not.toEqual(stale);
  });

  it("an old snapshot's frozen vectors are accepted but ignored (recomputed), new ones restored", () => {
    const snap = join(tmp, "snap");
    mkdirSync(snap, { recursive: true });
    const vec = Array.from({ length: 384 }, (_, i) => (i % 7) * 0.01);
    const legacyKey = createHash("sha256").update(`${repo}\u0000${revision}\u0000a`).digest("hex");
    const legacyName = `emb_Xenova-bge-small-en-v1.5_ea104dacec62_${legacyKey}.json`;
    const current = embeddingCachePath("", repo, revision, "b").replace(/^\//, "");
    writeFileSync(
      join(snap, SNAPSHOT_EMBEDDINGS_FILE),
      JSON.stringify({
        [legacyName]: { model: repo, revision, vector: vec },
        [current]: { model: repo, revision, namespace: "b1", vector: vec },
      }),
    );
    const stats = { legacy: 0 };
    const frozen = readFrozenEmbeddings(snap, stats);
    expect([...frozen.keys()]).toEqual([current]);
    expect(stats.legacy).toBe(1);
    // A malformed legacy entry still refuses the snapshot.
    writeFileSync(
      join(snap, SNAPSHOT_EMBEDDINGS_FILE),
      JSON.stringify({ [legacyName]: { model: repo, revision, vector: [1, 2] } }),
    );
    expect(() => readFrozenEmbeddings(snap)).toThrow(/usable vector/);
  });
});
