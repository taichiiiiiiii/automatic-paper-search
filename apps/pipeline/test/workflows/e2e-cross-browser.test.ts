/**
 * e2e.yml cross-browser contract: every e2e trigger runs one job per
 * engine (chromium / webkit / firefox) with fail-fast off, each engine's
 * job runs exactly that engine's Playwright projects (as defined in
 * apps/web/playwright.config.ts), and a manual `update-snapshots` dispatch
 * runs only the Linux visual-baseline job, which uploads the PNGs. In CI
 * the Playwright globalTimeout ends a slow suite (with a report) before the
 * job bound cancels it (#517).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { jobsOf, readWorkflow, workflowsDir, type YamlDoc } from "./helpers.js";

const doc = readWorkflow("e2e.yml");
const jobs = new Map(jobsOf(doc));
const e2e = jobs.get("e2e") as YamlDoc;
const update = jobs.get("update-snapshots") as YamlDoc;

const configText = readFileSync(
  join(workflowsDir(), "..", "..", "apps", "web", "playwright.config.ts"),
  "utf8",
);
const configProjects = [
  ...configText.matchAll(/name:\s*"([a-z]+-(?:chromium|webkit|firefox))"/g),
].map((m) => m[1]!);

describe("e2e.yml (cross-browser)", () => {
  it("runs a fail-fast-off matrix over chromium, webkit and firefox", () => {
    expect(e2e.strategy["fail-fast"]).toBe(false);
    const browsers = (e2e.strategy.matrix.include as YamlDoc[]).map((m) => m.browser);
    expect(browsers).toEqual(["chromium", "webkit", "firefox"]);
  });

  it("covers every Playwright project exactly once, each in its own engine's job", () => {
    expect(configProjects.length).toBeGreaterThanOrEqual(5);
    const seen: string[] = [];
    for (const m of e2e.strategy.matrix.include as YamlDoc[]) {
      const projects = [...String(m.projects).matchAll(/--project=(\S+)/g)].map((x) => x[1]!);
      for (const p of projects) expect(p.endsWith(`-${m.browser}`), p).toBe(true);
      seen.push(...projects);
    }
    expect([...seen].sort()).toEqual([...configProjects].sort());
  });

  it("runs the request-flow suite once, in the chromium job only", () => {
    const steps = e2e.steps as YamlDoc[];
    const rf = steps.filter((s) => String(s.run ?? "").includes("e2e:request-flow"));
    expect(rf).toHaveLength(1);
    // The suite resolves the Worker host via Chromium's --host-resolver-rules;
    // the webkit/firefox jobs never install Chromium.
    expect(rf[0]!.if).toBe("${{ !cancelled() && matrix.browser == 'chromium' }}");
  });

  it("the suite jobs skip on an update-snapshots dispatch, the baseline job runs only then", () => {
    expect(doc.on.workflow_dispatch.inputs["update-snapshots"].type).toBe("boolean");
    expect(doc.on.workflow_dispatch.inputs["update-snapshots"].default).toBe(false);
    expect(e2e.if).toBe("${{ !inputs.update-snapshots }}");
    expect(update.if).toBe("${{ inputs.update-snapshots }}");
  });

  // #512: the two Playwright install steps reach the runner's apt mirror
  // (azure.archive.ubuntu.com), which has failed to resolve or stalled for
  // tens of minutes (actions/runner-images#14823, #15040, #15297). Each
  // attempt is bounded on its own (a step-level timeout alone would kill the
  // step at the first hang, leaving no retry), the step bound covers every
  // attempt plus the waits, and it stays below the job bound. The two steps
  // are mutually exclusive (cache hit / miss), so each is compared alone.
  // #548: `timeout` stops pnpm/playwright, but the root apt-get that
  // playwright started through sudo survives it and keeps the dpkg lock, so
  // the next attempts failed at once ("Could not get lock
  // /var/lib/dpkg/lock-frontend ... (apt-get)"; job 135627535063). apt must
  // wait for its lock, set once before either install step (both paths).
  it("makes apt wait for its lock before either install step (#548)", () => {
    const steps = e2e.steps as YamlDoc[];
    const lockIdx = steps.findIndex((s) =>
      /DPkg::Lock::Timeout "(\d+)";.*sudo tee \/etc\/apt\/apt\.conf\.d\//.test(String(s.run ?? "")),
    );
    expect(
      lockIdx,
      "a step writing DPkg::Lock::Timeout to /etc/apt/apt.conf.d/",
    ).toBeGreaterThanOrEqual(0);
    expect(steps[lockIdx]!.if).toBeUndefined();
    const seconds = Number(String(steps[lockIdx]!.run).match(/DPkg::Lock::Timeout "(\d+)"/)![1]);
    expect(seconds).toBeGreaterThanOrEqual(60);
    for (const name of ["Install browser", "Install browser system dependencies"]) {
      const idx = steps.findIndex((s) => s.name === name);
      expect(idx, name).toBeGreaterThan(lockIdx);
    }
  });

  // #700: the #548 shape (wait at most 90 s for the leftover, then let apt
  // wait 300 s for its lock) still failed when the leftover apt-get kept
  // downloading from a slow mirror for 20+ min: attempts 2 and 3 only waited
  // for the lock and died with "Unable to acquire the dpkg frontend lock"
  // (run 48099705527, job 147631413337). The retry now lives in
  // apps/web/scripts/playwright-install-retry.ts: before a retry it waits for
  // the leftover for as long as the budget allows, never kills it, and cuts
  // every attempt at the time left. Its recovery path is exercised by
  // e2e-apt-retry.test.ts; this block pins how e2e.yml uses it and the time
  // bound it guarantees.
  const retryScript = readFileSync(
    join(workflowsDir(), "..", "..", "apps", "web", "scripts", "playwright-install-retry.ts"),
    "utf8",
  );
  const constant = (name: string): number => {
    const m = retryScript.match(new RegExp(`export const ${name} = (\\d+);`));
    expect(m, `export const ${name} = <n>; in playwright-install-retry.ts`).not.toBeNull();
    return Number(m![1]);
  };

  describe.each([
    ["Install browser", /pnpm exec playwright install --with-deps "\$BROWSER"/],
    ["Install browser system dependencies", /pnpm exec playwright install-deps "\$BROWSER"/],
  ])("%s (apt retry, #512/#548/#700)", (name, command) => {
    const step = (e2e.steps as YamlDoc[]).find((s) => s.name === name) as YamlDoc;
    const run = String(step?.run ?? "");

    it("runs the install through the retry script, from apps/web", () => {
      expect(step, name).toBeDefined();
      expect(step["working-directory"]).toBe("apps/web");
      expect(run.trim()).toMatch(
        /^pnpm exec tsx scripts\/playwright-install-retry\.ts -- pnpm exec playwright /,
      );
      expect(run).toMatch(command);
      // The old inline loop with its fixed 90 s apt wait is gone (#700).
      expect(run).not.toMatch(/wait_for_apt|for i in 1 2 3/);
      // Durations come only from the script's constants.
      expect(Object.keys(step.env ?? {}).filter((k) => k.startsWith("PW_RETRY_"))).toEqual([]);
      // Inputs reach the shell only through env (no ${{ }} in run).
      expect(run).not.toMatch(/\$\{\{/);
      expect(step.env?.BROWSER).toBe("${{ matrix.browser }}");
    });

    it("keeps the step bound at 28 min and the job bound at 40 min", () => {
      expect(Number(step["timeout-minutes"])).toBe(28);
      expect(Number(e2e["timeout-minutes"])).toBe(40);
    });

    // Worst case: no attempt starts after budget - MIN_ATTEMPT, each attempt
    // is cut at the time left, and the group is killed KILL_AFTER later, so
    // the script ends within BUDGET + KILL_AFTER (+ its own start-up).
    it("worst case (budget + kill grace + start-up) fits in the step bound", () => {
      const STARTUP_MIN = 0.5;
      const worstMin =
        (constant("BUDGET_SECONDS") + constant("KILL_AFTER_SECONDS")) / 60 + STARTUP_MIN;
      expect(worstMin).toBeLessThanOrEqual(Number(step["timeout-minutes"]));
      // Still room for three full attempts when nothing is left behind (#512).
      expect(constant("MAX_ATTEMPTS")).toBe(3);
      expect(constant("BUDGET_SECONDS")).toBeGreaterThanOrEqual(
        constant("MAX_ATTEMPTS") * (constant("ATTEMPT_SECONDS") + constant("KILL_AFTER_SECONDS")) +
          constant("BACKOFF_SECONDS") * (1 + 2),
      );
      // A poll never overshoots the last point where a retry still fits.
      expect(constant("POLL_SECONDS")).toBeLessThan(constant("MIN_ATTEMPT_SECONDS"));
    });
  });

  it("the retry script waits for leftover apt-get/dpkg and never kills them (#548/#700)", () => {
    expect(retryScript).toMatch(/\["apt-get", "dpkg"\]\.map\(\(name\) => \["-x", name\]\)/);
    // Also the playwright `sh -c "apt-get update && apt-get install"` between its two runs.
    expect(retryScript).toMatch(/\["-f", "apt-get \(update\|install\)"\]/);
    expect(retryScript).toMatch(/spawnSync\("pgrep", args/);
    // PW_RETRY_* (test-only) may only shorten the durations.
    expect(retryScript).toMatch(/Math\.min\(seconds\(env, name, fallback\), fallback\)/);
    // Killing dpkg mid-configure breaks the package state: no pkill/killall,
    // no sudo, and the only signals go to the attempt's own process group.
    expect(retryScript).not.toMatch(/\b(?:pkill|killall)\b|sudo\s+kill/);
    expect(retryScript).toMatch(/process\.kill\(-pid, signal\)/);
    expect([...retryScript.matchAll(/process\.kill\(/g)]).toHaveLength(1);
    // The wait is bounded by the budget, not by a fixed number of seconds.
    expect(retryScript).toMatch(/while \(aptBusy\(\)\) \{\s*if \(left\(\) < s\.minAttempt\)/);
  });

  it("the baseline job regenerates the Chromium visual tests and uploads linux/", () => {
    const steps = update.steps as YamlDoc[];
    const run = steps.map((s) => String(s.run ?? "")).join("\n");
    expect(run).toMatch(/e2e\/visual\.e2e\.ts/);
    expect(run).toMatch(/--update-snapshots=all/);
    expect(run).toMatch(/--project=desktop-chromium/);
    expect(run).toMatch(/--project=mobile-chromium/);
    const upload = steps.find((s) => String(s.uses ?? "").startsWith("actions/upload-artifact@"));
    expect(upload?.with.path).toBe("apps/web/e2e/__screenshots__/linux");
    expect(update.permissions).toEqual({ contents: "read" });
  });

  // #517: without a Playwright globalTimeout a slow run is killed by the job
  // bound (GitHub cancels the job), so Playwright writes no report and the
  // `if: failure()` upload never runs. The global bound must fire first:
  //   globalTimeout + steps before the suite + report upload <= job bound.
  // Measured on the successful e2e runs of 2026-11-03..11-12 (21 runs x 3
  // engines): steps before "Run e2e suite" took at most 2.8 min (cache hit or
  // miss; a 2026-10-12 apt stall of 18.8 min is #512's problem and leaves no
  // room for any suite), the suite itself at most 27.6 min (webkit). The lower
  // bound keeps a normal run from tripping the global bound.
  describe("Playwright globalTimeout (#517)", () => {
    const PRE_SUITE_BUDGET_MIN = 5; // measured max 2.8 min, rounded up
    const REPORT_UPLOAD_BUDGET_MIN = 2; // upload-artifact of report + traces
    const SLOWEST_SUCCESSFUL_SUITE_MIN = 27.6;
    const m = configText.match(/globalTimeout:\s*CI\s*\?\s*([\d_]+)\s*\*\s*60_000\s*:\s*undefined/);

    it("is set in CI only, in whole minutes", () => {
      expect(m, "globalTimeout: CI ? <minutes> * 60_000 : undefined").not.toBeNull();
    });

    it("fires before the job's timeout-minutes, leaving room for setup and the report upload", () => {
      const minutes = Number(m?.[1]?.replaceAll("_", ""));
      const jobMinutes = Number(e2e["timeout-minutes"]);
      expect(jobMinutes).toBeGreaterThan(0);
      expect(minutes + PRE_SUITE_BUDGET_MIN + REPORT_UPLOAD_BUDGET_MIN).toBeLessThanOrEqual(
        jobMinutes,
      );
    });

    it("stays well above the slowest successful suite", () => {
      const minutes = Number(m?.[1]?.replaceAll("_", ""));
      expect(minutes).toBeGreaterThanOrEqual(SLOWEST_SUCCESSFUL_SUITE_MIN + 5);
    });
  });
});
