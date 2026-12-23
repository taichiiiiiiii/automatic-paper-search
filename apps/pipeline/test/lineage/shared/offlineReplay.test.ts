/**
 * #758 (design 56 stage 2 acceptance (1)): offline capture / replay of the
 * theme CLI's HTTP. Unit level: env gating (unset = untouched), keying and
 * redaction, ordered answers per request, recorded failures, the cache
 * snapshot, credential presence without values, and fail-closed misses.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  assertSnapshotComplete,
  behaviourFlags,
  compareRunRecords,
  EXIT_OFFLINE_MISS,
  failClosedEmbedder,
  findSecretHits,
  findSecretsInSnapshot,
  freezeEmbeddings,
  frozenEmbeddingProblem,
  isSecretParamName,
  OFFLINE_ALLOW_MISMATCH_ENV,
  OFFLINE_CAPTURE_ENV,
  OFFLINE_PLACEHOLDER,
  OFFLINE_REPLAY_ENV,
  OfflineReplayMissError,
  offlineModeFromEnv,
  readFrozenEmbeddings,
  redactUrl,
  requestKey,
  resolveGitSha,
  SNAPSHOT_EMBEDDINGS_FILE,
  startOfflineSession,
} from "../../../src/lineage/shared/offlineReplay.js";
import {
  CachedTopicEmbedder,
  embeddingCachePath,
} from "../../../src/lineage/theme/topicEmbedding.js";

const SECRET = "sk-live-0123456789abcdef";
const EMAIL = "someone@example.org";

let tmp: string;
let cacheDir: string;
const originalFetch = globalThis.fetch;
const silent = () => {};

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "offline-replay-test-"));
  cacheDir = join(tmp, "lineage-cache");
  mkdirSync(join(cacheDir, "models", "m"), { recursive: true });
  mkdirSync(join(cacheDir, "embeddings"), { recursive: true });
  writeFileSync(join(cacheDir, "s2_references.json"), '{"before":"capture"}');
  writeFileSync(join(cacheDir, "embeddings", "v.json"), "[1,2]");
  writeFileSync(join(cacheDir, "models", "m", "weights.onnx"), "BIG");
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  rmSync(tmp, { recursive: true, force: true });
});

/** A scripted "network": answers by URL, counts calls. */
function fakeNetwork(): { calls: string[]; fetch: typeof fetch } {
  const calls: string[] = [];
  let rateLimited = false;
  const f = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    calls.push(`${init?.method ?? "GET"} ${url}`);
    if (url.includes("/boom")) throw new TypeError("fetch failed");
    if (url.includes("/flaky") && !rateLimited) {
      rateLimited = true;
      return new Response("slow down", {
        status: 429,
        headers: { "retry-after": "3", "set-cookie": "x=1" },
      });
    }
    if (init?.method === "POST") {
      return new Response(JSON.stringify({ echo: String(init.body) }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-ratelimit-remaining": "41",
          server: "s2",
        },
      });
    }
    // Echo the path only: an API echoing a key back is the separate case
    // "a capture whose snapshot holds a credential value" below.
    return new Response(JSON.stringify({ url: new URL(url).pathname }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { calls, fetch: f as typeof fetch };
}

async function scriptedRun(): Promise<string[]> {
  const out: string[] = [];
  const show = async (r: Response) =>
    `${r.status} ${JSON.stringify(Object.fromEntries([...(r.headers as unknown as Iterable<[string, string]>)]))} ${await r.text()}`;
  out.push(
    await show(await fetch(`https://api.openalex.org/works?api_key=${SECRET}&mailto=${EMAIL}`)),
  );
  out.push(
    await show(
      await fetch("https://api.semanticscholar.org/graph/v1/paper/batch", {
        method: "POST",
        body: '{"ids":["a"]}',
      }),
    ),
  );
  out.push(
    await show(
      await fetch("https://api.semanticscholar.org/graph/v1/paper/batch", {
        method: "POST",
        body: '{"ids":["b"]}',
      }),
    ),
  );
  out.push(await show(await fetch("https://arxiv.org/html/flaky")));
  out.push(await show(await fetch("https://arxiv.org/html/flaky")));
  try {
    await fetch("https://dblp.org/boom");
    out.push("no error");
  } catch (e) {
    out.push(`${(e as Error).name}: ${(e as Error).message}`);
  }
  return out;
}

function captureEnv(dir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { [OFFLINE_CAPTURE_ENV]: dir, ...extra };
}

/** Every file of a snapshot as text, `.gz` bodies decompressed. */
function snapshotText(dir: string): string {
  const parts: string[] = [];
  const walk = (p: string) => {
    for (const ent of readdirSync(p, { withFileTypes: true })) {
      const full = join(p, ent.name);
      if (ent.isDirectory()) walk(full);
      else {
        const raw = readFileSync(full);
        parts.push((ent.name.endsWith(".gz") ? gunzipSync(raw) : raw).toString("utf8"));
      }
    }
  };
  walk(dir);
  return parts.join("\n");
}

describe("offline mode selection", () => {
  it("does nothing at all when neither variable is set", () => {
    const before = globalThis.fetch;
    expect(offlineModeFromEnv({})).toBeNull();
    expect(startOfflineSession({ cacheDir, env: {}, log: silent })).toBeNull();
    expect(
      startOfflineSession({ cacheDir, env: { [OFFLINE_REPLAY_ENV]: "  " }, log: silent }),
    ).toBeNull();
    expect(globalThis.fetch).toBe(before);
  });

  it("refuses both variables at once", () => {
    expect(() =>
      offlineModeFromEnv({ [OFFLINE_CAPTURE_ENV]: "a", [OFFLINE_REPLAY_ENV]: "b" }),
    ).toThrow(/mutually exclusive/);
  });
});

describe("keys and redaction", () => {
  it("redacts credential and contact query values but keeps the rest", () => {
    expect(redactUrl(`https://x.org/a?api_key=${SECRET}&mailto=${EMAIL}&q=flash`)).toBe(
      "https://x.org/a?api_key=REDACTED&mailto=REDACTED&q=flash",
    );
    expect(redactUrl("https://x.org/a?q=1")).toBe("https://x.org/a?q=1");
  });

  it("keys by method, redacted URL and body — not by credential values", () => {
    const b = Buffer.from("{}");
    expect(requestKey("GET", "https://x.org/a?key=one", b)).toBe(
      requestKey("get", "https://x.org/a?key=two", b),
    );
    expect(requestKey("GET", "https://x.org/a", b)).not.toBe(
      requestKey("POST", "https://x.org/a", b),
    );
    expect(requestKey("POST", "https://x.org/a", b)).not.toBe(
      requestKey("POST", "https://x.org/a", Buffer.from("[]")),
    );
  });
});

describe("capture then replay", () => {
  it("replays the captured answers in order with no network, and holds no secret", async () => {
    const snap = join(tmp, "snap");
    const net = fakeNetwork();
    globalThis.fetch = net.fetch;
    const cap = startOfflineSession({
      cacheDir,
      env: captureEnv(snap),
      credentialPresent: (n) => n === "PAPERPILOT_OPENALEX_API_KEY",
      now: () => new Date("2026-12-20T00:00:00Z"),
      log: silent,
    });
    expect(cap?.mode).toBe("capture");
    expect(cap?.deps.wallClockNow().toISOString()).toBe("2026-12-20T00:00:00.000Z");
    expect(cap?.deps.cacheDir).toBe(cacheDir);
    // The run writes to the cache AFTER the snapshot copy was taken.
    writeFileSync(join(cacheDir, "s2_references.json"), '{"after":"capture"}');
    const captured = await scriptedRun();
    expect(cap?.finish(0, silent)).toBe(0);
    expect(globalThis.fetch).toBe(net.fetch);
    const liveCalls = net.calls.length;

    // Snapshot: pre-run cache without models/, manifest with presence only.
    expect(readFileSync(join(snap, "cache", "s2_references.json"), "utf8")).toBe(
      '{"before":"capture"}',
    );
    expect(existsSync(join(snap, "cache", "embeddings", "v.json"))).toBe(true);
    expect(existsSync(join(snap, "cache", "models"))).toBe(false);
    const manifest = JSON.parse(readFileSync(join(snap, "manifest.json"), "utf8"));
    expect(manifest).toMatchObject({
      complete: true,
      requests: 6,
      clock: "2026-12-20T00:00:00.000Z",
    });
    expect(manifest.credentials.PAPERPILOT_OPENALEX_API_KEY).toBe(true);
    expect(manifest.credentials.PAPERPILOT_S2_API_KEY).toBe(false);
    const index = readFileSync(join(snap, "http", "index.jsonl"), "utf8");
    expect(index).not.toContain(SECRET);
    expect(index).not.toContain(EMAIL);
    expect(index).not.toContain("set-cookie");
    expect(index).not.toContain("server");
    // #758 hardening: bodies/ (decompressed) and cache/ hold no secret either.
    expect(readdirSync(join(snap, "http", "bodies")).length).toBeGreaterThan(0);
    const all = snapshotText(snap);
    expect(all).toContain('{"before":"capture"}');
    expect(all).not.toContain(SECRET);
    expect(all).not.toContain(EMAIL);
    expect(findSecretsInSnapshot(snap, [SECRET, EMAIL])).toEqual([]);
    expect(manifest.exit_code).toBe(0);

    // Replay: the "network" now throws if touched.
    const touched: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      touched.push(String(input));
      throw new Error("network used during replay");
    }) as typeof fetch;
    const env: NodeJS.ProcessEnv = {
      [OFFLINE_REPLAY_ENV]: snap,
      PAPERPILOT_S2_API_KEY: "real-key-on-this-machine",
      PAPERPILOT_PACER_URL: "https://pacer.example",
      PAPERPILOT_PACER_TOKEN: "t",
    };
    const rep = startOfflineSession({ cacheDir, env, log: silent });
    expect(rep?.mode).toBe("replay");
    // Capture's credential presence, placeholders only; no global pacer.
    expect(env.PAPERPILOT_OPENALEX_API_KEY).toBe(OFFLINE_PLACEHOLDER);
    expect(env.PAPERPILOT_S2_API_KEY).toBe("");
    expect(env.PAPERPILOT_PACER_URL).toBeUndefined();
    // A private copy of the snapshot cache; models stay where they are.
    expect(rep?.deps.cacheDir).not.toBe(cacheDir);
    expect(readFileSync(join(rep?.deps.cacheDir ?? "", "s2_references.json"), "utf8")).toBe(
      '{"before":"capture"}',
    );
    expect(rep?.deps.modelCacheDir).toBe(join(cacheDir, "models"));
    expect(rep?.deps.allowRemoteModels).toBe(false);
    expect(rep?.deps.wallClockNow().toISOString()).toBe("2026-12-20T00:00:00.000Z");

    const replayed = await scriptedRun();
    expect(replayed).toEqual(captured);
    expect(touched).toEqual([]);
    const work = rep?.deps.cacheDir ?? "";
    const replayNetwork = globalThis.fetch;
    expect(rep?.finish(0, silent)).toBe(0);
    expect(existsSync(work)).toBe(false);
    expect(env.PAPERPILOT_S2_API_KEY).toBe("real-key-on-this-machine");
    expect(env.PAPERPILOT_PACER_URL).toBe("https://pacer.example");
    expect(net.calls.length).toBe(liveCalls);
    // #758 hardening: a late prefetch after finish() is still refused and
    // never reaches the network; releaseNetwork() hands the real fetch back.
    expect(globalThis.fetch).not.toBe(replayNetwork);
    await expect(fetch("https://arxiv.org/html/late-prefetch")).rejects.toBeInstanceOf(
      OfflineReplayMissError,
    );
    expect(touched).toEqual([]);
    expect(rep?.finish(0, silent)).toBe(0);
    rep?.releaseNetwork();
    await expect(fetch("https://arxiv.org/html/x")).rejects.toThrow(/network used during replay/);
    expect(touched).toEqual(["https://arxiv.org/html/x"]);
  });

  it("fails closed on a miss, naming the request, even when the caller swallows the error", async () => {
    const snap = join(tmp, "snap");
    globalThis.fetch = fakeNetwork().fetch;
    const cap = startOfflineSession({ cacheDir, env: captureEnv(snap), log: silent });
    await fetch("https://api.openalex.org/works/W1");
    cap?.finish(0, silent);

    const logs: string[] = [];
    const rep = startOfflineSession({
      cacheDir,
      env: { [OFFLINE_REPLAY_ENV]: snap },
      log: (l) => logs.push(l),
    });
    expect((await fetch("https://api.openalex.org/works/W1")).status).toBe(200);
    // A fallback path that catches the rejection must not hide the miss.
    const err = await fetch(`https://api.openalex.org/works/W2?api_key=${SECRET}`).catch((e) => e);
    expect(err).toBeInstanceOf(OfflineReplayMissError);
    expect((err as Error).message).toContain(
      "GET https://api.openalex.org/works/W2?api_key=REDACTED",
    );
    expect((err as Error).message).not.toContain(SECRET);
    expect(rep?.misses()).toHaveLength(1);
    // A body the snapshot cannot key is a miss too, never a quiet error.
    const stream = new ReadableStream({ start: (c) => c.close() });
    await expect(
      fetch("https://api.groq.com/openai/v1/chat/completions", { method: "POST", body: stream }),
    ).rejects.toBeInstanceOf(OfflineReplayMissError);
    expect(rep?.misses()).toHaveLength(2);
    expect(rep?.finish(0, (l) => logs.push(l))).toBe(EXIT_OFFLINE_MISS);
    expect(logs.join("\n")).toContain("GET https://api.openalex.org/works/W2?api_key=REDACTED");
    expect(logs.join("\n")).toMatch(/offline replay FAILED: 2 request/);
  });

  it("never freezes global-pacer or model-download traffic", async () => {
    const snap = join(tmp, "snap");
    const net = fakeNetwork();
    globalThis.fetch = net.fetch;
    const cap = startOfflineSession({
      cacheDir,
      env: captureEnv(snap, { PAPERPILOT_PACER_URL: "https://pacer.example.workers.dev" }),
      log: silent,
    });
    await fetch("https://pacer.example.workers.dev/api/pacer/reserve", {
      method: "POST",
      body: "{}",
    });
    await fetch("https://huggingface.co/Xenova/model/resolve/main/onnx/model_quantized.onnx");
    await fetch("https://api.openalex.org/works/W1");
    cap?.finish(0, silent);
    expect(net.calls).toHaveLength(3);
    const lines = readFileSync(join(snap, "http", "index.jsonl"), "utf8")
      .trim()
      .split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("api.openalex.org");
  });

  it("refuses a non-empty capture dir and an unfinished or foreign snapshot", () => {
    const busy = join(tmp, "busy");
    mkdirSync(busy);
    writeFileSync(join(busy, "x"), "");
    expect(() => startOfflineSession({ cacheDir, env: captureEnv(busy), log: silent })).toThrow(
      /not empty/,
    );

    const snap = join(tmp, "snap");
    globalThis.fetch = fakeNetwork().fetch;
    const cap = startOfflineSession({ cacheDir, env: captureEnv(snap), log: silent });
    // Capture never finished (crashed run): replay must refuse it.
    expect(() =>
      startOfflineSession({ cacheDir, env: { [OFFLINE_REPLAY_ENV]: snap }, log: silent }),
    ).toThrow(/incomplete/);
    cap?.finish(0, silent);
    expect(readdirSync(snap).sort()).toEqual(["cache", "http", "manifest.json"]);
    expect(() =>
      startOfflineSession({
        cacheDir,
        env: { [OFFLINE_REPLAY_ENV]: join(tmp, "nope") },
        log: silent,
      }),
    ).toThrow(/not a snapshot/);
  });
});

describe("#758 hardening", () => {
  it("recognises credential query parameters by name pattern", () => {
    for (const n of [
      "key",
      "api_key",
      "apiKey",
      "API-KEY",
      "access_token",
      "accessToken",
      "client_secret",
      "x-amz-signature",
      "sig",
      "password",
      "auth",
      "mailto",
      "email",
      "e-mail",
      "session_id".replace("_id", ""),
    ]) {
      expect(isSecretParamName(n), n).toBe(true);
    }
    for (const n of [
      "q",
      "query",
      "fields",
      "filter",
      "search",
      "per_page",
      "cursor",
      "year",
      "ids",
    ]) {
      expect(isSecretParamName(n), n).toBe(false);
    }
    expect(redactUrl(`https://x.org/a?clientSecret=${SECRET}&ids=1`)).toBe(
      "https://x.org/a?clientSecret=REDACTED&ids=1",
    );
  });

  it("behaviour flags: PAPERPILOT_* switches only, never credentials or harness/pacer vars", () => {
    expect(
      behaviourFlags({
        PAPERPILOT_LINEAGE_LLM: "on",
        PAPERPILOT_OPENALEX_PREFETCH: "off",
        PAPERPILOT_S2_RELATIONS: "off",
        PAPERPILOT_S2_READAHEAD: " off ",
        R2_9_CACHE: "1",
        PAPERPILOT_S2_API_KEY: SECRET,
        PAPERPILOT_GITHUB_TOKEN: SECRET,
        PAPERPILOT_CONTACT_EMAIL: EMAIL,
        PAPERPILOT_SOMETHING_SECRET: SECRET,
        PAPERPILOT_PACER_URL: "https://p",
        PAPERPILOT_PACER_LANE: "quick",
        PAPERPILOT_OFFLINE_REPLAY: "/x",
        PAPERPILOT_FIXTURE_DIRS: "/y",
        PAPERPILOT_IMAGE_REVISION: "abc1234",
        PAPERPILOT_EMPTY: " ",
        HOME: "/home/x",
      }),
    ).toEqual({
      PAPERPILOT_LINEAGE_LLM: "on",
      PAPERPILOT_OPENALEX_PREFETCH: "off",
      PAPERPILOT_S2_READAHEAD: "off",
      PAPERPILOT_S2_RELATIONS: "off",
      R2_9_CACHE: "1",
    });
  });

  it("git SHA: image revision, then GITHUB_SHA, else null without a repo", () => {
    expect(resolveGitSha({ PAPERPILOT_IMAGE_REVISION: "ABCDEF1", GITHUB_SHA: "1234567" })).toBe(
      "abcdef1",
    );
    expect(resolveGitSha({ PAPERPILOT_IMAGE_REVISION: "unknown", GITHUB_SHA: "1234567" })).toBe(
      "1234567",
    );
    expect(resolveGitSha({})).toBeNull();
    expect(resolveGitSha({}, tmp)).toBeNull();
  });

  function capture(
    snap: string,
    over: { argv?: string[]; env?: Record<string, string>; gitSha?: string | null } = {},
  ) {
    globalThis.fetch = fakeNetwork().fetch;
    return startOfflineSession({
      cacheDir,
      env: captureEnv(snap, over.env ?? { PAPERPILOT_LINEAGE_LLM: "off" }),
      argv: over.argv ?? ["--theme", "Flash", "--output", "/runner/out.json"],
      normalizeArgv: (a) => a.filter((x, i) => x !== "--output" && a[i - 1] !== "--output"),
      gitSha: over.gitSha === undefined ? "a".repeat(40) : over.gitSha,
      log: silent,
    });
  }

  it("records argv (normalised), flags, git SHA and the exit code in the manifest", async () => {
    const snap = join(tmp, "snap");
    const cap = capture(snap);
    await fetch("https://api.openalex.org/works/W1");
    expect(cap?.finish(3, silent)).toBe(3);
    const m = JSON.parse(readFileSync(join(snap, "manifest.json"), "utf8"));
    expect(m.exit_code).toBe(3);
    expect(m.run).toEqual({
      argv: ["--theme", "Flash"],
      flags: { PAPERPILOT_LINEAGE_LLM: "off" },
      git_sha: "a".repeat(40),
    });
  });

  it("refuses a replay whose argv or flags differ; ALLOW_MISMATCH only warns; SHA only warns", async () => {
    const snap = join(tmp, "snap");
    const cap = capture(snap);
    await fetch("https://api.openalex.org/works/W1");
    cap?.finish(0, silent);
    const replay = (env: Record<string, string>, argv: string[], gitSha: string | null) => {
      const logs: string[] = [];
      const run = () =>
        startOfflineSession({
          cacheDir,
          env: { [OFFLINE_REPLAY_ENV]: snap, ...env },
          argv,
          normalizeArgv: (a) => a.filter((x, i) => x !== "--output" && a[i - 1] !== "--output"),
          gitSha,
          log: (l) => logs.push(l),
        });
      return { run, logs };
    };
    // Same build on another machine (other --output path): accepted.
    const same = replay(
      { PAPERPILOT_LINEAGE_LLM: "off" },
      ["--theme", "Flash", "--output", "/c/o"],
      "a".repeat(40),
    );
    const ok = same.run();
    expect(ok?.mode).toBe("replay");
    ok?.finish(0, silent);
    ok?.releaseNetwork();
    expect(same.logs.join("\n")).not.toContain("::warning::");

    const flag = replay({ PAPERPILOT_LINEAGE_LLM: "on" }, ["--theme", "Flash"], "a".repeat(40));
    expect(flag.run).toThrow(/flag PAPERPILOT_LINEAGE_LLM differs: captured off, now on/);
    const unset = replay({}, ["--theme", "Flash"], "a".repeat(40));
    expect(unset.run).toThrow(/captured off, now \(unset\)/);
    const argv = replay({ PAPERPILOT_LINEAGE_LLM: "off" }, ["--theme", "Other"], "a".repeat(40));
    expect(argv.run).toThrow(/argv differs/);
    expect(globalThis.fetch).not.toBe(undefined);

    const allowed = replay(
      { PAPERPILOT_LINEAGE_LLM: "on", [OFFLINE_ALLOW_MISMATCH_ENV]: "1" },
      ["--theme", "Flash"],
      "b".repeat(40),
    );
    const s2 = allowed.run();
    expect(s2?.mode).toBe("replay");
    s2?.finish(0, silent);
    s2?.releaseNetwork();
    const text = allowed.logs.join("\n");
    expect(text).toMatch(
      /::warning::offline replay \(PAPERPILOT_OFFLINE_ALLOW_MISMATCH=1\): flag PAPERPILOT_LINEAGE_LLM/,
    );
    expect(text).toMatch(/::warning::offline replay: git SHA differs/);
  });

  it("compareRunRecords: an old snapshot without a run record only warns", () => {
    const now = { argv: ["x"], flags: {}, git_sha: null };
    expect(compareRunRecords(undefined, now).refuse).toEqual([]);
    expect(compareRunRecords(undefined, now).warn[0]).toMatch(/no run record/);
  });

  it("an unreadable embedding model fails the replay (exit 7), no silent term-rule fallback", async () => {
    const snap = join(tmp, "snap");
    const cap = capture(snap);
    cap?.finish(0, silent);
    const logs: string[] = [];
    const rep = startOfflineSession({
      cacheDir,
      env: { [OFFLINE_REPLAY_ENV]: snap, PAPERPILOT_LINEAGE_LLM: "off" },
      argv: ["--theme", "Flash"],
      normalizeArgv: (a) => a,
      gitSha: "a".repeat(40),
      log: (l) => logs.push(l),
    });
    const report = rep?.deps.onModelUnavailable;
    expect(report).toBeTypeOf("function");
    const broken = failClosedEmbedder(
      {
        model: "m",
        embed: async (_texts: readonly string[]): Promise<number[][]> => {
          throw new Error("Could not locate file: model_quantized.onnx");
        },
      },
      report as (r: string) => void,
    );
    // The topic gate catches the error (term-rule fallback)...
    await broken.embed(["a"]).catch(() => undefined);
    expect(broken.model).toBe("m");
    // ...but the replay still fails.
    expect(rep?.finish(0, (l) => logs.push(l))).toBe(EXIT_OFFLINE_MISS);
    rep?.releaseNetwork();
    expect(logs.join("\n")).toMatch(/embedding model could not be used \(Could not locate file/);
    // A working embedder reports nothing.
    const fine = failClosedEmbedder({ embed: async (_t: readonly string[]) => [[1]] }, () => {
      throw new Error("must not report");
    });
    expect(await fine.embed(["a"])).toEqual([[1]]);
  });

  it("a capture whose snapshot holds a credential value fails (exit 7) and stays incomplete", async () => {
    // (a) a response body that echoes the key
    const snap = join(tmp, "snap");
    globalThis.fetch = (async () =>
      new Response(`{"echo":"${SECRET}"}`, { status: 200 })) as unknown as typeof fetch;
    const logs: string[] = [];
    const cap = startOfflineSession({
      cacheDir,
      env: captureEnv(snap),
      credentialValues: () => [{ name: "PAPERPILOT_OPENALEX_API_KEY", value: SECRET }, "short"],
      log: (l) => logs.push(l),
    });
    await fetch("https://api.openalex.org/works/W1");
    expect(cap?.finish(0, (l) => logs.push(l))).toBe(EXIT_OFFLINE_MISS);
    const m = JSON.parse(readFileSync(join(snap, "manifest.json"), "utf8"));
    expect(m.complete).toBe(false);
    expect(logs.join("\n")).toMatch(
      /credential value \(PAPERPILOT_OPENALEX_API_KEY\) was found in 1 snapshot file\(s\) \(http\/bodies\/[0-9a-f]+\.gz\)/,
    );
    expect(logs.join("\n")).not.toContain(SECRET);
    expect(() =>
      startOfflineSession({ cacheDir, env: { [OFFLINE_REPLAY_ENV]: snap }, log: silent }),
    ).toThrow(/incomplete/);

    // (a2) an API that echoes the request URL (with its api_key) back: the
    // key is learnt from the URL, no env value needed.
    const snap3 = join(tmp, "snap3");
    globalThis.fetch = (async (input: unknown) =>
      new Response(JSON.stringify({ self: String(input) }))) as unknown as typeof fetch;
    const cap3 = startOfflineSession({ cacheDir, env: captureEnv(snap3), log: silent });
    await fetch(`https://api.openalex.org/works?api_key=${SECRET}`);
    expect(cap3?.finish(0, silent)).toBe(EXIT_OFFLINE_MISS);
    expect(findSecretsInSnapshot(snap3, [SECRET])).toHaveLength(1);

    // (b) a cache file that holds the key
    writeFileSync(join(cacheDir, "github_stars.json"), `{"token":"${SECRET}"}`);
    const snap2 = join(tmp, "snap2");
    const cap2 = startOfflineSession({
      cacheDir,
      env: captureEnv(snap2),
      credentialValues: () => [SECRET],
      log: silent,
    });
    expect(cap2?.finish(0, silent)).toBe(EXIT_OFFLINE_MISS);
    expect(findSecretsInSnapshot(snap2, [SECRET])).toEqual(["cache/github_stars.json"]);
  });

  it("#763: the leak error names the variable (or query parameter), never the value", async () => {
    const snap = join(tmp, "snap-names");
    globalThis.fetch = (async (input: unknown) =>
      new Response(JSON.stringify({ self: String(input), k: SECRET }))) as unknown as typeof fetch;
    const logs: string[] = [];
    const cap = startOfflineSession({
      cacheDir,
      env: captureEnv(snap),
      credentialValues: () => [{ name: "PAPERPILOT_S2_API_KEY", value: SECRET }],
      log: (l) => logs.push(l),
    });
    await fetch(`https://api.openalex.org/works?api_key=other-value-0123456789`);
    expect(cap?.finish(0, (l) => logs.push(l))).toBe(EXIT_OFFLINE_MISS);
    const text = logs.join("\n");
    expect(text).toMatch(/credential value \(PAPERPILOT_S2_API_KEY, query parameter api_key\)/);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("other-value-0123456789");
    const hits = findSecretHits(snap, [{ name: "PAPERPILOT_S2_API_KEY", value: SECRET }, SECRET]);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.names).toEqual(["(unnamed)", "PAPERPILOT_S2_API_KEY"]);
  });

  it("#763: a capture whose embedding model is unusable fails closed (exit 7, incomplete)", () => {
    const snap = join(tmp, "snap-model");
    const logs: string[] = [];
    const cap = capture(snap);
    expect(cap?.deps.onModelUnavailable).toBeTypeOf("function");
    cap?.deps.onModelUnavailable?.("Could not locate file: model_quantized.onnx");
    expect(cap?.finish(0, (l) => logs.push(l))).toBe(EXIT_OFFLINE_MISS);
    const m = JSON.parse(readFileSync(join(snap, "manifest.json"), "utf8"));
    expect(m.complete).toBe(false);
    expect(m.model_unavailable).toMatch(/model_quantized\.onnx/);
    expect(logs.join("\n")).toMatch(/embedding model could not be used/);
    expect(() => assertSnapshotComplete(snap)).toThrow(/incomplete/);
    // a capture whose model worked stays complete
    const ok = join(tmp, "snap-model-ok");
    const cap2 = capture(ok);
    expect(cap2?.finish(0, silent)).toBe(0);
    expect(assertSnapshotComplete(ok).complete).toBe(true);
    expect(JSON.parse(readFileSync(join(ok, "manifest.json"), "utf8")).model_unavailable).toBe(
      undefined,
    );
  });

  it("#763: PAPERPILOT_* flags set only in .env are recorded (env wins), and compared", () => {
    const snap = join(tmp, "snap-dotenv");
    globalThis.fetch = fakeNetwork().fetch;
    const fileEnv = () => ({
      PAPERPILOT_S2_READAHEAD: "off",
      PAPERPILOT_LINEAGE_LLM: "on",
      PAPERPILOT_S2_API_KEY: SECRET,
    });
    const cap = startOfflineSession({
      cacheDir,
      env: captureEnv(snap, { PAPERPILOT_LINEAGE_LLM: "off" }),
      fileEnv,
      argv: ["--theme", "Flash"],
      gitSha: "a".repeat(40),
      log: silent,
    });
    cap?.finish(0, silent);
    const m = JSON.parse(readFileSync(join(snap, "manifest.json"), "utf8"));
    expect(m.run.flags).toEqual({ PAPERPILOT_LINEAGE_LLM: "off", PAPERPILOT_S2_READAHEAD: "off" });
    expect(JSON.stringify(m)).not.toContain(SECRET);
    // a replay without that .env flag is refused
    expect(() =>
      startOfflineSession({
        cacheDir,
        env: { [OFFLINE_REPLAY_ENV]: snap, PAPERPILOT_LINEAGE_LLM: "off" },
        argv: ["--theme", "Flash"],
        gitSha: "a".repeat(40),
        log: silent,
      }),
    ).toThrow(/flag PAPERPILOT_S2_READAHEAD differs/);
    const rep = startOfflineSession({
      cacheDir,
      env: { [OFFLINE_REPLAY_ENV]: snap, PAPERPILOT_LINEAGE_LLM: "off" },
      fileEnv,
      argv: ["--theme", "Flash"],
      gitSha: "a".repeat(40),
      log: silent,
    });
    expect(rep?.mode).toBe("replay");
    rep?.finish(0, silent);
    rep?.releaseNetwork();
  });

  it("#763: assertSnapshotComplete refuses a missing or unfinished snapshot", () => {
    expect(() => assertSnapshotComplete(join(tmp, "nope"))).toThrow(/not found/);
    const snap = join(tmp, "snap-unfinished");
    const cap = capture(snap);
    expect(() => assertSnapshotComplete(snap)).toThrow(/incomplete/);
    cap?.finish(0, silent);
    expect(assertSnapshotComplete(snap).complete).toBe(true);
  });
});

describe("#856: the capture's embedding vectors travel with the snapshot", () => {
  const MODEL = "Xenova/bge-small-en-v1.5";
  const REV = "ea104dacec62c0de699686887e3f920caeb4f3e3";
  /** An embedder whose numbers depend on the "CPU" it runs on. */
  const cpu = (bias: number) => ({
    model: MODEL,
    revision: REV,
    queryPrefix: "",
    calls: 0,
    async embed(texts: readonly string[]) {
      this.calls += 1;
      // #860: the model's real shape (384 dims), or the replay refuses it.
      return texts.map((t) =>
        Array.from({ length: 384 }, (_, i) => (i === 0 ? t.length / 10 + bias : 0.5 - bias)),
      );
    },
  });

  it("a replay on another CPU uses the capture's vectors, not its own", async () => {
    const snap = join(tmp, "snap");
    globalThis.fetch = fakeNetwork().fetch;
    const cap = startOfflineSession({ cacheDir, env: captureEnv(snap), log: silent });
    // The capture's run computes two vectors on the runner's CPU.
    const runner = cpu(0.01234);
    const capEmb = new CachedTopicEmbedder(runner, join(cap?.deps.cacheDir ?? "", "embeddings"));
    const captured = await capEmb.embed(["flash attention", "ring attention"]);
    writeFileSync(join(cacheDir, "embeddings", "stray.json"), "{}");
    expect(cap?.finish(0, silent)).toBe(0);
    const frozen = JSON.parse(readFileSync(join(snap, SNAPSHOT_EMBEDDINGS_FILE), "utf8"));
    // Only the run's own vectors (not the pre-run copy's v.json, not strays).
    expect(Object.keys(frozen).sort()).toEqual(
      ["flash attention", "ring attention"]
        .map((x) => embeddingCachePath("", MODEL, REV, x).replace(/^\//, ""))
        .sort(),
    );

    globalThis.fetch = (async () => {
      throw new Error("network used during replay");
    }) as typeof fetch;
    const rep = startOfflineSession({ cacheDir, env: { [OFFLINE_REPLAY_ENV]: snap }, log: silent });
    const container = cpu(-0.04321);
    const repEmb = new CachedTopicEmbedder(container, join(rep?.deps.cacheDir ?? "", "embeddings"));
    // Before #856 the replay recomputed these with its own CPU's numbers.
    expect(await repEmb.embed(["flash attention", "ring attention"])).toEqual(captured);
    expect(container.calls).toBe(0);
    rep?.finish(0, silent);
  });

  it("a malformed embeddings file refuses the snapshot before anything changes", () => {
    const snap = join(tmp, "snap");
    globalThis.fetch = fakeNetwork().fetch;
    startOfflineSession({ cacheDir, env: captureEnv(snap), log: silent })?.finish(0, silent);
    const before = globalThis.fetch;
    for (const bad of ["[1,2]", "{not json", JSON.stringify({ "../../evil.json": {} })]) {
      writeFileSync(join(snap, SNAPSHOT_EMBEDDINGS_FILE), bad);
      const env: NodeJS.ProcessEnv = { [OFFLINE_REPLAY_ENV]: snap, PAPERPILOT_S2_API_KEY: "k" };
      expect(() => startOfflineSession({ cacheDir, env, log: silent })).toThrow(/embeddings/);
      expect(env.PAPERPILOT_S2_API_KEY).toBe("k");
      expect(globalThis.fetch).toBe(before);
    }
  });
});

describe("#860: frozen vectors are checked one by one; freezing compares content", () => {
  const MODEL = "Xenova/bge-small-en-v1.5";
  const REV = "ea104dacec62c0de699686887e3f920caeb4f3e3";
  const name = (text: string) => embeddingCachePath("", MODEL, REV, text).replace(/^\//, "");
  const vec = (x = 0.01) => Array.from({ length: 384 }, (_, i) => (i % 7) * x);
  const good = () => ({ model: MODEL, revision: REV, namespace: "b1", vector: vec() });

  it("frozenEmbeddingProblem: model, revision, file name, 384 finite numbers", () => {
    expect(frozenEmbeddingProblem(name("a"), good())).toBeNull();
    const bad: [string, unknown, RegExp][] = [
      [name("a"), [1, 2], /not an object/],
      [name("a"), { ...good(), model: "other/model" }, /model/],
      [name("a"), { ...good(), revision: "0".repeat(40) }, /revision/],
      // #870: a current-name entry without (or with another) namespace.
      [name("a"), { model: MODEL, revision: REV, vector: vec() }, /namespace is not b1/],
      [name("a"), { ...good(), namespace: "b2" }, /namespace is not b1/],
      [embeddingCachePath("", "other/model", REV, "a").replace(/^\//, ""), good(), /file name/],
      [name("a"), { ...good(), vector: "1,2" }, /not an array/],
      [name("a"), { ...good(), vector: [0.1, 0.2] }, /2 dimensions, want 384/],
      [name("a"), { ...good(), vector: [...vec().slice(1), null] }, /finite/],
      [name("a"), { ...good(), vector: [...vec().slice(1), "0.1"] }, /finite/],
      ["v.json", good(), /file name/],
    ];
    for (const [n, v, why] of bad) expect(frozenEmbeddingProblem(n, v)).toMatch(why);
  });

  it("readFrozenEmbeddings refuses a snapshot with one bad vector (before #860 it was accepted)", () => {
    const snap = join(tmp, "snap");
    mkdirSync(snap, { recursive: true });
    const ok = { [name("a")]: good(), [name("b")]: good() };
    writeFileSync(join(snap, SNAPSHOT_EMBEDDINGS_FILE), JSON.stringify(ok));
    expect(readFrozenEmbeddings(snap).size).toBe(2);
    for (const broken of [
      { ...good(), vector: [0.1, 0.2] },
      { ...good(), vector: vec().map((x, i) => (i === 3 ? null : x)) },
      { model: MODEL, vector: vec() },
      {},
    ]) {
      writeFileSync(
        join(snap, SNAPSHOT_EMBEDDINGS_FILE),
        JSON.stringify({ ...ok, [name("c")]: broken }),
      );
      expect(() => readFrozenEmbeddings(snap)).toThrow(/is not a usable vector.*refused/);
    }
  });

  it("a replay with a bad frozen vector is refused before anything changes", () => {
    const snap = join(tmp, "snap");
    globalThis.fetch = fakeNetwork().fetch;
    startOfflineSession({ cacheDir, env: captureEnv(snap), log: silent })?.finish(0, silent);
    writeFileSync(
      join(snap, SNAPSHOT_EMBEDDINGS_FILE),
      JSON.stringify({ [name("a")]: { ...good(), vector: [1, 2] } }),
    );
    const before = globalThis.fetch;
    const env: NodeJS.ProcessEnv = { [OFFLINE_REPLAY_ENV]: snap, PAPERPILOT_S2_API_KEY: "k" };
    expect(() => startOfflineSession({ cacheDir, env, log: silent })).toThrow(/usable vector/);
    expect(env.PAPERPILOT_S2_API_KEY).toBe("k");
    expect(globalThis.fetch).toBe(before);
  });

  it("freeze: an entry the run rewrote under the same name is frozen (content, not only name)", () => {
    const snap = join(tmp, "snap");
    mkdirSync(join(snap, "cache", "embeddings"), { recursive: true });
    const run = join(tmp, "run-cache");
    mkdirSync(join(run, "embeddings"), { recursive: true });
    // Pre-run copy: "same" unchanged, "torn" torn; the run rewrote "torn".
    const same = JSON.stringify(good());
    writeFileSync(join(snap, "cache", "embeddings", name("same")), same);
    writeFileSync(join(run, "embeddings", name("same")), same);
    writeFileSync(join(snap, "cache", "embeddings", name("torn")), '{"model":');
    writeFileSync(join(run, "embeddings", name("torn")), JSON.stringify(good()));
    writeFileSync(join(run, "embeddings", name("new")), JSON.stringify(good()));
    // Never frozen: a wrong-shaped vector (the replay would refuse it all).
    writeFileSync(
      join(run, "embeddings", name("short")),
      JSON.stringify({ ...good(), vector: [1, 2] }),
    );
    expect(freezeEmbeddings(run, snap)).toBe(2);
    const frozen = JSON.parse(readFileSync(join(snap, SNAPSHOT_EMBEDDINGS_FILE), "utf8"));
    expect(Object.keys(frozen).sort()).toEqual([name("new"), name("torn")].sort());
    expect(readFrozenEmbeddings(snap).size).toBe(2);
  });
});
