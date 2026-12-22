/**
 * #860 (design 56 stage 2, follow-up to #857): the run summary of a
 * snapshot replay carries `embedding_drift` — the Container's own model
 * against the frozen vectors. Numbers and one boolean only, strictly
 * checked like every other summary key, shown on /status, and the wrapper's
 * largest possible block still fits the 1 KiB summary.
 */
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { type PipelineRunRecord, pipelineStatus } from "../../src/pipeline/container-run.js";
import {
  handleRunResult,
  parseEmbeddingDrift,
  parseRunSummary,
  RUN_SUMMARY_SCHEMA,
  type RunSummary,
} from "../../src/pipeline/run-result.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const SUMMARY: RunSummary = {
  schema: RUN_SUMMARY_SCHEMA,
  exitCode: 0,
  status: "ok",
  nodes: 15,
  edges: 51,
  gate: "blocked",
  duration: 156_600,
  restore: 520,
};
const DRIFT = {
  vectors: 812,
  recomputed: 0,
  max_abs_diff: 0.0003,
  min_cosine: 0.999993,
  gate_papers: 640,
  gate_changed: 1,
  warn: false,
  ms: 21_345,
};

describe("#860: summary `embedding_drift`", () => {
  it("accepts the drift block or null; older summaries (no key) still parse", () => {
    expect(parseRunSummary(SUMMARY)).toEqual(SUMMARY);
    expect(parseRunSummary({ ...SUMMARY, embedding_drift: DRIFT })).toEqual({
      ...SUMMARY,
      embedding_drift: DRIFT,
    });
    expect(parseRunSummary({ ...SUMMARY, embedding_drift: null })).toEqual({
      ...SUMMARY,
      embedding_drift: null,
    });
  });

  it("refuses anything else in the block (strict, numbers only)", () => {
    const bad: unknown[] = [
      "0.0003",
      [],
      { ...DRIFT, note: "x" },
      { ...DRIFT, vectors: -1 },
      { ...DRIFT, vectors: 1.5 },
      { ...DRIFT, max_abs_diff: Number.NaN },
      { ...DRIFT, max_abs_diff: -0.1 },
      { ...DRIFT, max_abs_diff: 3 },
      { ...DRIFT, min_cosine: 1.5 },
      { ...DRIFT, min_cosine: "1" },
      { ...DRIFT, warn: 1 },
      { ...DRIFT, gate_changed: 641 },
      { ...DRIFT, ms: 10 * 60 * 60_000 },
      Object.fromEntries(Object.entries(DRIFT).filter(([k]) => k !== "ms")),
    ];
    for (const b of bad) {
      expect(parseEmbeddingDrift(b), JSON.stringify(b)).toBeNull();
      expect(parseRunSummary({ ...SUMMARY, embedding_drift: b }), JSON.stringify(b)).toBeNull();
    }
  });

  it("/status shows it", async () => {
    const record: PipelineRunRecord = {
      runId: "r1",
      lane: "background",
      startedAt: 1,
      summary: { ...SUMMARY, embedding_drift: DRIFT },
    };
    const s = await pipelineStatus({
      container: { running: false },
      store: { get: async () => record },
    });
    expect(s.summary).toMatchObject({ restore: 520, embedding_drift: DRIFT });
    const without = await pipelineStatus({
      container: { running: false },
      store: { get: async () => ({ ...record, summary: SUMMARY }) },
    });
    expect(without.summary).not.toHaveProperty("embedding_drift");
  });

  it("the wrapper's largest drift summary passes the Worker's parser and size cap", async () => {
    const wrapper = (await import(
      /* @vite-ignore */ pathToFileURL(
        join(repoRoot, "apps/pipeline/src/lineage/theme/containerRunCli.ts"),
      ).href
    )) as {
      buildRunSummary: (i: Record<string, unknown>) => Record<string, unknown>;
    };
    const max = {
      vectors: 999_999,
      recomputed: 999_999,
      max_abs_diff: 0.000123457,
      min_cosine: -0.999999,
      gate_papers: 999_999,
      gate_changed: 999_999,
      warn: true,
      ms: 5_399_999,
    };
    const summary = wrapper.buildRunSummary({
      exitCode: 255,
      durationMs: 5_399_999,
      restoreMs: 1_799_999,
      embeddingDrift: max,
      result: { status: "regression_refused" },
    });
    expect(summary.embedding_drift).toEqual(max);
    expect(parseRunSummary(JSON.parse(JSON.stringify(summary)))).not.toBeNull();
    let stored: RunSummary | null = null;
    const res = await handleRunResult(
      new Request("http://run-result.paperpilot.internal/v1/summary", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(summary),
      }),
      { doId: "d", runId: "r" },
      async (_p, s) => {
        stored = s;
        return { ok: true };
      },
    );
    expect(res.status).toBe(204);
    expect((stored as RunSummary | null)?.embedding_drift).toEqual(max);
  });
});
