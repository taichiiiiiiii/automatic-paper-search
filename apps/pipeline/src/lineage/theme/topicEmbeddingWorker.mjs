/**
 * #776: the topic-gate embedder's worker thread (see
 * `createTransformersEmbedder` in `topicEmbedding.ts`).
 *
 * onnxruntime-node runs a session synchronously on the calling thread, so
 * on the main thread one embedding pass (the depth-1 pool, ~160 texts)
 * stopped the event loop for ~7.5 s: timers for reserved global Pacer
 * slots fired late and the slots were missed. Here the model is loaded
 * and run exactly as on the main thread (same package, same options, same
 * batches sent by the caller), so the vectors are the same numbers.
 *
 * Plain JavaScript on purpose: a worker does not inherit the `tsx` loader
 * in every way the pipeline is started (tsx CLI, `node --import tsx`,
 * vitest).
 *
 * workerData: { specifier, repo, revision, dtype, modelCacheDir,
 * allowRemoteModels }. Messages in: { id, texts }; out: { id, vectors } or
 * { id, error }.
 */

import { parentPort, workerData } from "node:worker_threads";

const cfg = workerData;
let extractor = null;

async function load() {
  const mod = await import(cfg.specifier);
  const tf = mod && typeof mod.pipeline === "function" ? mod : mod?.default;
  if (!tf || typeof tf.pipeline !== "function") {
    throw new Error(`${cfg.specifier} has no pipeline() export`);
  }
  if (cfg.modelCacheDir) tf.env.cacheDir = cfg.modelCacheDir;
  if (cfg.allowRemoteModels === false) tf.env.allowRemoteModels = false;
  return tf.pipeline("feature-extraction", cfg.repo, {
    dtype: cfg.dtype,
    revision: cfg.revision,
  });
}

parentPort.on("message", async (msg) => {
  const { id, texts } = msg;
  try {
    extractor ??= load();
    const fx = await extractor;
    const r = await fx(texts, { pooling: "mean", normalize: true });
    parentPort.postMessage({ id, vectors: r.tolist() });
  } catch (exc) {
    // The caller stops using this worker and repeats the call on the main
    // thread (see `createTransformersEmbedder`).
    parentPort.postMessage({
      id,
      error: exc instanceof Error ? (exc.stack ?? exc.message) : String(exc),
    });
  }
});
