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
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  EXIT_OFFLINE_MISS,
  OFFLINE_CAPTURE_ENV,
  OFFLINE_PLACEHOLDER,
  OFFLINE_REPLAY_ENV,
  OfflineReplayMissError,
  offlineModeFromEnv,
  redactUrl,
  requestKey,
  startOfflineSession,
} from "../../../src/lineage/shared/offlineReplay.js";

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
    return new Response(JSON.stringify({ url }), {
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
    expect(rep?.finish(0, silent)).toBe(0);
    expect(existsSync(work)).toBe(false);
    expect(env.PAPERPILOT_S2_API_KEY).toBe("real-key-on-this-machine");
    expect(env.PAPERPILOT_PACER_URL).toBe("https://pacer.example");
    expect(net.calls.length).toBe(liveCalls);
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
