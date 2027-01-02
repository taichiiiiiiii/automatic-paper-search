/**
 * #1202 (design 58 §8.2, §11 row 5a): `runContainerVerifyGate`'s private form.
 *
 *  - its base is the commit the image was built from and nothing else; where
 *    develop is now is never asked;
 *  - it reads T and A's ungated candidate, and nothing else, every second;
 *  - it is the public form's gate: the same call, the same commands in the same
 *    order, and a lineage one form refuses is refused alike by the other;
 *  - a pass leaves the theme's own files, never a release;
 *  - nothing outside can choose it.
 *
 * Published paths are built from the served-path constants (this file stays
 * out of the data-only selection / drift set).
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getRepoRoot } from "@paperpilot/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  PRIVATE_RESULT_SCHEMA,
  parseVerifySource,
  runContainerVerifyGate,
  tarballUrl,
  VERIFY_PRIVATE_POLL_MS,
} from "../../../src/lineage/theme/containerGate.js";
import {
  buildImageCodeRecord,
  IMAGE_CODE_FILE,
  serializeImageCodeRecord,
} from "../../../src/lineage/theme/containerGateCode.js";
import {
  RUN_GATE_CODE_ENV,
  RUN_GATE_MODE_ENV,
  RUN_GATE_TIP_ENV,
  RUN_GATE_TREE_ENV,
  RUN_VERIFY_MANIFEST_PATH,
  RUN_VERIFY_OBJECT_PREFIX,
  verifyGateRequest,
} from "../../../src/lineage/theme/containerGateEnv.js";
import { smokeCandidateManifest } from "../../../src/lineage/theme/containerGateSmokeCli.js";
import { main } from "../../../src/lineage/theme/containerRunCli.js";
import { computeDriftSet, type DriftSet } from "../../../src/release/gate/driftSet.js";
import type { GateOptions } from "../../../src/release/gate/gate.js";
import { PUBLISHED_PREFIX, THEMES_PREFIX } from "../../../src/release/version/servedPaths.js";
import { plantFastRcnnPair } from "../../release/support/samePaperNodes.js";

/** Every call of the (real) gate. */
const gateCalls = vi.hoisted(() => [] as unknown[]);
vi.mock("../../../src/release/gate/gate.js", async (original) => {
  const real = await original<typeof import("../../../src/release/gate/gate.js")>();
  return {
    ...real,
    runGate: (o: GateOptions) => {
      gateCalls.push(o);
      return real.runGate(o);
    },
  };
});

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const REAL = getRepoRoot();
const UNAUDITED = "chain-of-thought-prompting";
const AUDITED = "flash-attention";
const NEW = "private-theme-1202";
const QUALITY = `${PUBLISHED_PREFIX}lineage-quality-v1.json`;
const AGGREGATES = [
  `${THEMES_PREFIX}themes-manifest.json`,
  `${THEMES_PREFIX}_quality.json`,
  QUALITY,
];
const lineage = (slug: string) => `${THEMES_PREFIX}${slug}/lineage.json`;
const feed = (slug: string) => `${THEMES_PREFIX}${slug}/feed.xml`;
const RESULT_URL = "http://run-result.paperpilot.internal/v1/summary";
/** T's own as_of (it moves with every publish, #1094). */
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
const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const put = (root: string, rel: string, data: string | Buffer) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), data);
};

interface Tip {
  tip: string;
  tree: string;
  tarball: Buffer;
}
let shared: string;
let DRIFT: DriftSet;
let repo: string;
/** The commit the image was built from, and develop's tip after another merge. */
let BUILT: Tip;
let MOVED: Tip;
let IMAGE: string;
let n = 0;

const git = (...args: string[]): string => {
  const r = spawnSync("git", args, { cwd: repo, env: GIT_ENV, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const head = (): Tip => {
  const tip = git("rev-parse", "HEAD");
  const tarball = spawnSync(
    "git",
    ["archive", "--format=tar.gz", `--prefix=automatic-paper-search-${tip}/`, tip],
    { cwd: repo, env: GIT_ENV, maxBuffer: 512 * 1024 * 1024 },
  ).stdout as Buffer;
  return { tip, tree: git("rev-parse", "HEAD^{tree}"), tarball };
};
const image = (revision: string): string => {
  const root = join(shared, `image-${n++}`);
  for (const f of DRIFT.files) put(root, f, readFileSync(join(REAL, f)));
  writeFileSync(
    join(root, IMAGE_CODE_FILE),
    serializeImageCodeRecord(buildImageCodeRecord(root, revision)),
  );
  return root;
};

beforeAll(() => {
  DRIFT = computeDriftSet(REAL);
  shared = mkdtempSync(join(tmpdir(), "private-gate-1202-"));
  repo = join(shared, "repo");
  mkdirSync(repo);
  git("init", "-q", "--initial-branch=develop");
  for (const f of DRIFT.files) put(repo, f, readFileSync(join(REAL, f)));
  cpSync(join(REAL, "schemas"), join(repo, "schemas"), { recursive: true });
  cpSync(join(REAL, "data", "config"), join(repo, "data", "config"), { recursive: true });
  const fx = "data/config/lineage-audit-fixtures-v1.json";
  const doc = JSON.parse(readFileSync(join(repo, fx), "utf-8"));
  doc.collections = doc.collections.filter(
    (c: { collection_id: string }) =>
      !c.collection_id.startsWith("theme:") || c.collection_id === `theme:${AUDITED}`,
  );
  writeFileSync(join(repo, fx), `${JSON.stringify(doc, null, 2)}\n`);
  for (const rel of [lineage(UNAUDITED), feed(UNAUDITED), lineage(AUDITED), ...AGGREGATES])
    put(repo, rel, readFileSync(join(REAL, rel)));
  git("add", "-A");
  git("commit", "-qm", "the image's commit");
  BUILT = head();
  // Another merge lands while the private run is going.
  put(repo, "README.md", "develop moved\n");
  git("add", "-A");
  git("commit", "-qm", "develop moved");
  MOVED = head();
  IMAGE = image(BUILT.tip);
});
afterAll(() => {
  rmSync(shared, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** A's candidate. */
interface Candidate {
  slug: string;
  files: Array<[string, Buffer]>;
  event: string;
}
/** A new theme, in path order. */
const files = (): Array<[string, Buffer]> => [
  [feed(NEW), Buffer.from("<feed>1202</feed>\n")],
  [lineage(NEW), readFileSync(join(REAL, lineage(UNAUDITED)))],
];
const good = (): Candidate => ({ slug: NEW, files: files(), event: EVENT });
const shas = (of = files()) => Object.fromEntries(of.map(([p, b]) => [p, sha256(b)]));
const candidateManifest = (t: Tip, c: Candidate) =>
  smokeCandidateManifest(t.tip, t.tree, c.slug, {
    objects: c.files.map(([, bytes]) => ({ sha256: sha256(bytes), bytes })),
    draft: { files: shas(c.files), event_time: c.event },
  });

async function run(
  over: Partial<Parameters<typeof runContainerVerifyGate>[0]> = {},
  t: Tip = BUILT,
  waits: readonly string[] = [],
  c: Candidate = good(),
  manifest: Buffer = candidateManifest(t, c),
) {
  const work = join(shared, `work-${n++}`);
  mkdirSync(work);
  const requests: string[] = [];
  const pauses: number[] = [];
  const commands: string[] = [];
  const objects = new Map(c.files.map(([, b]) => [sha256(b), b]));
  const left = [...waits];
  const answer = (b: Buffer) =>
    new Response(new Uint8Array(b), {
      status: 200,
      headers: { "x-paperpilot-sha256": sha256(b) },
    });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requests.push(`${init?.method ?? "GET"} ${url}`);
    if (url === tarballUrl(t.tip)) return new Response(new Uint8Array(t.tarball), { status: 200 });
    const u = new URL(url);
    if (u.pathname === RUN_VERIFY_MANIFEST_PATH) {
      const retryAfter = left.shift();
      return retryAfter === undefined
        ? answer(manifest)
        : new Response("{}", { status: 202, headers: { "retry-after": retryAfter } });
    }
    const b = objects.get(u.pathname.slice(RUN_VERIFY_OBJECT_PREFIX.length));
    return b === undefined ? new Response(null, { status: 404 }) : answer(b);
  }) as typeof fetch;
  const r = await runContainerVerifyGate({
    request: { tip: t.tip, tree: t.tree, prefetch: true, source: "candidate" },
    resultUrl: RESULT_URL,
    appRoot: IMAGE,
    workParent: work,
    fetchImpl,
    lockEgress: async () => true,
    spawn: (argv) => {
      commands.push(argv.join(" "));
      return { exitCode: 0 };
    },
    code: "image",
    log: () => {},
    sleep: async (ms) => {
      pauses.push(ms);
    },
    privateForm: true,
    ...over,
  });
  expect(readdirSync(work)).toEqual([]);
  return { r, requests, pauses, commands };
}
const PUBLIC = { privateForm: undefined } as const;

describe("#1202: the base is the image's commit", () => {
  it("passes on it after develop moved, without asking where develop is", async () => {
    expect(MOVED.tip).not.toBe(BUILT.tip);
    const { r, requests } = await run();
    expect(r.summary.reason, JSON.stringify(r.verdict?.failures)).toBeNull();
    expect(r.verdict).toMatchObject({ verdict: "pass", tip: BUILT.tip, base: BUILT.tip });
    // T, then A's candidate. Of GitHub only T itself; nothing is sent anywhere.
    const host = new URL(RESULT_URL).origin;
    expect(requests).toEqual([
      `GET ${tarballUrl(BUILT.tip)}`,
      `GET ${host}${RUN_VERIFY_MANIFEST_PATH}`,
      ...files().map(([, b]) => `GET ${host}${RUN_VERIFY_OBJECT_PREFIX}${sha256(b)}`),
    ]);
  });

  it("any other commit has no verdict, develop's tip with the same code included", async () => {
    const { r, requests, commands } = await run({}, MOVED);
    expect(r).toMatchObject({ verdict: null, release: null });
    expect(r.summary.reason).toBe("code_drift");
    expect(r.privateResult).toBeUndefined();
    expect([requests, commands]).toEqual([[], []]);
    // The public form takes that tip: there only the code has to match.
    expect((await run(PUBLIC, MOVED)).r.verdict?.verdict).toBe("pass");
  });

  it("an image that does not know its commit, or has no record, has no private form", async () => {
    for (const appRoot of [image("unknown"), join(shared, "no-image")]) {
      const { r, requests } = await run({ appRoot });
      expect(r.summary.reason).toBe("code_drift");
      expect(requests).toEqual([]);
    }
  });

  it("a tree that is not that commit's has no verdict", async () => {
    const { r } = await run({}, { ...BUILT, tree: MOVED.tree });
    expect(r.verdict).toBeNull();
    expect(r.summary.reason).toBe("tree_mismatch");
  });
});

describe("#1202: the wait", () => {
  it("private: every second whatever the Worker says; public: as the Worker says", async () => {
    expect(VERIFY_PRIVATE_POLL_MS).toBe(1_000);
    expect((await run({}, BUILT, ["5", "30", "5"])).pauses).toEqual([1_000, 1_000, 1_000]);
    expect((await run(PUBLIC, BUILT, ["5", "30", "5"])).pauses).toEqual([5_000, 30_000, 5_000]);
  });
});

const words = (c: string) =>
  c.replace(/\S*\/paperpilot-gate\.[^/\s]+\/tree\//g, "<tree>/").replaceAll(EVENT, "<as_of>");
const SRC = "pnpm exec tsx apps/pipeline/src";
/** What the public form runs before G8, word by word. */
const BEFORE_G8 = [
  "pnpm install --frozen-lockfile --offline",
  `${SRC}/lineage/theme/generateThemesManifestCli.ts --themes-dir <tree>/${THEMES_PREFIX.slice(0, -1)}`,
  `${SRC}/lineage/theme/computeThemeQualityCli.ts --now <as_of>`,
  `${SRC}/lineage/quality/buildLineageQualityCli.ts --as-of <as_of>`,
  `${SRC}/lineage/quality/auditLineageQualityCli.ts`,
  `${SRC}/lineage/theme/auditThemeSeedsCli.ts`,
  `${SRC}/release/derived/searchIndexCli.ts --check`,
];

describe("#1202: both forms are one gate", () => {
  it("the same commands in the same order: the pinned ones, every data test, the no-skip gate", async () => {
    const pub = await run(PUBLIC);
    const priv = await run();
    const commands = pub.commands.map(words);
    expect(commands.slice(0, BEFORE_G8.length)).toEqual(BEFORE_G8);
    const g8 = commands.slice(BEFORE_G8.length, -1);
    const ran = g8.flatMap((c) => {
      const pkg = /^pnpm --dir (\S+) exec vitest run /.exec(c)?.[1];
      return (c.match(/\S+\.test\.tsx?(?= )/g) ?? []).map((f) => `${pkg}/${f}`);
    });
    const all = DRIFT.entry_points.filter((f) => /\.test\.tsx?$/.test(f));
    expect(all.length).toBeGreaterThan(40);
    expect(ran.sort()).toEqual([...all].sort());
    expect(commands.at(-1)!.startsWith(`${SRC}/release/cli.ts no-skip-gate `)).toBe(true);
    expect(priv.commands.map(words)).toEqual(commands);
    expect(priv.r.verdict).toEqual(pub.r.verdict);
  });

  it("the gate is called with the same arguments", async () => {
    gateCalls.length = 0;
    await run(PUBLIC);
    await run();
    const seen = (gateCalls as GateOptions[]).map((o) => ({
      names: Object.keys(o).sort(),
      // the restored T is one commit without a parent: base = tip
      oneBase: o.base === o.tip,
      allowed: o.allowedPaths,
      event: o.eventTime,
      code: typeof o.execRoot,
    }));
    expect(seen).toHaveLength(2);
    expect(seen[0]).toMatchObject({ oneBase: true, event: EVENT, code: "function" });
    expect(seen[1]).toEqual(seen[0]);
  });
});

type Doc = {
  nodes: Record<string, unknown>[];
  edges: Record<string, unknown>[];
  [k: string]: unknown;
};
/** The good lineage with one fault, as theme `slug`. */
const edited =
  (edit: (d: Doc) => void, slug = NEW) =>
  (): Candidate => {
    const d = JSON.parse(readFileSync(join(REAL, lineage(UNAUDITED)), "utf-8")) as Doc;
    edit(d);
    return { slug, event: EVENT, files: [[lineage(slug), Buffer.from(JSON.stringify(d))]] };
  };
const onEdge = (edit: (e: Record<string, unknown>) => void) =>
  edited((d) => edit(d.edges.find((e) => e.relation === "extends") ?? d.edges[0]!));
const withFile = (path: string, text: string) => (): Candidate => ({
  ...good(),
  files: [...files().filter(([p]) => p !== path), [path, Buffer.from(text)]],
});

/** What is wrong, who says so (a gate, or the reason of a run without verdict), its words. */
const TRAPS: Array<[string, string, RegExp | null, () => Candidate]> = [
  ["another theme's file", "not_a_candidate", null, withFile(feed(UNAUDITED), "<a/>")],
  ["an aggregate", "not_a_candidate", null, withFile(QUALITY, "{}")],
  [
    "a file that is not served",
    "not_a_candidate",
    null,
    withFile(`${THEMES_PREFIX}${NEW}/x.txt`, "x"),
  ],
  [
    "an event time after now",
    "input",
    /in the future/,
    () => ({
      ...good(),
      event: new Date(Date.now() + 3_600_000).toISOString().replace(/\.\d{3}Z$/, "Z"),
    }),
  ],
  ["not JSON", "G2", /not JSON/, withFile(lineage(NEW), "{")],
  ["an empty feed", "G2", /empty feed/, withFile(feed(NEW), " \n")],
  [
    "another schema version",
    "G2",
    /artifact_schema_version/,
    edited((d) => Object.assign(d, { schema_version: "x" })),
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
    edited((d) => void plantFastRcnnPair(d as never, { sameAuthor: true })),
  ],
  [
    "a replacement the publication gate would block",
    "G3",
    /publish guard/,
    edited((d) => Object.assign(d, { edges: [] }), UNAUDITED),
  ],
  [
    "a replacement of an audited theme",
    "G3",
    /publish guard/,
    () => {
      const d = JSON.parse(readFileSync(join(REAL, lineage(AUDITED)), "utf-8"));
      return {
        slug: AUDITED,
        event: EVENT,
        files: [[lineage(AUDITED), Buffer.from(JSON.stringify(d, null, 1))]],
      };
    },
  ],
];

/** Without the clock of the run, which the words about a future event name. */
const still = (v: unknown) =>
  JSON.parse(JSON.stringify(v).replace(/after now \([^)]*\)/g, "after now"));

describe("#1202: a lineage is refused alike in both forms", () => {
  it.each(TRAPS)("%s: %s", async (_name, who, says, plant) => {
    const c = plant();
    const pub = await run(PUBLIC, BUILT, [], c);
    const priv = await run({}, BUILT, [], c);
    if (says === null) expect([pub.r.verdict, pub.r.summary.reason]).toEqual([null, who]);
    else {
      expect(pub.r.verdict?.verdict).toBe("fail");
      expect(pub.r.verdict?.failures[0]?.gate).toBe(who);
      expect(pub.r.verdict?.failures.map((f) => f.detail).join("\n")).toMatch(says);
    }
    expect(still(priv.r.verdict)).toEqual(still(pub.r.verdict));
    expect(priv.r.summary.reason).toBe(pub.r.summary.reason);
    expect(priv.r.release).toBeNull();
    expect(priv.r.privateResult).toBeUndefined();
  });

  it.each([
    ["the seed audit", "auditThemeSeedsCli", "G6"],
    ["the search index", "searchIndexCli", "G6"],
    ["a data test", " vitest run ", "G8"],
    ["a skipped test", "no-skip-gate", "G9"],
  ])("%s (%s) that fails: %s", async (_name, part, gate) => {
    const spawn = (argv: readonly string[]) => ({
      exitCode: argv.join(" ").includes(part) ? 1 : 0,
    });
    const pub = await run({ ...PUBLIC, spawn });
    const priv = await run({ spawn });
    expect(pub.r.verdict?.failures[0]?.gate).toBe(gate);
    expect(priv.r.verdict).toEqual(pub.r.verdict);
    expect(priv.r.privateResult).toBeUndefined();
  });
});

describe("#1202: what a private run leaves is never a release", () => {
  it("a pass: the theme's own files; no release, no aggregate, no other theme", async () => {
    const { r } = await run();
    expect(r.release).toBeNull();
    const { manifest, objects } = r.privateResult!;
    expect(manifest).toEqual({
      schema: PRIVATE_RESULT_SCHEMA,
      image_commit: BUILT.tip,
      files: shas(),
      as_of: EVENT,
      gates: r.verdict!.gates,
    });
    expect(objects.map((o) => o.sha256).sort()).toEqual(Object.values(shas()).sort());
    for (const o of objects) expect(sha256(o.bytes)).toBe(o.sha256);
  });

  it("a failing gate leaves nothing", async () => {
    const { r } = await run({
      spawn: (argv) => ({ exitCode: argv.includes("vitest") ? 1 : 0 }),
    });
    expect(new Set(r.verdict?.failures.map((f) => f.gate))).toEqual(new Set(["G8"]));
    expect(r.release).toBeNull();
    expect(r.privateResult).toBeUndefined();
  });

  it("a public run has a release and no private result", async () => {
    const { r } = await run(PUBLIC);
    expect(r.release?.draft.schema).toBe("pipeline-release-draft-v1");
    expect(r).not.toHaveProperty("privateResult");
  });

  it("neither form takes the other's output as its source", async () => {
    // public -> private: a release, asked for or served
    const asked = await run({ request: { tip: BUILT.tip, tree: BUILT.tree, prefetch: true } });
    expect(asked.r.summary.reason).toBe("usage");
    expect(asked.requests).toEqual([]);
    const release = Buffer.from(
      JSON.stringify({ schema: "paperpilot-release-v1", channel: "shadow", base_tip: BUILT.tip }),
    );
    const served = await run({}, BUILT, [], good(), release);
    expect(served.r.summary.reason).toBe("not_a_candidate");
    // private -> public: as a release and as a candidate
    const result = Buffer.from(JSON.stringify((await run()).r.privateResult!.manifest));
    expect(() => parseVerifySource(result, BUILT.tip)).toThrow();
    const again = await run(PUBLIC, BUILT, [], good(), result);
    expect(again.r.summary.reason).toBe("not_a_candidate");
    expect(again.r.release).toBeNull();
  });
});

describe("#1202: nothing outside can choose it", () => {
  const env = {
    [RUN_GATE_TIP_ENV]: "a".repeat(40),
    [RUN_GATE_TREE_ENV]: "b".repeat(40),
    [RUN_GATE_CODE_ENV]: "image",
  };

  it("no env of the wrapper names it: an unknown mode gates nothing", async () => {
    const seen: unknown[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await main([], {
        env: { ...env, [RUN_GATE_MODE_ENV]: "private" },
        ingest: async (request) => {
          seen.push(request);
          return 2;
        },
        kernel: () => ({ kernel: "x64-vnni", cpu: "test" }),
      });
    } finally {
      vi.restoreAllMocks();
    }
    expect(seen).toEqual(["invalid"]);
    expect(
      verifyGateRequest({
        ...env,
        [RUN_GATE_MODE_ENV]: "verify",
        PAPERPILOT_RUN_GATE_PRIVATE: "on",
      }),
    ).toEqual({ tip: "a".repeat(40), tree: "b".repeat(40) });
  });

  it("only the gate and the image smoke name it in the sources", () => {
    const users: string[] = [];
    for (const root of ["apps/api/src", "apps/pipeline/src", "apps/web/lib", "packages/core/src"])
      for (const f of readdirSync(join(REAL, root), { recursive: true, encoding: "utf-8" }))
        if (/\.ts$/.test(f) && /\bprivateForm\b/.test(readFileSync(join(REAL, root, f), "utf-8")))
          users.push(`${root}/${f}`);
    expect(users.sort()).toEqual([
      "apps/pipeline/src/lineage/theme/containerGate.ts",
      "apps/pipeline/src/lineage/theme/containerGateSmokeCli.ts",
    ]);
  });
});

describe("#1202: the guards around the gate hold in the private form too", () => {
  it("an egress that does not lock: no gate", async () => {
    const { r, commands } = await run({ lockEgress: async () => false });
    expect([r.verdict, r.summary.reason, commands]).toEqual([null, "egress_lock_failed", []]);
  });

  it("the image's commit, but other gate code than its record: no gate", async () => {
    const appRoot = image(BUILT.tip);
    const f = "apps/pipeline/src/release/gate/gate.ts";
    put(appRoot, f, `${readFileSync(join(REAL, f), "utf-8")}\n`);
    writeFileSync(
      join(appRoot, IMAGE_CODE_FILE),
      serializeImageCodeRecord(buildImageCodeRecord(appRoot, BUILT.tip)),
    );
    const { r, commands } = await run({ appRoot });
    expect([r.verdict, r.summary.reason, commands]).toEqual([null, "code_drift", []]);
  });

  it("a gate command past the budget: no verdict, no result", async () => {
    const spawn = Object.assign(() => ({ exitCode: 0 }), { timedOut: () => true });
    const { r } = await run({ spawn });
    expect([r.verdict, r.summary.reason]).toEqual([null, "timed_out"]);
    expect(r.privateResult).toBeUndefined();
  });

  it("other bytes under a candidate's sha256: no gate", async () => {
    const manifest = candidateManifest(BUILT, good());
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === tarballUrl(BUILT.tip)) return new Response(new Uint8Array(BUILT.tarball));
      const named = new URL(url).pathname.slice(RUN_VERIFY_OBJECT_PREFIX.length);
      const isManifest = new URL(url).pathname === RUN_VERIFY_MANIFEST_PATH;
      return new Response(new Uint8Array(isManifest ? manifest : Buffer.from("other")), {
        headers: { "x-paperpilot-sha256": isManifest ? sha256(manifest) : named },
      });
    }) as typeof fetch;
    const { r, commands } = await run({ fetchImpl });
    expect([r.verdict, r.summary.reason, commands]).toEqual([null, "candidate_mismatch", []]);
  });
});
