/**
 * #884 (design 57 §12 PR8c): the Container gate of the run wrapper
 * (`containerGate.ts`): T's tarball → a repository whose tree must be the
 * start body's tree → `release/gate` (publish form, base = T) on the
 * written theme, with the Container's command mapping (no pnpm) and the
 * image's install linked into the gated tree. Report only.
 */
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { getRepoRoot } from "@paperpilot/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkUnpackedSize,
  containerGateSpawn,
  downloadTarball,
  GateInputError,
  gateCandidate,
  gateRequest,
  gateVerdictSummary,
  linkWorkspaceDeps,
  mapGateCommand,
  RUN_GATE_TIP_ENV,
  RUN_GATE_TREE_ENV,
  restoreTipRepo,
  runContainerGate,
  runGroupKilled,
  tarballUrl,
} from "../../../src/lineage/theme/containerGate.js";
import { childEnv } from "../../../src/lineage/theme/containerRunCli.js";
import type { Command, SpawnFn } from "../../../src/release/promoteHooks.js";

vi.setConfig({ testTimeout: 60_000 });

const REAL = getRepoRoot();
const THEMES = "data/published/themes";
const UNAUDITED = "chain-of-thought-prompting";
const AUDITED = "flash-attention";
const NEW = "container-gate-new-theme";
const QUALITY = "data/published/lineage-quality-v1.json";
const AGGREGATES = [`${THEMES}/themes-manifest.json`, `${THEMES}/_quality.json`, QUALITY];
/**
 * The event time is T's own as_of, read from the REAL quality table: it moves
 * with every publish, so a fixed date falls behind the published themes'
 * generated_at (G7, #1094). Never after now (no clock is injected here).
 */
const EVENT: string = JSON.parse(readFileSync(join(REAL, QUALITY), "utf-8")).as_of;
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};

let dir: string;
let repo: string;
const g = (...args: string[]): string => {
  const r = spawnSync("git", args, { cwd: repo, env: GIT_ENV, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const put = (root: string, rel: string, data: string | Buffer) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), data);
};
const lineage = (slug: string) => `${THEMES}/${slug}/lineage.json`;

/** T: data/config, two themes and the aggregates, plus a package.json (like the real tree). */
function makeTip(): { tip: string; tree: string; tarball: Buffer } {
  mkdirSync(repo, { recursive: true });
  g("init", "-q", "--initial-branch=develop");
  cpSync(join(REAL, "data", "config"), join(repo, "data", "config"), { recursive: true });
  for (const rel of [lineage(UNAUDITED), lineage(AUDITED), ...AGGREGATES]) {
    put(repo, rel, readFileSync(join(REAL, rel)));
  }
  // G4(b) binds every audited theme of the fixture: keep only the one copied.
  const fx = "data/config/lineage-audit-fixtures-v1.json";
  const doc = JSON.parse(readFileSync(join(repo, fx), "utf-8"));
  doc.collections = doc.collections.filter(
    (c: { collection_id: string }) =>
      !c.collection_id.startsWith("theme:") || c.collection_id === `theme:${AUDITED}`,
  );
  writeFileSync(join(repo, fx), `${JSON.stringify(doc, null, 2)}\n`);
  put(repo, "package.json", '{"name":"x","private":true}\n');
  put(repo, "scripts/run.sh", "#!/bin/sh\necho hi\n");
  spawnSync("chmod", ["+x", join(repo, "scripts/run.sh")]);
  g("add", "-A");
  g("commit", "-qm", "T");
  const tip = g("rev-parse", "HEAD");
  const tree = g("rev-parse", "HEAD^{tree}");
  const r = spawnSync(
    "git",
    ["archive", "--format=tar.gz", `--prefix=automatic-paper-search-${tip}/`, tip],
    { cwd: repo, env: GIT_ENV, maxBuffer: 256 * 1024 * 1024 },
  );
  return { tip, tree, tarball: r.stdout };
}

/** A fetch that serves `body` in small chunks (like a streamed download). */
function serving(body: Buffer, status = 200): typeof fetch & { urls: string[] } {
  const urls: string[] = [];
  const f = (async (url: string | URL | Request, init?: RequestInit) => {
    urls.push(String(url));
    expect(init?.redirect).toBe("manual");
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < body.length; i += 65536)
          c.enqueue(new Uint8Array(body.subarray(i, i + 65536)));
        c.close();
      },
    });
    return new Response(status === 200 ? stream : null, { status });
  }) as typeof fetch & { urls: string[] };
  f.urls = urls;
  return f;
}

/** Scripted gate commands: records them, answers 0 (or by `answer`). */
function scripted(log: string[], answer: (cmd: Command) => number = () => 0): SpawnFn {
  return (cmd) => {
    log.push(cmd.join(" "));
    return { exitCode: answer(cmd) };
  };
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "container-gate-")));
  repo = join(dir, "repo");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("gate request and command mapping", () => {
  it("gateRequest reads both 40-hex env values or nothing; the theme CLI never sees them", () => {
    const tip = "a".repeat(40);
    const tree = "b".repeat(40);
    expect(gateRequest({ [RUN_GATE_TIP_ENV]: tip, [RUN_GATE_TREE_ENV]: tree })).toEqual({
      tip,
      tree,
    });
    expect(gateRequest({ [RUN_GATE_TIP_ENV]: tip })).toBeNull();
    expect(gateRequest({ [RUN_GATE_TIP_ENV]: "x", [RUN_GATE_TREE_ENV]: tree })).toBeNull();
    const env = childEnv(
      { [RUN_GATE_TIP_ENV]: tip, [RUN_GATE_TREE_ENV]: tree, PATH: "/bin" },
      null,
    );
    expect(env).toEqual({ PATH: "/bin" });
    expect(tarballUrl(tip)).toBe(
      `https://codeload.github.com/taichiiiiiiii/automatic-paper-search/tar.gz/${tip}`,
    );
    expect(() => tarballUrl("../x")).toThrow(GateInputError);
  });

  it("maps the gate's commands without pnpm; anything else is refused", () => {
    const node = "/usr/local/bin/node";
    expect(
      mapGateCommand(["pnpm", "install", "--frozen-lockfile", "--offline"], "/t", "/app", node),
    ).toBe("skip");
    expect(
      mapGateCommand(
        ["pnpm", "exec", "tsx", "apps/pipeline/src/x.ts", "--now", "N"],
        "/t",
        "/app",
        node,
      ),
    ).toEqual({
      bin: node,
      args: ["--import", "tsx", "apps/pipeline/src/x.ts", "--now", "N"],
      cwd: "/t",
    });
    expect(
      mapGateCommand(
        ["pnpm", "--dir", "apps/pipeline", "exec", "vitest", "run", "a.test.ts", "--reporter=json"],
        "/t",
        "/app",
        node,
      ),
    ).toEqual({
      bin: node,
      args: ["/app/node_modules/vitest/vitest.mjs", "run", "a.test.ts", "--reporter=json"],
      cwd: "/t/apps/pipeline",
    });
    for (const argv of [
      ["pnpm", "--filter", "@paperpilot/web", "build"],
      ["pnpm", "install"],
      ["pnpm", "--dir", "../etc", "exec", "vitest", "run"],
      ["pnpm", "exec", "biome", "check", "."],
      ["sh", "-c", "x"],
    ]) {
      expect(mapGateCommand(argv, "/t", "/app", node), argv.join(" ")).toBeNull();
    }
    const lines: string[] = [];
    const spawn = containerGateSpawn(dir, (l) => lines.push(l));
    expect(spawn(["sh", "-c", "touch x"], { cwd: dir }).exitCode).toBe(127);
    expect(existsSync(join(dir, "x"))).toBe(false);
    expect(lines.join("")).toMatch(/refusing/);
  });

  it("linkWorkspaceDeps links the image's install, workspace packages to the TREE's copy", () => {
    const app = join(dir, "app");
    const tree = join(dir, "tree");
    put(app, "node_modules/tsx/package.json", "{}");
    put(app, "packages/core/package.json", '{"name":"@paperpilot/core"}');
    put(app, "apps/pipeline/package.json", '{"name":"@paperpilot/pipeline"}');
    put(app, "apps/pipeline/node_modules/ajv/package.json", "{}");
    put(app, "apps/pipeline/node_modules/@paperpilot/core/package.json", "{}");
    put(app, "apps/pipeline/node_modules/@types/node/package.json", "{}");
    put(tree, "package.json", "{}");
    put(tree, "packages/core/package.json", '{"name":"@paperpilot/core"}');
    put(tree, "apps/pipeline/package.json", '{"name":"@paperpilot/pipeline"}');
    linkWorkspaceDeps(app, tree);
    linkWorkspaceDeps(app, tree); // idempotent
    expect(lstatSync(join(tree, "node_modules")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(tree, "node_modules"))).toBe(realpathSync(join(app, "node_modules")));
    expect(readlinkSync(join(tree, "apps/pipeline/node_modules/@paperpilot/core"))).toBe(
      join(tree, "packages/core"),
    );
    expect(readlinkSync(join(tree, "apps/pipeline/node_modules/ajv"))).toBe(
      realpathSync(join(app, "apps/pipeline/node_modules/ajv")),
    );
    expect(existsSync(join(tree, "apps/pipeline/node_modules/@types/node/package.json"))).toBe(
      true,
    );
  });
});

describe("T's tree from the tarball", () => {
  it("downloadTarball streams 200 bodies within the cap; a redirect / error / oversize is fetch_failed", async () => {
    const body = Buffer.alloc(300_000, 7);
    const dest = join(dir, "t.tgz");
    expect(await downloadTarball("https://x/t", dest, serving(body))).toBe(body.length);
    expect(readFileSync(dest).equals(body)).toBe(true);
    for (const [f, max] of [
      [serving(body, 302), undefined],
      [serving(body, 404), undefined],
      [serving(body), 100_000],
    ] as Array<[typeof fetch, number | undefined]>) {
      await expect(
        downloadTarball("https://x/t", dest, f, max === undefined ? {} : { maxBytes: max }),
      ).rejects.toMatchObject({ reason: "fetch_failed" });
    }
    const throwing = (async () => {
      throw new TypeError("network");
    }) as unknown as typeof fetch;
    await expect(downloadTarball("https://x/t", dest, throwing)).rejects.toMatchObject({
      reason: "fetch_failed",
    });
  });

  it("restoreTipRepo rebuilds T's exact tree (modes included) and commits it once; another tree is refused", async () => {
    const { tip, tree, tarball } = makeTip();
    const parent = join(dir, "work");
    mkdirSync(parent);
    writeFileSync(join(parent, "t.tgz"), tarball);
    const { repo: restored, commit } = await restoreTipRepo(
      parent,
      join(parent, "t.tgz"),
      tree,
      tip,
    );
    const r = spawnSync("git", ["rev-parse", `${commit}^{tree}`], {
      cwd: restored,
      encoding: "utf-8",
    });
    expect(r.stdout.trim()).toBe(tree);
    const parents = spawnSync("git", ["rev-list", "--parents", "-n", "1", commit], {
      cwd: restored,
      encoding: "utf-8",
    }).stdout.trim();
    expect(parents).toBe(commit);
    expect(readFileSync(join(restored, ".git/info/exclude"), "utf-8")).toMatch(/^node_modules$/m);
    const p2 = join(dir, "work2");
    mkdirSync(p2);
    writeFileSync(join(p2, "t.tgz"), tarball);
    await expect(restoreTipRepo(p2, join(p2, "t.tgz"), "f".repeat(40), tip)).rejects.toMatchObject({
      reason: "tree_mismatch",
    });
  });
});

describe("runContainerGate", () => {
  /** The theme CLI's output: a new theme written into the image's data dir. */
  const written = (): string => {
    const p = join(dir, "app-data", lineage(NEW));
    put(join(dir, "app-data"), lineage(NEW), readFileSync(join(REAL, lineage(UNAUDITED))));
    put(
      join(dir, "app-data"),
      `${THEMES}/${NEW}/feed.xml`,
      readFileSync(join(REAL, `${THEMES}/${UNAUDITED}/feed.xml`)),
    );
    return p;
  };

  it("gates the written theme on T: pass, tip/base reported as T, the candidate is the theme directory", async () => {
    const { tip, tree, tarball } = makeTip();
    const fetchImpl = serving(tarball);
    const log: string[] = [];
    const work = join(dir, "w");
    mkdirSync(work);
    const r = await runContainerGate({
      lockEgress: null,
      request: { tip, tree },
      writtenLineage: written(),
      slug: NEW,
      appRoot: REAL,
      workParent: work,
      eventTime: EVENT,
      fetchImpl,
      spawn: scripted(log),
      log: () => {},
    });
    expect(fetchImpl.urls).toEqual([tarballUrl(tip)]);
    expect(r.verdict?.failures).toEqual([]);
    expect(r.verdict).toMatchObject({
      verdict: "pass",
      mode: "publish",
      tip,
      base: tip,
      changed: true,
    });
    expect(Object.keys(r.verdict?.files ?? {})).toContain(lineage(NEW));
    expect(Object.keys(r.verdict?.files ?? {})).toContain(`${THEMES}/${NEW}/feed.xml`);
    expect(r.summary).toMatchObject({
      verdict: "pass",
      failures: 0,
      reason: null,
      tree: r.verdict?.tree,
      files_sha256: r.verdict?.files_sha256,
    });
    // #570: a time for every gate stage
    expect(Object.keys(r.stages_ms ?? {})).toHaveLength(10);
    expect(log.some((l) => l.includes("buildLineageQualityCli.ts"))).toBe(true);
    // the temporary directories are gone
    expect(spawnSync("ls", [work], { encoding: "utf-8" }).stdout.trim()).toBe("");
  });

  it("#1094: a candidate generated after its freeze time but not after T's as_of fails G7", async () => {
    const { tip, tree, tarball } = makeTip();
    const work = join(dir, "w");
    mkdirSync(work);
    const at = (msBefore: number) =>
      new Date(Date.parse(EVENT) - msBefore).toISOString().replace(/\.\d{3}Z$/, "Z");
    const candidate = written();
    const doc = JSON.parse(readFileSync(candidate, "utf-8"));
    doc.meta.generated_at = at(3_600_000);
    writeFileSync(candidate, JSON.stringify(doc));
    const run = (eventTime: string) =>
      runContainerGate({
        lockEgress: null,
        request: { tip, tree },
        writtenLineage: candidate,
        slug: NEW,
        appRoot: REAL,
        workParent: work,
        eventTime,
        fetchImpl: serving(tarball),
        spawn: scripted([]),
        log: () => {},
      });
    // event < generated_at <= T's as_of: the tip's as_of would hide the future stamp
    const masked = await run(at(86_400_000));
    expect(masked.summary).toMatchObject({ verdict: "fail", failures: 1, first_failed: "G7" });
    expect(masked.verdict?.failures[0]).toMatchObject({ slug: NEW, gate: "G7" });
    expect(masked.verdict?.failures[0]?.detail).toContain("generated after its freeze time");
    // the same candidate with a freeze time after it passes
    expect((await run(EVENT)).summary).toMatchObject({ verdict: "pass", failures: 0 });
  });

  it("#895: the egress is locked after T is fetched and before any gate command; no lock = no gate", async () => {
    const { tip, tree, tarball } = makeTip();
    const fetchImpl = serving(tarball);
    const order: string[] = [];
    const work = join(dir, "w");
    mkdirSync(work);
    const base = {
      request: { tip, tree },
      slug: NEW,
      appRoot: REAL,
      workParent: work,
      eventTime: EVENT,
      log: () => {},
    };
    const spawn: SpawnFn = (cmd, opts) => {
      order.push("command");
      return scripted([])(cmd, opts);
    };
    const locked = await runContainerGate({
      ...base,
      writtenLineage: written(),
      fetchImpl: (async (...a: Parameters<typeof fetch>) => {
        order.push("fetch");
        return fetchImpl(...a);
      }) as typeof fetch,
      spawn,
      lockEgress: async () => {
        order.push("lock");
        return true;
      },
    });
    expect(locked.summary).toMatchObject({ verdict: "pass", reason: null });
    // fetch → lock → the gated tree's commands (none before the lock)
    expect(order[0]).toBe("fetch");
    expect(order[1]).toBe("lock");
    expect(order.slice(2).every((o) => o === "command")).toBe(true);
    expect(order.length).toBeGreaterThan(2);
    for (const lockEgress of [
      async () => false,
      async () => {
        throw new Error("no answer");
      },
    ]) {
      order.length = 0;
      const refused = await runContainerGate({
        ...base,
        writtenLineage: written(),
        fetchImpl: serving(tarball),
        spawn,
        lockEgress,
      });
      expect(refused).toMatchObject({
        verdict: null,
        release: null,
        summary: { verdict: "error", reason: "egress_lock_failed" },
      });
      expect(order).toEqual([]);
    }
  });

  it("a failing gate is a fail verdict with the first gate; no output / another tree / a failed fetch are errors", async () => {
    const { tip, tree, tarball } = makeTip();
    const work = join(dir, "w");
    mkdirSync(work);
    const base = {
      request: { tip, tree },
      slug: NEW,
      appRoot: REAL,
      workParent: work,
      eventTime: EVENT,
      log: () => {},
    };
    const fail = await runContainerGate({
      lockEgress: null,
      ...base,
      writtenLineage: written(),
      fetchImpl: serving(tarball),
      spawn: scripted([], (c) => (c.join(" ").includes("auditThemeSeedsCli.ts") ? 1 : 0)),
    });
    expect(fail.summary).toMatchObject({
      verdict: "fail",
      failures: 1,
      first_failed: "G6",
      reason: null,
    });
    const none = await runContainerGate({
      lockEgress: null,
      ...base,
      writtenLineage: null,
      fetchImpl: serving(tarball),
    });
    expect(none.summary).toMatchObject({ verdict: "error", reason: "no_output" });
    const other = await runContainerGate({
      lockEgress: null,
      ...base,
      request: { tip, tree: "f".repeat(40) },
      writtenLineage: written(),
      fetchImpl: serving(tarball),
      spawn: scripted([]),
    });
    expect(other).toMatchObject({
      verdict: null,
      summary: { verdict: "error", reason: "tree_mismatch" },
    });
    const fetchFailed = await runContainerGate({
      lockEgress: null,
      ...base,
      writtenLineage: written(),
      fetchImpl: serving(tarball, 403),
    });
    expect(fetchFailed.summary).toMatchObject({ verdict: "error", reason: "fetch_failed" });
    expect(gateVerdictSummary(null, 5, null).reason).toBe("crashed");
  });

  it("gateCandidate copies the lineage and its side files into the theme directory", () => {
    const p = written();
    const c = gateCandidate(p, NEW, dir);
    expect(c.allowed).toBe(`${THEMES}/${NEW}`);
    expect(existsSync(join(c.candidateDir, lineage(NEW)))).toBe(true);
    expect(existsSync(join(c.candidateDir, `${THEMES}/${NEW}/feed.xml`))).toBe(true);
    expect(() => gateCandidate(p, "../x", dir)).toThrow(GateInputError);
  });
});

describe("#886 review: the restore and the gate have their own budgets", () => {
  const written = (): string => {
    const p = join(dir, "app-data", lineage(NEW));
    put(join(dir, "app-data"), lineage(NEW), readFileSync(join(REAL, lineage(UNAUDITED))));
    return p;
  };

  it("checkUnpackedSize counts the tar stream and refuses a gzip bomb over the cap before unpacking", async () => {
    const small = join(dir, "small.tar.gz");
    writeFileSync(small, gzipSync(Buffer.alloc(4096)));
    expect(await checkUnpackedSize(small, 1024 * 1024)).toBe(4096);
    const bomb = join(dir, "bomb.tar.gz");
    writeFileSync(bomb, gzipSync(Buffer.alloc(64 * 1024 * 1024))); // ~64 KB on disk
    await expect(checkUnpackedSize(bomb, 8 * 1024 * 1024)).rejects.toMatchObject({
      reason: "too_large",
    });
    const junk = join(dir, "junk.tar.gz");
    writeFileSync(junk, "not gzip");
    await expect(checkUnpackedSize(junk)).rejects.toMatchObject({ reason: "fetch_failed" });
  });

  it("restoreTipRepo refuses to start a step past its deadline (timed_out)", async () => {
    const { tip, tree, tarball } = makeTip();
    const tgz = join(dir, "t.tar.gz");
    writeFileSync(tgz, tarball);
    const parent = mkdtempSync(join(dir, "r-"));
    await expect(restoreTipRepo(parent, tgz, tree, tip, Date.now() - 1)).rejects.toMatchObject({
      reason: "timed_out",
    });
  });

  it("containerGateSpawn kills a command still running at the gate's deadline", () => {
    const script = join(dir, "sleep.mjs");
    writeFileSync(script, "setTimeout(() => {}, 20_000);\n");
    const lines: string[] = [];
    const spawn = containerGateSpawn(REAL, (l) => lines.push(l), Date.now() + 1_500);
    const t0 = Date.now();
    expect(spawn(["pnpm", "exec", "tsx", script], { cwd: REAL }).exitCode).toBe(124);
    expect(Date.now() - t0).toBeLessThan(15_000);
    expect(spawn.timedOut()).toBe(true);
    // later commands are not started at all
    expect(spawn(["pnpm", "exec", "tsx", script], { cwd: REAL }).exitCode).toBe(124);
    expect(lines.join("")).toContain("budget");
  });

  it("containerGateSpawn kills the command's whole process group at the deadline (#886 re-review)", async () => {
    // the command forks a worker (like vitest/tsc) and waits on it
    const pidFile = join(dir, "grandchild.pid");
    const script = join(dir, "fork.mjs");
    writeFileSync(
      script,
      [
        'import { spawn } from "node:child_process";',
        'import { writeFileSync } from "node:fs";',
        'const c = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });',
        `writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));`,
        "setTimeout(() => {}, 30_000);",
        "",
      ].join("\n"),
    );
    const lines: string[] = [];
    const spawn = containerGateSpawn(REAL, (l) => lines.push(l), Date.now() + 4_000);
    expect(spawn(["pnpm", "exec", "tsx", script], { cwd: REAL }).exitCode).toBe(124);
    expect(spawn.timedOut()).toBe(true);
    const pid = Number(readFileSync(pidFile, "utf-8"));
    expect(pid).toBeGreaterThan(0);
    // #890: a killed process whose parent never reaps it is a zombie and
    // still answers kill(pid, 0). In the image (node is PID 1, no init) the
    // orphaned grandchild is reparented to node and stays a zombie — dead,
    // but the old check called it alive, so G8 failed this test in every
    // gated Container run that reached G8. On Linux read the state.
    const alive = (p: number) => {
      try {
        process.kill(p, 0);
      } catch {
        return false;
      }
      try {
        const stat = readFileSync(`/proc/${p}/stat`, "utf-8");
        return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
      } catch {
        // no /proc (macOS: orphans are reaped by launchd) → kill(0) decides;
        // with /proc, an unreadable entry means the process is gone.
        return !existsSync("/proc");
      }
    };
    // SIGKILL is immediate; allow the kernel a moment to reap
    for (let i = 0; i < 20 && alive(pid); i += 1) await new Promise((r) => setTimeout(r, 100));
    const survived = alive(pid);
    if (survived) process.kill(pid, "SIGKILL");
    expect(survived).toBe(false);
    expect(lines.join("")).toContain("process group killed");
  });

  it("runGroupKilled passes the exit code through and reports a missing binary", () => {
    const opts = { cwd: dir, env: process.env, deadline: Date.now() + 20_000 };
    expect(runGroupKilled(process.execPath, ["-e", "process.exit(3)"], opts)).toEqual({
      exitCode: 3,
      timedOut: false,
      error: null,
    });
    expect(runGroupKilled(process.execPath, ["-e", "process.exit(124)"], opts).timedOut).toBe(
      false,
    );
    const missing = runGroupKilled(join(dir, "no-such-binary"), [], opts);
    expect(missing.exitCode).toBe(127);
    expect(missing.error).not.toBeNull();
  });

  it("runContainerGate: an unpacked tree over the cap is too_large, a spent gate budget timed_out (no verdict)", async () => {
    const { tip, tree, tarball } = makeTip();
    const work = join(dir, "w2");
    mkdirSync(work);
    const base = {
      request: { tip, tree },
      slug: NEW,
      appRoot: REAL,
      workParent: work,
      eventTime: EVENT,
      log: () => {},
    };
    const big = await runContainerGate({
      lockEgress: null,
      ...base,
      writtenLineage: written(),
      fetchImpl: serving(tarball),
      limits: { treeMaxBytes: 1024 },
    });
    expect(big).toMatchObject({
      verdict: null,
      summary: { verdict: "error", reason: "too_large" },
    });
    const slow = await runContainerGate({
      lockEgress: null,
      ...base,
      writtenLineage: written(),
      fetchImpl: serving(tarball),
      limits: { gateTimeoutMs: 1 },
    });
    expect(slow).toMatchObject({
      verdict: null,
      summary: { verdict: "error", reason: "timed_out" },
    });
    expect(spawnSync("ls", [work], { encoding: "utf-8" }).stdout.trim()).toBe("");
  });
});
