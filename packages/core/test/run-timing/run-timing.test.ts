import { describe, expect, it } from "vitest";
import {
  CLI_PHASES,
  CLI_TIMING_COUNTERS,
  GATE_STAGES,
  parseCliTiming,
  parseGateStages,
  parseRunTiming,
} from "../../src/run-timing/index.js";

describe("run timing (#570): numbers only", () => {
  it("keeps the known phases, counters and G1..G10 stages, rounded", () => {
    const cli = { phases_ms: { seeds: 10.6, ancestors: 20 }, s2_429: 3, s2_http_ms: 1500.4 };
    expect(parseRunTiming({ cli, gate_stages_ms: { G1: 1, G10: 2.5 } })).toEqual({
      cli: { phases_ms: { seeds: 11, ancestors: 20 }, s2_429: 3, s2_http_ms: 1500 },
      gate_stages_ms: { G1: 1, G10: 3 },
    });
    expect(GATE_STAGES).toEqual(["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10"]);
    expect(CLI_PHASES.length).toBeGreaterThan(3);
    expect(CLI_TIMING_COUNTERS).toContain("s2_429");
  });

  it("never carries a string (URL, key, header value) or an unknown key", () => {
    const secret = "https://api.example.org/x?api_key=sk-SECRET";
    const out = parseRunTiming({
      cli: {
        phases_ms: { seeds: 1, [secret]: 2, ancestors: secret },
        s2_429: secret,
        "retry-after": "Bearer SECRET",
        url: secret,
        arxiv_pages: 4,
      },
      gate_stages_ms: { G1: secret, G2: 7, [secret]: 1 },
      note: secret,
    });
    expect(out).toEqual({
      cli: { phases_ms: { seeds: 1 }, arxiv_pages: 4 },
      gate_stages_ms: { G2: 7 },
    });
    expect(JSON.stringify(out)).not.toMatch(/SECRET|http|Bearer|[A-Za-z]:\/\//);
  });

  it("drops negative, non-finite and implausibly large numbers; empty = null", () => {
    expect(parseCliTiming({ s2_429: -1, s2_http_ms: Number.NaN, arxiv_pages: 1e12 })).toBeNull();
    for (const bad of [null, 1, "x", [], {}]) {
      expect(parseRunTiming(bad), JSON.stringify(bad)).toBeNull();
      expect(parseGateStages(bad)).toBeNull();
    }
  });
});
