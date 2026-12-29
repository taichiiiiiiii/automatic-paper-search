/**
 * #1044 second half (design 57 §19.7.3, `verify.prefetch`): the wrapper's side.
 *
 *  - `verifyGateRequest`: the prefetch switch (`on` only) on top of the verify
 *    request; `main` hands it to the verify run;
 *  - `runContainerVerifyGate` with prefetch: T is fetched and restored BEFORE
 *    the first manifest GET; 202 (`verify_waiting`) and a missing answer / 5xx
 *    are waited out (retry-after within [1 s, 30 s]); any other refusal ends
 *    at once with no verdict, no lock, no command, no release; the wrapper's
 *    own bound; the reads after the wait and the verdict's `ms` count from
 *    the source's arrival (not from the wrapper's start);
 *  - prefetch off: the first half's order and outputs, byte for byte; a
 *    first-half wrapper (an old image) that gets a 202 fails closed.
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
import { dirname, join } from "node:path";
import { getRepoRoot } from "@paperpilot/core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RUN_GATE_CODE_ENV,
  RUN_GATE_MODE_ENV,
  RUN_GATE_MODE_VERIFY,
  RUN_GATE_TIP_ENV,
  RUN_GATE_TREE_ENV,
  RUN_GATE_VERIFY_PREFETCH_ENV,
  RUN_VERIFY_MANIFEST_PATH,
  RUN_VERIFY_OBJECT_PREFIX,
  runContainerVerifyGate,
  tarballUrl,
  VERIFY_POLL_MS,
  verifyGateRequest,
  waitVerifySource,
} from "../../../src/lineage/theme/containerGate.js";
import {
  buildImageCodeRecord,
  IMAGE_CODE_FILE,
  serializeImageCodeRecord,
} from "../../../src/lineage/theme/containerGateCode.js";
import { main, runVerify } from "../../../src/lineage/theme/containerRunCli.js";
import { computeDriftSet, type DriftSet } from "../../../src/release/gate/driftSet.js";
import type { SpawnFn } from "../../../src/release/promoteHooks.js";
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
let IMAGE: string;
let TIP: ReturnType<typeof makeTip>;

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

let shared: string;
beforeAll(() => {
  DRIFT = computeDriftSet(REAL);
  shared = mkdtempSync(join(tmpdir(), "verify-prefetch-1044-shared-"));
  IMAGE = makeImage(shared);
  TIP = makeTip(shared);
});
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "verify-prefetch-1044-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
afterAll(() => {
  rmSync(shared, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function makeImage(root: string): string {
  const a = join(root, `image-${n++}`);
  for (const f of DRIFT.files) put(a, f, readFileSync(join(REAL, f)));
  writeFileSync(
    join(a, IMAGE_CODE_FILE),
    serializeImageCodeRecord(buildImageCodeRecord(a, "unknown")),
  );
  return a;
}

function makeTip(root: string) {
  const repo = join(root, `t-${n++}`);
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

function source(t: ReturnType<typeof makeTip>) {
  const files = new Map<string, Buffer>();
  for (const rel of [lineage(UNAUDITED), feed(UNAUDITED), lineage(AUDITED), ...AGGREGATES])
    files.set(rel, readFileSync(join(t.repo, rel)));
  files.set(feed(UNAUDITED), Buffer.from("<feed>theme build A 1044 prefetch</feed>\n"));
  const entries: Record<string, unknown> = {};
  for (const [path, b] of [...files].sort(([x], [y]) => (x < y ? -1 : 1)))
    entries[path] = {
      sha256: sha256(b),
      size: b.byteLength,
      git_blob: gitBlob(b),
      content_type: "application/json",
    };
  const manifest = Buffer.from(
    JSON.stringify({
      schema: "paperpilot-release-v1",
      channel: "shadow",
      version_id: "v-20261228T010203Z-abcdef",
      parent_version_id: null,
      kind: "publish",
      queue_item_id: "shadow-run-a",
      request_id: "shadow-run-a",
      base_tip: t.tip,
      data_commit: t.tip,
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
    }),
  );
  return { manifest, objects: new Map([...files.values()].map((b) => [sha256(b), b])) };
}

/** codeload (T) + a stub run-result host whose manifest answers come from `answers` in turn. */
function host(
  t: ReturnType<typeof makeTip>,
  s: ReturnType<typeof source>,
  order: string[],
  answers: Array<() => Response> = [],
) {
  let i = 0;
  return (async (input: string | URL | Request) => {
    const url = String(input);
    if (url === tarballUrl(t.tip)) {
      order.push("T");
      return new Response(new Uint8Array(t.tarball), { status: 200 });
    }
    const u = new URL(url);
    if (u.hostname !== "run-result.paperpilot.internal") return new Response(null, { status: 404 });
    if (u.pathname === RUN_VERIFY_MANIFEST_PATH) {
      order.push("manifest");
      const next = answers[i++];
      if (next !== undefined) return next();
      return new Response(new Uint8Array(s.manifest), {
        status: 200,
        headers: { "x-paperpilot-sha256": sha256(s.manifest) },
      });
    }
    order.push("object");
    const name = u.pathname.slice(RUN_VERIFY_OBJECT_PREFIX.length);
    const b = s.objects.get(name);
    if (b === undefined) return new Response(null, { status: 404 });
    return new Response(new Uint8Array(b), {
      status: 200,
      headers: { "x-paperpilot-sha256": name },
    });
  }) as typeof fetch;
}

const waiting = (retryAfter?: string) => () =>
  new Response('{"ok":false,"error":"verify_waiting","retryAfter":5}', {
    status: 202,
    headers: retryAfter === undefined ? {} : { "retry-after": retryAfter },
  });
const refused = (status: number, error: string) => () =>
  new Response(JSON.stringify({ ok: false, error }), { status });

function recording(order: string[]): SpawnFn {
  return () => {
    order.push("command");
    return { exitCode: 0 };
  };
}

async function run(
  answers: Array<() => Response>,
  over: Partial<Parameters<typeof runContainerVerifyGate>[0]> = {},
  prefetch = true,
) {
  const work = join(dir, `w-${n++}`);
  mkdirSync(work);
  const order: string[] = [];
  const pauses: number[] = [];
  const s = source(TIP);
  const r = await runContainerVerifyGate({
    request: prefetch
      ? { tip: TIP.tip, tree: TIP.tree, prefetch: true }
      : { tip: TIP.tip, tree: TIP.tree },
    resultUrl: RESULT_URL,
    appRoot: IMAGE,
    workParent: work,
    fetchImpl: host(TIP, s, order, answers),
    lockEgress: async () => {
      order.push("lock");
      return true;
    },
    spawn: recording(order),
    code: "image",
    log: () => {},
    sleep: async (ms) => {
      pauses.push(ms);
    },
    ...over,
  });
  expect(readdirSync(work)).toEqual([]);
  return { r, order, pauses };
}

describe("#1044 prefetch: the wrapper's request", () => {
  const env = {
    [RUN_GATE_MODE_ENV]: RUN_GATE_MODE_VERIFY,
    [RUN_GATE_TIP_ENV]: SHA_A,
    [RUN_GATE_TREE_ENV]: SHA_B,
    [RUN_GATE_CODE_ENV]: "image",
  };
  it("the switch `on` adds prefetch; anything else is the first-half request", () => {
    expect(verifyGateRequest({ ...env, [RUN_GATE_VERIFY_PREFETCH_ENV]: "on" })).toEqual({
      tip: SHA_A,
      tree: SHA_B,
      prefetch: true,
    });
    for (const v of [undefined, "", "off", "true", "ON"])
      expect(verifyGateRequest({ ...env, [RUN_GATE_VERIFY_PREFETCH_ENV]: v }), String(v)).toEqual({
        tip: SHA_A,
        tree: SHA_B,
      });
    // the image form stays required
    expect(
      verifyGateRequest({
        ...env,
        [RUN_GATE_CODE_ENV]: "tree",
        [RUN_GATE_VERIFY_PREFETCH_ENV]: "on",
      }),
    ).toBe("invalid");
  });
  it("main hands the prefetch request to the verify run", async () => {
    const seen: unknown[] = [];
    const code = await main([], {
      env: { ...env, [RUN_GATE_VERIFY_PREFETCH_ENV]: "on" },
      appRoot: IMAGE,
      verify: (async (req: unknown) => {
        seen.push(req);
        return 0;
      }) as never,
      child: async () => {
        throw new Error("the theme CLI must not run");
      },
    });
    expect(code).toBe(0);
    expect(seen).toEqual([{ tip: SHA_A, tree: SHA_B, prefetch: true }]);
  });
});

describe("#1044 prefetch: runContainerVerifyGate", () => {
  it("T first, the 202s waited out (retry-after honoured), then the first half's steps; the same candidate", async () => {
    const { r, order, pauses } = await run([waiting("1"), waiting("120"), waiting()]);
    expect(r.summary.reason, JSON.stringify(r.summary)).toBeNull();
    expect(order.slice(0, 7)).toEqual([
      "T",
      "manifest",
      "manifest",
      "manifest",
      "manifest",
      "object",
      "lock",
    ]);
    expect(order.slice(7).every((o) => o === "command")).toBe(true);
    // 1 s, capped at 30 s, the default poll without a header
    expect(pauses).toEqual([1_000, 30_000, VERIFY_POLL_MS]);
    expect(r.wait).toMatchObject({ polls: 4 });
    expect(r.wait!.prefetch_ms).toBeGreaterThanOrEqual(0);
    expect(r.verdict).toMatchObject({ mode: "publish", tip: TIP.tip, event_time: EVENT });
    expect(r.candidate?.themeFiles).toEqual([feed(UNAUDITED)]);
    // the same as the first-half order's verdict and candidate
    const first = await run([], {}, false);
    expect(first.order.slice(0, 4)).toEqual(["manifest", "T", "object", "lock"]);
    expect(first.r.wait).toBeUndefined();
    expect(first.r.candidate).toEqual(r.candidate);
    expect(first.r.verdict).toMatchObject({ mode: "publish", tip: TIP.tip, event_time: EVENT });
  });

  it("the DO ends the wait (any 4xx): no verdict, no lock, no command, no release; T was fetched once", async () => {
    for (const [answer, status] of [
      [refused(409, "verify_source_not_passed"), 409],
      [refused(409, "verify_wait_timeout"), 409],
      [refused(422, "verify_source_invalid"), 422],
      [refused(404, "not_verify"), 404],
    ] as const) {
      const { r, order } = await run([waiting(), answer]);
      expect(r.verdict).toBeNull();
      expect(r.release).toBeNull();
      expect(r.summary.reason).toBe("verify_source_failed");
      expect(order, String(status)).toEqual(["T", "manifest", "manifest"]);
      expect(r.wait).toMatchObject({ polls: 2 });
    }
  });

  it("no answer / 5xx (the DO or the Worker blinked) is waited out like a 202", async () => {
    const { r, order } = await run([
      () => {
        throw new Error("socket hang up");
      },
      refused(503, "verify_check_failed"),
      refused(500, "x"),
    ]);
    expect(r.summary.reason).toBeNull();
    expect(order.slice(0, 5)).toEqual(["T", "manifest", "manifest", "manifest", "manifest"]);
  });

  it("the wrapper's own bound ends a wait whose DO answers 202 forever", async () => {
    let clock = 0;
    const forever = Array.from({ length: 50 }, () => waiting("5"));
    const { r, order } = await run(forever, {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      limits: { verifyWaitMaxMs: 20_000 },
    });
    expect(r.verdict).toBeNull();
    expect(r.summary.reason).toBe("verify_source_failed");
    expect(order.filter((o) => o === "manifest").length).toBe(5);
    expect(order).not.toContain("lock");
  });

  it("after the wait the reads and the verdict's ms count from the source's arrival, not from the start", async () => {
    // A real wait longer than the whole restore budget: the reads of T after
    // the wait must get a fresh budget (they would be timed_out otherwise).
    const { r } = await run(
      Array.from({ length: 9 }, () => waiting()),
      {
        sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
        limits: { verifyPollMs: 1_000, restoreTimeoutMs: 8_000 },
      },
    );
    expect(r.summary.reason, JSON.stringify(r.summary)).toBeNull();
    expect(r.wait!.wait_ms).toBeGreaterThanOrEqual(8_500);
    expect(r.summary.ms).toBeLessThan(r.wait!.wait_ms);
  });

  it("an old (first-half) wrapper that gets the 202 of a prefetch V fails closed after one GET", async () => {
    const { r, order } = await run([waiting(), waiting()], {}, false);
    expect(r.verdict).toBeNull();
    expect(r.summary.reason).toBe("verify_source_failed");
    expect(order).toEqual(["manifest"]);
  });

  it("waitVerifySource: 200 ends it; the count and the time are its own", async () => {
    let clock = 100;
    const order: string[] = [];
    const s = source(TIP);
    const w = await waitVerifySource({
      url: `http://run-result.paperpilot.internal${RUN_VERIFY_MANIFEST_PATH}`,
      fetchImpl: host(TIP, s, order, [waiting("2")]),
      max: 1024 * 1024,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    expect(w).toMatchObject({ status: 200, polls: 2, wait_ms: 2_000 });
    expect(w.bytes?.equals(s.manifest)).toBe(true);
  });
});

describe("#1044 prefetch: runVerify's line", () => {
  const passing = (wait?: object) => ({
    verdict: null,
    summary: {
      verdict: "error",
      mode: "publish",
      failures: 0,
      attributed: 0,
      first_failed: null,
      changed: null,
      tree: null,
      files_sha256: null,
      ms: 1,
      reason: "verify_source_failed",
      tarball_bytes: null,
      unpacked_bytes: null,
      fetch_ms: null,
      restore_ms: null,
      gate_ms: null,
    },
    release: null,
    candidate: null,
    eventTime: null,
    ...(wait !== undefined ? { wait } : {}),
  });
  it("only a prefetch run's line carries the wait numbers; the first half's line is unchanged", async () => {
    const lineOf = async (wait?: object) => {
      const lines: string[] = [];
      await runVerify(
        { tip: SHA_A, tree: SHA_B },
        {
          url: null,
          workParent: dir,
          write: (l) => lines.push(l),
          gate: async () => passing(wait) as never,
        },
      );
      return lines.find((l) => l.startsWith("PAPERPILOT_RUN_VERIFY "))!;
    };
    expect(await lineOf()).toBe(
      `PAPERPILOT_RUN_VERIFY {"base":"${SHA_A}","theme_files":null,"aggregates":null,"event_time":null}\n`,
    );
    expect(await lineOf({ polls: 3, wait_ms: 12_000, prefetch_ms: 40_000 })).toBe(
      `PAPERPILOT_RUN_VERIFY {"base":"${SHA_A}","theme_files":null,"aggregates":null,"event_time":null,"prefetch":true,"prefetch_ms":40000,"polls":3,"wait_ms":12000}\n`,
    );
  });
});
