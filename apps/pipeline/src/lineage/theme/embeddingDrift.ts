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
 * #864: the q8 model's numbers also depend on which texts share a model
 * batch (the same text alone vs in a batch of 5 differed by 0.020 on a
 * Mac). So the trace records the run's `embed` calls (text indices) and the
 * recompute rebuilds exactly the model batches the capture ran
 * ({@link runBatches}): `embedding_drift` then measures the CPU difference
 * only. The batch effect itself is reported separately as
 * {@link BatchSensitivity} (every text again, one per batch, on the same
 * machine).
 *
 * #870 (owner decision ★A): the live embedder now runs one text per model
 * batch, so a live trace's `batch_size` is 1, its rebuilt batches are single
 * texts and `batch_sensitivity` is 0 by construction (a nonzero value would
 * mean the model is not deterministic for one text). `embedding_drift` keeps
 * watching the remaining CPU difference.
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
  TOPIC_EMBEDDING_BATCH_SIZE,
  TOPIC_EMBEDDING_MODEL,
  type TopicEmbedder,
  type TopicGateTrace,
} from "./topicEmbedding.js";
import { profileOutcome, type TopicGateDecision } from "./topicScope.js";

/** Where the theme CLI writes the trace of an offline REPLAY (set by the
 * run wrappers only; `PAPERPILOT_OFFLINE_*` is never a behaviour flag). */
export const EMBEDDING_TRACE_ENV = "PAPERPILOT_OFFLINE_EMBEDDING_TRACE";
/** v2 (#864): adds `calls` and `batch_size`. A trace is written and read
 * within one run, so no v1 reader is kept. */
export const EMBEDDING_TRACE_SCHEMA = "paperpilot-embedding-trace-v2";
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
  /** #864: every `embed` call of the run, in order: the indices into
   * `texts` of the texts it was given (as passed). */
  calls: number[][];
  /** #864: the model batch size the run used ({@link TOPIC_EMBEDDING_BATCH_SIZE}). */
  batch_size: number;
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
 * #864: the batch effect on this machine (numbers only, run summary
 * `batch_sensitivity`; report only): every text of the trace embedded
 * again ONE PER BATCH and compared with the same machine's recompute in the
 * run's batches, so the CPU cancels out. `gate_changed` counts (gate,
 * paper) pairs whose verdict differs between the two (as in
 * {@link EmbeddingDrift}); it is how many of this run's decisions would
 * move if the build embedded one text per batch (design 56 §6.2 option A).
 * #870: option A is live, so every batch holds one text (`multi` 0) and
 * the numbers are 0.
 */
export interface BatchSensitivity {
  /** Model batches the run used (as rebuilt by {@link runBatches}). */
  batches: number;
  /** Of those, how many held more than one text (the only ones that can
   * differ from one-per-batch). */
  multi: number;
  max_abs_diff: number;
  min_cosine: number;
  gate_changed: number;
  /** Time to embed every text alone, milliseconds. */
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
  private readonly calls: number[][] = [];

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
    if (i === undefined) throw new EmbeddingDriftError("trace: a text the embedder never returned");
    return i;
  }

  /** Observes only: `out` is returned untouched (same array, same order),
   * so the gate sees exactly what the wrapped cache returned. */
  async embed(texts: readonly string[]): Promise<number[][]> {
    const out = await this.inner.embed(texts);
    const call: number[] = [];
    texts.forEach((t, i) => {
      if (!this.index.has(t)) {
        if (out[i] === undefined) return;
        this.index.set(t, this.texts.length);
        this.texts.push(t);
        this.vectors.push([...(out[i] as number[])]);
      }
      call.push(this.index.get(t) as number);
    });
    // #864: the call's boundary (an empty call never reaches the model).
    if (call.length > 0) this.calls.push(call);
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
      calls: this.calls,
      batch_size: TOPIC_EMBEDDING_BATCH_SIZE,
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

/**
 * An error this module raises itself: its message is a fixed text plus
 * numbers or pinned constants, never trace content. Only these messages
 * reach the logs; any other error (a JSON SyntaxError quoting the input, an
 * ONNX runtime message) is logged by its name only, because the trace holds
 * paper texts (abstracts) (#862, #865 follow-up).
 */
export class EmbeddingDriftError extends Error {
  override name = "EmbeddingDriftError";
}

/** What a log line may say about `e`: an {@link EmbeddingDriftError}'s
 * message, else only the error's name. */
export function loggableError(e: unknown): string {
  if (e instanceof EmbeddingDriftError) return e.message.slice(0, 300);
  if (e instanceof Error) return /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(e.name) ? e.name : "Error";
  return "non-Error value";
}

/** Reads and checks a trace file; throws on anything malformed. */
export function readEmbeddingTrace(path: string): EmbeddingTrace {
  const v = JSON.parse(readFileSync(path, "utf-8")) as Partial<EmbeddingTrace>;
  const bad = (why: string): never => {
    throw new EmbeddingDriftError(`embedding trace: ${why}`);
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
  if (!isIndex(v.batch_size, 1_000_000) || v.batch_size < 1) bad("bad batch size");
  // #895 (#894 review, low): a trace is written and read by the same run
  // (the wrapper), so its batch size is this code's. Anything else (a
  // pre-#870 16-text trace) would rebuild batches the run never ran.
  if (v.batch_size !== TOPIC_EMBEDDING_BATCH_SIZE)
    bad(`batch size ${String(v.batch_size)} is not ${TOPIC_EMBEDDING_BATCH_SIZE}`);
  if (
    !Array.isArray(v.calls) ||
    !v.calls.every((c) => Array.isArray(c) && c.length > 0 && c.every((i) => isIndex(i, n)))
  )
    bad("bad calls");
  // Every text came from some call (the recorder adds texts only there).
  const called = new Set((v.calls as number[][]).flat());
  if (called.size !== n) bad("a text no call embedded");
  return v as EmbeddingTrace;
}

/**
 * #864: the model batches the run's embedder ran, rebuilt from the
 * recorded calls the way `CachedTopicEmbedder` + `createTransformersEmbedder`
 * form them on an EMPTY cache: each call sends the texts no earlier call
 * embedded (first occurrence, duplicates once, in call order) to the model,
 * `batch_size` at a time. A snapshot capture starts from an empty lineage
 * cache (snapshot-capture.yml keeps only the model), so these are the
 * batches that computed the frozen vectors. Text indices. Pure.
 */
export function runBatches(trace: Pick<EmbeddingTrace, "calls" | "batch_size">): number[][] {
  const seen = new Set<number>();
  const out: number[][] = [];
  for (const call of trace.calls) {
    const missing: number[] = [];
    for (const i of call)
      if (!seen.has(i)) {
        seen.add(i);
        missing.push(i);
      }
    for (let k = 0; k < missing.length; k += trace.batch_size)
      out.push(missing.slice(k, k + trace.batch_size));
  }
  return out;
}

/** Embeds `batches` (text indices) one model batch per `embed` call, so a
 * batch never shares the model with another one; rounded like the cache. */
async function embedInBatches(
  embedder: TopicEmbedder,
  texts: readonly string[],
  batches: readonly (readonly number[])[],
): Promise<number[][]> {
  const out: number[][] = new Array(texts.length);
  for (const b of batches) {
    const vecs = await embedder.embed(b.map((i) => texts[i] as string));
    if (vecs.length !== b.length)
      throw new EmbeddingDriftError(
        `embedding drift: ${vecs.length} vectors for a batch of ${b.length}`,
      );
    b.forEach((i, k) => {
      out[i] = roundVec(vecs[k] as number[]);
    });
  }
  for (let i = 0; i < texts.length; i++)
    if (out[i] === undefined)
      throw new EmbeddingDriftError("embedding drift: a text was not embedded");
  return out;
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

/** Largest per-component difference (2 for a length mismatch) and smallest
 * cosine between `a[i]` and `b[i]`, six significant digits. */
function compareVectors(
  a: readonly (readonly number[])[],
  b: readonly (readonly number[])[],
): { maxAbsDiff: number; minCosine: number } {
  let maxAbs = 0;
  let minCos = 1;
  a.forEach((x, i) => {
    const y = b[i] as readonly number[];
    if (y.length !== x.length) {
      maxAbs = Number.POSITIVE_INFINITY;
      minCos = -1;
      return;
    }
    for (let k = 0; k < x.length; k++)
      maxAbs = Math.max(maxAbs, Math.abs((x[k] as number) - (y[k] as number)));
    minCos = Math.min(minCos, cosine(x, y));
  });
  return { maxAbsDiff: Number.isFinite(maxAbs) ? sig(maxAbs) : 2, minCosine: sig(minCos) };
}

/**
 * #864: the batch effect between `batched` (this machine, the run's
 * batches) and `single` (this machine, one text per batch). Pure.
 */
export function computeBatchSensitivity(
  trace: EmbeddingTrace,
  batched: readonly (readonly number[])[],
  single: readonly (readonly number[])[],
  ms = 0,
): BatchSensitivity {
  if (batched.length !== trace.texts.length || single.length !== trace.texts.length)
    throw new EmbeddingDriftError("batch sensitivity: vector count differs from the trace");
  const { maxAbsDiff, minCosine } = compareVectors(batched, single);
  const zb = trace.gates.map((g) => gateZScores(g, batched));
  const zs = trace.gates.map((g) => gateZScores(g, single));
  const changed = new Set<string>();
  // Counted like EmbeddingDrift.gate_changed: one per (gate, paper) pair.
  for (const d of trace.decisions) {
    const a = zb[d.g]?.get(d.id);
    const b = zs[d.g]?.get(d.id);
    const oa = a === undefined ? undefined : profileOutcome(d, a);
    const ob = b === undefined ? undefined : profileOutcome(d, b);
    if (oa !== ob) changed.add(`${d.g}\u0000${d.id}`);
  }
  const batches = runBatches(trace);
  return {
    batches: batches.length,
    multi: batches.filter((b) => b.length > 1).length,
    max_abs_diff: maxAbsDiff,
    min_cosine: minCosine,
    gate_changed: changed.size,
    ms: Math.max(0, Math.round(ms)),
  };
}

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
    throw new EmbeddingDriftError(
      `embedding drift: ${fresh.length} vectors for ${trace.vectors.length} texts`,
    );
  const { maxAbsDiff, minCosine } = compareVectors(trace.vectors, fresh);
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
    throw new EmbeddingDriftError(
      `embedding drift: the trace's model or revision is not ${TOPIC_EMBEDDING_MODEL.repo}@${TOPIC_EMBEDDING_MODEL.revision}`,
    );
  // #864: the run's own model batches, so only the CPU differs.
  const fresh = await embedInBatches(embedder, trace.texts, runBatches(trace));
  return computeEmbeddingDrift(trace, fresh, now() - started);
}

/** The replay's two embedding reports (#860 drift, #864 batch effect). */
export interface ReplayEmbeddingReport {
  drift: EmbeddingDrift;
  /** null when the one-per-batch pass failed (the drift still counts). */
  sensitivity: BatchSensitivity | null;
}

/**
 * {@link measureEmbeddingDrift} plus (#864) {@link BatchSensitivity}: the
 * same texts again one per batch on this machine. Throws only when the
 * drift cannot be measured.
 */
export async function measureReplayEmbeddings(
  tracePath: string,
  opts: {
    modelCacheDir: string;
    embedder?: TopicEmbedder;
    now?: () => number;
    log?: (line: string) => void;
  },
): Promise<ReplayEmbeddingReport> {
  const now = opts.now ?? Date.now;
  const started = now();
  const trace = readEmbeddingTrace(tracePath);
  const embedder =
    opts.embedder ??
    createTransformersEmbedder({ modelCacheDir: opts.modelCacheDir, allowRemoteModels: false });
  if (trace.model !== embedder.model || trace.revision !== embedder.revision)
    throw new EmbeddingDriftError(
      `embedding drift: the trace's model or revision is not ${TOPIC_EMBEDDING_MODEL.repo}@${TOPIC_EMBEDDING_MODEL.revision}`,
    );
  const fresh = await embedInBatches(embedder, trace.texts, runBatches(trace));
  const drift = computeEmbeddingDrift(trace, fresh, now() - started);
  let sensitivity: BatchSensitivity | null = null;
  try {
    const t1 = now();
    const single = await embedInBatches(
      embedder,
      trace.texts,
      trace.texts.map((_, i) => [i]),
    );
    sensitivity = computeBatchSensitivity(trace, fresh, single, now() - t1);
  } catch (e) {
    (opts.log ?? (() => {}))(`batch sensitivity: not measured (${loggableError(e)})`);
  }
  return { drift, sensitivity };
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

/** One stderr line for the logs (#864). */
export function describeBatchSensitivity(s: BatchSensitivity): string {
  return (
    `batch sensitivity: every text alone vs the run's ${s.batches} batch(es) (${s.multi} with more than one text) on this machine in ${s.ms} ms; ` +
    `max |diff| ${s.max_abs_diff}, min cosine ${s.min_cosine}; topic gate would judge ${s.gate_changed} paper(s) differently (report only)`
  );
}

/** The model directory a replay reads (the repository's lineage cache;
 * the image bakes the model there). */
export function replayModelCacheDir(repoRoot: string): string {
  return join(lineageCacheDir(layoutFor(repoRoot)), "models");
}

/** What {@link driftAfterReplay} returns: each part null when not measured. */
export interface ReplayEmbeddingResult {
  embeddingDrift: EmbeddingDrift | null;
  batchSensitivity: BatchSensitivity | null;
}

/**
 * A run wrapper's step after an offline replay: measures the drift (and,
 * #864, the batch sensitivity) from the trace the theme CLI wrote at
 * `tracePath` (then deletes it — it holds paper texts), logs one line each
 * (plus a `::warning::` beyond the drift thresholds) and returns both;
 * null parts when there is no trace or a measurement failed. Never throws:
 * a replay's result never depends on it.
 */
export async function driftAfterReplay(
  tracePath: string,
  opts: {
    modelCacheDir: string;
    embedder?: TopicEmbedder;
    log?: (line: string) => void;
  },
): Promise<ReplayEmbeddingResult> {
  const log = opts.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const none: ReplayEmbeddingResult = { embeddingDrift: null, batchSensitivity: null };
  if (!existsSync(tracePath)) {
    log("embedding drift: the replay wrote no embedding trace; no drift report");
    return none;
  }
  try {
    const { drift, sensitivity } = await measureReplayEmbeddings(tracePath, {
      modelCacheDir: opts.modelCacheDir,
      log,
      ...(opts.embedder ? { embedder: opts.embedder } : {}),
    });
    log(describeEmbeddingDrift(drift));
    if (sensitivity !== null) log(describeBatchSensitivity(sensitivity));
    if (drift.warn)
      log(
        `::warning::embedding drift beyond ${EMBEDDING_DRIFT_WARN.maxAbsDiff} / ${EMBEDDING_DRIFT_WARN.minCosine}: max |diff| ${drift.max_abs_diff}, min cosine ${drift.min_cosine}, ${drift.gate_changed} gate decision(s) would differ (report only)`,
      );
    return { embeddingDrift: drift, batchSensitivity: sensitivity };
  } catch (e) {
    // The trace holds paper texts (abstracts): only this module's own fixed
    // messages are logged, anything else by its name (#862, #865 follow-up).
    log(`embedding drift: not measured (${loggableError(e)})`);
    return none;
  } finally {
    rmSync(tracePath, { force: true });
  }
}
