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
 * candidate, PUB-07; an unchanged candidate, PUB-19; a future freeze time)
 * and the one intended difference: G4(a) is new in design 57 and refuses a
 * publish that changes only an audited theme's feed, which today's promote
 * lets through.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
const T0 = "2026-12-19T00:00:00Z"; // T's as_of
const EVENT = "2026-12-20T00:00:00Z"; // the candidate freeze time
const lineage = (slug: string) => `${THEMES}/${slug}/lineage.json`;
const feed = (slug: string) => `${THEMES}/${slug}/feed.xml`;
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
  };
}

const read = (sb: Sandbox, rel: string): Buffer => readFileSync(sb.path(rel));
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
    expected: { github: "fail", gate: "fail", gateFailure: [UNAUDITED, "G3"] },
  },
  {
    name: "blocked: a replacement the publication gate would block",
    allowed: [dirOf(UNAUDITED)],
    build: ({ sb, put }) => {
      const d = json(sb, lineage(UNAUDITED));
      d.edges = [];
      put(lineage(UNAUDITED), JSON.stringify(d));
    },
    expected: { github: "fail", gate: "fail", gateFailure: [UNAUDITED, "G3"] },
  },
  {
    name: "audited change: an audited theme's lineage",
    allowed: [dirOf(AUDITED)],
    build: ({ sb, put }) =>
      put(lineage(AUDITED), `${JSON.stringify(json(sb, lineage(AUDITED)), null, 1)}\n`),
    expected: { github: "fail", gate: "fail", gateFailure: [AUDITED, "G3"] },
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
    expected: { github: "fail", gate: "fail", gateFailure: [NEW, "G2"] },
  },
  {
    name: "outside the allow-list: another theme's file",
    allowed: [dirOf(NEW)],
    build: ({ sb, put }) => {
      put(lineage(NEW), newTheme(sb));
      put(feed(UNAUDITED), "<feed>other</feed>\n");
    },
    expected: { github: "fail", gate: "fail", gateFailure: [UNAUDITED, "G1"] },
  },
  {
    name: "file deletion: a served file deleted since the base (G2, D-57-15)",
    allowed: [dirOf(NEW)],
    humanCommit: (sb) => {
      sb.git("rm", "-q", feed(UNAUDITED));
      sb.git("commit", "-q", "-m", "human PR: delete a feed");
    },
    build: ({ sb, put }) => put(lineage(NEW), newTheme(sb)),
    expected: { github: "fail", gate: "fail", gateFailure: [UNAUDITED, "G2"] },
  },
  {
    name: "empty candidate (PUB-07)",
    allowed: [dirOf(NEW)],
    build: () => {},
    expected: { github: "fail", gate: "fail", gateFailure: [null, "G1"] },
  },
  {
    name: "future freeze time",
    allowed: [dirOf(NEW)],
    build: ({ sb, put }) => put(lineage(NEW), newTheme(sb)),
    eventTime: () => `${new Date(Date.now() + 3_600_000).toISOString().slice(0, 19)}Z`,
    expected: { github: "fail", gate: "fail", gateFailure: [null, "input"] },
  },
  {
    name: "intended difference: an audited theme's feed only (G4(a) is new in design 57)",
    allowed: [dirOf(AUDITED)],
    build: ({ put }) => put(feed(AUDITED), "<feed>changed</feed>\n"),
    expected: { github: "pass", gate: "fail", gateFailure: [AUDITED, "G4"] },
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
        process.stdout.write(`${o.fixture}: ${JSON.stringify(o.gate.failures).slice(0, 600)}\n`);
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
      if (fx.expected.github === "pass" && fx.expected.gate === "pass") {
        expect(bytesEqual).toBe(true);
        expect(gate.changed).toBe(fx.expected.changed ?? true);
      }
    });
  }
});
