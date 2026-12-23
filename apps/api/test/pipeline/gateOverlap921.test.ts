// #921 (#918 review follow-ups), as the pipeline Worker sees them:
//  - the start body's `gate.overlap` (optional boolean; `false` = the
//    sequential path) → the wrapper's PAPERPILOT_RUN_GATE_OVERLAP=off (names
//    pinned to the wrapper's), nothing for the default;
//  - the summary's `gate_verdict.overlap` / `retried` / `wait_ms`: all three
//    or none (older wrappers), typed, consistent, still under 1 KiB.

import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  PIPELINE_GATE_OVERLAP_ENV,
  PIPELINE_GATE_OVERLAP_OFF,
  type PipelineEnv,
  type PipelineRunSpec,
  parseGateRequest,
  parseRunSpec,
  pipelineContainerEnv,
} from "../../src/pipeline/container-env.js";
import { type GateVerdictSummary, parseGateVerdictSummary } from "../../src/pipeline/run-result.js";

vi.setConfig({ testTimeout: 60_000 });

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const ENV: PipelineEnv = {
  PACER_TOKEN: "pacer-secret-EEEE5555",
  EGRESS_PACER_ORIGIN: "https://paperpilot-themes.example.workers.dev",
};
const TIP = "a1".repeat(20);
const TREE = "b2".repeat(20);
const BASE_BODY = { runId: "gate-921", lane: "background", args: ["--theme", "X"] };

interface WrapperGate {
  RUN_GATE_OVERLAP_ENV: string;
  RUN_GATE_OVERLAP_OFF: string;
  gateOverlapEnabled(env: Record<string, string | undefined>): boolean;
  gateVerdictSummary(
    verdict: unknown,
    ms: number,
    reason: string | null,
    phases?: Record<string, number | null>,
    shape?: { overlap: boolean; retried: boolean; wait_ms: number | null },
  ): GateVerdictSummary;
}
const wrapper = async () =>
  (await import(
    /* @vite-ignore */ pathToFileURL(
      join(repoRoot, "apps/pipeline/src/lineage/theme/containerGate.ts"),
    ).href
  )) as WrapperGate;

const verdict: GateVerdictSummary = {
  verdict: "pass",
  mode: "publish",
  failures: 0,
  attributed: 0,
  first_failed: null,
  changed: true,
  tree: TREE,
  files_sha256: "0".repeat(64),
  ms: 120_000,
  reason: null,
  tarball_bytes: 105_124_103,
  unpacked_bytes: 353_157_120,
  fetch_ms: 18_000,
  restore_ms: 30_000,
  gate_ms: 119_000,
};

describe("#921: the start's overlap switch", () => {
  it("parses an optional boolean overlap; false is kept, true / absent are the default", () => {
    expect(parseGateRequest({ tip: TIP, tree: TREE })).toEqual({ tip: TIP, tree: TREE });
    expect(parseGateRequest({ tip: TIP, tree: TREE, overlap: true })).toEqual({
      tip: TIP,
      tree: TREE,
    });
    expect(parseGateRequest({ tip: TIP, tree: TREE, overlap: false })).toEqual({
      tip: TIP,
      tree: TREE,
      overlap: false,
    });
    for (const bad of ["false", 0, null, "off"])
      expect(parseGateRequest({ tip: TIP, tree: TREE, overlap: bad }), String(bad)).toBeNull();
    expect(parseGateRequest({ tip: TIP, overlap: false })).toBeNull();
    expect(parseGateRequest({ tip: TIP, tree: TREE, overlap: false, x: 1 })).toBeNull();
    expect(parseRunSpec({ ...BASE_BODY, gate: { tip: TIP, tree: TREE, overlap: 1 } })).toEqual({
      ok: false,
      error: "invalid_gate",
    });
  });

  it("overlap false → PAPERPILOT_RUN_GATE_OVERLAP=off (names pinned to the wrapper's); default → unset", async () => {
    const w = await wrapper();
    expect(PIPELINE_GATE_OVERLAP_ENV).toBe(w.RUN_GATE_OVERLAP_ENV);
    expect(PIPELINE_GATE_OVERLAP_OFF).toBe(w.RUN_GATE_OVERLAP_OFF);
    expect(PIPELINE_GATE_OVERLAP_ENV.startsWith("PAPERPILOT_RUN_")).toBe(true);
    const specOf = (gate: unknown) =>
      (parseRunSpec({ ...BASE_BODY, gate }) as { spec: PipelineRunSpec }).spec;
    const off = pipelineContainerEnv(ENV, specOf({ tip: TIP, tree: TREE, overlap: false }));
    expect(off.ok && off.env[PIPELINE_GATE_OVERLAP_ENV]).toBe(PIPELINE_GATE_OVERLAP_OFF);
    expect(off.ok && w.gateOverlapEnabled(off.env)).toBe(false);
    for (const gate of [
      { tip: TIP, tree: TREE },
      { tip: TIP, tree: TREE, overlap: true },
    ]) {
      const on = pipelineContainerEnv(ENV, specOf(gate));
      expect(on.ok && Object.hasOwn(on.env, PIPELINE_GATE_OVERLAP_ENV)).toBe(false);
      expect(on.ok && w.gateOverlapEnabled(on.env)).toBe(true);
    }
  });
});

describe("#921: gate_verdict overlap / retried / wait_ms", () => {
  it("accepts all three or none; refuses a partial or inconsistent set", () => {
    expect(parseGateVerdictSummary(verdict)).toEqual(verdict);
    const shaped = { ...verdict, overlap: true, retried: false, wait_ms: 1_200 };
    expect(parseGateVerdictSummary(shaped)).toEqual(shaped);
    for (const ok of [
      { ...verdict, overlap: false, retried: false, wait_ms: null },
      { ...verdict, overlap: true, retried: true, wait_ms: 0 },
      { ...verdict, overlap: true, retried: false, wait_ms: null },
    ])
      expect(parseGateVerdictSummary(ok), JSON.stringify(ok)).toEqual(ok);
    for (const bad of [
      { ...verdict, overlap: true },
      { ...verdict, overlap: true, retried: false },
      { ...verdict, retried: false, wait_ms: 1 },
      { ...verdict, overlap: "yes", retried: false, wait_ms: 1 },
      { ...verdict, overlap: true, retried: 0, wait_ms: 1 },
      { ...verdict, overlap: true, retried: false, wait_ms: -1 },
      { ...verdict, overlap: true, retried: false, wait_ms: 1.5 },
      { ...verdict, overlap: true, retried: false, wait_ms: 99_999_999_999 },
      { ...verdict, overlap: false, retried: true, wait_ms: null },
      { ...verdict, overlap: false, retried: false, wait_ms: 5 },
      { ...verdict, overlap: true, retried: true, wait_ms: null },
      { ...verdict, overlap: true, retried: false, wait_ms: 1, extra: 1 },
    ])
      expect(parseGateVerdictSummary(bad), JSON.stringify(bad)).toBeNull();
  });

  it("the wrapper's summaries parse unchanged; the largest stays under 1 KiB", async () => {
    const w = await wrapper();
    const phases = {
      tarball_bytes: 4 * 1024 * 1024 * 1024,
      unpacked_bytes: 4 * 1024 * 1024 * 1024,
      fetch_ms: 10_800_000,
      restore_ms: 10_800_000,
      gate_ms: null,
    };
    for (const s of [
      w.gateVerdictSummary(null, 10, "fetch_failed"),
      w.gateVerdictSummary(null, 10, "no_output", undefined, {
        overlap: true,
        retried: false,
        wait_ms: null,
      }),
      w.gateVerdictSummary(null, 10_800_000, "timed_out", phases, {
        overlap: true,
        retried: true,
        wait_ms: 10_800_000,
      }),
    ]) {
      expect(Object.keys(s)).toEqual(expect.arrayContaining(["overlap", "retried", "wait_ms"]));
      expect(parseGateVerdictSummary(s), JSON.stringify(s)).toEqual(s);
    }
    const max = {
      ...verdict,
      verdict: "fail" as const,
      failures: 1_000_000,
      attributed: 1_000_000,
      first_failed: "input" as const,
      tree: "f".repeat(40),
      files_sha256: "f".repeat(64),
      ms: 10_800_000,
      tarball_bytes: 4 * 1024 * 1024 * 1024,
      unpacked_bytes: 4 * 1024 * 1024 * 1024,
      fetch_ms: 10_800_000,
      restore_ms: 10_800_000,
      gate_ms: 10_800_000,
      overlap: false,
      retried: false,
      wait_ms: 10_800_000,
    };
    // (not consistent — overlap false with a wait — but the longest shape)
    expect(new TextEncoder().encode(JSON.stringify(max)).byteLength).toBeLessThanOrEqual(1024);
    const maxOk = { ...max, overlap: true, retried: false };
    expect(parseGateVerdictSummary(maxOk)).toEqual(maxOk);
  });
});
