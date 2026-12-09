/**
 * R2-49: a requested field is published as soon as the quick depth-1 build
 * is released; a small result (depth 1, < 30 papers) is then rebuilt
 * expanded by one more run of the same workflow (`expand=true`), which
 * never chains again and only replaces the published lineage through the
 * publish guard.
 */
import { describe, expect, it } from "vitest";
import { jobsOf, readWorkflow, type YamlDoc } from "./helpers.js";

const doc = readWorkflow("theme-on-demand.yml");
const jobs = Object.fromEntries(jobsOf(doc)) as Record<string, YamlDoc>;
const generateSteps = jobs.generate.steps as YamlDoc[];
const stepNamed = (prefix: string) =>
  generateSteps.find((s) => String(s.name).startsWith(prefix)) as YamlDoc;

describe("theme-on-demand.yml quick-then-upgrade (R2-49)", () => {
  it("has a boolean `expand` input defaulting to false that the Worker never sends", () => {
    expect(doc.on.workflow_dispatch.inputs.expand).toMatchObject({
      type: "boolean",
      default: false,
      required: false,
    });
  });

  it("builds quick (auto-expand) unless expand, and expanded (depth 2) only when expand", () => {
    const quick = stepNamed("Generate theme lineage");
    const expanded = stepNamed("Generate expanded theme lineage");
    expect(quick.if).toBe("inputs.expand != true");
    expect(expanded.if).toBe("inputs.expand == true");
    expect(quick.run).toContain("--auto-expand --defer-sparse-expansion");
    // #606: a theme published at depth 2 is rebuilt at depth 2 directly.
    expect(quick.run).toContain("--match-published");
    expect(expanded.run).toContain("--depth 2 --seeds 10 --width 12");
    expect(expanded.run).not.toContain("--auto-expand");
    for (const f of ["--allow-shrink", "--allow-reaudit", "--allow-incomplete"]) {
      expect(expanded.run).not.toContain(f);
    }
  });

  it("flags a depth-1 result under 30 papers for upgrade, never on the upgrade run itself", () => {
    expect(jobs.generate.outputs.upgrade).toBe("${{ steps.candidate.outputs.upgrade }}");
    const freeze = stepNamed("Freeze candidate metadata");
    expect(freeze.env.EXPAND).toBe("${{ inputs.expand }}");
    expect(freeze.run).toContain('if [ "$EXPAND" != "true" ]');
    expect(freeze.run).toContain("depth===1&&(d.nodes.length<30||d.edges.length<5)");
    expect(freeze.run).toContain('echo "upgrade=$upgrade" >> "$GITHUB_OUTPUT"');
  });

  it("the upgrade job runs after a successful release; the R2-49 arm dispatches expand=true", () => {
    const upgrade = jobs.upgrade;
    expect(upgrade.needs).toEqual(["generate", "release"]);
    // #702 (D6a): the same job also fires for a truncated new-field run
    // (arxiv_rebuild); its SAME-SCOPE expand=false arm is pinned in
    // r702-g1-new-field-arxiv-budget.test.ts.
    expect(upgrade.if).toBe(
      "needs.release.result == 'success' && (needs.generate.outputs.upgrade == 'true' || needs.generate.outputs.arxiv_rebuild == 'true')",
    );
    expect(upgrade.permissions).toEqual({ actions: "write" });
    const steps = upgrade.steps as YamlDoc[];
    const arm = steps.find((s) =>
      String(s.name).startsWith("Dispatch the expanded rebuild"),
    ) as YamlDoc;
    expect(arm.if).toBe("needs.generate.outputs.upgrade == 'true'");
    expect(arm.run).toContain("gh workflow run theme-on-demand.yml");
    expect(arm.run).toContain("-f expand=true");
    expect(arm.run).toContain('-f theme="$THEME_INPUT"');
    expect(arm.run).not.toContain("expand=false");
  });
});
