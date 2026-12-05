/**
 * #642 (design 54 D3, user decision 2026-12-06): a theme's side files
 * (new-papers.json / feed.xml / code-links.json) are built after its page
 * is live, by theme-feeds.yml for that one theme, instead of inside the
 * on-demand generate job. Contract:
 *  - generate still builds them for a quick result the `upgrade` job
 *    rebuilds (a side-file commit during the upgrade's generation would make
 *    its promote refuse), and only then;
 *  - the on-demand `side-files` job dispatches theme-feeds with the slug
 *    after a successful publish (or an unchanged lineage), never fails the
 *    run, and only needs `actions: write`;
 *  - theme-feeds' one-theme mode runs the same CLI with the same flags as
 *    the old step, best effort, commits only that theme's side files and
 *    the manifest, and releases through its own (full) release job;
 *  - per-theme concurrency groups (a group keeps one pending run).
 */
import { describe, expect, it } from "vitest";
import { jobsOf, readWorkflow, type YamlDoc } from "./helpers.js";

const onDemand = Object.fromEntries(jobsOf(readWorkflow("theme-on-demand.yml"))) as Record<
  string,
  YamlDoc
>;
const gen = onDemand.generate.steps as YamlDoc[];
const feedsDoc = readWorkflow("theme-feeds.yml") as YamlDoc;
const feedsJob = feedsDoc.jobs.feeds as YamlDoc;
const feedsSteps = feedsJob.steps as YamlDoc[];

describe("theme-on-demand: side files after the publish (#642)", () => {
  it("generate builds them only for a run the upgrade job rebuilds", () => {
    const step = gen.find((s) => String(s.name).startsWith("Build side files"));
    expect(step?.if).toBe("steps.candidate.outputs.upgrade == 'true'");
    expect(step?.["continue-on-error"]).toBe(true);
    expect(step?.run).toContain('--theme "$slug" --max-credits 10');
  });

  const job = onDemand["side-files"];

  it("dispatches theme-feeds for the slug after the page is live, best effort", () => {
    expect(job).toBeDefined();
    expect(job.needs).toEqual(["generate", "promote", "release"]);
    expect(String(job.if).replace(/\s+/g, " ").trim()).toBe(
      "always() && needs.generate.result == 'success' && needs.generate.outputs.upgrade != 'true' && " +
        "needs.promote.result == 'success' && " +
        "(needs.release.result == 'success' || needs.promote.outputs.changed != 'true')",
    );
    expect(job["continue-on-error"]).toBe(true);
    expect(job.permissions).toEqual({ actions: "write" });
    const run = String(job.steps[0].run);
    expect(run).toContain("gh workflow run theme-feeds.yml");
    expect(run).toContain("--ref develop");
    expect(run).toContain('-f theme="${PRIMARY_PATH##*/}"');
    // The slug is validated with the promote job's pattern before use.
    expect(job.steps[0].env.PRIMARY_PATH_RE).toBe(
      onDemand.promote.steps.find((s: YamlDoc) => s.id === "promote").env.PRIMARY_PATH_RE,
    );
    expect(run.indexOf("=~ $PRIMARY_PATH_RE")).toBeLessThan(run.indexOf("gh workflow run"));
    expect(job.steps[0].env.PRIMARY_PATH).toBe("${{ needs.generate.outputs.primary_path }}");
  });

  it("nothing on the publish path or the upgrade waits for it", () => {
    for (const [id, j] of Object.entries(onDemand)) {
      const needs = ([] as string[]).concat(j.needs ?? []);
      expect(needs, id).not.toContain("side-files");
    }
  });
});

describe("theme-feeds one-theme mode (#642)", () => {
  const input = feedsDoc.on.workflow_dispatch.inputs.theme;
  const cli = feedsSteps.find((s) => String(s.run ?? "").includes("themeFeedsCli.ts")) as YamlDoc;
  const commit = feedsSteps.find((s) => s.name === "Commit feeds to develop") as YamlDoc;
  const single = String(cli.run).slice(0, String(cli.run).indexOf('if ! [[ "${DAYS:-30}"'));

  it("takes an optional slug and keeps one concurrency group per theme", () => {
    expect(input).toMatchObject({ required: false, default: "", type: "string" });
    expect(feedsDoc.concurrency).toEqual({
      group: "theme-feeds-${{ inputs.theme || 'all' }}",
      "cancel-in-progress": false,
    });
  });

  it("validates the slug and runs the old step's command, best effort", () => {
    expect(cli.env.THEME_SLUG).toBe("${{ inputs.theme }}");
    expect(cli.env.THEME_SLUG_RE).toBe("^[a-z0-9-]{1,64}$");
    expect(single).toContain('[[ "$THEME_SLUG" =~ $THEME_SLUG_RE ]]');
    expect(single).toContain('test -f "data/published/themes/$THEME_SLUG/lineage.json"');
    const oldStep = gen.find((s) => String(s.name).startsWith("Build side files"));
    const oldFlags = String(oldStep?.run).match(
      /themeFeedsCli\.ts \\\s*--theme "\$slug" (.*?) \|\|/s,
    )?.[1];
    const newFlags = single.match(/themeFeedsCli\.ts \\\s*--theme "\$THEME_SLUG" (.*?) \|\|/s)?.[1];
    expect(oldFlags).toBe("--max-credits 10");
    expect(newFlags).toBe(oldFlags);
    expect(single).toMatch(/exit 0\s*fi\s*$/);
  });

  it("commits only that theme's side files and the manifest; releases itself", () => {
    const run = String(commit.run);
    const branch = run.slice(run.indexOf('if [ -n "${THEME_SLUG:-}" ]'), run.indexOf("else"));
    for (const f of ["new-papers.json", "feed.xml", "code-links.json"]) {
      expect(branch).toContain(`"data/published/themes/$THEME_SLUG/${f}"`);
    }
    expect(branch).toContain('if [ -f "$p" ]; then files+=("$p"); fi');
    expect(branch).toContain("data/published/themes/themes-manifest.json");
    expect(branch).not.toContain("lineage.json");
    expect(branch).not.toContain("*");
    expect(commit.env.THEME_SLUG).toBe("${{ inputs.theme }}");
    const release = feedsDoc.jobs.release as YamlDoc;
    expect(release.uses).toBe("./.github/workflows/pages-release.yml");
    expect(release.if).toBe("needs.feeds.outputs.changed == 'true'");
  });
});
