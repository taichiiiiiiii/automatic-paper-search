/**
 * #1037: the timing summary's new fields (the last arXiv request, the S2
 * read-ahead's hit / miss / unused / extra) across old and new Worker /
 * image combinations, the summary body cap, and the shadow-only start
 * body feature that turns the early read-ahead on.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CLI_PHASES,
  CLI_TIMING_COUNTERS,
  CLI_TIMING_FIELDS_1037,
  CLI_TIMING_FIELDS_1161,
  GATE_STAGES,
  parseCliTiming,
} from "@paperpilot/core/run-timing";
import { describe, expect, it } from "vitest";
import {
  featureEnv,
  PIPELINE_FEATURES,
  PIPELINE_SHADOW_ONLY_FEATURES,
  parseFeatures,
} from "../../src/pipeline/container-env.js";
import {
  MAX_SUMMARY_BYTES,
  parseRunSummary,
  RUN_SUMMARY_SCHEMA,
  type RunSummary,
} from "../../src/pipeline/run-result.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../../..");

type Wrapper = {
  RUN_SUMMARY_MAX_BYTES: number;
  fitRunSummary: (s: RunSummary, max?: number) => RunSummary;
};
const wrapper = async () =>
  (await import(
    /* @vite-ignore */ pathToFileURL(
      join(repoRoot, "apps/pipeline/src/lineage/theme/containerRunCli.ts"),
    ).href
  )) as Wrapper;

const SUMMARY: RunSummary = {
  schema: RUN_SUMMARY_SCHEMA,
  exitCode: 0,
  status: "ok",
  nodes: 31,
  edges: 180,
  gate: "unaudited",
  duration: 230_000,
};

const NEW_CLI = {
  phases_ms: { seeds: 4_000, ancestors: 120_000 },
  s2_429: 30,
  arxiv_pages: 10,
  arxiv_last_request_ms: 152_100,
  s2_readahead_used: 14,
  s2_readahead_missed: 3,
  s2_readahead_unused: 1,
  s2_readahead_extra: 2,
  s2_readahead_early_used: 9,
};

const all = <K extends string>(keys: readonly K[], v: number) =>
  Object.fromEntries(keys.map((k) => [k, v])) as Record<K, number>;

/** The largest summary every block allows at once (values at the parser's cap). */
function largest(v: number): RunSummary {
  return {
    ...SUMMARY,
    exitCode: 255,
    status: "degraded_classification",
    nodes: 1_000_000,
    edges: 1_000_000,
    duration: 10_800_000,
    restore: 1_800_000,
    embedding_drift: {
      vectors: 1_000_000,
      recomputed: 1_000_000,
      max_abs_diff: 0.12345678901234568,
      min_cosine: -0.12345678901234568,
      gate_papers: 1_000_000,
      gate_changed: 1_000_000,
      warn: false,
      ms: 10_800_000,
    },
    batch_sensitivity: {
      batches: 1_000_000,
      multi: 1_000_000,
      max_abs_diff: 0.12345678901234568,
      min_cosine: -0.12345678901234568,
      gate_changed: 1_000_000,
      ms: 10_800_000,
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
      ms: 10_800_000,
      reason: null,
      tarball_bytes: 4 * 1024 ** 3,
      unpacked_bytes: 4 * 1024 ** 3,
      fetch_ms: 10_800_000,
      restore_ms: 10_800_000,
      gate_ms: 10_800_000,
      overlap: true,
      retried: false,
      wait_ms: 10_800_000,
    },
    timing: {
      cli: { phases_ms: all(CLI_PHASES, v), ...all(CLI_TIMING_COUNTERS, v) },
      gate_stages_ms: all(GATE_STAGES, v),
    },
    image_code: "c".repeat(64),
  } as RunSummary;
}

const bytes = (s: unknown) => Buffer.byteLength(JSON.stringify(s), "utf8");

describe("#1037 timing fields: Worker and image in either order", () => {
  it("a new Worker keeps the new fields", () => {
    const parsed = parseRunSummary({ ...SUMMARY, timing: { cli: NEW_CLI } });
    expect(parsed?.timing?.cli).toEqual(NEW_CLI);
  });

  it("an old Worker (known keys only) keeps the summary and drops only the new fields", () => {
    const oldKeys = CLI_TIMING_COUNTERS.filter(
      (k) => !(CLI_TIMING_FIELDS_1037 as readonly string[]).includes(k),
    );
    // The old parser copied known numeric keys and dropped the rest:
    // what it would have kept of a new image's timing.
    const kept = Object.fromEntries(
      Object.entries(NEW_CLI).filter(([k]) => k === "phases_ms" || oldKeys.includes(k as never)),
    );
    expect(kept).toEqual({ phases_ms: NEW_CLI.phases_ms, s2_429: 30, arxiv_pages: 10 });
    // The top-level summary is unchanged by the new fields (they live in
    // `timing.cli`, which never refuses a summary).
    expect(Object.keys(parseRunSummary({ ...SUMMARY, timing: { cli: NEW_CLI } }) ?? {})).toEqual(
      Object.keys(parseRunSummary({ ...SUMMARY, timing: { cli: kept } }) ?? {}),
    );
  });

  it("an old image (no new fields) is unchanged under a new Worker", () => {
    const old = { phases_ms: { seeds: 1 }, s2_429: 2 };
    expect(parseCliTiming(old)).toEqual(old);
    expect(parseRunSummary({ ...SUMMARY, timing: { cli: old } })?.timing).toEqual({ cli: old });
  });

  it("bad values of the new fields never refuse the summary", () => {
    const parsed = parseRunSummary({
      ...SUMMARY,
      timing: { cli: { s2_readahead_used: "x", arxiv_last_request_ms: -1, s2_429: 1 } },
    });
    expect(parsed?.timing).toEqual({ cli: { s2_429: 1 } });
  });
});

describe("#1037 summary body cap", () => {
  it("the wrapper's cap is the Worker's", async () => {
    expect((await wrapper()).RUN_SUMMARY_MAX_BYTES).toBe(MAX_SUMMARY_BYTES);
  });

  it("the largest realistic summary (every block, 8-digit values) fits unchanged", async () => {
    const { fitRunSummary } = await wrapper();
    // #1161: the S2 store runs in networked builds only, the two replay
    // reports in offline ones only: no summary has both.
    const offline = largest(10_800_000);
    const store: readonly string[] = CLI_TIMING_FIELDS_1161;
    (offline.timing as { cli: unknown }).cli = Object.fromEntries(
      Object.entries(offline.timing?.cli ?? {}).filter(([k]) => !store.includes(k)),
    );
    const { embedding_drift: _d, batch_sensitivity: _b, ...networked } = largest(10_800_000);
    for (const s of [offline, networked]) {
      expect(bytes(s)).toBeLessThanOrEqual(MAX_SUMMARY_BYTES);
      expect(fitRunSummary(s)).toEqual(s);
      expect(parseRunSummary(s)).toEqual(s);
    }
  });

  it("a summary over the cap drops the new timing fields first, then CLI timing, never the rest", async () => {
    const { fitRunSummary } = await wrapper();
    const s = largest(999_999_999);
    expect(bytes(s)).toBeGreaterThan(MAX_SUMMARY_BYTES);
    const fitted = fitRunSummary(s);
    expect(bytes(fitted)).toBeLessThanOrEqual(MAX_SUMMARY_BYTES);
    const { timing: _t, ...rest } = s;
    const { timing, ...fittedRest } = fitted;
    expect(fittedRest).toEqual(rest);
    for (const k of CLI_TIMING_FIELDS_1037)
      expect((timing?.cli as Record<string, unknown> | undefined)?.[k]).toBeUndefined();
    // The Worker accepts what is posted.
    expect(parseRunSummary(JSON.parse(JSON.stringify(fitted)))).not.toBeNull();
    // Step 1 alone when that is enough: only the new fields go.
    const justOver = fitRunSummary(s, bytes(s) - 1);
    const cli = justOver.timing?.cli as Record<string, unknown>;
    for (const k of CLI_TIMING_FIELDS_1037) expect(cli[k]).toBeUndefined();
    expect(cli.s2_429).toBe(999_999_999);
    expect(justOver.timing?.gate_stages_ms).toEqual(s.timing?.gate_stages_ms);
    // The input is not changed.
    expect(bytes(s)).toBeGreaterThan(MAX_SUMMARY_BYTES);
    // A cap below the bare summary: timing goes, everything else stays.
    const bare = fitRunSummary(s, 10);
    expect(bare.timing).toBeUndefined();
    expect(bare.gate_verdict).toEqual(s.gate_verdict);
  });
});

describe("#1037 the shadow-only start body feature", () => {
  it("s2_readahead_early sets the early read-ahead switch, on/off only", () => {
    expect(PIPELINE_SHADOW_ONLY_FEATURES).toEqual(["s2_readahead_early", "s2_store"]);
    expect(PIPELINE_FEATURES.s2_readahead_early.env).toBe(
      "PAPERPILOT_S2_READAHEAD_EARLY_DESCENDANTS",
    );
    expect(featureEnv(parseFeatures({ s2_readahead_early: "on" }) ?? {})).toEqual({
      PAPERPILOT_S2_READAHEAD_EARLY_DESCENDANTS: "on",
    });
    expect(parseFeatures({ s2_readahead_early: "yes" })).toBeNull();
    expect(parseFeatures({ s2_readahead_early: 1 })).toBeNull();
    // Without it a start sets nothing (the CLI default: off).
    expect(featureEnv(parseFeatures({}) ?? {})).toEqual({});
  });

  it("no GitHub workflow sets the switch (production builds stay off)", () => {
    const dir = join(repoRoot, ".github/workflows");
    const env = PIPELINE_FEATURES.s2_readahead_early.env;
    for (const f of readdirSync(dir).filter((n) => /\.ya?ml$/.test(n))) {
      const text = readFileSync(join(dir, f), "utf8");
      expect(text.includes(env), f).toBe(false);
      expect(text.includes("s2_readahead_early"), f).toBe(false);
    }
  });

  it("the CLI reads the same env name", () => {
    const src = readFileSync(
      join(repoRoot, "apps/pipeline/src/lineage/theme/s2Citations.ts"),
      "utf8",
    );
    expect(src).toContain(
      `export const S2_READ_AHEAD_EARLY_ENV = "${PIPELINE_FEATURES.s2_readahead_early.env}";`,
    );
  });
});
