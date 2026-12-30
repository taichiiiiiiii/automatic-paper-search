/**
 * R2-49: a requested field is published as soon as the quick depth-1 build
 * is released; a small result (depth 1, < 30 papers) is then rebuilt
 * expanded by one more run of the same workflow (`expand=true`), which
 * never chains again and only replaces the published lineage through the
 * publish guard.
 * #704: that expand dispatch carries the request_id marker
 * `expand-<run id>` (run name `… / expand-<id>`) so the Worker watchdog
 * can tell it from a visitor run, exactly like the arxiv-rebuild follow-up.
 */
import { describe, expect, it } from "vitest";
import {
  jobsOf,
  readWorkflow,
  readWorkflowRawText,
  withoutNewOnlyGuard,
  type YamlDoc,
} from "./helpers.js";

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
    expect(withoutNewOnlyGuard(quick.if)).toBe("inputs.expand != true");
    expect(withoutNewOnlyGuard(expanded.if)).toBe("inputs.expand == true");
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
    // #704: the expand dispatch is marked like the arxiv-rebuild follow-up.
    expect(arm.run).toContain('-f request_id="expand-${GITHUB_RUN_ID}"');
    expect(arm.run).not.toContain("expand=false");
  });

  it("#704: the expand marker matches REQUEST_ID_RE in theme-on-demand and pages-release, never the visitor id pattern", () => {
    const steps = jobs.upgrade.steps as YamlDoc[];
    const arm = steps.find((s) =>
      String(s.name).startsWith("Dispatch the expanded rebuild"),
    ) as YamlDoc;
    expect(arm.run).toContain('-f request_id="expand-${GITHUB_RUN_ID}"');
    const marker = "expand-12345678901";
    // theme-on-demand's early validate step declares REQUEST_ID_RE.
    const validate = generateSteps.find((s) =>
      String(s.name).startsWith("Validate input early"),
    ) as YamlDoc;
    expect(marker).toMatch(new RegExp(String(validate.env.REQUEST_ID_RE)));
    // pages-release.yml validates the same shape inline (release receives
    // the request_id from the caller).
    const releaseRaw = readWorkflowRawText("pages-release.yml");
    const releaseRe = releaseRaw.match(/"\$REQUEST_ID" =~ (\^\S+) \]\]/);
    expect(releaseRe).toBeTruthy();
    expect(marker).toMatch(new RegExp(releaseRe![1]!));
    // The Worker's visitor request ids are theme-<uuid>
    // (apps/api/src/lib/request-id.ts): the marker never collides, so
    // run-status matching (pickMatchingRun) is unaffected.
    expect(marker).not.toMatch(
      /^theme-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });
});
