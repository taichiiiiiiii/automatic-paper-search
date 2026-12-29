/**
 * design 57 §12 PR5 (#796): the Container gate (`release/gate/gate.ts`)
 * gives the same verdict as today's promote with the data-only table
 * (PUB-70) on the same inputs, and the same bytes when both pass. Both run
 * against the same sandbox repo and its local bare `origin`, with the real
 * refresh CLIs (themes manifest, `_quality.json --now`, quality table) and
 * the real data-only check and audit CLIs.
 *
 * Both arms share ONE spawner that skips only what cannot run in a sandbox
 * and that the gate does not run either: the web build and the bundle
 * validation (deferred to the `pages.yml` deploy, D-56-13 ★a), the selected
 * vitest files (the sandbox has no test directories, so the selection is
 * empty in both arms) and the no-skip gate over those (absent) reports.
 *
 * The fixed candidate sets are the ones design 57 §12 PR5 / §5.6 names
 * (pass, shrink, blocked, audited change, schema violation, outside the
 * allow-list, file deletion) plus the decisions of this PR (an empty
 * candidate, PUB-07; an unchanged candidate, PUB-19; a future freeze time).
 * There is no intended difference any more (#802): G4(a) binds only an
 * audited theme's `lineage.json` (the file the audit fixture's
 * `input_sha256` pins), so a candidate or a theme-feeds-style commit that
 * changes only an audited theme's side files passes both arms.
 *
 * Each failing case also pins WHERE promote failed (the error substring and
 * the table it was in), so a fixture cannot pass by failing for an
 * unrelated reason in one arm.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getRepoRoot } from "@paperpilot/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { commitTreeChain, reportIngestVerdict } from "../../src/lineage/theme/containerGate.js";
import { type GateVerdict, runGate } from "../../src/release/gate/gate.js";
import { createGitAdapter } from "../../src/release/git/gitAdapter.js";
import { type PromoteResult, promote } from "../../src/release/promote.js";
import {
  type Command,
  createDataOnlyValidateHook,
  createRefreshHook,
  createValidateHook,
  type SpawnFn,
} from "../../src/release/promoteHooks.js";
import { isServedPath } from "../../src/release/version/servedPaths.js";
import {
  dataAuditCommands,
  nodeTsxSpawn,
  refreshWithoutInstall,
  type SpawnRecord,
} from "./support/promoteHarness.js";
import { createSandbox, type Sandbox } from "./support/sandbox.js";

const THEMES = "data/published/themes";
const UNAUDITED = "chain-of-thought-prompting";
const AUDITED = "flash-attention";
const NEW = "gate-parity-new-theme";
/**
 * T's as_of is the REAL quality table's, which moves with every publish: the
 * copied themes' generated_at is never after it (a fixed date falls behind
 * them, #1094). Never after now (runGate and promote use the real clock).
 */
const T0: string = JSON.parse(
  readFileSync(join(getRepoRoot(), "data/published/lineage-quality-v1.json"), "utf-8"),
).as_of; // T's as_of
/** One second after T0: the candidate freeze time. */
const EVENT = new Date(Date.parse(T0) + 1_000).toISOString().replace(/\.\d{3}Z$/, "Z");
/** A re-audit's new reviewed_at: T0's wall clock in +09:00 (nine hours before T0). */
const REVIEWED_AT = T0.replace("Z", "+09:00");
const lineage = (slug: string) => `${THEMES}/${slug}/lineage.json`;
const feed = (slug: string) => `${THEMES}/${slug}/feed.xml`;
const newPapers = (slug: string) => `${THEMES}/${slug}/new-papers.json`;
const dirOf = (slug: string) => `${THEMES}/${slug}`;

/** The rows neither arm can run in a sandbox (see the module comment). */
function skipped(cmd: Command): boolean {
  const s = cmd.join(" ");
  return (
    s === "pnpm --filter @paperpilot/web build" ||
    s.includes("cli.ts validate bundle") ||
    s.includes("cli.ts no-skip-gate") ||
    (cmd[0] === "pnpm" && cmd.includes("vitest"))
  );
}

function sharedSpawn(log: SpawnRecord[]): SpawnFn {
  const real = nodeTsxSpawn(log);
  return (cmd, opts) => {
    if (skipped(cmd)) {
      log.push({ argv: cmd, cwd: opts.cwd, exitCode: 0, output: "(skipped in the sandbox)" });
      return { exitCode: 0 };
    }
    return real(cmd, opts);
  };
}

interface Fixture {
  name: string;
  /** Writes the candidate files (relative to the candidate dir); may commit to T first. */
  build: (ctx: { sb: Sandbox; put: (rel: string, text: string | Buffer) => void }) => void;
  allowed: string[];
  /** A human commit between the base and T (the deletion fixture). */
  humanCommit?: (sb: Sandbox) => void;
  eventTime?: () => string;
  expected: {
    github: "pass" | "fail";
    gate: "pass" | "fail";
    gateFailure?: [string | null, string];
    changed?: boolean;
    /** For a promote failure: a substring of its error and the table it ran ("-" = before any). */
    githubError?: string;
    githubTable?: "data-only" | "full" | "-";
    /** For a failing table command: a substring of its output (the reason, not just the exit). */
    githubReason?: string;
  };
}

const read = (sb: Sandbox, rel: string): Buffer => readFileSync(sb.path(rel));
/**
 * #884: G4(b) binds every audited theme of the audit fixture, so the sandbox
 * fixture lists only the audited theme it serves (the real fixture's other
 * audited themes are not copied). Same in both arms.
 */
const trimFixture = (sb: Sandbox): void => {
  const rel = "data/config/lineage-audit-fixtures-v1.json";
  const doc = JSON.parse(readFileSync(sb.path(rel), "utf-8"));
  doc.collections = doc.collections.filter(
    (c: { collection_id: string }) =>
      !c.collection_id.startsWith("theme:") || c.collection_id === `theme:${AUDITED}`,
  );
  writeFileSync(sb.path(rel), `${JSON.stringify(doc, null, 2)}\n`);
};
const json = (sb: Sandbox, rel: string) => JSON.parse(read(sb, rel).toString("utf-8"));
/** A brand-new theme: the unaudited theme's lineage under the new slug. */
const newTheme = (sb: Sandbox): string => {
  const d = json(sb, lineage(UNAUDITED));
  d.meta.slug = NEW;
  return `${JSON.stringify(d, null, 2)}\n`;
};

const FIXTURES: Fixture[] = [
  {
    name: "pass: a new theme",
    allowed: [dirOf(NEW)],
    build: ({ sb, put }) => {
      put(lineage(NEW), newTheme(sb));
      put(feed(NEW), read(sb, feed(UNAUDITED)));
    },
    expected: { github: "pass", gate: "pass" },
  },
  {
    name: "pass: a partial update of a published theme (overlay, §5.6)",
    allowed: [dirOf(UNAUDITED)],
    build: ({ sb, put }) => {
      put(lineage(UNAUDITED), `${JSON.stringify(json(sb, lineage(UNAUDITED)), null, 1)}\n`);
    },
    expected: { github: "pass", gate: "pass" },
  },
  {
    name: "pass: a candidate equal to T at T's as_of (PUB-19: nothing to commit)",
    allowed: [dirOf(UNAUDITED)],
    build: ({ sb, put }) => put(lineage(UNAUDITED), read(sb, lineage(UNAUDITED))),
    // Same as_of as T: the rebuilt aggregates are T's bytes (§3.4 B1), so
    // neither arm has anything to commit (promote then runs the full table:
    // nothing differs from the base).
    eventTime: () => T0,
    expected: { github: "pass", gate: "pass", changed: false },
  },
  {
    name: "shrink: under half the published nodes",
    allowed: [dirOf(UNAUDITED)],
    build: ({ sb, put }) => {
      const d = json(sb, lineage(UNAUDITED));
      const keep = new Set<string>([
        d.root,
        ...d.nodes.slice(0, Math.floor(d.nodes.length * 0.4)).map((n: { id: string }) => n.id),
      ]);
      d.nodes = d.nodes.filter((n: { id: string }) => keep.has(n.id));
      d.edges = d.edges.filter(
        (e: { src: string; dst: string }) => keep.has(e.src) && keep.has(e.dst),
      );
      put(lineage(UNAUDITED), JSON.stringify(d));
    },
    expected: {
      github: "fail",
      gate: "fail",
      gateFailure: [UNAUDITED, "G3"],
      githubError: "dataOnlyCheckCli.ts",
      githubTable: "data-only",
      githubReason: "< 50% of the published nodes",
    },
  },
  {
    name: "blocked: a replacement the publication gate would block",
    allowed: [dirOf(UNAUDITED)],
    build: ({ sb, put }) => {
      const d = json(sb, lineage(UNAUDITED));
      d.edges = [];
      put(lineage(UNAUDITED), JSON.stringify(d));
    },
    expected: {
      github: "fail",
      gate: "fail",
      gateFailure: [UNAUDITED, "G3"],
      githubError: "dataOnlyCheckCli.ts",
      githubTable: "data-only",
      githubReason: "with a build the publication gate would block",
    },
  },
  {
    name: "audited change: an audited theme's lineage",
    allowed: [dirOf(AUDITED)],
    build: ({ sb, put }) =>
      put(lineage(AUDITED), `${JSON.stringify(json(sb, lineage(AUDITED)), null, 1)}\n`),
    expected: {
      github: "fail",
      gate: "fail",
      gateFailure: [AUDITED, "G3"],
      githubError: "dataOnlyCheckCli.ts",
      githubTable: "data-only",
      githubReason: "its audit (lineage-audit-fixtures-v1.json) is bound to the published bytes",
    },
  },
  {
    name: "schema violation: a lineage that breaks the theme contract",
    allowed: [dirOf(NEW)],
    build: ({ sb, put }) => {
      const d = json(sb, lineage(UNAUDITED));
      d.meta.slug = NEW;
      for (const e of d.edges) e.relation = "cites";
      put(lineage(NEW), JSON.stringify(d));
    },
    expected: {
      github: "fail",
      gate: "fail",
      gateFailure: [NEW, "G2"],
      githubError: "dataOnlyCheckCli.ts",
      githubTable: "data-only",
      githubReason: "invalid relation",
    },
  },
  {
    name: "outside the allow-list: another theme's file",
    allowed: [dirOf(NEW)],
    build: ({ sb, put }) => {
      put(lineage(NEW), newTheme(sb));
      put(feed(UNAUDITED), "<feed>other</feed>\n");
    },
    expected: {
      github: "fail",
      gate: "fail",
      gateFailure: [UNAUDITED, "G1"],
      githubError: "candidate path is outside allowlist",
      githubTable: "-",
    },
  },
  {
    name: "file deletion: a served file deleted since the base (G2, D-57-15)",
    allowed: [dirOf(NEW)],
    humanCommit: (sb) => {
      sb.git("rm", "-q", feed(UNAUDITED));
      sb.git("commit", "-q", "-m", "human PR: delete a feed");
    },
    build: ({ sb, put }) => put(lineage(NEW), newTheme(sb)),
    expected: {
      github: "fail",
      gate: "fail",
      gateFailure: [UNAUDITED, "G2"],
      githubError: "dataOnlyCheckCli.ts",
      githubTable: "data-only",
      githubReason: "feed.xml: deleted",
    },
  },
  {
    name: "empty candidate (PUB-07)",
    allowed: [dirOf(NEW)],
    build: () => {},
    expected: {
      github: "fail",
      gate: "fail",
      gateFailure: [null, "G1"],
      githubError: "candidate contains no files",
      githubTable: "-",
    },
  },
  {
    name: "future freeze time",
    allowed: [dirOf(NEW)],
    build: ({ sb, put }) => put(lineage(NEW), newTheme(sb)),
    eventTime: () => `${new Date(Date.now() + 3_600_000).toISOString().slice(0, 19)}Z`,
    expected: {
      github: "fail",
      gate: "fail",
      gateFailure: [null, "input"],
      githubError: "PROMOTE_AS_OF is in the future",
      githubTable: "-",
    },
  },
  {
    // #802: G4(a) binds only lineage.json; theme-feeds rewrites the side files weekly.
    name: "pass: an audited theme's feed only (not bound by the audit fixture)",
    allowed: [dirOf(AUDITED)],
    build: ({ put }) => put(feed(AUDITED), "<feed>changed</feed>\n"),
    expected: { github: "pass", gate: "pass" },
  },
  {
    // Ingest-style: T carries a theme-feeds commit that rewrote an audited
    // theme's side files since the base; a publish on top of it passes.
    name: "pass: after a theme-feeds commit to an audited theme's side files",
    allowed: [dirOf(NEW)],
    humanCommit: (sb) => {
      writeFileSync(sb.path(feed(AUDITED)), "<feed>weekly</feed>\n");
      writeFileSync(sb.path(newPapers(AUDITED)), `${JSON.stringify({ papers: [] })}\n`);
      sb.git("add", feed(AUDITED), newPapers(AUDITED));
      sb.git("commit", "-q", "-m", "chore(theme-feeds): new papers and code links");
    },
    build: ({ sb, put }) => put(lineage(NEW), newTheme(sb)),
    expected: { github: "pass", gate: "pass" },
  },
];

interface Outcome {
  fixture: string;
  github: "pass" | "fail";
  githubTable: "data-only" | "full" | "-";
  githubError?: string;
  gate: GateVerdict;
  bytesEqual: boolean | null;
}

describe("design 57 PR5: the Container gate vs today's promote (data-only table)", () => {
  let sb: Sandbox;
  let base: string;
  const outcomes: Outcome[] = [];

  beforeAll(() => {
    sb = createSandbox({
      copyData: [dirOf(UNAUDITED), dirOf(AUDITED), "data/published/identity-aliases-v1.json"],
      files: { "data/published/conferences.json": [] },
    });
    trimFixture(sb);
    // T: the aggregates and the search index of exactly these themes, as_of T0.
    const log: SpawnRecord[] = [];
    const spawn = nodeTsxSpawn(log);
    for (const cmd of [
      ...refreshWithoutInstall("themes", sb.root, T0),
      ["pnpm", "exec", "tsx", "apps/pipeline/src/release/derived/searchIndexCli.ts"],
    ]) {
      const r = spawn(cmd, { cwd: sb.root });
      if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")}: ${log.at(-1)?.output}`);
    }
    sb.git("add", "-A");
    sb.git("commit", "-q", "-m", "T");
    sb.git("push", "-q", "origin", "develop");
    base = sb.git("rev-parse", "HEAD");
  });

  afterAll(() => {
    if (outcomes.length > 0) {
      const lines = outcomes.map(
        (o) =>
          `| ${o.fixture} | ${o.github} (${o.githubTable}) | ${o.gate.verdict}${o.gate.failures[0] ? ` ${o.gate.failures[0].gate}${o.gate.failures[0].slug ? `(${o.gate.failures[0].slug})` : ""}` : ""} | ${o.bytesEqual === null ? "-" : o.bytesEqual ? "same" : "DIFFERENT"} |`,
      );
      for (const o of outcomes)
        process.stdout.write(
          `${o.fixture}: promote[${o.githubTable}] ${(o.githubError ?? "ok").slice(0, 300)} | gate ${JSON.stringify(o.gate.failures).slice(0, 600)}\n`,
        );
      process.stdout.write(
        `\n| fixture | promote | gate | bytes |\n|---|---|---|---|\n${lines.join("\n")}\n`,
      );
    }
    sb?.cleanup();
  });

  for (const fx of FIXTURES) {
    it(fx.name, async () => {
      // Every fixture starts from T on both the sandbox and its origin.
      sb.git("checkout", "-q", "-f", "develop");
      sb.git("reset", "-q", "--hard", base);
      sb.git("push", "-q", "-f", "origin", `${base}:develop`);
      if (fx.humanCommit) {
        fx.humanCommit(sb);
        sb.git("push", "-q", "origin", "develop");
      }
      const tip = sb.git("rev-parse", "HEAD");
      const candidate = sb.path("..", `candidate-${outcomes.length}`);
      rmSync(candidate, { recursive: true, force: true });
      mkdirSync(candidate, { recursive: true });
      const put = (rel: string, text: string | Buffer) => {
        mkdirSync(dirname(join(candidate, rel)), { recursive: true });
        writeFileSync(join(candidate, rel), text);
      };
      fx.build({ sb, put });
      const eventTime = fx.eventTime?.() ?? EVENT;

      const gateLog: SpawnRecord[] = [];
      const gate = await runGate({
        repo: sb.root,
        tip,
        base,
        candidateDir: candidate,
        allowedPaths: fx.allowed,
        eventTime,
        spawn: sharedSpawn(gateLog),
        refreshCommands: (tree, asOf) => refreshWithoutInstall("themes", tree, asOf),
        workDir: sb.path(".."),
        log: () => {},
      });

      const ghLog: SpawnRecord[] = [];
      const ghSpawn = sharedSpawn(ghLog);
      let table: Outcome["githubTable"] = "-";
      let result: PromoteResult | null = null;
      let githubError: string | undefined;
      try {
        result = await promote({
          kind: "themes",
          candidateDir: candidate,
          commitMessage: "data(themes): gate parity",
          allowedPaths: fx.allowed,
          git: createGitAdapter(),
          cwd: sb.root,
          promoteAsOf: eventTime,
          promoteBaseSha: tip,
          promoteMaxAttempts: 1,
          promoteNoSleep: true,
          dataOnlyBase: base,
          refreshSharedOutputs: createRefreshHook(ghSpawn, { commandsFor: refreshWithoutInstall }),
          validateDataOnly: async (ctx) => {
            table = "data-only";
            await createDataOnlyValidateHook(ghSpawn, base)(ctx);
          },
          // Only reached when nothing differs from the base (the unchanged
          // candidate): the full table's data audits, as in promoteHarness.
          validatePromotedTree: async (ctx) => {
            table = "full";
            await createValidateHook(ghSpawn, { commandsFor: (kind) => dataAuditCommands(kind) })(
              ctx,
            );
          },
          tmpDir: sb.path(".."),
          log: () => {},
        });
      } catch (e) {
        githubError = (e as Error).message;
      }
      const github = githubError === undefined ? "pass" : "fail";

      // Bytes: the served paths of what promote left on origin vs the gate's sha256s.
      let bytesEqual: boolean | null = null;
      if (github === "pass" && gate.verdict === "pass") {
        const ref = result?.changed ? "develop" : tip;
        const listed = spawnSync(
          "git",
          ["--git-dir", sb.origin, "ls-tree", "-r", "--name-only", ref, "--", "data/published"],
          {
            encoding: "utf8",
            maxBuffer: 64 * 1024 * 1024,
          },
        ).stdout;
        const originFiles: Record<string, string> = {};
        for (const p of listed
          .split("\n")
          .filter((l) => l !== "" && isServedPath(l))
          .sort()) {
          const blob = spawnSync("git", ["--git-dir", sb.origin, "show", `${ref}:${p}`], {
            maxBuffer: 64 * 1024 * 1024,
          }).stdout;
          originFiles[p] = createHash("sha256").update(blob).digest("hex");
        }
        bytesEqual = JSON.stringify(originFiles) === JSON.stringify(gate.files);
        expect(gate.files).toEqual(originFiles);
        if (result?.changed) expect(gate.tree).toBe(result.validatedTree);
        expect(gate.changed).toBe(result?.changed);
      }
      outcomes.push({
        fixture: fx.name,
        github,
        githubTable: table,
        githubError,
        gate,
        bytesEqual,
      });

      const detail = `promote: ${githubError ?? "ok"}\ngate: ${JSON.stringify(gate.failures)}\n${[
        ...ghLog,
        ...gateLog,
      ]
        .filter((s) => s.exitCode !== 0)
        .map((s) => `${s.argv.join(" ")} -> ${s.exitCode}\n${s.output.slice(-800)}`)
        .join("\n")}`;
      expect({ github, gate: gate.verdict }, detail).toEqual({
        github: fx.expected.github,
        gate: fx.expected.gate,
      });
      if (fx.expected.gateFailure) {
        expect(
          gate.failures.map((f) => [f.slug, f.gate]),
          detail,
        ).toContainEqual(fx.expected.gateFailure);
        expect(gate.failures[0]?.gate, detail).toBe(fx.expected.gateFailure[1]);
      }
      if (fx.expected.github === "fail") {
        // #802: promote failed where the fixture says, not for another reason.
        expect(fx.expected.githubError, `${fx.name}: pin promote's error`).toBeDefined();
        expect(githubError, detail).toContain(fx.expected.githubError);
        expect(table, detail).toBe(fx.expected.githubTable);
        if (fx.expected.githubReason !== undefined) {
          const failedOutput = ghLog
            .filter((l) => l.exitCode !== 0)
            .map((l) => l.output)
            .join("\n");
          expect(failedOutput, detail).toContain(fx.expected.githubReason);
        }
      }
      if (fx.expected.github === "pass" && fx.expected.gate === "pass") {
        expect(bytesEqual).toBe(true);
        expect(gate.changed).toBe(fx.expected.changed ?? true);
      }
    });
  }
});

/**
 * #880 (design 57 §12 PR8b): the gate's ingest form on the real CLIs. There
 * is no GitHub arm (today nothing ingests): the property is that a T whose
 * aggregates the GitHub writers built correctly rebuilds to T's own bytes
 * (`changed: false`, the version's `data_commit` = T, §5.2), that a human
 * PR's deletions already on T are recorded in `removed` instead of refused
 * (§6.2, I8), and that T's own regressions are caught with the theme (G3)
 * or, for an audited theme, unattributed (I6).
 */
describe("design 57 PR8b: the gate's ingest form (real CLIs)", () => {
  let sb: Sandbox;
  let base: string;
  const spawnReal = (cwd: string, cmds: Command[]): void => {
    const log: SpawnRecord[] = [];
    const spawn = nodeTsxSpawn(log);
    for (const cmd of cmds) {
      const r = spawn(cmd, { cwd });
      if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")}: ${log.at(-1)?.output}`);
    }
  };
  const aggregatesAt = (cwd: string): Command[] => [
    ...refreshWithoutInstall("themes", cwd, T0),
    ["pnpm", "exec", "tsx", "apps/pipeline/src/release/derived/searchIndexCli.ts"],
  ];
  const servedOf = (ref: string): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const p of sb
      .git("ls-tree", "-r", "--name-only", ref, "--", "data/published")
      .split("\n")
      .filter((l) => l !== "" && isServedPath(l))
      .sort()) {
      const blob = spawnSync("git", ["show", `${ref}:${p}`], {
        cwd: sb.root,
        maxBuffer: 64 * 1024 * 1024,
      }).stdout;
      out[p] = createHash("sha256").update(blob).digest("hex");
    }
    return out;
  };
  const ingestAt = (tip: string, over: { base?: string; cursor?: string } = {}) =>
    runGate({
      repo: sb.root,
      tip,
      base,
      ...over,
      mode: "ingest",
      spawn: sharedSpawn([]),
      refreshCommands: (tree, asOf) => refreshWithoutInstall("themes", tree, asOf),
      workDir: sb.path(".."),
      log: () => {},
    });
  const fromBase = (change?: () => void): string => {
    sb.git("checkout", "-q", "-f", "develop");
    sb.git("reset", "-q", "--hard", base);
    if (change) change();
    return sb.git("rev-parse", "HEAD");
  };

  beforeAll(() => {
    sb = createSandbox({
      copyData: [dirOf(UNAUDITED), dirOf(AUDITED), "data/published/identity-aliases-v1.json"],
      files: { "data/published/conferences.json": [] },
    });
    trimFixture(sb);
    spawnReal(sb.root, aggregatesAt(sb.root));
    sb.git("add", "-A");
    sb.git("commit", "-q", "-m", "T");
    base = sb.git("rev-parse", "HEAD");
  });

  afterAll(() => sb?.cleanup());

  const FIXTURES_REL = "data/config/lineage-audit-fixtures-v1.json";
  const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
  /** Rewrite the audited theme's fixture entry; commits nothing. */
  const editFixture = (edit: (entry: Record<string, unknown>) => void): void => {
    const doc = json(sb, FIXTURES_REL);
    const entry = doc.collections.find(
      (c: { collection_id: string }) => c.collection_id === `theme:${AUDITED}`,
    );
    edit(entry);
    writeFileSync(sb.path(FIXTURES_REL), `${JSON.stringify(doc, null, 2)}\n`);
  };
  /** The audited theme's lineage, re-serialised (same content, new bytes). */
  const reserialised = (indent: number): string =>
    `${JSON.stringify(json(sb, lineage(AUDITED)), null, indent)}\n`;
  const qualityRow = (ref: string) =>
    JSON.parse(sb.git("show", `${ref}:data/published/lineage-quality-v1.json`)).collections.find(
      (c: { collection_id: string }) => c.collection_id === `theme:${AUDITED}`,
    );

  it("pass: T with correct aggregates rebuilds to T's own bytes (no commit, data_commit = T)", async () => {
    const tip = fromBase();
    const v = await ingestAt(tip);
    expect(v.failures).toEqual([]);
    expect(v).toMatchObject({ mode: "ingest", verdict: "pass", changed: false, removed: [] });
    expect(v.as_of).toBe(T0);
    expect(v.files).toEqual(servedOf(tip));
  });

  it("pass: a human PR that deleted a theme (aggregates rebuilt) is recorded in removed", async () => {
    const tip = fromBase(() => {
      sb.git("rm", "-q", "-r", dirOf(UNAUDITED));
      spawnReal(sb.root, aggregatesAt(sb.root));
      sb.git("add", "-A");
      sb.git("commit", "-q", "-m", "human PR: remove a theme");
    });
    const v = await ingestAt(tip);
    expect(v.failures).toEqual([]);
    expect(v.verdict).toBe("pass");
    expect(v.changed).toBe(false);
    expect(v.files).toEqual(servedOf(tip));
    const gone = Object.keys(servedOf(base)).filter((p) => p.startsWith(`${dirOf(UNAUDITED)}/`));
    expect(gone.length).toBeGreaterThan(0);
    expect(v.removed).toEqual(gone);
  });

  it("pass: a theme-feeds commit to an audited theme's side files", async () => {
    const tip = fromBase(() => {
      writeFileSync(sb.path(feed(AUDITED)), "<feed>weekly</feed>\n");
      writeFileSync(sb.path(newPapers(AUDITED)), `${JSON.stringify({ papers: [] })}\n`);
      sb.git("add", feed(AUDITED), newPapers(AUDITED));
      sb.git("commit", "-q", "-m", "chore(theme-feeds): new papers and code links");
    });
    const v = await ingestAt(tip);
    expect(v.failures).toEqual([]);
    expect(v.verdict).toBe("pass");
    expect(v.removed).toEqual([]);
  });

  it("fail: a regen commit that the publication gate would block → G3 with the theme (I5)", async () => {
    const tip = fromBase(() => {
      const d = json(sb, lineage(UNAUDITED));
      d.edges = [];
      writeFileSync(sb.path(lineage(UNAUDITED)), JSON.stringify(d));
      sb.git("add", lineage(UNAUDITED));
      sb.git("commit", "-q", "-m", "data(themes): regen");
    });
    const v = await ingestAt(tip);
    expect(v.failures.map((f) => [f.slug, f.gate])).toEqual([[UNAUDITED, "G3"]]);
  });

  it("fail: an audited theme's lineage changed without a re-audit → not attributable (I6)", async () => {
    const tip = fromBase(() => {
      writeFileSync(
        sb.path(lineage(AUDITED)),
        `${JSON.stringify(json(sb, lineage(AUDITED)), null, 1)}\n`,
      );
      sb.git("add", lineage(AUDITED));
      sb.git("commit", "-q", "-m", "audited change");
    });
    const v = await ingestAt(tip);
    expect(v.verdict).toBe("fail");
    expect(v.failures.map((f) => [f.slug, f.gate])).toEqual([[null, "G3"]]);
    expect(v.failures[0]?.detail).toContain(`audited theme ${AUDITED}`);
  });

  // #881 review PROBE1: the fixture entry changed in cursor..T but only its
  // reviewed_at; input_sha256 still binds the old bytes → not a re-audit.
  it("fail (PROBE1): audited lineage changed, fixture only reviewed_at bumped (input_sha256 stale)", async () => {
    const tip = fromBase(() => {
      writeFileSync(sb.path(lineage(AUDITED)), reserialised(1));
      editFixture((e) => {
        e.reviewed_at = REVIEWED_AT;
      });
      spawnReal(sb.root, aggregatesAt(sb.root));
      sb.git("add", "-A");
      sb.git("commit", "-q", "-m", "audited change, reviewed_at only");
    });
    const v = await ingestAt(tip);
    expect(v.verdict).toBe("fail");
    expect(v.failures.length).toBeGreaterThan(0);
    expect(v.failures.every((f) => f.slug === null)).toBe(true);
    expect(v.failures[0]?.gate).toBe("G3");
    expect(v.failures[0]?.detail).toContain(`audited theme ${AUDITED}`);
  });

  // #881 review PROBE2: a correct re-audit at A, then an unreviewed change at B.
  it("fail (PROBE2): re-audit at A then an unreviewed change at B — stale cursor fails, a cursor behind the base is rejected", async () => {
    let a = "";
    const tip = fromBase(() => {
      const bytes = reserialised(1);
      writeFileSync(sb.path(lineage(AUDITED)), bytes);
      editFixture((e) => {
        e.input_sha256 = sha(bytes);
        e.reviewed_at = REVIEWED_AT;
      });
      spawnReal(sb.root, aggregatesAt(sb.root));
      sb.git("add", "-A");
      sb.git("commit", "-q", "-m", "A: human re-audit PR");
      a = sb.git("rev-parse", "HEAD");
      writeFileSync(sb.path(lineage(AUDITED)), reserialised(3));
      spawnReal(sb.root, aggregatesAt(sb.root));
      sb.git("add", "-A");
      sb.git("commit", "-q", "-m", "B: unreviewed change to the audited theme");
    });
    // stale cursor (before A): the fixture entry changed in cursor..T, but it binds A's bytes
    // (G3's publish guard lets it by — the fixture no longer binds the base's
    // bytes — so G4 refuses it: (a) not a re-audit of T's bytes, (b) demoted)
    const v = await ingestAt(tip, { cursor: base });
    expect(v.verdict).toBe("fail");
    expect(v.failures.every((f) => f.slug === null)).toBe(true);
    expect(v.failures[0]?.gate).toBe("G4");
    expect(v.failures.map((f) => f.detail).join("\n")).toMatch(/re-audit PR/);
    expect(v.failures.map((f) => f.detail).join("\n")).toMatch(/must stay audited/);
    // readers already at A (base = A) with a cursor left behind it: refused (base <= cursor <= T)
    await expect(ingestAt(tip, { base: a, cursor: base })).rejects.toThrow(
      /not an ancestor of \(or equal to\) the cursor/,
    );
    // base = cursor = A: B alone is an audited change without a re-audit
    const w = await ingestAt(tip, { base: a, cursor: a });
    expect(w.verdict).toBe("fail");
    expect(w.failures.every((f) => f.slug === null)).toBe(true);
  });

  it("pass: a correct re-audit (fixture input_sha256 = T's lineage sha256) keeps the theme audited", async () => {
    const tip = fromBase(() => {
      const bytes = reserialised(1);
      writeFileSync(sb.path(lineage(AUDITED)), bytes);
      editFixture((e) => {
        e.input_sha256 = sha(bytes);
        e.reviewed_at = REVIEWED_AT;
      });
      spawnReal(sb.root, aggregatesAt(sb.root));
      sb.git("add", "-A");
      sb.git("commit", "-q", "-m", "human re-audit PR");
    });
    const v = await ingestAt(tip);
    expect(v.failures).toEqual([]);
    expect(v).toMatchObject({ mode: "ingest", verdict: "pass", changed: false, removed: [] });
    expect(v.gates.find((g) => g.id === "G4")?.status).toBe("passed");
    expect(v.files).toEqual(servedOf(tip));
    // the rebuilt table (= T's bytes, changed: false) keeps it audited, golden passed
    const row = qualityRow(tip);
    expect(row.publication_tier).toBe("audited");
    expect(
      row.audit.checks.find((c: { name: string }) => c.name === "golden_fixture")?.status,
    ).toBe("passed");
    expect(row.input_sha256).toBe(sha(read(sb, lineage(AUDITED))));
  });

  // #884 (#881 review): G4(b) binds every audited theme of the fixture.
  it("#884 fail: an audited theme deleted with its fixture entry left behind (G4(b), also with cursor = T); pass once the PR removes the entry", async () => {
    let deleted = "";
    const tip = fromBase(() => {
      sb.git("rm", "-q", "-r", dirOf(AUDITED));
      spawnReal(sb.root, aggregatesAt(sb.root));
      sb.git("add", "-A");
      sb.git("commit", "-q", "-m", "human PR: remove an audited theme, fixture left");
      deleted = sb.git("rev-parse", "HEAD");
    });
    for (const cursor of [base, tip]) {
      const v = await ingestAt(tip, { cursor });
      expect(v.verdict).toBe("fail");
      expect(v.failures.every((f) => f.slug === null)).toBe(true);
      expect(v.failures.map((f) => f.detail).join("\n")).toMatch(
        new RegExp(`audited theme ${AUDITED} is bound by the audit fixture but not served`),
      );
    }
    // the correct human PR also removes the fixture entry (a second commit of the PR)
    const fixed = (() => {
      const doc = json(sb, FIXTURES_REL);
      doc.collections = doc.collections.filter(
        (c: { collection_id: string }) => c.collection_id !== `theme:${AUDITED}`,
      );
      writeFileSync(sb.path(FIXTURES_REL), `${JSON.stringify(doc, null, 2)}\n`);
      spawnReal(sb.root, aggregatesAt(sb.root));
      sb.git("add", "-A");
      sb.git("commit", "-q", "-m", "human PR: remove its fixture entry");
      return sb.git("rev-parse", "HEAD");
    })();
    for (const cursor of [base, fixed]) {
      const w = await ingestAt(fixed, { cursor });
      expect(w.failures).toEqual([]);
      expect(w).toMatchObject({ verdict: "pass", changed: false });
      const gone = Object.keys(servedOf(base)).filter((p) => p.startsWith(`${dirOf(AUDITED)}/`));
      expect(gone.length).toBeGreaterThan(0);
      expect(w.removed).toEqual(gone);
      expect(w.removed_by?.map((r) => r.commit?.sha)).toEqual(gone.map(() => deleted));
    }
  });

  it("#884: cursor == T — a clean T passes; an unreviewed audited change in base..T still fails", async () => {
    const clean = fromBase(() => {
      writeFileSync(sb.path(feed(UNAUDITED)), "<feed>weekly</feed>\n");
      sb.git("add", feed(UNAUDITED));
      sb.git("commit", "-q", "-m", "chore(theme-feeds): weekly");
    });
    const v = await ingestAt(clean, { cursor: clean });
    expect(v.failures).toEqual([]);
    expect(v).toMatchObject({ verdict: "pass", cursor: clean, changed: false, removed: [] });
    // nothing in cursor..T, but G3 reads base..T and G4(b) the rebuilt table
    const tip = fromBase(() => {
      writeFileSync(sb.path(lineage(AUDITED)), reserialised(1));
      spawnReal(sb.root, aggregatesAt(sb.root));
      sb.git("add", "-A");
      sb.git("commit", "-q", "-m", "audited change without a re-audit");
    });
    const w = await ingestAt(tip, { cursor: tip });
    expect(w.verdict).toBe("fail");
    expect(w.failures.length).toBeGreaterThan(0);
    expect(w.failures.every((f) => f.slug === null)).toBe(true);
    expect(w.failures[0]?.detail).toContain(`audited theme ${AUDITED}`);
  });

  it("#884: a human PR merged with a merge commit that deletes a theme — removed_by names the PR's commit and the merge", async () => {
    // By env, not `-c user.name`: a GIT_AUTHOR_* of the caller would win over the config.
    const gitAs = (name: string, ...args: string[]): void => {
      const email = `${name}@example.invalid`;
      const r = spawnSync("git", args, {
        cwd: sb.root,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: name,
          GIT_AUTHOR_EMAIL: email,
          GIT_COMMITTER_NAME: name,
          GIT_COMMITTER_EMAIL: email,
        },
        encoding: "utf8",
      });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    };
    let prCommit = "";
    const tip = fromBase(() => {
      sb.git("checkout", "-q", "-b", "pr-remove-theme");
      sb.git("rm", "-q", "-r", dirOf(UNAUDITED));
      spawnReal(sb.root, aggregatesAt(sb.root));
      sb.git("add", "-A");
      gitAs("pr-author", "commit", "-q", "-m", "human PR: remove a theme");
      prCommit = sb.git("rev-parse", "HEAD");
      sb.git("checkout", "-q", "develop");
      gitAs(
        "maintainer",
        "merge",
        "-q",
        "--no-ff",
        "pr-remove-theme",
        "-m",
        "Merge pull request (remove a theme)",
      );
      sb.git("branch", "-q", "-D", "pr-remove-theme");
    });
    expect(sb.git("rev-list", "--parents", "-n", "1", tip).split(" ")).toHaveLength(3);
    const v = await ingestAt(tip);
    expect(v.failures).toEqual([]);
    expect(v).toMatchObject({ verdict: "pass", changed: false });
    expect(v.files).toEqual(servedOf(tip));
    const gone = Object.keys(servedOf(base)).filter((p) => p.startsWith(`${dirOf(UNAUDITED)}/`));
    expect(gone.length).toBeGreaterThan(0);
    expect(v.removed).toEqual(gone);
    expect(v.removed_by).toEqual(
      gone.map((path) => ({
        path,
        commit: {
          sha: prCommit,
          author: "pr-author",
          author_email: "pr-author@example.invalid",
          app: false,
        },
        landed: {
          sha: tip,
          author: "maintainer",
          author_email: "maintainer@example.invalid",
          app: false,
        },
        app: false,
      })),
    );
  });

  /**
   * #968 (design 57 §12 PR8e-3c): the Container has no history, only the
   * cursor's and T's trees (two tarballs), and gates a chain of tree-only
   * commits (cursor tree → T tree) with base = cursor. With the real CLIs,
   * the chain's verdict reported for the real commits must be the verdict on
   * the real history, except `removed_by` (who deleted: blanked).
   */
  const byChain = async (tip: string, cursor: string): Promise<GateVerdict> => {
    const treeOf = (sha: string) => sb.git("rev-parse", `${sha}^{tree}`);
    const chain =
      cursor === tip
        ? commitTreeChain(sb.root, [treeOf(tip)], ["tip"])
        : commitTreeChain(sb.root, [treeOf(cursor), treeOf(tip)], ["cursor", "tip"]);
    const v = await runGate({
      repo: sb.root,
      tip: chain[chain.length - 1]!,
      base: chain[0]!,
      cursor: chain[0]!,
      mode: "ingest",
      spawn: sharedSpawn([]),
      refreshCommands: (tree, asOf) => refreshWithoutInstall("themes", tree, asOf),
      workDir: sb.path(".."),
      log: () => {},
    });
    return reportIngestVerdict(v, { tip, cursor });
  };
  const sansRemovedBy = ({ removed_by: _r, ...rest }: GateVerdict) => rest;

  it("#968 chain = history: a theme deleted by a merged PR (removed equal, removed_by blanked)", async () => {
    const tip = fromBase(() => {
      sb.git("checkout", "-q", "-b", "pr-968");
      sb.git("rm", "-q", "-r", dirOf(UNAUDITED));
      spawnReal(sb.root, aggregatesAt(sb.root));
      sb.git("add", "-A");
      sb.git("commit", "-q", "-m", "human PR: remove a theme");
      sb.git("checkout", "-q", "develop");
      sb.git("merge", "-q", "--no-ff", "pr-968", "-m", "Merge pull request (remove a theme)");
      sb.git("branch", "-q", "-D", "pr-968");
    });
    const real = await ingestAt(tip);
    const chain = await byChain(tip, base);
    expect(real.failures).toEqual([]);
    expect(real.removed?.length).toBeGreaterThan(0);
    expect(sansRemovedBy(chain)).toEqual(sansRemovedBy(real));
    expect(chain.removed_by).toEqual(
      real.removed!.map((path) => ({ path, commit: null, landed: null, app: null })),
    );
  });

  it("#968 chain = history: a correct re-audit passes, a stale cursor over an unreviewed change fails the same way", async () => {
    let a = "";
    const tip = fromBase(() => {
      const bytes = reserialised(1);
      writeFileSync(sb.path(lineage(AUDITED)), bytes);
      editFixture((e) => {
        e.input_sha256 = sha(bytes);
        e.reviewed_at = REVIEWED_AT;
      });
      spawnReal(sb.root, aggregatesAt(sb.root));
      sb.git("add", "-A");
      sb.git("commit", "-q", "-m", "A: human re-audit PR");
      a = sb.git("rev-parse", "HEAD");
      writeFileSync(sb.path(lineage(AUDITED)), reserialised(3));
      spawnReal(sb.root, aggregatesAt(sb.root));
      sb.git("add", "-A");
      sb.git("commit", "-q", "-m", "B: unreviewed change to the audited theme");
    });
    const realA = await ingestAt(a);
    expect(realA).toMatchObject({ verdict: "pass", changed: false });
    expect(sansRemovedBy(await byChain(a, base))).toEqual(sansRemovedBy(realA));
    const realB = await ingestAt(tip, { cursor: base });
    expect(realB.verdict).toBe("fail");
    expect(sansRemovedBy(await byChain(tip, base))).toEqual(sansRemovedBy(realB));
    // cursor = A (base = cursor in the Container): B alone, unreviewed → fails too
    const realAB = await ingestAt(tip, { base: a, cursor: a });
    expect(realAB.verdict).toBe("fail");
    expect(sansRemovedBy(await byChain(tip, a))).toEqual(sansRemovedBy(realAB));
  });

  it("#968 chain = history: a regen the publication gate would block (G3, the theme) and cursor == T", async () => {
    const tip = fromBase(() => {
      const d = json(sb, lineage(UNAUDITED));
      d.edges = [];
      writeFileSync(sb.path(lineage(UNAUDITED)), JSON.stringify(d));
      sb.git("add", lineage(UNAUDITED));
      sb.git("commit", "-q", "-m", "data(themes): regen");
    });
    const real = await ingestAt(tip);
    expect(real.failures.map((f) => [f.slug, f.gate])).toEqual([[UNAUDITED, "G3"]]);
    expect(sansRemovedBy(await byChain(tip, base))).toEqual(sansRemovedBy(real));
    const same = await ingestAt(base, { cursor: base });
    expect(same).toMatchObject({ verdict: "pass", changed: false });
    expect(sansRemovedBy(await byChain(base, base))).toEqual(sansRemovedBy(same));
  });
});
