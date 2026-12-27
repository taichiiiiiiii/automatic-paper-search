/**
 * design 57 §12 PR3a (#788): GitHub-side workflow changes before stage 4.
 *
 * - D-57-5 (i): `admit` is the FIRST step of pages-release's first job
 *   (fast-publish, and validate for every other caller), never a job of its
 *   own (#602); a stale release skips the rest of that job and every later
 *   job. Its bash runs here against a fake `gh` (canned compare answers).
 * - D-57-5 (ii)/(iii): pages.yml's own concurrency, and per-caller
 *   concurrency (queue: max) on the `release` job of theme-on-demand /
 *   collect-weekly / conference-on-demand, with generate/promote unqueued.
 * - data-audit's concurrency (PR runs cancel, pushes do not).
 * - D-57-6: tests.yml pushes get a per-commit group (never cancelled) and
 *   skip pushes that touch only served paths (pinned to isServedRepoPath).
 * - No workflow starts on a push to `cf/**` (design 57 §2.3).
 * - D-57-13: regen-themes packages and promotes only the changed theme dirs.
 * - D-57-14: theme-feeds' commit-push rebuilds the manifest after each rebase.
 * - #787 review: every candidate `computeThemeQualityCli` gets `--now` from
 *   the freeze step that precedes it; the other promoters' candidates hold
 *   no `_quality.json` (promote rebuilds it with `--now <as_of>`).
 */
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRepoRoot } from "@paperpilot/core";
import { isServedRepoPath } from "@paperpilot/core/served-paths";
import { afterAll, describe, expect, it } from "vitest";
import { jobsOf, readAllWorkflows, readWorkflow, type YamlDoc } from "./helpers.js";

const STALE_GUARD = "steps.admit.outputs.stale != 'true'";

function job(file: string, id: string): YamlDoc {
  const found = jobsOf(readWorkflow(file)).find(([j]) => j === id);
  if (!found) throw new Error(`${file}: job ${id} not found`);
  return found[1];
}

function stepsOf(file: string, id: string): YamlDoc[] {
  return job(file, id).steps as YamlDoc[];
}

function freshnessAdmitPaths(id: string): string {
  const step = stepsOf("pages-release.yml", id).find((s) => s.id === "freshness");
  if (!step) throw new Error(`${id}: freshness step not found`);
  return step.env.ADMIT_PATHS as string;
}

describe("D-57-5 (i): admit is the first step of pages-release's first job", () => {
  it("adds no job (#602): the job list is unchanged", () => {
    expect(jobsOf(readWorkflow("pages-release.yml")).map(([j]) => j)).toEqual([
      "fast-publish",
      "validate",
      "full-validation",
      "build",
      "publish",
      "record",
    ]);
  });

  for (const id of ["fast-publish", "validate"]) {
    it(`${id}: step 0 is admit, the job outputs stale, and every other step is guarded`, () => {
      const steps = stepsOf("pages-release.yml", id);
      expect(steps[0].id).toBe("admit");
      expect(steps[0].if).toBeUndefined();
      expect(steps[0].env.GH_TOKEN).toBe("${{ github.token }}");
      expect(job("pages-release.yml", id).outputs.stale).toBe("${{ steps.admit.outputs.stale }}");
      for (const s of steps.slice(1)) {
        expect(String(s.if ?? ""), `${id} / ${s.name}`).toContain(STALE_GUARD);
        // A conjunction, so an existing condition is never widened.
        if (String(s.if) !== STALE_GUARD) {
          expect(String(s.if).startsWith(`${STALE_GUARD} && (`)).toBe(true);
        }
      }
    });
  }

  it("uses the same path set as both freshness checks before the deploy", () => {
    const fp = stepsOf("pages-release.yml", "fast-publish")[0].env.ADMIT_PATHS;
    const v = stepsOf("pages-release.yml", "validate")[0].env.ADMIT_PATHS;
    expect(fp).toBe(v);
    expect(fp).toBe(freshnessAdmitPaths("fast-publish"));
    expect(fp).toBe(freshnessAdmitPaths("publish"));
    expect(stepsOf("pages-release.yml", "fast-publish")[0].run).toBe(
      stepsOf("pages-release.yml", "validate")[0].run,
    );
  });

  it("keeps the freshness check right before the deploy", () => {
    for (const id of ["fast-publish", "publish"]) {
      const names = stepsOf("pages-release.yml", id).map((s) => s.name as string);
      const fresh = names.indexOf("Reject stale release before deployment");
      const deploy = names.indexOf("Deploy to Cloudflare Pages");
      expect(fresh).toBeGreaterThan(-1);
      expect(deploy).toBeGreaterThan(fresh);
    }
  });

  it("a stale fast-publish skips validate, a stale validate skips build (and so publish/record)", () => {
    expect(job("pages-release.yml", "validate").if).toContain(
      "needs.fast-publish.outputs.stale != 'true'",
    );
    expect(job("pages-release.yml", "build").if).toContain(
      "needs.validate.outputs.stale != 'true'",
    );
    expect(job("pages-release.yml", "publish").needs).toBe("build");
    // record needs a deployed publish or fast-publish; a stale run deploys nothing.
    expect(job("pages-release.yml", "record").if).toContain("outputs.deployed == 'true'");
  });
});

describe("D-57-5 (i): the admit script (fake gh, canned compare answers)", () => {
  const SHA = "a".repeat(40);
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  /** Run admit with `gh api` answering `answer` (or failing when null). */
  function runAdmit(
    answer: unknown,
    source = SHA,
  ): { stale: string; stdout: string; status: number | null } {
    const step = stepsOf("pages-release.yml", "validate")[0];
    const dir = mkdtempSync(join(tmpdir(), "d57-admit-"));
    dirs.push(dir);
    const bin = join(dir, "bin");
    mkdirSync(bin);
    // Fake gh: `gh api <url> --jq <filter>` applies the real jq to the canned body.
    const body = join(dir, "body.json");
    if (answer !== null) writeFileSync(body, JSON.stringify(answer));
    writeFileSync(
      join(bin, "gh"),
      [
        "#!/bin/sh",
        `[ -f '${body}' ] || { echo 'HTTP 502' >&2; exit 1; }`,
        'echo "$2" > "$(dirname "$0")/../url"',
        `exec jq -c "$4" '${body}'`,
        "",
      ].join("\n"),
    );
    chmodSync(join(bin, "gh"), 0o755);
    const out = join(dir, "out");
    writeFileSync(out, "");
    const r = spawnSync("bash", ["-c", step.run as string], {
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        GITHUB_OUTPUT: out,
        GITHUB_REPOSITORY: "o/r",
        SOURCE_SHA: source,
        ADMIT_PATHS: step.env.ADMIT_PATHS as string,
      },
    });
    const outText = execFileSync("cat", [out], { encoding: "utf8" });
    const m = /^stale=(.*)$/m.exec(outText);
    return { stale: m?.[1] ?? "<missing>", stdout: r.stdout + r.stderr, status: r.status };
  }

  const files = (...names: string[]) => names.map((filename) => ({ filename }));

  it("stale when develop is ahead and changed a served data file", () => {
    const r = runAdmit({ status: "ahead", files: files("data/published/themes/x/lineage.json") });
    expect(r).toMatchObject({ stale: "true", status: 0 });
    expect(r.stdout).toContain("skipping stale release");
  });

  it("stale for every admit-set root, including a rename's previous name", () => {
    for (const f of ["pnpm-lock.yaml", "package.json", "apps/web/app/page.tsx", "schemas/a.json"]) {
      expect(runAdmit({ status: "ahead", files: files(f) }).stale, f).toBe("true");
    }
    expect(
      runAdmit({
        status: "ahead",
        files: [
          { filename: "docs/moved.json", previous_filename: "data/config/conference-copy/x.json" },
        ],
      }).stale,
    ).toBe("true");
  });

  it("not stale when develop changed only paths outside the admit set (prefix is not enough)", () => {
    const r = runAdmit({
      status: "ahead",
      files: files(
        "apps/pipeline/src/x.ts",
        "apps/webx/y.ts",
        "data/state/a.json",
        "package.json.bak",
      ),
    });
    expect(r).toMatchObject({ stale: "false", status: 0 });
  });

  it("fail-open: identical, behind, diverged, API error, >= 300 files, bad sha", () => {
    expect(runAdmit({ status: "identical", files: [] }).stale).toBe("false");
    expect(runAdmit({ status: "behind", files: files("data/published/a.json") }).stale).toBe(
      "false",
    );
    expect(runAdmit({ status: "diverged", files: files("data/published/a.json") }).stale).toBe(
      "false",
    );
    const failed = runAdmit(null);
    expect(failed).toMatchObject({ stale: "false", status: 0 });
    expect(failed.stdout).toContain("compare API failed");
    const many = Array.from({ length: 300 }, (_, i) => ({ filename: `data/published/f${i}.json` }));
    expect(runAdmit({ status: "ahead", files: many }).stale).toBe("false");
    expect(runAdmit({ status: "ahead", files: files("data/published/a.json") }, "HEAD").stale).toBe(
      "false",
    );
  });
});

describe("D-57-5 (ii)/(iii): pages.yml and per-caller concurrency", () => {
  it("pages.yml: own group, no cancel-in-progress, default (single-pending) queue", () => {
    const c = readWorkflow("pages.yml").concurrency;
    expect(c).toEqual({ group: "pages-push-develop", "cancel-in-progress": false });
  });

  for (const wf of ["theme-on-demand", "collect-weekly", "conference-on-demand"]) {
    it(`${wf}: only the release job queues (FIFO, never cancelled)`, () => {
      const doc = readWorkflow(`${wf}.yml`);
      expect(doc.concurrency).toBeUndefined();
      const release = job(`${wf}.yml`, "release");
      expect(release.uses).toBe("./.github/workflows/pages-release.yml");
      expect(release.concurrency).toEqual({
        group: `pages-release-caller-${wf}`,
        "cancel-in-progress": false,
        queue: "max",
      });
      for (const [id, j] of jobsOf(doc)) {
        if (id !== "release") expect(j.concurrency, `${wf} / ${id}`).toBeUndefined();
      }
    });
  }

  it("the caller groups never equal pages-release's own group (no self-deadlock)", () => {
    const own = readWorkflow("pages-release.yml").concurrency.group;
    expect(own).toBe("paperpilot-pages-production");
    for (const [file, doc] of readAllWorkflows()) {
      // #791: pages-rollback-apply.yml (called only by pages-rollback.yml, which has no group) holds it like pages-release.yml.
      // #1025: cf-shadow-preview.yml calls no workflow; it holds the group itself (the
      // production settings must not move between its before/after reads).
      if (
        file === "pages-release.yml" ||
        file === "pages-rollback-apply.yml" ||
        file === "cf-shadow-preview.yml"
      )
        continue;
      expect(doc.concurrency?.group, file).not.toBe(own);
      for (const [id, j] of jobsOf(doc)) {
        expect(j.concurrency?.group, `${file} / ${id}`).not.toBe(own);
      }
    }
  });
});

describe("data-audit concurrency", () => {
  it("one group per ref; only pull_request runs cancel", () => {
    expect(readWorkflow("data-audit.yml").concurrency).toEqual({
      group: "data-audit-${{ github.ref }}",
      "cancel-in-progress": "${{ github.event_name == 'pull_request' }}",
    });
  });
});

describe("D-57-6: tests.yml", () => {
  const doc = readWorkflow("tests.yml");

  it("pushes: one group per commit, never cancelled; PRs: one group per ref, cancelled", () => {
    expect(doc.concurrency.group).toBe(
      "${{ github.event_name == 'push' && format('tests-push-{0}', github.sha) || format('tests-{0}', github.ref) }}",
    );
    expect(doc.concurrency["cancel-in-progress"]).toBe("${{ github.event_name != 'push' }}");
  });

  it("the required PR check is unaffected: pull_request has no path filter", () => {
    expect(doc.on.pull_request ?? null).toBeNull();
    expect(doc.on.push.branches).toEqual(["develop", "main"]);
    expect(doc.on.push.paths).toBeUndefined();
  });

  /** GitHub's glob for these patterns: `*` never crosses `/`. */
  function globRe(glob: string): RegExp {
    const body = glob
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join("[^/]*");
    return new RegExp(`^${body}$`);
  }

  it("paths-ignore matches exactly the served paths among the tracked files", () => {
    const globs = (doc.on.push["paths-ignore"] as string[]).map(globRe);
    expect(globs.length).toBe(5);
    const tracked = execFileSync("git", ["ls-files", "--", "data/published"], {
      cwd: getRepoRoot(),
      encoding: "utf8",
    })
      .split("\n")
      .filter(Boolean);
    expect(tracked.length).toBeGreaterThan(50);
    for (const path of tracked) {
      const ignored = globs.some((re) => re.test(path));
      expect(ignored, path).toBe(isServedRepoPath(path));
    }
    // Never ignored: code, state, config, conference data.
    for (const path of [
      "apps/pipeline/src/release/promote.ts",
      "data/state/seen_ids.json",
      "data/config/lineage-audit-fixtures-v1.json",
      "data/published/iclr-2026/lineage.json",
      "data/published/themes/x/sub/lineage.json",
    ]) {
      expect(
        globs.some((re) => re.test(path)),
        path,
      ).toBe(false);
    }
  });
});

describe("design 57 §2.3: no workflow starts on a push to cf/**", () => {
  function branchMatches(pattern: string, branch: string): boolean {
    const re = new RegExp(
      `^${pattern
        .split("**")
        .map((p) =>
          p
            .split("*")
            .map((q) => q.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
            .join("[^/]*"),
        )
        .join(".*")}$`,
    );
    return re.test(branch);
  }

  it("every push trigger lists branches, none matching cf/shadow", () => {
    for (const [file, doc] of readAllWorkflows()) {
      const on = doc.on ?? doc[true as unknown as string];
      if (on === "push" || (Array.isArray(on) && on.includes("push"))) {
        throw new Error(`${file}: bare push trigger runs on every branch`);
      }
      const push = on?.push;
      if (push === undefined) continue;
      expect(push?.["branches-ignore"], `${file}: branches-ignore`).toBeUndefined();
      const branches = (push?.branches ?? []) as string[];
      expect(branches.length, `${file}: push without a branch filter`).toBeGreaterThan(0);
      for (const b of branches) {
        expect(branchMatches(b, "cf/shadow"), `${file}: ${b}`).toBe(false);
      }
    }
  });
});

describe("D-57-13: regen-themes packages and promotes only the changed theme dirs", () => {
  const generate = stepsOf("regen-themes.yml", "generate");
  const pkg = generate.find((s) => s.id === "package");
  const promoteStep = stepsOf("regen-themes.yml", "promote").find((s) => s.id === "promote");

  it("neither the package nor the promote argument list names data/published/themes itself", () => {
    expect(pkg).toBeDefined();
    expect(promoteStep).toBeDefined();
    for (const run of [pkg.run as string, promoteStep.run as string]) {
      const call = run.slice(run.search(/cli\.ts (package|promote themes)/));
      expect(call.length).toBeLessThan(run.length);
      expect(call).not.toMatch(/data\/published\/themes(\s|\\|$)/);
      expect(call).toContain('${dirs[@]+"${dirs[@]}"}');
    }
    expect(pkg.env.PAPERPILOT_PACKAGE_INCLUDE_UNCHANGED).toBe("1");
    expect(job("regen-themes.yml", "generate").outputs.theme_dirs).toBe(
      "${{ steps.package.outputs.theme_dirs }}",
    );
    expect(promoteStep.env.THEME_DIRS).toBe("${{ needs.generate.outputs.theme_dirs }}");
  });

  it("packages and promotes the same state files as before", () => {
    const state = (run: string) =>
      (run.match(/data\/state\/lineage-cache\/[a-z_-]+\.json/g) ?? []).sort();
    expect(state(pkg.run)).toEqual(state(promoteStep.run));
    expect(state(pkg.run)).toContain("data/state/lineage-cache/regen-pending.json");
  });

  const tmp: string[] = [];
  afterAll(() => {
    for (const d of tmp) rmSync(d, { recursive: true, force: true });
  });

  /** Run the package step in a temp git repo with a fake pnpm that records its argv. */
  function runPackage(edit: (repo: string) => void): {
    out: string;
    args: string[];
    status: number | null;
    log: string;
  } {
    const repo = mkdtempSync(join(tmpdir(), "d57-regen-"));
    tmp.push(repo);
    const g = (...a: string[]) =>
      execFileSync("git", a, {
        cwd: repo,
        env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
      });
    g("init", "-q", "--initial-branch=develop");
    g("config", "user.email", "t@example.com");
    g("config", "user.name", "t");
    for (const slug of ["alpha", "beta", "gamma"]) {
      mkdirSync(join(repo, "data/published/themes", slug), { recursive: true });
      writeFileSync(join(repo, "data/published/themes", slug, "lineage.json"), `{"s":"${slug}"}\n`);
    }
    writeFileSync(join(repo, "data/published/themes/_quality.json"), "{}\n");
    writeFileSync(join(repo, "data/published/themes/themes-manifest.json"), "[]\n");
    g("add", "-A");
    g("commit", "-qm", "seed");
    edit(repo);
    const bin = join(repo, ".bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "pnpm"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${join(repo, ".args")}'\n`);
    chmodSync(join(bin, "pnpm"), 0o755);
    writeFileSync(join(repo, ".out"), "");
    const r = spawnSync("bash", ["-c", pkg.run as string], {
      cwd: repo,
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        GITHUB_OUTPUT: join(repo, ".out"),
        RUNNER_TEMP: "/tmp/rt",
      },
    });
    const read = (f: string) => {
      try {
        return execFileSync("cat", [join(repo, f)], { encoding: "utf8" });
      } catch {
        return "";
      }
    };
    return {
      out: read(".out"),
      args: read(".args").split("\n").filter(Boolean),
      status: r.status,
      log: r.stdout + r.stderr,
    };
  }

  it("changed and new theme dirs are packaged; top-level aggregates and untouched themes are not", () => {
    const r = runPackage((repo) => {
      writeFileSync(join(repo, "data/published/themes/alpha/lineage.json"), '{"s":"alpha2"}\n');
      mkdirSync(join(repo, "data/published/themes/delta"));
      writeFileSync(join(repo, "data/published/themes/delta/lineage.json"), "{}\n");
      writeFileSync(join(repo, "data/published/themes/gamma/feed.xml"), "<rss/>\n");
      writeFileSync(join(repo, "data/published/themes/_quality.json"), '{"x":1}\n');
      writeFileSync(join(repo, "data/published/themes/themes-manifest.json"), "[1]\n");
    });
    expect(r.status, r.log).toBe(0);
    expect(r.out).toContain(
      "theme_dirs=data/published/themes/alpha data/published/themes/delta data/published/themes/gamma\n",
    );
    const dirsArgs = r.args.filter((a) => a.startsWith("data/published/"));
    expect(dirsArgs).toEqual([
      "data/published/themes/alpha",
      "data/published/themes/delta",
      "data/published/themes/gamma",
    ]);
    expect(r.args).toContain("data/state/lineage-cache/regen-pending.json");
  });

  it("no theme changed: only the state files are packaged (theme_dirs empty)", () => {
    const r = runPackage(() => {});
    expect(r.status, r.log).toBe(0);
    expect(r.out).toContain("theme_dirs=\n");
    expect(r.args.filter((a) => a.startsWith("data/published/"))).toEqual([]);
    expect(r.args).toContain("data/state/lineage-cache/classifications.json");
  });

  it("an unexpected directory name fails closed", () => {
    const r = runPackage((repo) => {
      mkdirSync(join(repo, "data/published/themes/Bad_Name"));
      writeFileSync(join(repo, "data/published/themes/Bad_Name/lineage.json"), "{}\n");
    });
    expect(r.status).not.toBe(0);
    expect(r.log).toContain("unexpected name");
    expect(r.args).toEqual([]);
  });
});

describe("D-57-14: theme-feeds rebuilds the manifest after each rebase", () => {
  it("the commit step hands the themes dir to commit-push", () => {
    const step = stepsOf("theme-feeds.yml", "feeds").find((s) => s.id === "commit");
    expect(step.env.COMMIT_PUSH_REFRESH_THEMES_MANIFEST).toBe("data/published/themes");
    expect(step.run).toContain("cli.ts commit-push");
  });
});

describe("#787 review: candidate _quality.json is pinned after the freeze", () => {
  it("every candidate computeThemeQualityCli gets --now from an earlier freeze step", () => {
    let seen = 0;
    for (const [file, doc] of readAllWorkflows()) {
      for (const [id, j] of jobsOf(doc)) {
        const steps = (j.steps ?? []) as YamlDoc[];
        steps.forEach((s, i) => {
          if (typeof s.run !== "string" || !s.run.includes("computeThemeQualityCli")) return;
          seen += 1;
          expect(s.run, `${file} / ${id}`).toMatch(
            /computeThemeQualityCli\.ts \\\s*\n\s*--now "\$CANDIDATE_AS_OF"/,
          );
          expect(s.env?.CANDIDATE_AS_OF).toBe("${{ steps.candidate.outputs.as_of }}");
          const freeze = steps.findIndex((x) => x.id === "candidate");
          expect(freeze, `${file} / ${id}: freeze step`).toBeGreaterThan(-1);
          expect(freeze).toBeLessThan(i);
        });
      }
    }
    expect(seen).toBe(1); // regen-themes only
  });

  it("theme-on-demand / collect-weekly / conference promoters package no _quality.json", () => {
    for (const file of [
      "theme-on-demand.yml",
      "collect-weekly.yml",
      "conference-on-demand.yml",
      "conference-lineage-regen.yml",
    ]) {
      const text = JSON.stringify(readWorkflow(file));
      expect(text, file).not.toContain("computeThemeQualityCli");
      expect(text, file).not.toContain("_quality.json");
    }
  });
});
