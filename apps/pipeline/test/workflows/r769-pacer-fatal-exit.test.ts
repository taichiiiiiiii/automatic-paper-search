/**
 * #769: a deterministic Pacer misconfiguration ends the CLI with exit 8
 * (EXIT_PACER_FATAL, pacerClient.ts). The workflows must surface it as a
 * FAILED run within minutes and publish nothing of that run:
 *  - theme-on-demand: the generate steps run the CLI under `set -e` with no
 *    `|| …` and no continue-on-error, so exit 8 fails the generate job,
 *    promote (needs: generate) and release (needs: promote) are skipped and
 *    the run's conclusion is `failure` — what the Worker's run-status
 *    (apps/api/src/lib/run-status.ts) shows the visitor;
 *  - the loop workflows (regen-themes, conference-lineage-regen,
 *    collect-weekly) stop at the first exit 8 (every later item would fail
 *    the same way, up to 10 min each) and fail the step, so nothing of the
 *    run is packaged or promoted.
 */
import { describe, expect, it } from "vitest";
import { EXIT_OFFLINE_MISS } from "../../src/lineage/shared/offlineReplay.js";
import { EXIT_PACER_FATAL } from "../../src/lineage/shared/pacerClient.js";
import { EXIT_DEGRADED_CLASSIFICATION } from "../../src/lineage/theme/classificationGate.js";
import { EXIT_REGRESSION_REFUSED } from "../../src/lineage/theme/publishGuard.js";
import { jobsOf, readWorkflow, type YamlDoc } from "./helpers.js";

const THEME_CLI = "apps/pipeline/src/lineage/theme/cli.ts";

function job(file: string, jobId: string): YamlDoc {
  return jobsOf(readWorkflow(file)).find(([id]) => id === jobId)?.[1];
}

function step(file: string, jobId: string, name: string): YamlDoc {
  const found = (job(file, jobId)?.steps ?? []).find((s: YamlDoc) => s.name === name);
  expect(found, `${file} ${jobId}/${name}`).toBeDefined();
  return found;
}

const needsOf = (j: YamlDoc): string[] => (Array.isArray(j?.needs) ? j.needs : [j?.needs]);

describe("#769: exit 8 (global Pacer misconfigured) fails the run visibly", () => {
  it("is a code of its own (none of the theme CLI's codes)", () => {
    expect(EXIT_PACER_FATAL).toBe(8);
    for (const taken of [
      1,
      2,
      3,
      4,
      EXIT_DEGRADED_CLASSIFICATION,
      EXIT_REGRESSION_REFUSED,
      EXIT_OFFLINE_MISS,
    ]) {
      expect(taken).not.toBe(EXIT_PACER_FATAL);
    }
  });

  it("theme-on-demand: a failing CLI fails the generate job; promote and release depend on it", () => {
    for (const name of [
      "Generate theme lineage",
      "Generate expanded theme lineage (upgrade run)",
    ]) {
      const s = step("theme-on-demand.yml", "generate", name);
      expect(s.run).toContain("set -euo pipefail");
      const call: string = s.run.slice(s.run.indexOf(THEME_CLI));
      expect(call).not.toContain("||"); // not guarded
      expect(s["continue-on-error"]).toBeUndefined();
    }
    expect(job("theme-on-demand.yml", "generate")?.["continue-on-error"]).toBeUndefined();
    expect(needsOf(job("theme-on-demand.yml", "promote"))).toContain("generate");
    expect(needsOf(job("theme-on-demand.yml", "release"))).toContain("promote");
  });

  it("regen-themes: stops the loop at exit 8 and fails the step", () => {
    const { run } = step("regen-themes.yml", "generate", "Regenerate requested themes");
    expect(run).toMatch(
      /elif \[ "\$rc" -eq 8 \]; then\n\s+pacer_fatal=1\n[^\n]*::error::[^\n]*\n\s+break\n/,
    );
    expect(run).toMatch(/if \[ "\$pacer_fatal" -eq 1 \]; then\n[^\n]*\n\s+exit 8\n/);
    expect(needsOf(job("regen-themes.yml", "promote"))).toContain("generate");
  });

  it("conference-lineage-regen: stops the loop at exit 8 and fails the step", () => {
    const { run } = step(
      "conference-lineage-regen.yml",
      "generate",
      "Regenerate requested conference lineages",
    );
    expect(run).toMatch(/\n\s+8\) pacer_fatal=1;/);
    expect(run).toMatch(/\[ "\$pacer_fatal" -eq 0 \] \|\| break\n/);
    expect(run).toMatch(/if \[ "\$pacer_fatal" -eq 1 \]; then\n[^\n]*\n\s+exit 8\n/);
  });

  it("collect-weekly: the conference lineage loop fails the step at exit 8", () => {
    const { run } = step(
      "collect-weekly.yml",
      "generate",
      "Regenerate eligible conference lineages",
    );
    expect(run).toMatch(/elif \[ "\$rc" -eq 8 \]; then[\s\S]*?\n\s+exit 8\n\s+else\n/);
  });
});
