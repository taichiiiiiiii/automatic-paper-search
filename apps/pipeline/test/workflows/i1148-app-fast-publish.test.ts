/**
 * #1148 (#570; PUB-73): the workflows around the proof of an App push
 * (i1148-app-proof.test.ts has the proof itself).
 *  - which jobs of pages-release.yml run for which outcome, by evaluating the
 *    workflow's own `if:` expressions;
 *  - the checks before the deploy are the promoter's data-only table;
 *  - the input, decision and alert steps, run as they are in the files.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRepoRoot } from "@paperpilot/core";
import { afterAll, describe, expect, it } from "vitest";
import {
  appCheckStages,
  builtSiteTests,
  PUBLISHER_APP_LOGIN,
  runAppChecks,
} from "../../src/release/appRelease.js";
import { selectDataOnlyTests, selectGateDataTests } from "../../src/release/dataOnly.js";
import { validateDataOnlyCommandsFor } from "../../src/release/promoteHooks.js";
import { readWorkflow, type YamlDoc } from "./helpers.js";

type Json = Record<string, unknown>;
const REPO = "o/r";
const release = readWorkflow("pages-release.yml");
const pages = readWorkflow("pages.yml");
const fastSteps = release.jobs["fast-publish"].steps as YamlDoc[];
const tmp: string[] = [];
afterAll(() => {
  for (const d of tmp) rmSync(d, { recursive: true, force: true });
});
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "i1148-"));
  tmp.push(d);
  return d;
};

describe("the checks of an App push before the deploy", () => {
  const ROOT = getRepoRoot();
  const BASE = "a".repeat(40);
  const key = (c: readonly string[]) => c.join(" ");
  const flat = (l: Array<{ pkg: string; files: string[] }>) =>
    l.flatMap(({ pkg, files }) => files.map((f) => `${pkg}/${f}`));

  it("are the promoter's data-only table, minus what the Container gate ran", () => {
    const stages = appCheckStages(ROOT, BASE);
    const isTest = (c: readonly string[]) => c.includes("vitest");
    // The bundle check is the job's `validate local`; `--staged` is the promoter's.
    const table = validateDataOnlyCommandsFor(ROOT, BASE)
      .filter((c) => !isTest(c) && !c.includes("no-skip-gate") && !c.includes("bundle"))
      // #1166: the same check, with documents and api/pipeline tests set aside.
      .map((c) => key(c.filter((a) => a !== "--staged")))
      .map((c) => c.replace("dataOnlyCheckCli.ts --base", "appRelease.ts data --base"));
    expect(table.join("\n")).toContain("appRelease.ts data --base");
    expect(stages).toHaveLength(3);
    // The build first: the tests read it.
    expect(stages[0]).toHaveLength(1);
    const others = [...(stages[0] ?? []), ...(stages[1] ?? []).filter((c) => !isTest(c))];
    expect(others.map(key).sort()).toEqual(table.sort());
    expect(stages[1]?.filter(isTest)).toHaveLength(builtSiteTests(ROOT).length);
    expect(stages[2]).toHaveLength(1);
    for (const { pkg } of builtSiteTests(ROOT))
      expect(key(stages[2]?.[0] ?? [])).toContain(`${pkg}/`);
  });
  it("gate half + built-site half = the promoter's selection, without overlap", () => {
    const both = [...flat(selectGateDataTests(ROOT)), ...flat(builtSiteTests(ROOT))];
    expect(both.sort()).toEqual(flat(selectDataOnlyTests(ROOT)).sort());
    expect(flat(builtSiteTests(ROOT))).toContain("apps/web/test/csp.test.ts");
  });
  it("stop at the first red stage; a command that can not start is red", async () => {
    const ran: string[] = [];
    const run = async ([name]: readonly string[]) => {
      ran.push(name as string);
      if (name === "throws") throw new Error("ENOENT");
      return { code: name === "red" ? 3 : 0, output: "" };
    };
    const go = (...stages: string[][]) =>
      runAppChecks(
        stages.map((s) => s.map((c) => [c])),
        run,
        () => {},
      );
    expect(await go(["a", "b"], ["c"])).toBe(true);
    expect(await go(["red", "d"], ["never"])).toBe(false);
    expect(await go(["throws"], ["never"])).toBe(false);
    expect(ran).toEqual(["a", "b", "c", "red", "d", "throws"]);
  });
});

/** Evaluates a workflow `if:` (the operators and functions these files use). */
function evaluate(expression: unknown, context: Json): boolean {
  const source = String(expression)
    .trim()
    .replace(/^\$\{\{([\s\S]*)\}\}$/, "$1");
  const js = source.replace(/'[^']*'|\b(?:github|inputs|needs)(?:\.[A-Za-z0-9_-]+)+/g, (m) =>
    m.startsWith("'") ? JSON.stringify(m.slice(1, -1)) : `get(${JSON.stringify(m)})`,
  );
  const get = (path: string): unknown =>
    path.split(".").reduce<unknown>((o, k) => (o as Json | undefined)?.[k], context) ?? "";
  const format = (t: string, ...a: unknown[]) => t.replace(/\{(\d)\}/g, (_, i) => String(a[i]));
  const fn = new Function("get", "format", "always", "cancelled", `return (${js});`);
  return Boolean(
    fn(
      get,
      format,
      () => true,
      () => false,
    ),
  );
}

const ATTESTED = {
  data_only_base: "b".repeat(40),
  attested_tree: "c".repeat(40),
  attested_web_artifact: "promote-web-1-1",
};
const NONE = { data_only_base: "", attested_tree: "", attested_web_artifact: "" };
const githubOf = (file: string, over: Json = {}): Json => ({
  ref: "refs/heads/develop",
  repository: REPO,
  workflow_ref: `${REPO}/.github/workflows/${file}@refs/heads/develop`,
  event_name: "push",
  actor: PUBLISHER_APP_LOGIN,
  ...over,
});

describe("who starts the fast path", () => {
  const starts = (github: Json, inputs: Json) =>
    evaluate(release.jobs["fast-publish"].if, { github, inputs });
  const person = { event_name: "workflow_dispatch", actor: "someone" };

  it("a push of the App through pages.yml, and theme-on-demand's attested release", () => {
    expect(starts(githubOf("pages.yml"), NONE)).toBe(true);
    expect(starts(githubOf("theme-on-demand.yml", person), ATTESTED)).toBe(true);
  });
  it.each<[string, Json, Json]>([
    ["a person's push", githubOf("pages.yml", { actor: "someone" }), NONE],
    ["the Worker's or a person's restart", githubOf("pages.yml", person), NONE],
    ["a dispatch by the App", githubOf("pages.yml", { event_name: "workflow_dispatch" }), NONE],
    ["another branch", githubOf("pages.yml", { ref: "refs/heads/x" }), NONE],
    [
      "pages.yml of another branch",
      githubOf("pages.yml", { workflow_ref: `${REPO}/.github/workflows/pages.yml@refs/heads/x` }),
      NONE,
    ],
    ["another caller", githubOf("theme-feeds.yml"), NONE],
    ["theme-on-demand without a data-only base", githubOf("theme-on-demand.yml"), NONE],
    ["pages.yml with attested inputs", githubOf("pages.yml"), ATTESTED],
  ])("not %s", (_name, github, inputs) => {
    expect(starts(github, inputs)).toBe(false);
  });
  it("the workflows and the proof name the same account", () => {
    const quoted = `github.actor == '${PUBLISHER_APP_LOGIN}'`;
    expect(String(release.jobs["fast-publish"].if)).toContain(quoted);
    expect(String(pages.jobs["post-publish-alert"].steps[0].env.APP_PUSH)).toContain(quoted);
  });
});

describe("what follows fast-publish", () => {
  const GREEN: Record<string, Json> = {
    validate: { attested: "false", stale: "false" },
    build: { artifact_name: "cf-pages-x" },
    publish: { deployed: "true" },
  };
  /** The jobs that run after fast-publish ended as `fast`. */
  function after(fast: Json, inputs: Json, results: Record<string, string> = {}): string[] {
    const needs: Record<string, Json> = { "fast-publish": { outputs: {}, ...fast } };
    const ran: string[] = [];
    for (const job of ["validate", "build", "full-validation", "publish", "record"]) {
      const runs = evaluate(release.jobs[job].if, {
        needs,
        inputs,
        github: githubOf("pages.yml"),
      });
      if (runs) ran.push(job);
      const result = runs ? (results[job] ?? "success") : "skipped";
      needs[job] = { result, outputs: result === "success" ? (GREEN[job] ?? {}) : {} };
    }
    return ran;
  }
  const FULL = ["validate", "build", "publish", "record"];
  const done = { result: "success", outputs: { eligible: "true", deployed: "true" } };

  it("published: the full validation, then the record", () => {
    expect(after(done, NONE)).toEqual(["full-validation", "record"]);
  });
  it("published, then red: not a known-good release", () => {
    expect(after(done, NONE, { "full-validation": "failure" })).toEqual(["full-validation"]);
  });
  it("not proven: the full path in the same run", () => {
    expect(after({ result: "success", outputs: { eligible: "false" } }, NONE)).toEqual(FULL);
  });
  it("an App push that fails before or after the decision: the full path in the same run", () => {
    expect(after({ result: "failure" }, NONE)).toEqual(FULL);
    expect(after({ result: "failure", outputs: { eligible: "true" } }, NONE)).toEqual(FULL);
  });
  it("an App push cut off by the job's time limit: the same; an attested one stops", () => {
    const cut = { result: "cancelled", outputs: { eligible: "true" } };
    expect(after(cut, NONE)).toEqual(FULL);
    expect(after(cut, ATTESTED)).toEqual([]);
  });
  it("stale: nothing more", () => {
    expect(after({ result: "success", outputs: { stale: "true" } }, NONE)).toEqual([]);
  });
  it("as before: no fast path; an attested release that failed stops", () => {
    expect(after({ result: "skipped" }, NONE)).toEqual(FULL);
    expect(after({ result: "failure" }, ATTESTED)).toEqual([]);
    expect(after({ result: "success", outputs: { eligible: "false" } }, ATTESTED)).toEqual(FULL);
  });
});

/** Runs a step's script as it is in the workflow file. */
function runStep(step: YamlDoc, env: Record<string, string>, bin?: string) {
  const out = join(tempDir(), "out");
  writeFileSync(out, "");
  const path = `${bin ? `${bin}:` : ""}${process.env.PATH}`;
  const r = spawnSync("bash", ["-c", step.run as string], {
    encoding: "utf-8",
    env: { PATH: path, GITHUB_OUTPUT: out, ...env },
  });
  return { status: r.status, log: r.stdout + r.stderr, out: readFileSync(out, "utf-8") };
}

describe("the steps of fast-publish for an App push", () => {
  const at = (id: string) => fastSteps.findIndex((s) => s.id === id);
  const byId = (id: string) => fastSteps[at(id)] as YamlDoc;
  const SHA = "d".repeat(40);

  it("the proof, then the checks, then the decision; neither can fail the job", () => {
    expect(at("app_proof")).toBeGreaterThan(0);
    expect(at("app_proof")).toBeLessThan(at("app_checks"));
    expect(at("app_checks")).toBeLessThan(at("eligible"));
    for (const id of ["app_proof", "app_checks"]) {
      expect(byId(id)["continue-on-error"], id).toBe(true);
      expect(byId(id)["timeout-minutes"], id).toBeLessThanOrEqual(5);
    }
    expect(byId("app_checks").if).toContain("steps.app_proof.outputs.eligible == 'true'");
    // No token where the site's own code runs.
    expect(Object.keys(byId("app_checks").env)).toEqual(["APP_BASE"]);
  });
  it.each([
    ["true", "success", "true"],
    ["true", "failure", "false"],
    ["true", "cancelled", "false"],
    ["true", "skipped", "false"],
    ["false", "skipped", "false"],
    ["", "", "false"],
    ["", "success", "false"],
  ])("proof '%s' and checks '%s' -> eligible=%s", (proof, checks, want) => {
    const r = runStep(byId("eligible"), {
      DATA_ONLY_BASE: "",
      ATTESTED_TREE: "",
      KNOWN_GOOD: "",
      DOWNLOAD: "skipped",
      APP_PROOF: proof,
      APP_CHECKS: checks,
    });
    expect(r).toMatchObject({ status: 0, out: `eligible=${want}\n` });
  });
  it("the input check takes an App push, and no half-filled attested one", () => {
    const step = fastSteps.find((s) => s.name === "Validate release inputs") as YamlDoc;
    const app = {
      SOURCE_SHA: SHA,
      RELEASE_KIND: "normal",
      REQUEST_ID: "push-1-1",
      DATA_ONLY_BASE: "",
      ATTESTED_TREE: "",
      WEB_ARTIFACT: "",
      CF_PAGES_PROJECT: "paperpilot",
    };
    const attested = {
      ...app,
      DATA_ONLY_BASE: SHA,
      ATTESTED_TREE: SHA,
      WEB_ARTIFACT: "promote-web-1-1",
    };
    expect(runStep(step, app).status).toBe(0);
    expect(runStep(step, attested).status).toBe(0);
    expect(runStep(step, { ...app, SOURCE_SHA: "develop" }).status).toBe(1);
    for (const k of ["DATA_ONLY_BASE", "ATTESTED_TREE", "WEB_ARTIFACT"])
      expect(runStep(step, { ...attested, [k]: "" }).status, k).toBe(1);
  });
});

describe("pages.yml tells a person when the full validation is not green", () => {
  const job = pages.jobs["post-publish-alert"];

  type Ended = string | null;
  /** One job as `gh run view --json jobs` gives it; `deploy` = how its deploy step ended. */
  const ended = (name: string, conclusion: Ended, deploy?: Ended) => ({
    name: `release / ${name}`,
    conclusion,
    steps: [
      { name: "Set up job", conclusion: "success" },
      ...(deploy === undefined ? [] : [{ name: "Deploy to Cloudflare Pages", conclusion: deploy }]),
    ],
  });
  const withFull = (fv: Ended) => [
    ended("fast-publish", "success", fv === null || fv === "skipped" ? "skipped" : "success"),
    ...(fv === null ? [] : [ended("full-validation", fv)]),
  ];

  /** The step with a fake `gh`: its own `--jq` on canned jobs, and the dispatches it makes. */
  function alert(
    list: unknown[],
    opts: { openIssue?: string; app?: boolean; broken?: string } = {},
  ) {
    const { openIssue = "", app = true, broken = "none" } = opts;
    const bin = tempDir();
    const calls = join(bin, "calls");
    const jobs = join(bin, "jobs");
    writeFileSync(calls, "");
    writeFileSync(jobs, JSON.stringify({ jobs: list }));
    const script = [
      "#!/bin/bash",
      `[[ "$1 $2" == "${broken}" ]] && exit 1`,
      'case "$1 $2" in',
      // gh run view <id> --json jobs --jq <filter>
      `  "run view") jq -r "$7" '${jobs}' ;;`,
      `  "issue list") echo '${openIssue}' ;;`,
      `  "workflow run") printf '%s\\n' "$*" >> '${calls}' ;;`,
      "  *) exit 9 ;;",
      "esac",
      "",
    ];
    writeFileSync(join(bin, "gh"), script.join("\n"));
    chmodSync(join(bin, "gh"), 0o755);
    const env = {
      APP_PUSH: String(app),
      RUN_ID: "1",
      RUN_URL: "https://x/1",
      SOURCE_SHA: "abc",
    };
    const r = runStep(job.steps[0] as YamlDoc, env, bin);
    return { ...r, calls: readFileSync(calls, "utf-8") };
  }

  const PROBLEM = "alert.yml --ref develop -f status=problem -f channel=post-publish";
  const RESOLVED = "alert.yml --ref develop -f status=resolved -f channel=post-publish";
  const quiet = { status: 0, calls: "" };

  it("runs after every release, whatever its result", () => {
    expect(job.needs).toBe("release");
    expect(job.permissions).toEqual({ actions: "write", issues: "read" });
    expect(job.if).toBe("always()");
  });
  it("reads the deploy step by the name it has in fast-publish", () => {
    expect(fastSteps.map((s) => s.name)).toContain("Deploy to Cloudflare Pages");
  });
  it.each(["failure", "cancelled", "timed_out"])("full-validation %s: alert and red", (fv) => {
    const r = alert(withFull(fv));
    expect(r.status).toBe(1);
    expect(r.calls).toContain(PROBLEM);
    expect(r.log).toContain("::error title=");
  });
  it.each(["skipped", null])("no full-validation (%s: the full path, or stale): nothing", (fv) => {
    expect(alert(withFull(fv))).toMatchObject(quiet);
  });

  // #1166 (L2): the theme went out, and the full path behind it did not end.
  it.each<[Ended, Ended, Ended]>([
    ["failure", "success", "failure"],
    ["failure", "failure", "skipped"],
    ["cancelled", "cancelled", "skipped"],
    ["cancelled", null, null],
    // What gh gives for a step or job that did not end.
    ["cancelled", "", ""],
    ["success", "success", "skipped"],
  ])("fast-publish %s, its deploy %s, publish %s: alert and red", (fast, deploy, publish) => {
    const fv = ended("full-validation", "skipped");
    const r = alert([ended("fast-publish", fast, deploy), fv, ended("publish", publish)]);
    expect(r.status).toBe(1);
    expect(r.calls).toContain(PROBLEM);
    expect(r.calls).toContain("配備した後に失敗");
  });
  it("alert and red when publish ended green without a deploy (stale there)", () => {
    const fast = ended("fast-publish", "failure", "success");
    const fv = ended("full-validation", "skipped");
    const r = alert([fast, fv, ended("publish", "success", "skipped")]);
    expect(r.status).toBe(1);
    expect(r.calls).toContain(PROBLEM);
  });
  it("a cancelled full-validation on a person's run: nothing", () => {
    expect(alert(withFull("cancelled"), { app: false })).toMatchObject(quiet);
  });
  it("nothing when the full path published it, or nothing was deployed, or on a person's push", () => {
    const fv = ended("full-validation", "skipped");
    for (const [fast, publish] of [
      [ended("fast-publish", "failure", "success"), ended("publish", "success", "success")],
      [ended("fast-publish", "failure", "skipped"), ended("publish", "skipped")],
      [ended("fast-publish", "skipped"), ended("publish", "failure", "failure")],
    ])
      expect(alert([fast, fv, publish])).toMatchObject(quiet);
  });

  // #1166 (L3)
  it("a recorded release closes an open alert, a person's fix too; otherwise nothing", () => {
    const fix = [
      ended("fast-publish", "skipped"),
      ended("full-validation", "skipped"),
      ended("publish", "success", "success"),
    ];
    for (const [list, app] of [
      [withFull("success"), true],
      [[...fix, ended("record", "success")], false],
    ] as const) {
      expect(alert([...list], { app })).toMatchObject(quiet);
      const r = alert([...list], { openIssue: "12", app });
      expect(r.status).toBe(0);
      expect(r.calls).toContain(RESOLVED);
    }
    // Deployed but not recorded: no proof that all is well.
    const unrecorded = [...fix, ended("record", "failure")];
    expect(alert(unrecorded, { openIssue: "12", app: false })).toMatchObject(quiet);
  });
  it.each(["issue list", "workflow run"])(
    "closing is housekeeping: a failed `gh %s` does not turn a good release red",
    (broken) => {
      expect(alert(withFull("success"), { openIssue: "12", broken })).toMatchObject(quiet);
    },
  );
  it("unreadable jobs: red for an App push, a warning for anyone else", () => {
    expect(alert([], { broken: "run view" }).status).toBe(1);
    expect(alert([], { broken: "run view", app: false }).status).toBe(0);
  });
});
