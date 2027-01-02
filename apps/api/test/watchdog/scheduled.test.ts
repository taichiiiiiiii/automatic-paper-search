// R1-6: unit tests for the Worker cron watchdog (src/watchdog/*) with a
// mocked fetch. No network, no real KV.

import { describe, expect, it } from "vitest";
import type { Env } from "../../src/types.js";
import {
  checkPublishedThemes,
  checkWorkflows,
  countPublishedThemes,
  isRepoCheckRunUrl,
  parseTokenExpiration,
  patExpiryProblems,
} from "../../src/watchdog/checks.js";
import {
  ALERT_WORKFLOW_FILE,
  buildSummary,
  CONFERENCE_WATCH_WORKFLOW_FILE,
  decideAlert,
  EMPTY_STATE,
  KV_KEY_WATCHDOG_STATE,
  parseState,
  REGEN_RETRY_WORKFLOW_FILE,
  REMINDER_INTERVAL_MS,
  runScheduled,
  THEME_FEEDS_DAYS,
  THEME_FEEDS_WORKFLOW_FILE,
  type WatchdogKv,
} from "../../src/watchdog/scheduled.js";
import { lagResponse } from "./fakeProductionLag.js";

const SITE = "https://site.test";
const PAT = "github_pat_SECRET123";
// 2026-10-12 is a Monday; 2026-10-13 a Tuesday.
const MONDAY = Date.parse("2026-10-12T00:30:00Z");
const TUESDAY = Date.parse("2026-10-13T00:30:00Z");

function memKv(init: Record<string, string> = {}): WatchdogKv & { store: Record<string, string> } {
  const store = { ...init };
  return {
    store,
    async get(key) {
      return key in store ? store[key]! : null;
    },
    async put(key, value) {
      store[key] = value;
    },
  };
}

const healthyQuota = {
  idFromName: (name: string) => ({ name }),
  get: () => ({ fetch: async () => Response.json({ request_id: null }) }),
} as unknown as DurableObjectNamespace;

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    GH_OWNER: "o",
    GH_REPO: "r",
    GH_WORKFLOW_FILE: "theme-on-demand.yml",
    GH_REF: "develop",
    DISPATCH_MODE: "live",
    GH_DISPATCH_PAT: PAT,
    CONFIG_KV: { get: async (k: string) => (k === "accepting" ? "true" : null) },
    // #546: a healthy quota Durable Object (the probe is covered in quota-do.test.ts).
    QUOTA: healthyQuota,
    ...overrides,
  };
}

function quality(themes: number) {
  const rows = [
    { kind: "conference", availability: "ready", publication_tier: "blocked" },
    { kind: "theme", availability: "ready", publication_tier: "blocked" },
  ];
  for (let i = 0; i < themes; i++) {
    rows.push({
      kind: "theme",
      availability: "ready",
      publication_tier: i % 2 ? "audited" : "unaudited",
    });
  }
  return { schema_version: "lineage-quality-v1", collections: rows };
}

interface Call {
  url: string;
  init?: RequestInit;
}

interface Scenario {
  pageStatus?: Record<string, number>;
  themes?: number;
  runs?: Record<
    string,
    | {
        status: string;
        conclusion: string | null;
        id: number;
        display_title?: string;
        updated_at?: string;
        run_started_at?: string;
      }
    | Array<{
        status: string;
        conclusion: string | null;
        id: number;
        display_title?: string;
        updated_at?: string;
        run_started_at?: string;
      }>
    | 404
  >;
  /** #704: run id → jobs of that run (or an HTTP status to force a failure). */
  jobs?: Record<
    string,
    Array<{ name: string; conclusion: string | null; check_run_url?: string }> | number
  >;
  /** #704: check-run id → annotations (or an HTTP status to force a failure). */
  annotations?: Record<string, Array<{ message: string }> | number>;
  ghStatus?: number;
  expiration?: string | null;
  pending?: unknown;
  dispatchStatus?: number;
}

function mockFetch(s: Scenario = {}) {
  const calls: Call[] = [];
  const fn = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    calls.push({ url, init });
    if (url.endsWith("/dispatches")) {
      return new Response(
        s.dispatchStatus === undefined || s.dispatchStatus === 204 ? null : `bad ${PAT}`,
        {
          status: s.dispatchStatus ?? 204,
        },
      );
    }
    if (url.startsWith("https://api.github.com/")) {
      const headers: Record<string, string> = { "content-type": "application/json" };
      const exp = s.expiration === undefined ? "2027-01-07 00:00:00 UTC" : s.expiration;
      if (exp) headers["github-authentication-token-expiration"] = exp;
      if (s.ghStatus) return new Response("{}", { status: s.ghStatus, headers });
      // #925: the production-lag check's endpoints (healthy: production = tip).
      const lag = lagResponse(url);
      if (lag) return lag;
      // #704: the follow-up failure report reads a failed marked run's jobs
      // and their check-run annotations (the exit-6 refusal signature).
      const jobsM = url.match(/\/actions\/runs\/(\d+)\/jobs/);
      if (jobsM) {
        const j = s.jobs?.[jobsM[1]!];
        if (typeof j === "number") return new Response("{}", { status: j, headers });
        return new Response(JSON.stringify({ jobs: j ?? [] }), { status: 200, headers });
      }
      const annM = url.match(/\/check-runs\/(\d+)\/annotations/);
      if (annM) {
        const a = s.annotations?.[annM[1]!];
        if (typeof a === "number") return new Response("{}", { status: a, headers });
        return new Response(JSON.stringify(a ?? []), { status: 200, headers });
      }
      const wf = url.match(/workflows\/([^/]+)\/runs/)?.[1] ?? "";
      const run = s.runs?.[wf];
      if (run === 404) return new Response("{}", { status: 404, headers });
      const list = Array.isArray(run)
        ? run
        : run
          ? [run]
          : [{ id: 1, status: "completed", conclusion: "success" }];
      const runs = list.map((r) => ({
        ...r,
        html_url: `https://github.com/o/r/actions/runs/${r.id}`,
        created_at: "2026-10-11T00:00:00Z",
      }));
      return new Response(JSON.stringify({ workflow_runs: runs }), { status: 200, headers });
    }
    if (url.startsWith("https://raw.githubusercontent.com/")) {
      return s.pending === undefined
        ? new Response("404", { status: 404 })
        : new Response(JSON.stringify(s.pending), { status: 200 });
    }
    if (url === `${SITE}/lineage-quality-v1.json`) {
      return new Response(JSON.stringify(quality(s.themes ?? 4)), { status: 200 });
    }
    const status = s.pageStatus?.[url] ?? 200;
    return new Response("ok", { status });
  };
  return { fn, calls };
}

/** Every workflow_dispatch the run made, in order. */
function allDispatches(calls: Call[]) {
  return calls
    .filter((c) => c.url.endsWith("/dispatches"))
    .map((c) => ({
      workflow: c.url.match(/workflows\/([^/]+)\/dispatches/)?.[1],
      body: JSON.parse(String(c.init?.body)) as { ref: string; inputs: Record<string, string> },
      auth: (c.init?.headers as Record<string, string> | undefined)?.authorization,
    }));
}

/**
 * #711: every live run also dispatches regen-retry.yml (the daily clock).
 * The alert / weekly-scheduler tests below count the OTHER dispatches, so
 * this view leaves the daily one out; the regen-retry cases use
 * {@link allDispatches} and pin it explicitly.
 */
function dispatches(calls: Call[]) {
  return allDispatches(calls).filter((d) => d.workflow !== REGEN_RETRY_WORKFLOW_FILE);
}

async function run(
  s: Scenario,
  opts: { kv?: ReturnType<typeof memKv>; at?: number; env?: Partial<Env> } = {},
) {
  const kv = opts.kv ?? memKv();
  const f = mockFetch(s);
  const logs: string[] = [];
  const at = opts.at ?? TUESDAY;
  const result = await runScheduled(makeEnv(opts.env), at, {
    fetch: f.fn,
    kv,
    siteOrigin: SITE,
    now: () => new Date(at),
    log: (m) => logs.push(m),
  });
  return { result, calls: f.calls, kv, logs };
}

// #705: a recent failed arxiv-rebuild follow-up (run 900, exit 4 — not the
// expected exit-6 refusal) behind a healthy visitor run (800): exactly the
// low-priority followup:theme-on-demand.yml:900 problem.
function followupFail(updatedAt = "2026-10-12T23:00:00Z"): Scenario {
  return {
    runs: {
      "theme-on-demand.yml": [
        {
          id: 900,
          status: "completed",
          conclusion: "failure",
          display_title: "theme-on-demand: Some Field / arxiv-rebuild-800",
          updated_at: updatedAt,
        },
        {
          id: 800,
          status: "completed",
          conclusion: "success",
          display_title: "theme-on-demand: Some Field / theme-00000000-0000-4000-8000-000000000000",
        },
      ],
    },
    jobs: {
      "900": [
        {
          name: "generate",
          conclusion: "failure",
          check_run_url: "https://api.github.com/repos/o/r/check-runs/555",
        },
      ],
    },
    annotations: { "555": [{ message: "Process completed with exit code 4." }] },
  };
}

describe("parseTokenExpiration", () => {
  it("parses the UTC and numeric-offset forms GitHub sends", () => {
    expect(parseTokenExpiration("2027-01-07 00:00:00 UTC")?.toISOString()).toBe(
      "2027-01-07T00:00:00.000Z",
    );
    expect(parseTokenExpiration("2027-01-07 09:00:00 +0900")?.toISOString()).toBe(
      "2027-01-07T00:00:00.000Z",
    );
  });
  it("returns null for absent or garbage values", () => {
    expect(parseTokenExpiration(null)).toBeNull();
    expect(parseTokenExpiration("soon")).toBeNull();
  });
});

describe("patExpiryProblems", () => {
  const exp = new Date("2027-01-07T00:00:00Z");
  it("is quiet 14+ days before expiry", () => {
    expect(patExpiryProblems(exp, new Date("2026-12-24T00:00:00Z"))).toEqual([]);
  });
  it("warns inside 14 days and escalates (new key) inside 3 days", () => {
    const warn = patExpiryProblems(exp, new Date("2026-12-25T00:00:00Z"));
    expect(warn).toHaveLength(1);
    expect(warn[0]!.key).toBe("pat:expiry:2027-01-07:warn");
    expect(warn[0]!.message).toContain("あと 13 日");
    const urgent = patExpiryProblems(exp, new Date("2027-01-05T00:00:00Z"));
    expect(urgent[0]!.key).toBe("pat:expiry:2027-01-07:urgent");
  });
  it("is quiet for a non-expiring token (no header)", () => {
    expect(patExpiryProblems(null, new Date())).toEqual([]);
  });
});

describe("countPublishedThemes / checkPublishedThemes", () => {
  it("counts only ready themes with a public tier", () => {
    expect(countPublishedThemes(quality(3))).toBe(3);
    expect(() => countPublishedThemes({})).toThrow();
  });
  it("flags 0 themes and a drop against the stored baseline", async () => {
    const zero = await checkPublishedThemes(mockFetch({ themes: 0 }).fn, SITE, null);
    expect(zero.problems.map((p) => p.key)).toEqual(["themes:none"]);
    const drop = await checkPublishedThemes(mockFetch({ themes: 3 }).fn, SITE, 4);
    expect(drop.problems.map((p) => p.key)).toEqual(["themes:drop:4->3"]);
    expect(drop.count).toBe(3);
    const same = await checkPublishedThemes(mockFetch({ themes: 5 }).fn, SITE, 4);
    expect(same.problems).toEqual([]);
  });
});

describe("checkWorkflows", () => {
  const env = makeEnv();
  it("reports a failed latest develop run with its run id in the key", async () => {
    const { fn, calls } = mockFetch({
      runs: { "tests.yml": { status: "completed", conclusion: "failure", id: 77 } },
    });
    const r = await checkWorkflows(fn, env, ["tests.yml", "pages.yml"]);
    expect(r.problems.map((p) => p.key)).toEqual(["workflow:tests.yml:77"]);
    expect(calls[0]!.url).toContain("branch=develop");
    expect((calls[0]!.init?.headers as Record<string, string> | undefined)?.authorization).toBe(
      `Bearer ${PAT}`,
    );
    expect(r.patExpiresAt?.toISOString()).toBe("2027-01-07T00:00:00.000Z");
  });
  it("ignores in-progress runs, skipped runs and workflows not on the ref (404)", async () => {
    const { fn } = mockFetch({
      runs: {
        "a.yml": { status: "in_progress", conclusion: null, id: 1 },
        "b.yml": { status: "completed", conclusion: "skipped", id: 2 },
        "c.yml": 404,
      },
    });
    expect((await checkWorkflows(fn, env, ["a.yml", "b.yml", "c.yml"])).problems).toEqual([]);
  });
  it("reports an invalid/expired PAT once, not per workflow", async () => {
    const { fn } = mockFetch({ ghStatus: 401 });
    const r = await checkWorkflows(fn, env, ["a.yml", "b.yml"]);
    expect(r.problems.map((p) => p.key)).toEqual(["github:auth:401"]);
  });

  // #702 (D6a): the truncated-capped-run follow-up is dispatched with
  // request_id `arxiv-rebuild-<run id>` (run name `… / arxiv-rebuild-<id>`).
  // Its failure is a background-rebuild problem, not a broken visitor flow,
  // so the watchdog looks past marked runs for the latest visitor run.
  it("#702: skips a marked arxiv-rebuild follow-up when picking the latest theme-on-demand run", async () => {
    const { fn, calls } = mockFetch({
      runs: {
        "theme-on-demand.yml": [
          {
            id: 900,
            status: "completed",
            conclusion: "failure",
            display_title: "theme-on-demand: Some Field / arxiv-rebuild-800",
          },
          {
            id: 800,
            status: "completed",
            conclusion: "success",
            display_title:
              "theme-on-demand: Some Field / theme-00000000-0000-4000-8000-000000000000",
          },
        ],
      },
    });
    const r = await checkWorkflows(fn, env, ["theme-on-demand.yml"]);
    expect(r.problems).toEqual([]);
    // A window wider than 1 is needed to look past the marked follow-up.
    expect(calls[0]!.url).toContain("per_page=10");
  });

  it("#702: a failed visitor run behind a marked follow-up still alerts (on the visitor run)", async () => {
    const { fn } = mockFetch({
      runs: {
        "theme-on-demand.yml": [
          {
            id: 900,
            status: "completed",
            conclusion: "failure",
            display_title: "theme-on-demand: Some Field / arxiv-rebuild-800",
          },
          {
            id: 800,
            status: "completed",
            conclusion: "failure",
            display_title:
              "theme-on-demand: Some Field / theme-00000000-0000-4000-8000-000000000000",
          },
        ],
      },
    });
    const r = await checkWorkflows(fn, env, ["theme-on-demand.yml"]);
    expect(r.problems.map((p) => p.key)).toEqual(["workflow:theme-on-demand.yml:800"]);
  });

  it("#702: an unmarked failed latest run still alerts; other workflows keep per_page=1", async () => {
    const { fn, calls } = mockFetch({
      runs: {
        "theme-on-demand.yml": {
          id: 77,
          status: "completed",
          conclusion: "failure",
          display_title: "theme-on-demand: Some Field / theme-00000000-0000-4000-8000-000000000000",
        },
        "tests.yml": { id: 1, status: "completed", conclusion: "success" },
      },
    });
    const r = await checkWorkflows(fn, env, ["theme-on-demand.yml", "tests.yml"]);
    expect(r.problems.map((p) => p.key)).toEqual(["workflow:theme-on-demand.yml:77"]);
    expect(calls[1]!.url).toContain("per_page=1&");
  });

  it("#702: a run without display_title is never treated as a marked follow-up", async () => {
    const { fn } = mockFetch({
      runs: {
        "theme-on-demand.yml": { id: 5, status: "completed", conclusion: "failure" },
      },
    });
    const r = await checkWorkflows(fn, env, ["theme-on-demand.yml"]);
    expect(r.problems.map((p) => p.key)).toEqual(["workflow:theme-on-demand.yml:5"]);
  });
});

// #704: follow-up runs (arxiv-rebuild / expand) are skipped in the
// latest-visitor-run selection, and a marked run that FAILED in the last
// 24 h for a cause other than the expected publish-guard refusal (exit 6)
// is reported as a separate low-priority problem in the same watchdog
// issue/email channel (marked 低優先). The exit code is not in the runs
// API: the refusal is detected through the generate job's check-run
// annotations (the CLI's `::error::` line, or the runner's exit-code-6
// annotation as a second signal — #705).
describe("#704: follow-up selection and separate failure report", () => {
  const env = makeEnv();
  const NOW = new Date(TUESDAY);
  const RECENT = "2026-10-12T23:00:00Z"; // 1.5 h before NOW
  const OLD = "2026-10-11T00:00:00Z"; // > 24 h before NOW
  const visitorOk = {
    id: 800,
    status: "completed",
    conclusion: "success",
    display_title: "theme-on-demand: Some Field / theme-00000000-0000-4000-8000-000000000000",
  };
  const marked = (id: number, marker: string, conclusion: string, updatedAt: string) => ({
    id,
    status: "completed",
    conclusion,
    display_title: `theme-on-demand: Some Field / ${marker}-${id - 100}`,
    updated_at: updatedAt,
  });
  const generateJob = (conclusion: string, checkRunId = 555) => ({
    name: "generate",
    conclusion,
    check_run_url: `https://api.github.com/repos/o/r/check-runs/${checkRunId}`,
  });
  const REFUSAL =
    'theme "Some Field": refusing to replace the published unaudited theme with a build the publication gate would block (theme_min_lineage_edges)';
  const EXIT4 = [{ message: "Process completed with exit code 4." }];

  it("skips a marked expand follow-up when picking the latest theme-on-demand run", async () => {
    const { fn, calls } = mockFetch({
      runs: { "theme-on-demand.yml": [marked(900, "expand", "failure", OLD), visitorOk] },
    });
    const r = await checkWorkflows(fn, env, ["theme-on-demand.yml"], NOW);
    expect(r.problems).toEqual([]);
    expect(calls[0]!.url).toContain("per_page=10");
  });

  it("reports an arxiv-rebuild follow-up failed in the last 24h as a separate low-priority problem", async () => {
    const { fn } = mockFetch({
      runs: { "theme-on-demand.yml": [marked(900, "arxiv-rebuild", "failure", RECENT), visitorOk] },
      jobs: { "900": [generateJob("failure")] },
      annotations: { "555": EXIT4 },
    });
    const r = await checkWorkflows(fn, env, ["theme-on-demand.yml"], NOW);
    expect(r.problems.map((p) => p.key)).toEqual(["followup:theme-on-demand.yml:900"]);
    const msg = r.problems[0]!.message;
    expect(msg).toContain("低優先");
    expect(msg).toContain("追従");
    expect(msg).toContain("https://github.com/o/r/actions/runs/900");
    expect(msg).toContain("failure");
    expect(msg).toContain("generate");
    // Not the visitor-flow alert wording.
    expect(msg).not.toContain("最新の実行");
  });

  it("reports an expand-marked follow-up failure the same way", async () => {
    const { fn } = mockFetch({
      runs: { "theme-on-demand.yml": [marked(900, "expand", "failure", RECENT), visitorOk] },
      jobs: { "900": [generateJob("failure")] },
      annotations: { "555": EXIT4 },
    });
    const r = await checkWorkflows(fn, env, ["theme-on-demand.yml"], NOW);
    expect(r.problems.map((p) => p.key)).toEqual(["followup:theme-on-demand.yml:900"]);
    expect(r.problems[0]!.message).toContain("低優先");
  });

  it("does not report the expected publish-guard refusal (exit 6), but still reports other failures in the window", async () => {
    const { fn } = mockFetch({
      runs: {
        "theme-on-demand.yml": [
          marked(901, "arxiv-rebuild", "failure", RECENT),
          marked(900, "expand", "failure", RECENT),
          visitorOk,
        ],
      },
      jobs: { "901": [generateJob("failure", 556)], "900": [generateJob("failure", 555)] },
      annotations: { "556": [{ message: REFUSAL }], "555": EXIT4 },
    });
    const r = await checkWorkflows(fn, env, ["theme-on-demand.yml"], NOW);
    expect(r.problems.map((p) => p.key)).toEqual(["followup:theme-on-demand.yml:900"]);
  });

  it("does not report a follow-up failure older than 24h (and reads no jobs for it)", async () => {
    const { fn, calls } = mockFetch({
      runs: {
        "theme-on-demand.yml": [
          marked(901, "arxiv-rebuild", "failure", OLD),
          marked(900, "arxiv-rebuild", "failure", RECENT),
          visitorOk,
        ],
      },
      jobs: { "900": [generateJob("failure")] },
      annotations: { "555": EXIT4 },
    });
    const r = await checkWorkflows(fn, env, ["theme-on-demand.yml"], NOW);
    expect(r.problems.map((p) => p.key)).toEqual(["followup:theme-on-demand.yml:900"]);
    expect(calls.some((c) => c.url.includes("/runs/901/jobs"))).toBe(false);
  });

  it("reports the failure with an unknown cause when the jobs cannot be read", async () => {
    const { fn } = mockFetch({
      runs: { "theme-on-demand.yml": [marked(900, "arxiv-rebuild", "failure", RECENT), visitorOk] },
      jobs: { "900": 500 },
    });
    const r = await checkWorkflows(fn, env, ["theme-on-demand.yml"], NOW);
    expect(r.problems.map((p) => p.key)).toEqual(["followup:theme-on-demand.yml:900"]);
    expect(r.problems[0]!.message).toContain("原因未確認");
  });

  it("reports the failure with an unknown cause when the annotations cannot be read", async () => {
    const { fn } = mockFetch({
      runs: { "theme-on-demand.yml": [marked(900, "arxiv-rebuild", "failure", RECENT), visitorOk] },
      jobs: { "900": [generateJob("failure")] },
      annotations: { "555": 500 },
    });
    const r = await checkWorkflows(fn, env, ["theme-on-demand.yml"], NOW);
    expect(r.problems.map((p) => p.key)).toEqual(["followup:theme-on-demand.yml:900"]);
    expect(r.problems[0]!.message).toContain("原因未確認");
  });

  it("reports a failed non-generate job (post-publish full validation) — not an exit-6 refusal", async () => {
    const { fn } = mockFetch({
      runs: { "theme-on-demand.yml": [marked(900, "arxiv-rebuild", "failure", RECENT), visitorOk] },
      jobs: {
        "900": [
          { name: "generate", conclusion: "success" },
          {
            name: "post-publish-alert",
            conclusion: "failure",
            check_run_url: "https://api.github.com/repos/o/r/check-runs/557",
          },
        ],
      },
      annotations: { "557": [{ message: "公開後の全検査が失敗" }] },
    });
    const r = await checkWorkflows(fn, env, ["theme-on-demand.yml"], NOW);
    expect(r.problems.map((p) => p.key)).toEqual(["followup:theme-on-demand.yml:900"]);
    expect(r.problems[0]!.message).toContain("post-publish-alert");
  });

  it("reports when an expected refusal is accompanied by another failed job", async () => {
    const { fn } = mockFetch({
      runs: { "theme-on-demand.yml": [marked(900, "arxiv-rebuild", "failure", RECENT), visitorOk] },
      jobs: {
        "900": [
          generateJob("failure", 555),
          {
            name: "promote",
            conclusion: "failure",
            check_run_url: "https://api.github.com/repos/o/r/check-runs/558",
          },
        ],
      },
      annotations: {
        "555": [{ message: REFUSAL }],
        "558": [{ message: "Process completed with exit code 1." }],
      },
    });
    const r = await checkWorkflows(fn, env, ["theme-on-demand.yml"], NOW);
    expect(r.problems.map((p) => p.key)).toEqual(["followup:theme-on-demand.yml:900"]);
  });

  it("a cancelled/timed-out follow-up is reported (not an exit-6 refusal)", async () => {
    const { fn } = mockFetch({
      runs: { "theme-on-demand.yml": [marked(900, "expand", "cancelled", RECENT), visitorOk] },
      jobs: { "900": [generateJob("cancelled")] },
      annotations: { "555": [] },
    });
    const r = await checkWorkflows(fn, env, ["theme-on-demand.yml"], NOW);
    expect(r.problems.map((p) => p.key)).toEqual(["followup:theme-on-demand.yml:900"]);
    expect(r.problems[0]!.message).toContain("cancelled");
  });

  it("all 10 listed runs marked: no visitor-run alert; a recent failure is still reported separately", async () => {
    const runs = Array.from({ length: 10 }, (_, i) =>
      marked(910 - i, i % 2 ? "expand" : "arxiv-rebuild", i === 0 ? "failure" : "success", RECENT),
    );
    const { fn } = mockFetch({
      runs: { "theme-on-demand.yml": runs },
      jobs: { "910": [generateJob("failure", 560)] },
      annotations: { "560": EXIT4 },
    });
    const r = await checkWorkflows(fn, env, ["theme-on-demand.yml"], NOW);
    // The window cannot see past 10 marked runs: the visitor flow stays
    // silent (pinned), but the failed follow-up is reported separately.
    expect(r.problems.map((p) => p.key)).toEqual(["followup:theme-on-demand.yml:910"]);
    expect(r.problems.some((p) => p.key.startsWith("workflow:"))).toBe(false);
  });

  it("all 10 listed runs marked and successful: fully silent", async () => {
    const runs = Array.from({ length: 10 }, (_, i) =>
      marked(910 - i, i % 2 ? "expand" : "arxiv-rebuild", "success", RECENT),
    );
    const { fn } = mockFetch({ runs: { "theme-on-demand.yml": runs } });
    const r = await checkWorkflows(fn, env, ["theme-on-demand.yml"], NOW);
    expect(r.problems).toEqual([]);
  });

  // #705 review (defence in depth): the PAT is only ever sent to the
  // configured repo's check-runs API. A check_run_url pointing anywhere
  // else (another repo, another host) is treated as unreadable — never
  // fetched — and the failure is reported with an unknown cause.
  it("#705: a check_run_url in another repo is never fetched; the failure is reported as cause unknown", async () => {
    const { fn, calls } = mockFetch({
      runs: { "theme-on-demand.yml": [marked(900, "arxiv-rebuild", "failure", RECENT), visitorOk] },
      jobs: {
        "900": [
          {
            name: "generate",
            conclusion: "failure",
            check_run_url: "https://api.github.com/repos/other/repo/check-runs/555",
          },
        ],
      },
      // If this were (wrongly) fetched, the refusal would silence the report.
      annotations: { "555": [{ message: REFUSAL }] },
    });
    const r = await checkWorkflows(fn, env, ["theme-on-demand.yml"], NOW);
    expect(r.problems.map((p) => p.key)).toEqual(["followup:theme-on-demand.yml:900"]);
    expect(r.problems[0]!.message).toContain("原因未確認");
    expect(calls.some((c) => c.url.includes("repos/other/repo"))).toBe(false);
  });

  it("#705: a check_run_url on a foreign host is never fetched (the PAT never leaves for it)", async () => {
    const { fn, calls } = mockFetch({
      runs: { "theme-on-demand.yml": [marked(900, "expand", "failure", RECENT), visitorOk] },
      jobs: {
        "900": [
          {
            name: "generate",
            conclusion: "failure",
            check_run_url: "https://evil.example/repos/o/r/check-runs/555",
          },
        ],
      },
      annotations: { "555": [{ message: REFUSAL }] },
    });
    const r = await checkWorkflows(fn, env, ["theme-on-demand.yml"], NOW);
    expect(r.problems.map((p) => p.key)).toEqual(["followup:theme-on-demand.yml:900"]);
    expect(r.problems[0]!.message).toContain("原因未確認");
    expect(calls.some((c) => c.url.includes("evil.example"))).toBe(false);
    // Every authenticated call went to api.github.com only.
    for (const c of calls) {
      const auth = (c.init?.headers as Record<string, string> | undefined)?.authorization;
      if (auth) expect(c.url.startsWith("https://api.github.com/")).toBe(true);
    }
  });

  // #705 review: the runner's own exit-code annotation is accepted as a
  // second signal for the expected publish-guard refusal (exit 6 is
  // exclusively EXIT_REGRESSION_REFUSED in the theme CLI).
  it("#705: the runner annotation 'Process completed with exit code 6.' alone marks the expected refusal", async () => {
    const { fn } = mockFetch({
      runs: { "theme-on-demand.yml": [marked(900, "arxiv-rebuild", "failure", RECENT), visitorOk] },
      jobs: { "900": [generateJob("failure")] },
      annotations: { "555": [{ message: "Process completed with exit code 6." }] },
    });
    const r = await checkWorkflows(fn, env, ["theme-on-demand.yml"], NOW);
    expect(r.problems).toEqual([]);
  });

  it("#705: a runner exit-code annotation other than 6 is still reported", async () => {
    const { fn } = mockFetch({
      runs: { "theme-on-demand.yml": [marked(900, "arxiv-rebuild", "failure", RECENT), visitorOk] },
      jobs: { "900": [generateJob("failure")] },
      annotations: { "555": [{ message: "Process completed with exit code 5." }] },
    });
    const r = await checkWorkflows(fn, env, ["theme-on-demand.yml"], NOW);
    expect(r.problems.map((p) => p.key)).toEqual(["followup:theme-on-demand.yml:900"]);
  });

  // #905: a follow-up whose generate job stopped on a drift-side CPU was
  // re-dispatched by its cpu-retry job (which succeeded): expected, silent.
  const DRIFT_STOP = [
    {
      message:
        "cpu-drift-side (#905): AMD EPYC 7763 64-Core Processor runs the int8 kernel x64-maddubs, not x64-vnni; stopped before generating (attempt 1). The cpu-retry job re-dispatches this run on another runner.",
    },
    { message: "Process completed with exit code 1." },
  ];
  it("#905: a follow-up stopped on a drift-side CPU (re-dispatched) is not reported", async () => {
    const { fn } = mockFetch({
      runs: { "theme-on-demand.yml": [marked(900, "expand", "failure", RECENT), visitorOk] },
      jobs: { "900": [generateJob("failure"), { name: "cpu-retry", conclusion: "success" }] },
      annotations: { "555": DRIFT_STOP },
    });
    const r = await checkWorkflows(fn, env, ["theme-on-demand.yml"], NOW);
    expect(r.problems).toEqual([]);
  });

  it("#905: when the CPU retries ran out (cpu-retry failed) the follow-up is reported", async () => {
    const { fn } = mockFetch({
      runs: { "theme-on-demand.yml": [marked(900, "expand", "failure", RECENT), visitorOk] },
      jobs: { "900": [generateJob("failure"), { name: "cpu-retry", conclusion: "failure" }] },
      annotations: { "555": DRIFT_STOP },
    });
    const r = await checkWorkflows(fn, env, ["theme-on-demand.yml"], NOW);
    expect(r.problems.map((p) => p.key)).toEqual(["followup:theme-on-demand.yml:900"]);
    expect(r.problems[0]!.message).toContain("cpu-retry");
  });

  // #705 review: annotations are only read while the exit-6 hypothesis is
  // still possible (every failed job is a generate job). A failed
  // non-generate job makes the run reportable regardless, so no annotation
  // fetch is needed.
  it("#705: a failed non-generate job skips the annotations fetch entirely", async () => {
    const { fn, calls } = mockFetch({
      runs: { "theme-on-demand.yml": [marked(900, "arxiv-rebuild", "failure", RECENT), visitorOk] },
      jobs: {
        "900": [
          generateJob("failure", 555),
          {
            name: "promote",
            conclusion: "failure",
            check_run_url: "https://api.github.com/repos/o/r/check-runs/558",
          },
        ],
      },
      annotations: { "555": [{ message: REFUSAL }], "558": [{ message: "boom" }] },
    });
    const r = await checkWorkflows(fn, env, ["theme-on-demand.yml"], NOW);
    expect(r.problems.map((p) => p.key)).toEqual(["followup:theme-on-demand.yml:900"]);
    expect(calls.some((c) => c.url.includes("/annotations"))).toBe(false);
  });
});

describe("decideAlert", () => {
  const p = [{ key: "a", message: "A" }];
  const now = new Date(TUESDAY);
  it("does nothing when healthy and nothing is open", () => {
    expect(decideAlert([], EMPTY_STATE, now)).toEqual({ action: "none" });
  });
  it("alerts on a new problem set, stays quiet on the same set, reminds after 7 days", () => {
    expect(decideAlert(p, EMPTY_STATE, now)).toEqual({
      action: "problem",
      reason: "new",
      notify: p,
    });
    const recent = {
      ...EMPTY_STATE,
      alerted_fingerprint: "a",
      alerted_at: new Date(TUESDAY - 86_400_000).toISOString(),
    };
    expect(decideAlert(p, recent, now)).toEqual({ action: "none" });
    const old = { ...recent, alerted_at: new Date(TUESDAY - REMINDER_INTERVAL_MS).toISOString() };
    expect(decideAlert(p, old, now)).toEqual({
      action: "problem",
      reason: "reminder",
      notify: p,
    });
  });
  it("resolves when healthy again after an alert", () => {
    expect(decideAlert([], { ...EMPTY_STATE, alerted_fingerprint: "a" }, now)).toEqual({
      action: "resolved",
    });
  });

  // #705 review: follow-up (followup:*) problems are ephemeral (24 h window)
  // and are excluded from the CORE resolved / fingerprint-change decision:
  // a new follow-up is notified once on its own, an unchanged one is silent.
  // #705 re-review (issue lifecycle): a follow-up-only alert OPENS the
  // watchdog issue while no core alert is open (alerted_fingerprint === "").
  // When every notified follow-up has aged out, decideAlert must return
  // "resolved" ONCE so alert.yml closes that issue — otherwise it stays open
  // forever. While a core alert is open, age-out stays silent.
  const fu = (id: number) => ({ key: `followup:theme-on-demand.yml:${id}`, message: `FU${id}` });
  it("a new follow-up alone alerts once, stays silent in the window, then ages out with a resolved-once close", () => {
    const f = [fu(900)];
    expect(decideAlert(f, EMPTY_STATE, now)).toEqual({
      action: "problem",
      reason: "new",
      notify: f,
    });
    const notified = { ...EMPTY_STATE, alerted_followups: "followup:theme-on-demand.yml:900" };
    expect(decideAlert(f, notified, now)).toEqual({ action: "none" });
    // Aged out, no core alert open: the follow-up-only alert opened the
    // issue, so close it once with "resolved".
    expect(decideAlert([], notified, now)).toEqual({ action: "resolved" });
    // runScheduled clears alerted_followups on the resolved dispatch; the
    // next tick is silent again (resolved exactly once, no churn).
    expect(decideAlert([], EMPTY_STATE, now)).toEqual({ action: "none" });
  });
  it("follow-up age-out is silent while any notified follow-up is still in the window", () => {
    const notified = {
      ...EMPTY_STATE,
      alerted_followups: "followup:theme-on-demand.yml:900\nfollowup:theme-on-demand.yml:901",
    };
    // 900 aged out, 901 still current (already notified) → the issue stays
    // open: no resolved, no re-send.
    expect(decideAlert([fu(901)], notified, now)).toEqual({ action: "none" });
    // Both aged out → resolved once.
    expect(decideAlert([], notified, now)).toEqual({ action: "resolved" });
  });
  it("a new follow-up alongside an unchanged visitor problem notifies only the follow-up", () => {
    const visitor = [{ key: "workflow:pages.yml:9", message: "V" }];
    const state = {
      ...EMPTY_STATE,
      alerted_fingerprint: "workflow:pages.yml:9",
      alerted_at: new Date(TUESDAY - 86_400_000).toISOString(),
    };
    expect(decideAlert([...visitor, fu(900)], state, now)).toEqual({
      action: "problem",
      reason: "new",
      notify: [fu(900)],
    });
  });
  it("follow-up age-out with a visitor problem open is silent (no re-send, no resolved)", () => {
    const visitor = [{ key: "workflow:pages.yml:9", message: "V" }];
    const state = {
      ...EMPTY_STATE,
      alerted_fingerprint: "workflow:pages.yml:9",
      alerted_followups: "followup:theme-on-demand.yml:900",
      alerted_at: new Date(TUESDAY - 86_400_000).toISOString(),
    };
    expect(decideAlert(visitor, state, now)).toEqual({ action: "none" });
  });
  it("a healed visitor problem resolves even if a follow-up is still open (follow-ups do not block resolved)", () => {
    const state = {
      ...EMPTY_STATE,
      alerted_fingerprint: "workflow:pages.yml:9",
      alerted_followups: "followup:theme-on-demand.yml:900",
    };
    expect(decideAlert([fu(900)], state, now)).toEqual({ action: "resolved" });
  });
});

describe("isRepoCheckRunUrl (#705 PAT defence in depth)", () => {
  const env = { GH_OWNER: "o", GH_REPO: "r" };
  it("accepts only the configured repo's check-runs API prefix", () => {
    expect(isRepoCheckRunUrl("https://api.github.com/repos/o/r/check-runs/555", env)).toBe(true);
    expect(isRepoCheckRunUrl("https://api.github.com/repos/other/r/check-runs/555", env)).toBe(
      false,
    );
    expect(isRepoCheckRunUrl("https://api.github.com/repos/o/other/check-runs/555", env)).toBe(
      false,
    );
    expect(isRepoCheckRunUrl("https://api.github.com/repos/o/r2/check-runs/555", env)).toBe(false);
    expect(isRepoCheckRunUrl("https://evil.example/repos/o/r/check-runs/555", env)).toBe(false);
    expect(isRepoCheckRunUrl("http://api.github.com/repos/o/r/check-runs/555", env)).toBe(false);
    expect(isRepoCheckRunUrl("https://api.github.com/repos/o/r/check-runs-evil/555", env)).toBe(
      false,
    );
    expect(isRepoCheckRunUrl("https://api.github.com/repos/o/r/actions/runs/1", env)).toBe(false);
  });
  // #705 re-review: the guard parses the URL and requires the EXACT shape
  // https://api.github.com/repos/<owner>/<repo>/check-runs/<digits> — no
  // query, fragment, userinfo, port, host suffix or path suffix. The caller
  // appends `/annotations?per_page=100` itself, so a URL that already carries
  // a suffix is not the shape GitHub sends.
  it("#705: the pathname must end at the numeric check-run id (no suffix, no trailing slash)", () => {
    expect(
      isRepoCheckRunUrl("https://api.github.com/repos/o/r/check-runs/555/annotations", env),
    ).toBe(false);
    expect(isRepoCheckRunUrl("https://api.github.com/repos/o/r/check-runs/555/", env)).toBe(false);
    expect(isRepoCheckRunUrl("https://api.github.com/repos/o/r/check-runs/555x", env)).toBe(false);
    expect(isRepoCheckRunUrl("https://api.github.com/repos/o/r/check-runs/abc", env)).toBe(false);
    expect(isRepoCheckRunUrl("https://api.github.com/repos/o/r/check-runs/", env)).toBe(false);
  });
  it("#705: query strings and fragments are rejected (even a bare ? or #)", () => {
    expect(
      isRepoCheckRunUrl("https://api.github.com/repos/o/r/check-runs/555?per_page=1", env),
    ).toBe(false);
    expect(isRepoCheckRunUrl("https://api.github.com/repos/o/r/check-runs/555?", env)).toBe(false);
    expect(isRepoCheckRunUrl("https://api.github.com/repos/o/r/check-runs/555#frag", env)).toBe(
      false,
    );
    expect(isRepoCheckRunUrl("https://api.github.com/repos/o/r/check-runs/555#", env)).toBe(false);
  });
  it("#705: userinfo is rejected (no credentials may ride in the authority)", () => {
    expect(
      isRepoCheckRunUrl("https://user:pass@api.github.com/repos/o/r/check-runs/555", env),
    ).toBe(false);
    expect(isRepoCheckRunUrl("https://***@evil.example/repos/o/r/check-runs/555", env)).toBe(false);
    expect(isRepoCheckRunUrl("https://***@api.github.com/repos/o/r/check-runs/555", env)).toBe(
      false,
    );
  });
  it("#705: the host must be exactly api.github.com (no suffix, subdomain or port)", () => {
    expect(
      isRepoCheckRunUrl("https://api.github.com.evil.example/repos/o/r/check-runs/555", env),
    ).toBe(false);
    expect(isRepoCheckRunUrl("https://evil.api.github.com/repos/o/r/check-runs/555", env)).toBe(
      false,
    );
    expect(isRepoCheckRunUrl("https://api.github.com:8443/repos/o/r/check-runs/555", env)).toBe(
      false,
    );
    expect(isRepoCheckRunUrl("not a url", env)).toBe(false);
  });
  it("#705: owner/repo are regex-escaped (a dot or plus is literal, not a wildcard)", () => {
    const special = { GH_OWNER: "o.o", GH_REPO: "r+r" };
    expect(isRepoCheckRunUrl("https://api.github.com/repos/o.o/r+r/check-runs/555", special)).toBe(
      true,
    );
    expect(isRepoCheckRunUrl("https://api.github.com/repos/oXo/r+r/check-runs/555", special)).toBe(
      false,
    );
    expect(isRepoCheckRunUrl("https://api.github.com/repos/o.o/rXr/check-runs/555", special)).toBe(
      false,
    );
  });
});

describe("parseState", () => {
  it("falls back to the empty state on missing or corrupt JSON", () => {
    expect(parseState(null)).toEqual(EMPTY_STATE);
    expect(parseState("{nope")).toEqual(EMPTY_STATE);
  });
  it("#705: defaults alerted_followups and migrates legacy followup keys out of alerted_fingerprint", () => {
    // State written by the pre-#705 code kept followup keys inside the
    // single fingerprint. They move to alerted_followups so the deploy
    // does not read them as an open core alert (a false "resolved").
    const legacy = JSON.stringify({
      alerted_fingerprint: "followup:theme-on-demand.yml:900\nworkflow:pages.yml:9",
      alerted_at: "2026-10-12T00:30:00Z",
    });
    const s = parseState(legacy);
    expect(s.alerted_fingerprint).toBe("workflow:pages.yml:9");
    expect(s.alerted_followups).toBe("followup:theme-on-demand.yml:900");
    expect(parseState(JSON.stringify({ alerted_fingerprint: "a" })).alerted_followups).toBe("");
  });
});

describe("runScheduled", () => {
  it("healthy Tuesday: only the daily regen-retry dispatch, baseline stored", async () => {
    const { result, calls, kv } = await run({});
    expect(result.problems).toEqual([]);
    expect(allDispatches(calls).map((d) => d.workflow)).toEqual([REGEN_RETRY_WORKFLOW_FILE]);
    expect(result.regenRetryDispatched).toBe(true);
    const state = JSON.parse(kv.store[KV_KEY_WATCHDOG_STATE]!);
    expect(state.published_themes).toBe(4);
    expect(state.alerted_fingerprint).toBe("");
    // checks the three site pages and the legacy redirect page
    for (const p of ["/", "/themes/", "/how-it-works/"]) {
      expect(calls.some((c) => c.url === `${SITE}${p}`)).toBe(true);
    }
  });

  it("dispatches conference-watch.yml and theme-feeds.yml on Mondays only", async () => {
    const mon = await run({}, { at: MONDAY });
    expect(allDispatches(mon.calls).map((d) => d.workflow)).toEqual([
      CONFERENCE_WATCH_WORKFLOW_FILE,
      THEME_FEEDS_WORKFLOW_FILE,
      REGEN_RETRY_WORKFLOW_FILE,
    ]);
    expect(dispatches(mon.calls)[0]!.body.ref).toBe("develop");
    expect(dispatches(mon.calls)[1]!.body.inputs).toEqual({ days: THEME_FEEDS_DAYS });
    expect(mon.result.conferenceWatchDispatched).toBe(true);
    expect(mon.result.themeFeedsDispatched).toBe(true);
  });

  it("a page failure dispatches alert.yml once with status=problem; the next run with the same problem is silent", async () => {
    const kv = memKv();
    const s: Scenario = { pageStatus: { [`${SITE}/themes/`]: 503 } };
    const first = await run(s, { kv });
    const d = dispatches(first.calls);
    expect(d).toHaveLength(1);
    expect(d[0]!.workflow).toBe(ALERT_WORKFLOW_FILE);
    expect(d[0]!.auth).toBe(`Bearer ${PAT}`);
    expect(d[0]!.body.ref).toBe("develop");
    expect(d[0]!.body.inputs.status).toBe("problem");
    expect(d[0]!.body.inputs.summary).toContain(`${SITE}/themes/ が 503`);
    expect(d[0]!.body.inputs.summary).not.toContain(PAT);

    const second = await run(s, { kv, at: TUESDAY + 86_400_000 });
    expect(dispatches(second.calls)).toEqual([]);

    const healed = await run({}, { kv, at: TUESDAY + 2 * 86_400_000 });
    const r = dispatches(healed.calls);
    expect(r).toHaveLength(1);
    expect(r[0]!.body.inputs.status).toBe("resolved");
    expect(JSON.parse(kv.store[KV_KEY_WATCHDOG_STATE]!).alerted_fingerprint).toBe("");
  });

  it("a changed problem set re-alerts and marks the new item", async () => {
    const kv = memKv();
    await run({ pageStatus: { [`${SITE}/`]: 500 } }, { kv });
    const next = await run(
      {
        pageStatus: { [`${SITE}/`]: 500 },
        runs: { "pages.yml": { status: "completed", conclusion: "failure", id: 9 } },
      },
      { kv, at: TUESDAY + 3_600_000 },
    );
    const summary = dispatches(next.calls)[0]!.body.inputs.summary;
    expect(summary).toContain("🆕 pages.yml");
    expect(summary).not.toContain(`🆕 ${SITE}/ が`);
  });

  it("alerts on the PAT expiring within 14 days", async () => {
    const at = Date.parse("2026-12-30T00:30:00Z"); // Wednesday, 8 days before 2027-01-07
    const { result, calls } = await run({}, { at });
    expect(result.problems.map((p) => p.key)).toEqual(["pat:expiry:2027-01-07:warn"]);
    expect(dispatches(calls)[0]!.body.inputs.summary).toContain(
      "wrangler secret put GH_DISPATCH_PAT",
    );
  });

  it("alerts on a published-theme drop against the KV baseline", async () => {
    const kv = memKv({
      [KV_KEY_WATCHDOG_STATE]: JSON.stringify({ ...EMPTY_STATE, published_themes: 6 }),
    });
    const { result } = await run({ themes: 4 }, { kv });
    expect(result.problems.map((p) => p.key)).toEqual(["themes:drop:6->4"]);
    expect(JSON.parse(kv.store[KV_KEY_WATCHDOG_STATE]!).published_themes).toBe(4);
  });

  it("reports /api/health problems from the in-process handler", async () => {
    const { result } = await run(
      {},
      { env: { GH_DISPATCH_PAT: PAT, CONFIG_KV: { get: async () => null } } },
    );
    expect(result.problems.map((p) => p.key)).toEqual(["health:accepting"]);
  });

  it("reports regen-pending themes stuck past the retry cap", async () => {
    const { result } = await run({
      pending: {
        themes: [
          { theme: "GNN", attempts: 5, reason: "llm_quota" },
          { theme: "OK", attempts: 1, reason: "llm_quota" },
        ],
      },
    });
    expect(result.problems.map((p) => p.key)).toEqual(["regen-pending:GNN"]);
  });

  it("keeps the alert pending (state not advanced) when the dispatch fails, and redacts the PAT in logs", async () => {
    const kv = memKv();
    const { result, logs } = await run(
      { pageStatus: { [`${SITE}/`]: 500 }, dispatchStatus: 403 },
      { kv },
    );
    expect(result.alertDispatched).toBe(false);
    expect(JSON.parse(kv.store[KV_KEY_WATCHDOG_STATE]!).alerted_fingerprint).toBe("");
    expect(logs.join("\n")).toContain("alert dispatch failed: 403");
    expect(logs.join("\n")).not.toContain(PAT);
  });

  it("a non-live (preview / dry-run) Worker checks but never dispatches", async () => {
    const { result, calls } = await run(
      { pageStatus: { [`${SITE}/`]: 500 } },
      { at: MONDAY, env: { DISPATCH_MODE: "dry-run" } },
    );
    expect(result.problems.map((p) => p.key)).toContain(`page:${SITE}/`);
    expect(allDispatches(calls)).toEqual([]);
    expect(result.regenRetryDispatched).toBe(false);
  });

  // #711: regen-retry.yml lost GitHub's `schedule:` (hours late, sometimes
  // skipped); the Worker's single daily cron is its clock now.
  it("#711: dispatches regen-retry.yml every day (no weekday gate) to develop with no inputs", async () => {
    // Monday .. Sunday of one week.
    for (let i = 0; i < 7; i++) {
      const at = MONDAY + i * 86_400_000;
      const r = await run({}, { at });
      const rr = allDispatches(r.calls).filter((d) => d.workflow === REGEN_RETRY_WORKFLOW_FILE);
      expect(rr).toHaveLength(1);
      expect(rr[0]!.body).toEqual({ ref: "develop", inputs: {} });
      expect(rr[0]!.auth).toBe(`Bearer ${PAT}`);
      expect(r.result.regenRetryDispatched).toBe(true);
      expect(r.result.problems).toEqual([]);
      expect(r.logs.join("\n")).toContain("regen-retry=true");
    }
  });

  it("#711: a failed regen-retry dispatch becomes the dispatch:regen-retry problem (PAT redacted)", async () => {
    const kv = memKv();
    const { result, logs } = await run({ dispatchStatus: 403 }, { kv });
    expect(result.regenRetryDispatched).toBe(false);
    expect(result.problems.map((p) => p.key)).toEqual(["dispatch:regen-retry"]);
    expect(result.problems[0]!.message).toContain("regen-retry.yml を起動できなかった（403");
    expect(result.problems[0]!.message).not.toContain(PAT);
    expect(logs.join("\n")).toContain("regen-retry=false");
    expect(logs.join("\n")).toContain("  - dispatch:regen-retry");
  });

  it("#711: a missing dispatch PAT is reported as dispatch:regen-retry, not thrown", async () => {
    const { result, calls } = await run({}, { env: { GH_DISPATCH_PAT: "" } });
    expect(allDispatches(calls).map((d) => d.workflow)).not.toContain(REGEN_RETRY_WORKFLOW_FILE);
    expect(result.regenRetryDispatched).toBe(false);
    expect(result.problems.map((p) => p.key)).toContain("dispatch:regen-retry");
  });

  it("#711: a dry-run Worker never dispatches regen-retry.yml, on any weekday", async () => {
    for (const at of [MONDAY, TUESDAY]) {
      const { result, calls } = await run({}, { at, env: { DISPATCH_MODE: "dry-run" } });
      expect(allDispatches(calls)).toEqual([]);
      expect(result.regenRetryDispatched).toBe(false);
      expect(result.problems.map((p) => p.key)).not.toContain("dispatch:regen-retry");
    }
  });

  it("never throws when every fetch rejects", async () => {
    const kv = memKv();
    const result = await runScheduled(makeEnv(), TUESDAY, {
      fetch: async () => {
        throw new Error("network down");
      },
      kv,
      siteOrigin: SITE,
      log: () => undefined,
    });
    expect(result.problems.length).toBeGreaterThan(0);
    expect(result.alertDispatched).toBe(false);
  });

  // #704 / #705 review: a failed follow-up run is a low-priority problem in
  // the same watchdog issue/email channel (marked 低優先), notified ONCE.
  // It is excluded from the CORE resolved / fingerprint-change decision:
  // while unchanged it is silent. #705 re-review (issue lifecycle): the
  // follow-up-only alert OPENED the watchdog issue (no core alert was open),
  // so when it ages out of the 24 h window the Worker dispatches "resolved"
  // ONCE to close that issue — with wording that says the problem aged out
  // of the window, not that it was fixed.
  it("#704/#705: a follow-up failure alerts once (low priority), stays silent while unchanged, and its age-out closes the issue it opened (resolved once)", async () => {
    const kv = memKv();
    const s: Scenario = {
      runs: {
        "theme-on-demand.yml": [
          {
            id: 900,
            status: "completed",
            conclusion: "failure",
            display_title: "theme-on-demand: Some Field / arxiv-rebuild-800",
            updated_at: "2026-10-12T23:00:00Z",
          },
          {
            id: 800,
            status: "completed",
            conclusion: "success",
            display_title:
              "theme-on-demand: Some Field / theme-00000000-0000-4000-8000-000000000000",
          },
        ],
      },
      jobs: {
        "900": [
          {
            name: "generate",
            conclusion: "failure",
            check_run_url: "https://api.github.com/repos/o/r/check-runs/555",
          },
        ],
      },
      annotations: { "555": [{ message: "Process completed with exit code 4." }] },
    };
    const first = await run(s, { kv });
    expect(first.result.problems.map((p) => p.key)).toEqual(["followup:theme-on-demand.yml:900"]);
    const d = dispatches(first.calls);
    expect(d).toHaveLength(1);
    expect(d[0]!.workflow).toBe(ALERT_WORKFLOW_FILE);
    expect(d[0]!.body.inputs.status).toBe("problem");
    expect(d[0]!.body.inputs.summary).toContain("低優先");

    // 20 h later: still within the 24 h window, same problem set → silent.
    const second = await run(s, { kv, at: TUESDAY + 20 * 3_600_000 });
    expect(dispatches(second.calls)).toEqual([]);

    // 26 h later: aged out of the window. The follow-up-only alert opened
    // the issue, so this tick closes it: ONE resolved dispatch whose summary
    // says the low-priority problem aged out (not "解消" — nothing was fixed).
    const third = await run(s, { kv, at: TUESDAY + 26 * 3_600_000 });
    const d3 = dispatches(third.calls);
    expect(d3).toHaveLength(1);
    expect(d3[0]!.workflow).toBe(ALERT_WORKFLOW_FILE);
    expect(d3[0]!.body.inputs.status).toBe("resolved");
    expect(d3[0]!.body.inputs.summary).toContain("低優先");
    expect(d3[0]!.body.inputs.summary).toContain("24 時間");
    expect(d3[0]!.body.inputs.summary).toContain("対象外");
    expect(d3[0]!.body.inputs.summary).not.toContain("解消");
    const state = JSON.parse(kv.store[KV_KEY_WATCHDOG_STATE]!);
    expect(state.alerted_fingerprint).toBe("");
    expect(state.alerted_followups).toBe("");

    // The next tick is silent: resolved exactly once, no churn.
    const fourth = await run(s, { kv, at: TUESDAY + 50 * 3_600_000 });
    expect(dispatches(fourth.calls)).toEqual([]);
  });

  it("#704/#705: a persisting follow-up problem stays silent after the first notification (no 7-day reminder)", async () => {
    const kv = memKv();
    const mk = (updatedAt: string): Scenario => ({
      runs: {
        "theme-on-demand.yml": [
          {
            id: 900,
            status: "completed",
            conclusion: "failure",
            display_title: "theme-on-demand: Some Field / expand-800",
            updated_at: updatedAt,
          },
          {
            id: 800,
            status: "completed",
            conclusion: "success",
            display_title:
              "theme-on-demand: Some Field / theme-00000000-0000-4000-8000-000000000000",
          },
        ],
      },
      jobs: {
        "900": [
          {
            name: "generate",
            conclusion: "failure",
            check_run_url: "https://api.github.com/repos/o/r/check-runs/555",
          },
        ],
      },
      annotations: { "555": [{ message: "Process completed with exit code 4." }] },
    });
    const first = await run(mk("2026-10-12T23:00:00Z"), { kv });
    expect(dispatches(first.calls)).toHaveLength(1);
    expect(dispatches(first.calls)[0]!.body.inputs.summary).toContain("低優先");
    // A week later the same problem key is still open (the scenario keeps
    // the failure inside the window). Chosen behaviour (#705): follow-ups
    // are low priority and time-boxed to 24 h, so they are notified once and
    // then stay silent — the shared 7-day reminder applies only to core
    // (visitor) problems, not to follow-ups.
    const weekLater = TUESDAY + REMINDER_INTERVAL_MS;
    const second = await run(mk(new Date(weekLater - 3_600_000).toISOString()), {
      kv,
      at: weekLater,
    });
    expect(dispatches(second.calls)).toEqual([]);
  });

  it("#705: a new follow-up alongside an open visitor problem notifies only the follow-up; its age-out is silent and the visitor alert is not re-sent", async () => {
    const kv = memKv();
    const visitorFail: Scenario = { pageStatus: { [`${SITE}/`]: 500 } };
    // Tick 1: a visitor problem alone opens the watchdog issue.
    const t1 = await run(visitorFail, { kv });
    expect(dispatches(t1.calls)).toHaveLength(1);
    expect(dispatches(t1.calls)[0]!.body.inputs.summary).toContain(`${SITE}/ が 500`);

    // Tick 2: the same visitor problem plus a recent follow-up failure.
    // Only the follow-up is notified; the visitor problem is NOT re-sent.
    const withFollowup: Scenario = {
      ...visitorFail,
      runs: {
        "theme-on-demand.yml": [
          {
            id: 900,
            status: "completed",
            conclusion: "failure",
            display_title: "theme-on-demand: Some Field / arxiv-rebuild-800",
            updated_at: "2026-10-12T23:00:00Z",
          },
          {
            id: 800,
            status: "completed",
            conclusion: "success",
            display_title:
              "theme-on-demand: Some Field / theme-00000000-0000-4000-8000-000000000000",
          },
        ],
      },
      jobs: {
        "900": [
          {
            name: "generate",
            conclusion: "failure",
            check_run_url: "https://api.github.com/repos/o/r/check-runs/555",
          },
        ],
      },
      annotations: { "555": [{ message: "Process completed with exit code 4." }] },
    };
    const t2 = await run(withFollowup, { kv, at: TUESDAY + 3_600_000 });
    const d2 = dispatches(t2.calls);
    expect(d2).toHaveLength(1);
    expect(d2[0]!.body.inputs.status).toBe("problem");
    expect(d2[0]!.body.inputs.summary).toContain("低優先");
    expect(d2[0]!.body.inputs.summary).not.toContain(`${SITE}/ が 500`);

    // Tick 3: the follow-up aged out, the visitor problem persists → silent
    // (no resolved, no re-send of the visitor problem).
    const t3 = await run(withFollowup, { kv, at: TUESDAY + 26 * 3_600_000 });
    expect(dispatches(t3.calls)).toEqual([]);

    // Tick 4: the visitor problem heals → resolved (once).
    const t4 = await run({}, { kv, at: TUESDAY + 27 * 3_600_000 });
    const d4 = dispatches(t4.calls);
    expect(d4).toHaveLength(1);
    expect(d4[0]!.body.inputs.status).toBe("resolved");
  });

  // #705 re-review (mutation-killing): when the core problem heals and a NEW
  // follow-up appears on the SAME tick, the follow-up-only alert must KEEP
  // the core fingerprint and reminder clock, so the NEXT tick still sends
  // "resolved" for the healed core problem (closing the issue it opened).
  // A mutant that clears/advances the core state on a follow-up-only alert
  // loses that resolved (or sends the wrong wording).
  it("#705: core heals + new follow-up on the same tick → follow-up-only alert keeps the core fingerprint; next tick dispatches resolved", async () => {
    const kv = memKv();
    const visitorFail: Scenario = { pageStatus: { [`${SITE}/`]: 500 } };
    const pageKey = `page:${SITE}/`;
    const t1 = await run(visitorFail, { kv });
    expect(dispatches(t1.calls)).toHaveLength(1);
    expect(JSON.parse(kv.store[KV_KEY_WATCHDOG_STATE]!).alerted_fingerprint).toBe(pageKey);

    // Tick 2 (+1 h): the page healed, a recent follow-up failure appeared.
    // Only the follow-up is notified; the core fingerprint and alerted_at
    // are kept for the resolved on the next tick.
    const t2 = await run(followupFail(), { kv, at: TUESDAY + 3_600_000 });
    const d2 = dispatches(t2.calls);
    expect(d2).toHaveLength(1);
    expect(d2[0]!.body.inputs.status).toBe("problem");
    expect(d2[0]!.body.inputs.summary).toContain("低優先");
    expect(d2[0]!.body.inputs.summary).not.toContain(`${SITE}/ が 500`);
    const t2State = JSON.parse(kv.store[KV_KEY_WATCHDOG_STATE]!);
    expect(t2State.alerted_fingerprint).toBe(pageKey);
    expect(t2State.alerted_at).toBe(new Date(TUESDAY).toISOString());
    expect(t2State.alerted_followups).toBe("followup:theme-on-demand.yml:900");

    // Tick 3 (+26 h): the follow-up aged out, nothing else open → resolved
    // (once), with the healed wording (the core problem was the open alert).
    const t3 = await run({}, { kv, at: TUESDAY + 26 * 3_600_000 });
    const d3 = dispatches(t3.calls);
    expect(d3).toHaveLength(1);
    expect(d3[0]!.body.inputs.status).toBe("resolved");
    expect(d3[0]!.body.inputs.summary).toContain("解消");
    const t3State = JSON.parse(kv.store[KV_KEY_WATCHDOG_STATE]!);
    expect(t3State.alerted_fingerprint).toBe("");
    expect(t3State.alerted_followups).toBe("");
    expect(t3State.alerted_at).toBeNull();

    // Tick 4: silent — no second resolved.
    const t4 = await run({}, { kv, at: TUESDAY + 50 * 3_600_000 });
    expect(dispatches(t4.calls)).toEqual([]);
  });

  // #705 re-review (mutation-killing): a follow-up-only notice must NOT push
  // back the core 7-day reminder clock (alerted_at). The reminder is due
  // 7 days after the CORE alert, not after the follow-up comment.
  it("#705: a follow-up-only notice leaves alerted_at unchanged — the core 7-day reminder is not pushed back", async () => {
    const kv = memKv();
    const visitorFail: Scenario = { pageStatus: { [`${SITE}/`]: 500 } };
    const t1 = await run(visitorFail, { kv });
    expect(dispatches(t1.calls)).toHaveLength(1);

    // Tick 2 (+1 h): same visitor problem + a new follow-up → only the
    // follow-up is notified. alerted_at must stay at tick 1.
    const t2 = await run({ ...visitorFail, ...followupFail() }, { kv, at: TUESDAY + 3_600_000 });
    const d2 = dispatches(t2.calls);
    expect(d2).toHaveLength(1);
    expect(d2[0]!.body.inputs.summary).toContain("低優先");
    expect(d2[0]!.body.inputs.summary).not.toContain(`${SITE}/ が 500`);
    const t2State = JSON.parse(kv.store[KV_KEY_WATCHDOG_STATE]!);
    expect(t2State.alerted_at).toBe(new Date(TUESDAY).toISOString());
    expect(t2State.alerted_fingerprint).toBe(`page:${SITE}/`);

    // Tick 3: exactly 7 days after the CORE alert (6 d 23 h after the
    // follow-up notice). The visitor problem persists, the follow-up aged
    // out → the reminder fires. Had alerted_at been advanced to tick 2,
    // this tick would be silent.
    const t3 = await run(visitorFail, { kv, at: TUESDAY + REMINDER_INTERVAL_MS });
    const d3 = dispatches(t3.calls);
    expect(d3).toHaveLength(1);
    expect(d3[0]!.body.inputs.status).toBe("problem");
    expect(d3[0]!.body.inputs.summary).toContain("7 日ごとの再通知");
    expect(d3[0]!.body.inputs.summary).toContain(`${SITE}/ が 500`);
  });
});

// #1204: the operator stops new requests on purpose and says so in KV.
describe("runScheduled: a planned pause", () => {
  const MARK = { v: 1, reason: "SECRET-REASON", since: "2026-10-12T08:16:00Z" };
  const DAY = 86_400_000;
  const pauseEnv = (accepting: string | null, mark: unknown): Partial<Env> => ({
    CONFIG_KV: {
      get: async (key: string) => {
        if (key === "accepting") return accepting;
        if (key !== "planned_pause" || mark === undefined) return null;
        if (mark instanceof Error) throw mark;
        return typeof mark === "string" ? mark : JSON.stringify(mark);
      },
    },
  });
  const keys = (r: { result: { problems: Array<{ key: string }> } }) =>
    r.result.problems.map((p) => p.key);
  const PLANNED = "予定どおり止めている（2026-10-12T08:16:00Z から）";
  const LEFT = "印（KV の planned_pause）が残っている";

  it.each(["false", null])(
    "accepting %s with a valid mark: no problem, no alert, logged",
    async (accepting) => {
      const r = await run({}, { env: pauseEnv(accepting, MARK) });
      expect(r.result.problems).toEqual([]);
      expect(r.result.decision).toEqual({ action: "none" });
      expect(dispatches(r.calls)).toEqual([]);
      expect(r.logs.join("\n")).toContain(PLANNED);
      expect(r.logs.join("\n")).toContain("SECRET-REASON");
    },
  );

  it.each<[string, unknown, string]>([
    ["missing", undefined, "true でない）"],
    ["unreadable", new Error("KV unavailable"), "読めなかった"],
    ["not JSON", "paused", "形が違う"],
    ["an extra field", { ...MARK, by: "me" }, "形が違う"],
    ["another version", { ...MARK, v: 2 }, "形が違う"],
    ["dated in the future", { ...MARK, since: "2026-10-13T00:30:01Z" }, "日時が先"],
  ])("a mark that is %s keeps the alarm", async (_name, mark, why) => {
    const r = await run({}, { env: pauseEnv("false", mark) });
    expect(keys(r)).toEqual(["health:accepting"]);
    const sent = dispatches(r.calls);
    expect(sent.map((d) => d.body.inputs.status)).toEqual(["problem"]);
    expect(sent[0]!.body.inputs.summary).toContain("Worker の受付が止まっている");
    expect(sent[0]!.body.inputs.summary).toContain(why);
    expect(sent[0]!.body.inputs.summary).not.toContain("予定どおり");
  });

  it("hides no other problem, and the alert for it carries the state but not the reason", async () => {
    const r = await run(
      { pageStatus: { [`${SITE}/`]: 500 } },
      { env: { ...pauseEnv("false", MARK), DISPATCH_MODE: "live", GH_DISPATCH_PAT: PAT } },
    );
    expect(keys(r)).toEqual([`page:${SITE}/`]);
    const sent = dispatches(r.calls);
    expect(sent.map((d) => d.body.inputs.status)).toEqual(["problem"]);
    const summary = sent[0]!.body.inputs.summary!;
    expect(summary).toContain(`🆕 ${SITE}/ が 500`);
    expect(summary).toContain(`状態（異常ではない）: 新しいテーマの受付は、${PLANNED}`);
    expect(summary).not.toContain("SECRET-REASON");
  });

  it("the other /api/health problems stay", async () => {
    const r = await run(
      {},
      { env: { ...pauseEnv("false", MARK), DISPATCH_MODE: "dry-run", GH_DISPATCH_PAT: "" } },
    );
    expect(keys(r)).toContain("health:pat");
    expect(keys(r)).toContain("health:dispatch_mode");
    expect(keys(r)).not.toContain("health:accepting");
  });

  it("the mark written after the alarm closes it, and says why", async () => {
    const kv = memKv();
    await run({}, { kv, env: pauseEnv("false", undefined) });
    const r = await run({}, { kv, at: TUESDAY + DAY, env: pauseEnv("false", MARK) });
    const sent = dispatches(r.calls);
    expect(sent.map((d) => d.body.inputs.status)).toEqual(["resolved"]);
    expect(sent[0]!.body.inputs.summary).toContain(PLANNED);
    // The mark removed while still stopped: the alarm is back.
    const gone = await run({}, { kv, at: TUESDAY + 2 * DAY, env: pauseEnv("false", undefined) });
    expect(dispatches(gone.calls).map((d) => d.body.inputs.status)).toEqual(["problem"]);
  });

  it("open again with the mark left: one hint, as a note that opens no Issue", async () => {
    const kv = memKv();
    const first = await run({}, { kv, env: pauseEnv("true", MARK) });
    expect(first.result.problems).toEqual([]);
    expect(dispatches(first.calls).map((d) => [d.workflow, d.body.inputs.status])).toEqual([
      [ALERT_WORKFLOW_FILE, "note"],
    ]);
    expect(dispatches(first.calls)[0]!.body.inputs.summary).toContain(LEFT);
    const second = await run({}, { kv, at: TUESDAY + DAY, env: pauseEnv("true", MARK) });
    expect(dispatches(second.calls)).toEqual([]);
    expect(second.logs.join("\n")).not.toContain(LEFT);
    // One tick that cannot read the mark does not make it new again.
    const broken = pauseEnv("true", new Error("KV unavailable"));
    await run({}, { kv, at: TUESDAY + 2 * DAY, env: broken });
    const fourth = await run({}, { kv, at: TUESDAY + 3 * DAY, env: pauseEnv("true", MARK) });
    expect(dispatches(fourth.calls)).toEqual([]);
    // After the next pause it is said again.
    await run({}, { kv, at: TUESDAY + 4 * DAY, env: pauseEnv("false", MARK) });
    const later = await run({}, { kv, at: TUESDAY + 5 * DAY, env: pauseEnv("true", MARK) });
    expect(dispatches(later.calls).map((d) => d.body.inputs.status)).toEqual(["note"]);
  });

  it("the hint rides on an alert that goes out anyway, and is tried again after a failed send", async () => {
    const kv = memKv();
    const s: Scenario = { pageStatus: { [`${SITE}/`]: 500 } };
    const failed = await run({ ...s, dispatchStatus: 403 }, { kv, env: pauseEnv("true", MARK) });
    expect(failed.result.state.pause_hint_said).toBeUndefined();
    const sent = await run(s, { kv, at: TUESDAY + DAY, env: pauseEnv("true", MARK) });
    const d = dispatches(sent.calls);
    expect(d.map((x) => x.body.inputs.status)).toEqual(["problem"]);
    expect(d[0]!.body.inputs.summary).toContain(`${SITE}/ が 500`);
    expect(d[0]!.body.inputs.summary).toContain(LEFT);
    const next = await run(s, { kv, at: TUESDAY + 2 * DAY, env: pauseEnv("true", MARK) });
    expect(dispatches(next.calls)).toEqual([]);
  });

  it("a note longer than the limit gives way to the problems", () => {
    const notify = [{ key: "a", message: "x".repeat(5_950) }];
    const decision = { action: "problem", reason: "new", notify } as const;
    const text = buildSummary("", decision, new Date(TUESDAY), "y".repeat(100));
    expect(text).toContain(notify[0]!.message);
    expect(text).not.toContain("yyy");
  });
});
