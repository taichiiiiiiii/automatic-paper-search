/**
 * #1044 (design 57 §19.6 PR-d, D-57-31 / D-57-32): the Container gate's VERIFY
 * form — a new Container re-checks an earlier theme build's release.
 *
 *  - the wrapper's env request (`verifyGateRequest`): the verify mode with a
 *    40-hex T and the image form, or `invalid` (never a theme build, never the
 *    tree form); the ingest / replay parsers ignore it;
 *  - the source release (`parseVerifySource`) and its candidate against T
 *    (`verifyDiffEntries` → `classifyReplayDiff`): theme files whose blob
 *    differs, aggregates rebuilt, a deletion / an outside path / no change =
 *    `not_a_candidate`;
 *  - `runContainerVerifyGate`: manifest → T → objects (each checked against
 *    the source's sha256, git blob, size: CX7) → egress lock → the publish
 *    form on T with the IMAGE's code only (every command in the copy);
 *  - the wrapper (`runVerify`, `main`): no theme CLI, release → gate.json →
 *    summary; exit 0 with a verdict, 2 without.
 *
 * Published paths are built from the served-path constants (this file reads
 * no published data and stays out of the data-only selection / drift set).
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
import { basename, dirname, join } from "node:path";
import { getRepoRoot } from "@paperpilot/core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  classifyReplayDiff,
  ingestGateRequest,
  parseVerifySource,
  RUN_GATE_CODE_ENV,
  RUN_GATE_MODE_ENV,
  RUN_GATE_MODE_VERIFY,
  RUN_GATE_TIP_ENV,
  RUN_GATE_TREE_ENV,
  RUN_VERIFY_MANIFEST_PATH,
  RUN_VERIFY_OBJECT_PREFIX,
  replayGateRequest,
  runContainerVerifyGate,
  tarballUrl,
  verifyDiffEntries,
  verifyGateRequest,
} from "../../../src/lineage/theme/containerGate.js";
import {
  buildImageCodeRecord,
  IMAGE_CODE_FILE,
  serializeImageCodeRecord,
} from "../../../src/lineage/theme/containerGateCode.js";
import { main, runVerify } from "../../../src/lineage/theme/containerRunCli.js";
import { computeDriftSet, type DriftSet } from "../../../src/release/gate/driftSet.js";
import type { Command, SpawnFn } from "../../../src/release/promoteHooks.js";
import { PUBLISHED_PREFIX, THEMES_PREFIX } from "../../../src/release/version/servedPaths.js";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const REAL = getRepoRoot();
const UNAUDITED = "chain-of-thought-prompting";
const AUDITED = "flash-attention";
const QUALITY = `${PUBLISHED_PREFIX}lineage-quality-v1.json`;
const AGGREGATES = [
  `${THEMES_PREFIX}themes-manifest.json`,
  `${THEMES_PREFIX}_quality.json`,
  QUALITY,
];
const lineage = (slug: string) => `${THEMES_PREFIX}${slug}/lineage.json`;
const feed = (slug: string) => `${THEMES_PREFIX}${slug}/feed.xml`;
const RESULT_URL = "http://run-result.paperpilot.internal/v1/summary";
/**
 * The event time is T's own as_of, read from the REAL quality table: it moves
 * with every publish, so a fixed date falls behind the published themes'
 * generated_at (G7, #1094). Never after now (no clock is injected here).
 */
const EVENT: string = JSON.parse(readFileSync(join(REAL, QUALITY), "utf-8")).as_of;
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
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
  dir = mkdtempSync(join(tmpdir(), "verify-1044-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const put = (root: string, rel: string, data: string | Buffer) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), data);
};
const git = (cwd: string, ...args: string[]): string => {
  const r = spawnSync("git", args, { cwd, env: GIT_ENV, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const gitBlob = (b: Buffer) =>
  createHash("sha1").update(`blob ${b.byteLength}\0`).update(b).digest("hex");

function makeImage(): string {
  const a = join(dir, `image-${n++}`);
  for (const f of DRIFT.files) put(a, f, readFileSync(join(REAL, f)));
  writeFileSync(
    join(a, IMAGE_CODE_FILE),
    serializeImageCodeRecord(buildImageCodeRecord(a, "unknown")),
  );
  return a;
}

/** T: the gate code, data/config, two themes, the aggregates, schemas/ (as a commit + tarball). */
function makeTip() {
  const repo = join(dir, `t-${n++}`);
  mkdirSync(repo);
  git(repo, "init", "-q", "--initial-branch=develop");
  for (const f of DRIFT.files) put(repo, f, readFileSync(join(REAL, f)));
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
  cpSync(join(REAL, "schemas"), join(repo, "schemas"), { recursive: true });
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "T");
  const tip = git(repo, "rev-parse", "HEAD");
  const tree = git(repo, "rev-parse", "HEAD^{tree}");
  const tarball = spawnSync(
    "git",
    ["archive", "--format=tar.gz", `--prefix=automatic-paper-search-${tip}/`, tip],
    { cwd: repo, env: GIT_ENV, maxBuffer: 512 * 1024 * 1024 },
  ).stdout as Buffer;
  return { repo, tip, tree, tarball };
}

/** T's served files (path → bytes). */
function servedOf(t: ReturnType<typeof makeTip>): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  for (const rel of [lineage(UNAUDITED), feed(UNAUDITED), lineage(AUDITED), ...AGGREGATES])
    out.set(rel, readFileSync(join(t.repo, rel)));
  return out;
}

/** A source release (paperpilot-release-v1) of `files` on `tip`. */
function release(
  tip: string,
  files: ReadonlyMap<string, Buffer>,
  over: Record<string, unknown> = {},
) {
  const entries: Record<string, unknown> = {};
  for (const [path, b] of [...files].sort(([x], [y]) => (x < y ? -1 : 1)))
    entries[path] = {
      sha256: sha256(b),
      size: b.byteLength,
      git_blob: gitBlob(b),
      content_type: "application/json",
    };
  return Buffer.from(
    JSON.stringify({
      schema: "paperpilot-release-v1",
      channel: "shadow",
      version_id: "v-20261228T010203Z-abcdef",
      parent_version_id: null,
      kind: "publish",
      queue_item_id: "shadow-run-a",
      request_id: "shadow-run-a",
      base_tip: tip,
      data_commit: tip,
      publisher_commit: null,
      build_epoch: 0,
      image: null,
      inputs: {},
      as_of: EVENT,
      as_of_inputs: { event_time: EVENT, tip_as_of: null },
      files: entries,
      removed: [],
      gates: [],
      held_themes: [],
      created_at: "2026-12-28T01:02:04.000Z",
      ...over,
    }),
  );
}

interface Served {
  manifest: Buffer;
  objects: Map<string, Buffer>;
  /** Overrides per path on the run-result host (status, or other bytes). */
  answer?: (path: string) => Response | null;
}

/** codeload (T) and a stub run-result host; records the order of every request. */
function host(t: ReturnType<typeof makeTip>, s: Served, order: string[]) {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    expect(init?.redirect).toBe("manual");
    if (url === tarballUrl(t.tip)) {
      order.push("T");
      return new Response(new Uint8Array(t.tarball), { status: 200 });
    }
    const u = new URL(url);
    if (u.hostname !== "run-result.paperpilot.internal") return new Response(null, { status: 404 });
    order.push(u.pathname.startsWith(RUN_VERIFY_OBJECT_PREFIX) ? "object" : "manifest");
    const o = s.answer?.(u.pathname);
    if (o) return o;
    if (u.pathname === RUN_VERIFY_MANIFEST_PATH)
      return new Response(new Uint8Array(s.manifest), {
        status: 200,
        headers: { "x-paperpilot-sha256": sha256(s.manifest) },
      });
    const name = u.pathname.slice(RUN_VERIFY_OBJECT_PREFIX.length);
    const b = s.objects.get(name);
    if (b === undefined) return new Response(null, { status: 404 });
    return new Response(new Uint8Array(b), {
      status: 200,
      headers: { "x-paperpilot-sha256": name },
    });
  }) as typeof fetch;
}

interface Call {
  argv: Command;
  cwd: string;
}
function recording(calls: Call[], order: string[]): SpawnFn {
  return (argv, { cwd }) => {
    calls.push({ argv: [...argv], cwd });
    order.push("command");
    return { exitCode: 0 };
  };
}

/** The source = T with `<UNAUDITED>`'s feed changed (one theme file). */
function sourceOn(t: ReturnType<typeof makeTip>, mutate?: (files: Map<string, Buffer>) => void) {
  const files = servedOf(t);
  files.set(feed(UNAUDITED), Buffer.from("<feed>theme build A 1044</feed>\n"));
  mutate?.(files);
  const objects = new Map([...files.values()].map((b) => [sha256(b), b]));
  return { files, objects };
}

async function verify(
  t: ReturnType<typeof makeTip>,
  appRoot: string,
  s: Served,
  over: Partial<Parameters<typeof runContainerVerifyGate>[0]> = {},
) {
  const work = join(dir, `w-${n++}`);
  mkdirSync(work);
  const order: string[] = [];
  const calls: Call[] = [];
  const r = await runContainerVerifyGate({
    request: { tip: t.tip, tree: t.tree },
    resultUrl: RESULT_URL,
    appRoot,
    workParent: work,
    fetchImpl: host(t, s, order),
    lockEgress: async () => {
      order.push("lock");
      return true;
    },
    spawn: recording(calls, order),
    code: "image",
    log: () => {},
    ...over,
  });
  expect(readdirSync(work)).toEqual([]);
  return { r, order, calls };
}

describe("#1044: the wrapper's verify request", () => {
  const env = {
    [RUN_GATE_MODE_ENV]: RUN_GATE_MODE_VERIFY,
    [RUN_GATE_TIP_ENV]: SHA_A,
    [RUN_GATE_TREE_ENV]: SHA_B,
    [RUN_GATE_CODE_ENV]: "image",
  };
  it("is the verify mode with T and the image form, or invalid; never an ingest or a replay", () => {
    expect(verifyGateRequest(env)).toEqual({ tip: SHA_A, tree: SHA_B });
    expect(ingestGateRequest(env)).toBeNull();
    expect(replayGateRequest(env)).toBeNull();
    expect(verifyGateRequest({ ...env, [RUN_GATE_MODE_ENV]: "replay" })).toBeNull();
    for (const bad of [
      { ...env, [RUN_GATE_CODE_ENV]: undefined },
      { ...env, [RUN_GATE_CODE_ENV]: "tree" },
      { ...env, [RUN_GATE_TIP_ENV]: "x" },
      { ...env, [RUN_GATE_TREE_ENV]: undefined },
    ])
      expect(verifyGateRequest(bad), JSON.stringify(bad)).toBe("invalid");
  });
  it("main runs the verify run (never the theme CLI) with the confirmed code form", async () => {
    const seen: unknown[] = [];
    const code = await main([], {
      env,
      appRoot: makeImage(),
      verify: (async (req: unknown, deps: { code?: string; imageCode?: string | null }) => {
        seen.push({ req, code: deps.code, image: typeof deps.imageCode });
        return 0;
      }) as never,
      child: async () => {
        throw new Error("the theme CLI must not run");
      },
      ingest: async () => {
        throw new Error("not an ingest");
      },
      replay: async () => {
        throw new Error("not a replay");
      },
    });
    expect(code).toBe(0);
    expect(seen).toEqual([{ req: { tip: SHA_A, tree: SHA_B }, code: "image", image: "string" }]);
  });
});

describe("#1044: the source release and its candidate", () => {
  const files = new Map<string, Buffer>([
    [lineage(UNAUDITED), Buffer.from("{}")],
    ...AGGREGATES.map((p) => [p, Buffer.from(p)] as [string, Buffer]),
  ]);
  it("parses a plain theme build on T; refuses anything else (not_a_candidate)", () => {
    const ok = parseVerifySource(release(SHA_A, files), SHA_A);
    expect(ok.event_time).toBe(EVENT);
    expect(Object.keys(ok.files).sort()).toEqual([...files.keys()].sort());
    for (const [why, bytes] of [
      ["other T", release(SHA_B, files)],
      ["replay", release(SHA_A, files, { replay: { promoted: SHA_B, promoted_tree: SHA_B } })],
      ["verify", release(SHA_A, files, { verify: {} })],
      ["ingest", release(SHA_A, files, { kind: "ingest" })],
      ["removed", release(SHA_A, files, { removed: [feed(UNAUDITED)] })],
      ["event", release(SHA_A, files, { as_of_inputs: { event_time: EVENT.replace("Z", ".5Z") } })],
      ["outside", release(SHA_A, new Map([...files, ["apps/web/x.ts", Buffer.from("x")]]))],
      ["no aggregate", release(SHA_A, new Map([[lineage(UNAUDITED), Buffer.from("{}")]]))],
      ["not json", Buffer.from("{")],
    ] as const)
      expect(() => parseVerifySource(bytes, SHA_A), why).toThrow(
        expect.objectContaining({ reason: "not_a_candidate" }),
      );
  });
  it("differing theme files are the candidate; aggregates are rebuilt; a deletion is refused", () => {
    const src = parseVerifySource(release(SHA_A, files), SHA_A);
    const t = new Map<string, { mode: string; blob: string }>([
      [lineage(UNAUDITED), { mode: "100644", blob: "0".repeat(40) }],
      ...AGGREGATES.map(
        (p) =>
          [p, { mode: "100644", blob: src.files[p]!.git_blob }] as [
            string,
            { mode: string; blob: string },
          ],
      ),
    ]);
    expect(classifyReplayDiff(verifyDiffEntries(t, src))).toEqual({
      themeFiles: [lineage(UNAUDITED)],
      aggregates: [],
      allowed: [`${THEMES_PREFIX}${UNAUDITED}`],
    });
    // unchanged → no theme file (not a candidate)
    const same = new Map(t);
    same.set(lineage(UNAUDITED), { mode: "100644", blob: src.files[lineage(UNAUDITED)]!.git_blob });
    expect(() => classifyReplayDiff(verifyDiffEntries(same, src))).toThrow();
    // T serves a path the source lacks → D
    const more = new Map(t);
    more.set(feed(UNAUDITED), { mode: "100644", blob: "1".repeat(40) });
    expect(verifyDiffEntries(more, src).some((e) => e.status === "D")).toBe(true);
    expect(() => classifyReplayDiff(verifyDiffEntries(more, src))).toThrow();
  });
});

describe("#1044: runContainerVerifyGate", () => {
  it("manifest → T → objects → lock → commands in the image's copy; the candidate is the source's bytes", async () => {
    const a = makeImage();
    const t = makeTip();
    const { files, objects } = sourceOn(t);
    const { r, order, calls } = await verify(t, a, { manifest: release(t.tip, files), objects });
    expect(r.verdict, JSON.stringify(r.summary)).not.toBeNull();
    // The recorded spawn does not run the gate's commands, so the verdict
    // itself is not asserted here (container-image.yml's verify smoke runs
    // them for real); its form, T and the source's event time are.
    expect(r.verdict).toMatchObject({
      mode: "publish",
      tip: t.tip,
      base: t.tip,
      event_time: EVENT,
    });
    expect(r.summary.reason).toBeNull();
    expect(r.candidate).toEqual({
      themeFiles: [feed(UNAUDITED)],
      aggregates: [],
      allowed: [`${THEMES_PREFIX}${UNAUDITED}`],
    });
    expect(order.slice(0, 4)).toEqual(["manifest", "T", "object", "lock"]);
    expect(order.slice(4).every((o) => o === "command")).toBe(true);
    expect(calls.length).toBeGreaterThan(0);
    expect(new Set(calls.map((c) => basename(c.cwd)))).toEqual(new Set(["exec"]));
    if (r.release !== null) {
      expect(r.release.draft.files[feed(UNAUDITED)]).toBe(sha256(files.get(feed(UNAUDITED))!));
      expect(r.release.draft.tip).toBe(t.tip);
    }
  });

  it("CX7: an object whose bytes are not the source's is no verdict, nothing runs", async () => {
    const a = makeImage();
    const t = makeTip();
    const { files, objects } = sourceOn(t);
    const manifest = release(t.tip, files);
    const name = sha256(files.get(feed(UNAUDITED))!);
    const cases: Array<[string, (path: string) => Response | null]> = [
      [
        "other bytes",
        (p) =>
          p.endsWith(name)
            ? new Response("<feed>forged</feed>\n", {
                status: 200,
                headers: { "x-paperpilot-sha256": name },
              })
            : null,
      ],
      [
        "header",
        (p) =>
          p.endsWith(name)
            ? new Response(new Uint8Array(objects.get(name)!), {
                status: 200,
                headers: { "x-paperpilot-sha256": "0".repeat(64) },
              })
            : null,
      ],
      [
        "not in source (404)",
        (p) => (p.endsWith(name) ? new Response(null, { status: 404 }) : null),
      ],
      [
        "corrupt in R2 (409)",
        (p) => (p.endsWith(name) ? new Response(null, { status: 409 }) : null),
      ],
    ];
    for (const [why, answer] of cases) {
      const { r, calls, order } = await verify(t, a, { manifest, objects, answer });
      expect(r.summary, why).toMatchObject({ verdict: "error", reason: "candidate_mismatch" });
      expect(r.release, why).toBeNull();
      expect(calls, why).toEqual([]);
      expect(order, why).not.toContain("lock");
    }
  });

  it("refusals before any command: source unreadable, not a candidate, the tree form, no result host", async () => {
    const a = makeImage();
    const t = makeTip();
    const { files, objects } = sourceOn(t);
    const manifest = release(t.tip, files);
    const run = (
      s: Partial<Served>,
      over: Partial<Parameters<typeof runContainerVerifyGate>[0]> = {},
    ) => verify(t, a, { manifest, objects, ...s }, over);
    const expectNo = async (p: ReturnType<typeof run>, reason: string) => {
      const { r, calls } = await p;
      expect(r.summary).toMatchObject({ verdict: "error", reason });
      expect(calls).toEqual([]);
      expect(r.release).toBeNull();
    };
    await expectNo(
      run({
        answer: (p) =>
          p === RUN_VERIFY_MANIFEST_PATH ? new Response(null, { status: 503 }) : null,
      }),
      "verify_source_failed",
    );
    await expectNo(
      run({
        answer: (p) =>
          p === RUN_VERIFY_MANIFEST_PATH
            ? new Response(new Uint8Array(manifest), {
                status: 200,
                headers: { "x-paperpilot-sha256": "0".repeat(64) },
              })
            : null,
      }),
      "verify_source_failed",
    );
    await expectNo(
      run({
        answer: (p) =>
          p.startsWith(RUN_VERIFY_OBJECT_PREFIX) ? new Response(null, { status: 503 }) : null,
      }),
      "verify_source_failed",
    );
    // another T, a deletion of a served path, no change at all
    await expectNo(run({ manifest: release(SHA_A, files) }), "not_a_candidate");
    const fewer = new Map(files);
    fewer.delete(lineage(AUDITED));
    await expectNo(run({ manifest: release(t.tip, fewer) }), "not_a_candidate");
    await expectNo(run({ manifest: release(t.tip, servedOf(t)) }), "not_a_candidate");
    // the tree form and no result host: nothing fetched either
    for (const over of [{ code: "tree" as const }, { code: undefined }, { resultUrl: null }]) {
      const { r, order, calls } = await run({}, over);
      expect(r.verdict).toBeNull();
      expect(order).toEqual([]);
      expect(calls).toEqual([]);
    }
  });
});

describe("#1044: the wrapper's verify run", () => {
  const passing = {
    verdict: { verdict: "pass", mode: "publish", tip: SHA_A, base: SHA_A } as never,
    summary: { verdict: "pass", mode: "publish" } as never,
    release: {
      objects: [{ sha256: "1".repeat(64), bytes: Buffer.from("x") }],
      draft: { schema: "pipeline-release-draft-v1" },
    } as never,
    candidate: { themeFiles: ["x"], aggregates: [], allowed: ["y"] },
    eventTime: EVENT,
  };
  it("release → gate.json → summary; exit 0 with a verdict, 2 without; the source is never named", async () => {
    const posts: string[] = [];
    const lines: string[] = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      posts.push(`${init?.method} ${new URL(String(url)).pathname}`);
      return new Response(null, { status: String(url).endsWith("/v1/summary") ? 204 : 201 });
    }) as typeof fetch;
    const code = await runVerify(
      { tip: SHA_A, tree: SHA_B },
      {
        url: RESULT_URL,
        workParent: dir,
        fetchImpl,
        write: (l) => lines.push(l),
        code: "image",
        imageCode: "c".repeat(64),
        gate: async (o) => {
          expect(o.resultUrl).toBe(RESULT_URL);
          expect(o.code).toBe("image");
          return passing as never;
        },
      },
    );
    expect(code).toBe(0);
    expect(posts).toEqual([
      `PUT /v1/release/object/${"1".repeat(64)}`,
      "PUT /v1/release/draft",
      "PUT /v1/output/gate.json",
      "POST /v1/summary",
    ]);
    const v = lines.find((l) => l.startsWith("PAPERPILOT_RUN_VERIFY "))!;
    expect(JSON.parse(v.slice("PAPERPILOT_RUN_VERIFY ".length))).toEqual({
      base: SHA_A,
      theme_files: 1,
      aggregates: 0,
      event_time: EVENT,
    });
    const summary = JSON.parse(
      lines
        .find((l) => l.startsWith("PAPERPILOT_RUN_SUMMARY "))!
        .slice("PAPERPILOT_RUN_SUMMARY ".length),
    );
    expect(summary.image_code).toBe("c".repeat(64));
    expect(Object.keys(summary)).not.toContain("verify");
    const invalid = await runVerify("invalid", { url: null, workParent: dir, write: () => {} });
    expect(invalid).toBe(2);
  });

  it("#1150: sends the release 6 objects at a time; a gate that did not pass sends none", async () => {
    const objects = Array.from({ length: 9 }, (_, i) => ({
      sha256: String(i + 1).repeat(64),
      bytes: Buffer.from(`${i}`),
    }));
    const run = async (release: unknown) => {
      const paths: string[] = [];
      let open = 0;
      let most = 0;
      const fetchImpl = (async (url: string | URL | Request) => {
        const path = new URL(String(url)).pathname;
        paths.push(path);
        open += 1;
        most = Math.max(most, open);
        await new Promise((done) => setTimeout(done, 20));
        open -= 1;
        return new Response(null, { status: path === "/v1/summary" ? 204 : 201 });
      }) as typeof fetch;
      await runVerify(
        { tip: SHA_A, tree: SHA_B },
        {
          url: RESULT_URL,
          workParent: dir,
          fetchImpl,
          write: () => {},
          code: "image",
          gate: async () => ({ ...passing, release }) as never,
        },
      );
      return { paths, most };
    };
    const sent = await run({ objects, draft: { schema: "pipeline-release-draft-v1" } });
    expect(sent.most).toBe(6);
    expect(sent.paths.slice(-3)).toEqual([
      "/v1/release/draft",
      "/v1/output/gate.json",
      "/v1/summary",
    ]);
    const none = await run(null);
    expect(none.paths).toEqual(["/v1/output/gate.json", "/v1/summary"]);
  });
});
