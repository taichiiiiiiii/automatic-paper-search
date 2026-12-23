/**
 * #864 (design 56 §6.2, follow-up to #860): the q8 topic-embedding model's
 * numbers depend on which texts share a model batch. The replay trace now
 * records the run's `embed` calls, the drift recompute rebuilds exactly the
 * model batches the (empty-cache) capture ran, so `embedding_drift` is the
 * CPU difference only, and the batch effect is reported on its own
 * (`batch_sensitivity`: the same texts one per batch). Report only: a
 * normal build embeds and judges exactly as before.
 *
 * #870: the live embedder now runs one text per batch
 * (TOPIC_EMBEDDING_BATCH_SIZE = 1), so a live trace's batches are single
 * texts and its batch_sensitivity is 0 (embeddingBatch870.test.ts). The
 * batch effect below is modelled with {@link PRE_870_BATCH} = 16, the batch
 * size before #870, to keep proving the tools still see one.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildRunSummary,
  RUN_BATCH_SENSITIVITY_LINE_PREFIX,
} from "../../../src/lineage/theme/containerRunCli.js";
import {
  computeBatchSensitivity,
  driftAfterReplay,
  EMBEDDING_TRACE_SCHEMA,
  EmbeddingDriftError,
  type EmbeddingTrace,
  EmbeddingTraceRecorder,
  loggableError,
  measureEmbeddingDrift,
  readEmbeddingTrace,
  runBatches,
} from "../../../src/lineage/theme/embeddingDrift.js";
import type { ThemePaper } from "../../../src/lineage/theme/openalexWork.js";
import {
  buildTopicRelevance,
  CachedTopicEmbedder,
  createTransformersEmbedder,
  TOPIC_EMBEDDING_BATCH_SIZE,
  type TopicEmbedder,
} from "../../../src/lineage/theme/topicEmbedding.js";
import {
  profileOutcome,
  setTopicGateDecisionObserver,
  TopicScope,
} from "../../../src/lineage/theme/topicScope.js";

const scope = () =>
  new TopicScope("Graph Neural Network", ["GNN"], {}, ["graph convolutional network"]);

function base(t: string): number[] {
  const h = createHash("sha256").update(t).digest();
  return [
    (t.match(/\b(?:graph|graphs|node|nodes|gnn|convolutional|message)\b/gi) ?? []).length,
    (t.match(/\b(?:image|vision|pixel|residual)\b/gi) ?? []).length,
    (t.match(/\b(?:language|sentence|translation)\b/gi) ?? []).length,
    ...[0, 1, 2, 3, 4].map((i) => (h[i] as number) / 255),
  ];
}
const unit = (v: number[]) => {
  const n = Math.sqrt(v.reduce((a, b) => a + b * b, 0));
  return v.map((x) => x / n);
};

/** Batch-independent: a text's vector never depends on its neighbours. */
class PlainModel implements TopicEmbedder {
  readonly model = "fake/bow";
  readonly revision = "rev0000000000001";
  readonly queryPrefix = "Q: ";
  calls: number[] = [];
  async embed(texts: readonly string[]): Promise<number[][]> {
    this.calls.push(texts.length);
    return texts.map((t) => unit(base(t)));
  }
}

/** The live model batch size before #870. */
const PRE_870_BATCH = 16;

/** Like the q8 model: it runs `batch` texts at a time and each vector moves
 * with what else is in its batch (a shift derived from the batch's texts).
 * The default is the live batch size (#870: 1, so no batch effect). */
class BatchyModel extends PlainModel {
  constructor(private readonly batch = TOPIC_EMBEDDING_BATCH_SIZE) {
    super();
  }
  override async embed(texts: readonly string[]): Promise<number[][]> {
    this.calls.push(texts.length);
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += this.batch) {
      const chunk = texts.slice(i, i + this.batch);
      const h = createHash("sha256").update(chunk.join("\u0001")).digest();
      const shift = ((h[0] as number) / 255) * 0.05;
      for (const t of chunk) out.push(unit(base(t).map((x, k) => (k === 4 ? x + shift : x))));
    }
    return out;
  }
}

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
  paper("mt", "Neural Machine Translation", "Sentence translation by a language model."),
  paper("vit", "An Image is Worth 16x16 Words", "Vision transformer on image pixel patches."),
  paper("gnn-lang", "GNN for language", "Graph models of sentence structure."),
];
const LATER = [
  paper("mpnn", "Message Passing Neural Networks", "Graph nodes exchange messages."),
  paper("sage", "GraphSAGE", "Inductive node embeddings on large graphs."),
];

/** The gate as the BFS runs it: the pool, then later candidates, verdicts. */
async function runGate(embedder: TopicEmbedder, observe?: EmbeddingTraceRecorder) {
  const prev = observe ? setTopicGateDecisionObserver(observe.decision) : null;
  try {
    const s = scope();
    const rel = await buildTopicRelevance({ scope: s, seeds: [SEED], pool: POOL, embedder });
    await rel.ensure([LATER[0] as ThemePaper]);
    await rel.ensure(LATER); // the scored one is skipped: only sage is embedded
    const out: [string, number | undefined, string | null][] = [];
    for (const p of POOL) out.push([p.paperId, rel.z(p.paperId), s.admits(p, 0, rel.z(p.paperId))]);
    for (const p of LATER)
      out.push([p.paperId, rel.z(p.paperId), s.admitsDescendant(p, rel.z(p.paperId))]);
    return out;
  } finally {
    if (observe) setTopicGateDecisionObserver(prev);
  }
}

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "embedding-batch-864-"));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  setTopicGateDecisionObserver(null);
});

describe("#864: the trace records the run's embed calls", () => {
  it("calls by text index, and the rebuilt model batches are exactly what the capture's model ran", async () => {
    const model = new BatchyModel();
    const recorder = new EmbeddingTraceRecorder(new CachedTopicEmbedder(model, null));
    await runGate(recorder);
    const trace = recorder.toJSON();
    expect(trace.schema).toBe(EMBEDDING_TRACE_SCHEMA);
    expect(trace.batch_size).toBe(TOPIC_EMBEDDING_BATCH_SIZE);
    // query + seed + 7 pool papers, then mpnn, then sage.
    expect(trace.calls).toEqual([[0, 1, 2, 3, 4, 5, 6, 7, 8], [9], [10]]);
    // #870: one text per model batch.
    expect(runBatches(trace)).toEqual(trace.calls.flat().map((i) => [i]));
    expect(runBatches({ ...trace, batch_size: PRE_870_BATCH })).toEqual(trace.calls);
    expect(model.calls).toEqual([9, 1, 1]);
  });

  it("a call with texts the disk cache already holds: the model sees only the new ones, and so do the rebuilt batches", async () => {
    const model = new BatchyModel();
    const recorder = new EmbeddingTraceRecorder(new CachedTopicEmbedder(model, join(tmp, "emb")));
    await recorder.embed(["a", "b"]);
    await recorder.embed(["b", "c", "c", "a", "d"]);
    const trace = recorder.toJSON();
    // Recorded as asked (indices, repeats kept) ...
    expect(trace.calls).toEqual([
      [0, 1],
      [1, 2, 2, 0, 3],
    ]);
    // ... and rebuilt as the empty-cache capture's model ran them.
    expect(model.calls).toEqual([2, 2]);
    expect(runBatches(trace)).toEqual([[0], [1], [2], [3]]);
    expect(runBatches({ ...trace, batch_size: PRE_870_BATCH })).toEqual([
      [0, 1],
      [2, 3],
    ]);
  });

  it("runBatches: duplicates once, earlier texts skipped, batch_size at a time", () => {
    const big = Array.from({ length: 37 }, (_, i) => i + 4);
    expect(
      runBatches({
        calls: [[0, 1, 2, 1], [2, 3], big, [0]],
        batch_size: 16,
      }),
    ).toEqual([[0, 1, 2], [3], big.slice(0, 16), big.slice(16, 32), big.slice(32)]);
    expect(runBatches({ calls: [[0, 1, 2]], batch_size: 1 })).toEqual([[0], [1], [2]]);
  });

  it("a trace without calls, with a bad batch size, or with a text no call embedded is refused", async () => {
    const recorder = new EmbeddingTraceRecorder(new CachedTopicEmbedder(new PlainModel(), null));
    await runGate(recorder);
    const good = recorder.toJSON();
    const path = join(tmp, "t.json");
    recorder.write(path);
    expect(readEmbeddingTrace(path)).toEqual(good);
    const { writeFileSync } = await import("node:fs");
    for (const bad of [
      { ...good, calls: undefined },
      { ...good, calls: [[]] },
      { ...good, calls: [[0, 999]] },
      { ...good, calls: good.calls.slice(0, 1) },
      { ...good, batch_size: 0 },
      { ...good, batch_size: 1.5 },
      // #895: a batch size other than TOPIC_EMBEDDING_BATCH_SIZE (pre-#870 16).
      { ...good, batch_size: PRE_870_BATCH },
      { ...good, batch_size: TOPIC_EMBEDDING_BATCH_SIZE + 1 },
      { ...good, schema: "paperpilot-embedding-trace-v1" },
    ]) {
      writeFileSync(path, JSON.stringify(bad));
      expect(() => readEmbeddingTrace(path), JSON.stringify(bad).slice(0, 80)).toThrow(
        /embedding trace/,
      );
    }
  });
});

describe("#864: embedding_drift is the CPU difference only", () => {
  it("the same batch-sensitive model on another machine: no drift, no flip (16-at-a-time over all texts would show one)", async () => {
    const recorder = new EmbeddingTraceRecorder(new CachedTopicEmbedder(new BatchyModel(), null));
    await runGate(recorder);
    const path = join(tmp, "trace.json");
    recorder.write(path);
    const drift = await measureEmbeddingDrift(path, {
      modelCacheDir: tmp,
      embedder: new BatchyModel(),
    });
    expect(drift).toMatchObject({ max_abs_diff: 0, min_cosine: 1, gate_changed: 0, warn: false });
    // The #860 recompute (every text in one 16-batch) mixes in the batch
    // effect: the same model, a different grouping, a nonzero "drift".
    const trace = readEmbeddingTrace(path);
    const grouped = await new BatchyModel(PRE_870_BATCH).embed(trace.texts);
    const diff = Math.max(
      ...grouped.flatMap((v, i) =>
        v.map((x, k) => Math.abs(Math.round(x * 1e4) / 1e4 - (trace.vectors[i]?.[k] as number))),
      ),
    );
    expect(diff).toBeGreaterThan(1e-3);
  });

  it("batch_sensitivity: the batch effect on this machine, apart from the drift", async () => {
    // #895 (#894 review): a pre-#870 trace (16 per batch) is refused — the
    // run that wrote it is not this code. Before, it was measured as if it
    // were (the batch effect itself stays covered by computeBatchSensitivity).
    const recorder = new EmbeddingTraceRecorder(
      new CachedTopicEmbedder(new BatchyModel(PRE_870_BATCH), null),
    );
    await runGate(recorder);
    const path = join(tmp, "trace.json");
    const { writeFileSync } = await import("node:fs");
    writeFileSync(path, JSON.stringify({ ...recorder.toJSON(), batch_size: PRE_870_BATCH }));
    const lines: string[] = [];
    const r = await driftAfterReplay(path, {
      modelCacheDir: tmp,
      embedder: new BatchyModel(PRE_870_BATCH),
      log: (l) => lines.push(l),
    });
    expect(r).toEqual({ embeddingDrift: null, batchSensitivity: null });
    expect(lines.some((l) => l.startsWith("embedding drift: not measured"))).toBe(true);
    // A batch-independent model: one text per batch changes nothing.
    recorder.write(path);
    const plain = new EmbeddingTraceRecorder(new CachedTopicEmbedder(new PlainModel(), null));
    await runGate(plain);
    plain.write(path);
    const p = await driftAfterReplay(path, {
      modelCacheDir: tmp,
      embedder: new PlainModel(),
      log: () => {},
    });
    expect(p.batchSensitivity).toMatchObject({ max_abs_diff: 0, min_cosine: 1, gate_changed: 0 });
  });

  it("computeBatchSensitivity counts a verdict that moves between the run's batches and one per batch", () => {
    // Query and seed on x; a pool of two, so z = +1 for the one nearer x.
    const batched = [
      [1, 0],
      [1, 0],
      [0, 1],
      [1, 0],
    ];
    const single = [
      [1, 0],
      [1, 0],
      [1, 0],
      [0, 1],
    ];
    const trace: EmbeddingTrace = {
      schema: EMBEDDING_TRACE_SCHEMA,
      model: "m",
      revision: "r",
      recomputed: 0,
      texts: ["q", "s", "a", "b"],
      vectors: batched,
      gates: [
        {
          query: 0,
          centroid: [1],
          pool: [
            { id: "a", t: 2 },
            { id: "b", t: 3 },
          ],
          later: [],
        },
      ],
      decisions: [
        { g: 0, id: "a", z: -1, breakpoints: [0], outcomes: [null, "in"] },
        { g: 0, id: "a", z: -1, breakpoints: [0], outcomes: [null, "in"] },
      ],
      calls: [[0, 1, 2], [3]],
      batch_size: 16,
    };
    expect(profileOutcome(trace.decisions[0] as never, -1)).toBeNull();
    const same = computeBatchSensitivity(trace, batched, batched);
    expect(same).toMatchObject({ max_abs_diff: 0, gate_changed: 0, batches: 2, multi: 1 });
    // a moves above b one per batch: its verdict flips (one (gate, paper) pair).
    const moved = computeBatchSensitivity(trace, batched, single, 12.4);
    expect(moved).toMatchObject({ max_abs_diff: 1, min_cosine: 0, gate_changed: 1, ms: 12 });
  });

  it("a one-per-batch pass that fails leaves the drift reported (sensitivity null)", async () => {
    const recorder = new EmbeddingTraceRecorder(new CachedTopicEmbedder(new PlainModel(), null));
    await runGate(recorder);
    const path = join(tmp, "trace.json");
    recorder.write(path);
    const model = new PlainModel();
    let n = 0;
    const batches = runBatches(recorder.toJSON()).length;
    model.embed = async (texts) => {
      n += 1;
      if (n > batches) throw new Error("onnxruntime failed on SECRET-ABSTRACT-TEXT");
      return texts.map((t) => unit(base(t)));
    };
    const lines: string[] = [];
    const r = await driftAfterReplay(path, {
      modelCacheDir: tmp,
      embedder: model,
      log: (l) => lines.push(l),
    });
    expect(r.embeddingDrift).toMatchObject({ max_abs_diff: 0 });
    expect(r.batchSensitivity).toBeNull();
    // #865 follow-up: a foreign error's message may quote a text; only its name is logged.
    expect(lines).toContain("batch sensitivity: not measured (Error)");
    expect(lines.join("\n")).not.toContain("SECRET-ABSTRACT-TEXT");
  });
});

describe("#865 follow-up: what a failed measurement may log", () => {
  it("logs this module's own fixed messages, and only the name of any other error", () => {
    expect(loggableError(new EmbeddingDriftError("embedding trace: bad texts"))).toBe(
      "embedding trace: bad texts",
    );
    expect(loggableError(new SyntaxError('Unexpected token in JSON: "SECRET-ABSTRACT"'))).toBe(
      "SyntaxError",
    );
    expect(loggableError(new TypeError("SECRET-ABSTRACT"))).toBe("TypeError");
    const odd = new Error("SECRET-ABSTRACT");
    odd.name = "SECRET ABSTRACT TEXT";
    expect(loggableError(odd)).toBe("Error");
    expect(loggableError("SECRET-ABSTRACT")).toBe("non-Error value");
  });
});

describe("#864: normal builds are unchanged", () => {
  it("the recorder only observes: z-scores and verdicts are byte-identical with and without it", async () => {
    const plain = await runGate(new CachedTopicEmbedder(new BatchyModel(), null));
    const recorder = new EmbeddingTraceRecorder(new CachedTopicEmbedder(new BatchyModel(), null));
    const traced = await runGate(recorder, recorder);
    expect(JSON.stringify(traced)).toBe(JSON.stringify(plain));
    expect(plain.some(([, , v]) => v !== null)).toBe(true);
    expect(plain.some(([, , v]) => v === null)).toBe(true);
  });

  it("#870: the live embedder runs one text per model batch (was 16)", async () => {
    expect(TOPIC_EMBEDDING_BATCH_SIZE).toBe(1);
    const seen: number[] = [];
    const embedder = createTransformersEmbedder({
      worker: false,
      importModule: async () => ({
        env: { cacheDir: null },
        pipeline: async () => async (texts: string[]) => {
          seen.push(texts.length);
          return { tolist: () => texts.map(() => [1, 0]) };
        },
      }),
    });
    await embedder.embed(Array.from({ length: 37 }, (_, i) => `t${i}`));
    expect(seen).toEqual(Array.from({ length: 37 }, () => 1));
  });

  it("only the theme CLI's offline-replay branch builds a recorder (never a normal build)", () => {
    const src = resolve(dirname(fileURLToPath(import.meta.url)), "../../../src");
    const hits: string[] = [];
    const walk = (d: string) => {
      for (const n of readdirSync(d)) {
        const f = join(d, n);
        if (statSync(f).isDirectory()) walk(f);
        else if (
          f.endsWith(".ts") &&
          readFileSync(f, "utf8").includes("new EmbeddingTraceRecorder(")
        )
          hits.push(f.slice(src.length + 1));
      }
    };
    walk(src);
    expect(hits).toEqual(["lineage/theme/cli.ts"]);
    const cli = readFileSync(join(src, "lineage/theme/cli.ts"), "utf8");
    const at = cli.indexOf("new EmbeddingTraceRecorder(");
    const guard = cli.lastIndexOf('session.mode === "replay"', at);
    expect(guard).toBeGreaterThan(0);
    expect(at - guard).toBeLessThan(600);
  });

  it("a networked build's summary has no batch_sensitivity key; a replay's has the block or null", () => {
    const b = { exitCode: 0, durationMs: 10, result: null };
    expect(buildRunSummary(b)).not.toHaveProperty("batch_sensitivity");
    expect(buildRunSummary({ ...b, batchSensitivity: null }).batch_sensitivity).toBeNull();
    const s = {
      batches: 12,
      multi: 9,
      max_abs_diff: 0.02,
      min_cosine: 0.996,
      gate_changed: 1,
      ms: 9,
    };
    expect(buildRunSummary({ ...b, batchSensitivity: s }).batch_sensitivity).toEqual(s);
    expect(RUN_BATCH_SENSITIVITY_LINE_PREFIX).toMatch(/^PAPERPILOT_RUN_/);
  });
});
