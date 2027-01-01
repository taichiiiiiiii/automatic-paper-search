/**
 * #1061: the Container gate runs G8's vitest with as many workers as the
 * Container's usable CPUs (cgroup quota and node's affinity count, at most
 * GATE_VITEST_MAX_WORKERS). Only the env of G8's exact data-test commands
 * changes; an unreadable cgroup or fewer than 2 usable CPUs leave vitest's
 * own default (what every gate ran before). A worker killed mid-run (the
 * kernel's OOM killer sends SIGKILL), an aborted worker, or a file with no
 * test keep failing the command, so G8 cannot read them as a pass.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRunTiming } from "@paperpilot/core/run-timing";
import { getRepoRoot } from "@paperpilot/core/schemas";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cgroupCpuLimit,
  containerGateSpawn,
  effectiveVitestWorkers,
  GATE_VITEST_MAX_WORKERS,
  gateCommandEnvFor,
  gateVitestWorkers,
} from "../../../src/lineage/theme/containerGate.js";
import {
  addGateStages,
  buildRunSummary,
  fitRunSummary,
} from "../../../src/lineage/theme/containerRunCli.js";
import { checkNoSkip } from "../../../src/release/noSkipGate.js";
import {
  AUDIT_THEME_SEEDS_COMMAND,
  dataOnlyTestCommand,
  noSkipGateCommand,
  WEB_BUILD_COMMAND,
} from "../../../src/release/promoteHooks.js";

vi.setConfig({ testTimeout: 120_000 });

const REAL = getRepoRoot();
const V2 = "/sys/fs/cgroup/cpu.max";
const V1Q = "/sys/fs/cgroup/cpu/cpu.cfs_quota_us";
const V1P = "/sys/fs/cgroup/cpu/cpu.cfs_period_us";

const files = (map: Record<string, string>) => (p: string) => {
  const v = map[p];
  if (v === undefined) throw new Error("ENOENT");
  return v;
};

describe("cgroupCpuLimit (#1061)", () => {
  it("reads whole CPUs from cgroup v2 cpu.max (floor), max = no quota", () => {
    expect(cgroupCpuLimit(files({ [V2]: "200000 100000\n" }))).toBe(2);
    expect(cgroupCpuLimit(files({ [V2]: "150000 100000" }))).toBe(1);
    expect(cgroupCpuLimit(files({ [V2]: "50000 100000" }))).toBe(0);
    expect(cgroupCpuLimit(files({ [V2]: "max 100000" }))).toBe(Number.POSITIVE_INFINITY);
  });

  it("falls back to the cgroup v1 pair (-1 = no quota)", () => {
    expect(cgroupCpuLimit(files({ [V1Q]: "400000\n", [V1P]: "100000\n" }))).toBe(4);
    expect(cgroupCpuLimit(files({ [V1Q]: "-1", [V1P]: "100000" }))).toBe(Number.POSITIVE_INFINITY);
  });

  it("is null when nothing is readable or the content is not the kernel's shape", () => {
    expect(cgroupCpuLimit(files({}))).toBeNull();
    expect(
      cgroupCpuLimit(() => {
        throw new Error("EACCES");
      }),
    ).toBeNull();
    expect(cgroupCpuLimit(files({ [V2]: "token=abc" }))).toBeNull();
    expect(cgroupCpuLimit(files({ [V2]: "200000 0" }))).toBeNull();
    expect(cgroupCpuLimit(files({ [V2]: "200000" }))).toBeNull();
    // A readable but odd v2 file does not fall through to v1.
    expect(cgroupCpuLimit(files({ [V2]: "x y", [V1Q]: "400000", [V1P]: "100000" }))).toBeNull();
    expect(cgroupCpuLimit(files({ [V1Q]: "400000" }))).toBeNull();
  });
});

describe("gateVitestWorkers (#1061)", () => {
  it("standard-3 (2 vCPU) gets 2 workers whether the 2 come from the quota or the affinity", () => {
    expect(gateVitestWorkers(files({ [V2]: "200000 100000" }), () => 2)).toBe(2);
    expect(gateVitestWorkers(files({ [V2]: "200000 100000" }), () => 4)).toBe(2);
    expect(gateVitestWorkers(files({ [V2]: "max 100000" }), () => 2)).toBe(2);
    expect(gateVitestWorkers(files({ [V2]: "300000 100000" }), () => 2)).toBe(2);
  });

  it("standard-4 (4 vCPU) gets 4 workers, all of its CPUs (#1150)", () => {
    expect(gateVitestWorkers(files({ [V2]: "400000 100000" }), () => 4)).toBe(4);
    expect(gateVitestWorkers(files({ [V2]: "max 100000" }), () => 4)).toBe(4);
  });

  it("is bounded by GATE_VITEST_MAX_WORKERS, never by the host's CPU count alone", () => {
    expect(GATE_VITEST_MAX_WORKERS).toBe(4);
    expect(gateVitestWorkers(files({ [V2]: "max 100000" }), () => 64)).toBe(4);
    expect(gateVitestWorkers(files({ [V2]: "800000 100000" }), () => 8)).toBe(4);
    expect(gateVitestWorkers(files({ [V2]: "300000 100000" }), () => 64)).toBe(3);
  });

  it("leaves vitest's default (null) when unreadable, 1 usable CPU or less, or node's count is odd", () => {
    expect(gateVitestWorkers(files({}), () => 8)).toBeNull();
    expect(gateVitestWorkers(files({ [V2]: "150000 100000" }), () => 4)).toBeNull();
    expect(gateVitestWorkers(files({ [V2]: "50000 100000" }), () => 4)).toBeNull();
    expect(gateVitestWorkers(files({ [V2]: "200000 100000" }), () => 1)).toBeNull();
    for (const odd of [0, -2, 1.5, Number.NaN]) {
      expect(gateVitestWorkers(files({ [V2]: "max 100000" }), () => odd)).toBeNull();
    }
    expect(
      gateVitestWorkers(files({ [V2]: "max 100000" }), () => {
        throw new Error("no");
      }),
    ).toBeNull();
  });

  it("effectiveVitestWorkers: ours, else vitest's own rule max(cpus - 1, 1) (today's value)", () => {
    expect(effectiveVitestWorkers(2, () => 2)).toBe(2);
    expect(effectiveVitestWorkers(null, () => 2)).toBe(1);
    expect(effectiveVitestWorkers(null, () => 1)).toBe(1);
    expect(effectiveVitestWorkers(null, () => 4)).toBe(3);
    expect(effectiveVitestWorkers(null, () => Number.NaN)).toBeNull();
  });
});

describe("gateCommandEnvFor (#1061): only G8's exact data-test commands get the worker count", () => {
  const parent = {
    PATH: "/usr/bin",
    HOME: "/home/node",
    VITEST_MAX_WORKERS: "9",
    PAPERPILOT_PACER_TOKEN: "placeholder",
  };

  it("sets VITEST_MAX_WORKERS on every package's G8 command, drops the inherited value", () => {
    for (const pkg of ["packages/core", "apps/api", "apps/web", "apps/pipeline"]) {
      const env = gateCommandEnvFor(dataOnlyTestCommand(pkg, ["test/a.test.ts"]), parent, 2);
      expect(env).toEqual({ PATH: "/usr/bin", HOME: "/home/node", VITEST_MAX_WORKERS: "2" });
    }
  });

  it("no other gate command gets it, and none inherits it", () => {
    const others = [
      noSkipGateCommand(["apps/pipeline"]),
      WEB_BUILD_COMMAND,
      AUDIT_THEME_SEEDS_COMMAND,
      // Not exactly dataOnlyTestCommand: an extra flag, no files, another package.
      [...dataOnlyTestCommand("apps/pipeline", ["test/a.test.ts"]), "--maxWorkers=8"],
      ["pnpm", "--dir", "apps/pipeline", "exec", "vitest", "run"],
      dataOnlyTestCommand("apps/s2-probe", ["test/a.test.ts"]),
    ];
    for (const argv of others) {
      expect(gateCommandEnvFor(argv, parent, 2), argv.join(" ")).toEqual({
        PATH: "/usr/bin",
        HOME: "/home/node",
      });
    }
  });

  it("with no worker count (fallback) no command gets one: vitest's default as before", () => {
    const env = gateCommandEnvFor(
      dataOnlyTestCommand("apps/pipeline", ["test/a.test.ts"]),
      parent,
      null,
    );
    expect(env).toEqual({ PATH: "/usr/bin", HOME: "/home/node" });
  });
});

describe("the run summary records G8's worker count (#1061)", () => {
  it("addGateStages adds gate_vitest_workers beside the stage times; the Worker's parser keeps it", () => {
    const summary = buildRunSummary({ exitCode: 0, durationMs: 1, result: {} });
    addGateStages(summary, { G8: 30_000 }, 2);
    expect(summary.timing).toEqual({ gate_stages_ms: { G8: 30_000 }, gate_vitest_workers: 2 });
    expect(parseRunTiming(summary.timing)).toEqual(summary.timing);
    const none = buildRunSummary({ exitCode: 0, durationMs: 1, result: {} });
    addGateStages(none, { G8: 30_000 }, undefined);
    addGateStages(none, { G8: 30_000 }, 0);
    addGateStages(none, { G8: 30_000 }, 2.5);
    expect(none.timing).toEqual({ gate_stages_ms: { G8: 30_000 } });
  });

  it("the parser drops an odd value, and a trimmed summary keeps the count with the stages", () => {
    for (const odd of [0, 65, 1.5, "2", -1, null]) {
      expect(parseRunTiming({ gate_stages_ms: { G8: 1 }, gate_vitest_workers: odd })).toEqual({
        gate_stages_ms: { G8: 1 },
      });
    }
    const big = buildRunSummary({ exitCode: 0, durationMs: 1, result: {} });
    big.timing = {
      cli: { phases_ms: { seeds: 1 }, s2_requests: 1 },
      gate_stages_ms: { G8: 1 },
      gate_vitest_workers: 2,
    };
    const fit = fitRunSummary(big, Buffer.byteLength(JSON.stringify(big)) - 1);
    expect(fit.timing).toEqual({ gate_stages_ms: { G8: 1 }, gate_vitest_workers: 2 });
  });
});

/**
 * End to end through the Container gate's own spawner, with G8's exact
 * command shape on a throwaway tree (its own `apps/pipeline`, the repo's
 * install linked in by `linkWorkspaceDeps`), as the Container runs it.
 */
describe("G8's vitest under the Container spawner with 2 workers (#1061)", () => {
  let tree: string;
  const pkg = "apps/pipeline";
  const report = () => join(tree, pkg, ".vitest-release-report.json");
  const put = (rel: string, text: string) => {
    mkdirSync(join(tree, rel, ".."), { recursive: true });
    writeFileSync(join(tree, rel), text);
  };

  beforeEach(() => {
    tree = mkdtempSync(join(tmpdir(), "gate-workers-1061-"));
    put("package.json", '{"private":true}\n');
    put(`${pkg}/package.json`, '{"name":"@paperpilot/pipeline","private":true,"type":"module"}\n');
    mkdirSync(join(tree, "meet"), { recursive: true });
  });

  afterEach(() => {
    rmSync(tree, { recursive: true, force: true });
  });

  /** Runs `files` as G8 does; the outer vitest's own VITEST* env is hidden meanwhile. */
  const runG8 = (fileNames: string[], workers: number | null) => {
    const saved: Record<string, string | undefined> = {};
    for (const k of Object.keys(process.env)) {
      if (k === "VITEST" || k.startsWith("VITEST_") || k === "TEST" || k === "NODE_ENV") {
        saved[k] = process.env[k];
        delete process.env[k];
      }
    }
    try {
      const spawn = containerGateSpawn(REAL, () => {}, Date.now() + 90_000, workers);
      return spawn(dataOnlyTestCommand(pkg, fileNames), { cwd: tree }).exitCode;
    } finally {
      Object.assign(process.env, saved);
    }
  };

  /** A test that passes only while another file's test runs at the same time. */
  const meetTest = (name: string) => `import { writeFileSync, existsSync } from "node:fs";
import { expect, it } from "vitest";
it("${name} meets its sibling", async () => {
  writeFileSync(process.env.MEET_DIR + "/${name}", String(process.env.VITEST_MAX_WORKERS ?? "unset"));
  const other = "${name}" === "a" ? "b" : "a";
  const until = Date.now() + 20_000;
  while (!existsSync(process.env.MEET_DIR + "/" + other) && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 50));
  }
  expect(existsSync(process.env.MEET_DIR + "/" + other)).toBe(true);
});
`;

  it("control: two files run at the same time in 2 workers and pass with a full report", () => {
    put(`${pkg}/test/a.test.ts`, meetTest("a"));
    put(`${pkg}/test/b.test.ts`, meetTest("b"));
    process.env.MEET_DIR = join(tree, "meet");
    try {
      expect(runG8(["test/a.test.ts", "test/b.test.ts"], 2)).toBe(0);
    } finally {
      delete process.env.MEET_DIR;
    }
    expect(readFileSync(join(tree, "meet", "a"), "utf-8")).toBe("2");
    const r = JSON.parse(readFileSync(report(), "utf-8"));
    expect(r.numTotalTests).toBe(2);
    expect(r.numPassedTests).toBe(2);
    expect(() => checkNoSkip(r, "report")).not.toThrow();
  });

  it("a worker killed by SIGKILL (what the OOM killer sends) fails the command", () => {
    put(
      `${pkg}/test/ok.test.ts`,
      'import { expect, it } from "vitest";\nit("ok", () => expect(1).toBe(1));\n',
    );
    put(
      `${pkg}/test/killed.test.ts`,
      'import { it } from "vitest";\nit("killed", () => { process.kill(process.pid, "SIGKILL"); });\n',
    );
    expect(runG8(["test/killed.test.ts", "test/ok.test.ts"], 2)).not.toBe(0);
  });

  it("an aborted worker (a V8 out-of-memory crash aborts the process) fails the command", () => {
    put(
      `${pkg}/test/ok.test.ts`,
      'import { expect, it } from "vitest";\nit("ok", () => expect(1).toBe(1));\n',
    );
    put(
      `${pkg}/test/aborted.test.ts`,
      'import { it } from "vitest";\nit("aborted", () => { process.abort(); });\n',
    );
    expect(runG8(["test/aborted.test.ts", "test/ok.test.ts"], 2)).not.toBe(0);
  });

  it("a file with no test fails the command, and a zero-test report fails the no-skip gate", () => {
    put(`${pkg}/test/empty.test.ts`, "export const nothing = 1;\n");
    expect(runG8(["test/empty.test.ts"], 2)).not.toBe(0);
    if (existsSync(report())) {
      const r = JSON.parse(readFileSync(report(), "utf-8"));
      expect(() => checkNoSkip(r, "report")).toThrow();
    }
  });
});
