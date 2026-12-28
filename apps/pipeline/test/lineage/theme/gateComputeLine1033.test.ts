/**
 * #1033: the one log line the gate phase writes about the compute it runs on
 * (cpus seen by node, cgroup cpu.max, vitest workers) — numbers only, never
 * a failure.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { gateComputeLine } from "../../../src/lineage/theme/containerGate.js";

const files = (map: Record<string, string>) => (p: string) => {
  const v = map[p];
  if (v === undefined) throw new Error("ENOENT");
  return v;
};

describe("gateComputeLine (#1033)", () => {
  it("names cpus, cgroup v2 cpu.max and vitest's default worker rule (cpus - 1)", () => {
    // Half a CPU of quota: fewer than 2 usable CPUs, so G8 keeps vitest's default (#1061).
    expect(gateComputeLine(files({ "/sys/fs/cgroup/cpu.max": "50000 100000\n" }), () => 4)).toBe(
      "container-gate: compute cpus=4 cpu.max=50000 100000 vitest_workers=3 from=vitest\n",
    );
  });

  it("falls back to the cgroup v1 pair, and to n/a", () => {
    expect(
      gateComputeLine(
        files({
          "/sys/fs/cgroup/cpu/cpu.cfs_quota_us": "200000\n",
          "/sys/fs/cgroup/cpu/cpu.cfs_period_us": "100000\n",
        }),
        () => 2,
      ),
    ).toBe("container-gate: compute cpus=2 cpu.max=200000 100000 vitest_workers=2 from=cgroup\n");
    expect(gateComputeLine(files({}), () => 1)).toBe(
      "container-gate: compute cpus=1 cpu.max=n/a vitest_workers=1 from=vitest\n",
    );
  });

  it("prints the worker count G8 is given (#1061), else vitest's default", () => {
    expect(gateComputeLine(files({}), () => 8, 2)).toContain("vitest_workers=2 from=cgroup");
    expect(gateComputeLine(files({}), () => 8, null)).toContain("vitest_workers=7 from=vitest");
  });

  it("never throws and never prints unreadable or odd content", () => {
    const line = gateComputeLine(
      () => {
        throw new Error("EACCES secret-token");
      },
      () => {
        throw new Error("no");
      },
    );
    expect(line).toBe(
      "container-gate: compute cpus=n/a cpu.max=n/a vitest_workers=n/a from=vitest\n",
    );
    expect(
      gateComputeLine(files({ "/sys/fs/cgroup/cpu.max": "token=abc/def\n" }), () => 2),
    ).toContain("cpu.max=n/a vitest_workers=1 from=vitest");
  });

  it("is logged in all four gate forms (#1044: verify), after the egress lock and before the gate runs", () => {
    const src = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "../../../src/lineage/theme/containerGate.ts"),
      "utf8",
    );
    expect(
      src.match(
        /const workers = gateVitestWorkers\(\);\n {4}const spawn =\n {6}opts\.spawn \?\?\n {6}containerGateSpawn\(\n {8}opts\.appRoot,\n {8}undefined,\n {8}Date\.now\(\) \+ \(opts\.limits\?\.gateTimeoutMs \?\? GATE_RUN_TIMEOUT_MS\),\n {8}workers,\n {6}\);/g,
      ),
    ).toHaveLength(4);
    expect(
      src.match(
        /vitestWorkers = effectiveVitestWorkers\(workers\);\n {4}log\(gateComputeLine\(undefined, undefined, workers\)\);\n {4}const gateStarted = now\(\);/g,
      ),
    ).toHaveLength(4);
  });
});
