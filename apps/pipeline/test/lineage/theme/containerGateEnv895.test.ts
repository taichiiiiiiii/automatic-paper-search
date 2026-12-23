/**
 * #895: the Container gate's commands must not see the run's env.
 *
 * The wrapper's env holds what `pipelineContainerEnv()` gives a run: the
 * global Pacer (`PAPERPILOT_PACER_URL` + `_TOKEN`, always set in a
 * Container), key placeholders, feature switches, `PAPERPILOT_RUN_*`. The
 * gate's G8 data tests inherited it, so `citationDetailR274.test.ts` sent S2
 * reserves to the Pacer and every test ran past its 5 s timeout
 * (gate-ss-202612232207 failed G8 in the Container; the same gate passes on
 * GitHub and in the image smoke, where none of these are set).
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRepoRoot } from "@paperpilot/core/schemas";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { containerGateSpawn, gateCommandEnv } from "../../../src/lineage/theme/containerGate.js";

vi.setConfig({ testTimeout: 60_000 });

const REAL = getRepoRoot();

/** The env a gated Container run has (apps/api container-env.ts), placeholders only. */
const RUN_ENV: Record<string, string> = {
  PAPERPILOT_PACER_URL: "https://pacer.invalid",
  PAPERPILOT_PACER_TOKEN: "placeholder",
  PAPERPILOT_PACER_LANE: "background",
  PAPERPILOT_PACER_RUN_ID: "cf-test",
  PAPERPILOT_EGRESS_PACER_HEADER: "1",
  PAPERPILOT_RUN_RESULT_URL: "http://run-result.paperpilot.internal/v1/summary",
  PAPERPILOT_RUN_GATE_TIP: "0".repeat(40),
  PAPERPILOT_RUN_GATE_TREE: "1".repeat(40),
  PAPERPILOT_S2_API_KEY: "placeholder",
  PAPERPILOT_OPENALEX_API_KEY: "placeholder",
  PAPERPILOT_GROQ_API_KEY: "placeholder",
  PAPERPILOT_ARXIV_HTML: "1",
  PAPERPILOT_PROMOTE_WEB_OUT: "/x",
};

let dir: string;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gate-env-895-"));
  for (const [k, v] of Object.entries(RUN_ENV)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
});

afterEach(() => {
  for (const k of Object.keys(RUN_ENV)) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("#895: the gate's commands get no PAPERPILOT_* env", () => {
  it("gateCommandEnv drops every PAPERPILOT_* name and promote's control names, keeps the rest", () => {
    const env = gateCommandEnv({
      ...RUN_ENV,
      PATH: "/usr/bin",
      HOME: "/home/node",
      CI: "1",
      GITHUB_OUTPUT: "/o",
    });
    expect(env).toEqual({ PATH: "/usr/bin", HOME: "/home/node", CI: "1" });
  });

  it("a command the Container gate runs sees none of the run's env", () => {
    const out = join(dir, "env.json");
    const script = join(dir, "env.mjs");
    writeFileSync(
      script,
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(out)}, JSON.stringify(Object.keys(process.env)));\n`,
    );
    const spawn = containerGateSpawn(REAL, () => {}, Date.now() + 30_000);
    expect(spawn(["pnpm", "exec", "tsx", script], { cwd: REAL }).exitCode).toBe(0);
    const names = JSON.parse(readFileSync(out, "utf-8")) as string[];
    expect(names.filter((n) => n.startsWith("PAPERPILOT_"))).toEqual([]);
    expect(names).toContain("PATH");
  });
});
