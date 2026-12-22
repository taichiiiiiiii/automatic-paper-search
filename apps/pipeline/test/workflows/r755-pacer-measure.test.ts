/**
 * #755 (THROWAWAY, design 56 stage 1 PR3, #742): the Pacer measurement
 * workflow can never publish — it only rebuilds an already published theme
 * into $RUNNER_TEMP, with read-only permissions, and saves no cache.
 */
import { describe, expect, it } from "vitest";
import { jobsOf, readWorkflow, readWorkflowRawText, type YamlDoc } from "./helpers.js";

const FILE = "pacer-measure.yml";
const BUILD_STEP = "Rebuild the theme into a temporary path";

describe("#755 pacer-measure.yml never publishes", () => {
  const doc = readWorkflow(FILE);
  const raw = readWorkflowRawText(FILE);
  const jobs = jobsOf(doc);
  const steps = (jobs[0]?.[1]?.steps ?? []) as YamlDoc[];

  it("is dispatch-only, one read-only job", () => {
    expect(Object.keys(doc.on)).toEqual(["workflow_dispatch"]);
    expect(jobs.map(([id]) => id)).toEqual(["measure"]);
    // #773: actions: read only for the pacer=off guard's `gh run list`
    expect(jobs[0]?.[1]?.permissions).toEqual({ contents: "read", actions: "read" });
    expect(doc.permissions).toEqual({});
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
    const build = steps.find((s) => s.name === BUILD_STEP);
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

  it("#773: one run at a time (concurrency group, never cancelled)", () => {
    expect(doc.concurrency).toEqual({ group: "pacer-measure", "cancel-in-progress": false });
  });

  it("#773: the header says pacer=off is outside the global ledger and only with no other S2/arXiv run", () => {
    const header = raw.slice(0, raw.indexOf("\non:")).replace(/\n#\s*/g, " ");
    expect(header).toContain(
      "pacer=on (the default): every S2 / arXiv send goes through the global Pacer",
    );
    expect(header).toContain("OUTSIDE the global Pacer's ledger");
    expect(header).toContain(
      "Dispatch pacer=off ONLY when no other S2/arXiv-sending run (pacer-measure, theme-on-demand, regen-themes, conference-lineage-regen, collect-weekly) is queued or in progress",
    );
    expect(header).toContain("The on/off pair of acceptance (4) runs one after the other");
    expect(header).not.toContain("The global Pacer is always on here");
  });

  it("#773: pacer=off is refused before the build while another S2/arXiv run is queued or running", () => {
    const names = steps.map((s) => String(s.name));
    const guardName = "Refuse pacer=off while other S2 / arXiv runs are active";
    const gi = names.indexOf(guardName);
    expect(gi).toBeGreaterThanOrEqual(0);
    expect(gi).toBeLessThan(names.indexOf(BUILD_STEP));
    const guard = steps[gi] as YamlDoc;
    expect(guard.if).toBe("inputs.pacer == 'off'");
    const env = guard.env as YamlDoc;
    expect(env.GH_TOKEN).toBe("${{ github.token }}");
    expect(env.RUN_ID).toBe("${{ github.run_id }}");
    const run = String(guard.run);
    for (const wf of [
      "pacer-measure.yml",
      "theme-on-demand.yml",
      "regen-themes.yml",
      "conference-lineage-regen.yml",
      "collect-weekly.yml",
      "stage0-s2-probe.yml",
    ]) {
      expect(run, wf).toContain(wf);
    }
    expect(run).toMatch(/for st in [^;\n]*\bin_progress\b[^;\n]*\bqueued\b/);
    // --all: runs of a since-disabled workflow are listed too (#774 re-review)
    expect(run).toContain('gh run list -R "$REPO" --all --workflow "$wf" --status "$st"');
    expect(run).toContain('[ "$id" = "$RUN_ID" ] && continue');
    expect(run).toContain("exit 1");
    expect(run).toContain("::warning::pacer=off");
    // the build's off branch warns too
    const build = steps.find((s) => s.name === BUILD_STEP);
    expect(String(build?.run)).toContain("::warning::pacer=off");
  });

  it("refuses a slug that is not published (never a new field)", () => {
    const resolve = steps.find((s) => s.name === "Resolve the published theme");
    expect(resolve?.run).toContain('test -f "$f"');
    expect(resolve?.run).toContain("data/published/themes/$SLUG/lineage.json");
  });

  it("the theme CLI writes only to $RUNNER_TEMP (--output), after copying the published file there", () => {
    const build = steps.find((s) => s.name === BUILD_STEP);
    const run = String(build?.run);
    expect(run).toContain('out="$RUNNER_TEMP/measure"');
    expect(run).toContain('cp "$PUBLISHED" "$out/lineage.json"');
    expect(run).toContain('--output "$out/lineage.json"');
    expect(run).toContain("--match-published");
  });

  it("#766: the build has its own deadline inside the job's, forwards a cancel, and the stats line is always printed", () => {
    const job = jobs[0]?.[1] as YamlDoc;
    expect(Number(job["timeout-minutes"])).toBeGreaterThanOrEqual(150);
    const build = steps.find((s) => s.name === BUILD_STEP);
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
  it("#845 container_parity: the Container's inputs (no published copy / --match-published, cache emptied except models, no identity aliases)", () => {
    const input = doc.on.workflow_dispatch.inputs.container_parity;
    expect(input.type).toBe("boolean");
    expect(input.default).toBe(false);
    const names = steps.map((s) => String(s.name));
    const matchName = "Match a pipeline Container's inputs (container_parity)";
    const mi = names.indexOf(matchName);
    expect(mi).toBeGreaterThan(names.indexOf("Put git-tracked cache files back"));
    expect(mi).toBeGreaterThan(names.indexOf("Restore topic-embedding vectors"));
    expect(mi).toBeLessThan(names.indexOf(BUILD_STEP));
    const match = steps[mi] as YamlDoc;
    expect(match.if).toBe("inputs.container_parity == true");
    const mrun = String(match.run);
    // the image bakes only the model: keep models/, drop everything else
    expect(mrun).toContain(
      "find data/state/lineage-cache -mindepth 1 -maxdepth 1 ! -name models -exec rm -rf {} +",
    );
    expect(mrun).toContain("rm -f data/published/identity-aliases-v1.json");
    const build = steps.find((s) => s.name === BUILD_STEP);
    expect((build?.env as YamlDoc)?.CONTAINER_PARITY).toBe(
      "${{ inputs.container_parity && 'true' || 'false' }}",
    );
    const run = String(build?.run);
    expect(run).toContain("match_args=(--match-published --allow-reaudit)");
    expect(run).toContain('if [ "$CONTAINER_PARITY" = "true" ]; then');
    expect(run).toContain("match_args=()");
    expect(run).toContain('"${match_args[@]}"');
    // the published copy happens only in the else branch
    const branch = run.slice(
      run.indexOf('if [ "$CONTAINER_PARITY"'),
      run.indexOf("fi\n", run.indexOf('if [ "$CONTAINER_PARITY"')),
    );
    expect(branch.indexOf("else")).toBeLessThan(
      branch.indexOf('cp "$PUBLISHED" "$out/lineage.json"'),
    );
    // a failed parity build leaves no file: the compare step says so, it does not crash
    const compare = steps.find((s) => s.name === "Compare with the published lineage");
    expect(String(compare?.run)).toContain('if [ ! -f "$RUNNER_TEMP/measure/lineage.json" ]; then');
  });
});
