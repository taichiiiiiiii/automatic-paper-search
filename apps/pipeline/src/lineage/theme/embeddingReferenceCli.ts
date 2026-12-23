/**
 * #860 (design 56 stage 2, follow-up to #857): pins the NUMBERS of the
 * topic-embedding model, not only that it loads.
 *
 * A fixed set of texts was embedded on GitHub ubuntu runners (the machines
 * that build the published lineages) and the vectors are pinned in
 * `topicEmbeddingReference-v3.json` next to this file, one set per int8
 * kernel class of the CPU ({@link int8KernelClass}). v2 (#870): computed one
 * text per model batch, as the live embedder does. v3 (#902): the q8 model's
 * MatMulInteger (u8 activations x s8 weights) runs on a different
 * onnxruntime kernel per CPU: with VNNI (AVX512-VNNI / AVX-VNNI / AMX) the
 * int8 products are summed exactly; without it (AVX2, and AVX-512 without
 * VNNI) onnxruntime uses VPMADDUBSW, which saturates each pair sum to int16
 * (documented in onnxruntime's quantization guide). Both are deterministic
 * per class: 12 runner jobs (run 51377072864) gave identical vectors within
 * a class (max diff 0) and 3.7e-3 on these texts (0.0123 on 4,576 paper
 * texts) between classes. The CPU model name does not decide the class (an
 * EPYC 9V74 runner with AVX-512 masked by the hypervisor saturated); the
 * flags do. So `--check` compares with the reference of THIS machine's
 * class, keeping the tight tolerance; a class without a reference fails.
 * The other class's distance is printed (report only).
 *
 * `--check` embeds the texts with this machine's model (from a model cache
 * dir, never downloaded) and fails when any vector is further than the
 * tolerance from the reference: the largest per-component difference must
 * be at most {@link REFERENCE_TOLERANCE}.maxAbsDiff and every cosine at
 * least {@link REFERENCE_TOLERANCE}.minCosine. The container-image workflow
 * runs it inside the pipeline image with no network.
 *
 *   tsx embeddingReferenceCli.ts --check [--fixture <json>] [--model-dir <dir>]
 *   tsx embeddingReferenceCli.ts --write <json> [--fixture <base json>] [--model-dir <dir>]
 *       (runner only; writes this class's entry, keeping the base's others)
 *
 * Exit: 0 within tolerance (or written), 1 beyond it, no reference for this
 * CPU's class, or the model failed, 2 bad arguments / fixture.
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
export const REFERENCE_FIXTURE = join(HERE, "topicEmbeddingReference-v3.json");
/** v2 (#870): adds `batch_size` (the model batch size the vectors were
 * computed with; must be {@link TOPIC_EMBEDDING_BATCH_SIZE}). v3 (#902): the
 * vectors are per int8 kernel class (`references`). */
export const REFERENCE_SCHEMA = "paperpilot-topic-embedding-reference-v3";

/** #902: how onnxruntime's CPU kernel computes the q8 model's int8 matmul. */
export const INT8_KERNEL_CLASSES = ["x64-vnni", "x64-maddubs"] as const;
export type Int8KernelClass = (typeof INT8_KERNEL_CLASSES)[number];

/**
 * #902: the int8 kernel class of an x64 Linux CPU from its `/proc/cpuinfo`
 * flags: `x64-vnni` with AVX512-VNNI, AVX-VNNI or AMX-INT8 (exact int32
 * sums), `x64-maddubs` with AVX2 but none of those (VPMADDUBSW, saturating
 * pair sums; also AVX-512 without VNNI). null elsewhere (another
 * architecture, no cpuinfo, no AVX2): no reference applies.
 */
export function int8KernelClass(cpuinfo: string | null, arch: string): Int8KernelClass | null {
  if (arch !== "x64" || cpuinfo === null) return null;
  const line = /^flags\s*:\s*(.*)$/m.exec(cpuinfo)?.[1];
  if (line === undefined) return null;
  const flags = new Set(line.trim().split(/\s+/));
  if (flags.has("avx512_vnni") || flags.has("avx_vnni") || flags.has("amx_int8")) return "x64-vnni";
  if (flags.has("avx2")) return "x64-maddubs";
  return null;
}

/** This machine's class and CPU name (Linux `/proc/cpuinfo`). */
export function localKernel(): { kernel: Int8KernelClass | null; cpu: string } {
  let info: string | null = null;
  try {
    info = readFileSync("/proc/cpuinfo", "utf-8");
  } catch {
    info = null;
  }
  const cpu = (info && /^model name\s*:\s*(.*)$/m.exec(info)?.[1]?.trim()) || process.arch;
  return { kernel: int8KernelClass(info, process.arch), cpu };
}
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

export interface ReferenceVectors {
  /** Where the vectors were computed (e.g. a workflow run URL). */
  generated_on: string;
  /** The CPU model name of that machine. */
  cpu: string;
  vectors: number[][];
}

export interface ReferenceFixture {
  schema: typeof REFERENCE_SCHEMA;
  model: string;
  revision: string;
  dtype: string;
  /** #870: texts per model batch when the vectors were computed. */
  batch_size: number;
  texts: string[];
  /** #902: one entry per int8 kernel class (at least one). */
  references: Partial<Record<Int8KernelClass, ReferenceVectors>>;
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
  if (
    !Array.isArray(f.texts) ||
    f.texts.length !== REFERENCE_TEXTS.length ||
    f.texts.some((t, i) => t !== REFERENCE_TEXTS[i])
  )
    bad("texts differ from REFERENCE_TEXTS");
  const refs = f.references;
  if (typeof refs !== "object" || refs === null || Array.isArray(refs)) bad("no references");
  const keys = Object.keys(refs as object);
  if (keys.length === 0) bad("no references");
  for (const k of keys) {
    if (!(INT8_KERNEL_CLASSES as readonly string[]).includes(k)) bad(`unknown kernel class ${k}`);
    const r = (refs as Record<string, Partial<ReferenceVectors>>)[k] as Partial<ReferenceVectors>;
    if (typeof r?.generated_on !== "string" || r.generated_on === "") bad(`${k}: no generated_on`);
    if (typeof r?.cpu !== "string" || r.cpu === "") bad(`${k}: no cpu`);
    if (
      !Array.isArray(r?.vectors) ||
      r.vectors.length !== REFERENCE_TEXTS.length ||
      !r.vectors.every(
        (x) =>
          Array.isArray(x) &&
          x.length === TOPIC_EMBEDDING_DIMS &&
          x.every((n) => typeof n === "number" && Number.isFinite(n)),
      )
    )
      bad(
        `${k}: vectors must be ${REFERENCE_TEXTS.length} x ${TOPIC_EMBEDDING_DIMS} finite numbers`,
      );
  }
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
    /** #902: this machine's int8 kernel class and CPU name (tests). */
    kernel?: { kernel: Int8KernelClass | null; cpu: string };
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
  const fixturePath =
    typeof args.fixture === "string" ? args.fixture : writeTo === null ? REFERENCE_FIXTURE : null;
  let reference: ReferenceFixture | null = null;
  if (fixturePath !== null) {
    try {
      reference = parseReferenceFixture(JSON.parse(readFileSync(fixturePath, "utf-8")));
    } catch (e) {
      out(`embedding-reference: ${(e as Error).message}`);
      return 2;
    }
  }
  const { kernel, cpu } = deps.kernel ?? localKernel();
  if (kernel === null) {
    out(
      `embedding-reference: no int8 kernel class for this CPU (${cpu}): references exist for x64 Linux only (${INT8_KERNEL_CLASSES.join(", ")})`,
    );
    return 1;
  }
  if (writeTo === null && reference?.references[kernel] === undefined) {
    out(
      `embedding-reference: no reference for int8 kernel class ${kernel} (${cpu}); add one with --write on such a runner (runbook: 埋め込みの参照ベクトル)`,
    );
    return 1;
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
      texts: [...REFERENCE_TEXTS],
      references: {
        ...(reference?.references ?? {}),
        [kernel]: {
          generated_on:
            deps.generatedOn ?? (process.env.REFERENCE_GENERATED_ON || "unknown machine"),
          cpu,
          vectors: fresh.map(keep),
        },
      },
    };
    parseReferenceFixture(fixture);
    writeFileSync(writeTo, `${JSON.stringify(fixture)}\n`);
    out(
      `embedding-reference: wrote ${fresh.length} vector(s) for ${kernel} (${cpu}) to ${writeTo}`,
    );
    return 0;
  }
  const refs = (reference as ReferenceFixture).references;
  const own = refs[kernel] as ReferenceVectors;
  const r = compareToReference(own.vectors, fresh);
  out(
    `embedding-reference: ${fresh.length} text(s) on ${cpu} (int8 kernel ${kernel}) vs the ${kernel} reference (${own.cpu}, ${own.generated_on}): max |diff| ${r.max_abs_diff.toExponential(3)} (<= ${REFERENCE_TOLERANCE.maxAbsDiff}), min cosine ${r.min_cosine.toFixed(8)} (>= ${REFERENCE_TOLERANCE.minCosine}) -> ${r.ok ? "ok" : "BEYOND TOLERANCE"}`,
  );
  for (const other of INT8_KERNEL_CLASSES) {
    const o = refs[other];
    if (other === kernel || o === undefined) continue;
    const x = compareToReference(o.vectors, fresh);
    out(
      `embedding-reference: (report only) vs the ${other} reference (${o.cpu}): max |diff| ${x.max_abs_diff.toExponential(3)}, min cosine ${x.min_cosine.toFixed(8)}`,
    );
  }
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
