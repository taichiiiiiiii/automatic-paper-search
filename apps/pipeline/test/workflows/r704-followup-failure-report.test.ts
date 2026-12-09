/**
 * #704 (follow-up of #702): the Worker watchdog reports theme-on-demand
 * follow-up runs (request_id markers `arxiv-rebuild-<id>` / `expand-<id>`)
 * that failed in the last 24 h as a separate low-priority problem, excluding
 * the expected publish-guard refusal (exit 6). The runs API carries no exit
 * code: the refusal is detected through the generate job's check-run
 * annotations, whose text comes from the CLI's `::error::` line. These
 * contracts pin the cross-file consistency that detection depends on:
 *  - the watchdog's refusal signature matches EVERY publishGuard refusal
 *    message (a reworded message would silently start alerting on the
 *    expected refusal);
 *  - the CLI's refusedExit actually prints the message as an annotation;
 *  - the watchdog's markers match the run-name suffix the workflow's two
 *    follow-up dispatches produce (run-name `… / <request_id>`);
 *  - the failure window is 24 HOURS (not days).
 * The behaviour itself is pinned by apps/api/test/watchdog/scheduled.test.ts.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getRepoRoot } from "@paperpilot/core";
import { describe, expect, it } from "vitest";
import { jobsOf, readWorkflow, type YamlDoc } from "./helpers.js";

const root = getRepoRoot();
const checks = readFileSync(join(root, "apps/api/src/watchdog/checks.ts"), "utf-8");
const guard = readFileSync(join(root, "apps/pipeline/src/lineage/theme/publishGuard.ts"), "utf-8");
const cli = readFileSync(join(root, "apps/pipeline/src/lineage/theme/cli.ts"), "utf-8");

function constString(name: string): string {
  const m = checks.match(new RegExp(`export const ${name} = "([^"]+)";`));
  expect(m, `checks.ts must export ${name}`).toBeTruthy();
  return m![1]!;
}

describe("#704: watchdog follow-up failure report contracts", () => {
  it("the refusal signature matches every publishGuard refusal message", () => {
    const signature = constString("PUBLISH_GUARD_REFUSAL_SIGNATURE");
    expect(signature.length).toBeGreaterThan(0);
    // Every refusal template in publishGuard.ts (the RegressionRefusedError
    // messages) must carry the signature the watchdog looks for.
    const templates = [...guard.matchAll(/`refusing to replace[^`]*`/g)].map((m) => m[0]);
    expect(templates.length).toBeGreaterThanOrEqual(3);
    for (const t of templates) {
      expect(t).toContain(signature);
    }
  });

  it("the CLI prints the refusal message as an ::error:: annotation (exit 6)", () => {
    // refusedExit: the annotation text is `theme "<theme>": <message>`, so
    // the signature survives into the check-run annotations the watchdog reads.
    expect(cli).toContain("::error::theme ${JSON.stringify(args.theme)}: ${exc.message}");
    expect(cli).toContain("EXIT_REGRESSION_REFUSED");
  });

  it("#705: the runner exit-6 annotation is a second refusal signal, and exit 6 is exclusively the publish-guard code", () => {
    // The watchdog accepts the runner's own exit-code annotation as an
    // alternative to the CLI signature. That is only safe because exit 6
    // is exclusively EXIT_REGRESSION_REFUSED in the theme CLI.
    expect(constString("RUNNER_EXIT6_ANNOTATION")).toBe("Process completed with exit code 6.");
    expect(guard).toContain("EXIT_REGRESSION_REFUSED = 6");
    expect(cli).toContain('result(EXIT_REGRESSION_REFUSED, "regression_refused"');
    // #705 re-review: the runner's "Process completed with exit code 6."
    // signal ASSUMES no other exit-6 source in the generate job — a shell
    // step exiting 6 (or another tool using 6) would mark a real failure as
    // the expected refusal and silence it. Pin that the generate job's own
    // scripts never exit 6; the only exit-6 producer is the theme CLI's
    // publish-guard refusal asserted above. (Standard `uses:` actions fail
    // with exit 1, not 6.)
    const doc = readWorkflow("theme-on-demand.yml");
    const jobs = Object.fromEntries(jobsOf(doc)) as Record<string, YamlDoc>;
    const steps = jobs.generate.steps as YamlDoc[];
    expect(steps.length).toBeGreaterThan(0);
    for (const s of steps) {
      if (typeof s.run === "string") {
        expect(s.run, `generate step "${String(s.name)}" must not exit 6`).not.toMatch(
          /\bexit\s+6\b/,
        );
      }
    }
  });

  it("the watchdog markers match the run-name suffix of both follow-up dispatches", () => {
    expect(constString("ARXIV_REBUILD_MARKER")).toBe("/ arxiv-rebuild-");
    expect(constString("EXPAND_MARKER")).toBe("/ expand-");
    const doc = readWorkflow("theme-on-demand.yml");
    // The run name puts the request_id after " / ", which the markers match.
    expect(doc["run-name"]).toBe(
      "theme-on-demand: ${{ inputs.theme || 'manual' }} / ${{ inputs.request_id || 'manual' }}",
    );
    const jobs = Object.fromEntries(jobsOf(doc)) as Record<string, YamlDoc>;
    const steps = jobs.upgrade.steps as YamlDoc[];
    const expandArm = steps.find((s) =>
      String(s.name).startsWith("Dispatch the expanded rebuild"),
    ) as YamlDoc;
    const rebuildArm = steps.find((s) =>
      String(s.name).startsWith("Dispatch the same-scope budget-40 rebuild"),
    ) as YamlDoc;
    expect(expandArm.run).toContain('-f request_id="expand-${GITHUB_RUN_ID}"');
    expect(rebuildArm.run).toContain('-f request_id="arxiv-rebuild-${GITHUB_RUN_ID}"');
  });

  it("the failure window is 24 hours", () => {
    expect(checks).toMatch(/FOLLOWUP_FAILURE_WINDOW_MS = 24 \* 3_600_000;/);
  });
});
