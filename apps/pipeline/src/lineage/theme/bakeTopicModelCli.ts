/**
 * #758 (design 56 §1.3, stage 2 PR2): put the pinned topic-embedding model
 * ({@link TOPIC_EMBEDDING_MODEL}, q8 ONNX) into a model cache dir at image
 * build time, so a Container never downloads it at run time.
 *
 *   tsx bakeTopicModelCli.ts <modelCacheDir>            download + embed once
 *   tsx bakeTopicModelCli.ts <modelCacheDir> --offline  load with remote
 *       downloads disabled (proves the bake) and embed once
 *
 * Prints `<repo>@<revision> dtype=<dtype> dims=<n>`; exit 1 on any failure,
 * 2 on bad arguments.
 */

import { isMain } from "../../shared/cli/isMain.js";
import {
  createTransformersEmbedder,
  TOPIC_EMBEDDING_MODEL,
  type TopicEmbedder,
  type TransformersEmbedderOptions,
} from "./topicEmbedding.js";

export type EmbedderFactory = (options: TransformersEmbedderOptions) => TopicEmbedder;

/** Load the model from (or into) `modelCacheDir`, embed one text, return the
 * vector length. */
export async function bakeTopicModel(
  modelCacheDir: string,
  offline: boolean,
  factory: EmbedderFactory = createTransformersEmbedder,
): Promise<number> {
  const embedder = factory({
    modelCacheDir,
    ...(offline ? { allowRemoteModels: false } : {}),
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
    const { repo, revision, dtype } = TOPIC_EMBEDDING_MODEL;
    process.stdout.write(`${repo}@${revision} dtype=${dtype} dims=${dims}\n`);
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
