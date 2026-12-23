/**
 * #860 (design 56 stage 2, follow-up to #857): pins the NUMBERS of the
 * topic-embedding model, not only that it loads.
 *
 * A fixed set of texts was embedded on a GitHub ubuntu runner (the
 * machine that builds the published lineages) and the vectors are pinned in
 * `topicEmbeddingReference-v2.json` next to this file. v2 (#870): computed
 * one text per model batch, as the live embedder now does (v1 held the
 * five texts embedded in one batch, values up to ~0.02 away). `--check` embeds the
 * same texts with this machine's model (from a model cache dir, never
 * downloaded) and fails when any vector is further than the tolerance from
 * the reference: the largest per-component difference must be at most
 * {@link REFERENCE_TOLERANCE}.maxAbsDiff and every cosine at least
 * {@link REFERENCE_TOLERANCE}.minCosine. The container-image workflow runs it
 * inside the pipeline image with no network.
 *
 *   tsx embeddingReferenceCli.ts --check [--fixture <json>] [--model-dir <dir>]
 *   tsx embeddingReferenceCli.ts --write <json> [--model-dir <dir>]   (runner only)
 *
 * Exit: 0 within tolerance (or written), 1 beyond it or the model failed,
 * 2 bad arguments / fixture.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CliUsageError, parseArgs } from "../../shared/cli/argparse.js";
import { isMain } from "../../shared/cli/isMain.js";
import { replayModelCacheDir } from "./embeddingDrift.js";
import {
  createTransformersEmbedder,
  dot,
  TOPIC_EMBEDDING_BATCH_SIZE,
  TOPIC_EMBEDDING_DIMS,
  TOPIC_EMBEDDING_MODEL,
  type TopicEmbedder,
} from "./topicEmbedding.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..", "..", "..", "..");
export const REFERENCE_FIXTURE = join(HERE, "topicEmbeddingReference-v2.json");
/** v2 (#870): adds `batch_size` (the model batch size the vectors were
 * computed with; must be {@link TOPIC_EMBEDDING_BATCH_SIZE}). */
export const REFERENCE_SCHEMA = "paperpilot-topic-embedding-reference-v2";
/** Same as the replay drift's warn thresholds (embeddingDrift.ts). */
export const REFERENCE_TOLERANCE = Object.freeze({ maxAbsDiff: 1e-3, minCosine: 0.9999 });
/** Digits kept in the fixture (raw model output, not the cache's 4). */
const DIGITS = 7;

/** The fixed texts: a theme query (with bge's query prefix), paper texts
 * shaped like `paperEmbeddingText` (title + abstract), a short title, and
 * non-ASCII text. */
export const REFERENCE_TEXTS: readonly string[] = Object.freeze([
  `${TOPIC_EMBEDDING_MODEL.queryPrefix}flash attention; FlashAttention; IO-aware attention`,
  "FlashAttention: Fast and Memory-Efficient Exact Attention with IO-Awareness. Transformers are slow and memory-hungry on long sequences, since the time and memory complexity of self-attention are quadratic in sequence length. We propose an IO-aware exact attention algorithm that uses tiling to reduce the number of memory reads and writes between GPU high bandwidth memory and on-chip SRAM.",
  "Semi-Supervised Classification with Graph Convolutional Networks. We present a scalable approach for semi-supervised learning on graph-structured data that is based on an efficient variant of convolutional neural networks which operate directly on graphs.",
  "Outrageously Large Neural Networks: The Sparsely-Gated Mixture-of-Experts Layer. ",
  "Vision Transformer (ViT) — 画像は 16×16 のパッチの列として扱える. An image is worth 16x16 words: Transformers for image recognition at scale.",
]);

export interface ReferenceFixture {
  schema: typeof REFERENCE_SCHEMA;
  model: string;
  revision: string;
  dtype: string;
  /** #870: texts per model batch when the vectors were computed. */
  batch_size: number;
  /** Where the vectors were computed (e.g. a workflow run URL). */
  generated_on: string;
  texts: string[];
  vectors: number[][];
}

export interface ReferenceComparison {
  max_abs_diff: number;
  min_cosine: number;
  ok: boolean;
}

/** Throws unless `v` is a fixture for the pinned model and texts. */
export function parseReferenceFixture(v: unknown): ReferenceFixture {
  const f = v as Partial<ReferenceFixture>;
  const bad = (why: string): never => {
    throw new Error(`reference fixture: ${why}`);
  };
  if (typeof f !== "object" || f === null || f.schema !== REFERENCE_SCHEMA) bad("wrong schema");
  if (f.model !== TOPIC_EMBEDDING_MODEL.repo || f.revision !== TOPIC_EMBEDDING_MODEL.revision)
    bad("not the pinned model / revision");
  if (f.dtype !== TOPIC_EMBEDDING_MODEL.dtype) bad("not the pinned dtype");
  if (f.batch_size !== TOPIC_EMBEDDING_BATCH_SIZE)
    bad(`not computed ${TOPIC_EMBEDDING_BATCH_SIZE} text(s) per model batch`);
  if (typeof f.generated_on !== "string" || f.generated_on === "") bad("no generated_on");
  if (
    !Array.isArray(f.texts) ||
    f.texts.length !== REFERENCE_TEXTS.length ||
    f.texts.some((t, i) => t !== REFERENCE_TEXTS[i])
  )
    bad("texts differ from REFERENCE_TEXTS");
  if (
    !Array.isArray(f.vectors) ||
    f.vectors.length !== REFERENCE_TEXTS.length ||
    !f.vectors.every(
      (x) =>
        Array.isArray(x) &&
        x.length === TOPIC_EMBEDDING_DIMS &&
        x.every((n) => typeof n === "number" && Number.isFinite(n)),
    )
  )
    bad(`vectors must be ${REFERENCE_TEXTS.length} x ${TOPIC_EMBEDDING_DIMS} finite numbers`);
  return f as ReferenceFixture;
}

/** Largest per-component difference and smallest cosine. */
export function compareToReference(
  reference: readonly (readonly number[])[],
  fresh: readonly (readonly number[])[],
  tolerance: { maxAbsDiff: number; minCosine: number } = REFERENCE_TOLERANCE,
): ReferenceComparison {
  let maxAbs = 0;
  let minCos = 1;
  if (fresh.length !== reference.length) return { max_abs_diff: 2, min_cosine: -1, ok: false };
  reference.forEach((a, i) => {
    const b = fresh[i] as readonly number[];
    if (b.length !== a.length) {
      maxAbs = 2;
      minCos = -1;
      return;
    }
    for (let k = 0; k < a.length; k++)
      maxAbs = Math.max(maxAbs, Math.abs((a[k] as number) - (b[k] as number)));
    const c = dot(a, b) / (Math.sqrt(dot(a, a)) * Math.sqrt(dot(b, b)) || 1);
    minCos = Math.min(minCos, c);
  });
  return {
    max_abs_diff: maxAbs,
    min_cosine: minCos,
    ok: maxAbs <= tolerance.maxAbsDiff && minCos >= tolerance.minCosine,
  };
}

const keep = (v: readonly number[]): number[] => v.map((x) => Number(x.toFixed(DIGITS)));

export async function main(
  argv: readonly string[],
  deps: {
    embedder?: (modelDir: string) => TopicEmbedder;
    out?: (line: string) => void;
    generatedOn?: string;
  } = {},
): Promise<number> {
  const out = deps.out ?? ((line: string) => process.stdout.write(`${line}\n`));
  let args: Record<string, unknown>;
  try {
    args = parseArgs(argv, {
      check: { type: "boolean" },
      write: { type: "string" },
      fixture: { type: "string" },
      "model-dir": { type: "string" },
    });
  } catch (e) {
    if (e instanceof CliUsageError) {
      out(`embedding-reference: ${e.message}`);
      return 2;
    }
    throw e;
  }
  const writeTo = typeof args.write === "string" ? args.write : null;
  if ((args.check === true) === (writeTo !== null)) {
    out("embedding-reference: give exactly one of --check / --write <json>");
    return 2;
  }
  const modelDir =
    typeof args["model-dir"] === "string" ? args["model-dir"] : replayModelCacheDir(REPO_ROOT);
  let reference: ReferenceFixture | null = null;
  if (writeTo === null) {
    try {
      const path = typeof args.fixture === "string" ? args.fixture : REFERENCE_FIXTURE;
      reference = parseReferenceFixture(JSON.parse(readFileSync(path, "utf-8")));
    } catch (e) {
      out(`embedding-reference: ${(e as Error).message}`);
      return 2;
    }
  }
  const embedder =
    deps.embedder?.(modelDir) ??
    createTransformersEmbedder({
      modelCacheDir: modelDir,
      ...(writeTo === null ? { allowRemoteModels: false } : {}),
    });
  let fresh: number[][];
  try {
    fresh = await embedder.embed(REFERENCE_TEXTS);
  } catch (e) {
    out(`embedding-reference: the model failed (${String((e as Error)?.message ?? e)})`);
    return 1;
  }
  if (writeTo !== null) {
    const fixture: ReferenceFixture = {
      schema: REFERENCE_SCHEMA,
      model: TOPIC_EMBEDDING_MODEL.repo,
      revision: TOPIC_EMBEDDING_MODEL.revision,
      dtype: TOPIC_EMBEDDING_MODEL.dtype,
      batch_size: TOPIC_EMBEDDING_BATCH_SIZE,
      generated_on: deps.generatedOn ?? (process.env.REFERENCE_GENERATED_ON || "unknown machine"),
      texts: [...REFERENCE_TEXTS],
      vectors: fresh.map(keep),
    };
    parseReferenceFixture(fixture);
    writeFileSync(writeTo, `${JSON.stringify(fixture)}\n`);
    out(`embedding-reference: wrote ${fresh.length} vector(s) to ${writeTo}`);
    return 0;
  }
  const r = compareToReference((reference as ReferenceFixture).vectors, fresh);
  out(
    `embedding-reference: ${fresh.length} text(s) vs the runner reference (${(reference as ReferenceFixture).generated_on}): max |diff| ${r.max_abs_diff.toExponential(3)} (<= ${REFERENCE_TOLERANCE.maxAbsDiff}), min cosine ${r.min_cosine.toFixed(8)} (>= ${REFERENCE_TOLERANCE.minCosine}) -> ${r.ok ? "ok" : "BEYOND TOLERANCE"}`,
  );
  return r.ok ? 0 : 1;
}

if (isMain(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (e: unknown) => {
      process.stderr.write(`embedding-reference: ${String(e)}\n`);
      process.exitCode = 1;
    },
  );
}
