/**
 * #864 (design 56 stage 2, follow-up to #860): the run summary of a
 * snapshot replay also carries `batch_sensitivity` — the same texts one per
 * batch vs the run's batches on the Container. Numbers only, strictly
 * checked, shown on /status, and the wrapper's largest drift AND
 * sensitivity blocks together still fit the 1 KiB summary.
 */
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { type PipelineRunRecord, pipelineStatus } from "../../src/pipeline/container-run.js";
import {
  handleRunResult,
  parseBatchSensitivity,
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
const SENS = {
  batches: 14,
  multi: 9,
  max_abs_diff: 0.0201,
  min_cosine: 0.99612,
  gate_changed: 1,
  ms: 30_512,
};

describe("#864: summary `batch_sensitivity`", () => {
  it("accepts the block or null; summaries without it still parse", () => {
    expect(parseRunSummary(SUMMARY)).toEqual(SUMMARY);
    expect(parseRunSummary({ ...SUMMARY, batch_sensitivity: SENS })).toEqual({
      ...SUMMARY,
      batch_sensitivity: SENS,
    });
    expect(parseRunSummary({ ...SUMMARY, batch_sensitivity: null })).toEqual({
      ...SUMMARY,
      batch_sensitivity: null,
    });
  });

  it("refuses anything else in the block (strict, numbers only)", () => {
    const bad: unknown[] = [
      "0.02",
      [],
      { ...SENS, note: "x" },
      { ...SENS, batches: -1 },
      { ...SENS, multi: 1.5 },
      { ...SENS, multi: 15 },
      { ...SENS, max_abs_diff: Number.NaN },
      { ...SENS, max_abs_diff: 3 },
      { ...SENS, min_cosine: 1.5 },
      { ...SENS, gate_changed: "1" },
      { ...SENS, ms: 10 * 60 * 60_000 },
      Object.fromEntries(Object.entries(SENS).filter(([k]) => k !== "multi")),
    ];
    for (const b of bad) {
      expect(parseBatchSensitivity(b), JSON.stringify(b)).toBeNull();
      expect(parseRunSummary({ ...SUMMARY, batch_sensitivity: b }), JSON.stringify(b)).toBeNull();
    }
  });

  it("/status shows it", async () => {
    const record: PipelineRunRecord = {
      runId: "r1",
      lane: "background",
      startedAt: 1,
      summary: { ...SUMMARY, batch_sensitivity: SENS },
    };
    const s = await pipelineStatus({
      container: { running: false },
      store: { get: async () => record },
    });
    expect(s.summary).toMatchObject({ batch_sensitivity: SENS });
    const without = await pipelineStatus({
      container: { running: false },
      store: { get: async () => ({ ...record, summary: SUMMARY }) },
    });
    expect(without.summary).not.toHaveProperty("batch_sensitivity");
  });

  it("the wrapper's largest drift + sensitivity summary passes the Worker's parser and size cap", async () => {
    const wrapper = (await import(
      /* @vite-ignore */ pathToFileURL(
        join(repoRoot, "apps/pipeline/src/lineage/theme/containerRunCli.ts"),
      ).href
    )) as {
      buildRunSummary: (i: Record<string, unknown>) => Record<string, unknown>;
    };
    // Worst case (#865 follow-up): every field at the longest value the
    // Worker's parser accepts. Floats carry 6 significant digits (the
    // wrapper's rounding); pick the longest JSON form of such a number.
    const sixDigits = (sign: number) =>
      Array.from({ length: 30 }, (_, e) => Number((sign * 1.23457 * 10 ** -e).toPrecision(6)));
    const longest = (xs: number[]) =>
      xs.reduce((a, b) => (JSON.stringify(b).length > JSON.stringify(a).length ? b : a));
    const maxDiff = longest(sixDigits(1).filter((x) => x <= 2));
    const minCos = longest(sixDigits(-1).filter((x) => x >= -1));
    expect(JSON.stringify(maxDiff).length).toBeGreaterThanOrEqual(13);
    const maxCount = 1_000_000;
    const maxMs = 2 * 90 * 60_000;
    const drift = {
      vectors: maxCount,
      recomputed: maxCount,
      max_abs_diff: maxDiff,
      min_cosine: minCos,
      gate_papers: maxCount,
      gate_changed: maxCount,
      warn: false,
      ms: maxMs,
    };
    const sens = {
      batches: maxCount,
      multi: maxCount,
      max_abs_diff: maxDiff,
      min_cosine: minCos,
      gate_changed: maxCount,
      ms: maxMs,
    };
    const built = wrapper.buildRunSummary({
      exitCode: 255,
      durationMs: maxMs,
      restoreMs: 30 * 60_000,
      embeddingDrift: drift,
      batchSensitivity: sens,
      result: { status: "degraded_classification" },
    });
    expect(built.batch_sensitivity).toEqual(sens);
    // buildRunSummary fills nodes/edges/gate only from a written lineage:
    // set them to their longest accepted values here.
    const summary = { ...built, nodes: maxCount, edges: maxCount, gate: "unaudited" };
    const body = JSON.stringify(summary);
    expect(new TextEncoder().encode(body).length).toBeLessThanOrEqual(1024);
    expect(parseRunSummary(JSON.parse(body))).not.toBeNull();
    let stored: RunSummary | null = null;
    const res = await handleRunResult(
      new Request("http://run-result.paperpilot.internal/v1/summary", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      }),
      { doId: "d", runId: "r" },
      async (_p, s) => {
        stored = s;
        return { ok: true };
      },
    );
    expect(res.status).toBe(204);
    expect((stored as RunSummary | null)?.batch_sensitivity).toEqual(sens);
    expect((stored as RunSummary | null)?.embedding_drift).toEqual(drift);
  });
});
