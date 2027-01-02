/**
 * #1202 (design 58 §8.2, §11 row 5a): `runContainerVerifyGate`'s private form.
 *
 *  - its base is the commit the image was built from and nothing else; where
 *    develop is now is never asked;
 *  - it reads T and A's ungated candidate, and nothing else, every second;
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
  containerBesideSpawn,
  containerGateSpawn,
  PRIVATE_RESULT_SCHEMA,
  parseVerifySource,
  runContainerVerifyGate,
  runGroupKilledAsync,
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
import { PUBLISHED_PREFIX, THEMES_PREFIX } from "../../../src/release/version/servedPaths.js";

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

/** A's candidate: a new theme, in path order. */
const files = (): Array<[string, Buffer]> => [
  [feed(NEW), Buffer.from("<feed>1202</feed>\n")],
  [lineage(NEW), readFileSync(join(REAL, lineage(UNAUDITED)))],
];
const shas = () => Object.fromEntries(files().map(([p, b]) => [p, sha256(b)]));
const candidateManifest = (t: Tip) =>
  smokeCandidateManifest(t.tip, t.tree, NEW, {
    objects: files().map(([, bytes]) => ({ sha256: sha256(bytes), bytes })),
    draft: { files: shas(), event_time: EVENT },
  });

async function run(
  over: Partial<Parameters<typeof runContainerVerifyGate>[0]> = {},
  t: Tip = BUILT,
  waits: readonly string[] = [],
  manifest: Buffer = candidateManifest(t),
) {
  const work = join(shared, `work-${n++}`);
  mkdirSync(work);
  const requests: string[] = [];
  const pauses: number[] = [];
  const commands: string[] = [];
  const objects = new Map(files().map(([, b]) => [sha256(b), b]));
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
    besideSpawn: async (argv) => {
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
    const { r } = await run({ besideSpawn: async () => ({ exitCode: 1 }) });
    expect(r.verdict?.failures.map((f) => f.gate)).toContain("G8");
    expect(r.release).toBeNull();
    expect(r.privateResult).toBeUndefined();
  });

  it("a public run has a release and no private result; both gate alike", async () => {
    const pub = await run(PUBLIC);
    const priv = await run();
    expect(pub.r.release?.draft.schema).toBe("pipeline-release-draft-v1");
    expect(pub.r).not.toHaveProperty("privateResult");
    expect(priv.r.verdict).toEqual(pub.r.verdict);
    expect(priv.commands).toHaveLength(pub.commands.length);
    const g8 = (commands: string[]) => commands.filter((c) => c.includes(" vitest run "));
    expect(g8(pub.commands).length).toBeGreaterThan(0);
    expect(g8(priv.commands)).toEqual(g8(pub.commands));
  });

  it("neither form takes the other's output as its source", async () => {
    // public -> private: a release, asked for or served
    const asked = await run({ request: { tip: BUILT.tip, tree: BUILT.tree, prefetch: true } });
    expect(asked.r.summary.reason).toBe("usage");
    expect(asked.requests).toEqual([]);
    const release = Buffer.from(
      JSON.stringify({ schema: "paperpilot-release-v1", channel: "shadow", base_tip: BUILT.tip }),
    );
    const served = await run({}, BUILT, [], release);
    expect(served.r.summary.reason).toBe("not_a_candidate");
    // private -> public: as a release and as a candidate
    const result = Buffer.from(JSON.stringify((await run()).r.privateResult!.manifest));
    expect(() => parseVerifySource(result, BUILT.tip)).toThrow();
    const again = await run(PUBLIC, BUILT, [], result);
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
      "apps/pipeline/src/release/gate/gate.ts",
    ]);
  });
});

describe("#1202: the spawner beside answers like the gate's own", () => {
  const node = (script: string) => [process.execPath, ["-e", script]] as const;
  const within = (ms: number) => ({ cwd: shared, env: process.env, deadline: Date.now() + ms });

  it("exit code, budget (the whole process group), a missing binary", async () => {
    expect(await runGroupKilledAsync(...node("process.exit(3)"), within(60_000))).toEqual({
      exitCode: 3,
      timedOut: false,
      error: null,
    });
    const late = `setTimeout(() => require("fs").writeFileSync(${JSON.stringify(join(shared, "late"))}, "x"), 4000)`;
    const slow = `require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(late)}]); setTimeout(() => {}, 60000)`;
    expect(await runGroupKilledAsync(...node(slow), within(2_000))).toMatchObject({
      exitCode: 124,
      timedOut: true,
    });
    await new Promise((done) => setTimeout(done, 4_500));
    expect(readdirSync(shared)).not.toContain("late");
    const gone = await runGroupKilledAsync(join(shared, "no-such-binary"), [], within(60_000));
    expect(gone.exitCode).toBe(127);
    expect(gone.error).not.toBeNull();
  });

  it("refuses what the gate's spawner refuses, and everything once the budget is spent", async () => {
    const quiet = () => {};
    const unknown = ["pnpm", "run", "x"];
    for (const argv of [unknown, ["pnpm", "install", "--frozen-lockfile", "--offline"]]) {
      const own = containerGateSpawn(REAL, quiet, Date.now() + 60_000, 4)(argv, { cwd: repo });
      const beside = containerBesideSpawn(REAL, quiet, Date.now() + 60_000, 4);
      expect(await beside(argv, { cwd: repo }), argv.join(" ")).toEqual(own);
    }
    const spent = containerBesideSpawn(REAL, quiet, Date.now() - 1, 4);
    expect(await spent(unknown, { cwd: repo })).toEqual({ exitCode: 124 });
    expect(spent.timedOut()).toBe(true);
  });
});
