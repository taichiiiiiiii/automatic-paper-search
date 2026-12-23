/**
 * #860 (design 56 stage 2, follow-up to #857): the embedding-drift report of
 * an offline replay. The trace a replay records must let another machine
 * recompute exactly the z-scores the gate used and re-judge every decision;
 * the report is numbers only and never changes a verdict; nothing of it runs
 * in a normal build.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildRunSummary,
  childEnv,
  RUN_EMBEDDING_DRIFT_LINE_PREFIX,
} from "../../../src/lineage/theme/containerRunCli.js";
import {
  computeEmbeddingDrift,
  driftAfterReplay,
  EMBEDDING_DRIFT_WARN,
  EMBEDDING_TRACE_ENV,
  EMBEDDING_TRACE_SCHEMA,
  type EmbeddingTrace,
  EmbeddingTraceRecorder,
  gateZScores,
  measureEmbeddingDrift,
  readEmbeddingTrace,
} from "../../../src/lineage/theme/embeddingDrift.js";
import type { ThemePaper } from "../../../src/lineage/theme/openalexWork.js";
import {
  buildTopicRelevance,
  CachedTopicEmbedder,
  roundVec,
  type TopicEmbedder,
} from "../../../src/lineage/theme/topicEmbedding.js";
import {
  gateProfile,
  profileOutcome,
  setTopicGateDecisionObserver,
  type TopicGateDecision,
  TopicScope,
} from "../../../src/lineage/theme/topicScope.js";

const GNN = "Graph Neural Network";
const scope = () => new TopicScope(GNN, ["GNN"], {}, ["graph convolutional network"]);

/** Deterministic 8-dim vectors: keyword counts plus a hash-derived tail. */
class FakeModel implements TopicEmbedder {
  readonly model = "fake/bow";
  readonly revision = "rev0000000000001";
  readonly queryPrefix = "Q: ";
  constructor(private readonly noise = 0) {}
  async embed(texts: readonly string[]): Promise<number[][]> {
    return texts.map((t) => {
      const h = createHash("sha256").update(t).digest();
      const v = [
        (t.match(/\b(?:graph|graphs|node|nodes|gnn|convolutional|message)\b/gi) ?? []).length,
        (t.match(/\b(?:image|vision|pixel|residual)\b/gi) ?? []).length,
        (t.match(/\b(?:language|sentence|translation)\b/gi) ?? []).length,
        ...[0, 1, 2, 3, 4].map((i) => (h[i] as number) / 255),
      ].map((x, i) => x + (this.noise && i === 3 ? this.noise : 0));
      const n = Math.sqrt(v.reduce((a, b) => a + b * b, 0));
      return v.map((x) => x / n);
    });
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
const LATER = paper("later", "Message Passing Neural Networks", "Graph nodes exchange messages.");

/** Runs the gate the way the BFS does: pool, a later candidate, verdicts. */
async function runGate(recorder: EmbeddingTraceRecorder, s = scope()) {
  const prev = setTopicGateDecisionObserver(recorder.decision);
  try {
    const rel = await buildTopicRelevance({
      scope: s,
      seeds: [SEED],
      pool: POOL,
      embedder: recorder,
    });
    await rel.ensure([LATER]);
    const verdicts = new Map<string, string | null>();
    for (const p of POOL) verdicts.set(p.paperId, s.admits(p, 0, rel.z(p.paperId)));
    verdicts.set("later", s.admitsDescendant(LATER, rel.z("later")));
    return { rel, verdicts };
  } finally {
    setTopicGateDecisionObserver(prev);
  }
}

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "embedding-drift-860-"));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  setTopicGateDecisionObserver(null);
});

describe("#860: decision profiles (topicScope)", () => {
  it("a z exactly on a breakpoint belongs to the interval above it", () => {
    const p = gateProfile([1, 0, 1.25, 1], (z) => (z >= 1 ? "hi" : z >= 0 ? "lo" : null));
    expect(p.breakpoints).toEqual([0, 1, 1.25]);
    expect(p.outcomes).toEqual([null, "lo", "hi", "hi"]);
    expect(profileOutcome(p, -0.01)).toBeNull();
    expect(profileOutcome(p, 0)).toBe("lo");
    expect(profileOutcome(p, 1)).toBe("hi");
    expect(profileOutcome(p, 9)).toBe("hi");
  });

  it("the profile reproduces admits / admitsDescendant for any z", () => {
    const s = scope();
    const seen: TopicGateDecision[] = [];
    setTopicGateDecisionObserver((d) => seen.push(d));
    const zs = [-3, -0.2, 0, 0.4, 0.99, 1, 1.1, 1.25, 1.3, 4];
    for (const p of [...POOL, LATER])
      for (const z of zs) {
        const support = 2;
        const a = s.admits(p, support, z);
        const d = seen.at(-1) as TopicGateDecision;
        expect(d.id).toBe(p.paperId);
        for (const other of zs) expect(profileOutcome(d, other)).toBe(s.admits(p, support, other));
        expect(profileOutcome(d, z)).toBe(a);
        const desc = s.admitsDescendant(p, z);
        const dd = seen.at(-1) as TopicGateDecision;
        for (const other of zs)
          expect(profileOutcome(dd, other)).toBe(s.admitsDescendant(p, other));
        expect(profileOutcome(dd, z)).toBe(desc);
      }
  });

  it("normal builds: no observer, nothing reported, verdicts unchanged; a throwing observer changes nothing", () => {
    const s = scope();
    const before = POOL.map((p) => [
      s.admits(p, 0, 0.5),
      s.admitsDescendant(p, 1.1),
      s.admits(p, 0),
    ]);
    setTopicGateDecisionObserver(() => {
      throw new Error("observer broke");
    });
    const during = POOL.map((p) => [
      s.admits(p, 0, 0.5),
      s.admitsDescendant(p, 1.1),
      s.admits(p, 0),
    ]);
    setTopicGateDecisionObserver(null);
    expect(during).toEqual(before);
    // Without a z-score (term rule) nothing would be reported at all.
    const seen: TopicGateDecision[] = [];
    setTopicGateDecisionObserver((d) => seen.push(d));
    s.admits(POOL[0] as ThemePaper, 0);
    s.admitsDescendant(POOL[0] as ThemePaper, null);
    expect(seen).toEqual([]);
  });
});

describe("#860: the replay's embedding trace", () => {
  it("recomputes exactly the z-scores the gate used and every verdict", async () => {
    const recorder = new EmbeddingTraceRecorder(new CachedTopicEmbedder(new FakeModel(), null));
    const { rel, verdicts } = await runGate(recorder);
    const trace = recorder.toJSON();
    expect(trace.schema).toBe(EMBEDDING_TRACE_SCHEMA);
    expect(trace.recomputed).toBe(POOL.length + 3); // query + seed + pool + later
    expect(trace.gates).toHaveLength(1);
    const zs = gateZScores(trace.gates[0] as EmbeddingTrace["gates"][number], trace.vectors);
    for (const id of [SEED.paperId, ...POOL.map((p) => p.paperId), "later"])
      expect(zs?.get(id)).toBe(rel.z(id));
    expect(trace.decisions).toHaveLength(POOL.length + 1);
    for (const d of trace.decisions) expect(profileOutcome(d, d.z)).toBe(verdicts.get(d.id));
    // The same vectors on another machine: no drift, no changed verdict.
    const same = computeEmbeddingDrift(trace, trace.vectors);
    expect(same).toMatchObject({
      vectors: trace.vectors.length,
      max_abs_diff: 0,
      min_cosine: 1,
      gate_papers: POOL.length + 1,
      gate_changed: 0,
      warn: false,
    });
  });

  it("another CPU's vectors: max diff, min cosine and the papers the gate would judge differently", async () => {
    const recorder = new EmbeddingTraceRecorder(new CachedTopicEmbedder(new FakeModel(), null));
    const { verdicts } = await runGate(recorder);
    const trace = recorder.toJSON();
    // Tiny float noise: reported, below the warn thresholds, no flip.
    const tiny = computeEmbeddingDrift(
      trace,
      (await new FakeModel(2e-5).embed(trace.texts)).map(roundVec),
    );
    expect(tiny.max_abs_diff).toBeGreaterThan(0);
    expect(tiny.max_abs_diff).toBeLessThan(EMBEDDING_DRIFT_WARN.maxAbsDiff);
    expect(tiny.min_cosine).toBeGreaterThan(EMBEDDING_DRIFT_WARN.minCosine);
    expect(tiny).toMatchObject({ gate_changed: 0, warn: false });
    // One rejected paper's vector moves onto the theme: its verdict flips.
    const rejected = [...verdicts].find(([, v]) => v === null)?.[0] as string;
    expect(rejected).toBeDefined();
    const seedVec = trace.vectors[trace.gates[0]?.centroid[0] as number] as number[];
    const at = trace.gates[0]?.pool.find((p) => p.id === rejected)?.t as number;
    const moved = trace.vectors.map((v, i) => (i === at ? seedVec : v));
    const flip = computeEmbeddingDrift(trace, moved);
    expect(flip.gate_changed).toBeGreaterThanOrEqual(1);
    expect(flip.warn).toBe(true);
    expect(flip.min_cosine).toBeLessThan(EMBEDDING_DRIFT_WARN.minCosine);
  });

  it("measureEmbeddingDrift / driftAfterReplay: reads the trace, deletes it, never throws", async () => {
    const recorder = new EmbeddingTraceRecorder(new CachedTopicEmbedder(new FakeModel(), null));
    await runGate(recorder);
    const path = join(tmp, "embedding-trace.json");
    recorder.write(path);
    const lines: string[] = [];
    const { embeddingDrift: drift } = await driftAfterReplay(path, {
      modelCacheDir: join(tmp, "models"),
      embedder: new FakeModel(),
      log: (l) => lines.push(l),
    });
    expect(drift).toMatchObject({ max_abs_diff: 0, gate_changed: 0, warn: false });
    expect(existsSync(path)).toBe(false); // it held paper texts
    expect(lines.join("\n")).toMatch(/embedding drift: \d+ vector\(s\) recomputed/);
    // No trace / a failing model / another model: null, logged, not thrown.
    const none = { embeddingDrift: null, batchSensitivity: null };
    expect(await driftAfterReplay(path, { modelCacheDir: tmp, log: (l) => lines.push(l) })).toEqual(
      none,
    );
    recorder.write(path);
    const broken = new FakeModel();
    broken.embed = async () => {
      throw new Error("onnxruntime failed");
    };
    expect(
      await driftAfterReplay(path, { modelCacheDir: tmp, embedder: broken, log: () => {} }),
    ).toEqual(none);
    // #862: a trace that is not JSON logs only the error name (the parser's
    // message can quote the file, which holds paper texts).
    writeFileSync(path, '{"texts": ["SECRET-ABSTRACT-TEXT", ');
    const bad: string[] = [];
    expect(
      await driftAfterReplay(path, {
        modelCacheDir: tmp,
        embedder: new FakeModel(),
        log: (l) => bad.push(l),
      }),
    ).toEqual(none);
    expect(bad).toEqual(["embedding drift: not measured (SyntaxError)"]);
    expect(existsSync(path)).toBe(false);
    recorder.write(path);
    const other = Object.assign(new FakeModel(), { revision: "other" }) as TopicEmbedder;
    await expect(
      measureEmbeddingDrift(path, { modelCacheDir: tmp, embedder: other }),
    ).rejects.toThrow(/trace's model or revision is not/);
  });

  it("a malformed trace is refused", () => {
    const good: EmbeddingTrace = {
      schema: EMBEDDING_TRACE_SCHEMA,
      model: "m",
      revision: "r",
      recomputed: 0,
      texts: ["q", "a", "b"],
      vectors: [
        [1, 0],
        [0, 1],
        [1, 1],
      ],
      gates: [
        {
          query: 0,
          centroid: [1],
          pool: [
            { id: "a", t: 1 },
            { id: "b", t: 2 },
          ],
          later: [],
        },
      ],
      decisions: [{ g: 0, id: "a", z: 0.5, breakpoints: [0, 1], outcomes: [null, "x", "y"] }],
      calls: [[0, 1, 2]],
      batch_size: 16,
    };
    const path = join(tmp, "t.json");
    writeFileSync(path, JSON.stringify(good));
    expect(readEmbeddingTrace(path)).toEqual(good);
    for (const bad of [
      { ...good, schema: "x" },
      { ...good, vectors: [[1, 0]] },
      {
        ...good,
        vectors: [
          [1, 0],
          [0, Number.NaN],
          [1, 1],
        ],
      },
      { ...good, gates: [{ ...good.gates[0], query: 7 }] },
      { ...good, decisions: [{ ...good.decisions[0], g: 3 }] },
      { ...good, decisions: [{ ...good.decisions[0], outcomes: [null] }] },
    ]) {
      writeFileSync(path, JSON.stringify(bad));
      expect(() => readEmbeddingTrace(path)).toThrow(/embedding trace/);
    }
  });
});

describe("#860: the run wrappers ask for the trace of a replay only", () => {
  it("childEnv adds the trace path next to the replay dir, never for a networked build", () => {
    const env = { PATH: "/bin", [EMBEDDING_TRACE_ENV]: "/inherited" };
    expect(childEnv(env, null, "/tmp/t.json")).toEqual({ PATH: "/bin" });
    expect(childEnv(env, "/snap", "/tmp/t.json")).toMatchObject({
      PAPERPILOT_OFFLINE_REPLAY: "/snap",
      [EMBEDDING_TRACE_ENV]: "/tmp/t.json",
    });
    expect(childEnv(env, "/snap")).not.toHaveProperty(EMBEDDING_TRACE_ENV);
    expect(EMBEDDING_TRACE_ENV.startsWith("PAPERPILOT_OFFLINE_")).toBe(true);
    expect(RUN_EMBEDDING_DRIFT_LINE_PREFIX).toMatch(/^PAPERPILOT_RUN_/);
  });

  it("a networked build's summary has no embedding_drift key; a replay's has the block or null", () => {
    const base = { exitCode: 0, durationMs: 10, result: null };
    expect(buildRunSummary(base)).not.toHaveProperty("embedding_drift");
    expect(buildRunSummary({ ...base, embeddingDrift: null }).embedding_drift).toBeNull();
    const d = {
      vectors: 3,
      recomputed: 0,
      max_abs_diff: 0.0121,
      min_cosine: 0.997473,
      gate_papers: 130,
      gate_changed: 1,
      warn: true,
      ms: 4494,
    };
    expect(buildRunSummary({ ...base, embeddingDrift: d }).embedding_drift).toEqual(d);
  });
});
