/** #758 (design 56 §1.3): the image-build model bake. */
import { describe, expect, it } from "vitest";
import {
  bakeTopicModel,
  runBakeTopicModelCli,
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
      { modelCacheDir: "/m" },
      { modelCacheDir: "/m", allowRemoteModels: false },
    ]);
  });

  it("fails on an empty vector and on bad arguments", async () => {
    expect(await runBakeTopicModelCli(["/m"], fakeFactory([], 0))).toBe(1);
    expect(await runBakeTopicModelCli([], fakeFactory([]))).toBe(2);
    expect(await runBakeTopicModelCli(["/m", "--online"], fakeFactory([]))).toBe(2);
    expect(await runBakeTopicModelCli(["/m", "--offline"], fakeFactory([]))).toBe(0);
  });
});
