/** #570: the run summary's `timing` is kept, numbers only. */
import {
  CLI_PHASES,
  CLI_TIMING_COUNTERS,
  CLI_TIMING_FIELDS_1161,
  GATE_STAGES,
} from "@paperpilot/core/run-timing";
import { describe, expect, it } from "vitest";
import {
  MAX_SUMMARY_BYTES,
  parseRunSummary,
  RUN_SUMMARY_SCHEMA,
  type RunSummary,
} from "../../src/pipeline/run-result.js";

const SUMMARY: RunSummary = {
  schema: RUN_SUMMARY_SCHEMA,
  exitCode: 0,
  status: "ok",
  nodes: 35,
  edges: 213,
  gate: "unaudited",
  duration: 354_300,
};

const all = <K extends string>(keys: readonly K[], v: number) =>
  Object.fromEntries(keys.map((k) => [k, v])) as Record<K, number>;

describe("parseRunSummary timing (#570)", () => {
  it("keeps the S2 429 count, the CLI stages and G1..G10", () => {
    const timing = {
      cli: { phases_ms: { seeds: 100, ancestors: 200 }, s2_429: 28, arxiv_pages: 10 },
      gate_stages_ms: all(GATE_STAGES, 7),
    };
    expect(parseRunSummary({ ...SUMMARY, timing })?.timing).toEqual(timing);
  });

  it("strings and unknown fields are never stored; the summary itself is kept", () => {
    const secret = "Bearer SECRET https://x/?key=1";
    const parsed = parseRunSummary({
      ...SUMMARY,
      timing: {
        cli: { s2_429: 1, url: secret, s2_requests: secret },
        gate_stages_ms: { G1: secret },
        header: secret,
      },
    });
    expect(parsed?.timing).toEqual({ cli: { s2_429: 1 } });
    expect(JSON.stringify(parsed)).not.toContain("SECRET");
    expect(parseRunSummary({ ...SUMMARY, timing: secret })).toEqual(SUMMARY);
    // other unknown top-level keys are still refused
    expect(parseRunSummary({ ...SUMMARY, note: secret })).toBeNull();
  });

  it("the largest timing next to the other blocks fits the body cap", () => {
    const big = 10_800_000;
    const summary = {
      ...SUMMARY,
      nodes: 1_000_000,
      edges: 1_000_000,
      timing: {
        cli: { phases_ms: all(CLI_PHASES, big), ...all(CLI_TIMING_COUNTERS, big) },
        gate_stages_ms: all(GATE_STAGES, big),
      },
    };
    expect(JSON.stringify(summary).length).toBeLessThan(MAX_SUMMARY_BYTES);
    // ...and with every other optional block at its largest at once. #1161:
    // the two replay reports below come from offline runs only, the S2 store
    // counters from networked ones only, so those counters are left out.
    const store: readonly string[] = CLI_TIMING_FIELDS_1161;
    const offlineCounters = CLI_TIMING_COUNTERS.filter((k) => !store.includes(k));
    const ms = 10_800_000;
    const bytes = 4 * 1024 * 1024 * 1024;
    const full = {
      ...summary,
      timing: {
        ...summary.timing,
        cli: { phases_ms: all(CLI_PHASES, big), ...all(offlineCounters, big) },
      },
      exitCode: 255,
      status: "degraded_classification",
      duration: ms,
      restore: 1_800_000,
      embedding_drift: {
        vectors: 1_000_000,
        recomputed: 1_000_000,
        max_abs_diff: 0.12345678901234568,
        min_cosine: -0.12345678901234568,
        gate_papers: 1_000_000,
        gate_changed: 1_000_000,
        warn: false,
        ms,
      },
      batch_sensitivity: {
        batches: 1_000_000,
        multi: 1_000_000,
        max_abs_diff: 0.12345678901234568,
        min_cosine: -0.12345678901234568,
        gate_changed: 1_000_000,
        ms,
      },
      gate_verdict: {
        verdict: "pass",
        mode: "publish",
        failures: 0,
        attributed: 0,
        first_failed: null,
        changed: false,
        tree: "a".repeat(40),
        files_sha256: "b".repeat(64),
        ms,
        reason: null,
        tarball_bytes: bytes,
        unpacked_bytes: bytes,
        fetch_ms: ms,
        restore_ms: ms,
        gate_ms: ms,
        overlap: true,
        retried: false,
        wait_ms: ms,
      },
    };
    expect(parseRunSummary(full)).toEqual(full);
    expect(JSON.stringify(full).length).toBeLessThan(MAX_SUMMARY_BYTES);
  });
});
