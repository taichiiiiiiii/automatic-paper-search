/**
 * #1077: pages-rollback.yml's validate_target must accept an EARLIER version.
 * GitHub adds an `inactive` status to the previous deployment as soon as a
 * newer one succeeds, so only the current version's newest status is
 * `success`; every earlier one reads [inactive, success].
 *
 * The step's own script runs under `bash -e` (GitHub's default shell) with the
 * real git on a small repository and a fake `gh` that answers from records of
 * the shape gh-record writes and applies the step's own `--jq` with the real jq.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { jobsOf, readWorkflow, type YamlDoc } from "./helpers.js";

const [, validateJob] = jobsOf(readWorkflow("pages-rollback.yml")).find(
  ([id]) => id === "validate_target",
) as [string, YamlDoc];
const SCRIPT = String((validateJob.steps as YamlDoc[]).find((s) => s.id === "validate")?.run);

const tmp = mkdtempSync(join(tmpdir(), "i1077-"));
const repo = mkdtempSync(join(tmp, "repo-"));

function git(...args: string[]): string {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    cwd: repo,
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}
git("init", "-q");
const tree = git("write-tree");
const EARLIER = git("commit-tree", tree, "-m", "earlier");
const CURRENT = git("commit-tree", tree, "-p", EARLIER, "-m", "current");
const OUTSIDE = git("commit-tree", tree, "-p", EARLIER, "-m", "not on develop");
git("update-ref", "refs/remotes/origin/develop", CURRENT);

interface Status {
  state: string;
  created_at: string;
}
interface Rec {
  id: number;
  sha: string;
  payload: Record<string, unknown>;
  /** The statuses answer (newest first), or "error" (HTTP 502). */
  statuses: unknown;
}
const st = (state: string, created_at = "2026-12-28T00:57:30Z"): Status => ({ state, created_at });
// The real answers of 2026-12-28 for deployments 8891654645 and 8897137084.
const REAL_EARLIER = [
  st("inactive", "2026-12-28T07:18:10Z"),
  st("success", "2026-12-28T00:57:30Z"),
];
const REAL_CURRENT = [st("success", "2026-12-28T07:18:09Z")];
const CF_EARLIER = "ca00ff3a-da03-4b80-ac12-fa821c98b41f";
const CF_CURRENT = "1ca9fbc1-4a12-4724-9719-e3759e87b5ca";

function rec(id: number, sha: string, cf: string, statuses: unknown, payload = {}): Rec {
  return {
    id,
    sha,
    statuses,
    payload: {
      source_sha: sha,
      cf_deployment_id: cf,
      release_kind: "normal",
      request_id: "push-1-1",
      artifact_name: `cf-pages-${sha}`,
      ...payload,
    },
  };
}
const earlier = (statuses: unknown, payload = {}): Rec =>
  rec(8891654645, EARLIER, CF_EARLIER, statuses, payload);
const current = rec(8897137084, CURRENT, CF_CURRENT, REAL_CURRENT);

const FAKE_GH = `#!${process.execPath}
const { spawnSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const args = process.argv.slice(2);
const fail = (m) => { console.error(m); process.exit(1); };
const url = new URL(args.find((a) => a.startsWith("/repos/o/r/")) ?? fail("no url"), "https://x");
const recs = JSON.parse(readFileSync(join(__dirname, "recs.json"), "utf8"));
const size = Number(url.searchParams.get("per_page") ?? 30);
const path = url.pathname.slice("/repos/o/r/".length);
let body;
let m;
if (path === "deployments") {
  if (url.searchParams.get("environment") !== "cloudflare-pages-production") fail("bad environment");
  body = recs.filter((r) => r.sha === url.searchParams.get("ref")).slice(0, size);
} else if ((m = path.match(/^deployments\\/(\\d+)(\\/statuses)?$/))) {
  const r = recs.find((x) => String(x.id) === m[1]) ?? fail("HTTP 404");
  if (m[2] && r.statuses === "error") fail("HTTP 502");
  body = m[2] ? (Array.isArray(r.statuses) ? r.statuses.slice(0, size) : r.statuses) : r;
} else fail("unexpected " + path);
const jq = spawnSync("jq", ["-r", args[args.indexOf("--jq") + 1]], {
  input: JSON.stringify(body), encoding: "utf8",
});
process.stdout.write(jq.stdout ?? "");
if (jq.status !== 0) fail(jq.stderr || "jq failed");
`;

function validate(recs: Rec[], target = EARLIER, confirm = "ROLLBACK") {
  const dir = mkdtempSync(join(tmp, "case-"));
  writeFileSync(join(dir, "recs.json"), JSON.stringify(recs));
  writeFileSync(join(dir, "gh"), FAKE_GH);
  chmodSync(join(dir, "gh"), 0o755);
  writeFileSync(join(dir, "step.sh"), SCRIPT);
  writeFileSync(join(dir, "out"), "");
  const r = spawnSync("bash", ["-e", join(dir, "step.sh")], {
    cwd: repo,
    encoding: "utf8",
    timeout: 30_000,
    env: {
      PATH: `${dir}:${dirname(process.execPath)}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      GH_TOKEN: "x",
      REPO: "o/r",
      TARGET_SHA: target,
      CONFIRM: confirm,
      GITHUB_OUTPUT: join(dir, "out"),
    },
  });
  return {
    status: r.status,
    log: r.stdout + r.stderr,
    out: readFileSync(join(dir, "out"), "utf8"),
  };
}
const NO_RECORD = "target SHA has no successful cloudflare-pages-production deployment";
const accepted = (sha: string, cf: string) => ({
  status: 0,
  out: `target_sha=${sha}\ncf_deployment_id=${cf}\n`,
});

describe("#1077 validate_target: which recorded versions it accepts", () => {
  it("accepts an earlier version: [inactive, success], as GitHub answers it", () => {
    expect(validate([current, earlier(REAL_EARLIER)])).toMatchObject(accepted(EARLIER, CF_EARLIER));
  });

  it("still accepts the current version: [success]", () => {
    expect(validate([current, earlier(REAL_EARLIER)], CURRENT)).toMatchObject(
      accepted(CURRENT, CF_CURRENT),
    );
  });

  it("accepts a version made inactive more than once", () => {
    expect(validate([earlier([st("inactive"), st("inactive"), st("success")])])).toMatchObject(
      accepted(EARLIER, CF_EARLIER),
    );
  });

  const refused: Array<[string, unknown]> = [
    ["a failure after the success", [st("failure"), st("success")]],
    ["an error after the success", [st("error"), st("success")]],
    ["pending after the success", [st("pending"), st("success")]],
    ["a failure after the success, then inactive", [st("inactive"), st("failure"), st("success")]],
    ["inactive only (never succeeded, or GitHub dropped the old status)", [st("inactive")]],
    ["no status at all", []],
  ];
  for (const [name, statuses] of refused) {
    it(`refuses ${name}`, () => {
      const r = validate([earlier(statuses)]);
      expect(r).toMatchObject({ status: 1, out: "" });
      expect(r.log).toContain(NO_RECORD);
    });
  }

  it("stops when the statuses cannot be read, even if an older record would pass", () => {
    const older = rec(1, EARLIER, "older", REAL_EARLIER);
    // Control: the older record alone passes.
    expect(validate([older])).toMatchObject(accepted(EARLIER, "older"));
    for (const statuses of ["error", { message: "Server Error" }, null]) {
      const r = validate([earlier(statuses), older]);
      expect(r.status, JSON.stringify(statuses)).not.toBe(0);
      expect(r.out).toBe("");
    }
  });
});

describe("#1077 validate_target: the other checks still hold for an inactive version", () => {
  it("refuses a record whose payload names another commit", () => {
    const r = validate([earlier(REAL_EARLIER, { source_sha: CURRENT })]);
    expect(r).toMatchObject({ status: 1, out: "" });
    expect(r.log).toContain(NO_RECORD);
  });

  it("refuses a commit that is not on develop, although it has a good record", () => {
    const r = validate([rec(5, OUTSIDE, "cf-5", REAL_EARLIER)], OUTSIDE);
    expect(r).toMatchObject({ status: 1, out: "" });
    expect(r.log).toContain("not an ancestor of develop");
  });

  it("refuses a missing or malformed Cloudflare deployment id", () => {
    for (const cf of ["", "x\ntarget_sha=evil", "a b"]) {
      expect(validate([earlier(REAL_EARLIER, { cf_deployment_id: cf })])).toMatchObject({
        status: 1,
        out: "",
      });
    }
  });

  it("refuses a confirm other than ROLLBACK", () => {
    expect(validate([earlier(REAL_EARLIER)], EARLIER, "rollback")).toMatchObject({
      status: 1,
      out: "",
    });
  });
});
