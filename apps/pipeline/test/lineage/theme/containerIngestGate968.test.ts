/**
 * #968 (design 57 §12 PR8e-3c): the Container gate's INGEST form.
 *
 *  - the wrapper's env request (`ingestGateRequest`): the ingest mode with
 *    40-hex tip / tree / cursor / cursor tree, or `invalid` (never a theme
 *    build);
 *  - `runContainerIngestGate`: the cursor's and T's tarballs, both trees
 *    checked (#884), one repository, a tree chain, the egress lock before any
 *    gate command, `release/gate` in the ingest form with base = cursor;
 *    the verdict is reported for the real commits;
 *  - PARITY: the chain's verdict equals the verdict on the real history
 *    (same gates, failures, files, tree, removed), except `removed_by`,
 *    which a tarball cannot know (blanked);
 *  - the wrapper's ingest run (`runIngest`): no theme CLI, the release, then
 *    `gate.json`, then the summary; exit 0 with a verdict, 2 without.
 */
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getRepoRoot } from "@paperpilot/core";
import { SERVED_REPO_PREFIX } from "@paperpilot/core/served-paths";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  commitTreeChain,
  type IngestGateRequest,
  ingestGateRequest,
  RUN_GATE_CURSOR_ENV,
  RUN_GATE_CURSOR_TREE_ENV,
  RUN_GATE_MODE_ENV,
  RUN_GATE_TIP_ENV,
  RUN_GATE_TREE_ENV,
  reportIngestVerdict,
  runContainerIngestGate,
  tarballUrl,
} from "../../../src/lineage/theme/containerGate.js";
import { childEnv, runIngest } from "../../../src/lineage/theme/containerRunCli.js";
import { type GateVerdict, runGate } from "../../../src/release/gate/gate.js";
import type { Command, SpawnFn } from "../../../src/release/promoteHooks.js";

vi.setConfig({ testTimeout: 90_000 });

const REAL = getRepoRoot();
// Paths built from the core prefix: the assertions compare two runs on the same
// copied data, so this file stays out of the data-only test selection (G8).
const THEMES = `${SERVED_REPO_PREFIX}themes`;
const UNAUDITED = "chain-of-thought-prompting";
const AUDITED = "flash-attention";
const QUALITY = `${SERVED_REPO_PREFIX}lineage-quality-v1.json`;
const AGGREGATES = [`${THEMES}/themes-manifest.json`, `${THEMES}/_quality.json`, QUALITY];
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);
const SHA_D = "d".repeat(40);

let dir: string;
let repo: string;
const g = (...args: string[]): string => {
  const r = spawnSync("git", args, { cwd: repo, env: GIT_ENV, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const put = (rel: string, data: string | Buffer) => {
  mkdirSync(dirname(join(repo, rel)), { recursive: true });
  writeFileSync(join(repo, rel), data);
};
const lineage = (slug: string) => `${THEMES}/${slug}/lineage.json`;
const feed = (slug: string) => `${THEMES}/${slug}/feed.xml`;

/** The cursor C: data/config, two themes with their feeds and the aggregates (like the real tree). */
function makeCursor(): string {
  mkdirSync(repo, { recursive: true });
  g("init", "-q", "--initial-branch=develop");
  cpSync(join(REAL, "data", "config"), join(repo, "data", "config"), { recursive: true });
  for (const rel of [lineage(UNAUDITED), lineage(AUDITED), feed(UNAUDITED), ...AGGREGATES]) {
    put(rel, readFileSync(join(REAL, rel)));
  }
  // G4(b) binds every audited theme of the fixture: keep only the one copied.
  const fx = "data/config/lineage-audit-fixtures-v1.json";
  const doc = JSON.parse(readFileSync(join(repo, fx), "utf-8"));
  doc.collections = doc.collections.filter(
    (c: { collection_id: string }) =>
      !c.collection_id.startsWith("theme:") || c.collection_id === `theme:${AUDITED}`,
  );
  writeFileSync(join(repo, fx), `${JSON.stringify(doc, null, 2)}\n`);
  put("package.json", '{"name":"x","private":true}\n');
  g("add", "-A");
  g("commit", "-qm", "C");
  return g("rev-parse", "HEAD");
}

function commitAll(message: string): string {
  g("add", "-A");
  g("commit", "-qm", message);
  return g("rev-parse", "HEAD");
}

const treeOf = (sha: string) => g("rev-parse", `${sha}^{tree}`);

function tarballOf(sha: string): Buffer {
  const r = spawnSync(
    "git",
    ["archive", "--format=tar.gz", `--prefix=automatic-paper-search-${sha}/`, sha],
    { cwd: repo, env: GIT_ENV, maxBuffer: 256 * 1024 * 1024 },
  );
  if (r.status !== 0) throw new Error("git archive failed");
  return r.stdout;
}

/** codeload stand-in: each commit's tarball by its URL; anything else 404. */
function codeload(shas: readonly string[], status: Record<string, number> = {}) {
  const bodies = new Map(shas.map((s) => [tarballUrl(s), tarballOf(s)]));
  const urls: string[] = [];
  const f = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    urls.push(u);
    expect(init?.redirect).toBe("manual");
    const sha = u.slice(-40);
    const body = bodies.get(u);
    const st = status[sha] ?? (body === undefined ? 404 : 200);
    return new Response(st === 200 ? new Uint8Array(body!) : null, { status: st });
  }) as typeof fetch & { urls: string[] };
  f.urls = urls;
  return f;
}

function scripted(log: string[], answer: (cmd: Command) => number = () => 0): SpawnFn {
  return (cmd) => {
    log.push(cmd.join(" "));
    return { exitCode: answer(cmd) };
  };
}

const request = (tip: string, cursor: string): IngestGateRequest => ({
  tip,
  tree: treeOf(tip),
  cursor,
  cursorTree: treeOf(cursor),
});

/** The gate on the REAL history (what a checkout of develop would give). */
async function onRealHistory(tip: string, cursor: string): Promise<GateVerdict> {
  return runGate({
    repo,
    tip,
    base: cursor,
    cursor,
    mode: "ingest",
    spawn: scripted([]),
    workDir: dir,
    log: () => {},
  });
}

const withoutRemovedBy = (v: GateVerdict | null) => {
  if (v === null) return null;
  const { removed_by: _ignored, ...rest } = v;
  return rest;
};

async function inContainer(tip: string, cursor: string, over: Record<string, unknown> = {}) {
  const work = join(dir, `w-${Math.random().toString(16).slice(2)}`);
  mkdirSync(work);
  const r = await runContainerIngestGate({
    request: request(tip, cursor),
    appRoot: REAL,
    workParent: work,
    fetchImpl: codeload([tip, cursor]),
    lockEgress: null,
    spawn: scripted([]),
    log: () => {},
    ...over,
  });
  // the temporary directories are gone
  expect(spawnSync("ls", [work], { encoding: "utf-8" }).stdout.trim()).toBe("");
  return r;
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "container-ingest-")));
  repo = join(dir, "repo");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("#968: the wrapper's ingest request", () => {
  it("is the ingest mode with four 40-hex ids, or invalid; never seen by a child", () => {
    const env = {
      [RUN_GATE_MODE_ENV]: "ingest",
      [RUN_GATE_TIP_ENV]: SHA_A,
      [RUN_GATE_TREE_ENV]: SHA_B,
      [RUN_GATE_CURSOR_ENV]: SHA_C,
      [RUN_GATE_CURSOR_TREE_ENV]: SHA_D,
    };
    expect(ingestGateRequest(env)).toEqual({
      tip: SHA_A,
      tree: SHA_B,
      cursor: SHA_C,
      cursorTree: SHA_D,
    });
    expect(ingestGateRequest({ [RUN_GATE_TIP_ENV]: SHA_A, [RUN_GATE_TREE_ENV]: SHA_B })).toBeNull();
    for (const bad of [
      { ...env, [RUN_GATE_MODE_ENV]: "publish" },
      { ...env, [RUN_GATE_CURSOR_ENV]: undefined },
      { ...env, [RUN_GATE_CURSOR_TREE_ENV]: "x" },
      { ...env, [RUN_GATE_TIP_ENV]: undefined },
      // cursor == T needs T's tree
      { ...env, [RUN_GATE_CURSOR_ENV]: SHA_A },
    ]) {
      expect(ingestGateRequest(bad), JSON.stringify(bad)).toBe("invalid");
    }
    expect(childEnv({ ...env, PATH: "/bin" }, null)).toEqual({ PATH: "/bin" });
  });
});

describe("#968: runContainerIngestGate", () => {
  it("fetches the cursor then T, locks the egress before any gate command, and reports the real commits", async () => {
    const cursor = makeCursor();
    writeFileSync(join(repo, feed(UNAUDITED)), "<feed>weekly</feed>\n");
    const tip = commitAll("chore(theme-feeds): weekly");
    const order: string[] = [];
    const fetchImpl = codeload([tip, cursor]);
    const r = await inContainer(tip, cursor, {
      fetchImpl: (async (...a: Parameters<typeof fetch>) => {
        order.push(`fetch ${String(a[0]).slice(-40) === tip ? "T" : "C"}`);
        return fetchImpl(...a);
      }) as typeof fetch,
      lockEgress: async () => {
        order.push("lock");
        return true;
      },
      spawn: ((cmd, opts) => {
        order.push("command");
        return scripted([])(cmd, opts);
      }) as SpawnFn,
    });
    expect(r.verdict?.failures).toEqual([]);
    expect(r.verdict).toMatchObject({
      mode: "ingest",
      verdict: "pass",
      tip,
      base: cursor,
      cursor,
      changed: false,
      removed: [],
      removed_by: [],
    });
    expect(order.slice(0, 3)).toEqual(["fetch C", "fetch T", "lock"]);
    expect(order.slice(3).every((o) => o === "command")).toBe(true);
    expect(order.length).toBeGreaterThan(3);
    expect(r.summary).toMatchObject({
      mode: "ingest",
      verdict: "pass",
      reason: null,
      changed: false,
      tree: r.verdict?.tree,
      files_sha256: r.verdict?.files_sha256,
      overlap: false,
      retried: false,
      wait_ms: null,
    });
    // both tarballs are counted
    expect(r.summary.tarball_bytes).toBe(tarballOf(tip).length + tarballOf(cursor).length);
    // the gated tree is T's own tree (changed: false), and its release is T's served bytes
    expect(r.verdict?.tree).toBe(treeOf(tip));
    expect(r.release?.draft).toMatchObject({ tip, tree: treeOf(tip), removed: [] });
    expect(Object.keys(r.release?.draft.files ?? {})).toContain(feed(UNAUDITED));
  });

  it("cursor == T: one tarball, base = cursor = tip = T", async () => {
    const tip = makeCursor();
    const fetchImpl = codeload([tip]);
    const r = await inContainer(tip, tip, { fetchImpl });
    expect(fetchImpl.urls).toEqual([tarballUrl(tip)]);
    expect(r.verdict).toMatchObject({
      verdict: "pass",
      tip,
      base: tip,
      cursor: tip,
      changed: false,
    });
  });

  it("another tree for the cursor or T, a failed fetch, an unlocked egress: no verdict, no gate command", async () => {
    const cursor = makeCursor();
    writeFileSync(join(repo, feed(UNAUDITED)), "<feed>weekly</feed>\n");
    const tip = commitAll("feeds");
    const log: string[] = [];
    for (const [over, reason] of [
      [{ request: { ...request(tip, cursor), cursorTree: SHA_D } }, "tree_mismatch"],
      [{ request: { ...request(tip, cursor), tree: SHA_D } }, "tree_mismatch"],
      [{ fetchImpl: codeload([tip, cursor], { [tip]: 403 }) }, "fetch_failed"],
      [{ lockEgress: async () => false }, "egress_lock_failed"],
      [
        {
          lockEgress: async () => {
            throw new Error("no answer");
          },
        },
        "egress_lock_failed",
      ],
    ] as const) {
      const r = await inContainer(tip, cursor, { ...over, spawn: scripted(log) });
      expect(r, reason).toMatchObject({
        verdict: null,
        release: null,
        summary: { verdict: "error", mode: "ingest", reason },
      });
    }
    expect(log).toEqual([]);
  });
});

describe("#968 PARITY: the tree chain's verdict = the verdict on the real history", () => {
  it("theme-feeds commits on top of the cursor (pass, nothing to commit)", async () => {
    const cursor = makeCursor();
    writeFileSync(join(repo, feed(UNAUDITED)), "<feed>one</feed>\n");
    commitAll("feeds 1");
    writeFileSync(join(repo, feed(UNAUDITED)), "<feed>two</feed>\n");
    const tip = commitAll("feeds 2");
    const real = await onRealHistory(tip, cursor);
    const chain = await inContainer(tip, cursor);
    expect(real.verdict).toBe("pass");
    expect(withoutRemovedBy(chain.verdict)).toEqual(withoutRemovedBy(real));
  });

  it("a human PR that deleted a served file: removed is the same; removed_by is blanked (no history)", async () => {
    const cursor = makeCursor();
    g("rm", "-q", feed(UNAUDITED));
    const deleted = commitAll("human PR: drop a feed");
    writeFileSync(join(repo, feed(AUDITED)), "<feed>weekly</feed>\n");
    const tip = commitAll("feeds");
    const real = await onRealHistory(tip, cursor);
    const chain = await inContainer(tip, cursor);
    expect(withoutRemovedBy(chain.verdict)).toEqual(withoutRemovedBy(real));
    expect(real.failures).toEqual([]);
    expect(real.verdict).toBe("pass");
    expect(real.removed).toEqual([feed(UNAUDITED)]);
    expect(real.removed_by?.[0]?.commit?.sha).toBe(deleted);
    expect(chain.verdict?.removed_by).toEqual([
      { path: feed(UNAUDITED), commit: null, landed: null, app: false },
    ]);
  });

  it("an audited theme's lineage changed without a re-audit: the same unattributed failure (I6)", async () => {
    const cursor = makeCursor();
    const bytes = `${JSON.stringify(JSON.parse(readFileSync(join(repo, lineage(AUDITED)), "utf-8")), null, 1)}\n`;
    writeFileSync(join(repo, lineage(AUDITED)), bytes);
    const tip = commitAll("audited change");
    const real = await onRealHistory(tip, cursor);
    const chain = await inContainer(tip, cursor);
    expect(real.verdict).toBe("fail");
    expect(real.failures.every((f) => f.slug === null)).toBe(true);
    expect(withoutRemovedBy(chain.verdict)).toEqual(withoutRemovedBy(real));
    expect(chain.summary).toMatchObject({ verdict: "fail", mode: "ingest", attributed: 0 });
    expect(chain.release).toBeNull();
  });

  it("an unaudited theme that the publish guard would block: the same attributed failure (G3)", async () => {
    const cursor = makeCursor();
    const d = JSON.parse(readFileSync(join(repo, lineage(UNAUDITED)), "utf-8"));
    d.edges = [];
    writeFileSync(join(repo, lineage(UNAUDITED)), JSON.stringify(d));
    const tip = commitAll("data(themes): regen");
    const real = await onRealHistory(tip, cursor);
    const chain = await inContainer(tip, cursor);
    expect(real.failures.map((f) => [f.slug, f.gate])).toEqual([[UNAUDITED, "G3"]]);
    expect(withoutRemovedBy(chain.verdict)).toEqual(withoutRemovedBy(real));
  });

  it("commitTreeChain is deterministic and linear (cursor → T); a one-tree chain is one commit", () => {
    const cursor = makeCursor();
    writeFileSync(join(repo, feed(UNAUDITED)), "<feed>x</feed>\n");
    const tip = commitAll("x");
    const trees = [treeOf(cursor), treeOf(tip)];
    const a = commitTreeChain(repo, trees, ["cursor", "tip"]);
    const b = commitTreeChain(repo, trees, ["cursor", "tip"]);
    expect(a).toEqual(b);
    expect(g("rev-parse", `${a[1]}^`)).toBe(a[0]);
    expect(g("rev-parse", `${a[1]}^{tree}`)).toBe(treeOf(tip));
    expect(
      spawnSync("git", ["rev-parse", "-q", "--verify", `${a[0]}^`], { cwd: repo }).status,
    ).not.toBe(0);
    expect(commitTreeChain(repo, [treeOf(tip)], ["tip"])).toHaveLength(1);
    expect(() => commitTreeChain(repo, [], [])).toThrow();
    // a verdict reported for the real commits keeps everything but the commits
    const v = {
      removed_by: [{ path: "p", commit: null, landed: null, app: true }],
    } as unknown as GateVerdict;
    expect(reportIngestVerdict(v, { tip: SHA_A, cursor: SHA_C })).toMatchObject({
      tip: SHA_A,
      base: SHA_C,
      cursor: SHA_C,
      removed_by: [{ path: "p", commit: null, landed: null, app: false }],
    });
  });
});

describe("#968: the wrapper's ingest run (no theme CLI)", () => {
  const RESULT = "http://run-result.paperpilot.internal/v1/summary";
  const recorder = () => {
    const calls: Array<{ method: string; path: string; body: string }> = [];
    const f = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = new URL(String(url));
      const body =
        init?.body === undefined
          ? ""
          : typeof init.body === "string"
            ? init.body
            : new TextDecoder().decode(init.body as Uint8Array);
      calls.push({ method: init?.method ?? "GET", path: u.pathname, body });
      return new Response(null, { status: u.pathname === "/v1/summary" ? 204 : 201 });
    }) as typeof fetch;
    return { calls, f };
  };

  it("pass: release objects, the draft, gate.json, then the summary (gate_verdict only); exit 0", async () => {
    const { calls, f } = recorder();
    const lines: string[] = [];
    const verdict = { schema: "x", mode: "ingest", verdict: "pass" } as unknown as GateVerdict;
    const summary = {
      verdict: "pass",
      mode: "ingest",
      failures: 0,
    } as unknown as Awaited<ReturnType<typeof runContainerIngestGate>>["summary"];
    let asked: IngestGateRequest | null = null;
    const code = await runIngest(
      { tip: SHA_A, tree: SHA_B, cursor: SHA_C, cursorTree: SHA_D },
      {
        url: RESULT,
        workParent: dir,
        fetchImpl: f,
        write: (l) => lines.push(l),
        gate: async (opts) => {
          asked = opts.request;
          expect(opts.lockEgress).not.toBeNull();
          return {
            verdict,
            summary,
            release: {
              objects: [{ sha256: "e".repeat(64), bytes: Buffer.from("x") }],
              draft: { schema: "pipeline-release-draft-v1" } as never,
            },
          };
        },
      },
    );
    expect(code).toBe(0);
    expect(asked).toEqual({ tip: SHA_A, tree: SHA_B, cursor: SHA_C, cursorTree: SHA_D });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `PUT /v1/release/object/${"e".repeat(64)}`,
      "PUT /v1/release/draft",
      "PUT /v1/output/gate.json",
      "POST /v1/summary",
    ]);
    const posted = JSON.parse(calls.at(-1)!.body);
    expect(posted).toMatchObject({
      schema: "pipeline-run-summary-v1",
      exitCode: 0,
      status: null,
      nodes: null,
      edges: null,
      gate: null,
      gate_verdict: summary,
    });
    expect(lines.some((l) => l.startsWith("PAPERPILOT_RUN_GATE "))).toBe(true);
  });

  it("invalid request: no gate, exit 2, the summary says usage; no gate.json", async () => {
    const { calls, f } = recorder();
    let called = false;
    const code = await runIngest("invalid", {
      url: RESULT,
      workParent: dir,
      fetchImpl: f,
      write: () => {},
      gate: async () => {
        called = true;
        throw new Error("never");
      },
    });
    expect(code).toBe(2);
    expect(called).toBe(false);
    expect(calls.map((c) => c.path)).toEqual(["/v1/summary"]);
    expect(JSON.parse(calls[0]!.body).gate_verdict).toMatchObject({
      verdict: "error",
      mode: "ingest",
      reason: "usage",
    });
  });
});
