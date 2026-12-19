/**
 * #755 (THROWAWAY, design 56 stage 1 PR3, #742): the Pacer measurement
 * workflow can never publish — it only rebuilds an already published theme
 * into $RUNNER_TEMP, with read-only permissions, and saves no cache.
 */
import { describe, expect, it } from "vitest";
import { jobsOf, readWorkflow, readWorkflowRawText, type YamlDoc } from "./helpers.js";

const FILE = "pacer-measure.yml";

describe("#755 pacer-measure.yml never publishes", () => {
  const doc = readWorkflow(FILE);
  const raw = readWorkflowRawText(FILE);
  const jobs = jobsOf(doc);
  const steps = (jobs[0]?.[1]?.steps ?? []) as YamlDoc[];

  it("is dispatch-only, one read-only job", () => {
    expect(Object.keys(doc.on)).toEqual(["workflow_dispatch"]);
    expect(jobs.map(([id]) => id)).toEqual(["measure"]);
    expect(jobs[0]?.[1]?.permissions).toEqual({ contents: "read" });
  });

  it("lane is a choice of quick / background", () => {
    const lane = doc.on.workflow_dispatch.inputs.lane;
    expect(lane.type).toBe("choice");
    expect(lane.options).toEqual(["background", "quick"]);
  });

  it("no promote / release / push / cache save anywhere", () => {
    for (const forbidden of [
      "release/cli.ts promote",
      "pages-release.yml",
      "git push",
      "actions/cache/save",
      "contents: write",
    ]) {
      expect(raw, forbidden).not.toContain(forbidden);
    }
    for (const s of steps) {
      if (typeof s.uses === "string" && s.uses.startsWith("actions/cache@")) {
        throw new Error(
          `${String(s.name)}: actions/cache saves on exit; use actions/cache/restore`,
        );
      }
    }
  });

  it("#773: pacer=off unsets the Pacer env for that run only (default on)", () => {
    const pacer = doc.on.workflow_dispatch.inputs.pacer;
    expect(pacer.type).toBe("choice");
    expect(pacer.options).toEqual(["on", "off"]);
    expect(pacer.default).toBe("on");
    const build = steps.find(
      (s) => s.name === "Rebuild the theme into a temporary path (Pacer on)",
    );
    expect((build?.env as YamlDoc)?.PACER_MODE).toBe("${{ inputs.pacer || 'on' }}");
    const run = String(build?.run);
    expect(run).toContain('if [ "$PACER_MODE" = "off" ]; then');
    expect(run).toContain(
      "unset PAPERPILOT_PACER_URL PAPERPILOT_PACER_TOKEN PAPERPILOT_PACER_LANE",
    );
    // on (the default) still refuses to run without the Pacer settings
    expect(run).toContain(
      'elif [ -z "$PAPERPILOT_PACER_URL" ] || [ -z "$PAPERPILOT_PACER_TOKEN" ]; then',
    );
  });

  it("refuses a slug that is not published (never a new field)", () => {
    const resolve = steps.find((s) => s.name === "Resolve the published theme");
    expect(resolve?.run).toContain('test -f "$f"');
    expect(resolve?.run).toContain("data/published/themes/$SLUG/lineage.json");
  });

  it("the theme CLI writes only to $RUNNER_TEMP (--output), after copying the published file there", () => {
    const build = steps.find(
      (s) => s.name === "Rebuild the theme into a temporary path (Pacer on)",
    );
    const run = String(build?.run);
    expect(run).toContain('out="$RUNNER_TEMP/measure"');
    expect(run).toContain('cp "$PUBLISHED" "$out/lineage.json"');
    expect(run).toContain('--output "$out/lineage.json"');
    expect(run).toContain("--match-published");
  });

  it("#766: the build has its own deadline inside the job's, forwards a cancel, and the stats line is always printed", () => {
    const job = jobs[0]?.[1] as YamlDoc;
    expect(Number(job["timeout-minutes"])).toBeGreaterThanOrEqual(150);
    const build = steps.find(
      (s) => s.name === "Rebuild the theme into a temporary path (Pacer on)",
    );
    const deadline = Number((build?.env as YamlDoc)?.BUILD_TIMEOUT_MIN);
    expect(deadline).toBeGreaterThan(0);
    // stats, compare and upload still fit after the build's deadline
    expect(deadline + 15).toBeLessThanOrEqual(Number(job["timeout-minutes"]));
    const run = String(build?.run);
    expect(run).toContain('timeout --signal=TERM --kill-after=30s "${BUILD_TIMEOUT_MIN}m"');
    expect(run).toContain("trap '");
    expect(run).toContain("INT TERM");
    expect(run).toContain('tee "$out/pacer-stderr.log"');
    const stats = steps.find((s) => s.name === "Pacer stats line");
    expect(stats?.if).toBe("always()");
    expect(String(stats?.run)).toContain("^global pacer stats:");
  });
});
