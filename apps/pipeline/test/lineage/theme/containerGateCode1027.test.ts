/**
 * #1027 (design 57 §19.6 PR-a, D-57-31): the Container gate's `image` code
 * form (`containerGateCode.ts`): the gate commands run from a COPY of the
 * image's code, T is only read (its drift set against the image's record),
 * T's `data/` and `schemas/` are linked in as data. CX1–CX5 of §19.6.
 *
 * The published tree's paths are built from the served-path constants on
 * purpose: this file must not be picked up as a data test by
 * `selectDataOnlyTests` (it builds its own trees and never reads the
 * published data), so it stays out of the gate's drift set.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { getRepoRoot } from "@paperpilot/core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  runContainerGate,
  runContainerIngestGate,
  runContainerReplayGate,
  tarballUrl,
} from "../../../src/lineage/theme/containerGate.js";
import {
  buildImageCodeRecord,
  codeDriftProblems,
  execCopyProblems,
  GateCodeError,
  IMAGE_CODE_FILE,
  IMAGE_CODE_SCHEMA,
  imageCodeExecRoot,
  makeImageExecRoot,
  RUN_IMAGE_CODE_LINE_PREFIX,
  readImageCode,
  readImageCodeRecord,
  serializeImageCodeRecord,
  unsafeTreeProblems,
} from "../../../src/lineage/theme/containerGateCode.js";
import {
  gateCodeRequest,
  RUN_GATE_CODE_ENV,
  RUN_GATE_CODE_IMAGE,
} from "../../../src/lineage/theme/containerGateEnv.js";
import { computeDriftSet, type DriftSet } from "../../../src/release/gate/driftSet.js";
import { GateUsageError, rerootArgv } from "../../../src/release/gate/gate.js";
import type { Command, SpawnFn } from "../../../src/release/promoteHooks.js";
import { PUBLISHED_PREFIX, THEMES_PREFIX } from "../../../src/release/version/servedPaths.js";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const REAL = getRepoRoot();
const UNAUDITED = "chain-of-thought-prompting";
const AUDITED = "flash-attention";
const NEW = "container-gate-code-theme";
const QUALITY = `${PUBLISHED_PREFIX}lineage-quality-v1.json`;
const AGGREGATES = [
  `${THEMES_PREFIX}themes-manifest.json`,
  `${THEMES_PREFIX}_quality.json`,
  QUALITY,
];
/**
 * The event time is T's own as_of, read from the REAL quality table: it moves
 * with every publish, so a fixed date falls behind the published themes'
 * generated_at (G7, #1094). Never after now (no clock is injected here).
 */
const EVENT: string = JSON.parse(readFileSync(join(REAL, QUALITY), "utf-8")).as_of;
const lineage = (slug: string) => `${THEMES_PREFIX}${slug}/lineage.json`;
const feed = (slug: string) => `${THEMES_PREFIX}${slug}/feed.xml`;
/** A G5 CLI (in the drift set). */
const G5_CLI = "apps/pipeline/src/lineage/theme/computeThemeQualityCli.ts";
/** A vitest setup file the G8 tests load (NOT in the drift set: no test imports it). */
const SETUP = "apps/web/test/setup/jsdom-scroll.ts";
/** The marker a planted line carries (never in the image's code). */
const PLANT = "PLANTED_BY_T_1027";
/** Mentions the published layout, so the selector picks a planted test up. */
const DATA_MENTION = `// reads ${["data", "published"].join("/")}`;
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};

let DRIFT: DriftSet;
let dir: string;
let n = 0;

beforeAll(() => {
  DRIFT = computeDriftSet(REAL);
});
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gate-code-1027-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const put = (root: string, rel: string, data: string | Buffer) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), data);
};
const append = (root: string, rel: string, text: string) =>
  put(root, rel, Buffer.concat([readFileSync(join(root, rel)), Buffer.from(text)]));
const git = (cwd: string, ...args: string[]): string => {
  const r = spawnSync("git", args, { cwd, env: GIT_ENV, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

/** The repository's own drift-set files (the gate code) under `root`. */
function copyCode(root: string): void {
  for (const f of DRIFT.files) put(root, f, readFileSync(join(REAL, f)));
}

/** An image: the gate code and its record (`revision`). */
function makeImage(revision = "unknown"): string {
  const a = join(dir, `image-${n++}`);
  copyCode(a);
  writeFileSync(
    join(a, IMAGE_CODE_FILE),
    serializeImageCodeRecord(buildImageCodeRecord(a, revision)),
  );
  return a;
}

/** T's files (no git): the same gate code, data/config, two themes, the aggregates, schemas/. */
function fillTree(root: string): void {
  copyCode(root);
  cpSync(join(REAL, "data", "config"), join(root, "data", "config"), { recursive: true });
  const fx = "data/config/lineage-audit-fixtures-v1.json";
  const doc = JSON.parse(readFileSync(join(root, fx), "utf-8"));
  doc.collections = doc.collections.filter(
    (c: { collection_id: string }) =>
      !c.collection_id.startsWith("theme:") || c.collection_id === `theme:${AUDITED}`,
  );
  writeFileSync(join(root, fx), `${JSON.stringify(doc, null, 2)}\n`);
  for (const rel of [lineage(UNAUDITED), feed(UNAUDITED), lineage(AUDITED), ...AGGREGATES])
    put(root, rel, readFileSync(join(REAL, rel)));
  cpSync(join(REAL, "schemas"), join(root, "schemas"), { recursive: true });
}

/** T as a commit + its codeload-style tarball; `mutate` plants changes first. */
function makeTip(mutate: (root: string) => void = () => {}) {
  const repo = join(dir, `t-${n++}`);
  mkdirSync(repo);
  git(repo, "init", "-q", "--initial-branch=develop");
  fillTree(repo);
  mutate(repo);
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "T");
  const tip = git(repo, "rev-parse", "HEAD");
  const tree = git(repo, "rev-parse", "HEAD^{tree}");
  const r = spawnSync(
    "git",
    ["archive", "--format=tar.gz", `--prefix=automatic-paper-search-${tip}/`, tip],
    { cwd: repo, env: GIT_ENV, maxBuffer: 512 * 1024 * 1024 },
  );
  return { repo, tip, tree, tarball: r.stdout };
}

function serving(body: Buffer): typeof fetch & { urls: string[] } {
  const urls: string[] = [];
  const f = (async (url: string | URL | Request) => {
    urls.push(String(url));
    return new Response(new Uint8Array(body), { status: 200 });
  }) as typeof fetch & { urls: string[] };
  f.urls = urls;
  return f;
}

interface Call {
  argv: Command;
  cwd: string;
}
/** Records every gate command (argv, cwd) and answers 0: nothing runs. */
function recording(calls: Call[]): SpawnFn {
  return (argv, { cwd }) => {
    calls.push({ argv: [...argv], cwd });
    return { exitCode: 0 };
  };
}

/** Every regular file under `root`, not following symlinks (links reported apart). */
function walk(root: string, out: { files: string[]; links: string[] } = { files: [], links: [] }) {
  for (const e of readdirSync(root, { withFileTypes: true })) {
    const p = join(root, e.name);
    if (e.isSymbolicLink()) out.links.push(p);
    else if (e.isDirectory()) walk(p, out);
    else if (e.isFile()) out.files.push(p);
  }
  return out;
}

// ------------------------------------------------------------------ env

describe("#1027: the wrapper's code form", () => {
  it("unset = tree; exactly `image` = image; any other value is invalid (never a silent tree)", () => {
    expect(RUN_GATE_CODE_ENV).toBe("PAPERPILOT_RUN_GATE_CODE");
    expect(RUN_GATE_CODE_IMAGE).toBe("image");
    expect(gateCodeRequest({})).toBe("tree");
    expect(gateCodeRequest({ [RUN_GATE_CODE_ENV]: "image" })).toBe("image");
    for (const v of ["tree", "IMAGE", "", " image", "image\n"])
      expect(gateCodeRequest({ [RUN_GATE_CODE_ENV]: v }), JSON.stringify(v)).toBe("invalid");
  });

  it("rerootArgv re-roots paths into T at the copy, except T's data/ and schemas/", () => {
    const t = "/w/p/tree";
    const e = "/w/p/exec";
    expect(
      rerootArgv(
        [
          "pnpm",
          "exec",
          "tsx",
          `${t}/apps/pipeline/src/x.ts`,
          "--themes-dir",
          `${t}/data/x/themes`,
          `${t}/schemas/a.schema.json`,
          t,
          `${t}/datafoo/y`,
          "/w/p/treex/z",
          "apps/web",
        ],
        t,
        e,
      ),
    ).toEqual([
      "pnpm",
      "exec",
      "tsx",
      `${e}/apps/pipeline/src/x.ts`,
      "--themes-dir",
      `${t}/data/x/themes`,
      `${t}/schemas/a.schema.json`,
      e,
      `${e}/datafoo/y`,
      "/w/p/treex/z",
      "apps/web",
    ]);
  });
});

// ------------------------------------------------------------------ record

describe("#1027: the image's code record", () => {
  it("records the revision and the sha256 of every file of the image's drift set; reads back", () => {
    const a = makeImage("a".repeat(40));
    const r = readImageCodeRecord(a);
    expect(r.schema).toBe(IMAGE_CODE_SCHEMA);
    expect(r.revision).toBe("a".repeat(40));
    expect(r.drift_set).toEqual(computeDriftSet(a));
    expect(Object.keys(r.sha256).sort()).toEqual([...r.drift_set.files].sort());
    expect(r.drift_set.files.length).toBeGreaterThan(50);
    expect(() => buildImageCodeRecord(a, "HEAD")).toThrow(/bad revision/);
  });

  it("no record, an unreadable one, or one whose hashes do not cover the drift set is code_drift", () => {
    const a = makeImage();
    const good = readFileSync(join(a, IMAGE_CODE_FILE), "utf-8");
    const doc = JSON.parse(good);
    const mutations: Array<(d: typeof doc) => unknown> = [
      (d) => (d.schema = "x"),
      (d) => (d.revision = "HEAD"),
      (d) => delete d.sha256[d.drift_set.files[0]],
      (d) => (d.sha256["extra.ts"] = "0".repeat(64)),
      (d) => (d.sha256[d.drift_set.files[0]] = "zz"),
      (d) => (d.drift_set.files = "x"),
      (d) => (d.drift_set.schema = "x"),
    ];
    for (const [i, mut] of mutations.entries()) {
      const d = structuredClone(doc);
      mut(d);
      writeFileSync(join(a, IMAGE_CODE_FILE), JSON.stringify(d));
      let caught: unknown = null;
      try {
        readImageCodeRecord(a);
      } catch (e) {
        caught = e;
      }
      expect(caught, String(i)).toBeInstanceOf(GateCodeError);
      expect((caught as GateCodeError).reason, String(i)).toBe("code_drift");
    }
    writeFileSync(join(a, IMAGE_CODE_FILE), good);
    expect(readImageCodeRecord(a).revision).toBe("unknown");
    rmSync(join(a, IMAGE_CODE_FILE));
    expect(() => readImageCodeRecord(a)).toThrow(/has no readable/);
  });
});

// ------------------------------------------------------------------ drift

describe("#1027: T's gate code against the image's (read only)", () => {
  const tOf = (mutate: (root: string) => void = () => {}) => {
    const t = join(dir, `plain-${n++}`);
    fillTree(t);
    mutate(t);
    return t;
  };

  it("the same code: no problem", () => {
    expect(codeDriftProblems(readImageCodeRecord(makeImage()), tOf())).toEqual([]);
  });

  it("CX1: one byte of a G5 CLI differs → named", () => {
    const image = readImageCodeRecord(makeImage());
    const p = codeDriftProblems(
      image,
      tOf((t) => append(t, G5_CLI, `\n// ${PLANT}\n`)),
    );
    expect(p.join("\n")).toContain(G5_CLI);
  });

  it("CX2: T adds a G8 data test → the entry points differ", () => {
    const image = readImageCodeRecord(makeImage());
    const rel = "apps/pipeline/test/planted1027.test.ts";
    const p = codeDriftProblems(
      image,
      tOf((t) =>
        put(t, rel, `${DATA_MENTION}\nimport { it } from "vitest";\nit("x", () => {});\n`),
      ),
    );
    expect(p.join("\n")).toContain(`+${rel}`);
  });

  it("CX3: T changes a vitest config, a tsconfig, a package manifest or the lockfile → named", () => {
    const image = readImageCodeRecord(makeImage());
    for (const rel of [
      "apps/web/vitest.config.ts",
      "apps/pipeline/vitest.config.ts",
      "apps/pipeline/tsconfig.json",
      "tsconfig.base.json",
      "apps/web/package.json",
      "package.json",
      "pnpm-lock.yaml",
    ]) {
      expect(image.drift_set.files, rel).toContain(rel);
      const p = codeDriftProblems(
        image,
        tOf((t) => append(t, rel, "\n")),
      );
      expect(p.join("\n"), rel).toContain(rel);
    }
  });

  it("a drift-set file that is a symlink in T (same bytes) is a difference", () => {
    const image = readImageCodeRecord(makeImage());
    const p = codeDriftProblems(
      image,
      tOf((t) => {
        const elsewhere = join(dir, `elsewhere-${n++}.ts`);
        cpSync(join(t, G5_CLI), elsewhere);
        rmSync(join(t, G5_CLI));
        symlinkSync(elsewhere, join(t, G5_CLI));
      }),
    );
    expect(p.join("\n")).toContain(G5_CLI);
  });

  it("a file the image has and T lacks is a difference", () => {
    const image = readImageCodeRecord(makeImage());
    const p = codeDriftProblems(
      image,
      tOf((t) => rmSync(join(t, "pnpm-lock.yaml"))),
    );
    expect(p.join("\n")).toContain("pnpm-lock.yaml");
  });

  it("CX4: T's schemas/ (and a file outside the drift set) are data, not a difference", () => {
    const image = readImageCodeRecord(makeImage());
    const p = codeDriftProblems(
      image,
      tOf((t) => {
        const s = readdirSync(join(t, "schemas")).find((f) => f.endsWith(".schema.json"))!;
        append(t, `schemas/${s}`, "\n");
        put(t, SETUP, `// ${PLANT}\n`);
      }),
    );
    expect(p).toEqual([]);
  });
});

// ------------------------------------------------------------------ data shape

describe("#1027 CX5: T's data/ and schemas/ must be plain files", () => {
  const repoOf = (mutate: (root: string) => void) => {
    const r = join(dir, `shape-${n++}`);
    mkdirSync(r);
    git(r, "init", "-q");
    put(r, "data/config/a.json", "{}\n");
    put(r, "schemas/a.schema.json", "{}\n");
    put(r, "apps/x.ts", "export {};\n");
    mutate(r);
    git(r, "add", "-A");
    git(r, "commit", "-qm", "x");
    return r;
  };

  it("plain files (a .ts/.mjs among the data included: data is never run) pass", () => {
    const r = repoOf((root) => {
      put(root, `${THEMES_PREFIX}x/evil.ts`, `// ${PLANT}\n`);
      put(root, "data/config/evil.test.mjs", `// ${PLANT}\n`);
    });
    expect(unsafeTreeProblems(r)).toEqual([]);
  });

  it("a symlink (path escape), an executable, a missing dir or a file in its place is refused", () => {
    expect(
      unsafeTreeProblems(
        repoOf((root) => symlinkSync("/etc/passwd", join(root, "data/config/x"))),
      ).join(),
    ).toMatch(/data\/config\/x \(120000\)/);
    expect(
      unsafeTreeProblems(repoOf((root) => symlinkSync("../apps", join(root, "schemas/up")))).join(),
    ).toMatch(/schemas\/up \(120000\)/);
    expect(
      unsafeTreeProblems(
        repoOf((root) => {
          put(root, "schemas/run.sh", "#!/bin/sh\n");
          chmodSync(join(root, "schemas/run.sh"), 0o755);
        }),
      ).join(),
    ).toMatch(/schemas\/run\.sh \(100755\)/);
    expect(
      unsafeTreeProblems(
        repoOf((root) => rmSync(join(root, "schemas"), { recursive: true })),
      ).join(),
    ).toMatch(/schemas\/ is missing/);
    expect(
      unsafeTreeProblems(
        repoOf((root) => {
          rmSync(join(root, "schemas"), { recursive: true });
          put(root, "schemas", "x\n");
        }),
      ).join(),
    ).toMatch(/schemas is not a directory/);
  });
});

// ------------------------------------------------------------------ the copy

describe("#1027: the copy of the image's code", () => {
  it("is the image's code with T's data/ and schemas/ linked in; T's code is not in it", () => {
    const a = makeImage();
    mkdirSync(join(a, "node_modules"));
    const { repo } = makeTip((t) => {
      append(t, G5_CLI, `\n// ${PLANT}\n`);
      put(t, SETUP, `// ${PLANT}\n`);
    });
    const tree = join(dir, `p-${n++}`, "tree");
    mkdirSync(dirname(tree));
    cpSync(repo, tree, { recursive: true });
    const exec = makeImageExecRoot(a, tree);
    expect(basename(exec)).toBe("exec");
    expect(dirname(exec)).toBe(dirname(tree));
    for (const d of ["data", "schemas"]) {
      expect(lstatSync(join(exec, d)).isSymbolicLink()).toBe(true);
      expect(readlinkSync(join(exec, d))).toBe(join(tree, d));
    }
    expect(readlinkSync(join(exec, "node_modules"))).toBe(realpathSync(join(a, "node_modules")));
    expect(existsSync(join(exec, IMAGE_CODE_FILE))).toBe(false);
    expect(readFileSync(join(exec, G5_CLI))).toEqual(readFileSync(join(a, G5_CLI)));
    expect(existsSync(join(exec, SETUP))).toBe(false);
    for (const f of walk(exec).files) expect(readFileSync(f, "utf-8"), f).not.toContain(PLANT);
    const image = readImageCodeRecord(a);
    expect(execCopyProblems(image, exec)).toEqual([]);
    append(exec, G5_CLI, "\n");
    expect(execCopyProblems(image, exec).join()).toContain(G5_CLI);
  });

  it("imageCodeExecRoot: an image whose code changed after its record is code_drift", () => {
    const a = makeImage();
    const { repo } = makeTip();
    const tree = join(dir, `p-${n++}`, "tree");
    mkdirSync(dirname(tree));
    git(repo, "worktree", "add", "-q", "--detach", tree, "HEAD");
    append(a, G5_CLI, "\n");
    expect(() => imageCodeExecRoot(a, () => {})(tree)).toThrow(/the image's code differs/);
    const lines: string[] = [];
    const b = makeImage("b".repeat(40));
    const tree2 = join(dir, `p-${n++}`, "tree");
    mkdirSync(dirname(tree2));
    git(repo, "worktree", "add", "-q", "--detach", tree2, "HEAD");
    const exec = imageCodeExecRoot(b, (l) => lines.push(l))(tree2);
    expect(basename(exec)).toBe("exec");
    expect(lines).toHaveLength(1);
    expect(lines[0]!.startsWith(RUN_IMAGE_CODE_LINE_PREFIX)).toBe(true);
    expect(JSON.parse(lines[0]!.slice(RUN_IMAGE_CODE_LINE_PREFIX.length))).toMatchObject({
      code: "image",
      revision: "b".repeat(40),
      // #1027 S4: the record digest the wrapper confirmed
      record_sha256: readImageCode(b).sha256,
    });
  });
});

// ------------------------------------------------------------------ the Container gate

describe("#1027: runContainerGate with code: image", () => {
  const written = (): string => {
    const app = join(dir, `app-data-${n++}`);
    put(app, lineage(NEW), readFileSync(join(REAL, lineage(UNAUDITED))));
    put(app, feed(NEW), readFileSync(join(REAL, feed(UNAUDITED))));
    return join(app, lineage(NEW));
  };
  const gate = async (
    t: ReturnType<typeof makeTip>,
    appRoot: string,
    code: "tree" | "image" | "invalid" | undefined,
    calls: Call[] = [],
  ) => {
    const work = join(dir, `w-${n++}`);
    mkdirSync(work);
    const fetchImpl = serving(t.tarball);
    const lines: string[] = [];
    const r = await runContainerGate({
      lockEgress: null,
      request: { tip: t.tip, tree: t.tree },
      writtenLineage: written(),
      slug: NEW,
      appRoot,
      workParent: work,
      eventTime: EVENT,
      fetchImpl,
      spawn: recording(calls),
      ...(code !== undefined ? { code } : {}),
      log: (l) => lines.push(l),
    });
    return { r, calls, lines, work, fetchImpl };
  };

  it("passes with the same tree, files and gates as the tree form; every command runs in the copy", async () => {
    const a = makeImage();
    const t = makeTip();
    const tree = await gate(t, a, undefined);
    const image = await gate(t, a, "image");
    expect(tree.r.summary).toMatchObject({ verdict: "pass", reason: null });
    expect(image.r.summary).toMatchObject({ verdict: "pass", reason: null });
    expect(image.r.verdict?.tree).toBe(tree.r.verdict?.tree);
    expect(image.r.verdict?.files).toEqual(tree.r.verdict?.files);
    expect(image.r.summary.files_sha256).toBe(tree.r.summary.files_sha256);
    expect(image.r.verdict?.gates).toEqual(tree.r.verdict?.gates);
    expect(image.r.release?.objects.length).toBe(tree.r.release?.objects.length);
    // the tree form: every command in T (today's form, unchanged)
    expect(tree.calls.length).toBeGreaterThan(5);
    expect(new Set(tree.calls.map((c) => basename(c.cwd)))).toEqual(new Set(["tree"]));
    // the image form: the same commands, each in the copy; no argv into T's code
    expect(image.calls.length).toBe(tree.calls.length);
    for (const c of image.calls) {
      expect(basename(c.cwd), c.argv.join(" ")).toBe("exec");
      const t0 = join(dirname(c.cwd), "tree");
      for (const arg of c.argv) {
        if (arg.startsWith(`${t0}/`))
          expect(arg.slice(t0.length + 1), c.argv.join(" ")).toMatch(/^(?:data|schemas)\//);
      }
    }
    expect(image.calls.map((c) => c.argv.slice(0, 4).join(" "))).toEqual(
      tree.calls.map((c) => c.argv.slice(0, 4).join(" ")),
    );
    // G8 ran the image's tests
    expect(image.calls.some((c) => c.argv.includes("vitest"))).toBe(true);
    expect(image.lines.some((l) => l.startsWith(RUN_IMAGE_CODE_LINE_PREFIX))).toBe(true);
    expect(tree.lines.some((l) => l.startsWith(RUN_IMAGE_CODE_LINE_PREFIX))).toBe(false);
    // nothing left behind
    expect(readdirSync(image.work)).toEqual([]);
  });

  it("CX1 / CX2 / CX3: T's changed gate code is NO verdict (code_drift); nothing of T runs, nothing is left", async () => {
    const a = makeImage();
    for (const [what, mutate] of [
      ["CX1 a G5 CLI", (t: string) => append(t, G5_CLI, `\n// ${PLANT}\n`)],
      [
        "CX2 a new G8 test",
        (t: string) =>
          put(t, "apps/web/test/planted1027.test.ts", `${DATA_MENTION}\n// ${PLANT}\n`),
      ],
      [
        "CX3 a vitest config",
        (t: string) => append(t, "apps/web/vitest.config.ts", `// ${PLANT}\n`),
      ],
      ["CX3 a tsconfig", (t: string) => append(t, "apps/pipeline/tsconfig.json", "\n")],
    ] as const) {
      const t = makeTip(mutate);
      const { r, calls, work, fetchImpl } = await gate(t, a, "image");
      expect(r.summary, what).toMatchObject({ verdict: "error", reason: "code_drift" });
      expect(r.verdict, what).toBeNull();
      expect(r.release, what).toBeNull();
      expect(calls, what).toEqual([]);
      expect(fetchImpl.urls, what).toHaveLength(1);
      expect(readdirSync(work), what).toEqual([]);
      // the same T in the tree form runs T's code (the plant is live there)
      const live = await gate(t, a, undefined);
      expect(live.calls.length, what).toBeGreaterThan(0);
    }
  });

  it("a planted vitest setup file (outside the drift set) passes but only the tree form would load it", async () => {
    const a = makeImage();
    const t = makeTip((root) => put(root, SETUP, `// ${PLANT}\n`));
    const run = async (code: "image" | undefined) => {
      const seen: string[] = [];
      // what each G8 vitest run would load from its cwd
      const spy: SpawnFn = (argv, { cwd }) => {
        if (argv[0] === "pnpm" && argv[1] === "--dir") {
          const setup = join(cwd, SETUP);
          seen.push(existsSync(setup) ? readFileSync(setup, "utf-8") : "(none)");
        }
        return { exitCode: 0 };
      };
      const work = join(dir, `w-${n++}`);
      mkdirSync(work);
      const r = await runContainerGate({
        lockEgress: null,
        request: { tip: t.tip, tree: t.tree },
        writtenLineage: written(),
        slug: NEW,
        appRoot: a,
        workParent: work,
        eventTime: EVENT,
        fetchImpl: serving(t.tarball),
        spawn: spy,
        ...(code !== undefined ? { code } : {}),
        log: () => {},
      });
      return { r, seen };
    };
    const image = await run("image");
    expect(image.r.summary).toMatchObject({ verdict: "pass" });
    expect(image.seen.length).toBeGreaterThan(0);
    for (const s of image.seen) expect(s).not.toContain(PLANT);
    // today's form loads T's setup file: the plant is live there
    const tree = await run(undefined);
    expect(tree.seen.some((s) => s.includes(PLANT))).toBe(true);
    expect(image.r.summary.files_sha256).toBe(tree.r.summary.files_sha256);
  });

  it("CX5: a symlink in T's data is NO verdict (unsafe_tree) before any command", async () => {
    const a = makeImage();
    const t = makeTip((root) => symlinkSync("/etc/passwd", join(root, "data/config/escape.json")));
    const { r, calls } = await gate(t, a, "image");
    expect(r.summary).toMatchObject({ verdict: "error", reason: "unsafe_tree" });
    expect(r.release).toBeNull();
    expect(calls).toEqual([]);
  });

  it("an image without a record is code_drift; an invalid form is usage (never the tree form)", async () => {
    const a = makeImage();
    rmSync(join(a, IMAGE_CODE_FILE));
    const t = makeTip();
    const none = await gate(t, a, "image");
    expect(none.r.summary).toMatchObject({ verdict: "error", reason: "code_drift" });
    expect(none.calls).toEqual([]);
    const invalid = await gate(t, a, "invalid");
    expect(invalid.r.summary).toMatchObject({ verdict: "error", reason: "usage" });
    expect(invalid.calls).toEqual([]);
    expect(invalid.fetchImpl.urls).toEqual([]);
    // `tree` is today's form (no record needed)
    const tree = await gate(t, a, "tree");
    expect(tree.r.summary).toMatchObject({ verdict: "pass" });
  });

  it("the ingest form carries the code form too (no record = code_drift, nothing runs)", async () => {
    const a = makeImage();
    rmSync(join(a, IMAGE_CODE_FILE));
    const t = makeTip();
    const calls: Call[] = [];
    const work = join(dir, `w-${n++}`);
    mkdirSync(work);
    const r = await runContainerIngestGate({
      request: { tip: t.tip, tree: t.tree, cursor: t.tip, cursorTree: t.tree },
      appRoot: a,
      workParent: work,
      fetchImpl: serving(t.tarball),
      lockEgress: null,
      spawn: recording(calls),
      code: "image",
      log: () => {},
    });
    expect(r.summary).toMatchObject({ verdict: "error", reason: "code_drift" });
    expect(r.release).toBeNull();
    expect(calls).toEqual([]);
    expect(readdirSync(work)).toEqual([]);
  });
});

// ------------------------------------------------------------------ review gaps (C)

describe("#1027 review gaps: the record, the drift check, the data shape and rerootArgv", () => {
  const tOf = (mutate: (root: string) => void = () => {}) => {
    const t = join(dir, `plain-${n++}`);
    fillTree(t);
    mutate(t);
    return t;
  };

  it("bad record fields are code_drift: entry_points, external_packages, files, sha256, the record's shape", () => {
    const a = makeImage();
    const good = readFileSync(join(a, IMAGE_CODE_FILE), "utf-8");
    const doc = JSON.parse(good);
    const mutations: Array<[string, (d: typeof doc) => unknown]> = [
      ["entry_points not a list", (d) => (d.drift_set.entry_points = "x")],
      ["entry_points not strings", (d) => (d.drift_set.entry_points = [1])],
      ["external_packages missing", (d) => delete d.drift_set.external_packages],
      ["external_packages not strings", (d) => (d.drift_set.external_packages = [null])],
      ["files not strings", (d) => (d.drift_set.files = [1])],
      ["drift_set null", (d) => (d.drift_set = null)],
      ["sha256 a list", (d) => (d.sha256 = [])],
      ["sha256 null", (d) => (d.sha256 = null)],
      ["revision missing", (d) => delete d.revision],
      ["a list", (d) => d.drift_set.files],
    ];
    for (const [what, mut] of mutations) {
      const d = structuredClone(doc);
      const replaced = mut(d);
      writeFileSync(join(a, IMAGE_CODE_FILE), JSON.stringify(what === "a list" ? replaced : d));
      let caught: unknown = null;
      try {
        readImageCode(a);
      } catch (e) {
        caught = e;
      }
      expect(caught, what).toBeInstanceOf(GateCodeError);
      expect((caught as GateCodeError).reason, what).toBe("code_drift");
    }
    // the digest is the sha256 of the record file's bytes as read
    writeFileSync(join(a, IMAGE_CODE_FILE), good);
    expect(readImageCode(a).sha256).toBe(
      createHash("sha256")
        .update(readFileSync(join(a, IMAGE_CODE_FILE)))
        .digest("hex"),
    );
  });

  it("an external_packages or entry_points difference alone is named (same files, same bytes)", () => {
    const image = readImageCodeRecord(makeImage());
    const t = tOf();
    expect(codeDriftProblems(image, t)).toEqual([]);
    const ext = structuredClone(image);
    ext.drift_set.external_packages = [...ext.drift_set.external_packages, "left-pad"].sort();
    expect(codeDriftProblems(ext, t).join("\n")).toMatch(/external packages differ/);
    const ep = structuredClone(image);
    ep.drift_set.entry_points = ep.drift_set.entry_points.slice(1);
    expect(codeDriftProblems(ep, t).join("\n")).toMatch(/entry points differ/);
  });

  it("a drift-set file reached through a symlinked DIRECTORY (same bytes) is a difference", () => {
    const image = readImageCodeRecord(makeImage());
    const p = codeDriftProblems(
      image,
      tOf((t) => {
        const d = join(t, dirname(G5_CLI));
        const elsewhere = join(dir, `elsewhere-dir-${n++}`);
        cpSync(d, elsewhere, { recursive: true });
        rmSync(d, { recursive: true });
        symlinkSync(elsewhere, d);
        expect(lstatSync(join(t, G5_CLI)).isFile()).toBe(true);
      }),
    );
    expect(p.join("\n")).toContain(G5_CLI);
  });

  it("CX5: a gitlink (submodule entry) in data/ is refused", () => {
    const r = join(dir, `gitlink-${n++}`);
    mkdirSync(r);
    git(r, "init", "-q");
    put(r, "data/config/a.json", "{}\n");
    put(r, "schemas/a.schema.json", "{}\n");
    git(r, "add", "-A");
    git(r, "update-index", "--add", "--cacheinfo", `160000,${"a".repeat(40)},data/config/sub`);
    git(r, "commit", "-qm", "x");
    expect(unsafeTreeProblems(r).join()).toMatch(/data\/config\/sub \(160000\)/);
  });

  it("rerootArgv: exactly T's data or schemas stays; a path embedded in an argument is a usage error", () => {
    const t = "/w/p/tree";
    const e = "/w/p/exec";
    expect(rerootArgv([`${t}/data`, `${t}/schemas`, `${t}/data/`], t, e)).toEqual([
      `${t}/data`,
      `${t}/schemas`,
      `${t}/data/`,
    ]);
    // a sibling that merely shares the prefix is not T (passed on as it is)
    expect(rerootArgv([`--x=${t}x/y`, `${t}x`], t, e)).toEqual([`--x=${t}x/y`, `${t}x`]);
    for (const a of [`--root=${t}/apps/x.ts`, `--outputFile.json=${t}/r.json`, `x${t}`]) {
      expect(() => rerootArgv(["node", a], t, e), a).toThrow(GateUsageError);
      expect(() => rerootArgv(["node", a], t, e), a).toThrow(/embeds the gated tree's path/);
    }
  });
});

describe("#1027 review gaps: the replay form runs in the copy too", () => {
  it("replay with code image: every command in the copy, the same verdict and bytes as the tree form", async () => {
    const a = makeImage();
    const t = makeTip();
    // P: a theme promote on T (one feed changed + the quality table's as_of)
    put(t.repo, feed(UNAUDITED), "<feed>promoted 1027</feed>\n");
    git(t.repo, "add", "-A");
    git(t.repo, "commit", "-qm", "P");
    const promoted = git(t.repo, "rev-parse", "HEAD");
    const promotedTree = git(t.repo, "rev-parse", "HEAD^{tree}");
    const archive = (sha: string) =>
      spawnSync(
        "git",
        ["archive", "--format=tar.gz", `--prefix=automatic-paper-search-${sha}/`, sha],
        { cwd: t.repo, env: GIT_ENV, maxBuffer: 512 * 1024 * 1024 },
      ).stdout;
    const bodies = new Map([
      [tarballUrl(t.tip), archive(t.tip)],
      [tarballUrl(promoted), archive(promoted)],
    ]);
    const fetchImpl = (async (url: string | URL | Request) => {
      const b = bodies.get(String(url));
      return new Response(b === undefined ? null : new Uint8Array(b), {
        status: b === undefined ? 404 : 200,
      });
    }) as typeof fetch;
    const run = async (code: "image" | "invalid" | undefined) => {
      const calls: Call[] = [];
      const work = join(dir, `w-${n++}`);
      mkdirSync(work);
      const r = await runContainerReplayGate({
        request: { tip: t.tip, tree: t.tree, promoted, promotedTree },
        appRoot: a,
        workParent: work,
        fetchImpl,
        lockEgress: null,
        spawn: recording(calls),
        ...(code !== undefined ? { code } : {}),
        log: () => {},
      });
      expect(readdirSync(work)).toEqual([]);
      return { r, calls };
    };
    const tree = await run(undefined);
    const image = await run("image");
    expect(tree.r.verdict, JSON.stringify(tree.r.summary)).not.toBeNull();
    expect(image.r.summary.verdict).toBe(tree.r.summary.verdict);
    expect(image.r.summary.files_sha256).toBe(tree.r.summary.files_sha256);
    expect(image.r.verdict?.tree).toBe(tree.r.verdict?.tree);
    expect(tree.calls.length).toBeGreaterThan(0);
    expect(new Set(tree.calls.map((c) => basename(c.cwd)))).toEqual(new Set(["tree"]));
    expect(image.calls.length).toBe(tree.calls.length);
    expect(new Set(image.calls.map((c) => basename(c.cwd)))).toEqual(new Set(["exec"]));
    // an invalid form is usage before anything is fetched or run
    const invalid = await run("invalid");
    expect(invalid.r.summary).toMatchObject({ verdict: "error", reason: "usage" });
    expect(invalid.calls).toEqual([]);
  });
});

// ---------------------------------------------------- #1032: the startup digest

describe("#1032: the record the gate re-reads is the one the wrapper confirmed at startup", () => {
  const worktree = (repo: string): string => {
    const tree = join(dir, `p-${n++}`, "tree");
    mkdirSync(dirname(tree));
    git(repo, "worktree", "add", "-q", "--detach", tree, "HEAD");
    return tree;
  };
  const written = (): string => {
    const app = join(dir, `app-data-${n++}`);
    put(app, lineage(NEW), readFileSync(join(REAL, lineage(UNAUDITED))));
    put(app, feed(NEW), readFileSync(join(REAL, feed(UNAUDITED))));
    return join(app, lineage(NEW));
  };
  const gate = async (
    t: ReturnType<typeof makeTip>,
    appRoot: string,
    imageCode: string | null | undefined,
    code: "tree" | "image" = "image",
  ) => {
    const work = join(dir, `w-${n++}`);
    mkdirSync(work);
    const calls: Call[] = [];
    const r = await runContainerGate({
      lockEgress: null,
      request: { tip: t.tip, tree: t.tree },
      writtenLineage: written(),
      slug: NEW,
      appRoot,
      workParent: work,
      eventTime: EVENT,
      fetchImpl: serving(t.tarball),
      spawn: recording(calls),
      code,
      ...(imageCode !== undefined ? { imageCode } : {}),
      log: () => {},
    });
    return { r, calls, work };
  };

  it("imageCodeExecRoot: a record whose sha256 differs from the startup digest is code_drift, before anything else", () => {
    const a = makeImage();
    const { repo } = makeTip();
    const startup = readImageCode(a).sha256;
    // the record is rewritten (same schema, another revision) after the report
    writeFileSync(
      join(a, IMAGE_CODE_FILE),
      serializeImageCodeRecord(buildImageCodeRecord(a, "c".repeat(40))),
    );
    let caught: unknown;
    try {
      imageCodeExecRoot(a, () => {}, startup)(worktree(repo));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(GateCodeError);
    expect((caught as GateCodeError).reason).toBe("code_drift");
    expect((caught as GateCodeError).message).toContain(startup);
    // the same digest passes; no digest = no comparison (today's call)
    const now = readImageCode(a).sha256;
    const lines: string[] = [];
    expect(basename(imageCodeExecRoot(a, (l) => lines.push(l), now)(worktree(repo)))).toBe("exec");
    expect(JSON.parse(lines[0]!.slice(RUN_IMAGE_CODE_LINE_PREFIX.length))).toMatchObject({
      record_sha256: now,
    });
    expect(basename(imageCodeExecRoot(a, () => {})(worktree(repo)))).toBe("exec");
  });

  it("runContainerGate: a record changed after the startup report gives no verdict and runs nothing", async () => {
    const a = makeImage();
    const t = makeTip();
    const startup = readImageCode(a).sha256;
    const ok = await gate(t, a, startup);
    expect(ok.r.summary).toMatchObject({ verdict: "pass", reason: null });
    expect(ok.r.release).not.toBeNull();
    writeFileSync(
      join(a, IMAGE_CODE_FILE),
      serializeImageCodeRecord(buildImageCodeRecord(a, "d".repeat(40))),
    );
    const drift = await gate(t, a, startup);
    expect(drift.r.summary).toMatchObject({ verdict: "error", reason: "code_drift" });
    expect(drift.r.verdict).toBeNull();
    expect(drift.r.release).toBeNull();
    expect(drift.calls).toEqual([]);
    expect(readdirSync(drift.work)).toEqual([]);
    // without a startup digest (none confirmed) the gate reads the record as before
    expect((await gate(t, a, null)).r.summary).toMatchObject({ verdict: "pass" });
  });

  it("the tree form never compares: a stray digest changes nothing", async () => {
    const a = makeImage();
    const t = makeTip();
    const plain = await gate(t, a, undefined, "tree");
    const stray = await gate(t, a, "f".repeat(64), "tree");
    // (the summary also holds wall-clock fields, so compare what the gate decided)
    expect(stray.r.summary).toMatchObject({ verdict: "pass", reason: null });
    expect(stray.r.summary.files_sha256).toBe(plain.r.summary.files_sha256);
    expect(stray.r.verdict?.gates).toEqual(plain.r.verdict?.gates);
    expect(stray.calls.length).toBe(plain.calls.length);
  });
});
