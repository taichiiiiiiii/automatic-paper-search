/**
 * R1-6 (design 50 P1-1/P1-4, design 52 §8) workflow contracts:
 *  - alert.yml: dispatch-only, develop-only, issues: write only, no
 *    checkout and no secrets; inputs `status` (problem|resolved|note) and
 *    `summary` reach the shell only via env; one open `watchdog` issue is
 *    commented on rather than a new one opened each time;
 *  - conference-watch.yml: dispatch-only (the Worker cron is the clock —
 *    no GitHub `schedule:`), runs groupsCli --write, commits the pending
 *    file through the bot commit-push pattern only on a material change,
 *    and opens/updates one `conference-watch` issue only for NEW editions;
 *    never publishes;
 *  - the Worker (apps/api/src/watchdog) names these exact files and every
 *    workflow it watches exists.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRepoRoot } from "@paperpilot/core";
import { describe, expect, it } from "vitest";
import { jobsOf, readWorkflow, workflowsDir, type YamlDoc } from "./helpers.js";

function job(doc: YamlDoc, id: string): YamlDoc {
  const found = jobsOf(doc).find(([j]) => j === id);
  if (!found) throw new Error(`job ${id} not found`);
  return found[1];
}
function step(j: YamlDoc, name: string): YamlDoc {
  const s = (j.steps as YamlDoc[]).find((x) => x.name === name);
  if (!s) throw new Error(`step ${name} not found`);
  return s;
}

const PENDING = "data/state/conference-watch/pending-editions-v1.json";

describe("alert.yml (R1-6)", () => {
  const doc = readWorkflow("alert.yml");
  const issue = job(doc, "issue");

  it("is workflow_dispatch only with status (problem|resolved|note), summary and an optional channel", () => {
    expect(Object.keys(doc.on)).toEqual(["workflow_dispatch"]);
    const inputs = doc.on.workflow_dispatch.inputs;
    expect(Object.keys(inputs).sort()).toEqual(["channel", "status", "summary"]);
    // The Worker sends only status+summary: channel must default to watchdog.
    expect(inputs.channel.required).toBe(false);
    expect(inputs.channel.default).toBe("watchdog");
    expect(inputs.channel.options).toEqual(["watchdog", "prod-e2e", "post-publish"]);
    expect(inputs.status.type).toBe("choice");
    expect(inputs.status.options).toEqual(["problem", "resolved", "note"]);
    expect(inputs.summary.required).toBe(true);
  });

  it("is develop-only, issues: write only, no checkout and no secrets", () => {
    expect(issue.if).toBe("github.ref == 'refs/heads/develop'");
    expect(issue.permissions).toEqual({ issues: "write" });
    const raw = JSON.stringify(doc);
    expect(raw).not.toContain("secrets.");
    expect(raw).not.toContain("actions/checkout@");
  });

  it("does not cancel a queued alert", () => {
    expect(doc.concurrency).toEqual({ group: "watchdog-alert", "cancel-in-progress": false });
  });

  it("passes the inputs via env and comments on the single open watchdog issue", () => {
    const s = issue.steps[0];
    expect(s.env.STATUS).toBe("${{ inputs.status }}");
    expect(s.env.SUMMARY).toBe("${{ inputs.summary }}");
    expect(s.env.CHANNEL).toBe("${{ inputs.channel || 'watchdog' }}");
    expect(s.env.GH_TOKEN).toBe("${{ github.token }}");
    const run = s.run as string;
    expect(run).toContain("label=watchdog");
    expect(run).toContain('gh issue list --label "$label" --state open --limit 1');
    expect(run).toContain('gh issue comment "$num" --body-file "$body"');
    expect(run).toContain('title="PaperPilot 本番の見張り: 問題あり"');
    expect(run).toContain('gh issue create --title "$title" --label "$label"');
    expect(run).toContain('gh issue close "$num"');
    // the body @mentions the owner so GitHub sends a participating (e-mail) notification
    expect(s.env.OWNER).toBe("${{ github.repository_owner }}");
    expect(run).toContain("@%s");
  });

  // #1108: the step itself, with a `gh` that only writes down what it is asked.
  it.each([
    ["note", "", []],
    ["note", "12", ["issue comment 12"]],
    ["problem", "", ["label create watchdog", "issue create --title"]],
    ["problem", "12", ["issue comment 12"]],
    ["resolved", "", []],
    ["resolved", "12", ["issue comment 12", "issue close 12"]],
  ])("status %s with the open issue `%s`: %j", (status, open, asked) => {
    const dir = mkdtempSync(join(tmpdir(), "alert-"));
    try {
      const calls = join(dir, "calls");
      writeFileSync(
        join(dir, "gh"),
        `#!/bin/bash\nif [ "$2" = list ]; then echo "$OPEN"; else echo "$1 $2 $3" >> "$CALLS"; fi\n`,
        { mode: 0o755 },
      );
      writeFileSync(calls, "");
      const r = spawnSync("bash", ["-c", issue.steps[0].run as string], {
        encoding: "utf8",
        env: {
          PATH: `${dir}:${process.env.PATH}`,
          RUNNER_TEMP: dir,
          CALLS: calls,
          OPEN: open,
          STATUS: status,
          SUMMARY: "x",
          CHANNEL: "watchdog",
          OWNER: "o",
          RUN_URL: "u",
        },
      });
      expect(r.status).toBe(0);
      const got = readFileSync(calls, "utf8").split("\n").filter(Boolean);
      expect(got).toEqual(asked);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("conference-watch.yml (R1-6 / R3)", () => {
  const doc = readWorkflow("conference-watch.yml");
  const w = job(doc, "watch");

  it("is workflow_dispatch only — the Worker cron dispatches it, no GitHub schedule", () => {
    expect(Object.keys(doc.on)).toEqual(["workflow_dispatch"]);
  });

  it("is develop-only with contents+issues write, checking out develop", () => {
    expect(w.if).toBe("github.ref == 'refs/heads/develop'");
    expect(w.permissions).toEqual({ contents: "write", issues: "write" });
    const checkout = (w.steps as YamlDoc[]).find(
      (s) => typeof s.uses === "string" && s.uses.startsWith("actions/checkout@"),
    );
    expect(checkout.with.ref).toBe("develop");
    expect(doc.concurrency).toEqual({ group: "conference-watch", "cancel-in-progress": false });
  });

  it("runs groupsCli with --write and tolerates source_blocked (exit 3)", () => {
    const run = step(w, "Run the new-edition watcher (OpenReview /groups)").run as string;
    expect(run).toContain(
      "pnpm exec tsx apps/pipeline/src/conference/watch/groupsCli.ts --write || rc=$?",
    );
    const fail = step(w, "Fail on watcher error");
    expect(fail.if).toBe("steps.watch.outputs.rc != '0' && steps.watch.outputs.rc != '3'");
  });

  it("commits the pending file via commit-push only on a material change", () => {
    const diff = step(w, "Diff pending editions").run as string;
    expect(diff).toContain("del(.last_seen_at)");
    const commit = step(w, "Commit pending editions to develop");
    expect(commit.if).toBe("steps.diff.outputs.changed == 'true'");
    expect(commit.run).toContain("apps/pipeline/src/release/cli.ts commit-push");
    expect(commit.run).toContain(PENDING);
    expect(commit.env.GIT_AUTHOR_NAME).toBe("PaperPilot Bot");
  });

  it("opens/updates one conference-watch issue only for new pending editions", () => {
    const s = step(w, "Open or update the approval issue");
    expect(s.if).toBe("steps.diff.outputs.new_ids != ''");
    expect(s.env.NEW_IDS).toBe("${{ steps.diff.outputs.new_ids }}");
    const run = s.run as string;
    expect(run).toContain("label=conference-watch");
    expect(run).toContain('gh issue list --label "$label" --state open --limit 1');
    expect(run).toContain('select(.status == "pending_approval")');
    // R3-4: one approve -> build command per edition (official listing) …
    expect(run).toContain(
      "pnpm exec tsx apps/pipeline/src/conference/watch/approveCli.ts --edition \\(.edition_id) --execute",
    );
    // … and the arXiv on-demand fallback only where no official adapter exists.
    expect(run).toContain('if .proceedings_adapter == "none" then');
    expect(run).toContain("gh workflow run conference-on-demand.yml --ref develop");
  });

  it("points at an approve CLI that exists and refuses to publish by itself", () => {
    const root = getRepoRoot();
    const cli = readFileSync(
      join(root, "apps/pipeline/src/conference/watch/approveCli.ts"),
      "utf-8",
    );
    expect(cli).toContain("export function runApproveCli");
    expect(cli).not.toMatch(/git (commit|push)|release\/cli\.ts (promote|package)/);
  });

  it("never publishes: no promote, package, release or Pages job", () => {
    const raw = JSON.stringify(doc);
    expect(raw).not.toMatch(/release\/cli\.ts (promote|package)/);
    expect(raw).not.toContain("pages-release.yml");
    expect(raw).not.toContain("data/published");
    expect(jobsOf(doc).map(([id]) => id)).toEqual(["watch"]);
  });
});

// #1132: the step itself, with a `gh` whose issue comments are a file.
describe("conference-watch.yml: ACL Anthology notice (#1132)", () => {
  const w = job(readWorkflow("conference-watch.yml"), "watch");
  const NAME = "Notify ACL Anthology listings";
  const s = step(w, NAME);
  const listed = (id: string) => ({
    edition_id: id,
    display_name: id,
    status: "pending_approval",
    anthology_listed_at: "2027-01-04T00:30:00.000Z",
  });

  function sandbox(editions: unknown[]) {
    const dir = mkdtempSync(join(tmpdir(), "notice-"));
    // `gh api` prints the bodies of bot-authored issues/comments (the --jq filter
    // is asserted separately); `issue comment` appends, or fails when asked to.
    writeFileSync(
      join(dir, "gh"),
      `#!/bin/bash
case "$1 $2" in
  "api "*) [ -z "$API_FAIL" ] || exit 1
    case "$*" in *"/comments"*) cat "$DIR/comments";; *".number"*) echo 442;; esac ;;
  "issue list") echo "$OPEN" ;;
  "issue comment") [ -z "$POST_FAIL" ] || exit 1; echo "comment $3" >> "$DIR/calls"; cat "$5" >> "$DIR/comments" ;;
  "issue create") [ -z "$POST_FAIL" ] || exit 1; echo create >> "$DIR/calls" ;;
  "label create") ;;
esac
`,
      { mode: 0o755 },
    );
    writeFileSync(join(dir, "calls"), "");
    writeFileSync(join(dir, "comments"), "");
    writeFileSync(join(dir, "state.json"), JSON.stringify({ editions }));
    const run = (env: Record<string, string> = {}) =>
      spawnSync("bash", ["-c", s.run as string], {
        encoding: "utf8",
        env: {
          PATH: `${dir}:${process.env.PATH}`,
          RUNNER_TEMP: dir,
          DIR: dir,
          STATE: join(dir, "state.json"),
          GITHUB_REPOSITORY: "o/r",
          OWNER: "o",
          RUN_URL: "u",
          OPEN: "442",
          ...env,
        },
      });
    const read = (f: string) => readFileSync(join(dir, f), "utf8");
    return { run, read, calls: () => read("calls").split("\n").filter(Boolean), dir };
  }

  it("runs on every run (not only on a change), after the state commit", () => {
    expect(s.if).toBeUndefined();
    const names = (w.steps as YamlDoc[]).map((x) => x.name);
    expect(names.indexOf(NAME)).toBeGreaterThan(
      names.indexOf("Commit pending editions to develop"),
    );
    expect(names.indexOf(NAME)).toBeLessThan(names.indexOf("Fail on watcher error"));
    // only comments written by the workflow count as "sent" (public repository)
    expect(s.run).toContain('select(.user.login == "github-actions[bot]") | .body');
    expect(s.run).toContain("state=all");
  });

  it("comments once, with the approval command; the next run is silent", () => {
    const b = sandbox([listed("emnlp-2026")]);
    expect(b.run().status).toBe(0);
    expect(b.run().status).toBe(0);
    expect(b.calls()).toEqual(["comment 442"]);
    const body = b.read("comments");
    expect(body).toContain("approveCli.ts --edition emnlp-2026 --execute");
    expect(body).toContain("自動では公開しません");
    expect(body).toContain("https://aclanthology.org/events/emnlp-2026/");
  });

  it("a failed post fails the run and is sent again next time", () => {
    const b = sandbox([listed("emnlp-2026")]);
    expect(b.run({ POST_FAIL: "1" }).status).not.toBe(0);
    expect(b.calls()).toEqual([]);
    expect(b.run().status).toBe(0);
    expect(b.calls()).toEqual(["comment 442"]);
  });

  it("posts nothing when the sent comments cannot be read", () => {
    const b = sandbox([listed("emnlp-2026")]);
    expect(b.run({ API_FAIL: "1" }).status).not.toBe(0);
    expect(b.calls()).toEqual([]);
  });

  it("a later listing is sent alone", () => {
    const b = sandbox([listed("emnlp-2026")]);
    b.run();
    writeFileSync(
      join(b.dir, "state.json"),
      JSON.stringify({ editions: [listed("emnlp-2026"), listed("acl-2027")] }),
    );
    writeFileSync(join(b.dir, "comments"), "<!-- paperpilot:anthology-listed:emnlp-2026 -->\n");
    expect(b.run().status).toBe(0);
    expect(b.read("comments")).toContain("anthology-listed:acl-2027 -->");
    expect(b.read("comments")).not.toContain("--edition emnlp-2026");
  });

  it("says nothing for editions without a listing; opens the issue when none is open", () => {
    const none = sandbox([{ edition_id: "acl-2027", status: "pending_approval" }]);
    expect(none.run().status).toBe(0);
    expect(none.calls()).toEqual([]);
    const fresh = sandbox([listed("emnlp-2026")]);
    expect(fresh.run({ OPEN: "" }).status).toBe(0);
    expect(fresh.calls()).toEqual(["create"]);
  });
});

describe("the Worker watchdog (apps/api/src/watchdog) matches these workflows", () => {
  const root = getRepoRoot();
  const scheduled = readFileSync(join(root, "apps/api/src/watchdog/scheduled.ts"), "utf-8");
  const checks = readFileSync(join(root, "apps/api/src/watchdog/checks.ts"), "utf-8");

  it("dispatches alert.yml and conference-watch.yml by these exact names", () => {
    expect(scheduled).toContain('ALERT_WORKFLOW_FILE = "alert.yml"');
    expect(scheduled).toContain('CONFERENCE_WATCH_WORKFLOW_FILE = "conference-watch.yml"');
    expect(scheduled).toMatch(/status: decision\.action,\s*summary,/);
  });

  it("every workflow it watches exists, and it does not watch alert.yml", () => {
    const block = checks.match(/WATCHDOG_WORKFLOWS: readonly string\[\] = \[([\s\S]*?)\];/);
    expect(block).not.toBeNull();
    const names = [...block![1]!.matchAll(/"([^"]+\.yml)"/g)].map((m) => m[1]!);
    expect(names.length).toBeGreaterThanOrEqual(4);
    for (const n of ["pages.yml", "tests.yml", "data-audit.yml", "regen-themes.yml"]) {
      expect(names).toContain(n);
    }
    expect(names).not.toContain("alert.yml");
    for (const n of names) expect(existsSync(join(workflowsDir(), n))).toBe(true);
  });
});
