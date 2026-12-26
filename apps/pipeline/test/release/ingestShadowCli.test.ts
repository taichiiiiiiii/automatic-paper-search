// #964 (design 57 §5.6, PR8e-3b): the GitHub writer's side of the ingest
// shadow. A real git repository (served files + a non-served file), the
// rebuild injected (aggregateRepro.ts has its own tests), a fake fetch.
//
// Paths are built from SERVED_REPO_PREFIX (this test reads no repo file, so
// it stays out of the gate's data-only test selection, G8).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { INGEST_SHADOW_SCHEMA } from "@paperpilot/core/publisher-app";
import {
  SERVED_EXACT_PATHS,
  SERVED_REPO_PREFIX,
  servedFilesDigestText,
} from "@paperpilot/core/served-paths";
import { beforeAll, describe, expect, it } from "vitest";
import {
  buildIngestNotice,
  INGEST_ENDPOINT,
  runIngestShadowCli,
  servedBlobs,
} from "../../src/release/ingestShadowCli.js";
import type { CommitRepro } from "../../src/release/version/aggregateRepro.js";

const TOKEN = "ingest-token-0123456789abcdef";
const LINEAGE = `${SERVED_REPO_PREFIX}themes/alpha/lineage.json`;
const FEED = `${SERVED_REPO_PREFIX}themes/alpha/feed.xml`;
const NOT_SERVED = `${SERVED_REPO_PREFIX}search-index-v2.json`;
const AS_OF = "2026-12-26T00:00:00Z";

let repo: string;
let commit: string;

const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), "i964-cli-"));
  git("init", "-q", "-b", "develop");
  const files: Record<string, string> = {
    [LINEAGE]: '{"theme":"alpha"}\n',
    [FEED]: "<feed/>\n",
    [NOT_SERVED]: "[]\n",
    "README.md": "readme\n",
  };
  for (const p of SERVED_EXACT_PATHS) files[p] = `{"agg":"${p}"}\n`;
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, p)), { recursive: true });
    writeFileSync(join(repo, p), c);
  }
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "c");
  commit = git("rev-parse", "HEAD");
});

const matched = (o: { repo: string; sha: string }): CommitRepro => ({
  code: "current",
  sha: o.sha,
  date: "",
  subject: "",
  as_of: AS_OF,
  after_pr2: true,
  files: Object.fromEntries(SERVED_EXACT_PATHS.map((p) => [p, "match" as const])),
});

describe("#964 ingestShadowCli: the notice", () => {
  it("served blobs = P's git blob ids (non-served files left out), digest over servedFilesDigestText", () => {
    const blobs = servedBlobs(repo, commit);
    expect(Object.keys(blobs).sort()).toEqual([FEED, LINEAGE, ...SERVED_EXACT_PATHS].sort());
    expect(blobs[LINEAGE]).toBe(git("rev-parse", `${commit}:${LINEAGE}`));
    const n = buildIngestNotice({
      repo,
      commit,
      source: "theme-feeds",
      runId: "123",
      runAttempt: 2,
      measure: matched,
    });
    expect(n).toEqual({
      schema: INGEST_SHADOW_SCHEMA,
      source: "theme-feeds",
      run_id: "123",
      run_attempt: 2,
      commit,
      served_blobs_sha256: createHash("sha256")
        .update(servedFilesDigestText(blobs), "utf8")
        .digest("hex"),
      served_files: 5,
      as_of: AS_OF,
      aggregates: Object.fromEntries(SERVED_EXACT_PATHS.map((p) => [p, "match"])),
      error: null,
    });
  });

  it("#966 6: asks for _quality.json pinned to its committed stamp; match_masked rides along and the served digest does not depend on it", () => {
    let asked: Record<string, unknown> | undefined;
    const run = (verdict: "match" | "match_masked" | "mismatch") =>
      buildIngestNotice({
        repo,
        commit,
        source: "regen-themes",
        runId: "9",
        runAttempt: 1,
        measure: (o) => {
          asked = o;
          return {
            ...matched(o),
            files: Object.fromEntries(
              SERVED_EXACT_PATHS.map((p) => [p, p.endsWith("_quality.json") ? verdict : "match"]),
            ),
          } as CommitRepro;
        },
      });
    const exact = run("match");
    const masked = run("match_masked");
    const wrong = run("mismatch");
    expect(asked).toMatchObject({ code: "current", pinQualityToCommitted: true });
    expect(Object.values(masked.aggregates ?? {})).toContain("match_masked");
    expect(Object.values(wrong.aggregates ?? {})).toContain("mismatch");
    expect(masked.served_blobs_sha256).toBe(exact.served_blobs_sha256);
    expect(wrong.served_blobs_sha256).toBe(exact.served_blobs_sha256);
  });

  it("a failed rebuild is a short code, never the free-text error (no paths, no output)", () => {
    const n = buildIngestNotice({
      repo,
      commit,
      source: "regen-themes",
      runId: "1",
      runAttempt: 1,
      measure: (o) => ({ ...matched(o), files: {}, error: "Command failed: /home/x secret" }),
    });
    expect(n).toMatchObject({ aggregates: null, error: "rebuild_failed" });
    const m = buildIngestNotice({
      repo,
      commit,
      source: "regen-themes",
      runId: "1",
      runAttempt: 1,
      measure: (o) => ({ ...matched(o), as_of: null, files: {}, error: "no as_of" }),
    });
    expect(m).toMatchObject({ aggregates: null, error: "no_as_of", as_of: null });
  });
});

describe("#964 ingestShadowCli: posting", () => {
  const env = {
    PAPERPILOT_INGEST_TOKEN: TOKEN,
    GITHUB_RUN_ID: "987654321",
    GITHUB_RUN_ATTEMPT: "1",
  };

  it("posts to the fixed endpoint with the bearer from env; prints known fields only, never the token", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const out: string[] = [];
    const code = await runIngestShadowCli(["--source", "collect-weekly", "--commit", commit], env, {
      repo,
      measure: matched,
      write: (l) => out.push(l),
      fetch: async (url, init) => {
        calls.push({ url, init });
        return Response.json({ ok: true, recorded: true, match: true, echo: TOKEN });
      },
    });
    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(INGEST_ENDPOINT);
    expect(INGEST_ENDPOINT).toBe(
      "https://paperpilot-themes.puuptdbkh082.workers.dev/api/publisher-jobs/ingest",
    );
    const h = new Headers(calls[0]!.init.headers);
    expect(h.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(calls[0]!.init.redirect).toBe("error");
    const body = JSON.parse(String(calls[0]!.init.body));
    expect(body).toMatchObject({ source: "collect-weekly", run_id: "987654321", commit });
    expect(JSON.stringify(body)).not.toContain(TOKEN);
    expect(out.join("\n")).not.toContain(TOKEN);
    expect(out.at(-1)).toBe("ingest shadow: HTTP 200 ok=true recorded=true match=true");
  });

  it("not recorded (404 off, 401, network error) exits 1; usage errors exit 2 before any request", async () => {
    let n = 0;
    const run = (argv: string[], e: Record<string, string>, res: () => Promise<Response>) =>
      runIngestShadowCli(argv, e, {
        repo,
        measure: matched,
        write: () => {},
        fetch: async () => {
          n += 1;
          return res();
        },
      });
    const argv = ["--source", "regen-themes", "--commit", commit];
    expect(await run(argv, env, async () => new Response("Not Found", { status: 404 }))).toBe(1);
    expect(
      await run(argv, env, async () =>
        Response.json({ ok: false, error: "unauthorized" }, { status: 401 }),
      ),
    ).toBe(1);
    expect(
      await run(argv, env, async () => {
        throw new TypeError("fetch failed");
      }),
    ).toBe(1);
    expect(n).toBe(3);
    const ok = async () => Response.json({ ok: true });
    expect(await run(["--source", "conference-watch", "--commit", commit], env, ok)).toBe(2);
    expect(await run(["--source", "regen-themes", "--commit", "HEAD"], env, ok)).toBe(2);
    expect(await run(argv, { ...env, GITHUB_RUN_ID: "" }, ok)).toBe(2);
    expect(await run(argv, { ...env, PAPERPILOT_INGEST_TOKEN: "" }, ok)).toBe(1);
    expect(n).toBe(3);
  });
});
