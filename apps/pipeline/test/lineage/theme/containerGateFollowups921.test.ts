/**
 * #921 (#918 review follow-ups):
 *  - the overlap switch: `PAPERPILOT_RUN_GATE_OVERLAP` other than unset/`on`
 *    = the sequential path (the wrapper starts no preparation);
 *  - the summary says how the preparation ran (`overlap`, `retried`,
 *    `wait_ms`), so `ms` vs the phase numbers can be read;
 *  - an abort while tar or `git add` runs kills that command, settles the
 *    outcome and leaves nothing on disk;
 *  - the overlapped start waits (GATE_PREPARATION_DELAY_MS) and runs tar /
 *    git at `nice` GATE_PREPARATION_NICE; the sequential path does neither.
 * tar / git are stood in for by scripts on PATH that record their pid and
 * niceness (and hang where the test needs a command in progress).
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { getPriority, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getRepoRoot } from "@paperpilot/core";
import { SERVED_REPO_PREFIX } from "@paperpilot/core/served-paths";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GATE_PREPARATION_DELAY_MS,
  GATE_PREPARATION_NICE,
  gateOverlapEnabled,
  OVERLAPPED_PREPARATION,
  RUN_GATE_OVERLAP_ENV,
  RUN_GATE_OVERLAP_OFF,
  runContainerGate,
  startTipPreparation,
  type TipPreparation,
} from "../../../src/lineage/theme/containerGate.js";
import { beginTipPreparation } from "../../../src/lineage/theme/containerRunCli.js";
import type { SpawnFn } from "../../../src/release/promoteHooks.js";

vi.setConfig({ testTimeout: 60_000 });

const REAL = getRepoRoot();
const THEMES = `${SERVED_REPO_PREFIX}themes`;
const UNAUDITED = "chain-of-thought-prompting";
const NEW = "container-gate-new-theme";
const QUALITY = `${SERVED_REPO_PREFIX}lineage-quality-v1.json`;
const AGGREGATES = [`${THEMES}/themes-manifest.json`, `${THEMES}/_quality.json`, QUALITY];
/**
 * The event time is T's own as_of, read from the REAL quality table: it moves
 * with every publish, so a fixed date falls behind the published themes'
 * generated_at (G7, #1094). Never after now (no clock is injected here).
 */
const EVENT_TIME: string = JSON.parse(readFileSync(join(REAL, QUALITY), "utf-8")).as_of;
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
let savedPath: string | undefined;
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
const which = (cmd: string): string => {
  const r = spawnSync("sh", ["-c", `command -v ${cmd}`], { encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`no ${cmd}`);
  return r.stdout.trim();
};

function makeTip(): { tip: string; tree: string; tarball: Buffer } {
  mkdirSync(repo, { recursive: true });
  g("init", "-q", "--initial-branch=develop");
  cpSync(join(REAL, "data", "config"), join(repo, "data", "config"), { recursive: true });
  for (const rel of [lineage(UNAUDITED), ...AGGREGATES])
    put(repo, rel, readFileSync(join(REAL, rel)));
  const fx = "data/config/lineage-audit-fixtures-v1.json";
  const doc = JSON.parse(readFileSync(join(repo, fx), "utf-8"));
  doc.collections = doc.collections.filter(
    (c: { collection_id: string }) => !c.collection_id.startsWith("theme:"),
  );
  writeFileSync(join(repo, fx), `${JSON.stringify(doc, null, 2)}\n`);
  put(repo, "package.json", '{"name":"x","private":true}\n');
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

/** A codeload that serves `body`, or answers the listed statuses first; records call times. */
function codeload(body: Buffer, statuses: number[] = []): typeof fetch & { at: number[] } {
  const at: number[] = [];
  const f = (async () => {
    at.push(Date.now());
    const status = statuses[at.length - 1];
    if (status !== undefined) return new Response(null, { status });
    return new Response(new Uint8Array(body), { status: 200 });
  }) as unknown as typeof fetch & { at: number[] };
  f.at = at;
  return f;
}

const scripted: SpawnFn = () => ({ exitCode: 0 });

const written = (): string => {
  const p = join(dir, "app-data", lineage(NEW));
  put(join(dir, "app-data"), lineage(NEW), readFileSync(join(REAL, lineage(UNAUDITED))));
  return p;
};

/**
 * Puts stand-ins for tar and git first on PATH: each appends
 * `<name> <pid> <niceness>` to `log`, then either hangs (`exec sleep`, the
 * same pid) when `hang` names it (`tar`, or `git:<subcommand>`) or execs
 * the real command.
 */
function shims(hang: string | null): { log: string } {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const log = join(dir, "shim.log");
  writeFileSync(log, "");
  for (const [name, real] of [
    ["tar", which("tar")],
    ["git", which("git")],
  ] as const) {
    const key = name === "git" ? `git:$1` : "tar";
    writeFileSync(
      join(bin, name),
      [
        "#!/bin/sh",
        `echo "${key} $$ $(ps -o ni= -p $$ | tr -d ' ')" >> '${log}'`,
        `if [ "${key}" = '${hang ?? ""}' ]; then exec sleep 30; fi`,
        `exec '${real}' "$@"`,
        "",
      ].join("\n"),
    );
    chmodSync(join(bin, name), 0o755);
  }
  savedPath = process.env.PATH;
  process.env.PATH = `${bin}:${process.env.PATH ?? ""}`;
  return { log };
}
const shimLines = (log: string) =>
  readFileSync(log, "utf-8")
    .split("\n")
    .filter((l) => l.length > 0)
    .map((l) => {
      const [name, pid, ni] = l.split(" ");
      return { name: name as string, pid: Number(pid), ni: Number(ni) };
    });

/** Dead = gone, or a zombie (the Container's PID 1 may not reap). */
function dead(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return true;
  }
  try {
    return /^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf-8"));
  } catch {
    return false;
  }
}

async function until(cond: () => boolean, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 25));
  }
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "container-gate-921-")));
  repo = join(dir, "repo");
  savedPath = undefined;
});
afterEach(() => {
  if (savedPath !== undefined) process.env.PATH = savedPath;
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("#921: the overlap switch", () => {
  it("unset or `on` = overlapped; `off` (or anything else) = sequential", () => {
    expect(RUN_GATE_OVERLAP_ENV.startsWith("PAPERPILOT_RUN_")).toBe(true);
    expect(gateOverlapEnabled({})).toBe(true);
    expect(gateOverlapEnabled({ [RUN_GATE_OVERLAP_ENV]: "on" })).toBe(true);
    for (const v of [RUN_GATE_OVERLAP_OFF, "0", "false", "", "On"])
      expect(gateOverlapEnabled({ [RUN_GATE_OVERLAP_ENV]: v }), v).toBe(false);
  });

  it("the wrapper starts no preparation when the switch is off, and the delayed low-priority one otherwise", async () => {
    const gate = { tip: "a".repeat(40), tree: "b".repeat(40) };
    const started: unknown[] = [];
    const fake: TipPreparation = { outcome: new Promise(() => {}), dir: "", abort: () => {} };
    const load = async () => ({
      startTipPreparation: (o: unknown) => {
        started.push(o);
        return fake;
      },
      OVERLAPPED_PREPARATION,
    });
    const lines: string[] = [];
    const off = await beginTipPreparation(gate, dir, load, (l) => lines.push(l), {
      [RUN_GATE_OVERLAP_ENV]: RUN_GATE_OVERLAP_OFF,
    });
    expect(off).toBeNull();
    expect(started).toEqual([]);
    expect(lines.join("")).toMatch(/overlap is off/);
    expect(await beginTipPreparation(gate, dir, load, () => {}, {})).toBe(fake);
    expect(started).toEqual([
      {
        request: gate,
        workParent: dir,
        startDelayMs: GATE_PREPARATION_DELAY_MS,
        lowPriority: true,
      },
    ]);
    expect(GATE_PREPARATION_DELAY_MS).toBeGreaterThanOrEqual(1_000);
    expect(GATE_PREPARATION_DELAY_MS).toBeLessThanOrEqual(30_000);
    expect(GATE_PREPARATION_NICE).toBe(10);
  });
});

describe("#921: the summary says how the preparation ran", () => {
  const base = () => ({
    slug: NEW,
    appRoot: REAL,
    eventTime: EVENT_TIME,
    lockEgress: null,
    spawn: scripted,
    log: () => {},
  });

  it("sequential: overlap false, retried false, wait_ms null; overlapped: wait_ms measured; same verdict bytes", async () => {
    const { tip, tree, tarball } = makeTip();
    const work = join(dir, "w");
    mkdirSync(work);
    const seq = await runContainerGate({
      ...base(),
      request: { tip, tree },
      writtenLineage: written(),
      workParent: work,
      fetchImpl: codeload(tarball),
    });
    expect(seq.summary).toMatchObject({
      verdict: "pass",
      overlap: false,
      retried: false,
      wait_ms: null,
    });
    const prep = startTipPreparation({
      request: { tip, tree },
      workParent: work,
      fetchImpl: codeload(tarball),
      log: () => {},
    });
    await prep.outcome;
    const ov = await runContainerGate({
      ...base(),
      request: { tip, tree },
      writtenLineage: written(),
      workParent: work,
      preparation: prep,
    });
    expect(ov.summary).toMatchObject({ verdict: "pass", overlap: true, retried: false });
    expect(typeof ov.summary.wait_ms).toBe("number");
    expect(ov.summary.wait_ms).toBeLessThanOrEqual(ov.summary.ms);
    expect(JSON.stringify(ov.verdict)).toBe(JSON.stringify(seq.verdict));
    expect(readdirSync(work)).toEqual([]);
  });

  it("a retried overlap says so; no_output never waited", async () => {
    const { tip, tree, tarball } = makeTip();
    const work = join(dir, "w");
    mkdirSync(work);
    const fetchImpl = codeload(tarball, [503]);
    const r = await runContainerGate({
      ...base(),
      request: { tip, tree },
      writtenLineage: written(),
      workParent: work,
      fetchImpl,
      preparation: startTipPreparation({
        request: { tip, tree },
        workParent: work,
        fetchImpl,
        log: () => {},
      }),
    });
    expect(fetchImpl.at).toHaveLength(2);
    expect(r.summary).toMatchObject({ verdict: "pass", overlap: true, retried: true });
    expect(typeof r.summary.wait_ms).toBe("number");
    const none = await runContainerGate({
      ...base(),
      request: { tip, tree },
      writtenLineage: null,
      workParent: work,
      preparation: startTipPreparation({
        request: { tip, tree },
        workParent: work,
        fetchImpl: codeload(tarball),
        log: () => {},
      }),
    });
    expect(none.summary).toMatchObject({
      verdict: "error",
      reason: "no_output",
      overlap: true,
      retried: false,
      wait_ms: null,
    });
    expect(readdirSync(work)).toEqual([]);
  });
});

describe("#921: an abort while the restore runs", () => {
  for (const hang of ["tar", "git:add"]) {
    it(`kills ${hang} in progress, settles the outcome and removes the directory`, async () => {
      const { tip, tree, tarball } = makeTip();
      const work = join(dir, "w");
      mkdirSync(work);
      const { log } = shims(hang);
      const prep = startTipPreparation({
        request: { tip, tree },
        workParent: work,
        fetchImpl: codeload(tarball),
        lowPriority: true,
        log: () => {},
      });
      // wait until the command hangs (its stand-in logged its pid)
      await until(() => shimLines(log).some((l) => l.name === hang));
      const pid = shimLines(log).find((l) => l.name === hang)?.pid as number;
      expect(dead(pid)).toBe(false);
      expect(existsSync(prep.dir)).toBe(true);
      const t0 = Date.now();
      // the CLI wrote no lineage: the gate aborts the running preparation
      const r = await runContainerGate({
        request: { tip, tree },
        writtenLineage: null,
        slug: null,
        appRoot: REAL,
        workParent: work,
        preparation: prep,
        lockEgress: async () => {
          throw new Error("never locked");
        },
        spawn: () => {
          throw new Error("never spawned");
        },
        log: () => {},
      });
      expect(Date.now() - t0).toBeLessThan(10_000);
      expect(r.summary).toMatchObject({ verdict: "error", reason: "no_output" });
      const outcome = await prep.outcome;
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) expect(outcome.error).toMatchObject({ reason: "fetch_failed" });
      await until(() => dead(pid), 5_000);
      expect(existsSync(prep.dir)).toBe(false);
      expect(readdirSync(work)).toEqual([]);
    });
  }
});

describe("#921: the overlapped preparation is delayed and low priority", () => {
  it("waits startDelayMs before the fetch; an abort during the wait settles at once without a fetch", async () => {
    const { tip, tree, tarball } = makeTip();
    const work = join(dir, "w");
    mkdirSync(work);
    const fetchImpl = codeload(tarball);
    const t0 = Date.now();
    const prep = startTipPreparation({
      request: { tip, tree },
      workParent: work,
      fetchImpl,
      startDelayMs: 400,
      log: () => {},
    });
    await new Promise((r) => setTimeout(r, 150));
    expect(fetchImpl.at).toEqual([]);
    const outcome = await prep.outcome;
    expect(outcome.ok).toBe(true);
    expect((fetchImpl.at[0] as number) - t0).toBeGreaterThanOrEqual(380);
    // the delay is not part of the fetch phase
    if (outcome.ok) expect(outcome.phases.fetch_ms).toBeLessThan(5_000);
    rmSync(prep.dir, { recursive: true, force: true });

    // the gate waiting for it ends the delay (the CLI is done)
    const hurried = startTipPreparation({
      request: { tip, tree },
      workParent: work,
      fetchImpl: codeload(tarball),
      startDelayMs: 60_000,
      log: () => {},
    });
    const th = Date.now();
    const gated = await runContainerGate({
      request: { tip, tree },
      writtenLineage: written(),
      slug: NEW,
      appRoot: REAL,
      workParent: work,
      eventTime: EVENT_TIME,
      preparation: hurried,
      lockEgress: null,
      spawn: scripted,
      log: () => {},
    });
    expect(gated.summary).toMatchObject({ verdict: "pass", overlap: true });
    expect(Date.now() - th).toBeLessThan(30_000);

    const waiting = startTipPreparation({
      request: { tip, tree },
      workParent: work,
      fetchImpl: codeload(tarball),
      startDelayMs: 60_000,
      log: () => {},
    });
    const t1 = Date.now();
    waiting.abort();
    const cancelled = await waiting.outcome;
    expect(Date.now() - t1).toBeLessThan(1_000);
    expect(cancelled.ok).toBe(false);
    if (!cancelled.ok) expect(cancelled.error).toMatchObject({ reason: "fetch_failed" });
    rmSync(waiting.dir, { recursive: true, force: true });
    expect(readdirSync(work)).toEqual([]);
  });

  it("hurry() during a 60 s start delay starts the fetch at once", async () => {
    const { tip, tree, tarball } = makeTip();
    const work = join(dir, "w");
    mkdirSync(work);
    const fetchImpl = codeload(tarball);
    const prep = startTipPreparation({
      request: { tip, tree },
      workParent: work,
      fetchImpl,
      startDelayMs: 60_000,
      log: () => {},
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(fetchImpl.at).toEqual([]);
    const t0 = Date.now();
    prep.hurry?.();
    await until(() => fetchImpl.at.length === 1, 5_000);
    expect((fetchImpl.at[0] as number) - t0).toBeLessThan(5_000);
    expect((await prep.outcome).ok).toBe(true);
    rmSync(prep.dir, { recursive: true, force: true });
  });

  it("without `nice` on PATH the low-priority attempt is fetch_failed and the retry runs without it", async () => {
    const { tip, tree, tarball } = makeTip();
    const work = join(dir, "w");
    mkdirSync(work);
    const input = written();
    // only what the restore and the gate need (gzip: GNU tar's -z); no `nice`
    const bin = join(dir, "no-nice");
    mkdirSync(bin);
    for (const cmd of ["tar", "git", "gzip"]) symlinkSync(which(cmd), join(bin, cmd));
    savedPath = process.env.PATH;
    process.env.PATH = bin;
    const fetchImpl = codeload(tarball);
    const prep = startTipPreparation({
      request: { tip, tree },
      workParent: work,
      fetchImpl,
      lowPriority: true,
      log: () => {},
    });
    const first = await prep.outcome;
    expect(first.ok).toBe(false);
    if (!first.ok) expect(first.error).toMatchObject({ reason: "fetch_failed" });
    const r = await runContainerGate({
      request: { tip, tree },
      writtenLineage: input,
      slug: NEW,
      appRoot: REAL,
      workParent: work,
      eventTime: EVENT_TIME,
      fetchImpl,
      preparation: prep,
      lockEgress: null,
      spawn: scripted,
      log: () => {},
    });
    expect(r.summary).toMatchObject({ verdict: "pass", overlap: true, retried: true });
    expect(fetchImpl.at).toHaveLength(2);
    expect(readdirSync(work)).toEqual([]);
  });

  it("runs tar and every git command at nice +GATE_PREPARATION_NICE; the sequential path at the caller's", async () => {
    const { tip, tree, tarball } = makeTip();
    const work = join(dir, "w");
    mkdirSync(work);
    const { log } = shims(null);
    const own = getPriority();
    const low = startTipPreparation({
      request: { tip, tree },
      workParent: work,
      fetchImpl: codeload(tarball),
      lowPriority: true,
      log: () => {},
    });
    const lowOutcome = await low.outcome;
    expect(lowOutcome.ok).toBe(true);
    const lowLines = shimLines(log);
    expect(lowLines.map((l) => l.name)).toContain("tar");
    expect(lowLines.map((l) => l.name)).toContain("git:add");
    // the OS caps niceness at 19 on Linux and 20 on macOS, and the caller may
    // itself already be niced (an agent or a background shell)
    const maxNice = process.platform === "linux" ? 19 : 20;
    for (const l of lowLines)
      expect(l.ni, l.name).toBe(Math.min(maxNice, own + GATE_PREPARATION_NICE));
    rmSync(low.dir, { recursive: true, force: true });
    writeFileSync(log, "");
    const normal = startTipPreparation({
      request: { tip, tree },
      workParent: work,
      fetchImpl: codeload(tarball),
      log: () => {},
    });
    expect((await normal.outcome).ok).toBe(true);
    const normalLines = shimLines(log);
    expect(normalLines.length).toBe(lowLines.length);
    for (const l of normalLines) expect(l.ni, l.name).toBe(own);
    rmSync(normal.dir, { recursive: true, force: true });
    expect(readdirSync(work)).toEqual([]);
  });
});
