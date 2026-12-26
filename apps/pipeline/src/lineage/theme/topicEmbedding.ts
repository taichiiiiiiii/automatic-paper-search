/**
 * R2-11 (design 41 D7, doc 42 stage 2): embedding relevance for the theme
 * topic gate.
 *
 * The BFS embeds every candidate of the depth-1 pool (all seeds, their
 * references and their citing papers — the lists the BFS fetches anyway)
 * once, scores each by cosine to a theme query
 *
 *   q = normalize(mean(centroid(subject seeds' title+abstract), embed(theme; aliases; _topic_terms)))
 *
 * and standardises the scores over the pool (z = (cos - mu) / sd). Raw
 * cosine thresholds do not transfer between themes; z-scores do (doc 42).
 * `TopicScope.admits(..., z)` then applies `(term match AND z >= 0) OR
 * z >= 1.0`. Candidates seen later (depth >= 2) are scored with the same
 * mu/sd.
 *
 * Production embedder: `Xenova/bge-small-en-v1.5` (q8, pinned revision)
 * through `@huggingface/transformers`, an optionalDependency loaded by
 * dynamic import and only on the first cache miss. Vectors are cached on
 * disk, keyed by model + revision + cache namespace + sha256(text) and
 * rounded to 4 decimals, so a warm cache never loads the model. #870: the
 * model runs ONE text per batch (the q8 model's numbers depend on the other
 * texts of a batch, #864), so a vector depends only on its text and the
 * CPU, never on the cache's state or the order texts were met in. Any failure (package missing, model download,
 * inference) falls back to the Stage-1 term-only rule; the method used
 * is recorded in the artifact as `meta.topic_gate`.
 */

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { Worker } from "node:worker_threads";
import type { ThemePaper } from "./openalexWork.js";
import type { TopicScope } from "./topicScope.js";

/** Pinned production model. Changing any field changes every cache key
 * (and must be re-evaluated with `eval/evalRelevanceCli.ts --embed`). */
export const TOPIC_EMBEDDING_MODEL = Object.freeze({
  repo: "Xenova/bge-small-en-v1.5",
  /** huggingface.co/Xenova/bge-small-en-v1.5 commit (2025-07-22). */
  revision: "ea104dacec62c0de699686887e3f920caeb4f3e3",
  dtype: "q8",
  /** bge's retrieval instruction, prepended to the QUERY only. */
  queryPrefix: "Represent this sentence for searching relevant passages: ",
});

/** #860: the vector length of {@link TOPIC_EMBEDDING_MODEL} (bge-small:
 * 384). A frozen vector of any other length is refused by a replay. */
export const TOPIC_EMBEDDING_DIMS = 384;
/** Texts per model batch ({@link createTransformersEmbedder}).
 * #864: the q8 model's vectors depend on which texts share a batch, so a
 * replay's trace records this and the drift recompute rebuilds the run's
 * batches with it. #870 (owner decision ★A, design 56 §6.2.1): 1, so the
 * batch effect is gone by construction (was 16). Changing it changes live
 * vectors: bump {@link TOPIC_EMBEDDING_CACHE_NAMESPACE} with it. */
export const TOPIC_EMBEDDING_BATCH_SIZE = 1;

/** #870: the embedding disk cache's namespace, part of every cache key, file
 * name and entry. `b1` = computed one text per model batch. Vectors from
 * before #870 (batches of 16, file names without a namespace) are never
 * read: they hold a batch-dependent value. Bump it whenever the way a vector
 * is computed changes (batch size, dtype) without a model/revision change.
 * The Actions cache key of the vectors (`topic-embedding-vectors-<ns>-…` in
 * the workflows) names it too, so an old cache is not restored. */
export const TOPIC_EMBEDDING_CACHE_NAMESPACE = "b1";

/**
 * #860: an observer of how the topic gate used the embeddings — set only by
 * an offline replay that measures the embedding drift (`embeddingDrift.ts`).
 * It is told which texts built the theme query and the z-score pool, and
 * which later candidate was scored from which text, so the same z-scores
 * can be recomputed from another CPU's vectors. Observation only: a throw
 * from it is swallowed and nothing it returns is used.
 */
export interface TopicGateTrace {
  pool(info: {
    queryText: string;
    centroidTexts: readonly string[];
    papers: readonly { id: string; text: string }[];
  }): void;
  scored(id: string, text: string): void;
}

/** Embeds texts into L2-normalised vectors. */
export interface TopicEmbedder {
  readonly model: string;
  readonly revision: string;
  /** Prepended to the theme query text (not to papers). */
  readonly queryPrefix: string;
  embed(texts: readonly string[]): Promise<number[][]>;
  /** #860: see {@link TopicGateTrace} (absent in every normal build). */
  readonly trace?: TopicGateTrace;
}

/** Calls a trace hook; never lets it reach the build. */
function observe(fn: () => void): void {
  try {
    fn();
  } catch {
    // observation only
  }
}

export interface TopicGateMeta {
  method: "embedding+terms" | "terms";
  model: string | null;
  revision: string | null;
  thresholds: { z_lo: number; z_hi: number } | null;
  pool_size: number;
  /** Why the embedding gate was not used (fallback to terms). */
  fallback_reason?: string;
  /** Candidates admitted by the term rule because they could not be
   * embedded after the pool was scored (depth >= 2 inference failure). */
  unscored?: number;
}

/** Paper text that is embedded: title + the first 1500 characters of the
 * abstract (same as the doc 42 evaluation). */
export function paperEmbeddingText(p: {
  title?: unknown;
  abstract?: unknown;
  _gate_abstract?: unknown;
}): string {
  const title = typeof p.title === "string" ? p.title : "";
  // #560: the Semantic Scholar fallback abstract stands in for a missing one.
  const abstract =
    typeof p.abstract === "string" && p.abstract
      ? p.abstract
      : typeof p._gate_abstract === "string"
        ? p._gate_abstract
        : "";
  return `${title}. ${abstract.slice(0, 1500)}`;
}

/** Text of the theme-terms query vector. */
export function themeQueryText(scope: TopicScope, queryPrefix: string): string {
  return `${queryPrefix}${scope.queryTerms.join("; ")}`;
}

// ---- vector math ----

export function dot(a: readonly number[], b: readonly number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * (b[i] ?? 0);
  return s;
}

export function normalizeVec(v: readonly number[]): number[] {
  const n = Math.sqrt(dot(v, v)) || 1;
  return v.map((x) => x / n);
}

export function meanVec(vs: readonly (readonly number[])[]): number[] {
  const out = new Array<number>(vs[0]!.length).fill(0);
  for (const v of vs) for (let i = 0; i < v.length; i++) out[i]! += v[i]! / vs.length;
  return normalizeVec(out);
}

export function roundVec(v: readonly number[]): number[] {
  return v.map((x) => Math.round(x * 10000) / 10000);
}

// ---- disk cache ----

/** sha256 over model, revision, the cache namespace (#870) and text: one
 * key per (model version, way of computing, text). */
export function embeddingCacheKey(model: string, revision: string, text: string): string {
  return createHash("sha256")
    .update(`${model}\u0000${revision}\u0000${TOPIC_EMBEDDING_CACHE_NAMESPACE}\u0000${text}`)
    .digest("hex");
}

/** `emb_<model>_<rev12>_<namespace>_<key>.json` inside `dir` (#870: the
 * pre-#870 name had no namespace part). */
export function embeddingCachePath(
  dir: string,
  model: string,
  revision: string,
  text: string,
): string {
  const m = model.replace(/[^A-Za-z0-9.-]+/g, "-");
  return join(
    dir,
    `emb_${m}_${revision.slice(0, 12)}_${TOPIC_EMBEDDING_CACHE_NAMESPACE}_${embeddingCacheKey(model, revision, text)}.json`,
  );
}

/** Wraps an embedder with the on-disk vector cache. Fresh and cached
 * vectors are both rounded to 4 decimals, so a cache hit and a miss give
 * identical scores. `dir === null` = no disk cache (rounding still applies). */
export class CachedTopicEmbedder implements TopicEmbedder {
  hits = 0;
  misses = 0;
  /** #570: ms spent in the model (inner) calls. Log / summary only. */
  modelMs = 0;
  readonly model: string;
  readonly revision: string;
  readonly queryPrefix: string;

  constructor(
    private readonly inner: TopicEmbedder,
    private readonly dir: string | null,
  ) {
    this.model = inner.model;
    this.revision = inner.revision;
    this.queryPrefix = inner.queryPrefix;
  }

  private read(text: string): number[] | null {
    if (this.dir === null) return null;
    try {
      const raw = JSON.parse(
        readFileSync(embeddingCachePath(this.dir, this.model, this.revision, text), "utf8"),
      ) as { model?: unknown; revision?: unknown; namespace?: unknown; vector?: unknown };
      if (
        raw.model !== this.model ||
        raw.revision !== this.revision ||
        raw.namespace !== TOPIC_EMBEDDING_CACHE_NAMESPACE
      )
        return null;
      const v = raw.vector;
      return Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "number")
        ? (v as number[])
        : null;
    } catch {
      return null;
    }
  }

  private write(text: string, vector: number[]): void {
    if (this.dir === null) return;
    try {
      mkdirSync(this.dir, { recursive: true });
      const path = embeddingCachePath(this.dir, this.model, this.revision, text);
      const tmp = `${path}.${process.pid}.tmp`;
      writeFileSync(
        tmp,
        JSON.stringify({
          model: this.model,
          revision: this.revision,
          namespace: TOPIC_EMBEDDING_CACHE_NAMESPACE,
          vector,
        }),
      );
      renameSync(tmp, path);
    } catch {
      // A cache write failure only costs a recomputation next time.
    }
  }

  async embed(texts: readonly string[]): Promise<number[][]> {
    const out: (number[] | null)[] = texts.map((t) => this.read(t));
    const missing = [...new Set(texts.filter((_, i) => out[i] === null))];
    this.hits += texts.length - texts.filter((_, i) => out[i] === null).length;
    if (missing.length > 0) {
      this.misses += missing.length;
      const startedAt = performance.now();
      let fresh: number[][];
      try {
        fresh = await this.inner.embed(missing);
      } finally {
        this.modelMs += performance.now() - startedAt;
      }
      if (fresh.length !== missing.length) {
        throw new Error(`embedder returned ${fresh.length} vectors for ${missing.length} texts`);
      }
      const byText = new Map<string, number[]>();
      missing.forEach((t, i) => {
        const v = roundVec(fresh[i]!);
        byText.set(t, v);
        this.write(t, v);
      });
      texts.forEach((t, i) => {
        if (out[i] === null) out[i] = byText.get(t)!;
      });
    }
    return out as number[][];
  }
}

// ---- transformers.js implementation ----

type FeatureExtractor = (
  texts: string[],
  opts: Record<string, unknown>,
) => Promise<{ tolist(): number[][] }>;

interface TransformersModule {
  pipeline: (
    task: string,
    model: string,
    opts: Record<string, unknown>,
  ) => Promise<FeatureExtractor>;
  env: { cacheDir: string | null; allowRemoteModels?: boolean };
}

export interface TransformersEmbedderOptions {
  /** Where model files are downloaded / read (Actions-cached in CI). */
  modelCacheDir?: string | null;
  /** #758: `false` = never download model files (offline replay); the
   * model must already be under `modelCacheDir`. Unset = library default. */
  allowRemoteModels?: boolean;
  /** Test seam / alternative install location (main thread). */
  importModule?: () => Promise<unknown>;
  /** #776: run the model in a worker thread (default: on, unless
   * `importModule` is given). The batches and the options are the same, so
   * the vectors are the same numbers; only the main thread's event loop is
   * no longer stopped while a batch runs. */
  worker?: boolean;
  /** #776 test seam: what the worker imports instead of the package (a
   * file URL or a bare specifier resolved from the worker file). */
  workerImportSpecifier?: string;
  /** #776: told once when the worker fails and the main thread takes over. */
  logger?: { warn?: (msg: string) => void };
}

/** Package name in a variable so the type checker and bundlers do not
 * require the optional dependency to be installed. */
const TRANSFORMERS_PACKAGE = "@huggingface/transformers";

/** One batch through the model: `texts` in, the pooled vectors out. */
type BatchRunner = (texts: string[]) => Promise<number[][]>;

/** The worker script (plain JS, see its header). */
const WORKER_URL = new URL("./topicEmbeddingWorker.mjs", import.meta.url);

interface WorkerReply {
  id: number;
  vectors?: number[][];
  error?: string;
}

/**
 * #776: batches run in a worker thread. onnxruntime-node runs a session
 * synchronously on the calling thread; on the main thread one embedding
 * pass stopped the event loop for seconds, so the timers of reserved
 * global Pacer slots (arXiv grace 1 s, S2 300 ms) fired too late and the
 * slots were lost (run 50531986921: the first arXiv page took 37 s for a
 * 16 s wait). The worker is unref'd while idle, so it never keeps the
 * process alive. Any worker failure rejects the pending batch; the caller
 * then runs it on the main thread instead.
 *
 * Memory: a worker that fails AFTER loading the model is terminated
 * without waiting (`terminate()` is async), while the main thread loads its
 * own copy. Until the worker's isolate and its onnxruntime session are
 * freed, the process briefly holds the model twice (bge-small q8: the ONNX
 * file is ~34 MB, plus each session's runtime buffers). This is accepted:
 * it happens at most once per embedder
 * and only on a failure path. `resourceLimits` is not set on purpose — it
 * caps only the worker's V8 heap, not onnxruntime's native allocations
 * (where the model lives), and a too-small heap would itself make the
 * worker fail and trigger the doubling.
 */
function workerBatchRunner(cfg: {
  specifier: string;
  modelCacheDir: string | null;
  allowRemoteModels: boolean | undefined;
}): { run: BatchRunner; close: () => void } {
  const { repo, revision, dtype } = TOPIC_EMBEDDING_MODEL;
  let worker: Worker | null = null;
  let broken: Error | null = null;
  let seq = 0;
  const pending = new Map<
    number,
    { resolve: (v: number[][]) => void; reject: (e: Error) => void }
  >();
  const failAll = (err: Error): void => {
    broken ??= err;
    for (const p of pending.values()) p.reject(err);
    pending.clear();
    const w = worker;
    worker = null;
    if (w !== null) void w.terminate().catch(() => {});
  };
  const start = (): Worker => {
    const w = new Worker(WORKER_URL, {
      workerData: {
        specifier: cfg.specifier,
        repo,
        revision,
        dtype,
        modelCacheDir: cfg.modelCacheDir,
        allowRemoteModels: cfg.allowRemoteModels,
      },
    });
    w.on("message", (msg: WorkerReply) => {
      const p = pending.get(msg.id);
      if (p === undefined) return;
      pending.delete(msg.id);
      if (pending.size === 0) w.unref();
      if (Array.isArray(msg.vectors)) p.resolve(msg.vectors);
      else p.reject(new Error(`embedding worker: ${msg.error ?? "no vectors"}`));
    });
    w.on("error", (e) => failAll(e instanceof Error ? e : new Error(String(e))));
    w.on("exit", (code) => failAll(new Error(`embedding worker exited (code ${code})`)));
    return w;
  };
  return {
    run: (texts) => {
      if (broken !== null) return Promise.reject(broken);
      try {
        worker ??= start();
      } catch (e) {
        failAll(e instanceof Error ? e : new Error(String(e)));
        return Promise.reject(broken);
      }
      const w = worker;
      const id = seq++;
      return new Promise<number[][]>((resolve, reject) => {
        pending.set(id, { resolve, reject });
        w.ref();
        w.postMessage({ id, texts });
      });
    },
    close: () => {
      if (worker !== null) failAll(new Error("embedding worker closed"));
    },
  };
}

/** `@huggingface/transformers` feature-extraction embedder (mean pooling,
 * normalised). The package and the model are loaded on the first
 * `embed` call, so a fully cached run never touches either. #870: every
 * text is its own model batch ({@link TOPIC_EMBEDDING_BATCH_SIZE}; no
 * option overrides it), so the result for a text never depends on the
 * other texts of the call. #776: in a
 * worker thread by default; when the worker fails, the batch (and every
 * later one) runs on the main thread as before, so a failure costs time,
 * never different numbers. */
export function createTransformersEmbedder(
  options: TransformersEmbedderOptions = {},
): TopicEmbedder {
  const { repo, revision, dtype, queryPrefix } = TOPIC_EMBEDDING_MODEL;
  let extractor: Promise<FeatureExtractor> | null = null;
  const load = async (): Promise<FeatureExtractor> => {
    const mod = (await (options.importModule ?? (() => import(TRANSFORMERS_PACKAGE)))()) as
      | TransformersModule
      | { default?: TransformersModule };
    const tf = ("pipeline" in mod ? mod : mod.default) as TransformersModule | undefined;
    if (!tf || typeof tf.pipeline !== "function") {
      throw new Error(`${TRANSFORMERS_PACKAGE} has no pipeline() export`);
    }
    if (options.modelCacheDir) tf.env.cacheDir = options.modelCacheDir;
    if (options.allowRemoteModels === false) tf.env.allowRemoteModels = false;
    return tf.pipeline("feature-extraction", repo, { dtype, revision });
  };
  const onMainThread: BatchRunner = async (texts) => {
    extractor ??= load();
    const fx = await extractor;
    const r = await fx(texts, { pooling: "mean", normalize: true });
    return r.tolist();
  };
  const useWorker = options.worker ?? options.importModule === undefined;
  let viaWorker = useWorker
    ? workerBatchRunner({
        specifier: options.workerImportSpecifier ?? TRANSFORMERS_PACKAGE,
        modelCacheDir: options.modelCacheDir ?? null,
        allowRemoteModels: options.allowRemoteModels,
      })
    : null;
  const runBatch: BatchRunner = async (texts) => {
    if (viaWorker !== null) {
      try {
        return await viaWorker.run(texts);
      } catch (exc) {
        // #776 follow-up: two embed() calls in flight share `viaWorker`; a
        // worker failure rejects both, and the second catch must not call
        // close() on the null the first one left (TypeError). Take it once.
        const v = viaWorker;
        viaWorker = null;
        if (v !== null) {
          v.close();
          options.logger?.warn?.(
            `topic gate: embedding worker failed, running the model on the main thread (${String(exc).slice(0, 200)})`,
          );
        }
      }
    }
    return onMainThread(texts);
  };
  const batch = TOPIC_EMBEDDING_BATCH_SIZE;
  return {
    model: repo,
    revision,
    queryPrefix,
    async embed(texts) {
      if (texts.length === 0) return [];
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += batch) {
        out.push(...(await runBatch(texts.slice(i, i + batch))));
      }
      return out;
    },
  };
}

// ---- relevance ----

function idOf(p: { paperId?: unknown; id?: unknown }): string {
  return typeof p.paperId === "string" ? p.paperId : typeof p.id === "string" ? p.id : "";
}

/** z-scores of candidates against the theme query, standardised over the
 * pool it was built from. */
export class TopicRelevance {
  private readonly zs = new Map<string, number>();
  /** Candidates that could not be embedded after construction. */
  unscored = 0;

  constructor(
    private readonly embedder: TopicEmbedder,
    private readonly query: readonly number[],
    readonly mu: number,
    readonly sd: number,
    readonly poolSize: number,
    private readonly logger?: { warn?: (msg: string) => void },
  ) {}

  private zOf(vec: readonly number[]): number {
    return (dot(vec, this.query) - this.mu) / this.sd;
  }

  /** z of an already-scored candidate, `undefined` otherwise. */
  z(paperId: string): number | undefined {
    return this.zs.get(paperId);
  }

  /** @internal */
  set(paperId: string, vec: readonly number[]): void {
    this.zs.set(paperId, this.zOf(vec));
  }

  /** Score candidates not seen yet with the pool's mu/sd. Never throws: a
   * failure leaves them unscored (the term rule then decides them). */
  async ensure(papers: readonly { paperId?: unknown; title?: unknown; abstract?: unknown }[]) {
    const todo = papers.filter((p) => idOf(p) !== "" && !this.zs.has(idOf(p)));
    if (todo.length === 0) return;
    try {
      const texts = todo.map(paperEmbeddingText);
      const vecs = await this.embedder.embed(texts);
      todo.forEach((p, i) => {
        this.set(idOf(p), vecs[i]!);
      });
      const trace = this.embedder.trace;
      if (trace !== undefined)
        todo.forEach((p, i) => {
          observe(() => trace.scored(idOf(p), texts[i]!));
        });
    } catch (exc) {
      this.unscored += todo.length;
      this.logger?.warn?.(
        `topic gate: could not embed ${todo.length} later candidate(s), term rule applies: ${String(exc)}`,
      );
    }
  }
}

/** Build the relevance scorer for one theme. Throws when the embedder
 * fails (the caller falls back to the term rule). */
export async function buildTopicRelevance(args: {
  scope: TopicScope;
  seeds: readonly ThemePaper[];
  /** Every candidate of the pool (seeds may be included; deduplicated by id). */
  pool: readonly ThemePaper[];
  embedder: TopicEmbedder;
  logger?: { warn?: (msg: string) => void };
}): Promise<TopicRelevance> {
  const { scope, seeds, embedder } = args;
  const byId = new Map<string, ThemePaper>();
  for (const p of [...seeds, ...args.pool]) {
    const id = idOf(p);
    if (id !== "" && !byId.has(id)) byId.set(id, p);
  }
  const papers = [...byId.values()];
  if (seeds.length === 0 || papers.length < 2) {
    throw new Error(`pool too small for z-scores (${papers.length} paper(s))`);
  }
  const [termsVec, ...vecs] = await embedder.embed([
    themeQueryText(scope, embedder.queryPrefix),
    ...papers.map(paperEmbeddingText),
  ]);
  if (!termsVec || vecs.length !== papers.length) {
    throw new Error("embedder returned the wrong number of vectors");
  }
  const vecById = new Map(papers.map((p, i) => [idOf(p), vecs[i]!]));
  const seedVecs = seeds.map((s) => ({ s, v: vecById.get(idOf(s)) })).filter((x) => x.v);
  const subject = seedVecs.filter((x) => scope.role(x.s) === "subject");
  const centroid = meanVec((subject.length > 0 ? subject : seedVecs).map((x) => x.v!));
  const query = meanVec([centroid, termsVec]);
  const cos = vecs.map((v) => dot(v, query));
  const mu = cos.reduce((a, b) => a + b, 0) / cos.length;
  const sd = Math.sqrt(cos.reduce((a, b) => a + (b - mu) ** 2, 0) / cos.length);
  if (!Number.isFinite(sd) || sd <= 1e-9) throw new Error("degenerate pool (zero variance)");
  const rel = new TopicRelevance(embedder, query, mu, sd, papers.length, args.logger);
  for (const [id, v] of vecById) rel.set(id, v);
  const trace = embedder.trace;
  if (trace !== undefined)
    observe(() =>
      trace.pool({
        queryText: themeQueryText(scope, embedder.queryPrefix),
        centroidTexts: (subject.length > 0 ? subject : seedVecs).map((x) =>
          paperEmbeddingText(x.s),
        ),
        papers: papers.map((p) => ({ id: idOf(p), text: paperEmbeddingText(p) })),
      }),
    );
  return rel;
}

/** `meta.topic_gate` for the term-only rule. */
export function termsGateMeta(poolSize: number, reason?: string): TopicGateMeta {
  return {
    method: "terms",
    model: null,
    revision: null,
    thresholds: null,
    pool_size: poolSize,
    ...(reason !== undefined ? { fallback_reason: reason.slice(0, 300) } : {}),
  };
}

/**
 * Entry point used by the BFS: build the relevance scorer from the
 * prefetched pool, or fall back to the term rule (never throws). Returns
 * the scorer (or null) and the `meta.topic_gate` stamp.
 */
export async function prepareTopicGate(args: {
  scope: TopicScope;
  seeds: readonly ThemePaper[];
  pool: readonly ThemePaper[];
  embedder: TopicEmbedder | null;
  logger?: { warn?: (msg: string) => void };
}): Promise<{ relevance: TopicRelevance | null; meta: TopicGateMeta }> {
  const { scope, embedder, logger } = args;
  const poolSize = new Set([...args.seeds, ...args.pool].map(idOf).filter((x) => x !== "")).size;
  if (embedder === null) {
    return { relevance: null, meta: termsGateMeta(poolSize, "embedding disabled") };
  }
  try {
    const relevance = await buildTopicRelevance({ ...args, embedder });
    return {
      relevance,
      meta: {
        method: "embedding+terms",
        model: embedder.model,
        revision: embedder.revision,
        thresholds: { z_lo: scope.options.zLo, z_hi: scope.options.zHi },
        pool_size: relevance.poolSize,
      },
    };
  } catch (exc) {
    const reason = exc instanceof Error ? exc.message : String(exc);
    logger?.warn?.(
      `topic gate: embedding unavailable, falling back to the term-only rule (${reason.slice(0, 200)})`,
    );
    return { relevance: null, meta: termsGateMeta(poolSize, reason) };
  }
}
