// design 57 §5.7・§8・I11・I12 (#799): the daily check of the App's commits,
// against a fake GitHub with a contents: read token.
import { SERVED_REPO_PREFIX } from "@paperpilot/core/served-paths";
import { beforeEach, describe, expect, it } from "vitest";
import { GitHubReader, STAGE3_REF, Stage3CommitClient } from "../../src/publisher/commit-client.js";
import {
  type AppCommit,
  collectDailyCheckInput,
  type DailyCheckInput,
  evaluateDailyCheck,
} from "../../src/publisher/daily-check.js";
import { createInstallationToken } from "../../src/publisher/github-app.js";
import { HANDBACK_PATHS, type LedgerEntry } from "../../src/publisher/rules.js";
import { FakeGitHub } from "./fake-github.js";

const REPO = { owner: "owner", repo: "repo" };
const LINEAGE = `${SERVED_REPO_PREFIX}themes/alpha/lineage.json`;
const DEVELOP = "refs/heads/develop";
const V = (n: number) => `v-20261221T01020${n}Z-3f9a1c`;
const sha = (c: string) => c.repeat(40);

type Ledger = DailyCheckInput["ledger"][number];
const led = (
  commit: string,
  ref: string,
  parents: string[],
  kind: Ledger["kind"] = "ingest",
): Ledger => ({
  commit_sha: commit,
  ref,
  parent_shas: parents,
  kind,
});
const appCommit = (over: Partial<AppCommit>): AppCommit => ({
  sha: sha("a"),
  ref: STAGE3_REF,
  parents: [sha("1"), sha("2")],
  by_app: true,
  files: [{ path: LINEAGE, status: "modified", mode: "100644" }],
  ...over,
});
const noShadow = { previous_tip: null, current_tip: null, contains_previous: null };
const kinds = (input: DailyCheckInput) =>
  evaluateDailyCheck(input)
    .map((f) => f.kind)
    .sort();

describe("evaluateDailyCheck (pure)", () => {
  it("#958: a ledger commit the DO settled as not on the ref, found on a ref, is reported", () => {
    const c = appCommit({});
    const settled = { ...led(c.sha, STAGE3_REF, c.parents), state: "not_on_ref" as const };
    expect(kinds({ app_commits: [c], ledger: [settled], shadow: noShadow })).toEqual([
      "abandoned_commit_on_ref",
    ]);
    const onRef = { ...led(c.sha, STAGE3_REF, c.parents), state: "on_ref" as const };
    expect(kinds({ app_commits: [c], ledger: [onRef], shadow: noShadow })).toEqual([]);
  });

  it("#958: a finding key stays on one line even for a path with a line break", () => {
    const c = appCommit({ files: [{ path: "apps/x\ny.ts", status: "added", mode: "100644" }] });
    const [f] = evaluateDailyCheck({
      app_commits: [c],
      ledger: [led(c.sha, STAGE3_REF, c.parents)],
      shadow: noShadow,
    });
    expect(f!.key).toBe(`publisher-daily:path_outside_p:${c.sha}:apps/x?y.ts`);
    expect(f!.path).toBe("apps/x\ny.ts");
  });

  it("a ledger commit on cf/shadow that changes only P (mode 100644) is healthy", () => {
    const c = appCommit({});
    expect(
      kinds({ app_commits: [c], ledger: [led(c.sha, STAGE3_REF, c.parents)], shadow: noShadow }),
    ).toEqual([]);
  });

  it("an App commit missing from the ledger is reported on either ref", () => {
    for (const ref of [DEVELOP, STAGE3_REF]) {
      expect(kinds({ app_commits: [appCommit({ ref })], ledger: [], shadow: noShadow })).toEqual([
        "unledgered_app_commit",
      ]);
    }
  });

  it("a ledger commit on the wrong ref, or with other parents, is reported", () => {
    const c = appCommit({ ref: DEVELOP });
    expect(
      kinds({ app_commits: [c], ledger: [led(c.sha, STAGE3_REF, c.parents)], shadow: noShadow }),
    ).toEqual(["ledger_ref_mismatch"]);
    expect(
      kinds({
        app_commits: [appCommit({})],
        ledger: [led(sha("a"), STAGE3_REF, [sha("2"), sha("1")])],
        shadow: noShadow,
      }),
    ).toEqual(["ledger_parents_mismatch"]);
  });

  it("paths outside P, a non-100644 mode and odd shapes are reported, renames on both sides", () => {
    const c = appCommit({
      parents: [sha("1"), sha("2"), sha("3")],
      files: [
        { path: "apps/web/app/page.tsx", status: "modified", mode: "100644" },
        { path: LINEAGE, status: "modified", mode: "100755" },
        {
          path: `${SERVED_REPO_PREFIX}themes/beta/lineage.json`,
          status: "renamed",
          mode: "100644",
          previous_path: "docs/x.json",
        },
        { path: `${SERVED_REPO_PREFIX}themes/gone/lineage.json`, status: "removed", mode: null },
      ],
    });
    const f = evaluateDailyCheck({
      app_commits: [c],
      ledger: [led(c.sha, STAGE3_REF, c.parents)],
      shadow: noShadow,
    });
    expect(f.map((x) => [x.kind, x.path])).toEqual([
      ["unexpected_commit_shape", null],
      ["path_outside_p", "apps/web/app/page.tsx"],
      ["bad_mode", LINEAGE],
      ["path_outside_p", "docs/x.json"],
    ]);
    // Stable keys (de-dup across days) and Japanese messages for the owner.
    expect(new Set(f.map((x) => x.key)).size).toBe(f.length);
    expect(f[1]!.message).toContain("許可の外のパス");
  });

  it("§8: only a ledger handback commit may write one data/state file of the table", () => {
    const ok = appCommit({
      files: [{ path: HANDBACK_PATHS.collect!, status: "modified", mode: "100644" }],
    });
    expect(
      kinds({
        app_commits: [ok],
        ledger: [led(ok.sha, STAGE3_REF, ok.parents, "handback")],
        shadow: noShadow,
      }),
    ).toEqual([]);
    // Without the handback ledger kind it is a path outside P, with a hint.
    const f = evaluateDailyCheck({
      app_commits: [ok],
      ledger: [led(ok.sha, STAGE3_REF, ok.parents)],
      shadow: noShadow,
    });
    expect(f.map((x) => x.kind)).toEqual(["path_outside_p"]);
    expect(f[0]!.message).toContain("handback");
    for (const files of [
      [
        { path: HANDBACK_PATHS.collect!, status: "modified" as const, mode: "100644" },
        { path: LINEAGE, status: "modified" as const, mode: "100644" },
      ],
      [{ path: HANDBACK_PATHS.collect!, status: "removed" as const, mode: null }],
      [{ path: "data/state/regen-pending.json", status: "modified" as const, mode: "100644" }],
      [{ path: LINEAGE, status: "modified" as const, mode: "100644" }],
    ]) {
      const c = appCommit({ files });
      expect(
        kinds({
          app_commits: [c],
          ledger: [led(c.sha, STAGE3_REF, c.parents, "handback")],
          shadow: noShadow,
        }),
      ).toEqual(["handback_violation"]);
    }
  });

  it("cf/shadow must contain the previous day's tip", () => {
    const base = { app_commits: [], ledger: [] };
    expect(
      kinds({
        ...base,
        shadow: { previous_tip: sha("1"), current_tip: sha("2"), contains_previous: true },
      }),
    ).toEqual([]);
    expect(
      kinds({
        ...base,
        shadow: { previous_tip: sha("1"), current_tip: sha("2"), contains_previous: false },
      }),
    ).toEqual(["shadow_rewritten"]);
    expect(
      kinds({
        ...base,
        shadow: { previous_tip: sha("1"), current_tip: null, contains_previous: null },
      }),
    ).toEqual(["shadow_missing"]);
    expect(
      kinds({
        ...base,
        shadow: { previous_tip: null, current_tip: sha("2"), contains_previous: null },
      }),
    ).toEqual([]);
  });
});

describe("collectDailyCheckInput against a fake GitHub (read token, no writes)", () => {
  let gh: FakeGitHub;
  let reader: GitHubReader;
  let writer: Stage3CommitClient;
  let t: string;
  let c0: string;
  let ledger: Ledger[];

  beforeEach(async () => {
    gh = new FakeGitHub();
    c0 = gh.seedCommit([], {
      "apps/web/app/page.tsx": "page",
      [LINEAGE]: '{"v":0}',
      "data/state/seen_ids.json": "[]",
    });
    t = gh.seedCommit([c0], { [LINEAGE]: '{"v":1}', "apps/api/src/a.ts": "human change" });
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
    ledger = [];
    // Two Publisher commits on cf/shadow, both in the ledger (what PR4 records at prepare_commit).
    for (const [i, content] of ['{"v":2}', '{"v":3}'].entries()) {
      const x = await writer.createCommit({
        kind: "ingest",
        base_tip: t,
        label: "ingest",
        version_id: V(i),
        changes: [{ path: LINEAGE, content }],
      });
      ledger.push(led(x.commit_sha, STAGE3_REF, x.parent_shas));
      expect(await writer.updateRef(x)).toMatchObject({ ok: true });
    }
  });

  // #805: the walk starts at the previous run's tips (develop: c0, before T).
  const run = async (previous: string | null = null) => {
    const before = gh.writes().length;
    const input = await collectDailyCheckInput(reader, {
      previous_tips: { develop: c0, shadow: previous },
      app_bot_login: gh.appLogin,
      ledger,
    });
    expect(gh.writes().length).toBe(before); // the check never writes
    return input;
  };

  it("Publisher commits on cf/shadow: found, diffed against T (not against the shadow line), healthy", async () => {
    const input = await run();
    expect(input.app_commits.map((c) => c.ref)).toEqual([STAGE3_REF, STAGE3_REF]);
    for (const c of input.app_commits) {
      // The human's apps/** change in T is not attributed to the App.
      expect(c.files).toEqual([
        { path: LINEAGE, status: "modified", mode: "100644", previous_path: null },
      ]);
    }
    expect(evaluateDailyCheck(input)).toEqual([]);
  });

  it("stage-3 acceptance: an artificial App commit touching apps/** on cf/shadow is found", async () => {
    const tip = gh.refs.get("heads/cf/shadow")!;
    const bad = gh.seedCommit(
      [tip, t],
      { "apps/web/app/page.tsx": "pwned" },
      { login: gh.appLogin, base: t },
    );
    gh.refs.set("heads/cf/shadow", bad);
    const f = evaluateDailyCheck(await run());
    expect(f.map((x) => [x.kind, x.sha, x.path])).toEqual([
      ["unledgered_app_commit", bad, null],
      ["path_outside_p", bad, "apps/web/app/page.tsx"],
    ]);
  });

  it("an App commit pushed straight to develop is found (develop has no ledger rows in stage 3)", async () => {
    const d = gh.seedCommit([t], { [LINEAGE]: '{"v":9}' }, { login: gh.appLogin });
    gh.refs.set("heads/develop", d);
    const input = await run();
    const onDevelop = input.app_commits.filter((c) => c.ref === DEVELOP);
    expect(onDevelop.map((c) => c.sha)).toEqual([d]);
    expect(evaluateDailyCheck(input).map((x) => x.kind)).toEqual(["unledgered_app_commit"]);
  });

  it("an executable P file written by the App is a bad mode", async () => {
    const tip = gh.refs.get("heads/cf/shadow")!;
    const bad = gh.seedCommit(
      [tip, t],
      { [LINEAGE]: { content: "{}", mode: "100755" } },
      { login: gh.appLogin, base: t },
    );
    gh.refs.set("heads/cf/shadow", bad);
    ledger.push(led(bad, STAGE3_REF, [tip, t]));
    expect(evaluateDailyCheck(await run()).map((x) => [x.kind, x.path])).toEqual([
      ["bad_mode", LINEAGE],
    ]);
  });

  it("a ledger handback commit on develop writing seen_ids.json passes; a second file does not", async () => {
    const hb = gh.seedCommit([t], { [HANDBACK_PATHS.collect!]: "[1]" }, { login: gh.appLogin });
    gh.refs.set("heads/develop", hb);
    ledger.push(led(hb, DEVELOP, [t], "handback"));
    expect(evaluateDailyCheck(await run())).toEqual([]);
    const hb2 = gh.seedCommit(
      [hb],
      { [HANDBACK_PATHS.collect!]: "[2]", "data/state/regen-pending.json": "{}" },
      { login: gh.appLogin },
    );
    gh.refs.set("heads/develop", hb2);
    ledger.push(led(hb2, DEVELOP, [hb], "handback"));
    expect(evaluateDailyCheck(await run()).map((x) => x.kind)).toEqual(["handback_violation"]);
  });

  it("cf/shadow: yesterday's tip kept → ok; force-pushed or deleted → reported", async () => {
    const yesterday = gh.refs.get("heads/cf/shadow")!;
    expect((await run(yesterday)).shadow).toEqual({
      previous_tip: yesterday,
      current_tip: yesterday,
      contains_previous: true,
    });
    // A normal day: one more Publisher commit on top.
    const x = await writer.createCommit({
      kind: "ingest",
      base_tip: t,
      label: "ingest",
      version_id: V(5),
      changes: [{ path: LINEAGE, content: '{"v":4}' }],
    });
    ledger.push(led(x.commit_sha, STAGE3_REF, x.parent_shas));
    await writer.updateRef(x);
    expect(evaluateDailyCheck(await run(yesterday))).toEqual([]);
    // A force-push that drops yesterday's tip (#805: the human commit on
    // cf/shadow's own line is not in the ledger either).
    const rewritten = gh.seedCommit([t], { [LINEAGE]: "{}" });
    gh.refs.set("heads/cf/shadow", rewritten);
    expect(evaluateDailyCheck(await run(yesterday)).map((f) => f.kind)).toEqual([
      "unledgered_shadow_commit",
      "shadow_rewritten",
    ]);
    gh.refs.delete("heads/cf/shadow");
    expect(evaluateDailyCheck(await run(yesterday)).map((f) => f.kind)).toEqual(["shadow_missing"]);
  });

  it("human and GitHub-writer commits are not App commits", async () => {
    const h = gh.seedCommit([t], { "apps/x.ts": "y", "data/state/seen_ids.json": "[9]" });
    gh.refs.set("heads/develop", h);
    const input = await run();
    expect(input.app_commits.some((c) => c.sha === h)).toBe(false);
  });

  it("ledger rows are typed like PR4's LedgerEntry", () => {
    const row: Pick<LedgerEntry, "commit_sha" | "kind" | "ref" | "parent_shas"> = ledger[0]!;
    expect(row.ref).toBe(STAGE3_REF);
  });
});
