/** #758 (design 56 §1.3): the image-build model bake. */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  bakeTopicModel,
  runBakeTopicModelCli,
  STDERR_LOGGER,
  TOPIC_MODEL_FILE_SHA256,
  topicModelFilePath,
  verifyTopicModelFiles,
} from "../../../src/lineage/theme/bakeTopicModelCli.js";
import type { TransformersEmbedderOptions } from "../../../src/lineage/theme/topicEmbedding.js";

function fakeFactory(seen: TransformersEmbedderOptions[], dims = 384) {
  return (options: TransformersEmbedderOptions) => {
    seen.push(options);
    return {
      model: "m",
      revision: "r",
      queryPrefix: "",
      embed: async (texts: readonly string[]) => texts.map(() => new Array<number>(dims).fill(0)),
    };
  };
}

describe("bakeTopicModel (#758)", () => {
  it("loads into the given dir; --offline disables remote models", async () => {
    const seen: TransformersEmbedderOptions[] = [];
    expect(await bakeTopicModel("/m", false, fakeFactory(seen))).toBe(384);
    expect(await bakeTopicModel("/m", true, fakeFactory(seen))).toBe(384);
    expect(seen).toEqual([
      { modelCacheDir: "/m", logger: STDERR_LOGGER },
      { modelCacheDir: "/m", allowRemoteModels: false, logger: STDERR_LOGGER },
    ]);
  });

  it("#776 follow-up: passes a logger to the embedder (worker fallback is visible)", async () => {
    const seen: TransformersEmbedderOptions[] = [];
    const warns: string[] = [];
    await bakeTopicModel("/m", true, fakeFactory(seen), { warn: (m) => warns.push(m) });
    seen[0]?.logger?.warn?.("embedding worker failed");
    expect(warns).toEqual(["embedding worker failed"]);
  });

  it("fails on an empty vector and on bad arguments", async () => {
    const ok = () => {};
    expect(await runBakeTopicModelCli(["/m"], fakeFactory([], 0), ok)).toBe(1);
    expect(await runBakeTopicModelCli([], fakeFactory([]), ok)).toBe(2);
    expect(await runBakeTopicModelCli(["/m", "--online"], fakeFactory([]), ok)).toBe(2);
    expect(await runBakeTopicModelCli(["/m", "--offline"], fakeFactory([]), ok)).toBe(0);
  });

  it("#758 hardening: fails the bake when a model file is missing or its sha256 differs", async () => {
    // Real verifier, no files under /m: the bake must fail.
    expect(await runBakeTopicModelCli(["/m-missing"], fakeFactory([]))).toBe(1);

    const dir = mkdtempSync(join(tmpdir(), "bake-sha-"));
    const contents: Record<string, string> = { "config.json": "{}", "onnx/model.onnx": "W" };
    const expected: Record<string, string> = {};
    for (const [file, body] of Object.entries(contents)) {
      const p = topicModelFilePath(dir, file);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, body);
      expected[file] = createHash("sha256").update(body).digest("hex");
    }
    expect(() => verifyTopicModelFiles(dir, expected)).not.toThrow();
    writeFileSync(topicModelFilePath(dir, "onnx/model.onnx"), "tampered");
    expect(() => verifyTopicModelFiles(dir, expected)).toThrow(/onnx\/model\.onnx: sha256 /);
    expect(() => verifyTopicModelFiles(dir)).toThrow(/tokenizer\.json: missing/);
    // Path layout of a pinned revision: <cache>/<repo>/<revision>/<file>.
    expect(topicModelFilePath("/c", "config.json")).toMatch(
      /^\/c\/Xenova\/bge-small-en-v1\.5\/[0-9a-f]{40}\/config\.json$/,
    );
    expect(Object.keys(TOPIC_MODEL_FILE_SHA256)).toContain("onnx/model_quantized.onnx");
    for (const sha of Object.values(TOPIC_MODEL_FILE_SHA256)) expect(sha).toMatch(/^[0-9a-f]{64}$/);
  });
});
