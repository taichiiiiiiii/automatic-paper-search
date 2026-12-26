/**
 * #791 (design 57 §9.3, D-57-5, #782 S5): contracts of the rollback's
 * "cancel the waiting releases first" shape.
 *  - pages-rollback.yml holds NO concurrency group (workflow or job), so its
 *    `cancel_pending` job runs while the rollback waits; the
 *    production-mutating jobs moved into pages-rollback-apply.yml, which
 *    holds `paperpilot-pages-production` (FIFO, never cancels) for all of
 *    them as one queue entry.
 *  - `cancel_pending`: after validate_target, develop only, best-effort
 *    (continue-on-error), `actions: write` ONLY, no secrets, no `${{ }}` in
 *    its script, and the rollback (`apply`) never waits on it.
 *  - rollbackCancel.ts's allow-list = every pages-release.yml caller except
 *    theme-on-demand; names/events/run-name shapes/post-release jobs match the
 *    workflow files.
 *  - the Worker watchdog's constants equal rollbackCancel.ts's, and its
 *    cancellable set = WATCHDOG_WORKFLOWS ∩ the allow-list.
 *  - S5: regen-retry.yml never reads run conclusions (a cancelled regen is
 *    retried only through regen-pending.json, never counted as a failure).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getRepoRoot } from "@paperpilot/core";
import { describe, expect, it } from "vitest";
import {
  CANCELLABLE_CALLERS,
  PROTECTED_WORKFLOW_FILE,
  ROLLBACK_CANCEL_JOB_NAME,
  ROLLBACK_CANCEL_NOTICE_PREFIX,
} from "../../src/release/github/rollbackCancel.js";
import {
  jobsOf,
  readAllWorkflows,
  readWorkflow,
  readWorkflowRawText,
  type YamlDoc,
} from "./helpers.js";

const caller = readWorkflow("pages-rollback.yml");
const apply = readWorkflow("pages-rollback-apply.yml");
const checks = readFileSync(join(getRepoRoot(), "apps/api/src/watchdog/checks.ts"), "utf-8");

function job(doc: YamlDoc, id: string): YamlDoc {
  const found = jobsOf(doc).find(([j]) => j === id);
  expect(found, `job ${id}`).toBeTruthy();
  return found![1];
}

function constString(name: string): string {
  const m = checks.match(new RegExp(`export const ${name} = "([^"]+)";`));
  expect(m, `checks.ts must export ${name}`).toBeTruthy();
  return m![1]!;
}

function constList(name: string): string[] {
  const m = checks.match(
    new RegExp(`export const ${name}: readonly string\\[\\] = \\[([^\\]]*)\\]`),
  );
  expect(m, `checks.ts must export ${name}`).toBeTruthy();
  return [...m![1]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]!);
}

describe("#791: pages-rollback.yml / pages-rollback-apply.yml shape", () => {
  it("the caller has no concurrency at all; the callee holds the production group FIFO", () => {
    expect(caller.concurrency).toBeUndefined();
    for (const [id, j] of jobsOf(caller)) expect(j.concurrency, id).toBeUndefined();
    expect(apply.concurrency).toEqual({
      group: "paperpilot-pages-production",
      "cancel-in-progress": false,
      queue: "max",
    });
    for (const [id, j] of jobsOf(apply)) expect(j.concurrency, id).toBeUndefined();
  });

  it("the callee is workflow_call only and is called only by pages-rollback.yml", () => {
    expect(Object.keys(apply.on)).toEqual(["workflow_call"]);
    const callers = [...readAllWorkflows()]
      .filter(([, d]) =>
        jobsOf(d).some(([, j]) => j.uses === "./.github/workflows/pages-rollback-apply.yml"),
      )
      .map(([f]) => f);
    expect(callers).toEqual(["pages-rollback.yml"]);
  });

  it("caller jobs: validate_target, cancel_pending, apply — the rollback does not wait on the cancel", () => {
    expect(jobsOf(caller).map(([id]) => id)).toEqual([
      "validate_target",
      ROLLBACK_CANCEL_JOB_NAME,
      "apply",
    ]);
    const a = job(caller, "apply");
    expect(a.needs).toBe("validate_target");
    expect(a.if).toBe("github.ref == 'refs/heads/develop'");
    expect(a.permissions).toEqual({ contents: "read", deployments: "write" });
    expect(a.secrets).toBe("inherit");
  });

  it("cancel_pending: after validation, develop only, best-effort, actions: write only, env-only inputs", () => {
    const c = job(caller, ROLLBACK_CANCEL_JOB_NAME);
    expect(c.needs).toBe("validate_target");
    expect(c.if).toBe("github.ref == 'refs/heads/develop'");
    expect(c["continue-on-error"]).toBe(true);
    expect(c.permissions).toEqual({ actions: "write" });
    expect(c["timeout-minutes"]).toBeLessThanOrEqual(5);
    expect(c.environment).toBeUndefined();
    expect(JSON.stringify(c)).not.toMatch(/secrets\./);
    const runs = (c.steps as YamlDoc[]).filter((s) => typeof s.run === "string");
    expect(runs.length).toBe(2);
    // A failed cancel is also written to the run summary (no inputs, no env).
    expect(runs[1]!.if).toBe("!success()");
    expect(runs[1]!.env).toBeUndefined();
    expect(runs[1]!.run).toContain('>> "$GITHUB_STEP_SUMMARY"');
    expect(runs[1]!.run).not.toContain("${{");
    expect(runs[0]!.run).toBe(
      "pnpm exec tsx apps/pipeline/src/release/github/rollbackCancelCli.ts",
    );
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression.
    expect(runs[0]!.env).toEqual({ GITHUB_TOKEN: "${{ github.token }}" });
    // Checkout never persists the token.
    for (const s of c.steps as YamlDoc[]) {
      if (typeof s.uses === "string" && s.uses.startsWith("actions/checkout@")) {
        expect(s.with?.["persist-credentials"]).toBe(false);
      }
    }
  });

  it("no other job in either file gets actions: write", () => {
    for (const [file, doc] of [
      ["pages-rollback.yml", caller],
      ["pages-rollback-apply.yml", apply],
    ] as const) {
      expect(doc.permissions, file).toEqual({});
      for (const [id, j] of jobsOf(doc)) {
        if (file === "pages-rollback.yml" && id === ROLLBACK_CANCEL_JOB_NAME) continue;
        expect(JSON.stringify(j.permissions ?? {}), `${file} / ${id}`).not.toContain("actions");
      }
    }
  });

  it("no `${{` inside any run script of the callee (inputs reach scripts through env only)", () => {
    for (const [id, j] of jobsOf(apply)) {
      for (const s of (j.steps ?? []) as YamlDoc[]) {
        if (typeof s.run === "string") expect(s.run, `${id} / ${s.name}`).not.toContain("${{");
      }
    }
    const rb = job(apply, "rollback");
    expect(rb.if).toBe("github.ref == 'refs/heads/develop'");
    expect(rb.environment?.name).toBe("cloudflare-pages-deploy");
    const first = (rb.steps as YamlDoc[])[0]!;
    expect(first.run).toContain("^[0-9a-f]{40}$");
    expect(first.run).toContain("^[A-Za-z0-9-]{1,64}$");
  });
});

describe("#791: rollbackCancel.ts's allow-list matches the workflow files", () => {
  const docs = readAllWorkflows();
  const releaseCallers = [...docs]
    .filter(([, d]) =>
      jobsOf(d).some(([, j]) => j.uses === "./.github/workflows/pages-release.yml"),
    )
    .map(([f]) => f)
    .sort();

  it("allow-list = every pages-release caller except theme-on-demand", () => {
    expect(releaseCallers).toContain(PROTECTED_WORKFLOW_FILE);
    expect(CANCELLABLE_CALLERS.map((c) => c.file).sort()).toEqual(
      releaseCallers.filter((f) => f !== PROTECTED_WORKFLOW_FILE),
    );
  });

  for (const c of CANCELLABLE_CALLERS) {
    it(`${c.file}: name, events, run-name shape, release job id, post-release jobs`, () => {
      const doc = docs.get(c.file);
      const raw = readWorkflowRawText(c.file);
      expect(doc.name).toBe(c.name);
      // Every allowed event is a real trigger of the file.
      for (const e of c.events) expect(Object.keys(doc.on), e).toContain(e);
      const runName = raw.match(/^run-name:\s*(.*)$/m)?.[1];
      if (c.title === "name" || c.title === "any-for-push") expect(runName).toBeUndefined();
      if (c.title === "prefix") expect(runName).toMatch(new RegExp(`^"${c.name}: `));
      if (c.title === "any-for-push") expect(c.events).toContain("push");
      // The caller job is `release` (API job names `release / <job>`).
      const ids = jobsOf(doc)
        .filter(([, j]) => j.uses === "./.github/workflows/pages-release.yml")
        .map(([id]) => id);
      expect(ids).toEqual(["release"]);
      // Post-release jobs = exactly the jobs that need `release`.
      const needsRelease = jobsOf(doc)
        .filter(([, j]) => (Array.isArray(j.needs) ? j.needs : [j.needs]).includes("release"))
        .map(([id]) => id);
      expect([...c.postReleaseJobs].sort()).toEqual(needsRelease.sort());
      // #966: side jobs = the observe-only `ingest-shadow` job, when the file has one.
      const hasShadow = jobsOf(doc).some(([id]) => id === "ingest-shadow");
      expect([...c.sideJobs]).toEqual(hasShadow ? ["ingest-shadow"] : []);
      for (const s of c.sideJobs) expect(needsRelease, s).not.toContain(s);
      // None of them carries its own `name:` (the API name is the job id).
      for (const [, j] of jobsOf(doc)) expect(j.name).toBeUndefined();
    });
  }
});

describe("#791: the Worker watchdog reads exactly what the cancel job writes", () => {
  it("constants equal rollbackCancel.ts's", () => {
    expect(constString("ROLLBACK_CANCEL_NOTICE_PREFIX")).toBe(ROLLBACK_CANCEL_NOTICE_PREFIX);
    expect(constString("ROLLBACK_CANCEL_JOB_NAME")).toBe(ROLLBACK_CANCEL_JOB_NAME);
    expect(constString("ROLLBACK_WORKFLOW_FILE")).toBe("pages-rollback.yml");
  });

  it("cancellable watched workflows = WATCHDOG_WORKFLOWS ∩ allow-list", () => {
    const watched = constList("WATCHDOG_WORKFLOWS");
    const expected = CANCELLABLE_CALLERS.map((c) => c.file).filter((f) => watched.includes(f));
    expect(constList("ROLLBACK_CANCELLABLE_WORKFLOWS").sort()).toEqual(expected.sort());
    expect(watched).not.toContain("pages-rollback.yml");
  });
});

describe("#791: check-run annotations are trusted as the cancel record", () => {
  it("no workflow or job grants `checks: write` (nothing can add to another job's annotations)", () => {
    for (const [file, doc] of readAllWorkflows()) {
      const blocks: Array<[string, unknown]> = [
        [file, doc.permissions],
        ...jobsOf(doc).map(([id, j]): [string, unknown] => [`${file} / ${id}`, j.permissions]),
      ];
      // The top level must be explicit: otherwise the repo's default token applies.
      expect(doc.permissions, file).toBeDefined();
      for (const [where, p] of blocks) {
        expect(p, where).not.toBe("write-all");
        expect((p as { checks?: string } | undefined)?.checks, where).not.toBe("write");
      }
    }
  });
});

describe("#791 S5: regen-retry never treats a cancelled regen as a failure", () => {
  it("regen-retry.yml reads only regen-pending.json (no run list / conclusion)", () => {
    const raw = readWorkflowRawText("regen-retry.yml");
    expect(raw).toContain("regen-pending.json");
    expect(raw).not.toMatch(/conclusion|actions\/runs/);
    // #948: the only run listing allowed is the queued / in_progress check.
    for (const m of raw.matchAll(/gh run [^\n]*/g))
      expect(m[0]).toMatch(/-s "\$st"|-s (queued|in_progress|pending|waiting|requested)/);
    // #957: exactly the five not-yet-finished states, in this order (adding
    // `completed` / `success` would block every retry; dropping one would let
    // a duplicate through).
    expect(raw.match(/for st in [^\n]*/g)).toEqual([
      "for st in queued in_progress pending waiting requested; do",
    ]);
  });
});
