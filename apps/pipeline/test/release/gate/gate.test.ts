/**
 * design 57 §6 (#796, stage 3 PR5): the Container gate on a temp git repo
 * seeded with real themes and the real policy / audit fixtures (copied),
 * with a scripted spawner for the CLIs (the real CLIs run in
 * `test/system/gateParity.system.test.ts`, against today's promote).
 *
 * Paths are built from the served-path constants on purpose: this file must
 * not be picked up as a data test by `selectDataOnlyTests` (it builds its own
 * repos and never reads the published tree).
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getRepoRoot } from "@paperpilot/core";
import { isPublisherAppIdentity, PUBLISHER_APP_BOT_LOGIN } from "@paperpilot/core/publisher-app";
import { servedFilesDigestText } from "@paperpilot/core/served-paths";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  auditedChangeFailures,
  auditedThemeSlugs,
  auditedTierFailures,
  candidateShape,
  duplicateFixtureFailures,
  GATE_VERDICT_SCHEMA,
  GateUsageError,
  type GateVerdict,
  isAuditBoundPath,
  reauditedSlugs,
  removedByOf,
  runGate,
  timestampFailures,
  unservedAuditedFailures,
} from "../../../src/release/gate/gate.js";
import { main as gateCliMain, parseGateArgs } from "../../../src/release/gate/gateCli.js";
import {
  type Command,
  type SpawnFn,
  VALIDATE_BUNDLE_COMMAND,
  WEB_BUILD_COMMAND,
} from "../../../src/release/promoteHooks.js";
import { PUBLISHED_PREFIX, THEMES_PREFIX } from "../../../src/release/version/servedPaths.js";
import { plantFastRcnnPair } from "../support/samePaperNodes.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const REAL = getRepoRoot();
const UNAUDITED = "chain-of-thought-prompting";
const AUDITED = "flash-attention";
const NEW = "brand-new-gate-theme";
const QUALITY = `${PUBLISHED_PREFIX}lineage-quality-v1.json`;
const AGGREGATES = [
  `${THEMES_PREFIX}themes-manifest.json`,
  `${THEMES_PREFIX}_quality.json`,
  QUALITY,
];
/**
 * The unit repo's tip carries the REAL quality table, whose as_of moves with
 * every publish; a fixed event time falls behind it (design 57 §3.4 then takes
 * the tip's as_of). So the event is one day after the real as_of (#1082).
 */
const secondsUtc = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const EVENT_MS =
  Date.parse(JSON.parse(readFileSync(join(REAL, QUALITY), "utf-8")).as_of) + 86_400_000;
const EVENT = secondsUtc(EVENT_MS);
/** The injected clock: one minute after the event. */
const NOW_MS = EVENT_MS + 60_000;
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
let candidate: string;
let tip: string;

const lineage = (slug: string) => `${THEMES_PREFIX}${slug}/lineage.json`;
const feed = (slug: string) => `${THEMES_PREFIX}${slug}/feed.xml`;

function g(...args: string[]): string {
  const r = spawnSync("git", args, { cwd: repo, env: GIT_ENV, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function put(root: string, rel: string, text: string | Buffer): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
}

/** Keep only the given audited themes' `theme:` entries of the repo's audit fixture. */
function trimFixtureTo(root: string, slugs: readonly string[]): void {
  const rel = "data/config/lineage-audit-fixtures-v1.json";
  const doc = JSON.parse(readFileSync(join(root, rel), "utf-8"));
  doc.collections = doc.collections.filter(
    (c: { collection_id: string }) =>
      !c.collection_id.startsWith("theme:") || slugs.includes(c.collection_id.slice(6)),
  );
  writeFileSync(join(root, rel), `${JSON.stringify(doc, null, 2)}\n`);
}

function realFile(rel: string): Buffer {
  return readFileSync(join(REAL, rel));
}

/** A scripted spawner: records every command, answers by the CLI it names. */
function scripted(log: string[], answer: (cmd: Command, cwd: string) => number = () => 0): SpawnFn {
  return (cmd, { cwd }) => {
    log.push(cmd.join(" "));
    return { exitCode: answer(cmd, cwd) };
  };
}

const cli = (cmd: Command): string =>
  (cmd.find((a) => a.endsWith(".ts")) ?? cmd.join(" ")).split("/").pop() ?? "";

function gate(spawn: SpawnFn, over: Partial<Parameters<typeof runGate>[0]> = {}) {
  return runGate({
    repo,
    tip,
    base: tip,
    candidateDir: candidate,
    allowedPaths: [`${THEMES_PREFIX}${NEW}`],
    eventTime: EVENT,
    spawn,
    workDir: dir,
    now: () => new Date(NOW_MS),
    log: () => {},
    ...over,
  });
}

function failed(v: GateVerdict): Array<[string | null, string]> {
  return failedOf(v.failures);
}

function failedOf(fs: GateVerdict["failures"]): Array<[string | null, string]> {
  return fs.map((f) => [f.slug, f.gate]);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gate-unit-"));
  repo = join(dir, "repo");
  candidate = join(dir, "candidate");
  mkdirSync(repo);
  mkdirSync(candidate);
  g("init", "-q", "--initial-branch=develop");
  cpSync(join(REAL, "data", "config"), join(repo, "data", "config"), { recursive: true });
  // #884: G4(b) binds every audited theme of the fixture, so it lists only
  // the audited theme this repo serves (the others are not copied).
  trimFixtureTo(repo, [AUDITED]);
  for (const rel of [
    lineage(UNAUDITED),
    feed(UNAUDITED),
    lineage(AUDITED),
    feed(AUDITED),
    ...AGGREGATES,
  ]) {
    put(repo, rel, realFile(rel));
  }
  g("add", "-A");
  g("commit", "-qm", "T");
  tip = g("rev-parse", "HEAD");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("runGate: a passing candidate", () => {
  it("#570: reports each stage's ms once, G1..G10; the verdict carries none of it", async () => {
    put(candidate, lineage(NEW), realFile(lineage(UNAUDITED)));
    put(candidate, feed(NEW), realFile(feed(UNAUDITED)));
    const stages: Array<[string, number]> = [];
    const v = await gate(scripted([]), { onStage: (id, ms) => stages.push([id, ms]) });
    expect(v.verdict).toBe("pass");
    expect(stages.map(([id]) => id).sort()).toEqual(
      ["G1", "G10", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9"].sort(),
    );
    for (const [, ms] of stages) expect(ms).toBeGreaterThanOrEqual(0);
    expect(Object.keys(v)).not.toContain("stages_ms");
  });

  it("runs G1..G10 in order, defers the web build and bundle, and hashes every served path", async () => {
    put(candidate, lineage(NEW), realFile(lineage(UNAUDITED)));
    put(candidate, feed(NEW), realFile(feed(UNAUDITED)));
    const log: string[] = [];
    const v = await gate(scripted(log));
    expect(v.failures).toEqual([]);
    expect(v.verdict).toBe("pass");
    expect(v.schema).toBe(GATE_VERDICT_SCHEMA);
    expect(v.gates.map((x) => x.status)).toEqual(Array(10).fill("passed"));
    expect(v.as_of).toBe(EVENT);
    expect(v.as_of_inputs?.tip_as_of).toBe(JSON.parse(realFile(QUALITY).toString()).as_of);
    expect(v.changed).toBe(true);
    expect(v.tree).toMatch(/^[0-9a-f]{40}$/);
    // the data-only table minus rows 1 and 8 (D-56-13 ★a), rows 3/4 rebuilt for G8/G9
    expect(log.map((c) => c.split(" ").slice(0, 4).join(" "))).toEqual([
      "pnpm install --frozen-lockfile --offline",
      "pnpm exec tsx apps/pipeline/src/lineage/theme/generateThemesManifestCli.ts",
      "pnpm exec tsx apps/pipeline/src/lineage/theme/computeThemeQualityCli.ts",
      "pnpm exec tsx apps/pipeline/src/lineage/quality/buildLineageQualityCli.ts",
      "pnpm exec tsx apps/pipeline/src/lineage/quality/auditLineageQualityCli.ts", // G4(b)
      "pnpm exec tsx apps/pipeline/src/lineage/theme/auditThemeSeedsCli.ts", // G6
      "pnpm exec tsx apps/pipeline/src/release/derived/searchIndexCli.ts", // G6
      "pnpm exec tsx apps/pipeline/src/release/cli.ts", // G9 no-skip-gate
    ]);
    expect(log).toContain(
      `pnpm exec tsx apps/pipeline/src/lineage/theme/computeThemeQualityCli.ts --now ${EVENT}`,
    );
    // The builders, not their literal text: a build-output path spelled out
    // here would make the data-only selector pick this file up (#802).
    expect(v.deferred).toEqual([WEB_BUILD_COMMAND.join(" "), VALIDATE_BUNDLE_COMMAND.join(" ")]);
    const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
    expect(v.files?.[lineage(NEW)]).toBe(sha(realFile(lineage(UNAUDITED))));
    expect(v.files?.[lineage(AUDITED)]).toBe(sha(realFile(lineage(AUDITED))));
    expect(Object.keys(v.files ?? {})).toEqual([...Object.keys(v.files ?? {})].sort());
    for (const p of AGGREGATES) expect(v.files).toHaveProperty([p]);
    // the temporary worktree is gone
    expect(g("worktree", "list").split("\n")).toHaveLength(1);
  });

  it("a candidate equal to T passes with changed=false (PUB-19: nothing to commit)", async () => {
    put(candidate, lineage(UNAUDITED), realFile(lineage(UNAUDITED)));
    const v = await gate(scripted([]), { allowedPaths: [`${THEMES_PREFIX}${UNAUDITED}`] });
    expect(v.verdict).toBe("pass");
    expect(v.changed).toBe(false);
  });

  it("as_of follows T's as_of when it is later than the event time (§3.4)", async () => {
    put(candidate, lineage(NEW), realFile(lineage(UNAUDITED)));
    const tipAsOf = JSON.parse(realFile(QUALITY).toString()).as_of as string;
    const v = await gate(scripted([]), { eventTime: "2026-01-01T00:00:00Z" });
    expect(v.as_of).toBe(tipAsOf);
  });
});

describe("runGate: G1 (the candidate's shape, PUB-05/06/07/18)", () => {
  it("refuses an empty or missing candidate without running anything (PUB-07, #796)", async () => {
    const log: string[] = [];
    let v = await gate(scripted(log));
    expect(v.verdict).toBe("fail");
    expect(v.failures).toEqual([
      { slug: null, gate: "G1", detail: "candidate contains no files (PUB-07)" },
    ]);
    v = await gate(scripted(log), { candidateDir: join(dir, "nope") });
    expect(failed(v)).toEqual([[null, "G1"]]);
    expect(log).toEqual([]);
    expect(v.gates[0]?.status).toBe("failed");
    expect(v.gates.slice(1).every((x) => x.status === "not_run")).toBe(true);
    expect(v.files).toBeNull();
  });

  it("refuses paths outside the allow-list, outside P, aggregates, executables and symlinks", async () => {
    put(candidate, lineage(UNAUDITED), "{}");
    let v = await gate(scripted([]));
    expect(v.failures).toEqual([
      {
        slug: UNAUDITED,
        gate: "G1",
        detail: `candidate path is outside allowlist: ${lineage(UNAUDITED)}`,
      },
    ]);
    rmSync(candidate, { recursive: true });
    put(candidate, `${THEMES_PREFIX}${NEW}/notes.md`, "x");
    v = await gate(scripted([]));
    expect(failed(v)).toEqual([[NEW, "G1"]]);
    rmSync(candidate, { recursive: true });
    put(candidate, AGGREGATES[0]!, "{}");
    v = await gate(scripted([]), { allowedPaths: [THEMES_PREFIX.slice(0, -1)] });
    expect(failed(v)).toEqual([[null, "G1"]]);
    rmSync(candidate, { recursive: true });
    put(candidate, lineage(NEW), realFile(lineage(UNAUDITED)));
    chmodSync(join(candidate, lineage(NEW)), 0o755);
    v = await gate(scripted([]));
    expect(v.failures[0]?.detail).toMatch(/executable/);
    rmSync(candidate, { recursive: true });
    mkdirSync(join(candidate, THEMES_PREFIX, NEW), { recursive: true });
    symlinkSync("/etc/hosts", join(candidate, feed(NEW)));
    v = await gate(scripted([]));
    expect(failed(v)).toEqual([[NEW, "G1"]]);
    expect(v.failures[0]?.detail).toMatch(/symlink/);
  });

  it("candidateShape lists the candidate's files sorted", () => {
    put(candidate, feed(NEW), "<feed/>");
    put(candidate, lineage(NEW), "{}");
    expect(candidateShape(candidate, [`${THEMES_PREFIX}${NEW}`])).toEqual({
      files: [feed(NEW), lineage(NEW)],
      failures: [],
    });
  });
});

describe("runGate: G2..G4 (attributed to the theme, I5)", () => {
  it("G2: a lineage that breaks the contract or is not JSON, or an empty feed, before any CLI runs", async () => {
    const d = JSON.parse(realFile(lineage(UNAUDITED)).toString());
    for (const e of d.edges) e.relation = "cites";
    put(candidate, lineage(NEW), JSON.stringify(d));
    const log: string[] = [];
    let v = await gate(scripted(log));
    expect(new Set(failed(v).map((f) => f.join(":")))).toEqual(new Set([`${NEW}:G2`]));
    expect(log).toEqual([]);
    put(candidate, lineage(NEW), "{not json");
    v = await gate(scripted(log));
    expect(v.failures[0]?.detail).toMatch(/not JSON/);
    put(candidate, lineage(NEW), realFile(lineage(UNAUDITED)));
    put(candidate, feed(NEW), "  \n");
    v = await gate(scripted(log));
    expect(v.failures).toEqual([{ slug: NEW, gate: "G2", detail: `${feed(NEW)}: empty feed` }]);
  });

  it("G2: a new theme with one paper as two nodes fails; a same-title pair only warns (#1081)", async () => {
    const plant = (sameAuthor: boolean) => {
      const d = JSON.parse(realFile(lineage(UNAUDITED)).toString());
      plantFastRcnnPair(d, { sameAuthor });
      put(candidate, lineage(NEW), `${JSON.stringify(d, null, 2)}\n`);
    };
    plant(true);
    let v = await gate(scripted([]));
    expect(failed(v)).toEqual([[NEW, "G2"]]);
    expect(v.failures[0]?.detail).toMatch(/one paper as two nodes: .*"Fast R-CNN"/);
    plant(false);
    const lines: string[] = [];
    v = await gate(scripted([]), { log: (l) => lines.push(l) });
    expect(v.verdict).toBe("pass");
    expect(lines.filter((l) => l.startsWith("::warning::gate: "))).toEqual([
      expect.stringMatching(/possibly one paper as two nodes: .*"Fast R-CNN" \(title-only\)/),
    ]);
  });

  it("G2: a file deleted between the base and T is refused like the data-only check (D-57-15)", async () => {
    const base = tip;
    g("rm", "-q", feed(UNAUDITED));
    g("commit", "-qm", "human PR deletes a feed");
    tip = g("rev-parse", "HEAD");
    put(candidate, lineage(NEW), realFile(lineage(UNAUDITED)));
    const v = await gate(scripted([]), { base });
    expect(v.failures).toEqual([
      { slug: UNAUDITED, gate: "G2", detail: `${feed(UNAUDITED)}: deleted` },
    ]);
  });

  it("G3: a replacement the gate would block, or a shrink, is refused (publish guard)", async () => {
    const allowed = { allowedPaths: [`${THEMES_PREFIX}${UNAUDITED}`] };
    const d = JSON.parse(realFile(lineage(UNAUDITED)).toString());
    d.edges = [];
    put(candidate, lineage(UNAUDITED), JSON.stringify(d));
    let v = await gate(scripted([]), allowed);
    expect(failed(v)).toEqual([[UNAUDITED, "G3"]]);
    expect(v.failures[0]?.detail).toMatch(/would block/);
    const s = JSON.parse(realFile(lineage(UNAUDITED)).toString());
    const keep = new Set<string>([
      s.root,
      ...s.nodes.slice(0, Math.floor(s.nodes.length * 0.4)).map((n: { id: string }) => n.id),
    ]);
    s.nodes = s.nodes.filter((n: { id: string }) => keep.has(n.id));
    s.edges = s.edges.filter(
      (e: { src: string; dst: string }) => keep.has(e.src) && keep.has(e.dst),
    );
    put(candidate, lineage(UNAUDITED), JSON.stringify(s));
    v = await gate(scripted([]), allowed);
    expect(v.failures.map((f) => f.detail)).toEqual([expect.stringMatching(/publish guard/)]);
    expect(failed(v)).toEqual([[UNAUDITED, "G3"]]);
  });

  it("G3 + G4: an audited theme's lineage cannot change; its side files can (#802)", async () => {
    const allowed = { allowedPaths: [`${THEMES_PREFIX}${AUDITED}`] };
    const d = JSON.parse(realFile(lineage(AUDITED)).toString());
    put(candidate, lineage(AUDITED), `${JSON.stringify(d, null, 1)}\n`);
    let v = await gate(scripted([]), allowed);
    expect(failed(v)).toEqual([[AUDITED, "G3"]]);
    rmSync(candidate, { recursive: true });
    // G4(a) binds only lineage.json (the audit fixture's input_sha256):
    // theme-feeds rewrites the side files of every theme weekly.
    put(candidate, feed(AUDITED), "<feed>new</feed>\n");
    put(candidate, `${THEMES_PREFIX}${AUDITED}/new-papers.json`, '{"papers":[]}\n');
    const log: string[] = [];
    v = await gate(scripted(log), allowed);
    expect(v.failures).toEqual([]);
    expect(v.verdict).toBe("pass");
    expect(v.gates.find((x) => x.id === "G4")?.status).toBe("passed");
    expect(log.some((c) => c.includes("auditLineageQualityCli"))).toBe(true);
  });
});

describe("auditedChangeFailures: G4(a) binds lineage.json only (#802)", () => {
  const audited = new Set([AUDITED]);
  const side = ["feed.xml", "new-papers.json", "code-links.json"].map(
    (f) => `${THEMES_PREFIX}${AUDITED}/${f}`,
  );

  it("publish: an audited lineage.json that differs from T is a finding; the side files never are", () => {
    const all = [lineage(AUDITED), ...side, lineage(UNAUDITED)];
    expect(auditedChangeFailures(all, audited, { mode: "publish", changed: () => true })).toEqual([
      {
        slug: AUDITED,
        gate: "G4",
        detail: `${lineage(AUDITED)}: a publish must not change an audited theme's lineage.json`,
      },
    ]);
    expect(auditedChangeFailures(all, audited, { mode: "publish", changed: () => false })).toEqual(
      [],
    );
  });

  it("ingest: theme-feeds' weekly side files pass; lineage.json needs the re-audit PR's fixture change", () => {
    expect(auditedChangeFailures(side, audited, { mode: "ingest" })).toEqual([]);
    expect(
      failedOf(auditedChangeFailures([lineage(AUDITED), ...side], audited, { mode: "ingest" })),
    ).toEqual([[AUDITED, "G4"]]);
    expect(
      auditedChangeFailures([lineage(AUDITED)], audited, {
        mode: "ingest",
        reaudited: new Set([AUDITED]),
      }),
    ).toEqual([]);
  });

  it("the audit fixture binds exactly lineage.json of every audited theme (input_sha256)", () => {
    const doc = JSON.parse(
      readFileSync(join(REAL, "data", "config", "lineage-audit-fixtures-v1.json"), "utf-8"),
    ) as { collections: Array<{ collection_id: string; input_sha256: string }> };
    const themes = doc.collections.filter((c) => c.collection_id.startsWith("theme:"));
    expect(themes.map((c) => c.collection_id.slice("theme:".length)).sort()).toEqual(
      auditedThemeSlugs(REAL),
    );
    expect(themes).toHaveLength(4);
    for (const c of themes) {
      const slug = c.collection_id.slice("theme:".length);
      const bytes = realFile(lineage(slug));
      expect(createHash("sha256").update(bytes).digest("hex"), slug).toBe(c.input_sha256);
      expect(isAuditBoundPath(lineage(slug))).toBe(true);
    }
  });

  it("#897: the repo's own audit fixture passes G4(b)'s fixture checks (one entry per theme, every theme served)", () => {
    // A data-only promote and data-audit do not look at this state, but the
    // gate refuses every publication while it holds: the full test suite
    // (develop's CI) names it first.
    expect(duplicateFixtureFailures(REAL)).toEqual([]);
    const audited = auditedThemeSlugs(REAL);
    expect(audited).not.toEqual([]);
    expect(
      unservedAuditedFailures(audited, (slug) => existsSync(join(REAL, lineage(slug)))),
    ).toEqual([]);
  });

  it("#876 (4): a file added later to an audited directory is not audit-bound (G1/G2 still apply)", () => {
    // Decision (design 57 §12 PR8 (4), ★ do not bind): the fixture's
    // `input_sha256` is lineage.json's hash, so a side file that appears
    // later (theme-feeds adding e.g. a new projection) is checked like any
    // theme's file by G1 (P only, 100644, size) and G2 (contract), never G4(a).
    const later = `${THEMES_PREFIX}${AUDITED}/trending.json`;
    expect(isAuditBoundPath(later)).toBe(false);
    for (const mode of ["publish", "ingest"] as const) {
      expect(auditedChangeFailures([later], audited, { mode, changed: () => true })).toEqual([]);
    }
    // ...but a non-served file added to an audited directory is G1, attributed to the theme.
    put(candidate, `${THEMES_PREFIX}${AUDITED}/notes.md`, "x");
    expect(failedOf(candidateShape(candidate, [`${THEMES_PREFIX}${AUDITED}`]).failures)).toEqual([
      [AUDITED, "G1"],
    ]);
  });

  it("#876 (4): the audit fixture hashes no theme file but lineage.json (widen G4(a) with it)", () => {
    // If a fixture entry ever binds another file (a new `*_sha256` key), this
    // fails: `isAuditBoundPath` and the revert plan's S3 rule must be widened
    // in the same change, or that file could change without a re-audit.
    const doc = JSON.parse(
      readFileSync(join(REAL, "data", "config", "lineage-audit-fixtures-v1.json"), "utf-8"),
    ) as { collections: Array<Record<string, unknown>> };
    for (const c of doc.collections) {
      const keys = Object.keys(c).filter((k) => /sha256/i.test(k));
      expect(keys.sort(), String(c.collection_id)).toEqual(["draft_sha256", "input_sha256"]);
    }
  });
});

describe("runGate: G5..G10 (not attributable, I6)", () => {
  beforeEach(() => {
    put(candidate, lineage(NEW), realFile(lineage(UNAUDITED)));
  });

  it("G5: a failing refresh CLI, or a refresh that writes outside the allow-list", async () => {
    let v = await gate(scripted([], (cmd) => (cli(cmd) === "computeThemeQualityCli.ts" ? 3 : 0)));
    expect(v.failures).toEqual([
      {
        slug: null,
        gate: "G5",
        detail: `\`pnpm exec tsx apps/pipeline/src/lineage/theme/computeThemeQualityCli.ts --now ${EVENT}\` exited 3`,
      },
    ]);
    v = await gate(
      scripted([], (cmd, cwd) => {
        if (cli(cmd) === "buildLineageQualityCli.ts") put(cwd, "data/state/x.json", "{}");
        return 0;
      }),
    );
    expect(failed(v)).toEqual([[null, "G5"]]);
    expect(v.failures[0]?.detail).toMatch(
      /untracked files outside the promotion allowlist: data\/state\/x.json/,
    );
  });

  it("G4(b) in-process (#881): every served audited theme stays audited with golden_fixture passed", async () => {
    const q = JSON.parse(realFile(QUALITY).toString());
    const row = q.collections.find(
      (c: { collection_id: string }) => c.collection_id === `theme:${AUDITED}`,
    );
    expect(row.publication_tier).toBe("audited");
    expect(auditedTierFailures(JSON.stringify(q), [AUDITED])).toEqual([]);
    row.publication_tier = "reviewed";
    expect(auditedTierFailures(JSON.stringify(q), [AUDITED])).toEqual([
      expect.objectContaining({ slug: null, gate: "G4" }),
    ]);
    row.publication_tier = "audited";
    row.audit.checks.find((c: { name: string }) => c.name === "golden_fixture").status = "failed";
    expect(auditedTierFailures(JSON.stringify(q), [AUDITED])[0]?.detail).toMatch(
      /golden_fixture failed/,
    );
    expect(auditedTierFailures(JSON.stringify({ collections: [] }), [AUDITED])[0]?.detail).toMatch(
      /no row/,
    );
    // through the gate: a consistent rebuild that demotes the audited theme
    // (golden_fixture failed → audit failed, tier blocked) fails G4, never attributed
    const demoted = JSON.parse(realFile(QUALITY).toString());
    const r = demoted.collections.find(
      (c: { collection_id: string }) => c.collection_id === `theme:${AUDITED}`,
    );
    r.audit.checks.find((c: { name: string }) => c.name === "golden_fixture").status = "failed";
    r.audit_status = "failed";
    r.publication_tier = "blocked";
    const log: string[] = [];
    const v = await gate(
      scripted(log, (cmd, cwd) => {
        if (cli(cmd) === "buildLineageQualityCli.ts")
          put(cwd, QUALITY, `${JSON.stringify(demoted, null, 2)}\n`);
        return 0;
      }),
    );
    expect(failed(v), JSON.stringify(v.failures)).toEqual([[null, "G4"]]);
    expect(v.failures[0]?.detail).toMatch(new RegExp(`audited theme ${AUDITED}`));
    // the in-process check runs before row 6 (which then is not spawned)
    expect(log.some((c) => c.includes("auditLineageQualityCli"))).toBe(false);
  });

  it("G4(b) row 6 / G6: the audit CLIs of the data-only table", async () => {
    let v = await gate(scripted([], (cmd) => (cli(cmd) === "auditLineageQualityCli.ts" ? 1 : 0)));
    expect(failed(v)).toEqual([[null, "G4"]]);
    v = await gate(scripted([], (cmd) => (cli(cmd) === "searchIndexCli.ts" ? 1 : 0)));
    expect(failed(v)).toEqual([[null, "G6"]]);
    expect(v.gates.find((x) => x.id === "G7")?.status).toBe("not_run");
  });

  it("G7: a candidate generated after its freeze time is refused when T's as_of would hide it", async () => {
    const tipAsOf = JSON.parse(realFile(QUALITY).toString()).as_of as string;
    const d = JSON.parse(realFile(lineage(UNAUDITED)).toString());
    const event = "2026-01-01T00:00:00Z";
    d.meta.generated_at = "2026-01-02T00:00:00Z"; // after the freeze, before T's as_of
    expect(tipAsOf > d.meta.generated_at).toBe(true);
    put(candidate, lineage(NEW), JSON.stringify(d));
    const v = await gate(scripted([]), { eventTime: event });
    expect(failed(v)).toEqual([[NEW, "G7"]]);
  });

  it("G7 reads every row of the rebuilt quality table (timestamp_not_future)", () => {
    const q = {
      collections: [
        {
          collection_id: "theme:a",
          audit: { checks: [{ name: "timestamp_not_future", status: "failed", observed: 1 }] },
        },
        {
          collection_id: "cvpr-2026",
          audit: { checks: [{ name: "timestamp_not_future", status: "failed", observed: 1 }] },
        },
        {
          collection_id: "theme:b",
          audit: { checks: [{ name: "timestamp_not_future", status: "passed" }] },
        },
      ],
    };
    expect(failed({ failures: timestampFailures(JSON.stringify(q)) } as GateVerdict)).toEqual([
      ["a", "G7"],
      [null, "G7"],
    ]);
  });

  it("G9 and G10: a failing no-skip gate; a step that rewrites the staged tree", async () => {
    let v = await gate(scripted([], (cmd) => (cmd.includes("no-skip-gate") ? 1 : 0)));
    expect(failed(v)).toEqual([[null, "G9"]]);
    v = await gate(
      scripted([], (cmd, cwd) => {
        if (cli(cmd) === "auditThemeSeedsCli.ts") put(cwd, feed(NEW), "<feed>rewritten</feed>\n");
        return 0;
      }),
    );
    expect(failed(v)).toEqual([[null, "G10"]]);
  });

  it("refuses a future event time before anything runs (input)", async () => {
    const log: string[] = [];
    const v = await gate(scripted(log), { eventTime: secondsUtc(EVENT_MS + 86_400_000) });
    expect(failed(v)).toEqual([[null, "input"]]);
    expect(log).toEqual([]);
  });

  it("usage errors throw: bad shas, a base that is not an ancestor, no allow-list", async () => {
    await expect(gate(scripted([]), { tip: "x" })).rejects.toBeInstanceOf(GateUsageError);
    await expect(gate(scripted([]), { allowedPaths: [] })).rejects.toBeInstanceOf(GateUsageError);
    g("checkout", "-q", "--orphan", "other");
    g("commit", "-qm", "orphan", "--allow-empty");
    const orphan = g("rev-parse", "HEAD");
    await expect(gate(scripted([]), { base: orphan })).rejects.toThrow(/not an ancestor/);
  });
});

describe("runGate: the ingest form (#880, design 57 §5.2, §6.2)", () => {
  const FIXTURES = "data/config/lineage-audit-fixtures-v1.json";
  const tipAsOf = () => JSON.parse(realFile(QUALITY).toString()).as_of as string;
  const ingestGate = (spawn: SpawnFn, over: Partial<Parameters<typeof runGate>[0]> = {}) =>
    runGate({
      repo,
      tip,
      base: tip,
      mode: "ingest",
      spawn,
      workDir: dir,
      now: () => new Date(NOW_MS),
      log: () => {},
      ...over,
    });
  const commit = (msg: string): string => {
    g("add", "-A");
    g("commit", "-qm", msg);
    tip = g("rev-parse", "HEAD");
    return tip;
  };

  it("no candidate: T with the aggregates rebuilt at T's as_of; nothing to commit", async () => {
    const log: string[] = [];
    const v = await ingestGate(scripted(log));
    expect(v.failures).toEqual([]);
    expect(v).toMatchObject({
      mode: "ingest",
      verdict: "pass",
      cursor: tip,
      event_time: tipAsOf(),
      as_of: tipAsOf(),
      changed: false,
      removed: [],
    });
    expect(v.gates.map((x) => x.status)).toEqual(Array(10).fill("passed"));
    expect(log).toContain(
      `pnpm exec tsx apps/pipeline/src/lineage/theme/computeThemeQualityCli.ts --now ${tipAsOf()}`,
    );
    expect(g("worktree", "list").split("\n")).toHaveLength(1);
  });

  it("a human PR's deletions on T are not refused but recorded in removed (I8); publish refuses them", async () => {
    const base = tip;
    g("rm", "-q", feed(AUDITED), lineage(UNAUDITED), feed(UNAUDITED));
    commit("human PR deletes a feed and a theme");
    const v = await ingestGate(scripted([]), { base });
    expect(v.failures).toEqual([]);
    expect(v.verdict).toBe("pass");
    expect(v.removed).toEqual([feed(AUDITED), lineage(UNAUDITED), feed(UNAUDITED)].sort());
    expect(v.files).not.toHaveProperty([lineage(UNAUDITED)]);
    put(candidate, lineage(NEW), realFile(lineage(UNAUDITED)));
    const pub = await gate(scripted([]), { base });
    expect(pub.mode).toBe("publish");
    expect(failed(pub).map((f) => f[1])).toContain("G2");
  });

  it("G3 on what T changed since the base, attributed to the theme (I5)", async () => {
    const base = tip;
    const d = JSON.parse(realFile(lineage(UNAUDITED)).toString());
    d.edges = [];
    put(repo, lineage(UNAUDITED), JSON.stringify(d));
    commit("regen blocks a theme");
    const v = await ingestGate(scripted([]), { base });
    expect(failed(v)).toEqual([[UNAUDITED, "G3"]]);
  });

  it("G4(a): an audited lineage.json changes only with its fixture entry; then G3 allows the re-audit", async () => {
    const base = tip;
    const bytes = Buffer.from(
      `${JSON.stringify(JSON.parse(realFile(lineage(AUDITED)).toString()), null, 1)}\n`,
    );
    put(repo, lineage(AUDITED), bytes);
    const changedTip = commit("audited lineage changes without a re-audit");
    // G3 sees it first (base..T); on an ingest an audited theme is never attributed (I6)
    let v = await ingestGate(scripted([]), { base });
    expect(failed(v)).toEqual([[null, "G3"]]);
    expect(v.failures[0]?.detail).toMatch(new RegExp(`audited theme ${AUDITED}`));
    // #881: base <= cursor <= T — a cursor behind the base is a usage error
    await expect(ingestGate(scripted([]), { base: changedTip, cursor: base })).rejects.toThrow(
      /not an ancestor of \(or equal to\) the cursor/,
    );
    // #881: the fixture entry changed in cursor..T (reviewed_at only) but its
    // input_sha256 still binds the old bytes: NOT a re-audit, so G3 refuses
    // (never attributed on an ingest)
    const doc = JSON.parse(readFileSync(join(repo, FIXTURES), "utf-8"));
    const entry = doc.collections.find(
      (c: { collection_id: string }) => c.collection_id === `theme:${AUDITED}`,
    );
    entry.reviewed_at = "2026-12-19T00:00:00+09:00";
    put(repo, FIXTURES, `${JSON.stringify(doc, null, 2)}\n`);
    commit("re-audit PR, sha not yet updated");
    v = await ingestGate(scripted([]), { base });
    expect(failed(v)).toEqual([[null, "G3"]]);
    expect(v.failures[0]?.detail).toMatch(new RegExp(`audited theme ${AUDITED}`));
    expect(reauditedSlugs(repo, base, tip, FIXTURES).has(AUDITED)).toBe(false);
    // the human re-audit PR: the fixture entry follows the new bytes
    entry.input_sha256 = createHash("sha256").update(bytes).digest("hex");
    put(repo, FIXTURES, `${JSON.stringify(doc, null, 2)}\n`);
    commit("re-audit");
    v = await ingestGate(scripted([]), { base });
    expect(v.failures).toEqual([]);
    expect(v.verdict).toBe("pass");
  });

  it("G4(a): theme-feeds' side files of an audited theme pass", async () => {
    const base = tip;
    put(repo, feed(AUDITED), "<feed>weekly</feed>\n");
    put(repo, `${THEMES_PREFIX}${AUDITED}/new-papers.json`, '{"papers":[]}\n');
    commit("theme-feeds");
    const v = await ingestGate(scripted([]), { base });
    expect(v.failures).toEqual([]);
    expect(v.verdict).toBe("pass");
  });

  it("G1 (ingest form): a served file on T that is executable is refused, with its theme", async () => {
    const base = tip;
    put(repo, feed(UNAUDITED), "<feed>x</feed>\n");
    g("add", "-A");
    g("update-index", "--chmod=+x", feed(UNAUDITED));
    g("commit", "-qm", "exec bit");
    tip = g("rev-parse", "HEAD");
    const v = await ingestGate(scripted([]), { base });
    expect(failed(v)).toEqual([[UNAUDITED, "G1"]]);
    expect(v.failures[0]?.detail).toMatch(/mode 100755/);
  });

  it("refuses a candidate, an event time or a non-ancestor cursor; a tip without as_of is an input failure", async () => {
    put(candidate, lineage(NEW), realFile(lineage(UNAUDITED)));
    await expect(ingestGate(scripted([]), { candidateDir: candidate })).rejects.toBeInstanceOf(
      GateUsageError,
    );
    await expect(ingestGate(scripted([]), { eventTime: EVENT })).rejects.toBeInstanceOf(
      GateUsageError,
    );
    await expect(gate(scripted([]), { cursor: tip })).rejects.toBeInstanceOf(GateUsageError);
    const base = tip;
    g("rm", "-q", QUALITY);
    commit("no quality table");
    const log: string[] = [];
    const v = await ingestGate(scripted(log), { base });
    expect(failed(v)).toEqual([[null, "input"]]);
    expect(log).toEqual([]);
    g("checkout", "-q", "--orphan", "other");
    g("commit", "-qm", "orphan", "--allow-empty");
    const orphan = g("rev-parse", "HEAD");
    await expect(ingestGate(scripted([]), { tip: base, base, cursor: orphan })).rejects.toThrow(
      /cursor .* is not an ancestor/,
    );
  });

  it("the publish verdict carries mode publish, no cursor and an empty removed", async () => {
    put(candidate, lineage(NEW), realFile(lineage(UNAUDITED)));
    const v = await gate(scripted([]));
    expect(v).toMatchObject({
      mode: "publish",
      cursor: null,
      removed: [],
      removed_by: [],
      event_time: EVENT,
    });
  });

  // #884 §5 (#881 review): G4(b) binds every audited theme of the fixture.
  const dropFixtureEntry = (slug: string): void => {
    const doc = JSON.parse(readFileSync(join(repo, FIXTURES), "utf-8"));
    doc.collections = doc.collections.filter(
      (c: { collection_id: string }) => c.collection_id !== `theme:${slug}`,
    );
    put(repo, FIXTURES, `${JSON.stringify(doc, null, 2)}\n`);
  };

  it("#884 G4(b): deleting an audited theme while its fixture entry stays fails (not attributable)", async () => {
    const base = tip;
    g("rm", "-q", lineage(AUDITED), feed(AUDITED));
    commit("human PR deletes an audited theme, fixture left behind");
    // cursor = base: G4(a) sees the deletion in cursor..T, and G4(b) the missing theme
    const v = await ingestGate(scripted([]), { base });
    expect(v.verdict).toBe("fail");
    expect(failedOf(v.failures)).toEqual([
      [null, "G4"],
      [null, "G4"],
    ]);
    // cursor = T (the deletion is not in cursor..T): G4(a) is silent, G4(b) still binds it
    const c = await ingestGate(scripted([]), { base, cursor: tip });
    expect(c.verdict).toBe("fail");
    expect(failed(c)).toEqual([[null, "G4"]]);
    expect(c.failures[0]?.detail).toMatch(
      new RegExp(`audited theme ${AUDITED} .*not served.*fixture entry`),
    );
    // the correct human deletion also removes the fixture entry: passes, recorded in removed
    dropFixtureEntry(AUDITED);
    commit("human PR removes the fixture entry too");
    for (const cursor of [base, tip]) {
      const w = await ingestGate(scripted([]), { base, cursor });
      expect(w.failures).toEqual([]);
      expect(w.verdict).toBe("pass");
      expect(w.removed).toEqual([feed(AUDITED), lineage(AUDITED)].sort());
    }
  });

  it("#884: a fixture with two entries for the same theme fails G4 (publish and ingest)", async () => {
    const doc = JSON.parse(readFileSync(join(repo, FIXTURES), "utf-8"));
    const entry = doc.collections.find(
      (c: { collection_id: string }) => c.collection_id === `theme:${AUDITED}`,
    );
    doc.collections.push({ ...entry, input_sha256: "0".repeat(64) });
    put(repo, FIXTURES, `${JSON.stringify(doc, null, 2)}\n`);
    const base = tip;
    commit("duplicate fixture entry");
    const v = await ingestGate(scripted([]), { base });
    expect(v.verdict).toBe("fail");
    expect(failed(v)).toContainEqual([null, "G4"]);
    expect(v.failures.map((f) => f.detail).join("\n")).toMatch(
      new RegExp(`lists theme:${AUDITED} 2 times`),
    );
    put(candidate, lineage(NEW), realFile(lineage(UNAUDITED)));
    const pub = await gate(scripted([]));
    expect(pub.verdict).toBe("fail");
    expect(failed(pub)).toContainEqual([null, "G4"]);
    expect(auditedThemeSlugs(repo)).toEqual([AUDITED]);
  });

  it("#884: removed_by names the commit that deleted each removed path (and the first-parent commit that landed it)", async () => {
    const base = tip;
    const as = (name: string, email: string, ...args: string[]): string => {
      const r = spawnSync("git", args, {
        cwd: repo,
        env: { ...GIT_ENV, GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email },
        encoding: "utf-8",
      });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
      return r.stdout.trim();
    };
    // a linear human commit deletes a feed
    g("rm", "-q", feed(UNAUDITED));
    as("Alice", "alice@example.com", "commit", "-qm", "human: delete a feed");
    const linear = g("rev-parse", "HEAD");
    // a side branch deletes a theme's lineage, merged with a merge commit
    g("checkout", "-q", "-b", "side");
    g("rm", "-q", lineage(UNAUDITED));
    as("Bob", "bob@example.com", "commit", "-qm", "side: delete a theme");
    const sideCommit = g("rev-parse", "HEAD");
    g("checkout", "-q", "develop");
    put(repo, feed(AUDITED), "<feed>weekly</feed>\n");
    commit("theme-feeds meanwhile");
    as("Carol", "carol@example.com", "merge", "-q", "--no-ff", "side", "-m", "Merge PR (side)");
    tip = g("rev-parse", "HEAD");
    const v = await ingestGate(scripted([]), { base });
    expect(v.failures).toEqual([]);
    expect(v.removed).toEqual([feed(UNAUDITED), lineage(UNAUDITED)].sort());
    expect(v.removed_by).toEqual(
      [
        {
          path: feed(UNAUDITED),
          commit: { sha: linear, author: "Alice", author_email: "alice@example.com", app: false },
          landed: { sha: linear, author: "Alice", author_email: "alice@example.com", app: false },
          app: false,
        },
        {
          path: lineage(UNAUDITED),
          commit: { sha: sideCommit, author: "Bob", author_email: "bob@example.com", app: false },
          landed: { sha: tip, author: "Carol", author_email: "carol@example.com", app: false },
          app: false,
        },
      ].sort((a, b) => (a.path < b.path ? -1 : 1)),
    );
  });

  it("#958 (D-57-15): removed_by marks a deletion made by the Publisher App (author or committer)", async () => {
    const base = tip;
    const asIdentity = (env: Record<string, string>, ...args: string[]): void => {
      const r = spawnSync("git", args, {
        cwd: repo,
        env: { ...GIT_ENV, ...env },
        encoding: "utf-8",
      });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    };
    // The App authors and commits (the Git Data API form).
    g("rm", "-q", feed(UNAUDITED));
    asIdentity(
      {
        GIT_AUTHOR_NAME: PUBLISHER_APP_BOT_LOGIN,
        GIT_AUTHOR_EMAIL: `123+${PUBLISHER_APP_BOT_LOGIN}@users.noreply.github.com`,
        GIT_COMMITTER_NAME: PUBLISHER_APP_BOT_LOGIN,
        GIT_COMMITTER_EMAIL: `123+${PUBLISHER_APP_BOT_LOGIN}@users.noreply.github.com`,
      },
      "commit",
      "-qm",
      "app deletes a feed",
    );
    const byApp = g("rev-parse", "HEAD");
    // A human author, committed by the App (only the committer is the bot's noreply address).
    g("rm", "-q", lineage(UNAUDITED));
    asIdentity(
      {
        GIT_AUTHOR_NAME: "Dave",
        GIT_AUTHOR_EMAIL: "dave@example.com",
        GIT_COMMITTER_NAME: "someone",
        GIT_COMMITTER_EMAIL: `456+${PUBLISHER_APP_BOT_LOGIN}@users.noreply.github.com`,
      },
      "commit",
      "-qm",
      "committed by the app",
    );
    const committedByApp = g("rev-parse", "HEAD");
    tip = committedByApp;
    const v = await ingestGate(scripted([]), { base });
    const by = new Map((v.removed_by ?? []).map((r) => [r.path, r]));
    expect(by.get(feed(UNAUDITED))).toMatchObject({
      app: true,
      commit: { sha: byApp, author: PUBLISHER_APP_BOT_LOGIN, app: true },
    });
    expect(by.get(lineage(UNAUDITED))).toMatchObject({
      app: true,
      commit: { sha: committedByApp, author: "Dave", app: true },
    });
    // A look-alike name is not the App.
    expect(isPublisherAppIdentity("paperpilot-publisher[bot]", "x@example.com")).toBe(false);
    expect(
      isPublisherAppIdentity("human", `${PUBLISHER_APP_BOT_LOGIN}@users.noreply.github.com.evil`),
    ).toBe(false);
  });

  describe("#897: removed_by.commit after an earlier deletion was reverted", () => {
    const path = lineage(UNAUDITED);
    const del = (message: string): string => {
      g("rm", "-q", path);
      return commit(message);
    };
    const restore = (): string => {
      put(repo, path, realFile(path));
      return commit("restore the theme");
    };
    /** Merges `side` into develop; `evil`: the merge commit itself drops the path. */
    const merge = (evil: boolean): string => {
      g("checkout", "-q", "develop");
      g("merge", "-q", "--no-ff", "--no-commit", "side");
      if (evil) g("rm", "-q", "-f", "--ignore-unmatch", path);
      return commit("Merge side");
    };
    const shas = (base: string) =>
      removedByOf(repo, base, tip, [path]).map((r) => [r.commit?.sha, r.landed?.sha]);

    it("deleted and restored on develop, then dropped by a merge itself: the merge", () => {
      const base = tip;
      g("checkout", "-q", "-b", "side");
      put(repo, feed(AUDITED), "<feed>side</feed>\n");
      commit("side: unrelated");
      g("checkout", "-q", "develop");
      del("old deletion, reverted next");
      restore();
      const evil = merge(true);
      expect(shas(base)).toEqual([[evil, evil]]);
    });

    it("deleted and restored on the merged branch, then dropped by the merge itself: the merge", () => {
      const base = tip;
      g("checkout", "-q", "-b", "side");
      del("side: old deletion, reverted next");
      restore();
      put(repo, feed(AUDITED), "<feed>side</feed>\n");
      commit("side: unrelated");
      const evil = merge(true);
      expect(shas(base)).toEqual([[evil, evil]]);
    });

    it("the merge takes the absence of a branch that forked while it was deleted: the merge", () => {
      const base = tip;
      del("old deletion, reverted next");
      g("checkout", "-q", "-b", "side");
      put(repo, feed(AUDITED), "<feed>side</feed>\n");
      commit("side: unrelated");
      g("checkout", "-q", "develop");
      restore();
      const evil = merge(true);
      expect(shas(base)).toEqual([[evil, evil]]);
    });

    it("deleted and restored on develop, then deleted in a merged PR: the PR's commit", () => {
      const base = tip;
      del("old deletion, reverted next");
      restore();
      g("checkout", "-q", "-b", "side");
      const pr = del("side: delete the theme");
      g("checkout", "-q", "develop");
      put(repo, feed(AUDITED), "<feed>meanwhile</feed>\n");
      commit("theme-feeds meanwhile");
      const landed = merge(false);
      expect(shas(base)).toEqual([[pr, landed]]);
    });

    it("dropped by a merge inside the PR, after a reverted deletion there: that inner merge", () => {
      const base = tip;
      g("checkout", "-q", "-b", "inner");
      put(repo, feed(AUDITED), "<feed>inner</feed>\n");
      commit("inner: unrelated");
      g("checkout", "-q", "develop");
      g("checkout", "-q", "-b", "side");
      del("side: old deletion, reverted next");
      restore();
      g("merge", "-q", "--no-ff", "--no-commit", "inner");
      g("rm", "-q", "-f", path);
      const innerMerge = commit("side: merge inner and drop the theme");
      const landed = merge(false);
      expect(shas(base)).toEqual([[innerMerge, landed]]);
    });

    it("deleted, restored and deleted again by plain commits: the last deletion", () => {
      const base = tip;
      del("old deletion, reverted next");
      restore();
      const last = del("delete again");
      expect(shas(base)).toEqual([[last, last]]);
    });
  });
});

describe("gateCli", () => {
  it("--mode ingest: no candidate flags; exits 0 with the ingest verdict", async () => {
    expect(() =>
      parseGateArgs(["--mode", "x", "--repo", "r", "--tip", "t", "--base", "b"]),
    ).toThrow(/--mode must be/);
    const ingestArgv = ["--mode", "ingest", "--repo", repo, "--tip", tip, "--base", tip];
    expect(parseGateArgs(ingestArgv)).toMatchObject({ mode: "ingest", cursor: null });
    expect(() => parseGateArgs([...ingestArgv, "--candidate", "c"])).toThrow(/takes no/);
    expect(() => parseGateArgs([...ingestArgv, "--event-time", EVENT])).toThrow(/takes no/);
    expect(() =>
      parseGateArgs(["--repo", "r", "--tip", "t", "--base", "b", "--cursor", "c"]),
    ).toThrow(/--cursor is for --mode ingest/);
    const out = join(dir, "ingest.json");
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(
        await gateCliMain(
          [...ingestArgv, "--cursor", tip, "--out", out, "--work-dir", dir],
          scripted([]),
        ),
      ).toBe(0);
      expect(JSON.parse(readFileSync(out, "utf-8"))).toMatchObject({
        mode: "ingest",
        verdict: "pass",
        cursor: tip,
        removed: [],
      });
    } finally {
      write.mockRestore();
      err.mockRestore();
    }
  });

  it("parses its flags and exits 0 / 1 / 2 with the verdict on stdout", async () => {
    expect(() => parseGateArgs(["--repo"])).toThrow(/needs a value/);
    expect(() => parseGateArgs(["--repo", "r"])).toThrow(/missing --tip/);
    put(candidate, lineage(NEW), realFile(lineage(UNAUDITED)));
    const out = join(dir, "verdict.json");
    const argv = [
      "--repo",
      repo,
      "--tip",
      tip,
      "--base",
      tip,
      "--candidate",
      candidate,
      "--allowed",
      `${THEMES_PREFIX}${NEW}`,
      "--event-time",
      EVENT,
      "--out",
      out,
      "--work-dir",
      dir,
    ];
    vi.useFakeTimers({ toFake: ["Date"] }); // the CLI takes no clock: it reads Date
    vi.setSystemTime(NOW_MS);
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(await gateCliMain(argv, scripted([]))).toBe(0);
      expect(JSON.parse(readFileSync(out, "utf-8")).verdict).toBe("pass");
      expect(
        await gateCliMain(
          argv,
          scripted([], (c) => (cli(c) === "auditThemeSeedsCli.ts" ? 1 : 0)),
        ),
      ).toBe(1);
      expect(JSON.parse(readFileSync(out, "utf-8")).failures[0].gate).toBe("G6");
      expect(await gateCliMain(["--repo", repo], scripted([]))).toBe(2);
      expect(await gateCliMain([...argv.slice(0, 3), "zz", ...argv.slice(4)], scripted([]))).toBe(
        2,
      );
    } finally {
      vi.useRealTimers();
      write.mockRestore();
      err.mockRestore();
    }
  });
});

describe("#884: files_sha256 binds the verdict to the served bytes", () => {
  it("is the sha256 of servedFilesDigestText(files); null on failure", async () => {
    put(candidate, lineage(NEW), realFile(lineage(UNAUDITED)));
    const v = await gate(scripted([]));
    expect(v.verdict).toBe("pass");
    const want = createHash("sha256")
      .update(servedFilesDigestText(v.files ?? {}))
      .digest("hex");
    expect(v.files_sha256).toBe(want);
    const bad = await gate(scripted([], (c) => (cli(c) === "auditThemeSeedsCli.ts" ? 1 : 0)));
    expect(bad.verdict).toBe("fail");
    expect(bad.files_sha256).toBeNull();
  });
});
