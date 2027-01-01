/**
 * #889 / #890 (design 57 §12 PR8d): the Container gate's phase numbers and
 * a passing verdict's shadow release — the gated tree's served bytes (read
 * back from the restored repository's objects) and the manifest's draft,
 * which apps/api's Worker parser accepts as is; and the wrapper's upload
 * order (every object by sha256, then the draft).
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { getRepoRoot } from "@paperpilot/core";
import { SERVED_REPO_PREFIX } from "@paperpilot/core/served-paths";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildReleaseBundle, runContainerGate } from "../../../src/lineage/theme/containerGate.js";
import {
  RUN_RELEASE_DRAFT_PATH,
  RUN_RELEASE_LINE_PREFIX,
  RUN_RELEASE_OBJECT_PREFIX,
} from "../../../src/lineage/theme/containerGateEnv.js";
import { uploadRelease } from "../../../src/lineage/theme/containerRunCli.js";
import type { Command, SpawnFn } from "../../../src/release/promoteHooks.js";

vi.setConfig({ testTimeout: 60_000 });

const REAL = getRepoRoot();
// Built from the core prefix: this file reads no published data itself (it
// copies a few files into a temp repo), so it stays out of the data-only
// test selection that every promote runs (release/dataOnly.ts).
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
  // G4(b) binds every audited theme of the fixture: keep only the one copied.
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

/** A fetch that serves `body` in small chunks (like a streamed download). */
function serving(body: Buffer, status = 200): typeof fetch & { urls: string[] } {
  const urls: string[] = [];
  const f = (async (url: string | URL | Request, init?: RequestInit) => {
    urls.push(String(url));
    expect(init?.redirect).toBe("manual");
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < body.length; i += 65536)
          c.enqueue(new Uint8Array(body.subarray(i, i + 65536)));
        c.close();
      },
    });
    return new Response(status === 200 ? stream : null, { status });
  }) as typeof fetch & { urls: string[] };
  f.urls = urls;
  return f;
}

/** Scripted gate commands: records them, answers 0 (or by `answer`). */
function scripted(log: string[], answer: (cmd: Command) => number = () => 0): SpawnFn {
  return (cmd) => {
    log.push(cmd.join(" "));
    return { exitCode: answer(cmd) };
  };
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "container-gate-")));
  repo = join(dir, "repo");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("#889 / #890: the gate's phases and a passing verdict's shadow release", () => {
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
  const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");
  /** apps/api's draft parser (the Worker accepts exactly what the wrapper sends). */
  const workerRelease = async () =>
    (await import(
      /* @vite-ignore */ pathToFileURL(join(REAL, "apps/api/src/pipeline/run-release.ts")).href
    )) as {
      parseReleaseDraft(v: unknown): unknown;
      releaseFilesDigest(files: Record<string, string>): Promise<string>;
      PIPELINE_RELEASE_OBJECT_PREFIX: string;
      PIPELINE_RELEASE_DRAFT_PATH: string;
    };

  it("a pass reports every phase and returns the gated tree's served bytes + a draft the Worker accepts", async () => {
    const { tip, tree, tarball } = makeTip();
    const work = join(dir, "w");
    mkdirSync(work);
    const r = await runContainerGate({
      lockEgress: null,
      request: { tip, tree },
      writtenLineage: written(),
      slug: NEW,
      appRoot: REAL,
      workParent: work,
      eventTime: EVENT,
      fetchImpl: serving(tarball),
      spawn: scripted([]),
      log: () => {},
    });
    expect(r.verdict?.verdict).toBe("pass");
    // #889: numbers for every phase of a verdict
    expect(r.summary.tarball_bytes).toBe(tarball.length);
    expect(r.summary.unpacked_bytes).toBeGreaterThan(tarball.length);
    for (const k of ["fetch_ms", "restore_ms", "gate_ms"] as const)
      expect(Number.isInteger(r.summary[k]), k).toBe(true);
    // #890: the release is exactly the verdict's files, read from the gated tree
    const rel = r.release;
    expect(rel).not.toBeNull();
    expect(rel!.draft.files).toEqual(r.verdict!.files);
    expect(rel!.draft).toMatchObject({
      schema: "pipeline-release-draft-v1",
      tip,
      tree: r.verdict!.tree,
      files_sha256: r.verdict!.files_sha256,
      as_of: r.verdict!.as_of,
      removed: [],
    });
    const shas = new Set(Object.values(r.verdict!.files ?? {}));
    expect(new Set(rel!.objects.map((o) => o.sha256))).toEqual(shas);
    for (const o of rel!.objects) expect(sha256(o.bytes)).toBe(o.sha256);
    // the written theme's bytes are the candidate's
    const candidateSha = r.verdict!.files![lineage(NEW)]!;
    expect(rel!.objects.find((o) => o.sha256 === candidateSha)?.bytes).toEqual(
      readFileSync(join(REAL, lineage(UNAUDITED))),
    );
    // inputs = T's data/config blobs (the gate does not change them)
    const fx = "data/config/lineage-audit-fixtures-v1.json";
    expect(rel!.draft.inputs[fx]).toBe(g("rev-parse", `${tip}:${fx}`));
    const w = await workerRelease();
    expect(w.PIPELINE_RELEASE_OBJECT_PREFIX).toBe(RUN_RELEASE_OBJECT_PREFIX);
    expect(w.PIPELINE_RELEASE_DRAFT_PATH).toBe(RUN_RELEASE_DRAFT_PATH);
    expect(w.parseReleaseDraft(JSON.parse(JSON.stringify(rel!.draft)))).toEqual(rel!.draft);
    // the Worker's WebCrypto digest is the gate's node:crypto files_sha256
    expect(await w.releaseFilesDigest(rel!.draft.files)).toBe(r.verdict!.files_sha256);
  });

  it("no release for a fail or an error; an error reports the phases it reached", async () => {
    const { tip, tree, tarball } = makeTip();
    const work = join(dir, "w");
    mkdirSync(work);
    const base = {
      request: { tip, tree },
      slug: NEW,
      appRoot: REAL,
      workParent: work,
      eventTime: EVENT,
      log: () => {},
    };
    const fail = await runContainerGate({
      lockEgress: null,
      ...base,
      writtenLineage: written(),
      fetchImpl: serving(tarball),
      spawn: scripted([], (c) => (c.join(" ").includes("auditThemeSeedsCli.ts") ? 1 : 0)),
    });
    expect(fail.summary.verdict).toBe("fail");
    expect(fail.release).toBeNull();
    expect(fail.summary.gate_ms).not.toBeNull();
    const other = await runContainerGate({
      lockEgress: null,
      ...base,
      request: { tip, tree: "f".repeat(40) },
      writtenLineage: written(),
      fetchImpl: serving(tarball),
      spawn: scripted([]),
    });
    expect(other.release).toBeNull();
    expect(other.summary).toMatchObject({
      reason: "tree_mismatch",
      tarball_bytes: tarball.length,
      restore_ms: null,
      gate_ms: null,
    });
    expect(other.summary.unpacked_bytes).toBeGreaterThan(0);
    const fetchFailed = await runContainerGate({
      lockEgress: null,
      ...base,
      writtenLineage: written(),
      fetchImpl: serving(tarball, 403),
    });
    expect(fetchFailed.summary).toMatchObject({
      reason: "fetch_failed",
      tarball_bytes: null,
      unpacked_bytes: null,
      fetch_ms: null,
      restore_ms: null,
      gate_ms: null,
    });
  });

  it("buildReleaseBundle refuses a verdict whose bytes are not the tree's, and any non-pass", () => {
    const { tip, tree } = makeTip();
    const path = lineage(UNAUDITED);
    const files = { [path]: sha256(readFileSync(join(repo, path))) };
    const verdict = {
      verdict: "pass",
      tree,
      files,
      files_sha256: "0".repeat(64),
      as_of: EVENT,
      as_of_inputs: { event_time: EVENT, tip_as_of: null },
      removed: [],
    } as unknown as Parameters<typeof buildReleaseBundle>[1];
    expect(buildReleaseBundle(repo, verdict, tip).objects.map((o) => o.sha256)).toEqual([
      files[path],
    ]);
    expect(() =>
      buildReleaseBundle(repo, { ...verdict, files: { [path]: "1".repeat(64) } }, tip),
    ).toThrow(/not the verdict's/);
    expect(() =>
      buildReleaseBundle(
        repo,
        { ...verdict, files: { [`${THEMES}/nope/lineage.json`]: "1".repeat(64) } },
        tip,
      ),
    ).toThrow(/not a 100644 blob/);
    expect(() =>
      buildReleaseBundle(repo, { ...verdict, verdict: "fail" } as typeof verdict, tip),
    ).toThrow(/only a passing verdict/);
  });

  it("uploadRelease PUTs every object by sha256, then the draft, and prints the counts", async () => {
    const seen: Array<{ url: string; sha: string | null; body: Buffer }> = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seen.push({
        url: String(url),
        sha: headers.get("x-paperpilot-sha256"),
        body: Buffer.from(init?.body as Uint8Array),
      });
      return new Response(null, { status: 201 });
    }) as typeof fetch;
    const a = Buffer.from('{"a":1}\n');
    const b = Buffer.from('{"b":2}\n');
    const lines: string[] = [];
    const draft = { schema: "pipeline-release-draft-v1" } as unknown as Parameters<
      typeof uploadRelease
    >[1]["draft"];
    const r = await uploadRelease(
      "http://run-result.paperpilot.internal/v1/summary",
      {
        objects: [
          { sha256: sha256(a), bytes: a },
          { sha256: sha256(b), bytes: b },
        ],
        draft,
      },
      fetchImpl,
      (l) => lines.push(l),
    );
    expect(seen.map((x) => new URL(x.url).pathname)).toEqual([
      `${RUN_RELEASE_OBJECT_PREFIX}${sha256(a)}`,
      `${RUN_RELEASE_OBJECT_PREFIX}${sha256(b)}`,
      RUN_RELEASE_DRAFT_PATH,
    ]);
    expect(seen[0]!.sha).toBe(sha256(a));
    expect(JSON.parse(seen[2]!.body.toString("utf-8"))).toEqual(draft);
    expect(r).toEqual({ objects: 2, stored: 2, draft: 201 });
    expect(lines).toEqual([`${RUN_RELEASE_LINE_PREFIX}${JSON.stringify(r)}\n`]);
  });

  // #1150: a result host that answers each PUT after a few turns and notes what overlapped.
  function slowHost(answer: (path: string) => number = () => 201) {
    const done: string[] = [];
    let open = 0;
    const seen = { most: 0, doneAtDraft: -1, done };
    const fetchImpl = (async (url: string | URL | Request) => {
      const path = new URL(String(url)).pathname;
      if (path === RUN_RELEASE_DRAFT_PATH) seen.doneAtDraft = done.length;
      open += 1;
      seen.most = Math.max(seen.most, open);
      // later objects answer first
      await new Promise((r) => setTimeout(r, 40 - 2 * done.length));
      open -= 1;
      done.push(path);
      return new Response(null, { status: answer(path) });
    }) as typeof fetch;
    return { seen, fetchImpl };
  }
  const bundle = (n: number) => ({
    objects: Array.from({ length: n }, (_, i) => {
      const bytes = Buffer.from(`file ${i}\n`);
      return { sha256: sha256(bytes), bytes };
    }),
    draft: { schema: "pipeline-release-draft-v1" } as unknown as Parameters<
      typeof uploadRelease
    >[1]["draft"],
  });
  const URL_1150 = "http://run-result.paperpilot.internal/v1/summary";

  it("#1150: with a concurrency, never more at once, each object once, the draft after the last answer", async () => {
    const { seen, fetchImpl } = slowHost();
    const release = bundle(14);
    const r = await uploadRelease(URL_1150, release, fetchImpl, () => {}, {}, 6);
    expect(seen.most).toBe(6);
    expect(seen.doneAtDraft).toBe(14);
    expect(seen.done.slice(0, 14).sort()).toEqual(
      release.objects.map((o) => `${RUN_RELEASE_OBJECT_PREFIX}${o.sha256}`).sort(),
    );
    expect(r).toEqual({ objects: 14, stored: 14, draft: 201 });
  });

  it("#1150: an object that is not stored is counted and stops none of the others", async () => {
    const release = bundle(8);
    const bad = `${RUN_RELEASE_OBJECT_PREFIX}${release.objects[1]!.sha256}`;
    const { seen, fetchImpl } = slowHost((p) => (p === bad ? 502 : 201));
    const r = await uploadRelease(URL_1150, release, fetchImpl, () => {}, {}, 6);
    expect(seen.doneAtDraft).toBe(8);
    expect(r).toEqual({ objects: 8, stored: 7, draft: 201 });
  });

  it("#1150: without one it still sends one by one, in order", async () => {
    const { seen, fetchImpl } = slowHost();
    const release = bundle(4);
    await uploadRelease(URL_1150, release, fetchImpl, () => {});
    expect(seen.most).toBe(1);
    expect(seen.done.slice(0, 4)).toEqual(
      release.objects.map((o) => `${RUN_RELEASE_OBJECT_PREFIX}${o.sha256}`),
    );
  });
});
