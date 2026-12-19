/**
 * #758 (design 56 §1.3, stage 2 PR2): put the pinned topic-embedding model
 * ({@link TOPIC_EMBEDDING_MODEL}, q8 ONNX) into a model cache dir at image
 * build time, so a Container never downloads it at run time.
 *
 *   tsx bakeTopicModelCli.ts <modelCacheDir>            download + embed once
 *   tsx bakeTopicModelCli.ts <modelCacheDir> --offline  load with remote
 *       downloads disabled (proves the bake) and embed once
 *
 * Both modes then check the sha256 of every model file the embedder reads
 * ({@link TOPIC_MODEL_FILE_SHA256}, #758 hardening): a tampered or
 * truncated download fails the image build instead of shipping.
 *
 * Prints `<repo>@<revision> dtype=<dtype> dims=<n>`; exit 1 on any failure,
 * 2 on bad arguments.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isMain } from "../../shared/cli/isMain.js";
import {
  createTransformersEmbedder,
  TOPIC_EMBEDDING_MODEL,
  type TopicEmbedder,
  type TransformersEmbedderOptions,
} from "./topicEmbedding.js";

export type EmbedderFactory = (options: TransformersEmbedderOptions) => TopicEmbedder;

/** sha256 of the files `@huggingface/transformers` reads for
 * {@link TOPIC_EMBEDDING_MODEL} (q8), at the pinned revision. From the Hub
 * (LFS oid of the ONNX file; the three JSON files hashed after download),
 * 2026-12-20. Change together with the revision. */
export const TOPIC_MODEL_FILE_SHA256: Readonly<Record<string, string>> = Object.freeze({
  "config.json": "fa73f90bf92c8cace1fbcb709626306f2bdbc9ea3e5b5f94b440df9b6aa56350",
  "tokenizer.json": "d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66",
  "tokenizer_config.json": "9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3",
  "onnx/model_quantized.onnx": "6c9c6101a956d62dfb5e7190c538226c0c5bb9cb27b651234b6df063ee7dbfe4",
});

/** Where the library caches a pinned-revision file:
 * `<cacheDir>/<repo>/<revision>/<file>` (transformers.js hub.js: a
 * non-`main` revision keys the cache by `repo/revision/filename`). */
export function topicModelFilePath(modelCacheDir: string, file: string): string {
  const { repo, revision } = TOPIC_EMBEDDING_MODEL;
  return join(modelCacheDir, repo, revision, file);
}

/** Throws when a pinned model file is missing or its sha256 differs. */
export function verifyTopicModelFiles(
  modelCacheDir: string,
  expected: Readonly<Record<string, string>> = TOPIC_MODEL_FILE_SHA256,
): void {
  const bad: string[] = [];
  for (const [file, sha] of Object.entries(expected)) {
    const p = topicModelFilePath(modelCacheDir, file);
    if (!existsSync(p)) {
      bad.push(`${file}: missing`);
      continue;
    }
    const got = createHash("sha256").update(readFileSync(p)).digest("hex");
    if (got !== sha) bad.push(`${file}: sha256 ${got}, want ${sha}`);
  }
  if (bad.length > 0)
    throw new Error(`model files do not match the pinned sha256: ${bad.join("; ")}`);
}

/** #776 follow-up: the bake's warnings (e.g. "embedding worker failed,
 * running the model on the main thread") go to stderr, so the image build
 * log shows that the worker path was not the one exercised. */
export const STDERR_LOGGER: { warn: (msg: string) => void } = Object.freeze({
  warn: (msg: string) => {
    process.stderr.write(`warn: ${msg}\n`);
  },
});

/** Load the model from (or into) `modelCacheDir`, embed one text, return the
 * vector length. */
export async function bakeTopicModel(
  modelCacheDir: string,
  offline: boolean,
  factory: EmbedderFactory = createTransformersEmbedder,
  logger: { warn?: (msg: string) => void } = STDERR_LOGGER,
): Promise<number> {
  const embedder = factory({
    modelCacheDir,
    ...(offline ? { allowRemoteModels: false } : {}),
    logger,
  });
  const [vector] = await embedder.embed(["flash attention warm-up"]);
  if (vector === undefined || vector.length === 0) {
    throw new Error("the embedder returned no vector");
  }
  return vector.length;
}

export async function runBakeTopicModelCli(
  argv: readonly string[],
  factory?: EmbedderFactory,
  verify: (modelCacheDir: string) => void = verifyTopicModelFiles,
): Promise<number> {
  const flags = argv.filter((a) => a.startsWith("--"));
  const positional = argv.filter((a) => !a.startsWith("--"));
  if (positional.length !== 1 || flags.some((f) => f !== "--offline")) {
    process.stderr.write("usage: bakeTopicModelCli.ts <modelCacheDir> [--offline]\n");
    return 2;
  }
  try {
    const dims = await bakeTopicModel(
      positional[0] as string,
      flags.includes("--offline"),
      factory,
    );
    verify(positional[0] as string);
    const { repo, revision, dtype } = TOPIC_EMBEDDING_MODEL;
    process.stdout.write(`${repo}@${revision} dtype=${dtype} dims=${dims} sha256=verified\n`);
    return 0;
  } catch (e) {
    process.stderr.write(`error: ${(e as Error).message}\n`);
    return 1;
  }
}

if (isMain(import.meta.url)) {
  runBakeTopicModelCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
