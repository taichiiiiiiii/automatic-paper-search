/**
 * R4-3 (design 48 P1-1 / P1-2): theme-feeds.yml contract — dispatch only
 * (no `schedule:`; the Worker cron dispatches it once enabled), develop
 * only, embedding caches restored before the CLI (gate kept on), the
 * OpenAlex key passed, a run credit cap, and the commit limited to the
 * side files (never lineage.json, whose sha256 the audit binds).
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TOPIC_EMBEDDING_MODEL } from "../../src/lineage/theme/topicEmbedding.js";
import { jobsOf, readWorkflow, type YamlDoc } from "./helpers.js";

const doc = readWorkflow("theme-feeds.yml");
const job = jobsOf(doc).find(([id]) => id === "feeds")![1] as YamlDoc;
const steps = job.steps as YamlDoc[];
const find = (pred: (s: YamlDoc) => boolean) => steps.findIndex(pred);

describe("theme-feeds.yml (R4-3)", () => {
  it("releases the pushed commit itself (a GITHUB_TOKEN push does not trigger pages.yml)", () => {
    const release = jobsOf(doc).find(([id]) => id === "release")?.[1] as YamlDoc | undefined;
    expect(release).toBeDefined();
    expect(release!.uses).toBe("./.github/workflows/pages-release.yml");
    expect(release!.secrets).toBe("inherit");
    expect(release!.needs).toBe("feeds");
    expect(release!.if).toBe("needs.feeds.outputs.changed == 'true'");
    expect(release!.with.source_sha).toBe("${{ needs.feeds.outputs.source_sha }}");
    expect(release!.with.release_kind).toBe("normal");
    expect(job.outputs.changed).toBe("${{ steps.commit.outputs.changed }}");
  });

  it("allows 45 minutes so a slow OpenAlex (transient 504s) does not drop the weekly update (#728)", () => {
    expect(job["timeout-minutes"]).toBe(45);
  });

  it("is dispatch-only and runs on develop", () => {
    expect(Object.keys(doc.on)).toEqual(["workflow_dispatch"]);
    expect(job.if).toBe("github.ref == 'refs/heads/develop'");
    expect(doc.permissions).toEqual({});
    expect(job.permissions).toEqual({ contents: "write", actions: "read" }); // #957: the re-run guard
  });

  it("restores the topic-embedding caches before the CLI and keeps the gate on", () => {
    const model = find((s) => s.name === "Restore topic-embedding model");
    const vectors = find((s) => s.name === "Restore topic-embedding vectors");
    const cli = find((s) => typeof s.run === "string" && s.run.includes("themeFeedsCli.ts"));
    expect(steps[model]!.with.key).toContain(TOPIC_EMBEDDING_MODEL.revision);
    expect(model).toBeLessThan(vectors);
    expect(vectors).toBeLessThan(cli);
    expect(steps[cli]!.run).not.toContain("--no-topic-embedding");
    expect(steps[cli]!.run).toContain("--max-credits");
    expect(steps[cli]!.env.PAPERPILOT_OPENALEX_API_KEY).toBe(
      "${{ secrets.PAPERPILOT_OPENALEX_API_KEY }}",
    );
  });

  // #535: vision-transformer (processed last) hit the 12-page cap two weeks
  // running (2,286 of 2,400 rows) with only 25 of 80 run pages left for it.
  const cliRun = () =>
    steps[find((s) => typeof s.run === "string" && s.run.includes("themeFeedsCli.ts"))]!
      .run as string;
  const flag = (name: string) => {
    const m = cliRun().match(new RegExp(`--${name} (\\d+)`));
    expect(m, `--${name} missing`).not.toBeNull();
    return Number(m![1]);
  };

  it("gives each theme up to 30 pages (#535, #694)", () => {
    expect(flag("max-pages")).toBe(30);
  });

  it("gives the whole run 200 pages (#599)", () => {
    expect(flag("max-credits")).toBe(200);
  });

  it("keeps the run cap far below the keyed OpenAlex budget (#535)", () => {
    // $1/day keyed budget at $0.0001 per list page = 10,000 pages. The key is
    // shared with theme-on-demand / regen-themes (--max-credits 10 each), so
    // this run stays at or under a quarter of it; it must also cover one full theme.
    const credits = flag("max-credits");
    expect(credits).toBeLessThanOrEqual(2500);
    expect(credits).toBeGreaterThanOrEqual(flag("max-pages"));
  });

  // #732: the job timeout (45) is all-or-nothing — a cancelled job never runs
  // the commit step. The CLI's own wall-clock budget stops starting themes at
  // 30 minutes and a GNU `timeout` hard-caps a running theme at 38 minutes.
  const minutesOf = (n: string) => Number(cliRun().match(new RegExp(`${n}\\s+(\\d+)m`))![1]);
  it("passes a 30-minute budget under a 38-minute hard cap, well inside the job timeout (#732)", () => {
    const timeoutMin = job["timeout-minutes"] as number;
    const hard = Number(cliRun().match(/timeout --signal=TERM --kill-after=30s (\d+)m/)?.[1]);
    expect(hard).toBe(38);
    expect(flag("budget-minutes")).toBe(30);
    expect(flag("budget-minutes")).toBeLessThan(hard);
    expect(hard).toBeLessThanOrEqual(timeoutMin - 5);
    expect(cliRun()).toMatch(/timeout [^\n]*\\\n\s+pnpm exec tsx [^\n]*themeFeedsCli\.ts/);
    expect(minutesOf("--kill-after=30s")).toBe(38);
  });

  function runStep(dir: string, out: string) {
    const cli =
      steps[find((s) => typeof s.run === "string" && s.run.includes("themeFeedsCli.ts"))]!;
    return spawnSync("bash", ["-c", cli.run as string], {
      env: { PATH: `${dir}:${process.env.PATH}`, GITHUB_OUTPUT: out, DAYS: "30" },
      encoding: "utf8",
    });
  }

  it("a partial run (exit 4) or a hard timeout (124 / 137) still reaches the manifest refresh, commit and release (#732)", () => {
    const cliIdx = find((s) => typeof s.run === "string" && s.run.includes("themeFeedsCli.ts"));
    const dir = mkdtempSync(join(tmpdir(), "theme-feeds-wf-"));
    try {
      const out = join(dir, "github_output");
      // stub `timeout` (absent on macOS): drop its 3 option args, run the rest
      writeFileSync(join(dir, "timeout"), '#!/usr/bin/env bash\nshift 3\nexec "$@"\n');
      chmodSync(join(dir, "timeout"), 0o755);
      const stubPnpm = (rc: number) => {
        writeFileSync(join(dir, "pnpm"), `#!/usr/bin/env bash\nexit ${rc}\n`);
        chmodSync(join(dir, "pnpm"), 0o755);
      };
      for (const rc of [4, 124, 137]) {
        writeFileSync(out, "");
        stubPnpm(rc);
        const res = runStep(dir, out);
        expect(res.status, res.stdout + res.stderr).toBe(0);
        expect(readFileSync(out, "utf8")).toContain(`rc=${rc}`);
        expect(res.stdout).toContain("::warning::");
      }
      // timeout itself exiting 124 (the real wrapper killing the CLI)
      writeFileSync(join(dir, "timeout"), "#!/usr/bin/env bash\nexit 124\n");
      writeFileSync(out, "");
      const killed = runStep(dir, out);
      expect(killed.status, killed.stdout + killed.stderr).toBe(0);
      expect(readFileSync(out, "utf8")).toContain("rc=124");
      // and a real failure (incl. exit 1: no theme succeeded) still fails the step
      writeFileSync(join(dir, "timeout"), '#!/usr/bin/env bash\nshift 3\nexec "$@"\n');
      for (const rc of [1, 2]) {
        stubPnpm(rc);
        expect(runStep(dir, out).status).toBe(rc);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    // Steps after the CLI carry no `if:` gating them on the CLI's outcome, so
    // a successful (partial) CLI step leads to the commit and the release.
    for (const s of steps.slice(cliIdx + 1)) expect(s.if, String(s.name)).toBeUndefined();
    expect(steps.slice(cliIdx + 1).map((s) => s.name)).toContain("Commit feeds to develop");
  });

  it("commits only the side files", () => {
    const commit = steps[find((s) => s.name === "Commit feeds to develop")]!;
    expect(commit.run).toContain("release/cli.ts commit-push");
    expect(commit.run).not.toContain("lineage.json");
    for (const f of ["new-papers.json", "feed.xml", "code-links.json", "hf-papers/papers.json"]) {
      expect(commit.run).toContain(f);
    }
  });
});

describe("side files for newly created themes (R4-4)", () => {
  const onDemand = readWorkflow("theme-on-demand.yml");
  const gen = (jobsOf(onDemand).find(([id]) => id === "generate")![1] as YamlDoc)
    .steps as YamlDoc[];

  it("theme-on-demand builds the new slug's side files after the lineage, before packaging, best effort", () => {
    const lineage = gen.findIndex((s) => s.name === "Generate theme lineage");
    const feeds = gen.findIndex(
      (s) => typeof s.run === "string" && s.run.includes("themeFeedsCli.ts"),
    );
    const pack = gen.findIndex((s) => s.name === "Package exact theme candidate");
    expect(feeds).toBeGreaterThan(lineage);
    expect(feeds).toBeLessThan(pack);
    const step = gen[feeds]!;
    expect(step.run).toContain('--theme "$slug"');
    expect(step.run).toContain("--max-credits 10");
    // a feed failure must not fail the publication
    expect(step.run).toMatch(/exit 0\s*$/);
    expect(step["continue-on-error"] === true || /\|\| rc=\$\?/.test(step.run)).toBe(true);
    expect(step.env.PAPERPILOT_OPENALEX_API_KEY).toBe("${{ secrets.PAPERPILOT_OPENALEX_API_KEY }}");
  });

  it("regen-themes builds missing side files before the manifest refresh, never failing the run", () => {
    const regen = readWorkflow("regen-themes.yml");
    const st = (
      jobsOf(regen).find(([, j]) =>
        ((j as YamlDoc).steps as YamlDoc[] | undefined)?.some(
          (s) => s.name === "Refresh candidate projections",
        ),
      )![1] as YamlDoc
    ).steps as YamlDoc[];
    const feeds = st.findIndex(
      (s) => typeof s.run === "string" && s.run.includes("themeFeedsCli.ts"),
    );
    const refresh = st.findIndex((s) => s.name === "Refresh candidate projections");
    expect(feeds).toBeGreaterThanOrEqual(0);
    expect(feeds).toBeLessThan(refresh);
    expect(st[feeds]!.run).toContain("--max-credits 10");
    expect(st[feeds]!.run).toMatch(/exit 0\s*$/);
  });

  it("theme-feeds regenerates and commits the manifest so new side files get flagged", () => {
    const refresh = find((s) => s.name === "Refresh themes manifest side-file flags");
    const cli = find((s) => typeof s.run === "string" && s.run.includes("themeFeedsCli.ts"));
    const commit = find((s) => s.name === "Commit feeds to develop");
    expect(refresh).toBeGreaterThan(cli);
    expect(refresh).toBeLessThan(commit);
    expect(steps[refresh]!.run).toContain("generateThemesManifestCli.ts");
    expect(steps[commit]!.run).toContain("themes-manifest.json");
    // lineage.json stays out of the commit set
    expect(steps[commit]!.run).not.toContain("lineage.json");
  });
});
