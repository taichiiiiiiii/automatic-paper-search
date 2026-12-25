// #884 (design 57 §12 PR8c): the Container gate on a shadow build, as the
// pipeline Worker sees it.
//  - the start body's `gate` ({tip, tree}, 40 hex each; never with
//    `snapshot`) → the wrapper's env (PAPERPILOT_RUN_GATE_*), the run record,
//    and the egress host codeload.github.com registered for THAT run only;
//  - the summary's `gate_verdict` (numbers, fixed enums, hex ids; strict)
//    → /status; the verdict JSON is an allow-listed output (`gate.json`).
// The wrapper's side is pinned to the same names/keys by importing it.

import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  PIPELINE_GATE_TIP_ENV,
  PIPELINE_GATE_TREE_ENV,
  type PipelineEnv,
  type PipelineRunSpec,
  parseRunSpec,
  pipelineContainerEnv,
} from "../../src/pipeline/container-env.js";
import {
  type ContainerControl,
  type PipelineRunRecord,
  pipelineStatus,
  type RunStore,
  recordRunSummary,
  startPipelineRun,
} from "../../src/pipeline/container-run.js";
import { PIPELINE_OUTPUT_FILES } from "../../src/pipeline/run-output.js";
import {
  GATE_ERROR_REASONS,
  GATE_SUMMARY_IDS,
  type GateVerdictSummary,
  parseGateVerdictSummary,
  parseRunSummary,
  RUN_SUMMARY_SCHEMA,
  type RunSummary,
} from "../../src/pipeline/run-result.js";

// The wrapper's gate module imports release/gate (a large graph): the first
// dynamic import can take seconds on a loaded runner.
vi.setConfig({ testTimeout: 60_000 });

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const PACER_ORIGIN = "https://paperpilot-themes.example.workers.dev";
const ENV: PipelineEnv = {
  EGRESS_S2_API_KEY: "s2-secret-AAAA1111",
  PACER_TOKEN: "pacer-secret-EEEE5555",
  EGRESS_PACER_ORIGIN: PACER_ORIGIN,
};
const TIP = "a1".repeat(20);
const TREE = "b2".repeat(20);
const FILES = "3".repeat(64);
const BASE_BODY = { runId: "gate-884", lane: "background", args: ["--theme", "Flash Attention"] };

interface WrapperGate {
  RUN_GATE_TIP_ENV: string;
  RUN_GATE_TREE_ENV: string;
  RUN_OUTPUT_GATE_FILE: string;
  GATE_SUMMARY_IDS: readonly string[];
  GATE_ERROR_REASONS: readonly string[];
  GATE_TARBALL_ORIGIN: string;
  GATE_REPOSITORY: string;
  gateVerdictSummary(
    verdict: unknown,
    ms: number,
    reason: string | null,
    phases?: Record<string, number | null>,
  ): GateVerdictSummary;
  tarballUrl(tip: string): string;
}
const wrapper = async () =>
  (await import(
    /* @vite-ignore */ pathToFileURL(
      join(repoRoot, "apps/pipeline/src/lineage/theme/containerGate.ts"),
    ).href
  )) as WrapperGate;

function container() {
  const calls: Array<[string, ...unknown[]]> = [];
  let running = false;
  const c: ContainerControl & { calls: typeof calls } = {
    calls,
    get running() {
      return running;
    },
    images: { base: "registry.cloudflare.com/x@sha256:1" },
    start(options) {
      calls.push(["start", options]);
      running = true;
    },
    monitor: () => new Promise<void>(() => {}),
    destroy: async () => {
      running = false;
    },
    setInactivityTimeout: async () => {},
    interceptOutboundHttp: async (addr, b) => {
      calls.push(["http", addr, b]);
    },
    interceptOutboundHttps: async (addr, b) => {
      calls.push(["https", addr, b]);
    },
    interceptAllOutboundHttp: async (b) => {
      calls.push(["all-http", b]);
    },
  };
  return c;
}

function memoryStore() {
  let record: PipelineRunRecord | null = null;
  const store: RunStore & { peek: () => PipelineRunRecord | null } = {
    get: async () => record,
    put: async (r) => {
      record = { ...r };
    },
    clear: async () => {
      record = null;
    },
    setAlarm: async () => {},
    deleteAlarm: async () => {},
    peek: () => record,
  };
  return store;
}

const entrypoints = {
  egressFor: (host: string) => ({ registeredHost: host }) as unknown as Fetcher,
  deny: { deny: true } as unknown as Fetcher,
  runResult: (runId: string) => ({ runResult: runId }) as unknown as Fetcher,
};

const passSummary = (): GateVerdictSummary => ({
  verdict: "pass",
  mode: "publish",
  failures: 0,
  attributed: 0,
  first_failed: null,
  changed: true,
  tree: TREE,
  files_sha256: FILES,
  ms: 61_000,
  reason: null,
  // #889
  tarball_bytes: 105_124_103,
  unpacked_bytes: 353_157_120,
  fetch_ms: 21_900,
  restore_ms: 9_800,
  gate_ms: 29_000,
});

describe("#884: the start body's gate", () => {
  it("accepts exactly {tip, tree} of 40 lower-case hex; refuses it with a snapshot", () => {
    const ok = parseRunSpec({ ...BASE_BODY, gate: { tip: TIP, tree: TREE } });
    expect(ok).toMatchObject({ ok: true, spec: { gate: { tip: TIP, tree: TREE } } });
    expect(parseRunSpec(BASE_BODY)).toMatchObject({ ok: true });
    expect((parseRunSpec(BASE_BODY) as { spec: PipelineRunSpec }).spec.gate).toBeUndefined();
    for (const gate of [
      null,
      "x",
      [],
      { tip: TIP },
      { tip: TIP, tree: TREE, base: TIP },
      { tip: TIP.toUpperCase(), tree: TREE },
      { tip: TIP, tree: `${TREE}0` },
      { tip: TIP, tree: 1 },
    ]) {
      expect(parseRunSpec({ ...BASE_BODY, gate }), JSON.stringify(gate)).toEqual({
        ok: false,
        error: "invalid_gate",
      });
    }
    expect(
      parseRunSpec({
        ...BASE_BODY,
        gate: { tip: TIP, tree: TREE },
        snapshot: "snapshots/flash-attention/acc-1/",
      }),
    ).toEqual({ ok: false, error: "gate_with_snapshot" });
  });

  it("puts tip/tree in the wrapper's PAPERPILOT_RUN_* env (names pinned to the wrapper's)", async () => {
    const w = await wrapper();
    expect(PIPELINE_GATE_TIP_ENV).toBe(w.RUN_GATE_TIP_ENV);
    expect(PIPELINE_GATE_TREE_ENV).toBe(w.RUN_GATE_TREE_ENV);
    expect(PIPELINE_GATE_TIP_ENV.startsWith("PAPERPILOT_RUN_")).toBe(true);
    const spec = (
      parseRunSpec({ ...BASE_BODY, gate: { tip: TIP, tree: TREE } }) as {
        spec: PipelineRunSpec;
      }
    ).spec;
    const env = pipelineContainerEnv(ENV, spec);
    expect(env.ok && env.env[PIPELINE_GATE_TIP_ENV]).toBe(TIP);
    expect(env.ok && env.env[PIPELINE_GATE_TREE_ENV]).toBe(TREE);
    const plain = pipelineContainerEnv(ENV, { ...spec, gate: undefined });
    expect(plain.ok && Object.keys(plain.env).some((k) => k.includes("GATE"))).toBe(false);
  });

  it("registers codeload.github.com only for a run started with gate, and records the request", async () => {
    const hostsOf = (c: ReturnType<typeof container>) =>
      c.calls.filter((x) => x[0] === "https").map((x) => x[1]);
    const gated = container();
    const store = memoryStore();
    const spec = (
      parseRunSpec({ ...BASE_BODY, gate: { tip: TIP, tree: TREE } }) as {
        spec: PipelineRunSpec;
      }
    ).spec;
    const r = await startPipelineRun(
      { container: gated, entrypoints, store, env: ENV, gate: { starting: false }, now: () => 1 },
      { ...spec, slot: "shadow-0" },
    );
    expect(r.status).toBe(202);
    expect(hostsOf(gated)).toContain("codeload.github.com");
    expect(store.peek()?.gate).toEqual({ tip: TIP, tree: TREE });
    const plain = container();
    await startPipelineRun(
      {
        container: plain,
        entrypoints,
        store: memoryStore(),
        env: ENV,
        gate: { starting: false },
        now: () => 1,
      },
      { ...spec, gate: undefined, runId: "plain-884", slot: "shadow-0" },
    );
    expect(hostsOf(plain)).not.toContain("codeload.github.com");
    expect(hostsOf(plain).length).toBe(hostsOf(gated).length - 1);
  });

  it("the wrapper's tarball URL is the path the egress rule allows", async () => {
    const w = await wrapper();
    expect(w.tarballUrl(TIP)).toBe(
      `https://codeload.github.com/taichiiiiiiii/automatic-paper-search/tar.gz/${TIP}`,
    );
  });
});

describe("#884: gate_verdict in the summary and /status", () => {
  it("the wrapper's summaries (pass / fail / error) parse; enums and keys are the wrapper's", async () => {
    const w = await wrapper();
    expect([...GATE_SUMMARY_IDS]).toEqual([...w.GATE_SUMMARY_IDS]);
    expect([...GATE_ERROR_REASONS]).toEqual([...w.GATE_ERROR_REASONS]);
    expect(PIPELINE_OUTPUT_FILES).toContain(w.RUN_OUTPUT_GATE_FILE);
    const verdict = (v: "pass" | "fail") => ({
      verdict: v,
      changed: true,
      tree: v === "pass" ? TREE : null,
      files_sha256: v === "pass" ? FILES : null,
      failures:
        v === "pass"
          ? []
          : [
              { slug: "x", gate: "G3", detail: "d" },
              { slug: null, gate: "G4", detail: "e" },
            ],
    });
    // #889: a verdict went through every phase; an error as far as it got.
    const phases = {
      tarball_bytes: 105_124_103,
      unpacked_bytes: 353_157_120,
      fetch_ms: 21_900.4,
      restore_ms: 9_800,
      gate_ms: 51_000,
    };
    for (const s of [
      w.gateVerdictSummary(verdict("pass"), 1234.4, null, phases),
      w.gateVerdictSummary(verdict("fail"), 10, null, phases),
      w.gateVerdictSummary(null, 10, "tree_mismatch", {
        ...phases,
        restore_ms: null,
        gate_ms: null,
      }),
      w.gateVerdictSummary(null, 10, "fetch_failed"),
    ]) {
      expect(parseGateVerdictSummary(s), JSON.stringify(s)).toEqual(s);
    }
    expect(w.gateVerdictSummary(verdict("fail"), 10, null)).toMatchObject({
      verdict: "fail",
      failures: 2,
      attributed: 1,
      first_failed: "G3",
    });
  });

  it("refuses extra keys, free text, bad hex and inconsistent shapes", () => {
    const ok = passSummary();
    expect(parseGateVerdictSummary(ok)).toEqual(ok);
    for (const bad of [
      { ...ok, detail: "x" },
      { ...ok, reason: "tree_mismatch" },
      { ...ok, failures: 1 },
      { ...ok, tree: null },
      { ...ok, tree: "Z".repeat(40) },
      { ...ok, files_sha256: "a".repeat(63) },
      // #968: `ingest` is a form now (ingestGate968.test.ts); any other is refused
      { ...ok, mode: "rollback" },
      { ...ok, first_failed: "G11" },
      { ...ok, verdict: "fail" },
      { ...ok, verdict: "error" },
      { ...ok, attributed: 1 },
      { ...ok, ms: -1 },
      { ...ok, changed: "yes" },
    ]) {
      expect(parseGateVerdictSummary(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it("parseRunSummary keeps gate_verdict; /status shows it; the largest summary fits the body cap", async () => {
    const summary: RunSummary = {
      schema: RUN_SUMMARY_SCHEMA,
      exitCode: 0,
      status: "ok",
      nodes: 15,
      edges: 51,
      gate: "blocked",
      duration: 195_000,
      gate_verdict: passSummary(),
    };
    expect(parseRunSummary(summary)).toEqual(summary);
    expect(parseRunSummary({ ...summary, gate_verdict: { verdict: "pass" } })).toBeNull();
    const store = memoryStore();
    await store.put({ runId: "r1", lane: "background", startedAt: 1 });
    expect(await recordRunSummary(store, "r1", summary)).toEqual({ ok: true });
    const st = await pipelineStatus({ container: { running: false }, store });
    expect(st.summary?.gate_verdict).toEqual(passSummary());
    // the largest gate summary next to the largest numbers stays under 2 KiB
    const big = {
      ...summary,
      nodes: 1_000_000,
      edges: 1_000_000,
      duration: 10_800_000,
      gate_verdict: { ...passSummary(), ms: 10_800_000, failures: 0 },
    };
    expect(JSON.stringify(big).length).toBeLessThan(2048);
  });
});
