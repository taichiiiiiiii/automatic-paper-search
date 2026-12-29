/**
 * #918: T's fetch + restore run alongside the theme CLI
 * (`startTipPreparation`, started by the wrapper with the CLI) and the gate
 * only waits for them. Pinned here: the overlapped verdict is byte-identical
 * to the sequential one; the egress is locked only after the preparation
 * finished and before any gate command; an overlapped fetch failure or
 * timeout is retried once after the CLI, a tree mismatch never is; a CLI that
 * wrote no lineage aborts the running fetch (`no_output`, no lock, nothing
 * left on disk); the wrapper's start never rejects.
 */
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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
  runContainerGate,
  startTipPreparation,
  type TipPreparation,
  tarballUrl,
} from "../../../src/lineage/theme/containerGate.js";
import { beginTipPreparation } from "../../../src/lineage/theme/containerRunCli.js";
import type { Command, SpawnFn } from "../../../src/release/promoteHooks.js";

vi.setConfig({ testTimeout: 60_000 });

const REAL = getRepoRoot();
// Built from the core prefix: this file reads no published data itself (it
// copies a few files into a temp repo), so it stays out of the data-only
// test selection (release/dataOnly.ts).
const THEMES = `${SERVED_REPO_PREFIX}themes`;
const UNAUDITED = "chain-of-thought-prompting";
const AUDITED = "flash-attention";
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

type Answer = "serve" | "hang" | number;

/**
 * A scripted codeload: one answer per call (`serve` = 200 with the body in
 * chunks, a number = that status, `hang` = 200 whose body never ends until
 * the request's signal aborts). Records every call and its signal.
 */
function codeload(
  body: Buffer,
  answers: Answer[],
  events: string[] = [],
): typeof fetch & { urls: string[]; signals: AbortSignal[] } {
  const urls: string[] = [];
  const signals: AbortSignal[] = [];
  const f = (async (url: string | URL | Request, init?: RequestInit) => {
    urls.push(String(url));
    const signal = init?.signal as AbortSignal;
    signals.push(signal);
    expect(init?.redirect).toBe("manual");
    const answer = answers[urls.length - 1] ?? "serve";
    events.push(`fetch:${answer}`);
    if (typeof answer === "number") return new Response(null, { status: answer });
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        if (answer === "hang") {
          signal.addEventListener("abort", () =>
            c.error(new DOMException("aborted", "AbortError")),
          );
          return;
        }
        for (let i = 0; i < body.length; i += 65536)
          c.enqueue(new Uint8Array(body.subarray(i, i + 65536)));
        c.close();
        events.push("fetch:body-done");
      },
    });
    return new Response(stream, { status: 200 });
  }) as typeof fetch & { urls: string[]; signals: AbortSignal[] };
  f.urls = urls;
  f.signals = signals;
  return f;
}

function scripted(log: string[], events: string[] = []): SpawnFn {
  return (cmd: Command) => {
    events.push("command");
    log.push(cmd.join(" "));
    return { exitCode: 0 };
  };
}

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

/** Stands in for the theme CLI: resolves after `ms`. */
const cli = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "container-gate-918-")));
  repo = join(dir, "repo");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("#918: T's fetch + restore overlap the theme CLI", () => {
  it("the overlapped verdict is byte-identical to the sequential one; fetch ran during the CLI; nothing is left on disk", async () => {
    const { tip, tree, tarball } = makeTip();
    const work = join(dir, "w");
    mkdirSync(work);
    const base = {
      request: { tip, tree },
      slug: NEW,
      appRoot: REAL,
      workParent: work,
      eventTime: EVENT_TIME,
      lockEgress: null,
      log: () => {},
    };
    const seqLog: string[] = [];
    const sequential = await runContainerGate({
      ...base,
      writtenLineage: written(),
      fetchImpl: codeload(tarball, ["serve"]),
      spawn: scripted(seqLog),
    });
    expect(sequential.summary).toMatchObject({ verdict: "pass", reason: null });

    const events: string[] = [];
    const fetchImpl = codeload(tarball, ["serve"], events);
    const prep = startTipPreparation({
      request: { tip, tree },
      workParent: work,
      fetchImpl,
      log: () => {},
    });
    void prep.outcome.then(() => events.push("prepared"));
    await cli(300);
    events.push("cli-exit");
    const lines: string[] = [];
    const ovLog: string[] = [];
    const overlapped = await runContainerGate({
      ...base,
      writtenLineage: written(),
      fetchImpl: codeload(tarball, []), // must not be used: T is already restored
      preparation: prep,
      spawn: scripted(ovLog),
      log: (l) => lines.push(l),
    });
    // the fetch (and here the whole restore) happened before the CLI ended
    expect(events.indexOf("fetch:serve")).toBeLessThan(events.indexOf("cli-exit"));
    expect(fetchImpl.urls).toEqual([tarballUrl(tip)]);
    expect(lines.join("")).toMatch(/waited \d+ ms for T after the CLI/);
    // same verdict bytes, same gate commands, same summary apart from timings
    expect(JSON.stringify(overlapped.verdict)).toBe(JSON.stringify(sequential.verdict));
    // (the commands name the gate's own temporary directory)
    const tmp = (l: string) =>
      l.replace(/paperpilot-gate-[^/]+\/paperpilot-gate\.[^/]+/g, "<gate>");
    expect(ovLog.map(tmp)).toEqual(seqLog.map(tmp));
    expect(ovLog.length).toBeGreaterThan(3);
    const strip = (s: Record<string, unknown>) => {
      // #921: and how the preparation ran (overlap / wait_ms)
      const {
        ms: _ms,
        fetch_ms: _f,
        restore_ms: _r,
        gate_ms: _g,
        overlap: _o,
        wait_ms: _w,
        ...rest
      } = s;
      return rest;
    };
    expect(strip({ ...overlapped.summary })).toEqual(strip({ ...sequential.summary }));
    expect(overlapped.summary.fetch_ms).not.toBeNull();
    expect(overlapped.summary.restore_ms).not.toBeNull();
    expect(JSON.stringify(overlapped.release?.draft)).toBe(
      JSON.stringify(sequential.release?.draft),
    );
    expect(readdirSync(work)).toEqual([]);
  });

  it("the egress is locked only after the preparation finished and before every gate command", async () => {
    const { tip, tree, tarball } = makeTip();
    const work = join(dir, "w");
    mkdirSync(work);
    const events: string[] = [];
    const prep = startTipPreparation({
      request: { tip, tree },
      workParent: work,
      fetchImpl: codeload(tarball, ["serve"], events),
      log: () => {},
    });
    let settled = false;
    void prep.outcome.then(() => {
      settled = true;
      events.push("prepared");
    });
    // the gate is called right away (a CLI that ended before T was restored)
    const r = await runContainerGate({
      request: { tip, tree },
      writtenLineage: written(),
      slug: NEW,
      appRoot: REAL,
      workParent: work,
      eventTime: EVENT_TIME,
      preparation: prep,
      spawn: scripted([], events),
      lockEgress: async () => {
        expect(settled).toBe(true);
        events.push("lock");
        return true;
      },
      log: () => {},
    });
    expect(r.summary).toMatchObject({ verdict: "pass", reason: null });
    const lock = events.indexOf("lock");
    expect(lock).toBeGreaterThan(events.indexOf("prepared"));
    expect(events.indexOf("prepared")).toBeGreaterThan(events.indexOf("fetch:body-done"));
    expect(events.slice(0, lock)).not.toContain("command");
    expect(events.slice(lock + 1).length).toBeGreaterThan(0);
    expect(events.slice(lock + 1).every((e) => e === "command")).toBe(true);
    // a refused lock still runs no command after an overlapped preparation
    events.length = 0;
    const refused = await runContainerGate({
      request: { tip, tree },
      writtenLineage: written(),
      slug: NEW,
      appRoot: REAL,
      workParent: work,
      eventTime: EVENT_TIME,
      preparation: startTipPreparation({
        request: { tip, tree },
        workParent: work,
        fetchImpl: codeload(tarball, ["serve"]),
        log: () => {},
      }),
      spawn: scripted([], events),
      lockEgress: async () => false,
      log: () => {},
    });
    expect(refused.summary).toMatchObject({ verdict: "error", reason: "egress_lock_failed" });
    expect(events).not.toContain("command");
    expect(readdirSync(work)).toEqual([]);
  });

  it("an overlapped fetch that failed or timed out is retried once after the CLI; twice failed is fetch_failed", async () => {
    const { tip, tree, tarball } = makeTip();
    const work = join(dir, "w");
    mkdirSync(work);
    const gateWith = async (answers: Answer[]) => {
      const fetchImpl = codeload(tarball, answers);
      const lines: string[] = [];
      const prep = startTipPreparation({
        request: { tip, tree },
        workParent: work,
        fetchImpl,
        limits: { fetchTimeoutMs: 300 },
        log: () => {},
      });
      const r = await runContainerGate({
        request: { tip, tree },
        writtenLineage: written(),
        slug: NEW,
        appRoot: REAL,
        workParent: work,
        eventTime: EVENT_TIME,
        fetchImpl,
        preparation: prep,
        spawn: scripted([]),
        lockEgress: null,
        limits: { fetchTimeoutMs: 300 },
        log: (l) => lines.push(l),
      });
      return { r, fetchImpl, lines: lines.join("") };
    };
    for (const first of [503, "hang"] as Answer[]) {
      const ok = await gateWith([first, "serve"]);
      expect(ok.r.summary, String(first)).toMatchObject({ verdict: "pass", reason: null });
      expect(ok.fetchImpl.urls).toEqual([tarballUrl(tip), tarballUrl(tip)]);
      expect(ok.lines).toMatch(/retrying once/);
      expect(ok.r.summary.fetch_ms).not.toBeNull();
    }
    const twice = await gateWith([503, "hang"]);
    expect(twice.r).toMatchObject({
      verdict: null,
      release: null,
      summary: { verdict: "error", reason: "fetch_failed", fetch_ms: null, restore_ms: null },
    });
    expect(twice.fetchImpl.urls).toHaveLength(2);
    expect(readdirSync(work)).toEqual([]);
  });

  it("an overlapped tree mismatch is never retried and never gated", async () => {
    const { tip, tarball } = makeTip();
    const work = join(dir, "w");
    mkdirSync(work);
    const fetchImpl = codeload(tarball, ["serve", "serve"]);
    const events: string[] = [];
    const request = { tip, tree: "f".repeat(40) };
    const r = await runContainerGate({
      request,
      writtenLineage: written(),
      slug: NEW,
      appRoot: REAL,
      workParent: work,
      eventTime: EVENT_TIME,
      fetchImpl,
      preparation: startTipPreparation({ request, workParent: work, fetchImpl, log: () => {} }),
      spawn: scripted([], events),
      lockEgress: async () => {
        events.push("lock");
        return true;
      },
      log: () => {},
    });
    expect(r).toMatchObject({
      verdict: null,
      summary: { verdict: "error", reason: "tree_mismatch" },
    });
    expect(fetchImpl.urls).toHaveLength(1);
    expect(events).toEqual([]);
    expect(readdirSync(work)).toEqual([]);
  });

  it("a CLI that wrote no lineage aborts the running fetch: no_output, no lock, nothing on disk", async () => {
    const { tip, tree, tarball } = makeTip();
    const work = join(dir, "w");
    mkdirSync(work);
    const fetchImpl = codeload(tarball, ["hang"]);
    const prep: TipPreparation = startTipPreparation({
      request: { tip, tree },
      workParent: work,
      fetchImpl,
      log: () => {},
    });
    await cli(100);
    expect(fetchImpl.signals).toHaveLength(1);
    expect(fetchImpl.signals[0]?.aborted).toBe(false);
    const events: string[] = [];
    const t0 = Date.now();
    const r = await runContainerGate({
      request: { tip, tree },
      writtenLineage: null,
      slug: null,
      appRoot: REAL,
      workParent: work,
      preparation: prep,
      spawn: scripted([], events),
      lockEgress: async () => {
        events.push("lock");
        return true;
      },
      log: () => {},
    });
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(r).toMatchObject({
      verdict: null,
      summary: {
        verdict: "error",
        reason: "no_output",
        tarball_bytes: null,
        fetch_ms: null,
        restore_ms: null,
        gate_ms: null,
      },
    });
    expect(fetchImpl.signals[0]?.aborted).toBe(true);
    expect((await prep.outcome).ok).toBe(false);
    expect(fetchImpl.urls).toHaveLength(1);
    expect(events).toEqual([]);
    expect(readdirSync(work)).toEqual([]);
  });

  it("an aborted preparation ends as cancelled (fetch_failed) and leaves its directory to the caller", async () => {
    const { tip, tree, tarball } = makeTip();
    const work = join(dir, "w");
    mkdirSync(work);
    const prep = startTipPreparation({
      request: { tip, tree },
      workParent: work,
      fetchImpl: codeload(tarball, ["serve"]),
      log: () => {},
    });
    prep.abort();
    const outcome = await prep.outcome;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toMatchObject({ reason: "fetch_failed" });
    rmSync(prep.dir, { recursive: true, force: true });
    expect(readdirSync(work)).toEqual([]);
  });

  it("the wrapper's start: null without a gate, null (not a rejection) when the gate module fails", async () => {
    const lines: string[] = [];
    expect(await beginTipPreparation(null, dir)).toBeNull();
    expect(
      await beginTipPreparation(
        { tip: "a".repeat(40), tree: "b".repeat(40) },
        dir,
        async () => {
          throw new Error("module not found");
        },
        (l) => lines.push(l),
      ),
    ).toBeNull();
    expect(lines.join("")).toMatch(/could not start alongside the CLI/);
    const started: Array<{ request: unknown; workParent: string }> = [];
    const fake: TipPreparation = { outcome: new Promise(() => {}), dir: "", abort: () => {} };
    const got = await beginTipPreparation(
      { tip: "a".repeat(40), tree: "b".repeat(40) },
      dir,
      async () => ({
        startTipPreparation: (o) => {
          started.push(o);
          return fake;
        },
        OVERLAPPED_PREPARATION: { startDelayMs: 7, lowPriority: true },
      }),
      () => {},
      {},
    );
    expect(got).toBe(fake);
    // #921: the overlapped start is delayed and low priority
    expect(started).toEqual([
      {
        request: { tip: "a".repeat(40), tree: "b".repeat(40) },
        workParent: dir,
        startDelayMs: 7,
        lowPriority: true,
      },
    ]);
  });
});
