// design 57 §5.3・§5.7 (#799): the stage-3 commit client against a fake
// GitHub. The ref is the cf/shadow constant; develop is never written.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isServedRepoPath } from "@paperpilot/core/served-paths";
import { beforeEach, describe, expect, it } from "vitest";
import {
  AllowListError,
  allowListProblems,
  assertStage3Write,
  type FileChange,
  GitHubReader,
  INLINE_CONTENT_MAX_BYTES,
  RefGuardError,
  STAGE3_REF,
  Stage3CommitClient,
} from "../../src/publisher/commit-client.js";
import {
  createInstallationToken,
  GitHubApiError,
  type InstallationToken,
} from "../../src/publisher/github-app.js";
import { CHANNEL_REF, HANDBACK_PATHS } from "../../src/publisher/rules.js";
import { FakeGitHub } from "./fake-github.js";

const REPO = { owner: "owner", repo: "repo" };
const V1 = "v-20261221T010203Z-3f9a1c";
const V2 = "v-20261221T020304Z-abcdef";
const LINEAGE = "data/published/themes/alpha/lineage.json";
const QUALITY = "data/published/themes/_quality.json";

async function token(gh: FakeGitHub, scope: "write" | "read"): Promise<InstallationToken> {
  return createInstallationToken({
    fetch: gh.fetch,
    appJwt: "a.b.c",
    installationId: "7",
    repo: REPO,
    scope,
  });
}

/** develop: C0 → T (human commits); returns T. */
function seedDevelop(gh: FakeGitHub): { c0: string; t: string } {
  const c0 = gh.seedCommit([], {
    "apps/web/app/page.tsx": "page",
    [LINEAGE]: '{"v":0}',
    [QUALITY]: '{"q":0}',
    "data/state/seen_ids.json": "[]",
    "data/published/cvpr-2026/lineage.json": "{}",
  });
  const t = gh.seedCommit([c0], { [LINEAGE]: '{"v":1}' });
  gh.refs.set("heads/develop", t);
  return { c0, t };
}

let gh: FakeGitHub;
let client: Stage3CommitClient;
let c0: string;
let t: string;

beforeEach(async () => {
  gh = new FakeGitHub();
  ({ c0, t } = seedDevelop(gh));
  client = new Stage3CommitClient(gh.fetch, await token(gh, "write"), REPO);
});

const job = (
  changes: FileChange[],
  over: Partial<{ base_tip: string; version_id: string }> = {},
) => ({
  kind: "publish" as const,
  base_tip: over.base_tip ?? t,
  label: "alpha",
  version_id: over.version_id ?? V1,
  changes,
});

describe("§5.3: commit X on top of T, then cf/shadow", () => {
  it("first commit: cf/shadow is created; parents [T^1, T]; tree = T + the served changes", async () => {
    const x = await client.createCommit(
      job([
        { path: LINEAGE, content: '{"v":2}' },
        { path: QUALITY, content: '{"q":2}' },
      ]),
    );
    expect(x.create_ref).toBe(true);
    expect(x.parent_shas).toEqual([c0, t]);
    expect(x.message).toBe(`data(publisher): publish alpha (${V1})`);
    expect(gh.refs.has("heads/cf/shadow")).toBe(false); // §5.1: ledger + manifest come first
    expect(await client.updateRef(x)).toEqual({ ok: true, ref: STAGE3_REF, sha: x.commit_sha });
    expect(gh.refs.get("heads/cf/shadow")).toBe(x.commit_sha);
    expect(gh.fileAt(x.commit_sha, LINEAGE)).toBe('{"v":2}');
    expect(gh.fileAt(x.commit_sha, QUALITY)).toBe('{"q":2}');
    // Everything else is T's tree.
    expect(gh.fileAt(x.commit_sha, "apps/web/app/page.tsx")).toBe("page");
    expect(gh.fileAt(x.commit_sha, "data/state/seen_ids.json")).toBe("[]");
    const flat = gh.flat(gh.commits.get(x.commit_sha)!.tree);
    expect(flat.get(LINEAGE)!.mode).toBe("100644");
    expect(gh.commits.get(x.commit_sha)!.login).toBe(gh.appLogin);
    // tree, commit, ref = 3 content-creating requests (§5.3).
    expect(
      gh
        .writes()
        .filter((r) => r.path.startsWith("/repos/"))
        .map((r) => r.method),
    ).toEqual(["POST", "POST", "POST"]);
  });

  it("next commit: parents [cf/shadow tip, T'], a fast-forward PATCH with force: false", async () => {
    const x1 = await client.createCommit(job([{ path: LINEAGE, content: '{"v":2}' }]));
    await client.updateRef(x1);
    const t2 = gh.seedCommit([t], { "apps/api/src/x.ts": "code" });
    gh.refs.set("heads/develop", t2);
    const x2 = await client.createCommit(
      job([{ path: LINEAGE, content: '{"v":3}' }], { base_tip: t2, version_id: V2 }),
    );
    expect(x2.create_ref).toBe(false);
    expect(x2.parent_shas).toEqual([x1.commit_sha, t2]);
    expect(await client.updateRef(x2)).toMatchObject({ ok: true });
    const patch = gh.writes().find((r) => r.method === "PATCH")!;
    expect(patch.path).toBe("/repos/owner/repo/git/refs/heads/cf/shadow");
    expect(patch.body).toEqual({ sha: x2.commit_sha, force: false });
    expect(gh.isAncestor(x1.commit_sha, x2.commit_sha)).toBe(true);
  });

  it("a ref update that is not a fast-forward is reported (§5.4), not forced", async () => {
    const x0 = await client.createCommit(job([{ path: LINEAGE, content: '{"v":2}' }]));
    await client.updateRef(x0);
    const a = await client.createCommit(
      job([{ path: LINEAGE, content: '{"v":3}' }], { version_id: V2 }),
    );
    const b = await client.createCommit(
      job([{ path: QUALITY, content: '{"q":9}' }], { version_id: V2 }),
    );
    expect(await client.updateRef(a)).toMatchObject({ ok: true });
    expect(await client.updateRef(b)).toEqual({ ok: false, reason: "not_fast_forward" });
    expect(gh.refs.get("heads/cf/shadow")).toBe(a.commit_sha);
    expect(gh.writes().every((r) => (r.body as { force?: unknown })?.force !== true)).toBe(true);
  });

  it("a first commit that raced another creation, and a deleted cf/shadow, are reported", async () => {
    const a = await client.createCommit(job([{ path: LINEAGE, content: '{"v":2}' }]));
    const b = await client.createCommit(
      job([{ path: LINEAGE, content: '{"v":3}' }], { version_id: V2 }),
    );
    expect(await client.updateRef(a)).toMatchObject({ ok: true });
    expect(await client.updateRef(b)).toEqual({ ok: false, reason: "ref_already_exists" });
    const c = await client.createCommit(job([{ path: QUALITY, content: '{"q":1}' }]));
    gh.refs.delete("heads/cf/shadow");
    expect(await client.updateRef(c)).toEqual({ ok: false, reason: "ref_missing" });
  });

  it("large files go as a blob first; deletions use sha: null", async () => {
    const big = `{"pad":"${"x".repeat(INLINE_CONTENT_MAX_BYTES)}"}`;
    const x = await client.createCommit(
      job([
        { path: LINEAGE, content: big },
        { path: QUALITY, content: null },
      ]),
    );
    expect(x.blobs).toBe(1);
    const tree = gh.writes().find((r) => r.path.endsWith("/git/trees"))!.body as {
      base_tree: string;
      tree: Record<string, unknown>[];
    };
    expect(tree.base_tree).toBe(gh.commits.get(t)!.tree);
    // Items are sorted by path (deterministic requests).
    expect(tree.tree).toEqual([
      { path: QUALITY, mode: "100644", type: "blob", sha: null },
      { path: LINEAGE, mode: "100644", type: "blob", sha: expect.stringMatching(/^[0-9a-f]{40}$/) },
    ]);
    expect(gh.fileAt(x.commit_sha, LINEAGE)).toBe(big);
    expect(gh.fileAt(x.commit_sha, QUALITY)).toBeNull();
  });

  it("a GitHub failure mid-way is a retryable error and moves no ref (fail closed)", async () => {
    gh.faults.push({ method: "POST", path: /\/git\/trees$/, status: 502 });
    const err = await client.createCommit(job([{ path: LINEAGE, content: "{}" }])).catch((e) => e);
    expect(err).toBeInstanceOf(GitHubApiError);
    expect((err as GitHubApiError).retryable).toBe(true);
    expect(gh.refs.has("heads/cf/shadow")).toBe(false);
    expect(gh.refs.get("heads/develop")).toBe(t);
  });

  it("a read token cannot build a commit client, and GitHub refuses its writes", async () => {
    const read = await token(gh, "read");
    expect(() => new Stage3CommitClient(gh.fetch, read, REPO)).toThrow(/contents: write/);
    const forged = new Stage3CommitClient(gh.fetch, { ...read, scope: "write" }, REPO);
    const err = await forged.createCommit(job([{ path: LINEAGE, content: "{}" }])).catch((e) => e);
    expect((err as GitHubApiError).status).toBe(403);
  });
});

describe("§5.3 allow-list and §8 hand-back", () => {
  const refused: [string, FileChange[]][] = [
    ["code", [{ path: "apps/web/app/page.tsx", content: "x" }]],
    ["a workflow", [{ path: ".github/workflows/pages.yml", content: "x" }]],
    ["data/state", [{ path: "data/state/seen_ids.json", content: "[]" }]],
    ["data/config", [{ path: "data/config/lineage-quality-policy-v1.json", content: "{}" }]],
    ["conference data", [{ path: "data/published/cvpr-2026/lineage.json", content: "{}" }]],
    ["a nested theme file", [{ path: "data/published/themes/alpha/sub/a.json", content: "{}" }]],
    ["a non-JSON theme file", [{ path: "data/published/themes/alpha/notes.md", content: "x" }]],
    ["dot-dot", [{ path: "data/published/themes/../lineage-quality-v1.json", content: "{}" }]],
    ["an absolute path", [{ path: "/data/published/lineage-quality-v1.json", content: "{}" }]],
    [
      "a duplicate",
      [
        { path: LINEAGE, content: "1" },
        { path: LINEAGE, content: "2" },
      ],
    ],
    ["no change at all", []],
    ["a file over 20 MiB", [{ path: LINEAGE, content: "x".repeat(20 * 1024 * 1024 + 1) }]],
  ];
  for (const [label, changes] of refused) {
    it(`refuses ${label} before any request`, async () => {
      expect(allowListProblems("publish", changes).length).toBeGreaterThan(0);
      const before = gh.requests.length;
      const err = await client.createCommit(job(changes)).catch((e) => e);
      expect(err).toBeInstanceOf(AllowListError);
      expect(gh.requests.length).toBe(before);
    });
  }

  it("accepts theme JSON, feeds and the three aggregates (all of P's shapes), and deletions", () => {
    expect(
      allowListProblems("ingest", [
        { path: LINEAGE, content: "{}" },
        { path: "data/published/themes/alpha/feed.xml", content: "<feed/>" },
        { path: "data/published/themes/themes-manifest.json", content: "{}" },
        { path: QUALITY, content: "{}" },
        { path: "data/published/lineage-quality-v1.json", content: "{}" },
        { path: "data/published/themes/beta/code-links.json", content: null },
      ]),
    ).toEqual([]);
  });

  it("§3.1: the allow-list IS P over every file under data/published and data/config", () => {
    // The filesystem, not `git ls-files`: this file is a data test (G8) and the
    // Container gate restores those two trees without a git checkout (§3.2).
    const root = fileURLToPath(new URL("../../../../", import.meta.url));
    const files: string[] = [];
    const walk = (rel: string) => {
      for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
        const child = `${rel}/${e.name}`;
        if (e.isDirectory()) walk(child);
        else files.push(child);
      }
    };
    walk("data/published");
    walk("data/config");
    files.push("apps/web/app/page.tsx", "data/state/seen_ids.json", ".github/workflows/pages.yml");
    expect(files.length).toBeGreaterThan(100);
    let served = 0;
    for (const path of files) {
      const allowed = allowListProblems("ingest", [{ path, content: "" }]).length === 0;
      expect(allowed, path).toBe(isServedRepoPath(path));
      if (allowed) served += 1;
    }
    expect(served).toBeGreaterThan(10);
  });

  it("hand-back: exactly one file of the §8 table, never a deletion, never a served path", () => {
    for (const p of Object.values(HANDBACK_PATHS)) {
      expect(allowListProblems("handback", [{ path: p, content: "[]" }])).toEqual([]);
    }
    expect(
      allowListProblems("handback", [
        { path: HANDBACK_PATHS.collect!, content: "[]" },
        { path: HANDBACK_PATHS["theme-feeds"]!, content: "[]" },
      ]),
    ).not.toEqual([]);
    expect(
      allowListProblems("handback", [{ path: HANDBACK_PATHS.collect!, content: null }]),
    ).not.toEqual([]);
    expect(allowListProblems("handback", [{ path: LINEAGE, content: "{}" }])).not.toEqual([]);
    expect(
      allowListProblems("handback", [{ path: "data/state/other.json", content: "{}" }]),
    ).not.toEqual([]);
  });
});

describe("§5.7: stage 3 writes only refs/heads/cf/shadow", () => {
  it("the ref is the shadow channel's constant", () => {
    expect(STAGE3_REF).toBe("refs/heads/cf/shadow");
    expect(STAGE3_REF).toBe(CHANNEL_REF.shadow);
    expect(client.ref).toBe(STAGE3_REF);
    // The constructor takes no ref.
    expect(Stage3CommitClient.length).toBe(3);
  });

  it("the write guard refuses every ref path but cf/shadow", () => {
    const base = "/repos/o/r";
    expect(() =>
      assertStage3Write(base, "PATCH", "/repos/o/r/git/refs/heads/cf/shadow", { force: false }),
    ).not.toThrow();
    for (const p of [
      "/repos/o/r/git/refs/heads/develop",
      "/repos/o/r/git/refs/heads/main",
      "/repos/o/r/git/refs/heads/cf/shadow-x",
      "/repos/o/r/git/refs/tags/v1",
      "/repos/o/r/git/refs/heads/cf/shadow/../develop",
    ]) {
      expect(() => assertStage3Write(base, "PATCH", p), p).toThrow(RefGuardError);
      expect(() => assertStage3Write(base, "DELETE", p), p).toThrow(RefGuardError);
    }
  });

  it("the source never names develop's ref outside its read-only constant", () => {
    const src = readFileSync(
      fileURLToPath(new URL("../../src/publisher/commit-client.ts", import.meta.url)),
      "utf-8",
    );
    const code = src.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
    expect(code.match(/refs\/heads\/develop/g)).toEqual(["refs/heads/develop"]);
    expect(code.match(/\bDEVELOP_REF\b/g)).toEqual(["DEVELOP_REF"]);
    expect(code).not.toMatch(/force:\s*true/);
  });

  it("through every scenario, develop is never written (request log and ref)", async () => {
    const x1 = await client.createCommit(job([{ path: LINEAGE, content: '{"v":2}' }]));
    await client.updateRef(x1);
    const x2 = await client.createCommit(
      job([{ path: QUALITY, content: "{}" }], { version_id: V2 }),
    );
    await client.updateRef(x2);
    await client.updateRef(x1).catch(() => undefined); // not a fast-forward
    await client
      .createCommit({
        ...job([{ path: HANDBACK_PATHS.collect!, content: "[1]" }]),
        kind: "handback",
      })
      .then((x) => client.updateRef(x));
    for (const r of gh.writes()) {
      expect(r.path, r.path).not.toMatch(/refs\/heads\/develop|refs\/(?!heads\/cf\/shadow$)/);
      expect(JSON.stringify(r.body ?? null)).not.toContain("refs/heads/develop");
    }
    expect(gh.refs.get("heads/develop")).toBe(t);
  });

  it("the reader has no write method", async () => {
    const reader = new GitHubReader(gh.fetch, await token(gh, "read"), REPO);
    expect(await reader.branchTip("develop")).toBe(t);
    expect(await reader.branchTip("cf/shadow")).toBeNull();
    expect("updateRef" in reader).toBe(false);
    expect("createCommit" in reader).toBe(false);
  });
});
