/**
 * #860: the image smoke checks the model's NUMBERS against vectors pinned
 * from a GitHub ubuntu runner, not only that the model loads. The fixture is
 * for the pinned model and texts; the comparison and the CLI's exit codes.
 * #902: one reference per int8 kernel class of the CPU (VNNI vs saturating
 * VPMADDUBSW); the check uses this machine's class.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EMBEDDING_DRIFT_WARN } from "../../../src/lineage/theme/embeddingDrift.js";
import {
  compareToReference,
  INT8_KERNEL_CLASSES,
  type Int8KernelClass,
  int8KernelClass,
  main,
  parseReferenceFixture,
  REFERENCE_FIXTURE,
  REFERENCE_TEXTS,
  REFERENCE_TOLERANCE,
  type ReferenceVectors,
} from "../../../src/lineage/theme/embeddingReferenceCli.js";
import {
  TOPIC_EMBEDDING_BATCH_SIZE,
  TOPIC_EMBEDDING_DIMS,
  TOPIC_EMBEDDING_MODEL,
  type TopicEmbedder,
} from "../../../src/lineage/theme/topicEmbedding.js";

const raw = parseReferenceFixture(JSON.parse(readFileSync(REFERENCE_FIXTURE, "utf-8")));
const vnni = raw.references["x64-vnni"] as ReferenceVectors;
const maddubs = raw.references["x64-maddubs"] as ReferenceVectors;
/** The v2-shaped view the #860 cases below were written against. */
const fixture = { ...raw, generated_on: vnni.generated_on, vectors: vnni.vectors };
const VNNI = { kernel: "x64-vnni" as Int8KernelClass, cpu: "Intel(R) Xeon(R) 6975P-C" };
const MADDUBS = {
  kernel: "x64-maddubs" as Int8KernelClass,
  cpu: "AMD EPYC 7763 64-Core Processor",
};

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
    // #902: both int8 kernel classes the GitHub runners have.
    expect(Object.keys(raw.references).sort()).toEqual([...INT8_KERNEL_CLASSES].sort());
    for (const ref of [vnni, maddubs]) {
      expect(ref.generated_on).toMatch(/^GitHub ubuntu-latest runner, https:\/\/github\.com\//);
      expect(ref.vectors).toHaveLength(REFERENCE_TEXTS.length);
      for (const v of ref.vectors) {
        expect(v).toHaveLength(TOPIC_EMBEDDING_DIMS);
        // the model's output is L2-normalised
        expect(Math.abs(Math.sqrt(v.reduce((a, b) => a + b * b, 0)) - 1)).toBeLessThan(1e-5);
      }
    }
    // The query text carries bge's query prefix, like the theme query.
    expect(REFERENCE_TEXTS[0]?.startsWith(TOPIC_EMBEDDING_MODEL.queryPrefix)).toBe(true);
    // Same thresholds as the replay drift report's warning.
    expect(REFERENCE_TOLERANCE).toEqual(EMBEDDING_DRIFT_WARN);
  });

  it("a fixture for another model, other texts or a wrong shape is refused", () => {
    const bad = [
      { ...raw, revision: "0".repeat(40) },
      { ...raw, texts: [...raw.texts].reverse() },
      { ...raw, references: { "x64-vnni": { ...vnni, vectors: vnni.vectors.slice(1) } } },
      {
        ...raw,
        references: { "x64-vnni": { ...vnni, vectors: vnni.vectors.map((v) => v.slice(1)) } },
      },
      { ...raw, references: { "x64-vnni": { ...vnni, generated_on: "" } } },
      { ...raw, references: { "x64-vnni": { ...vnni, cpu: "" } } },
      // #902: no reference at all, or an unknown kernel class.
      { ...raw, references: {} },
      { ...raw, references: { "arm64-neon": vnni } },
      // #870 / #902: a v2 reference (one vector set, no kernel class).
      { ...fixture, schema: "paperpilot-topic-embedding-reference-v2" },
      { ...raw, batch_size: 5 },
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
    expect(
      await main(["--check"], { embedder: () => embedderOf(fixture.vectors), out, kernel: VNNI }),
    ).toBe(0);
    expect(lines.at(-2)).toMatch(/-> ok$/);
    const far = fixture.vectors.map((v) => v.map((x) => x * 0.9 + 0.01));
    expect(await main(["--check"], { embedder: () => embedderOf(far), out, kernel: VNNI })).toBe(1);
    expect(lines.at(-2)).toMatch(/BEYOND TOLERANCE/);
    const broken: TopicEmbedder = {
      ...embedderOf(fixture.vectors),
      embed: async () => {
        throw new Error("no model files");
      },
    };
    expect(await main(["--check"], { embedder: () => broken, out, kernel: VNNI })).toBe(1);
    expect(await main([], { out })).toBe(2);
    expect(await main(["--check", "--write", "x.json"], { out })).toBe(2);
    expect(await main(["--check", "--fixture", "/nonexistent.json"], { out })).toBe(2);
  });
});

/** /proc/cpuinfo of the runner jobs of run 51377072864 (flags trimmed). */
const cpuinfo = (model: string, flags: string) =>
  `processor\t: 0\nvendor_id\t: x\nmodel name\t: ${model}\nflags\t\t: fpu sse2 ${flags} rdrand\n\nprocessor\t: 1\n`;

describe("#902: the reference of this CPU's int8 kernel class", () => {
  it("int8KernelClass: VNNI / AMX = exact, AVX2 without them = saturating, else none", () => {
    // Measured (MatMulInteger probe with the pinned onnxruntime-node: 255 x
    // 127 over K=64 gave the exact 2072640 on the first group and the
    // pair-saturated 1048544 on the second).
    expect(
      int8KernelClass(
        cpuinfo(
          "Intel(R) Xeon(R) 6975P-C",
          "avx2 avx512f avx512bw avx512_vnni avx_vnni amx_tile amx_int8",
        ),
        "x64",
      ),
    ).toBe("x64-vnni");
    expect(
      int8KernelClass(
        cpuinfo(
          "Intel(R) Xeon(R) Platinum 8370C CPU @ 2.80GHz",
          "avx2 avx512f avx512bw avx512_vnni",
        ),
        "x64",
      ),
    ).toBe("x64-vnni");
    expect(
      int8KernelClass(
        cpuinfo("AMD EPYC 9V45 96-Core Processor", "avx2 avx512f avx512bw avx512_vnni avx_vnni"),
        "x64",
      ),
    ).toBe("x64-vnni");
    expect(
      int8KernelClass(
        cpuinfo("AMD EPYC 9V74 80-Core Processor", "avx2 avx512f avx512bw avx512_vnni"),
        "x64",
      ),
    ).toBe("x64-vnni");
    expect(int8KernelClass(cpuinfo("AMD EPYC 7763 64-Core Processor", "avx2 fma"), "x64")).toBe(
      "x64-maddubs",
    );
    // The model name does not decide it: an EPYC 9V74 runner with AVX-512
    // masked by the hypervisor saturated (job 7).
    expect(int8KernelClass(cpuinfo("AMD EPYC 9V74 80-Core Processor", "avx2 fma"), "x64")).toBe(
      "x64-maddubs",
    );
    // AVX-512 without VNNI uses VPMADDUBSW too (onnxruntime's docs).
    expect(
      int8KernelClass(cpuinfo("Intel(R) Xeon(R) Gold 6148", "avx2 avx512f avx512bw"), "x64"),
    ).toBe("x64-maddubs");
    expect(int8KernelClass(cpuinfo("old", "sse4_2"), "x64")).toBeNull();
    expect(int8KernelClass(cpuinfo("Apple M2", "avx2 avx512_vnni"), "arm64")).toBeNull();
    expect(int8KernelClass(null, "x64")).toBeNull();
  });

  it("the two pinned classes differ by the measured 3.7e-3 (beyond the tolerance), so neither may stand in for the other", () => {
    const r = compareToReference(vnni.vectors, maddubs.vectors);
    expect(r.ok).toBe(false);
    expect(r.max_abs_diff).toBeCloseTo(3.705e-3, 5);
    expect(r.min_cosine).toBeCloseTo(0.99977, 5);
  });

  it("--check on a saturating runner passes against its own reference (the #902 failure), and reports the other class", async () => {
    const lines: string[] = [];
    const out = (l: string) => lines.push(l);
    // What an EPYC 7763 runner computes = the x64-maddubs reference.
    expect(
      await main(["--check"], {
        embedder: () => embedderOf(maddubs.vectors),
        out,
        kernel: MADDUBS,
      }),
    ).toBe(0);
    expect(lines[0]).toMatch(
      /on AMD EPYC 7763 .*\(int8 kernel x64-maddubs\) vs the x64-maddubs reference .* -> ok$/,
    );
    expect(lines[1]).toMatch(/\(report only\) vs the x64-vnni reference .*max \|diff\| 3\.70\de-3/);
    // Before #902 the same vectors were compared with the one (VNNI) set.
    expect(
      await main(["--check"], { embedder: () => embedderOf(maddubs.vectors), out, kernel: VNNI }),
    ).toBe(1);
    expect(lines.at(-2)).toMatch(/BEYOND TOLERANCE/);
  });

  it("--check fails when this CPU has no class or its class has no reference", async () => {
    const lines: string[] = [];
    const out = (l: string) => lines.push(l);
    const embedder = () => embedderOf(vnni.vectors);
    expect(await main(["--check"], { embedder, out, kernel: { kernel: null, cpu: "arm64" } })).toBe(
      1,
    );
    expect(lines.at(-1)).toMatch(/no int8 kernel class for this CPU \(arm64\)/);
    const dir = mkdtempSync(join(tmpdir(), "emb-ref-"));
    const only = join(dir, "only-vnni.json");
    writeFileSync(only, JSON.stringify({ ...raw, references: { "x64-vnni": vnni } }));
    expect(await main(["--check", "--fixture", only], { embedder, out, kernel: MADDUBS })).toBe(1);
    expect(lines.at(-1)).toMatch(/no reference for int8 kernel class x64-maddubs/);
  });

  it("--write adds this class's entry and keeps the base's others", async () => {
    const lines: string[] = [];
    const dir = mkdtempSync(join(tmpdir(), "emb-ref-"));
    const base = join(dir, "base.json");
    writeFileSync(base, JSON.stringify({ ...raw, references: { "x64-vnni": vnni } }));
    const outFile = join(dir, "new.json");
    expect(
      await main(["--write", outFile, "--fixture", base], {
        embedder: () => embedderOf(maddubs.vectors),
        out: (l) => lines.push(l),
        kernel: MADDUBS,
        generatedOn: "GitHub ubuntu-latest runner, https://github.com/x/y/actions/runs/1",
      }),
    ).toBe(0);
    const written = parseReferenceFixture(JSON.parse(readFileSync(outFile, "utf-8")));
    expect(written.references["x64-vnni"]).toEqual(vnni);
    expect(written.references["x64-maddubs"]).toMatchObject({
      cpu: MADDUBS.cpu,
      vectors: maddubs.vectors,
    });
  });
});
