/**
 * #860 (design 56 §4.1 stage 2, follow-up to #857): measure how far another
 * machine's topic-embedding numbers are from the ones an offline snapshot
 * froze.
 *
 * Since #857 an offline replay reuses the capture's vectors
 * (`embeddings.json`), so byte parity no longer shows whether the pipeline
 * Container computes the same embeddings as the GitHub runner. CPU float
 * differences are real (#856) and can flip a borderline topic-gate decision
 * in a live build. So a replay can record HOW the gate used the vectors
 * (an {@link EmbeddingTrace}: every embedded text with the vector the run
 * used, which texts built each theme query and z-score pool, and every
 * gate decision as a function of z), and afterwards the run wrapper
 * (`containerRunCli.ts` in the Container, `snapshotReplayCli.ts` on the
 * runner) recomputes every one of those vectors with its own model and
 * reports {@link EmbeddingDrift}: the largest per-component difference,
 * the smallest cosine, and how many papers the gate would have judged
 * differently with the recomputed vectors.
 *
 * Report only, never a gate (the replay's output and exit code are
 * unchanged). The flip count is first-order: each recorded decision is
 * re-judged with its recomputed z; papers a different walk would have met
 * are not.
 *
 * The trace holds paper titles and abstracts: it lives in the run's temp
 * directory only, is never uploaded, and the report carries numbers only.
 */

import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { layoutFor, lineageCacheDir } from "@paperpilot/core/layout";
import {
  type CachedTopicEmbedder,
  createTransformersEmbedder,
  dot,
  meanVec,
  roundVec,
  TOPIC_EMBEDDING_MODEL,
  type TopicEmbedder,
  type TopicGateTrace,
} from "./topicEmbedding.js";
import { profileOutcome, type TopicGateDecision } from "./topicScope.js";

/** Where the theme CLI writes the trace of an offline REPLAY (set by the
 * run wrappers only; `PAPERPILOT_OFFLINE_*` is never a behaviour flag). */
export const EMBEDDING_TRACE_ENV = "PAPERPILOT_OFFLINE_EMBEDDING_TRACE";
export const EMBEDDING_TRACE_SCHEMA = "paperpilot-embedding-trace-v1";
/** File name of the trace inside a wrapper's own temp directory. */
export const EMBEDDING_TRACE_FILE = "embedding-trace.json";

/** Warn (never fail) beyond these: rounded vectors differ by 1e-4 steps;
 * a z-score moves by roughly the vector change over the pool's sd. */
export const EMBEDDING_DRIFT_WARN = Object.freeze({ maxAbsDiff: 1e-3, minCosine: 0.9999 });

export interface EmbeddingTraceGate {
  /** Index into `texts` of the theme-terms query. */
  query: number;
  /** Indices of the seeds whose centroid built the query. */
  centroid: number[];
  /** The z-score pool (mu / sd), in order: paper id + text index. */
  pool: { id: string; t: number }[];
  /** Candidates scored later with the pool's mu / sd. */
  later: { id: string; t: number }[];
}

export interface EmbeddingTrace {
  schema: typeof EMBEDDING_TRACE_SCHEMA;
  model: string;
  revision: string;
  /** Vectors the replay computed itself (not in its cache or snapshot). */
  recomputed: number;
  texts: string[];
  /** The vector the run used for each text (rounded, as cached). */
  vectors: number[][];
  gates: EmbeddingTraceGate[];
  /** `g` = index into `gates` (the gate built most recently). */
  decisions: ({ g: number } & TopicGateDecision)[];
}

/** The numbers-only report (run summary `embedding_drift`). */
export interface EmbeddingDrift {
  /** Vectors compared. */
  vectors: number;
  /** Vectors the replay had to compute itself (not frozen, not cached). */
  recomputed: number;
  /** Largest |a_i - b_i| over every compared vector. */
  max_abs_diff: number;
  /** Smallest cosine between a stored and a recomputed vector. */
  min_cosine: number;
  /** Distinct papers the gate judged with a z-score. */
  gate_papers: number;
  /** Of those, how many a recomputed z would judge differently. */
  gate_changed: number;
  /** Beyond {@link EMBEDDING_DRIFT_WARN} (report only). */
  warn: boolean;
  /** Time to load the model and recompute, milliseconds. */
  ms: number;
}

/**
 * Records what an offline replay's topic gate did with its embeddings.
 * Wraps the run's (cached) embedder: `trace` hands the gate hooks to
 * `buildTopicRelevance` / `TopicRelevance.ensure`, and `decision` is the
 * observer for `setTopicGateDecisionObserver`.
 */
export class EmbeddingTraceRecorder implements TopicEmbedder {
  readonly model: string;
  readonly revision: string;
  readonly queryPrefix: string;
  readonly trace: TopicGateTrace;
  private readonly index = new Map<string, number>();
  private readonly texts: string[] = [];
  private readonly vectors: number[][] = [];
  private readonly gates: EmbeddingTraceGate[] = [];
  private readonly decisions: ({ g: number } & TopicGateDecision)[] = [];

  constructor(private readonly inner: TopicEmbedder & Pick<CachedTopicEmbedder, "misses">) {
    this.model = inner.model;
    this.revision = inner.revision;
    this.queryPrefix = inner.queryPrefix;
    this.trace = {
      pool: (info) => {
        this.gates.push({
          query: this.at(info.queryText),
          centroid: info.centroidTexts.map((t) => this.at(t)),
          pool: info.papers.map((p) => ({ id: p.id, t: this.at(p.text) })),
          later: [],
        });
      },
      scored: (id, text) => {
        this.gates.at(-1)?.later.push({ id, t: this.at(text) });
      },
    };
  }

  /** Vectors the wrapped cache had to compute. */
  get recomputed(): number {
    return this.inner.misses;
  }

  private at(text: string): number {
    const i = this.index.get(text);
    if (i === undefined) throw new Error("trace: a text the embedder never returned");
    return i;
  }

  async embed(texts: readonly string[]): Promise<number[][]> {
    const out = await this.inner.embed(texts);
    texts.forEach((t, i) => {
      if (this.index.has(t) || out[i] === undefined) return;
      this.index.set(t, this.texts.length);
      this.texts.push(t);
      this.vectors.push([...(out[i] as number[])]);
    });
    return out;
  }

  /** The decision observer (gate decisions before the first pool are
   * dropped: they had no z-score from this trace). */
  readonly decision = (d: TopicGateDecision): void => {
    if (this.gates.length === 0) return;
    this.decisions.push({ g: this.gates.length - 1, ...d });
  };

  toJSON(): EmbeddingTrace {
    return {
      schema: EMBEDDING_TRACE_SCHEMA,
      model: this.model,
      revision: this.revision,
      recomputed: this.recomputed,
      texts: this.texts,
      vectors: this.vectors,
      gates: this.gates,
      decisions: this.decisions,
    };
  }

  write(path: string): void {
    writeFileSync(path, JSON.stringify(this.toJSON()));
  }
}

const isIndex = (n: unknown, max: number): n is number =>
  typeof n === "number" && Number.isInteger(n) && n >= 0 && n < max;
const isRef = (r: unknown, max: number): boolean =>
  typeof r === "object" &&
  r !== null &&
  typeof (r as { id?: unknown }).id === "string" &&
  isIndex((r as { t?: unknown }).t, max);

/** Reads and checks a trace file; throws on anything malformed. */
export function readEmbeddingTrace(path: string): EmbeddingTrace {
  const v = JSON.parse(readFileSync(path, "utf-8")) as Partial<EmbeddingTrace>;
  const bad = (why: string): never => {
    throw new Error(`embedding trace: ${why}`);
  };
  if (v === null || typeof v !== "object" || v.schema !== EMBEDDING_TRACE_SCHEMA)
    bad("wrong schema");
  if (typeof v.model !== "string" || typeof v.revision !== "string") bad("no model");
  if (!isIndex(v.recomputed, Number.MAX_SAFE_INTEGER)) bad("bad recomputed count");
  const texts = v.texts;
  const vectors = v.vectors;
  if (!Array.isArray(texts) || !texts.every((t) => typeof t === "string")) bad("bad texts");
  if (
    !Array.isArray(vectors) ||
    vectors.length !== (texts as string[]).length ||
    !vectors.every(
      (x) =>
        Array.isArray(x) &&
        x.length > 0 &&
        x.length === (vectors[0] as number[]).length &&
        x.every((n) => typeof n === "number" && Number.isFinite(n)),
    )
  )
    bad("bad vectors");
  const n = (texts as string[]).length;
  if (
    !Array.isArray(v.gates) ||
    !v.gates.every(
      (g) =>
        isIndex(g?.query, n) &&
        Array.isArray(g.centroid) &&
        g.centroid.length > 0 &&
        g.centroid.every((c) => isIndex(c, n)) &&
        Array.isArray(g.pool) &&
        g.pool.length >= 2 &&
        g.pool.every((r) => isRef(r, n)) &&
        Array.isArray(g.later) &&
        g.later.every((r) => isRef(r, n)),
    )
  )
    bad("bad gates");
  const gates = (v.gates as EmbeddingTraceGate[]).length;
  if (
    !Array.isArray(v.decisions) ||
    !v.decisions.every(
      (d) =>
        isIndex(d?.g, gates) &&
        typeof d.id === "string" &&
        typeof d.z === "number" &&
        Number.isFinite(d.z) &&
        Array.isArray(d.breakpoints) &&
        d.breakpoints.every((b) => typeof b === "number" && Number.isFinite(b)) &&
        Array.isArray(d.outcomes) &&
        d.outcomes.length === d.breakpoints.length + 1 &&
        d.outcomes.every((o) => o === null || typeof o === "string"),
    )
  )
    bad("bad decisions");
  return v as EmbeddingTrace;
}

/** z-scores of one gate from `vecs` (the same arithmetic as
 * `buildTopicRelevance` / `TopicRelevance`). `null` = degenerate pool. */
export function gateZScores(
  gate: EmbeddingTraceGate,
  vecs: readonly (readonly number[])[],
): Map<string, number> | null {
  const centroid = meanVec(gate.centroid.map((i) => vecs[i] as number[]));
  const query = meanVec([centroid, vecs[gate.query] as number[]]);
  const cos = gate.pool.map((p) => dot(vecs[p.t] as number[], query));
  const mu = cos.reduce((a, b) => a + b, 0) / cos.length;
  const sd = Math.sqrt(cos.reduce((a, b) => a + (b - mu) ** 2, 0) / cos.length);
  if (!Number.isFinite(sd) || sd <= 1e-9) return null;
  const zs = new Map<string, number>();
  for (const p of [...gate.pool, ...gate.later])
    zs.set(p.id, (dot(vecs[p.t] as number[], query) - mu) / sd);
  return zs;
}

function cosine(a: readonly number[], b: readonly number[]): number {
  const na = Math.sqrt(dot(a, a));
  const nb = Math.sqrt(dot(b, b));
  if (na === 0 || nb === 0) return na === nb ? 1 : 0;
  return dot(a, b) / (na * nb);
}

/** Six significant digits: enough to compare with the warn thresholds,
 * short enough for the 1 KiB run summary. */
const sig = (x: number): number => Number(x.toPrecision(6));

/**
 * The drift between the vectors a run used (`trace.vectors`) and `fresh`
 * (the same texts recomputed elsewhere, already rounded like the cache).
 * Pure.
 */
export function computeEmbeddingDrift(
  trace: EmbeddingTrace,
  fresh: readonly (readonly number[])[],
  ms = 0,
): EmbeddingDrift {
  if (fresh.length !== trace.vectors.length)
    throw new Error(`embedding drift: ${fresh.length} vectors for ${trace.vectors.length} texts`);
  let maxAbs = 0;
  let minCos = 1;
  trace.vectors.forEach((a, i) => {
    const b = fresh[i] as readonly number[];
    if (b.length !== a.length) {
      maxAbs = Number.POSITIVE_INFINITY;
      minCos = -1;
      return;
    }
    for (let k = 0; k < a.length; k++)
      maxAbs = Math.max(maxAbs, Math.abs((a[k] as number) - (b[k] as number)));
    minCos = Math.min(minCos, cosine(a, b));
  });
  const fresher = trace.gates.map((g) => gateZScores(g, fresh));
  const papers = new Set<string>();
  const changed = new Set<string>();
  // Attribution (#862): one count per (gate, paper) pair, keyed by the gate's
  // index in the trace. A paper the run judged at two gates (e.g. the seed
  // pool and a later expansion) counts once per gate; repeated decisions of
  // the same paper at the same gate count once, and the pair counts as
  // changed if ANY of them flips. It is a first-order number: the recorded
  // decisions re-judged with the recomputed z, not a re-run of the walk (a
  // flip can change which papers are met later; those are not counted).
  for (const d of trace.decisions) {
    const key = `${d.g}\u0000${d.id}`;
    papers.add(key);
    const z = fresher[d.g]?.get(d.id);
    // A pool that became degenerate would send the gate to the term rule:
    // count it as judged differently.
    if (z === undefined || profileOutcome(d, z) !== profileOutcome(d, d.z)) changed.add(key);
  }
  const maxAbsDiff = Number.isFinite(maxAbs) ? sig(maxAbs) : 2;
  const minCosine = sig(minCos);
  return {
    vectors: trace.vectors.length,
    recomputed: trace.recomputed,
    max_abs_diff: maxAbsDiff,
    min_cosine: minCosine,
    gate_papers: papers.size,
    gate_changed: changed.size,
    warn:
      maxAbsDiff > EMBEDDING_DRIFT_WARN.maxAbsDiff || minCosine < EMBEDDING_DRIFT_WARN.minCosine,
    ms: Math.max(0, Math.round(ms)),
  };
}

/**
 * Recomputes every vector of the trace at `tracePath` with this machine's
 * model (from `modelCacheDir`, never downloaded) and returns the drift.
 * Throws when the trace is unreadable, names another model, or the model
 * cannot run.
 */
export async function measureEmbeddingDrift(
  tracePath: string,
  opts: {
    modelCacheDir: string;
    embedder?: TopicEmbedder;
    now?: () => number;
  },
): Promise<EmbeddingDrift> {
  const now = opts.now ?? Date.now;
  const started = now();
  const trace = readEmbeddingTrace(tracePath);
  const embedder =
    opts.embedder ??
    createTransformersEmbedder({ modelCacheDir: opts.modelCacheDir, allowRemoteModels: false });
  if (trace.model !== embedder.model || trace.revision !== embedder.revision)
    throw new Error(
      `embedding drift: the trace is of ${trace.model}@${trace.revision}, this model is ${TOPIC_EMBEDDING_MODEL.repo}@${TOPIC_EMBEDDING_MODEL.revision}`,
    );
  const fresh = (await embedder.embed(trace.texts)).map((v) => roundVec(v));
  return computeEmbeddingDrift(trace, fresh, now() - started);
}

/** One stderr line for the logs. */
export function describeEmbeddingDrift(d: EmbeddingDrift): string {
  return (
    `embedding drift: ${d.vectors} vector(s) recomputed with this machine's model in ${d.ms} ms; ` +
    `max |diff| ${d.max_abs_diff}, min cosine ${d.min_cosine}; topic gate would judge ` +
    `${d.gate_changed} of ${d.gate_papers} paper(s) differently; ${d.recomputed} vector(s) were not in the snapshot` +
    (d.warn
      ? ` (beyond the warn thresholds ${EMBEDDING_DRIFT_WARN.maxAbsDiff} / ${EMBEDDING_DRIFT_WARN.minCosine}; report only)`
      : "")
  );
}

/** The model directory a replay reads (the repository's lineage cache;
 * the image bakes the model there). */
export function replayModelCacheDir(repoRoot: string): string {
  return join(lineageCacheDir(layoutFor(repoRoot)), "models");
}

/**
 * A run wrapper's step after an offline replay: measures the drift from the
 * trace the theme CLI wrote at `tracePath` (then deletes it — it holds
 * paper texts), logs one line (plus a `::warning::` beyond the thresholds)
 * and returns the report; `null` when there is no trace or the measurement
 * failed. Never throws: a replay's result never depends on it.
 */
export async function driftAfterReplay(
  tracePath: string,
  opts: {
    modelCacheDir: string;
    embedder?: TopicEmbedder;
    log?: (line: string) => void;
  },
): Promise<EmbeddingDrift | null> {
  const log = opts.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  if (!existsSync(tracePath)) {
    log("embedding drift: the replay wrote no embedding trace; no drift report");
    return null;
  }
  try {
    const drift = await measureEmbeddingDrift(tracePath, {
      modelCacheDir: opts.modelCacheDir,
      ...(opts.embedder ? { embedder: opts.embedder } : {}),
    });
    log(describeEmbeddingDrift(drift));
    if (drift.warn)
      log(
        `::warning::embedding drift beyond ${EMBEDDING_DRIFT_WARN.maxAbsDiff} / ${EMBEDDING_DRIFT_WARN.minCosine}: max |diff| ${drift.max_abs_diff}, min cosine ${drift.min_cosine}, ${drift.gate_changed} gate decision(s) would differ (report only)`,
      );
    return drift;
  } catch (e) {
    // A JSON SyntaxError's message can quote the input, and the trace holds
    // paper texts (abstracts): log only the error's name for it (#862).
    const why =
      e instanceof SyntaxError ? e.name : String((e as Error)?.message ?? e).slice(0, 300);
    log(`embedding drift: not measured (${why})`);
    return null;
  } finally {
    rmSync(tracePath, { force: true });
  }
}
