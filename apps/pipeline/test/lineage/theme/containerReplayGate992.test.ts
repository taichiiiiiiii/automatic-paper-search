/**
 * #992 (design 57 §5.6, D-57-24): the Container gate's REPLAY form — GitHub's
 * promote commit P gated again on T = P^.
 *
 *  - the wrapper's env request (`replayGateRequest`): the replay mode with
 *    40-hex tip / tree / promoted / promoted tree, P ≠ T, or `invalid`
 *    (never a theme build); an ingest request ignores it;
 *  - `classifyReplayDiff`: only added / modified 100644 theme files and the
 *    three aggregates; at least one theme file (else `not_a_promote`);
 *  - `runContainerReplayGate`: T's then P's tarball (both trees checked), the
 *    candidate = P's bytes of P^..P's theme files (never an aggregate), the
 *    event time = P's quality-table as_of, the egress lock before any gate
 *    command, the publish form on T (the verdict reported for T);
 *  - the wrapper's replay run (`runReplay`): no theme CLI, the release, then
 *    `gate.json`, then the summary; exit 0 with a verdict, 2 without.
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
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
  classifyReplayDiff,
  ingestGateRequest,
  type ReplayGateRequest,
  RUN_GATE_MODE_ENV,
  RUN_GATE_PROMOTED_ENV,
  RUN_GATE_PROMOTED_TREE_ENV,
  RUN_GATE_TIP_ENV,
  RUN_GATE_TREE_ENV,
  replayEventTime,
  replayGateRequest,
  runContainerReplayGate,
  tarballUrl,
} from "../../../src/lineage/theme/containerGate.js";
import { childEnv, runReplay } from "../../../src/lineage/theme/containerRunCli.js";
import type { GateVerdict } from "../../../src/release/gate/gate.js";
import type { Command, SpawnFn } from "../../../src/release/promoteHooks.js";

vi.setConfig({ testTimeout: 90_000 });

const REAL = getRepoRoot();
// Paths built from the core prefix: the assertions compare runs on copied
// data, so this file stays out of the data-only test selection (G8).
const THEMES = `${SERVED_REPO_PREFIX}themes`;
const UNAUDITED = "chain-of-thought-prompting";
const AUDITED = "flash-attention";
const QUALITY = `${SERVED_REPO_PREFIX}lineage-quality-v1.json`;
const THEME_QUALITY = `${THEMES}/_quality.json`;
const AGGREGATES = [`${THEMES}/themes-manifest.json`, THEME_QUALITY, QUALITY];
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

/** T: data/config, two themes with their feeds and the aggregates (like the real tree). */
function makeBase(): string {
  mkdirSync(repo, { recursive: true });
  g("init", "-q", "--initial-branch=develop");
  cpSync(join(REAL, "data", "config"), join(repo, "data", "config"), { recursive: true });
  for (const rel of [lineage(UNAUDITED), lineage(AUDITED), feed(UNAUDITED), ...AGGREGATES]) {
    put(rel, readFileSync(join(REAL, rel)));
  }
  const fx = "data/config/lineage-audit-fixtures-v1.json";
  const doc = JSON.parse(readFileSync(join(repo, fx), "utf-8"));
  doc.collections = doc.collections.filter(
    (c: { collection_id: string }) =>
      !c.collection_id.startsWith("theme:") || c.collection_id === `theme:${AUDITED}`,
  );
  writeFileSync(join(repo, fx), `${JSON.stringify(doc, null, 2)}\n`);
  put("package.json", '{"name":"x","private":true}\n');
  return commitAll("T");
}

function commitAll(message: string): string {
  g("add", "-A");
  g("commit", "-qm", message);
  return g("rev-parse", "HEAD");
}

const treeOf = (sha: string) => g("rev-parse", `${sha}^{tree}`);
const asOfAt = (sha: string) => JSON.parse(g("show", `${sha}:${QUALITY}`)).as_of as string;

function tarballOf(sha: string): Buffer {
  const r = spawnSync(
    "git",
    ["archive", "--format=tar.gz", `--prefix=automatic-paper-search-${sha}/`, sha],
    { cwd: repo, env: GIT_ENV, maxBuffer: 256 * 1024 * 1024 },
  );
  if (r.status !== 0) throw new Error("git archive failed");
  return r.stdout;
}

function codeload(shas: readonly string[], status: Record<string, number> = {}) {
  const bodies = new Map(shas.map((s) => [tarballUrl(s), tarballOf(s)]));
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    expect(init?.redirect).toBe("manual");
    const sha = u.slice(-40);
    const body = bodies.get(u);
    const st = status[sha] ?? (body === undefined ? 404 : 200);
    return new Response(st === 200 ? new Uint8Array(body!) : null, { status: st });
  }) as typeof fetch;
}

function scripted(log: string[]): SpawnFn {
  return (cmd: Command) => {
    log.push(cmd.join(" "));
    return { exitCode: 0 };
  };
}

const request = (tip: string, promoted: string): ReplayGateRequest => ({
  tip,
  tree: treeOf(tip),
  promoted,
  promotedTree: treeOf(promoted),
});

async function inContainer(tip: string, promoted: string, over: Record<string, unknown> = {}) {
  const work = join(dir, `w-${Math.random().toString(16).slice(2)}`);
  mkdirSync(work);
  const r = await runContainerReplayGate({
    request: request(tip, promoted),
    appRoot: REAL,
    workParent: work,
    fetchImpl: codeload([tip, promoted]),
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
  dir = realpathSync(mkdtempSync(join(tmpdir(), "container-replay-")));
  repo = join(dir, "repo");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("#992: the wrapper's replay request", () => {
  it("is the replay mode with four 40-hex ids and P ≠ T, or invalid; never an ingest run; never seen by a child", () => {
    const env = {
      [RUN_GATE_MODE_ENV]: "replay",
      [RUN_GATE_TIP_ENV]: SHA_A,
      [RUN_GATE_TREE_ENV]: SHA_B,
      [RUN_GATE_PROMOTED_ENV]: SHA_C,
      [RUN_GATE_PROMOTED_TREE_ENV]: SHA_D,
    };
    expect(replayGateRequest(env)).toEqual({
      tip: SHA_A,
      tree: SHA_B,
      promoted: SHA_C,
      promotedTree: SHA_D,
    });
    expect(ingestGateRequest(env)).toBeNull();
    expect(replayGateRequest({ [RUN_GATE_TIP_ENV]: SHA_A, [RUN_GATE_TREE_ENV]: SHA_B })).toBeNull();
    expect(replayGateRequest({ ...env, [RUN_GATE_MODE_ENV]: "ingest" })).toBeNull();
    for (const bad of [
      { ...env, [RUN_GATE_PROMOTED_ENV]: undefined },
      { ...env, [RUN_GATE_PROMOTED_TREE_ENV]: "x" },
      { ...env, [RUN_GATE_TIP_ENV]: undefined },
      { ...env, [RUN_GATE_PROMOTED_ENV]: SHA_A },
      { ...env, [RUN_GATE_PROMOTED_TREE_ENV]: SHA_B },
    ]) {
      expect(replayGateRequest(bad), JSON.stringify(bad)).toBe("invalid");
    }
    // an unknown mode is never a build (the ingest parser refuses it)
    expect(ingestGateRequest({ ...env, [RUN_GATE_MODE_ENV]: "Replay" })).toBe("invalid");
    expect(childEnv({ ...env, PATH: "/bin" }, null)).toEqual({ PATH: "/bin" });
  });
});

describe("#992: the smoke's differing served paths", () => {
  it("lists paths whose sha differs or that exist on one side only, sorted", async () => {
    const { differingServedPaths } = await import(
      "../../../src/lineage/theme/containerGateSmokeCli.js"
    );
    const p = new Map([
      ["data/published/themes/a/lineage.json", "1"],
      ["data/published/themes/b/lineage.json", "2"],
      ["data/published/themes/only-p.json", "3"],
    ]);
    expect(
      differingServedPaths(p, {
        "data/published/themes/a/lineage.json": "1",
        "data/published/themes/b/lineage.json": "X",
        "data/published/themes/only-gated.json": "4",
      }),
    ).toEqual([
      "data/published/themes/b/lineage.json",
      "data/published/themes/only-gated.json",
      "data/published/themes/only-p.json",
    ]);
  });
});

describe("#992: classifyReplayDiff", () => {
  const e = (path: string, status = "M", mode = "100644", oldMode = "100644") => ({
    status,
    path,
    mode,
    oldMode,
  });
  it("theme files and the aggregates; the allow-list is the changed theme dirs", () => {
    expect(
      classifyReplayDiff([
        e(lineage(UNAUDITED)),
        e(feed(UNAUDITED), "A"),
        e(THEME_QUALITY),
        e(QUALITY),
        e(`${THEMES}/themes-manifest.json`),
        e(`${THEMES}/zeta/lineage.json`, "A"),
      ]),
    ).toEqual({
      themeFiles: [feed(UNAUDITED), lineage(UNAUDITED), `${THEMES}/zeta/lineage.json`].sort(),
      aggregates: [`${THEMES}/themes-manifest.json`, THEME_QUALITY, QUALITY].sort(),
      allowed: [`${THEMES}/${UNAUDITED}`, `${THEMES}/zeta`],
    });
  });
  it("refuses a deletion, a type change, another mode, a path outside the theme dirs, no theme file", () => {
    for (const entries of [
      [e(lineage(UNAUDITED), "D", "000000")],
      [e(lineage(UNAUDITED), "T")],
      [e(lineage(UNAUDITED), "M", "100755")],
      [e(lineage(UNAUDITED), "M", "100644", "100755")], // 100755 → 100644 is not a promote
      [e(lineage(UNAUDITED)), e("apps/web/app/page.tsx")],
      [e(lineage(UNAUDITED)), e(`${THEMES}/${UNAUDITED}/notes.md`)],
      [e(lineage(UNAUDITED)), e(`${SERVED_REPO_PREFIX}aaai-2026/lineage.json`)],
      [e(QUALITY)],
      [],
    ]) {
      expect(() => classifyReplayDiff(entries), JSON.stringify(entries)).toThrow(
        expect.objectContaining({ reason: "not_a_promote" }),
      );
    }
  });
  it("the event time is P's quality as_of, whole seconds UTC (else not_a_promote)", () => {
    expect(replayEventTime(Buffer.from('{"as_of":"2026-12-09T20:56:28Z"}'))).toBe(
      "2026-12-09T20:56:28Z",
    );
    for (const b of [null, "{}", '{"as_of":"2026-12-09T20:56:28.5Z"}', "not json"]) {
      expect(() => replayEventTime(b === null ? null : Buffer.from(b))).toThrow(
        expect.objectContaining({ reason: "not_a_promote" }),
      );
    }
  });
});

describe("#992: runContainerReplayGate", () => {
  it("fetches T then P, locks the egress before any gate command, gates P's theme bytes on T", async () => {
    const T = makeBase();
    writeFileSync(join(repo, feed(UNAUDITED)), "<feed>promoted</feed>\n");
    const P = commitAll('data(themes): on-demand generation of "X"');
    const order: string[] = [];
    const log: string[] = [];
    const fetchImpl = codeload([T, P]);
    const r = await inContainer(T, P, {
      fetchImpl: (async (...a: Parameters<typeof fetch>) => {
        order.push(`fetch ${String(a[0]).slice(-40) === T ? "T" : "P"}`);
        return fetchImpl(...a);
      }) as typeof fetch,
      lockEgress: async () => {
        order.push("lock");
        return true;
      },
      spawn: ((cmd: Command, opts: never) => {
        order.push("command");
        return scripted(log)(cmd, opts);
      }) as SpawnFn,
    });
    expect(r.verdict?.failures).toEqual([]);
    expect(r.verdict).toMatchObject({
      mode: "publish",
      verdict: "pass",
      tip: T,
      base: T,
      changed: true,
      event_time: asOfAt(P),
      removed: [],
    });
    expect(order.slice(0, 3)).toEqual(["fetch T", "fetch P", "lock"]);
    expect(order.slice(3).every((o) => o === "command")).toBe(true);
    expect(r.candidate).toEqual({
      themeFiles: [feed(UNAUDITED)],
      aggregates: [],
      allowed: [`${THEMES}/${UNAUDITED}`],
    });
    expect(r.eventTime).toBe(asOfAt(P));
    // the scripted refresh leaves the aggregates as they are: the gated tree is P's tree
    expect(r.verdict?.tree).toBe(treeOf(P));
    expect(r.summary).toMatchObject({
      mode: "publish",
      verdict: "pass",
      reason: null,
      tree: treeOf(P),
      overlap: false,
    });
    expect(r.summary.tarball_bytes).toBe(tarballOf(T).length + tarballOf(P).length);
    expect(r.release?.draft).toMatchObject({ tip: T, tree: treeOf(P), removed: [] });
    const fd = r.release!.draft.files[feed(UNAUDITED)]!;
    const obj = r.release!.objects.find((o) => o.sha256 === fd)!;
    expect(obj.bytes.toString("utf-8")).toBe("<feed>promoted</feed>\n");
  });

  it("an aggregate P changed is rebuilt by the gate, never taken from P (the candidate holds theme files only)", async () => {
    const T = makeBase();
    writeFileSync(join(repo, lineage(UNAUDITED)), readFileSync(join(REAL, lineage(UNAUDITED))));
    writeFileSync(join(repo, feed(UNAUDITED)), "<feed>p</feed>\n");
    put(THEME_QUALITY, '{"generated_at":"2026-12-26T00:00:00Z","themes":{}}\n');
    const P = commitAll("promote with an aggregate");
    const r = await inContainer(T, P);
    expect(r.candidate).toEqual({
      themeFiles: [feed(UNAUDITED)],
      aggregates: [THEME_QUALITY],
      allowed: [`${THEMES}/${UNAUDITED}`],
    });
    expect(r.verdict?.verdict).toBe("pass");
    // scripted G5 does not rebuild: T's _quality.json stays, so the tree is not P's
    expect(r.verdict?.tree).not.toBe(treeOf(P));
    expect(r.verdict?.files?.[THEME_QUALITY]).not.toBeUndefined();
  });

  it("P^..P is not a theme promote → not_a_promote, no gate command, no lock", async () => {
    const cases: Array<(t: string) => void> = [
      () => put("apps/web/app/page.tsx", "code\n"),
      () => rmSync(join(repo, feed(UNAUDITED))),
      () => put(`${SERVED_REPO_PREFIX}aaai-2026/lineage.json`, "{}\n"),
      () => put(THEME_QUALITY, '{"generated_at":"x"}\n'),
      () => {
        writeFileSync(join(repo, feed(UNAUDITED)), "<feed>x</feed>\n");
        chmodSync(join(repo, feed(UNAUDITED)), 0o755);
      },
    ];
    for (const [i, change] of cases.entries()) {
      rmSync(repo, { recursive: true, force: true });
      const T = makeBase();
      writeFileSync(join(repo, lineage(UNAUDITED)), readFileSync(join(REAL, lineage(UNAUDITED))));
      if (i === 0) writeFileSync(join(repo, feed(UNAUDITED)), "<feed>p</feed>\n");
      change(T);
      const P = commitAll(`case ${i}`);
      const log: string[] = [];
      let locked = false;
      const r = await inContainer(T, P, {
        spawn: scripted(log),
        lockEgress: async () => {
          locked = true;
          return true;
        },
      });
      expect(r, `case ${i}`).toMatchObject({
        verdict: null,
        release: null,
        summary: { verdict: "error", mode: "publish", reason: "not_a_promote" },
      });
      expect(log).toEqual([]);
      expect(locked).toBe(false);
    }
  });

  it("P's quality table without a readable as_of → not_a_promote", async () => {
    const T = makeBase();
    writeFileSync(join(repo, feed(UNAUDITED)), "<feed>p</feed>\n");
    rmSync(join(repo, QUALITY));
    const P = commitAll("no table");
    // (the deleted table is itself outside a promote's shape)
    const r = await inContainer(T, P);
    expect(r.summary).toMatchObject({ verdict: "error", reason: "not_a_promote" });
  });

  it("another tree for T or P, a failed fetch, an unlocked egress: no verdict, no gate command", async () => {
    const T = makeBase();
    writeFileSync(join(repo, feed(UNAUDITED)), "<feed>p</feed>\n");
    const P = commitAll("p");
    const log: string[] = [];
    for (const [over, reason] of [
      [{ request: { ...request(T, P), promotedTree: SHA_D } }, "tree_mismatch"],
      [{ request: { ...request(T, P), tree: SHA_D } }, "tree_mismatch"],
      [{ fetchImpl: codeload([T, P], { [P]: 403 }) }, "fetch_failed"],
      [{ lockEgress: async () => false }, "egress_lock_failed"],
      [{ request: { ...request(T, P), promoted: T, promotedTree: treeOf(T) } }, "usage"],
    ] as const) {
      const r = await inContainer(T, P, { ...over, spawn: scripted(log) });
      expect(r, reason).toMatchObject({
        verdict: null,
        release: null,
        summary: { verdict: "error", mode: "publish", reason },
      });
    }
    expect(log).toEqual([]);
  });
});

describe("#992: the wrapper's replay run (no theme CLI)", () => {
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

  it("pass: release objects, the draft, gate.json, then the summary; one REPLAY line; exit 0", async () => {
    const { calls, f } = recorder();
    const lines: string[] = [];
    const verdict = { mode: "publish", verdict: "pass", tree: SHA_D } as unknown as GateVerdict;
    const summary = { verdict: "pass", mode: "publish", failures: 0 } as never;
    let asked: ReplayGateRequest | null = null;
    const code = await runReplay(
      { tip: SHA_A, tree: SHA_B, promoted: SHA_C, promotedTree: SHA_D },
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
            candidate: { themeFiles: ["a", "b"], aggregates: ["c"], allowed: ["d"] },
            eventTime: "2026-12-09T20:56:28Z",
          };
        },
      },
    );
    expect(code).toBe(0);
    expect(asked).toEqual({ tip: SHA_A, tree: SHA_B, promoted: SHA_C, promotedTree: SHA_D });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `PUT /v1/release/object/${"e".repeat(64)}`,
      "PUT /v1/release/draft",
      "PUT /v1/output/gate.json",
      "POST /v1/summary",
    ]);
    expect(JSON.parse(calls.at(-1)!.body)).toMatchObject({
      schema: "pipeline-run-summary-v1",
      exitCode: 0,
      status: null,
      gate_verdict: summary,
    });
    const replayLine = lines.find((l) => l.startsWith("PAPERPILOT_RUN_REPLAY "))!;
    expect(JSON.parse(replayLine.slice("PAPERPILOT_RUN_REPLAY ".length))).toEqual({
      promoted: SHA_C,
      base: SHA_A,
      theme_files: 2,
      aggregates: 1,
      event_time: "2026-12-09T20:56:28Z",
      tree_is_p: true,
    });
  });

  it("invalid request: no gate, exit 2, the summary says usage (publish form); no gate.json", async () => {
    const { calls, f } = recorder();
    let called = false;
    const code = await runReplay("invalid", {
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
      mode: "publish",
      reason: "usage",
    });
  });
});
