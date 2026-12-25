// #808: pre-PR8 hardening from the Opus review of #806. Every case here
// fails on the pre-#808 `src`.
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
  assertRepoId,
  createInstallationToken,
  revokeInstallationToken,
  withInstallationToken,
} from "../../src/publisher/github-app.js";
import { FakeGitHub } from "./fake-github.js";

const REPO = { owner: "owner", repo: "repo" };
const LINEAGE = `${SERVED_REPO_PREFIX}themes/alpha/lineage.json`;
const DEVELOP = "refs/heads/develop";
const V = (n: number) => `v-20261221T01020${n}Z-3f9a1c`;

describe("#808 PATCH of cf/shadow requires body.force === false", () => {
  const base = "/repos/o/r";
  const path = `${base}/git/refs/heads/cf/shadow`;
  it("allows force: false", () => {
    expect(() => assertStage3Write(base, "PATCH", path, { sha: "x", force: false })).not.toThrow();
  });
  for (const body of [
    { sha: "x" },
    { sha: "x", force: true },
    { sha: "x", force: "false" },
    { sha: "x", force: 0 },
    { sha: "x", force: null },
    null,
    undefined,
  ]) {
    it(`refuses ${JSON.stringify(body)}`, () => {
      expect(() => assertStage3Write(base, "PATCH", path, body)).toThrow(RefGuardError);
    });
  }
});

describe("#808 owner/repo: '.' and '..' are refused", () => {
  for (const r of [
    { owner: ".", repo: "repo" },
    { owner: "..", repo: "repo" },
    { owner: "owner", repo: "." },
    { owner: "owner", repo: ".." },
  ]) {
    it(`${r.owner}/${r.repo}`, () => {
      expect(() => assertRepoId(r)).toThrow(TypeError);
    });
  }
  it("names containing dots are still accepted", () => {
    for (const r of [
      { owner: "a.b", repo: "x.github.io" },
      { owner: "o", repo: "...x" },
      { owner: "o", repo: ".github" },
    ]) {
      expect(() => assertRepoId(r)).not.toThrow();
    }
  });
});

describe("#808 revoke: time limit and logged failures", () => {
  it("a hanging revoke is aborted after the time limit and logged", async () => {
    const logs: string[] = [];
    let aborted = false;
    const hang = (_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(init.signal?.reason ?? new Error("aborted"));
        });
      });
    const t0 = Date.now();
    await revokeInstallationToken(hang as typeof fetch, "ghs_secret_token_value", {
      timeoutMs: 30,
      log: (m) => logs.push(m),
    });
    expect(aborted).toBe(true);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/revoke failed/);
    expect(logs[0]).not.toContain("ghs_secret_token_value");
  }, 3_000);

  it("a failing revoke is logged with its status (and does not throw)", async () => {
    const gh = new FakeGitHub();
    gh.faults.push({ method: "DELETE", path: /\/installation\/token$/, status: 502 });
    const logs: string[] = [];
    const tok = await createInstallationToken({
      fetch: gh.fetch,
      appJwt: "a.b.c",
      installationId: "7",
      repo: REPO,
      scope: "read",
    });
    await revokeInstallationToken(gh.fetch, tok.token, { log: (m) => logs.push(m) });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/status=502/);
    expect(logs[0]).not.toContain(tok.token);
  });

  it("a successful revoke logs nothing; withInstallationToken still revokes", async () => {
    const gh = new FakeGitHub();
    const logs: string[] = [];
    const tok = await createInstallationToken({
      fetch: gh.fetch,
      appJwt: "a.b.c",
      installationId: "7",
      repo: REPO,
      scope: "read",
    });
    await revokeInstallationToken(gh.fetch, tok.token, { log: (m) => logs.push(m) });
    expect(logs).toEqual([]);
    expect(gh.tokens.get(tok.token)!.revoked).toBe(true);
    let seen = "";
    await withInstallationToken(
      { fetch: gh.fetch, appJwt: "a.b.c", installationId: "7", repo: REPO, scope: "read" },
      async (t) => {
        seen = t.token;
      },
    );
    expect(gh.tokens.get(seen)!.revoked).toBe(true);
  });
});

describe("#808 daily check: develop rewrites, anchors, total_commits", () => {
  let gh: FakeGitHub;
  let reader: GitHubReader;
  let c0: string;
  let t: string;
  let shadow0: string;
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
    const writer = new Stage3CommitClient(gh.fetch, await mk("write"), REPO);
    const x = await writer.createCommit({
      kind: "ingest",
      base_tip: t,
      label: "ingest",
      version_id: V(0),
      changes: [{ path: LINEAGE, content: '{"v":2}' }],
    });
    await writer.updateRef(x);
    shadow0 = x.commit_sha;
    ledger = [{ commit_sha: shadow0, ref: STAGE3_REF, parent_shas: x.parent_shas, kind: "ingest" }];
  });

  const collect = (previous: { develop: string; shadow: string | null }, maxPages?: number) =>
    collectDailyCheckInput(reader, {
      previous_tips: previous,
      app_bot_login: gh.appLogin,
      ledger,
      ...(maxPages === undefined ? {} : { max_pages: maxPages }),
    });
  const kinds = (i: DailyCheckInput) => evaluateDailyCheck(i).map((f) => f.kind);

  it("develop force-pushed (diverged) is develop_rewritten", async () => {
    const other = gh.seedCommit([c0], { [LINEAGE]: '{"v":"rewritten"}' });
    gh.refs.set("heads/develop", other);
    const input = await collect({ develop: t, shadow: shadow0 });
    expect(input.develop_continuity?.status).toBe("diverged");
    expect(kinds(input)).toEqual(["develop_rewritten"]);
    const f = evaluateDailyCheck(input)[0]!;
    expect(f.sha).toBe(other);
    expect(f.key).toBe(`publisher-daily:develop_rewritten:${other}:-`);
  });

  it("develop reset back (behind) is develop_rewritten", async () => {
    gh.refs.set("heads/develop", c0);
    const input = await collect({ develop: t, shadow: shadow0 });
    expect(input.develop_continuity?.status).toBe("behind");
    expect(kinds(input)).toEqual(["develop_rewritten"]);
  });

  it("develop moving forward (or not at all) is healthy", async () => {
    expect(kinds(await collect({ develop: t, shadow: shadow0 }))).toEqual([]);
    const next = gh.seedCommit([t], { [LINEAGE]: '{"v":3}' });
    gh.refs.set("heads/develop", next);
    const input = await collect({ develop: t, shadow: shadow0 });
    expect(input.develop_continuity?.status).toBe("ahead");
    expect(kinds(input)).toEqual([]);
    expect(input.tips).toEqual({ develop: next, shadow: shadow0 });
  });

  it("a ref with a walk problem keeps its previous anchor (anchor_missing)", async () => {
    const gone = "f".repeat(40);
    const input = await collect({ develop: gone, shadow: shadow0 });
    expect(input.walk_problems).toContainEqual({ ref: DEVELOP, reason: "anchor_missing" });
    expect(input.tips?.develop).toBe(gone);
    expect(input.tips?.shadow).toBe(shadow0);
  });

  it("a ref with a walk problem keeps its previous anchor (too_many_commits, both refs)", async () => {
    let tip = t;
    for (let i = 0; i < 101; i += 1) tip = gh.seedCommit([tip], { "apps/x.ts": String(i) });
    gh.refs.set("heads/develop", tip);
    const input = await collect({ develop: t, shadow: shadow0 }, 1);
    expect(input.walk_problems).toEqual([{ ref: DEVELOP, reason: "too_many_commits" }]);
    expect(input.tips).toEqual({ develop: t, shadow: shadow0 });

    let s = shadow0;
    for (let i = 0; i < 101; i += 1) s = gh.seedCommit([s], { [LINEAGE]: String(i) });
    gh.refs.set("heads/cf/shadow", s);
    gh.refs.set("heads/develop", t);
    const b = await collect({ develop: t, shadow: shadow0 }, 1);
    expect(b.walk_problems).toEqual([{ ref: STAGE3_REF, reason: "too_many_commits" }]);
    expect(b.tips).toEqual({ develop: t, shadow: shadow0 });
  });

  it("cf/shadow deleted: the last non-null tip stays the anchor", async () => {
    gh.refs.delete("heads/cf/shadow");
    const input = await collect({ develop: t, shadow: shadow0 });
    expect(kinds(input)).toEqual(["shadow_missing"]);
    expect(input.tips).toEqual({ develop: t, shadow: shadow0 });
    // the next run (fed the stored tips) still reports it, and a re-created
    // cf/shadow that does not contain the old tip is a rewrite
    const again = await collect(input.tips!);
    expect(kinds(again)).toEqual(["shadow_missing"]);
    const fresh = gh.seedCommit([t], { [LINEAGE]: '{"v":"new"}' }, { login: gh.appLogin });
    gh.refs.set("heads/cf/shadow", fresh);
    const back = await collect(again.tips!);
    expect(kinds(back)).toContain("shadow_rewritten");
  });

  it("a compare answer without total_commits is walk_incomplete and keeps the anchor", async () => {
    const next = gh.seedCommit([t], { [LINEAGE]: '{"v":3}' });
    gh.refs.set("heads/develop", next);
    gh.faults.push({
      method: "GET",
      path: new RegExp(`/compare/${t}\\.\\.\\.${next}\\?`),
      status: 200,
      body: { status: "ahead", commits: [] },
      times: 1,
    });
    const input = await collect({ develop: t, shadow: shadow0 });
    expect(input.walk_problems).toEqual([{ ref: DEVELOP, reason: "total_commits_missing" }]);
    expect(kinds(input)).toEqual(["walk_incomplete"]);
    expect(evaluateDailyCheck(input)[0]!.message).toMatch(/total_commits/);
    expect(input.tips?.develop).toBe(t);
  });
});
