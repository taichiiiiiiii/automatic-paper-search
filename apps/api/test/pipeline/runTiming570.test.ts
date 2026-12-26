/** #570: the run summary's `timing` is kept, numbers only. */
import { CLI_PHASES, CLI_TIMING_COUNTERS, GATE_STAGES } from "@paperpilot/core/run-timing";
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
    // ~900 bytes stay free for gate_verdict / drift / sensitivity (#884, #889)
    expect(JSON.stringify(summary).length).toBeLessThan(MAX_SUMMARY_BYTES - 900);
  });
});
