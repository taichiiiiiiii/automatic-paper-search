/**
 * #1206: the operator's switch back to the walk that waits for each arXiv page,
 * without a new image: the Worker secret `PIPELINE_ARXIV_BACKGROUND` for the
 * Container, a repository variable for the GitHub builds.
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  PIPELINE_ARXIV_BACKGROUND_ENV,
  PIPELINE_FEATURES,
  type PipelineEnv,
  pipelineContainerEnv,
} from "../../src/pipeline/container-env.js";
import { routedSpecs } from "../../src/pipeline/routed-runs.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const text = (path: string) => readFileSync(join(repoRoot, path), "utf8");

const ENV: PipelineEnv = {
  PACER_TOKEN: "pacer-secret",
  EGRESS_PACER_ORIGIN: "https://pacer.example.workers.dev",
};
const { a } = routedSpecs({
  request_id: "theme-00000000-0000-4000-8000-000000000000",
  theme: "Gate Theme",
  tip: "a".repeat(40),
  tree: "b".repeat(40),
});
const envOf = (value?: string) => {
  const r = pipelineContainerEnv(
    value === undefined ? ENV : { ...ENV, PIPELINE_ARXIV_BACKGROUND: value },
    a,
  );
  if (!r.ok) throw new Error(r.error);
  return r.env;
};

describe("#1206 the switch back", () => {
  it("Container: only the secret's `off` reaches the run; nothing else changes", () => {
    const usual = envOf();
    expect(usual[PIPELINE_ARXIV_BACKGROUND_ENV]).toBeUndefined();
    for (const v of ["", "on", "1", "OFF "]) expect(envOf(v)).toEqual(usual);
    expect(envOf("off")).toEqual({ ...usual, [PIPELINE_ARXIV_BACKGROUND_ENV]: "off" });
  });

  it("is the env name the theme CLI reads, and no start body can set it", () => {
    expect(text("apps/pipeline/src/lineage/theme/arxivBackground.ts")).toContain(
      `export const ARXIV_BACKGROUND_ENV = "${PIPELINE_ARXIV_BACKGROUND_ENV}";`,
    );
    expect(Object.values(PIPELINE_FEATURES).map((f) => f.env as string)).not.toContain(
      PIPELINE_ARXIV_BACKGROUND_ENV,
    );
  });

  it("GitHub: every theme build takes the repository variable, default on", () => {
    const line = "PAPERPILOT_ARXIV_BACKGROUND: ${{ vars.PAPERPILOT_ARXIV_BACKGROUND || 'on' }}";
    for (const [file, builds] of [
      [".github/workflows/theme-on-demand.yml", 2],
      [".github/workflows/regen-themes.yml", 1],
    ] as const) {
      const yml = text(file);
      expect(yml.split(line).length - 1, file).toBe(builds);
      // As many as the builds that read arXiv pages.
      expect(yml.match(/^ +PAPERPILOT_ARXIV_HTML: /gm)?.length, file).toBe(builds);
    }
  });
});
