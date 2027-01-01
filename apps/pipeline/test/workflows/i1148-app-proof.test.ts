/**
 * #1148 (#570; PUB-73): the proof (release/appRelease.ts) that a push holds
 * only the Publisher App's theme data since the last known-good release,
 * against real git repositories and canned GitHub answers: the positives,
 * every refusal, every read error. #1166: documents and api/pipeline tests of
 * anyone may be in between.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  GITHUB_COMMITTER_LOGIN,
  GITHUB_COMMITTER_USER_ID,
  isInertPath,
  MAX_APP_COMMITS,
  PUBLISHER_APP_LOGIN,
  PUBLISHER_APP_USER_ID,
  proveAppRelease,
} from "../../src/release/appRelease.js";

const tmp: string[] = [];
afterAll(() => {
  for (const d of tmp) rmSync(d, { recursive: true, force: true });
});

const REPO = "o/r";
const THEMES = "data/published/themes";
type Json = Record<string, unknown>;

/** A repository, and what GitHub says about its commits and releases. */
class World {
  readonly dir = mkdtempSync(join(tmpdir(), "i1148-"));
  readonly commits = new Map<string, Json>();
  readonly deployments: Json[] = [];
  readonly statuses = new Map<number, Json[]>();
  readonly broken: RegExp[] = [];
  readonly requests: string[] = [];

  constructor() {
    tmp.push(this.dir);
    this.git("init", "-q", "--initial-branch=develop");
    this.git("config", "user.email", "t@example.com");
    this.git("config", "user.name", "t");
    this.git("config", "commit.gpgsign", "false");
    this.write("apps/web/page.tsx", "1\n");
    this.write(`${THEMES}/themes-manifest.json`, "[]\n");
    this.person();
    this.record(this.head());
  }
  git(...args: string[]): string {
    const r = spawnSync("git", args, {
      cwd: this.dir,
      encoding: "utf-8",
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
    });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  }
  head = (): string => this.git("rev-parse", "HEAD");
  write(path: string, text: string): void {
    mkdirSync(dirname(join(this.dir, path)), { recursive: true });
    writeFileSync(join(this.dir, path), text);
  }
  person(over: Json = {}): string {
    this.git("add", "-A");
    this.git("commit", "-q", "--allow-empty", "-m", "data(publisher): publish x");
    const sha = this.head();
    const [, ...parents] = this.git("rev-list", "--parents", "-n", "1", sha).split(" ");
    this.commits.set(sha, {
      sha,
      parents: parents.map((p) => ({ sha: p })),
      author: { login: "someone", id: 1, type: "User" },
      committer: { login: GITHUB_COMMITTER_LOGIN, id: GITHUB_COMMITTER_USER_ID },
      commit: { verification: { verified: true, reason: "valid" } },
      ...over,
    });
    return sha;
  }
  /** A file of a person, committed where HEAD is. */
  human(path: string, text = `${this.head()}\n`): string {
    this.write(path, text);
    return this.person();
  }
  /** A person's branch, merged into develop as a merge commit. */
  mergeOf(work: () => void, options: string[] = []): string {
    this.git("checkout", "-q", "-b", "side");
    work();
    this.git("checkout", "-q", "develop");
    this.git("merge", "-q", "--no-ff", ...options, "-m", "m", "side");
    this.git("branch", "-q", "-D", "side");
    return this.head();
  }
  appCommit(over: Json = {}): string {
    return this.person({
      author: { login: PUBLISHER_APP_LOGIN, id: PUBLISHER_APP_USER_ID, type: "Bot" },
      ...over,
    });
  }
  /** What the Publisher writes: one theme and the list of themes. */
  app(slug: string, over: Json = {}): string {
    this.write(`${THEMES}/${slug}/lineage.json`, `{"s":"${slug}"}\n`);
    this.write(`${THEMES}/themes-manifest.json`, `["${slug}"]\n`);
    return this.appCommit(over);
  }
  /** A release record, as gh-record writes it. */
  record(sha: string, kind: "normal" | "rollback" = "normal", state = "success"): void {
    const id = this.deployments.length + 1;
    const creator = { login: "github-actions[bot]" };
    this.deployments.unshift({
      id,
      sha,
      creator,
      environment: "cloudflare-pages-production",
      production_environment: true,
      payload: {
        source_sha: sha,
        cf_deployment_id: "abc-1",
        request_id: null,
        release_kind: kind,
        artifact_name: kind === "normal" ? `cf-pages-${sha}` : null,
      },
    });
    this.statuses.set(id, [{ state, creator }]);
  }
  private answer(path: string): unknown {
    const status = /^\/deployments\/(\d+)\/statuses/.exec(path);
    if (status) return this.statuses.get(Number(status[1]));
    const commit = /^\/commits\/([0-9a-f]{40})$/.exec(path);
    return commit ? this.commits.get(commit[1] as string) : this.deployments;
  }
  prove(source = this.head()) {
    return proveAppRelease(
      {
        git: (args) => {
          const r = spawnSync("git", args, { cwd: this.dir, encoding: "utf-8" });
          return r.status === 0 ? r.stdout : null;
        },
        token: "t",
        repository: REPO,
        fetchImpl: async (url) => {
          const path = url.replace(`https://api.github.com/repos/${REPO}`, "");
          this.requests.push(path);
          const body = this.answer(path);
          const bad = this.broken.some((re) => re.test(path)) || body === undefined;
          return { status: bad ? 502 : 200, json: async () => body };
        },
      },
      source,
    );
  }
}

let w: World;
let good: string;
beforeEach(() => {
  w = new World();
  good = w.head();
});
const refused = async (why: RegExp) => {
  const p = await w.prove();
  expect(p).toMatchObject({ eligible: false, base: "" });
  expect(p.reason).toMatch(why);
};

describe("only the App's theme data since the last known-good release", () => {
  it("one App commit", async () => {
    w.app("alpha");
    expect(await w.prove()).toMatchObject({ eligible: true, base: good });
  });
  it("two App commits in a row, the first not recorded: both are looked at", async () => {
    const a = w.app("alpha");
    const b = w.app("beta");
    expect(await w.prove()).toMatchObject({ eligible: true, base: good });
    expect(w.requests).toContain(`/commits/${a}`);
    expect(w.requests).toContain(`/commits/${b}`);
  });
  it("two in a row, the first recorded: the base is the first", async () => {
    const a = w.app("alpha");
    w.record(a);
    w.app("beta");
    expect(await w.prove()).toMatchObject({ eligible: true, base: a });
  });
  it("after a code change that was released", async () => {
    w.write("apps/web/page.tsx", "2\n");
    const code = w.person();
    w.record(code);
    w.app("alpha");
    expect(await w.prove()).toMatchObject({ eligible: true, base: code });
  });
});

describe("#1166: documents and api/pipeline tests in between", () => {
  it.each([
    "docs/design/54-fast-publish.md",
    "docs/a/b.png",
    "CHANGELOG.md",
    "apps/api/test/x.test.ts",
    "apps/pipeline/test/workflows/x.test.ts",
  ])("pass: %s, pushed or merged, before or between App commits", async (path) => {
    const pushed = w.human(path);
    w.app("alpha");
    const merged = w.mergeOf(() => w.human(path));
    w.app("beta");
    expect(await w.prove()).toMatchObject({ eligible: true, base: good });
    // Nobody has to vouch for them: GitHub is not asked.
    expect(w.requests).not.toContain(`/commits/${pushed}`);
    expect(w.requests).not.toContain(`/commits/${merged}`);
  });
  it("pass: a file deleted; a branch of many commits is one step", async () => {
    const base = w.human("docs/a.md");
    w.record(base);
    w.git("rm", "-q", "docs/a.md");
    w.person();
    w.mergeOf(() => {
      for (let i = 0; i <= MAX_APP_COMMITS; i += 1) w.human("docs/b.md", `${i}\n`);
    });
    w.app("alpha");
    expect(await w.prove()).toMatchObject({ eligible: true, base });
  });
  it.each([
    "data/config/theme_adjacent_nodes.json",
    "tsconfig.base.json",
    "pnpm-workspace.yaml",
    ".github/workflows/x.yml",
    "apps/web/test/x.test.ts",
    "apps/web/README.md",
    "apps/api/src/x.ts",
    "apps/pipeline/src/release/x.ts",
    "apps/pipeline/testdata/x.json",
    "packages/core/test/x.test.ts",
    "docs.md/x",
    "x/docs/a.md",
    ".hidden.md",
  ])("refused: %s, pushed or merged", async (path) => {
    expect(isInertPath(path)).toBe(false);
    w.human(path);
    w.app("alpha");
    await refused(/not theme data only/);
    w.record(w.head());
    w.mergeOf(() => w.human(path));
    w.app("beta");
    await refused(/not theme data only/);
  });
  it("refused: a symlink or an executable under docs/: new, deleted, changed to", async () => {
    w.write("docs/a.md", "x\n");
    symlinkSync("../apps", join(w.dir, "docs/link"));
    w.person();
    w.app("alpha");
    await refused(/docs\/link/);
    w.record(w.head());
    w.git("rm", "-q", "docs/link");
    w.person();
    w.app("beta");
    await refused(/docs\/link/);
    w.record(w.head());
    chmodSync(join(w.dir, "docs/a.md"), 0o755);
    w.person();
    w.app("gamma");
    await refused(/docs\/a\.md/);
  });
  it("refused: code or theme data that a merge brings beside documents", async () => {
    w.mergeOf(() => {
      w.human("docs/a.md");
      w.human("apps/web/page.tsx", "2\n");
    });
    w.app("alpha");
    await refused(/not theme data only: apps\/web\/page\.tsx/);
    w.record(w.head());
    w.mergeOf(() => w.human(`${THEMES}/hidden/lineage.json`));
    w.app("beta");
    await refused(/a merge that brings theme data/);
  });
  it("refused: the App's own commit, when a merge brings it", async () => {
    w.mergeOf(() => w.app("alpha"));
    await refused(/a merge that brings theme data/);
  });
  it("refused: code that only the merge commit itself holds", async () => {
    w.mergeOf(() => w.human("docs/a.md"), ["--no-commit"]);
    w.human("apps/web/page.tsx", "2\n");
    w.app("alpha");
    await refused(/not theme data only: apps\/web\/page\.tsx/);
  });
  it("refused: a merge that drops what its branch holds; an empty commit", async () => {
    w.mergeOf(() => w.human("apps/web/page.tsx", "2\n"), ["-s", "ours"]);
    w.app("alpha");
    await refused(/changes nothing/);
    w.record(w.head());
    w.person();
    w.app("beta");
    await refused(/changes nothing/);
  });
  it("refused: develop merged into a branch and pushed back, so its line is another one", async () => {
    w.git("checkout", "-q", "-b", "side");
    w.human("docs/a.md");
    w.git("checkout", "-q", "develop");
    w.record(w.human("docs/b.md"));
    w.git("checkout", "-q", "side");
    w.git("merge", "-q", "--no-ff", "-m", "m", "develop");
    w.git("checkout", "-q", "develop");
    w.git("merge", "-q", "--ff-only", "side");
    w.app("alpha");
    await refused(/does not follow/);
  });
  it("refused: theme data and documents in one commit, even the App's", async () => {
    w.write("docs/a.md", "x\n");
    w.app("alpha");
    await refused(/theme data and other files/);
  });
  it("refused: documents alone; someone's theme data after documents", async () => {
    w.human("docs/a.md");
    await refused(/no theme data changed/);
    w.human(`${THEMES}/alpha/lineage.json`);
    await refused(/author is not the Publisher App/);
  });
});

describe("refused: something else is in between", () => {
  it("an unreleased code change before the App commit", async () => {
    w.write("apps/web/page.tsx", "2\n");
    w.person();
    w.app("alpha");
    await refused(/not theme data only: apps\/web\/page\.tsx/);
  });
  it("an unreleased code change that was undone again", async () => {
    w.write("apps/web/page.tsx", "2\n");
    w.person();
    w.write("apps/web/page.tsx", "1\n");
    w.person();
    w.app("alpha");
    await refused(/not theme data only/);
  });
  it("code in an App commit, in the tip or before it", async () => {
    w.write("apps/web/page.tsx", "2\n");
    w.app("alpha");
    await refused(/not theme data only/);
    w.app("beta");
    await refused(/not theme data only/);
  });
  it("someone else's theme data, in the tip or before it", async () => {
    w.app("alpha", { author: { login: "github-actions[bot]", id: 41898282, type: "Bot" } });
    await refused(/author is not the Publisher App/);
    w.app("beta");
    await refused(/author is not the Publisher App/);
  });
  it("a merge, even of the App's data", async () => {
    w.git("checkout", "-q", "-b", "side");
    w.app("alpha");
    w.git("checkout", "-q", "develop");
    w.git("merge", "-q", "--no-ff", "-m", "m", "side");
    await refused(/is a merge/);
  });
  it("a second parent that is already released", async () => {
    const a = w.app("alpha");
    w.record(a);
    w.write(`${THEMES}/beta/lineage.json`, "{}\n");
    w.git("add", "-A");
    const tree = w.git("write-tree");
    w.git("reset", "-q", "--hard", w.git("commit-tree", tree, "-p", a, "-p", good, "-m", "m"));
    await refused(/is a merge/);
  });
  it("another file type, a symlink", async () => {
    w.write(`${THEMES}/alpha/x.html`, "<p>\n");
    w.app("alpha");
    await refused(/not theme data only/);
    w.record(w.head());
    w.git("rm", "-q", `${THEMES}/alpha/x.html`);
    w.record(w.appCommit());
    spawnSync("ln", ["-s", "lineage.json", join(w.dir, `${THEMES}/alpha/y.json`)]);
    w.appCommit();
    await refused(/mode 000000 -> 120000/);
  });
  it("a very long range", async () => {
    for (let i = 0; i < MAX_APP_COMMITS; i += 1) w.app(`t${i}`);
    expect((await w.prove()).eligible).toBe(true);
    w.app("one-more");
    await refused(/more than/);
  });
});

describe("refused: GitHub does not say it is the App's own commit", () => {
  const login = PUBLISHER_APP_LOGIN;
  const id = PUBLISHER_APP_USER_ID;
  it.each<[string, Json, RegExp]>([
    ["no account", { author: null }, /author/],
    ["the name on another account", { author: { login, id: 7, type: "Bot" } }, /author/],
    ["another name on the account", { author: { login: "x[bot]", id, type: "Bot" } }, /author/],
    ["a user, not a bot", { author: { login, id, type: "User" } }, /author/],
    ["committed by a person", { committer: { login: "someone", id: 1 } }, /committer/],
    [
      "committed under GitHub's id by another name",
      { committer: { login: "someone", id: GITHUB_COMMITTER_USER_ID } },
      /committer/,
    ],
    [
      "committed by a look-alike",
      { committer: { login: GITHUB_COMMITTER_LOGIN, id: 1 } },
      /committer/,
    ],
    ["unsigned", { commit: { verification: { verified: false, reason: "valid" } } }, /signature/],
    ["no signature field", { commit: {} }, /signature/],
    ["an odd reason", { commit: { verification: { verified: true, reason: "x" } } }, /signature/],
    ["another commit", { sha: "f".repeat(40) }, /another commit/],
    ["other parents", { parents: [{ sha: "f".repeat(40) }] }, /parents/],
  ])("%s", async (_name, over, why) => {
    w.app("alpha", over);
    await refused(why);
    // The same one level below the tip.
    w.app("beta");
    await refused(why);
  });
});

describe("refused: the last known-good release is in doubt", () => {
  it("after a rollback", async () => {
    w.app("alpha");
    w.record(good, "rollback");
    await refused(/rollback/);
    w.record(good);
    expect((await w.prove()).eligible).toBe(true);
  });
  it("the newest record did not end well", async () => {
    w.app("alpha");
    w.record(w.head(), "normal", "failure");
    await refused(/newest release record/);
  });
  it("a rerun of a released commit, or of an older one", async () => {
    const a = w.app("alpha");
    w.record(a);
    await refused(/nothing is newer/);
    w.record(w.app("beta"));
    w.git("checkout", "-q", a);
    await refused(/nothing is newer/);
  });
  it("it is not below the commit, or unknown to git", async () => {
    w.git("checkout", "-q", "-b", "side");
    w.write("apps/web/page.tsx", "3\n");
    w.record(w.person());
    w.git("checkout", "-q", "develop");
    w.app("alpha");
    await refused(/does not follow/);
    w.record("e".repeat(40));
    await refused(/git can not list/);
  });
  it("there is none; a forged one does not count", async () => {
    w.app("alpha");
    w.record(w.head());
    (w.deployments[0] as Json).creator = { login: "someone" };
    expect(await w.prove()).toMatchObject({ eligible: true, base: good });
    w.deployments.length = 0;
    await refused(/no known-good/);
  });
  it.each([
    ["the release records", /^\/deployments\?/],
    ["a record's status", /\/statuses/],
    ["a commit", /^\/commits/],
  ])("a read error is a refusal, not a crash: %s", async (_name, path) => {
    w.app("alpha");
    w.broken.push(path);
    await refused(/./);
  });
  it("another checkout, odd input", async () => {
    const a = w.app("alpha");
    w.app("beta");
    const reason = /the checkout is another commit/;
    expect(await w.prove(a)).toMatchObject({
      eligible: false,
      reason: expect.stringMatching(reason),
    });
    expect(await w.prove("develop; true")).toMatchObject({ eligible: false, reason: "odd input" });
  });
});
