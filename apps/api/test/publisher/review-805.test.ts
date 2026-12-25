// #805: hardening from the Opus reviews of #801 (stage 3 PR6) and #804.
// Every case here fails on the pre-#805 `src`.
import { SERVED_REPO_PREFIX } from "@paperpilot/core/served-paths";
import { beforeEach, describe, expect, it } from "vitest";
import {
  assertStage3Write,
  GitHubReader,
  RefGuardError,
  STAGE3_REF,
  Stage3CommitClient,
} from "../../src/publisher/commit-client.js";
import {
  collectDailyCheckInput,
  type DailyCheckInput,
  evaluateDailyCheck,
} from "../../src/publisher/daily-check.js";
import {
  createInstallationToken,
  GitHubApiError,
  withInstallationToken,
} from "../../src/publisher/github-app.js";
import { FakeGitHub } from "./fake-github.js";

const REPO = { owner: "owner", repo: "repo" };
const LINEAGE = `${SERVED_REPO_PREFIX}themes/alpha/lineage.json`;
const DEVELOP = "refs/heads/develop";
const V = (n: number) => `v-20261221T01020${n}Z-3f9a1c`;

describe("#805 exact write allow-list (no suffix/regex match)", () => {
  const base = "/repos/o/r";
  it("allows exactly the five writes", () => {
    for (const p of ["/git/blobs", "/git/trees", "/git/commits"]) {
      expect(() => assertStage3Write(base, "POST", `${base}${p}`, {})).not.toThrow();
    }
    expect(() =>
      assertStage3Write(base, "POST", `${base}/git/refs`, { ref: STAGE3_REF, sha: "x" }),
    ).not.toThrow();
    expect(() =>
      assertStage3Write(base, "PATCH", `${base}/git/refs/heads/cf/shadow`, {
        sha: "x",
        force: false,
      }),
    ).not.toThrow();
  });

  const probes: [string, string, unknown?][] = [
    // nested refs path ending in the shadow ref (passed the old endsWith)
    ["PATCH", `${base}/git/refs/heads/develop/git/refs/heads/cf/shadow`],
    ["PATCH", `${base}/git/refs/heads/x/../../heads/develop/git/refs/heads/cf/shadow`],
    // query string carrying the shadow ref
    ["PATCH", `${base}/git/refs/heads/develop?x=/git/refs/heads/cf/shadow`],
    ["POST", `${base}/git/refs?ref=refs/heads/cf/shadow`, { ref: STAGE3_REF }],
    ["POST", `${base}/git/trees?x=1`, {}],
    // other write endpoints (not ref paths at all: the old guard returned early)
    ["PUT", `${base}/contents/${SERVED_REPO_PREFIX}themes/alpha/lineage.json`, {}],
    ["POST", `${base}/merges`, { base: "develop", head: "cf/shadow" }],
    ["POST", `${base}/git/tags`, {}],
    ["DELETE", `${base}/git/refs/heads/cf/shadow`],
    // the right path for another repository, or the right path with a bad ref body
    ["POST", "/repos/x/y/git/blobs", {}],
    ["POST", `${base}/git/refs`, { ref: "refs/heads/develop" }],
    ["POST", `${base}/git/refs`, { ref: "refs/heads/cf/shadow/x" }],
    ["POST", `${base}/git/refs`, undefined],
    ["PATCH", `${base}/git/refs/heads/cf/shadow/`],
    ["PATCH", `${base}//git/refs/heads/cf/shadow`],
  ];
  for (const [method, path, body] of probes) {
    it(`refuses ${method} ${path}`, () => {
      expect(() => assertStage3Write(base, method, path, body)).toThrow(RefGuardError);
    });
  }
});

describe("#805 installation tokens", () => {
  let gh: FakeGitHub;
  beforeEach(() => {
    gh = new FakeGitHub();
  });
  const opts = () => ({
    fetch: gh.fetch,
    appJwt: "a.b.c",
    installationId: "7",
    repo: REPO,
    scope: "read" as const,
  });

  it("withInstallationToken revokes the token after the job returns", async () => {
    let seen = "";
    const out = await withInstallationToken(opts(), async (tok) => {
      seen = tok.token;
      expect(gh.tokens.get(tok.token)!.revoked).toBe(false);
      return 42;
    });
    expect(out).toBe(42);
    expect(gh.tokens.get(seen)!.revoked).toBe(true);
  });

  it("withInstallationToken revokes the token when the job throws, and rethrows", async () => {
    let seen = "";
    const err = await withInstallationToken(opts(), async (tok) => {
      seen = tok.token;
      throw new Error("job failed");
    }).catch((e) => e);
    expect((err as Error).message).toBe("job failed");
    expect(gh.tokens.get(seen)!.revoked).toBe(true);
  });

  it("a failing revoke does not hide the job's result", async () => {
    gh.faults.push({ method: "DELETE", path: /\/installation\/token$/, status: 502 });
    expect(await withInstallationToken(opts(), async () => "ok")).toBe("ok");
  });
});

describe("#805 POST /git/refs 422 is classified by its message", () => {
  it("only 'Reference already exists' is ref_already_exists; other 422s throw (not retryable)", async () => {
    const gh = new FakeGitHub();
    const c0 = gh.seedCommit([], { [LINEAGE]: "{}" });
    const t = gh.seedCommit([c0], { [LINEAGE]: '{"v":1}' });
    gh.refs.set("heads/develop", t);
    const tok = await createInstallationToken({
      fetch: gh.fetch,
      appJwt: "a.b.c",
      installationId: "7",
      repo: REPO,
      scope: "write",
    });
    const client = new Stage3CommitClient(gh.fetch, tok, REPO);
    const x = await client.createCommit({
      kind: "publish",
      base_tip: t,
      label: "alpha",
      version_id: V(1),
      changes: [{ path: LINEAGE, content: '{"v":2}' }],
    });
    gh.faults.push({
      method: "POST",
      path: /\/git\/refs$/,
      status: 422,
      body: { message: "Object does not exist" },
    });
    const err = await client.updateRef(x).catch((e) => e);
    expect(err).toBeInstanceOf(GitHubApiError);
    expect((err as GitHubApiError).retryable).toBe(false);
    expect(gh.refs.has("heads/cf/shadow")).toBe(false);
    gh.faults.push({
      method: "POST",
      path: /\/git\/refs$/,
      status: 422,
      body: { message: "Reference already exists" },
    });
    expect(await client.updateRef(x)).toEqual({ ok: false, reason: "ref_already_exists" });
  });
});

describe("#805 daily check walks from the previous tips", () => {
  let gh: FakeGitHub;
  let reader: GitHubReader;
  let writer: Stage3CommitClient;
  let c0: string;
  let t: string;
  let ledger: DailyCheckInput["ledger"][number][];

  beforeEach(async () => {
    gh = new FakeGitHub();
    c0 = gh.seedCommit([], { [LINEAGE]: '{"v":0}', "apps/web/app/page.tsx": "page" });
    t = gh.seedCommit([c0], { [LINEAGE]: '{"v":1}' });
    gh.refs.set("heads/develop", t);
    const mk = (scope: "read" | "write") =>
      createInstallationToken({
        fetch: gh.fetch,
        appJwt: "a.b.c",
        installationId: "7",
        repo: REPO,
        scope,
      });
    reader = new GitHubReader(gh.fetch, await mk("read"), REPO);
    writer = new Stage3CommitClient(gh.fetch, await mk("write"), REPO);
    const x = await writer.createCommit({
      kind: "ingest",
      base_tip: t,
      label: "ingest",
      version_id: V(0),
      changes: [{ path: LINEAGE, content: '{"v":2}' }],
    });
    await writer.updateRef(x);
    ledger = [
      { commit_sha: x.commit_sha, ref: STAGE3_REF, parent_shas: x.parent_shas, kind: "ingest" },
    ];
  });

  const collect = (previous: { develop: string; shadow: string | null }, maxPages?: number) =>
    collectDailyCheckInput(reader, {
      previous_tips: previous,
      app_bot_login: gh.appLogin,
      ledger,
      ...(maxPages === undefined ? {} : { max_pages: maxPages }),
    });

  it("refuses a write-scoped reader (contents: read only)", async () => {
    const err = await collectDailyCheckInput(writer, {
      previous_tips: { develop: c0, shadow: null },
      app_bot_login: gh.appLogin,
      ledger,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(TypeError);
    expect((err as Error).message).toMatch(/contents: read/);
  });

  it("a back-dated App commit on develop is still found (no `since`)", async () => {
    const d = gh.seedCommit(
      [t],
      { "apps/web/app/page.tsx": "pwned" },
      { login: gh.appLogin, date: "2020-01-01T00:00:00Z" },
    );
    gh.refs.set("heads/develop", d);
    const input = await collect({ develop: t, shadow: gh.refs.get("heads/cf/shadow")! });
    expect(input.app_commits.map((c) => [c.sha, c.ref])).toEqual([[d, DEVELOP]]);
    expect(evaluateDailyCheck(input).map((f) => f.kind)).toEqual([
      "unledgered_app_commit",
      "path_outside_p",
    ]);
    expect(input.tips).toEqual({ develop: d, shadow: gh.refs.get("heads/cf/shadow") });
  });

  it("a non-App commit on cf/shadow's first-parent line is reported", async () => {
    const prevShadow = gh.refs.get("heads/cf/shadow")!;
    const h = gh.seedCommit([prevShadow], { [LINEAGE]: '{"v":"human"}' });
    gh.refs.set("heads/cf/shadow", h);
    const input = await collect({ develop: t, shadow: prevShadow });
    expect(input.shadow_first_parent).toEqual([h]);
    expect(input.shadow.contains_previous).toBe(true);
    expect(evaluateDailyCheck(input).map((f) => [f.kind, f.sha])).toEqual([
      ["unledgered_shadow_commit", h],
    ]);
  });

  it("first run (no shadow tip yet): the walk stops at develop's history", async () => {
    const input = await collect({ develop: c0, shadow: null });
    expect(input.shadow_first_parent).toEqual([ledger[0]!.commit_sha]);
    expect(evaluateDailyCheck(input)).toEqual([]);
  });

  it("a compare with 300 or more files is reported as truncated", async () => {
    const prevShadow = gh.refs.get("heads/cf/shadow")!;
    const many: Record<string, string> = {};
    for (let i = 0; i < 300; i += 1) {
      many[`${SERVED_REPO_PREFIX}themes/t${String(i).padStart(3, "0")}/lineage.json`] = "{}";
    }
    const big = gh.seedCommit([prevShadow, t], many, { login: gh.appLogin, base: t });
    gh.refs.set("heads/cf/shadow", big);
    ledger.push({ commit_sha: big, ref: STAGE3_REF, parent_shas: [prevShadow, t], kind: "ingest" });
    const input = await collect({ develop: t, shadow: prevShadow });
    expect(input.app_commits.find((c) => c.sha === big)?.files_truncated).toBe(true);
    expect(evaluateDailyCheck(input).map((f) => f.kind)).toEqual(["diff_truncated"]);
  });

  it("an unreachable anchor or too many commits is a walk_incomplete finding", async () => {
    const gone = "f".repeat(40);
    const a = await collect({ develop: gone, shadow: null });
    expect(a.walk_problems).toContainEqual({ ref: DEVELOP, reason: "anchor_missing" });
    expect(evaluateDailyCheck(a).map((f) => f.kind)).toContain("walk_incomplete");
    let tip = t;
    for (let i = 0; i < 101; i += 1) tip = gh.seedCommit([tip], { "apps/x.ts": String(i) });
    gh.refs.set("heads/develop", tip);
    const b = await collect({ develop: t, shadow: gh.refs.get("heads/cf/shadow")! }, 1);
    expect(b.walk_problems).toEqual([{ ref: DEVELOP, reason: "too_many_commits" }]);
  });
});
