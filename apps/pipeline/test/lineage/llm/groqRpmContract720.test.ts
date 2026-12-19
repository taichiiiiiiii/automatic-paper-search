/**
 * #720: Groq pacing and the daily-limit circuit breaker, contracted the way
 * the theme workflows run them — through `buildProvider()` with the env a
 * workflow step sets (`PAPERPILOT_GROQ_RPM`), the REAL `requestWithRetry`,
 * a fake clock and a mock free tier. Mocks only; nothing touches the network.
 *
 *  1. the unset repository variable (GitHub passes an empty string) keeps the
 *     model default: gpt-oss-120b at 10 RPM (6000 ms between calls — #750
 *     lowered it from 20 to the Free Plan's limit, so the default no longer
 *     trips a 10 RPM mock);
 *  2. `PAPERPILOT_GROQ_RPM=10` never trips a 10 RPM tier (0 × 429), while
 *     a 20 RPM override does on the same mock — so the checks can tell
 *     them apart;
 *  3. a daily-limit (RPD) 429 latches the breaker: later calls make no API
 *     request and no pacing sleep, and `deriveRelation` — the seam the theme
 *     builder uses (`bfs.ts::classifyPair`) — answers with the heuristic edge
 *     instead of dropping the pair or inventing one;
 *  4. with a Gemini key too (the workflow's `fallback: true` chain), a latched
 *     Groq hands the pairs to Gemini and the build goes on; once Gemini's
 *     day is spent as well, the heuristic takes over the same way.
 */
import { describe, expect, it } from "vitest";
import type { Env } from "../../../src/collect/config/env.js";
import type { FetchLike, HttpResponseLike } from "../../../src/collect/http/requestWithRetry.js";
import type { LLMProvider } from "../../../src/collect/llm/provider.js";
import { type DerivedEdge, deriveRelation } from "../../../src/lineage/classify/classify.js";
import { FallbackProvider, usageOf } from "../../../src/lineage/llm/fallback.js";
import { GroqProvider } from "../../../src/lineage/llm/groq.js";
import { buildProvider } from "../../../src/lineage/shared/providerFactory.js";

const GROQ_ORIGIN = "https://api.groq.com/";
const GEMINI_ORIGIN = "https://generativelanguage.googleapis.com/";
const WINDOW_MS = 60_000;

const GROQ_CLS = JSON.stringify({
  relation: "extends",
  confidence: 0.9,
  rationale:
    "「Sketch-Guided Optical Flow Refinement」は「Learning to Sketch Optical Flow Fields」のスケッチを推定段階で使い、手法を拡張している。",
});
const GEMINI_CLS = JSON.stringify({
  relation: "extends",
  confidence: 0.85,
  rationale:
    "「Sketch-Guided Optical Flow Refinement」はスケッチ learned optical flow の上に精密化を重ねた拡張研究である。",
});
/** Gemini's per-day quota body (see `fallback.test.ts`). */
const GEMINI_DAILY_429 = {
  error: {
    code: 429,
    status: "RESOURCE_EXHAUSTED",
    message: "You exceeded your current quota.",
    details: [
      {
        "@type": "type.googleapis.com/google.rpc.QuotaFailure",
        violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier" }],
      },
    ],
  },
};

interface MockTier {
  fetchImpl: FetchLike;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Pacing / back-off sleeps the providers asked for, in order. */
  sleeps: number[];
  /** Fake-clock start times of the Groq requests the mock let through (200). */
  acceptedAt: number[];
  groqRequests: () => number;
  geminiRequests: () => number;
  /** 429 responses the mock sent (retried ones and final ones). */
  rejected: () => number;
}

interface TierSpec {
  /** Groq requests per rolling 60 s window the mock lets through (its RPM). */
  rpm: number;
  /** After this many accepted Groq requests every Groq request is a daily-limit 429. */
  dailyLimitAfter?: number;
  /** Answers the mock Gemini gives before its own daily 429 (absent = no Gemini). */
  geminiOk?: number;
}

/**
 * A mock free tier behind one `fetchImpl`: the rolling window is
 * `(t − 60 s, t]`, the same half-open window `groq.ts` uses for its token
 * pacing, so a provider that spaces calls by exactly 60/RPM seconds sits
 * right at the limit (10 per window at 10 RPM) and never trips it.
 * Successful answers report a small token usage, so the RPM limit — not the
 * TPM pacing — is the binding one.
 */
function mockTier(spec: TierSpec): MockTier {
  let t = 1_000;
  const sleeps: number[] = [];
  const acceptedAt: number[] = [];
  let groqRequests = 0;
  let geminiRequests = 0;
  let rejected = 0;
  let geminiOk = spec.geminiOk ?? 0;

  const hresp = (
    status: number,
    body: unknown,
    headers: Record<string, string> = {},
  ): HttpResponseLike => ({ status, headers: new Headers(headers), json: async () => body });

  const daily429 = (): HttpResponseLike =>
    hresp(
      429,
      {
        error: {
          message:
            "Rate limit reached for model `openai/gpt-oss-120b` on requests per day (RPD): " +
            "Limit 100, Used 100, Requested 1. Please try again in 1h2m3s.",
          type: "requests",
          code: "rate_limit_exceeded",
        },
      },
      { "retry-after": "3723" },
    );

  const groq: FetchLike = async () => {
    groqRequests += 1;
    if (spec.dailyLimitAfter !== undefined && acceptedAt.length >= spec.dailyLimitAfter) {
      rejected += 1;
      return daily429();
    }
    const recent = acceptedAt.filter((ts) => ts > t - WINDOW_MS);
    if (recent.length >= spec.rpm) {
      rejected += 1;
      // When one more slot frees: the (length − rpm + 1)-th oldest entry ages out.
      const waitSec = Math.max(
        1,
        Math.ceil(((recent[recent.length - spec.rpm] ?? t) + WINDOW_MS - t) / 1000),
      );
      return hresp(
        429,
        {
          error: {
            message:
              `Rate limit reached for model \`openai/gpt-oss-120b\` on requests per minute (RPM): ` +
              `Limit ${spec.rpm}, Used ${spec.rpm}, Requested 1. Please try again in ${waitSec}s.`,
            type: "requests",
            code: "rate_limit_exceeded",
          },
        },
        { "retry-after": String(waitSec) },
      );
    }
    acceptedAt.push(t);
    return hresp(200, {
      choices: [{ message: { content: GROQ_CLS } }],
      usage: { total_tokens: 120 },
    });
  };
  const gemini: FetchLike = async () => {
    geminiRequests += 1;
    if (geminiOk > 0) {
      geminiOk -= 1;
      return hresp(200, { candidates: [{ content: { parts: [{ text: GEMINI_CLS }] } }] });
    }
    rejected += 1;
    return hresp(429, GEMINI_DAILY_429);
  };
  const fetchImpl: FetchLike = async (url, init) => {
    if (url.startsWith(GROQ_ORIGIN)) return groq(url, init);
    if (url.startsWith(GEMINI_ORIGIN)) return gemini(url, init);
    throw new Error(`unexpected request to ${url}`);
  };
  return {
    fetchImpl,
    now: () => t,
    sleep: async (ms) => {
      sleeps.push(ms);
      t += ms;
    },
    sleeps,
    acceptedAt,
    groqRequests: () => groqRequests,
    geminiRequests: () => geminiRequests,
    rejected: () => rejected,
  };
}

function mkEnv(overrides: Partial<Env> = {}): Env {
  return {
    githubToken: null,
    s2ApiKey: null,
    openalexEmail: null,
    slackWebhookUrl: null,
    geminiApiKey: null,
    claudeApiKey: null,
    groqApiKey: null,
    groqModel: null,
    geminiModel: null,
    smtp: { server: null, port: 587, user: null, password: null, to: null, useTls: true },
    ...overrides,
  };
}

/** `buildProvider()` exactly as the theme CLI calls it (`theme/cli.ts`), with the env a workflow step sets. */
function build(tier: MockTier, env: Record<string, string>, withGemini = false): LLMProvider {
  return buildProvider(
    {
      env: mkEnv({
        groqApiKey: "gsk_test_only",
        geminiApiKey: withGemini ? "gemini_test_only" : null,
      }),
      ambientEnv: env,
      fetchImpl: tier.fetchImpl,
      now: tier.now,
      sleep: tier.sleep,
      logger: { warn: () => {} },
    },
    { fallback: true, contextModelRouting: true },
  ).provider;
}

const PARENT = {
  title: "Learning to Sketch Optical Flow Fields",
  year: 2019,
  authors: ["A. One"],
  abstract: "We learn to sketch optical flow fields with a convolutional network.",
};
const CHILD = {
  title: "Sketch-Guided Optical Flow Refinement",
  year: 2022,
  authors: ["B. Two"],
  abstract: "We refine optical flow with learned sketches and report gains on Sintel.",
};
/** Ambiguous to the S2 intent map (so `--llm-strict ambiguous` asks the LLM), with a 3-year-gap heuristic. */
const RECORD: Record<string, unknown> = { _intents: ["background"], _is_influential: true };

/** Classify `pairs` of the same papers one after another through `deriveRelation`, the theme builder's seam. */
async function classifyPairs(
  provider: LLMProvider,
  pairs: number,
): Promise<Array<DerivedEdge | null>> {
  const out: Array<DerivedEdge | null> = [];
  for (let i = 0; i < pairs; i++) {
    out.push(
      await deriveRelation(RECORD, {
        parent: PARENT,
        child: CHILD,
        classifyRelation: (a, b) => provider.classifyRelation(a, b),
        strictMode: "ambiguous",
      }),
    );
  }
  return out;
}

const provenances = (edges: ReadonlyArray<DerivedEdge | null>): Array<string | undefined> =>
  edges.map((e) => e?.provenance);

/** The most requests inside any rolling 60 s window of these start times. */
function maxPerWindow(stamps: ReadonlyArray<number>): number {
  let max = 0;
  for (const t of stamps) {
    max = Math.max(max, stamps.filter((ts) => ts > t - WINDOW_MS && ts <= t).length);
  }
  return max;
}

describe("#720: PAPERPILOT_GROQ_RPM as the workflow passes it", () => {
  it("an unset variable (empty string) keeps the default: the default model at 10 RPM", async () => {
    const tier = mockTier({ rpm: 10_000 });
    const provider = build(tier, { PAPERPILOT_GROQ_RPM: "" });
    expect(provider.model).toBe("openai/gpt-oss-120b");
    expect(provider).toBeInstanceOf(GroqProvider);
    expect((provider as GroqProvider).usageSummary()).toContain("model=openai/gpt-oss-120b");
    expect(provenances(await classifyPairs(provider, 3))).toEqual(["llm", "llm", "llm"]);
    expect(tier.sleeps).toEqual([6000, 6000]);
  });

  it("the default itself fits the Free Plan (#750): 0 × 429 against the 10 RPM mock, no variable set", async () => {
    const calls = 25;
    const tier = mockTier({ rpm: 10 });
    const provider = build(tier, { PAPERPILOT_GROQ_RPM: "" });
    expect(provider).toBeInstanceOf(GroqProvider);
    const edges = await classifyPairs(provider, calls);
    expect(edges).toHaveLength(calls);
    expect(provenances(edges).every((p) => p === "llm")).toBe(true);
    expect(tier.rejected()).toBe(0);
    expect(tier.groqRequests()).toBe(calls);
    expect(maxPerWindow(tier.acceptedAt)).toBe(10);
    expect(tier.sleeps).toEqual(Array(calls - 1).fill(6000));
    const st = (provider as GroqProvider).usageStats();
    expect(st.rateLimited).toBe(0);
    expect(st.failed).toBe(0);
    expect(st.latched).toBe(false);
  });

  it("PAPERPILOT_GROQ_RPM=10 never trips a 10 RPM tier: 0 × 429 over 25 calls", async () => {
    const calls = 25;
    const tier = mockTier({ rpm: 10 });
    const provider = build(tier, { PAPERPILOT_GROQ_RPM: "10" });
    expect(provider).toBeInstanceOf(GroqProvider);
    const edges = await classifyPairs(provider, calls);
    expect(edges).toHaveLength(calls);
    expect(provenances(edges).every((p) => p === "llm")).toBe(true);
    // One request per call: nothing was retried, nothing was refused.
    expect(tier.rejected()).toBe(0);
    expect(tier.groqRequests()).toBe(calls);
    expect(maxPerWindow(tier.acceptedAt)).toBe(10);
    expect(tier.sleeps).toEqual(Array(calls - 1).fill(6000));
    const st = (provider as GroqProvider).usageStats();
    expect(st.rateLimited).toBe(0);
    expect(st.failed).toBe(0);
    expect(st.latched).toBe(false);
  });

  it("a 20 RPM override does trip the same 10 RPM mock — the checks above can tell it apart", async () => {
    // Before #750 this was the default (20 RPM); the override keeps the
    // mock honest now that the default is 10 RPM.
    const calls = 25;
    const tier = mockTier({ rpm: 10 });
    const provider = build(tier, { PAPERPILOT_GROQ_RPM: "20" });
    const edges = await classifyPairs(provider, calls);
    expect(tier.rejected()).toBeGreaterThan(0);
    // Every 429 was a transient one that `requestWithRetry` waited out.
    expect(tier.groqRequests()).toBeGreaterThan(calls);
    expect(provenances(edges).every((p) => p === "llm")).toBe(true);
    expect(maxPerWindow(tier.acceptedAt)).toBe(10);
    const st = (provider as GroqProvider).usageStats();
    expect(st.rateLimited).toBe(tier.rejected());
    expect(st.finalRateLimited).toBe(0);
    expect(st.failed).toBe(0);
    expect(st.latched).toBe(false);
  });
});

describe("#720: a daily-limit 429 stops the calls and drops the build to the heuristic", () => {
  it("Groq only: the latch makes no further request and no pacing sleep; pairs keep their heuristic edge", async () => {
    const tier = mockTier({ rpm: 1_000, dailyLimitAfter: 3 });
    const provider = build(tier, { PAPERPILOT_GROQ_RPM: "10" });
    expect(provider).toBeInstanceOf(GroqProvider);
    const groq = provider as GroqProvider;

    expect(provenances(await classifyPairs(provider, 3))).toEqual(["llm", "llm", "llm"]);
    expect(groq.isExhausted()).toBe(false);

    // 4th call: the RPD 429 latches the breaker; this pair itself falls back.
    const latched = await classifyPairs(provider, 1);
    expect(provenances(latched)).toEqual(["year_cite"]);
    expect(groq.isExhausted()).toBe(true);
    expect(groq.usageStats().dailyLimitHit).toBe(true);
    expect(groq.usageStats().latchReason).toMatch(/daily rate limit exhausted/);
    expect(tier.rejected()).toBe(1);
    // requestWithRetry did not retry the daily 429.
    expect(tier.groqRequests()).toBe(4);

    const requestsAtLatch = tier.groqRequests();
    const sleepsAtLatch = tier.sleeps.length;
    const after = await classifyPairs(provider, 12);
    // The heuristic edge is paper-specific (never a template, never an LLM edge).
    for (const edge of after) {
      expect(edge?.provenance).toBe("year_cite");
      expect(edge?.relation).toBe("successor");
      expect(edge?.rationale).toContain("Sketch-Guided Optical Flow Refinement");
      expect(edge?.rationale).toContain("Learning to Sketch Optical Flow Fields");
    }
    expect(tier.groqRequests()).toBe(requestsAtLatch);
    expect(tier.sleeps).toHaveLength(sleepsAtLatch);
    expect(groq.usageStats().failed).toBe(1);
    expect(groq.usageStats().finalRateLimited).toBe(1);
  });

  it("Groq then Gemini: a latched Groq hands the pairs over, and the heuristic takes over once Gemini's day is spent", async () => {
    const tier = mockTier({ rpm: 1_000, dailyLimitAfter: 2, geminiOk: 3 });
    const provider = build(tier, { PAPERPILOT_GROQ_RPM: "10" }, true);
    expect(provider).toBeInstanceOf(FallbackProvider);
    const chain = provider as FallbackProvider;

    const edges = await classifyPairs(provider, 9);
    // 2 from Groq, then Groq's RPD 429; 3 from Gemini, then Gemini's day; 3 heuristic.
    expect(provenances(edges)).toEqual([
      "llm",
      "llm",
      "llm",
      "llm",
      "llm",
      "year_cite",
      "year_cite",
      "year_cite",
      "year_cite",
    ]);
    expect(tier.groqRequests()).toBe(3);
    expect(tier.geminiRequests()).toBe(4);
    expect(chain.isExhausted()).toBe(true);
    expect(usageOf(chain).map((u) => [u.provider, u.stats?.dailyLimitHit])).toEqual([
      ["groq", true],
      ["gemini", true],
    ]);

    // Nothing reaches either API from here on, and nothing is waited for.
    const sleepsAtLatch = tier.sleeps.length;
    const more = await classifyPairs(provider, 5);
    expect(provenances(more)).toEqual(Array(5).fill("year_cite"));
    expect(tier.groqRequests()).toBe(3);
    expect(tier.geminiRequests()).toBe(4);
    expect(tier.sleeps).toHaveLength(sleepsAtLatch);
  });
});
