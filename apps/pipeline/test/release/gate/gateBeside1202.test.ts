/**
 * #1202 (design 58 §8.1/§8.2): the private form's half in `runGate`
 * (`besideSpawn`: G8 beside G6), next to the public form.
 *
 *  - the public form's commands are pinned word by word, in order;
 *  - the private form runs exactly the same commands, every G8 file included;
 *  - a lineage a check catches in one form is caught by the same check, with
 *    the same words, in the other (the checks that are real CLIs:
 *    test/system/privateGate1202.system.test.ts).
 *
 * Paths are built from the served-path constants on purpose: this file must
 * not be picked up as a data test by `selectDataOnlyTests`.
 */
import { spawnSync } from "node:child_process";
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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type GateVerdict, runGate } from "../../../src/release/gate/gate.js";
import type { Command } from "../../../src/release/promoteHooks.js";
import { PUBLISHED_PREFIX, THEMES_PREFIX } from "../../../src/release/version/servedPaths.js";
import { plantFastRcnnPair } from "../support/samePaperNodes.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const REAL = getRepoRoot();
const UNAUDITED = "chain-of-thought-prompting";
const AUDITED = "flash-attention";
const NEW = "private-gate-theme";
const QUALITY = `${PUBLISHED_PREFIX}lineage-quality-v1.json`;
const AGGREGATES = [
  `${THEMES_PREFIX}themes-manifest.json`,
  `${THEMES_PREFIX}_quality.json`,
  QUALITY,
];
/** One day after the REAL quality table's as_of (it moves with every publish, #1094). */
const EVENT_MS =
  Date.parse(JSON.parse(readFileSync(join(REAL, QUALITY), "utf-8")).as_of) + 86_400_000;
const utc = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const EVENT = utc(EVENT_MS);
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};
const lineage = (slug: string) => `${THEMES_PREFIX}${slug}/lineage.json`;
const feed = (slug: string) => `${THEMES_PREFIX}${slug}/feed.xml`;
const real = (rel: string) => readFileSync(join(REAL, rel));

let dir: string;
let repo: string;
let candidate: string;
let tip: string;
let execN = 0;

const g = (...args: string[]): string => {
  const r = spawnSync("git", args, { cwd: repo, env: GIT_ENV, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const put = (root: string, rel: string, data: string | Buffer) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), data);
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gate-beside-1202-"));
  repo = join(dir, "repo");
  candidate = join(dir, "candidate");
  mkdirSync(repo);
  mkdirSync(candidate);
  g("init", "-q", "--initial-branch=develop");
  cpSync(join(REAL, "data", "config"), join(repo, "data", "config"), { recursive: true });
  const fx = "data/config/lineage-audit-fixtures-v1.json";
  const doc = JSON.parse(readFileSync(join(repo, fx), "utf-8"));
  doc.collections = doc.collections.filter(
    (c: { collection_id: string }) =>
      !c.collection_id.startsWith("theme:") || c.collection_id === `theme:${AUDITED}`,
  );
  writeFileSync(join(repo, fx), `${JSON.stringify(doc, null, 2)}\n`);
  for (const rel of [
    lineage(UNAUDITED),
    feed(UNAUDITED),
    lineage(AUDITED),
    feed(AUDITED),
    ...AGGREGATES,
  ])
    put(repo, rel, real(rel));
  g("add", "-A");
  g("commit", "-qm", "T");
  tip = g("rev-parse", "HEAD");
  put(candidate, lineage(NEW), real(lineage(UNAUDITED)));
  put(candidate, feed(NEW), real(feed(UNAUDITED)));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** The image's code: data tests in two packages. */
const DATA_TESTS = [
  "apps/web/test/one1202.test.ts",
  "apps/pipeline/test/two1202.test.ts",
  "apps/pipeline/test/three1202.test.ts",
];
const execRoot = (tree: string): string => {
  const exec = join(dirname(tree), `exec-${execN++}`);
  for (const t of DATA_TESTS)
    put(
      exec,
      t,
      `// reads ${PUBLISHED_PREFIX}\nimport { it } from "vitest";\nit("t", () => {});\n`,
    );
  return exec;
};

interface Call {
  /** `G6`-side spawner (blocking) or the one beside it. */
  by: "blocking" | "beside";
  cmd: string;
  cwd: string;
}
type Answer = (cmd: string, cwd: string) => number;

const words = (argv: Command) =>
  argv
    .join(" ")
    .replace(/\S*\/paperpilot-gate\.[^/\s]+\/tree\//g, "<tree>/")
    .replaceAll(EVENT, "<as_of>");

async function gate(
  form: "public" | "private",
  over: Partial<Parameters<typeof runGate>[0]> = {},
  answer: Answer = () => 0,
): Promise<{ v: GateVerdict; calls: Call[] }> {
  const calls: Call[] = [];
  const v = await runGate({
    repo,
    tip,
    base: tip,
    candidateDir: candidate,
    allowedPaths: [`${THEMES_PREFIX}${NEW}`],
    eventTime: EVENT,
    spawn: (argv, { cwd }) => {
      calls.push({ by: "blocking", cmd: words(argv), cwd });
      return { exitCode: answer(words(argv), cwd) };
    },
    workDir: dir,
    now: () => new Date(EVENT_MS + 60_000),
    log: () => {},
    execRoot,
    ...(form === "private"
      ? {
          besideSpawn: async (argv: Command, { cwd }: { cwd: string }) => {
            calls.push({ by: "beside", cmd: words(argv), cwd });
            await new Promise((done) => setTimeout(done, 20));
            return { exitCode: answer(words(argv), cwd) };
          },
        }
      : {}),
    ...over,
  });
  return { v, calls };
}

const SRC = "pnpm exec tsx apps/pipeline/src";
const REPORT = "--reporter=default --reporter=json --outputFile.json=";
const G8 = [
  `pnpm --dir apps/web exec vitest run test/one1202.test.ts ${REPORT}`,
  `pnpm --dir apps/pipeline exec vitest run test/three1202.test.ts test/two1202.test.ts ${REPORT}`,
];
const isG8 = (cmd: string) => cmd.includes(" vitest run ");
const cut = (cmd: string) => (isG8(cmd) ? cmd.replace(/(--outputFile\.json=)\S+$/, "$1") : cmd);
/** What the public form runs today, in order. */
const PUBLIC_COMMANDS = [
  "pnpm install --frozen-lockfile --offline",
  `${SRC}/lineage/theme/generateThemesManifestCli.ts --themes-dir <tree>/${THEMES_PREFIX.slice(0, -1)}`,
  `${SRC}/lineage/theme/computeThemeQualityCli.ts --now <as_of>`,
  `${SRC}/lineage/quality/buildLineageQualityCli.ts --as-of <as_of>`,
  `${SRC}/lineage/quality/auditLineageQualityCli.ts`,
  `${SRC}/lineage/theme/auditThemeSeedsCli.ts`,
  `${SRC}/release/derived/searchIndexCli.ts --check`,
  ...G8,
];
const NO_SKIP = `${SRC}/release/cli.ts no-skip-gate apps/web/`;

describe("#1202: the public form is what it was", () => {
  it("runs exactly these commands, one after another, in this order", async () => {
    const { v, calls } = await gate("public");
    expect(v.verdict).toBe("pass");
    expect(calls.map((c) => cut(c.cmd)).slice(0, -1)).toEqual(PUBLIC_COMMANDS);
    expect(calls.at(-1)!.cmd.startsWith(NO_SKIP)).toBe(true);
    expect(new Set(calls.map((c) => c.by))).toEqual(new Set(["blocking"]));
    expect(Object.keys(v).sort()).toEqual(
      [
        "schema",
        "mode",
        "verdict",
        "tip",
        "base",
        "cursor",
        "event_time",
        "as_of",
        "as_of_inputs",
        "gates",
        "failures",
        "deferred",
        "changed",
        "tree",
        "files",
        "files_sha256",
        "removed",
        "removed_by",
      ].sort(),
    );
  });

  it("G8 starts only after G6 ended well", async () => {
    const { v, calls } = await gate("public", {}, (cmd) => (cmd.includes("searchIndex") ? 1 : 0));
    expect(v.failures.map((f) => f.gate)).toEqual(["G6"]);
    expect(calls.some((c) => isG8(c.cmd))).toBe(false);
  });
});

describe("#1202: the private form", () => {
  it("runs the same commands, every G8 file, and gives the same verdict", async () => {
    const pub = await gate("public");
    const priv = await gate("private");
    expect(priv.v).toEqual(pub.v);
    expect(priv.v.gates.every((x) => x.status === "passed")).toBe(true);
    const sorted = (calls: Call[]) => calls.map((c) => c.cmd).sort();
    expect(sorted(priv.calls)).toEqual(sorted(pub.calls));
    // Each side keeps the public order; only G8 is beside.
    const beside = priv.calls.filter((c) => c.by === "beside").map((c) => c.cmd);
    expect(beside).toEqual(pub.calls.map((c) => c.cmd).filter(isG8));
    expect(beside.map(cut)).toEqual(G8);
    expect(priv.calls.filter((c) => c.by === "blocking").map((c) => c.cmd)).toEqual(
      pub.calls.map((c) => c.cmd).filter((c) => !isG8(c)),
    );
  });

  it("G8 starts before G6 and after G4; G9 reads the reports after G8 ended", async () => {
    const { calls } = await gate("private");
    const at = (part: string) => calls.findIndex((c) => c.cmd.includes(part));
    expect(at("auditLineageQualityCli")).toBeLessThan(at("vitest run test/one1202"));
    expect(at("vitest run test/one1202")).toBeLessThan(at("auditThemeSeedsCli"));
    expect(at("vitest run test/three1202")).toBeLessThan(at("no-skip-gate"));
  });

  it("a failing G8 package fails G8; the others still run", async () => {
    const answer: Answer = (cmd) => (cmd.includes("one1202") ? 1 : 0);
    const pub = await gate("public", {}, answer);
    const priv = await gate("private", {}, answer);
    expect(priv.v.failures.map((f) => f.gate)).toEqual(["G8"]);
    expect(priv.v).toEqual(pub.v);
    expect(priv.calls.filter((c) => isG8(c.cmd))).toHaveLength(2);
  });

  it("a failing G6 fails like the public form; the tree outlives the tests that still run", async () => {
    const thereAtEnd: boolean[] = [];
    const { v } = await gate(
      "private",
      {
        besideSpawn: async (_argv, { cwd }) => {
          await new Promise((done) => setTimeout(done, 200));
          thereAtEnd.push(existsSync(cwd));
          return { exitCode: 1 };
        },
      },
      (cmd) => (cmd.includes("auditThemeSeeds") ? 1 : 0),
    );
    const pub = await gate("public", {}, (cmd) => (cmd.includes("auditThemeSeeds") ? 1 : 0));
    expect(v).toEqual(pub.v);
    expect(v.failures.map((f) => f.gate)).toEqual(["G6"]);
    expect(thereAtEnd).toEqual([true, true]);
    expect(g("worktree", "list").split("\n")).toHaveLength(1);
  });

  it("a spawner that throws is never a pass", async () => {
    await expect(
      gate("private", {
        besideSpawn: async () => {
          throw new Error("spawn broke");
        },
      }),
    ).rejects.toThrow("spawn broke");
    expect(g("worktree", "list").split("\n")).toHaveLength(1);
  });

  it("is refused on a base behind the tip, without the image's code, and for an ingest", async () => {
    const old = tip;
    put(repo, "README.md", "moved\n");
    g("add", "-A");
    g("commit", "-qm", "develop moved");
    const moved = g("rev-parse", "HEAD");
    const refused = /besideSpawn is for a publish on one base/;
    await expect(gate("private", { tip: moved, base: old })).rejects.toThrow(refused);
    await expect(gate("private", { execRoot: undefined })).rejects.toThrow(refused);
    await expect(
      gate("private", {
        mode: "ingest",
        cursor: tip,
        candidateDir: undefined,
        allowedPaths: undefined,
        eventTime: undefined,
      }),
    ).rejects.toThrow(refused);
    // and the base it was given is enough, wherever develop is now
    expect((await gate("private")).v).toMatchObject({ verdict: "pass", tip: old, base: old });
  });
});

type Doc = {
  nodes: Record<string, unknown>[];
  edges: Record<string, unknown>[];
  meta: Record<string, unknown>;
  [k: string]: unknown;
};
const edited = (slug: string, edit: (d: Doc) => void) => () => {
  const d = JSON.parse(real(lineage(UNAUDITED)).toString("utf-8")) as Doc;
  edit(d);
  put(candidate, lineage(slug), JSON.stringify(d));
};
const onEdge = (edit: (e: Record<string, unknown>, d: Doc) => void) =>
  edited(NEW, (d) => edit(d.edges.find((e) => e.relation === "extends") ?? d.edges[0]!, d));
const only = (slug: string, build: () => void) => () => {
  rmSync(candidate, { recursive: true, force: true });
  mkdirSync(candidate);
  build();
  return [`${THEMES_PREFIX}${slug}`];
};

/** Each trap: what is wrong, the gate that owns the check, words of its answer. */
const TRAPS: Array<[string, string, RegExp, () => unknown]> = [
  [
    "another theme's file",
    "G1",
    /outside allowlist/,
    () => put(candidate, feed(UNAUDITED), "<a/>"),
  ],
  [
    "a file that is not served",
    "G1",
    /outside P/,
    () => put(candidate, `${THEMES_PREFIX}${NEW}/notes.txt`, "x"),
  ],
  ["an executable file", "G1", /is executable/, () => chmodSync(join(candidate, feed(NEW)), 0o755)],
  [
    "a symlink",
    "G1",
    /symlink is forbidden/,
    () => symlinkSync("/etc/hosts", join(candidate, `${THEMES_PREFIX}${NEW}/code-links.json`)),
  ],
  ["an aggregate", "G1", /outside allowlist/, () => put(candidate, QUALITY, "{}")],
  ["no file", "G1", /contains no files/, only(NEW, () => {})],
  ["not JSON", "G2", /not JSON/, () => put(candidate, lineage(NEW), "{")],
  [
    "another schema version",
    "G2",
    /artifact_schema_version/,
    edited(NEW, (d) => Object.assign(d, { schema_version: "x" })),
  ],
  [
    "a label outside the list",
    "G2",
    /invalid relation/,
    onEdge((e) => Object.assign(e, { relation: "cites", rel: "cites" })),
  ],
  [
    "two labels that differ",
    "G2",
    /edge_relation_alias/,
    onEdge((e) => Object.assign(e, { rel: "ablation" })),
  ],
  [
    "no confidence",
    "G2",
    /edge_confidence/,
    onEdge((e) => Object.assign(e, { confidence: 2, conf: 2 })),
  ],
  ["no reason", "G2", /edge_rationale/, onEdge((e) => Object.assign(e, { rationale: " " }))],
  ["no provenance", "G2", /provenance_shape/, onEdge((e) => delete e.provenance)],
  [
    "provenance without evidence",
    "G2",
    /provenance_evidence/,
    onEdge((e) => delete (e.provenance as Record<string, unknown>).evidence),
  ],
  [
    "a made-up method",
    "G2",
    /classification/,
    onEdge((e) =>
      Object.assign((e.provenance as { classification: object }).classification, {
        method: "guess",
      }),
    ),
  ],
  [
    "an edge to nowhere",
    "G2",
    /edge_endpoint/,
    onEdge((e) => Object.assign(e, { dst: "openalex:W0" })),
  ],
  [
    "a citation detail that contradicts its label",
    "G2",
    /edge_citation/,
    onEdge((e) => Object.assign(e, { citation: { function: "nope", basis: "api", rule: "x" } })),
  ],
  [
    "one paper as two nodes",
    "G2",
    /one paper as two nodes/,
    edited(NEW, (d) => void plantFastRcnnPair(d, { sameAuthor: true })),
  ],
  ["an empty feed", "G2", /empty feed/, () => put(candidate, feed(NEW), " \n")],
  [
    "a replacement the publication gate would block",
    "G3",
    /publish guard/,
    only(
      UNAUDITED,
      edited(UNAUDITED, (d) => Object.assign(d, { edges: [] })),
    ),
  ],
  [
    "a replacement of an audited theme",
    "G3",
    /publish guard/,
    only(AUDITED, () =>
      put(
        candidate,
        lineage(AUDITED),
        JSON.stringify(JSON.parse(real(lineage(AUDITED)).toString("utf-8")), null, 1),
      ),
    ),
  ],
  ["an event time after now", "input", /in the future/, () => "future"],
];

describe("#1202: a lineage is checked alike in both forms", () => {
  it.each(TRAPS)("%s: %s in both", async (_name, id, why, plant) => {
    const planted = plant();
    const over = {
      ...(Array.isArray(planted) ? { allowedPaths: planted as string[] } : {}),
      ...(planted === "future" ? { eventTime: utc(EVENT_MS + 3_600_000) } : {}),
    };
    const pub = await gate("public", over);
    const priv = await gate("private", over);
    expect(pub.v.verdict).toBe("fail");
    expect(pub.v.failures[0]!.gate).toBe(id);
    expect(pub.v.failures.map((f) => f.detail).join("\n")).toMatch(why);
    expect(priv.v).toEqual(pub.v);
    expect(priv.v.files).toBeNull();
  });
});
