/**
 * #860: the image smoke checks the model's NUMBERS against vectors pinned
 * from a GitHub ubuntu runner, not only that the model loads. The fixture is
 * for the pinned model and texts; the comparison and the CLI's exit codes.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { EMBEDDING_DRIFT_WARN } from "../../../src/lineage/theme/embeddingDrift.js";
import {
  compareToReference,
  main,
  parseReferenceFixture,
  REFERENCE_FIXTURE,
  REFERENCE_TEXTS,
  REFERENCE_TOLERANCE,
} from "../../../src/lineage/theme/embeddingReferenceCli.js";
import {
  TOPIC_EMBEDDING_BATCH_SIZE,
  TOPIC_EMBEDDING_DIMS,
  TOPIC_EMBEDDING_MODEL,
  type TopicEmbedder,
} from "../../../src/lineage/theme/topicEmbedding.js";

const fixture = parseReferenceFixture(JSON.parse(readFileSync(REFERENCE_FIXTURE, "utf-8")));

function embedderOf(vectors: number[][]): TopicEmbedder {
  return {
    model: TOPIC_EMBEDDING_MODEL.repo,
    revision: TOPIC_EMBEDDING_MODEL.revision,
    queryPrefix: TOPIC_EMBEDDING_MODEL.queryPrefix,
    embed: async (texts) => {
      expect(texts).toEqual(REFERENCE_TEXTS);
      return vectors.map((v) => [...v]);
    },
  };
}

describe("#860: the pinned runner reference", () => {
  it("is the pinned model's vectors for the fixed texts, computed on a GitHub runner", () => {
    expect(fixture.model).toBe(TOPIC_EMBEDDING_MODEL.repo);
    expect(fixture.revision).toBe(TOPIC_EMBEDDING_MODEL.revision);
    expect(fixture.dtype).toBe(TOPIC_EMBEDDING_MODEL.dtype);
    // #870: computed one text per model batch, like the live embedder.
    expect(fixture.batch_size).toBe(1);
    expect(fixture.batch_size).toBe(TOPIC_EMBEDDING_BATCH_SIZE);
    expect(fixture.generated_on).toMatch(/^GitHub ubuntu-latest runner, https:\/\/github\.com\//);
    expect(fixture.vectors).toHaveLength(REFERENCE_TEXTS.length);
    for (const v of fixture.vectors) {
      expect(v).toHaveLength(TOPIC_EMBEDDING_DIMS);
      // the model's output is L2-normalised
      expect(Math.abs(Math.sqrt(v.reduce((a, b) => a + b * b, 0)) - 1)).toBeLessThan(1e-5);
    }
    // The query text carries bge's query prefix, like the theme query.
    expect(REFERENCE_TEXTS[0]?.startsWith(TOPIC_EMBEDDING_MODEL.queryPrefix)).toBe(true);
    // Same thresholds as the replay drift report's warning.
    expect(REFERENCE_TOLERANCE).toEqual(EMBEDDING_DRIFT_WARN);
  });

  it("a fixture for another model, other texts or a wrong shape is refused", () => {
    const bad = [
      { ...fixture, revision: "0".repeat(40) },
      { ...fixture, texts: [...fixture.texts].reverse() },
      { ...fixture, vectors: fixture.vectors.slice(1) },
      { ...fixture, vectors: fixture.vectors.map((v) => v.slice(1)) },
      { ...fixture, generated_on: "" },
      // #870: a pre-#870 (v1) reference, or one computed in a batch of 5.
      { ...fixture, schema: "paperpilot-topic-embedding-reference-v1" },
      { ...fixture, batch_size: 5 },
    ];
    for (const b of bad) expect(() => parseReferenceFixture(b)).toThrow(/reference fixture/);
  });

  it("compareToReference: max |diff| and min cosine against the tolerance", () => {
    const same = compareToReference(fixture.vectors, fixture.vectors);
    expect(same).toEqual({ max_abs_diff: 0, min_cosine: expect.closeTo(1, 12), ok: true });
    const nudged = fixture.vectors.map((v) => v.map((x, i) => (i === 5 ? x + 5e-4 : x)));
    expect(compareToReference(fixture.vectors, nudged).ok).toBe(true);
    // A Mac (arm64) computed differences of ~5e-3: beyond tolerance.
    const far = fixture.vectors.map((v) => v.map((x, i) => (i === 5 ? x + 5e-3 : x)));
    const r = compareToReference(fixture.vectors, far);
    expect(r.ok).toBe(false);
    expect(r.max_abs_diff).toBeCloseTo(5e-3, 8);
    expect(compareToReference(fixture.vectors, fixture.vectors.slice(1)).ok).toBe(false);
  });

  it("CLI --check: 0 within tolerance, 1 beyond it or when the model fails, 2 on bad usage", async () => {
    const lines: string[] = [];
    const out = (l: string) => lines.push(l);
    expect(await main(["--check"], { embedder: () => embedderOf(fixture.vectors), out })).toBe(0);
    expect(lines.at(-1)).toMatch(/-> ok$/);
    const far = fixture.vectors.map((v) => v.map((x) => x * 0.9 + 0.01));
    expect(await main(["--check"], { embedder: () => embedderOf(far), out })).toBe(1);
    expect(lines.at(-1)).toMatch(/BEYOND TOLERANCE/);
    const broken: TopicEmbedder = {
      ...embedderOf(fixture.vectors),
      embed: async () => {
        throw new Error("no model files");
      },
    };
    expect(await main(["--check"], { embedder: () => broken, out })).toBe(1);
    expect(await main([], { out })).toBe(2);
    expect(await main(["--check", "--write", "x.json"], { out })).toBe(2);
    expect(await main(["--check", "--fixture", "/nonexistent.json"], { out })).toBe(2);
  });
});
