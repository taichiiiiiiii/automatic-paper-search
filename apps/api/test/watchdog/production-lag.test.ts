// #925: the watchdog alerts when production lags develop's served-path
// changes for longer than PRODUCTION_LAG_MINUTES. Fake GitHub API only.

import { describe, expect, it } from "vitest";
import type { Env } from "../../src/types.js";
import {
  checkProductionLag,
  developCutoff,
  isServedPath,
  PRODUCTION_LAG_MAX_STATUS_READS,
  PRODUCTION_LAG_MINUTES,
  PRODUCTION_LAG_UNVERIFIED_KEY,
  PRODUCTION_SERVED_PATHS,
} from "../../src/watchdog/checks.js";
import {
  buildSummary,
  KV_KEY_WATCHDOG_STATE,
  runScheduled,
  type WatchdogKv,
} from "../../src/watchdog/scheduled.js";
import {
  commit,
  deployment,
  type LagWorld,
  lagResponse,
  PROD_SHA,
  SUCCESS,
} from "./fakeProductionLag.js";

const PAT = "github_pat_SECRET123";
const env = {
  GH_OWNER: "o",
  GH_REPO: "r",
  GH_REF: "develop",
  GH_DISPATCH_PAT: PAT,
} as unknown as Env;

const NOW = new Date("2026-12-24T03:00:00Z");
const OLD = "2026-12-24T01:00:00Z"; // 120 min before NOW (> N)
const RECENT = "2026-12-24T02:30:00Z"; // 30 min before NOW (< N)
const C1 = "1".repeat(40); // first develop commit after production
const C2 = "2".repeat(40); // newer develop commit

function fake(world: LagWorld) {
  const calls: string[] = [];
  const fn = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    calls.push(url);
    expect((init?.headers as Record<string, string> | undefined)?.authorization).toBe(
      `Bearer ${PAT}`,
    );
    return lagResponse(url, world) ?? new Response("unexpected", { status: 599 });
  };
  return { fn, calls };
}

/** develop: PROD ← C1 (landed `c1At`) ← C2 (landed RECENT). */
function lagging(c1At: string, files: unknown[], over: Partial<LagWorld> = {}): LagWorld {
  return {
    deployments: [deployment(10, PROD_SHA)],
    statuses: { 10: SUCCESS },
    commits: [
      commit(C2, RECENT, [C1]),
      commit(C1, c1At, [PROD_SHA]),
      commit(PROD_SHA, "2026-12-23T00:00:00Z", ["9".repeat(40)]),
    ],
    compare: {
      [`${PROD_SHA}...${C1}`]: { status: "ahead", files },
      [`${PROD_SHA}...${C2}`]: { status: "ahead", files },
      [`${PROD_SHA}...${PROD_SHA}`]: { status: "identical", files: [] },
    },
    ...over,
  };
}

const SERVED = [{ filename: "data/config/conference-copy/icml.json" }];
const NOT_SERVED = [{ filename: "apps/api/src/index.ts" }, { filename: "docs/x.md" }];

describe("#925 checkProductionLag", () => {
  it("N is 60 minutes and the served-path match mirrors admit (exact or under p/)", () => {
    expect(PRODUCTION_LAG_MINUTES).toBe(60);
    // (Literal published-data paths stay out of this file: they would make it a
    // "data test" for the release gate. The pipeline pin test covers them.)
    expect(isServedPath(`${PRODUCTION_SERVED_PATHS[0]}/a.json`)).toBe(true);
    expect(isServedPath("data/config/conference-copy/x.json")).toBe(true);
    expect(isServedPath("package.json")).toBe(true);
    expect(isServedPath("apps/web/app/page.tsx")).toBe(true);
    expect(isServedPath("apps/webx/a.ts")).toBe(false);
    expect(isServedPath("apps/api/package.json")).toBe(false);
    expect(isServedPath(`${PRODUCTION_SERVED_PATHS[0]}x`)).toBe(false);
    expect(isServedPath("data/config/x.json")).toBe(false);
  });

  it("alerts when a served-path change has been on develop longer than N and production lacks it", async () => {
    const { fn, calls } = fake(lagging(OLD, [...NOT_SERVED, ...SERVED]));
    const problems = await checkProductionLag(fn, env, NOW);
    expect(problems).toHaveLength(1);
    expect(problems[0]!.key).toBe(`prod-lag:${PROD_SHA}`);
    expect(problems[0]!.message).toContain("data/config/conference-copy/icml.json");
    expect(problems[0]!.message).toContain("60 分以上");
    // It compared production with the develop commit that was the tip N minutes ago.
    expect(calls.filter((u) => u.includes("/compare/"))).toEqual([
      `https://api.github.com/repos/o/r/compare/${PROD_SHA}...${C1}`,
    ]);
  });

  it("a renamed-away served file (previous_filename) counts as a served change, like admit", async () => {
    const { fn } = fake(
      lagging(OLD, [
        { filename: "old/x.json", previous_filename: "data/config/conference-copy/x.json" },
      ]),
    );
    expect((await checkProductionLag(fn, env, NOW)).map((p) => p.key)).toEqual([
      `prod-lag:${PROD_SHA}`,
    ]);
  });

  it("no alert when the old lag touches only non-served paths", async () => {
    const { fn } = fake(lagging(OLD, NOT_SERVED));
    expect(await checkProductionLag(fn, env, NOW)).toEqual([]);
  });

  it("no alert while the served change is younger than N (production may still be releasing)", async () => {
    const { fn, calls } = fake(lagging(RECENT, SERVED));
    expect(await checkProductionLag(fn, env, NOW)).toEqual([]);
    // The first-parent walk reached production before the cutoff: no compare needed.
    expect(calls.some((u) => u.includes("/compare/"))).toBe(false);
  });

  it("suppressed for 24 h after an intentional rollback (newest successful record is release_kind=rollback)", async () => {
    const world = lagging(OLD, SERVED, {
      deployments: [
        deployment(11, PROD_SHA, { kind: "rollback", createdAt: "2026-12-23T03:00:00Z" }),
        deployment(10, PROD_SHA),
      ],
      statuses: { 11: SUCCESS, 10: SUCCESS },
    });
    const { fn, calls } = fake(world);
    expect(await checkProductionLag(fn, env, NOW)).toEqual([]);
    expect(calls.some((u) => u.includes("/compare/") || u.includes("/commits?"))).toBe(false);
  });

  // Rolled back at ROLLED_AT (> 24 h before NOW). develop: PROD ← BAD (before
  // the rollback) ← C1 (after it, older than N) ← C2 (RECENT).
  const ROLLED_AT = "2026-12-23T00:00:00Z";
  const BAD = "5".repeat(40);
  function rolledBack(files: unknown[], commits?: unknown[]): LagWorld {
    return {
      deployments: [deployment(11, PROD_SHA, { kind: "rollback", createdAt: ROLLED_AT })],
      statuses: { 11: SUCCESS },
      commits: commits ?? [
        commit(C2, RECENT, [C1]),
        commit(C1, OLD, [BAD]),
        commit(BAD, "2026-12-22T12:00:00Z", [PROD_SHA]),
        commit(PROD_SHA, "2026-12-22T00:00:00Z", []),
      ],
      compare: { [`${BAD}...${C1}`]: { status: "ahead", files } },
    };
  }

  it("24 h after a rollback, a served change landed AFTER it raises one low-priority note", async () => {
    const { fn, calls } = fake(rolledBack(SERVED));
    const problems = await checkProductionLag(fn, env, NOW);
    expect(problems.map((p) => p.key)).toEqual([`prod-lag:rollback:${PROD_SHA}`]);
    expect(problems[0]!.message.startsWith("【低優先】")).toBe(true);
    // Only changes after the rollback are compared, not the rolled-back ones.
    expect(calls.filter((u) => u.includes("/compare/"))).toEqual([
      `https://api.github.com/repos/o/r/compare/${BAD}...${C1}`,
    ]);
  });

  it("24 h after a rollback, no note without a served change after it", async () => {
    expect(await checkProductionLag(fake(rolledBack(NOT_SERVED)).fn, env, NOW)).toEqual([]);
    // Nothing landed after the rollback at all (the rolled-back commit is older).
    const quiet = rolledBack(SERVED, [
      commit(BAD, "2026-12-22T12:00:00Z", [PROD_SHA]),
      commit(PROD_SHA, "2026-12-22T00:00:00Z", []),
    ]);
    const { fn, calls } = fake(quiet);
    expect(await checkProductionLag(fn, env, NOW)).toEqual([]);
    expect(calls.some((u) => u.includes("/compare/"))).toBe(false);
  });

  it("a commits page that does not reach the rollback still notes a served change it can see", async () => {
    const BASE = "6".repeat(40); // parent of the oldest commit on the page
    const page = [commit(C2, RECENT, [C1]), commit(C1, OLD, [BAD]), commit(BAD, OLD, [BASE])];
    const world = (files: unknown[]): LagWorld => ({
      ...rolledBack(files, page),
      compare: { [`${BASE}...${C1}`]: { status: "ahead", files } },
    });
    // The base is exclusive: the oldest visible commit's own changes count.
    const seen = fake(world(SERVED));
    await checkProductionLag(seen.fn, env, NOW);
    expect(seen.calls.filter((u) => u.includes("/compare/"))).toEqual([
      `https://api.github.com/repos/o/r/compare/${BASE}...${C1}`,
    ]);
    expect((await checkProductionLag(fake(world(SERVED)).fn, env, NOW)).map((p) => p.key)).toEqual([
      `prod-lag:rollback:${PROD_SHA}`,
    ]);
    expect(
      (await checkProductionLag(fake(world(NOT_SERVED)).fn, env, NOW)).map((p) => p.key),
    ).toEqual([PRODUCTION_LAG_UNVERIFIED_KEY]);
  });

  it("the lag alert also names a failed record step after a successful deploy", async () => {
    const problems = await checkProductionLag(fake(lagging(OLD, SERVED)).fn, env, NOW);
    expect(problems[0]!.message).toContain("記録の手順が失敗");
    expect(problems[0]!.message).toContain("full-validation");
    expect(problems[0]!.message).toContain("gh-record");
  });

  it("a partial page with a malformed date or no parent → could-not-verify, no compare", async () => {
    for (const oldest of [
      commit(BAD, "not a date", ["6".repeat(40)]),
      commit(BAD, OLD, []),
      commit(BAD, OLD, ["../x"]),
    ]) {
      const page = [commit(C2, RECENT, [C1]), commit(C1, OLD, [BAD]), oldest];
      const { fn, calls } = fake(rolledBack(SERVED, page));
      expect((await checkProductionLag(fn, env, NOW)).map((p) => p.key)).toEqual([
        PRODUCTION_LAG_UNVERIFIED_KEY,
      ]);
      expect(calls.some((u) => u.includes("/compare/"))).toBe(false);
    }
  });

  it("a normal release after the rollback ends the suppression", async () => {
    const world = lagging(OLD, SERVED, {
      deployments: [deployment(12, PROD_SHA), deployment(11, PROD_SHA, { kind: "rollback" })],
      statuses: { 12: SUCCESS, 11: SUCCESS },
    });
    expect((await checkProductionLag(fake(world).fn, env, NOW)).map((p) => p.key)).toEqual([
      `prod-lag:${PROD_SHA}`,
    ]);
  });

  it("#1077: with GitHub's real statuses, a rollback is quiet and the release after it is checked again", async () => {
    const past = [{ state: "inactive", creator: SUCCESS[0]!.creator }, ...SUCCESS];
    const rollback = deployment(12, PROD_SHA, {
      kind: "rollback",
      createdAt: "2026-12-24T02:00:00Z",
    });
    // C1 was live, then production was rolled back to PROD: C1's record is inactive.
    const back = lagging(OLD, SERVED, {
      deployments: [rollback, deployment(11, C1), deployment(10, PROD_SHA)],
      statuses: { 12: SUCCESS, 11: past, 10: past },
    });
    expect(await checkProductionLag(fake(back).fn, env, NOW)).toEqual([]);
    // Forward again to C1: nothing is missing.
    const forward = {
      ...back,
      deployments: [deployment(13, C1), ...(back.deployments as unknown[])],
      statuses: { 13: SUCCESS, 12: past, 11: past, 10: past },
    };
    expect(await checkProductionLag(fake(forward).fn, env, NOW)).toEqual([]);
    // Forward to a version that still lacks C1: the real lag is reported.
    const short = { ...forward, deployments: [deployment(13, PROD_SHA), rollback] };
    expect((await checkProductionLag(fake(short).fn, env, NOW)).map((p) => p.key)).toEqual([
      `prod-lag:${PROD_SHA}`,
    ]);
  });

  it("ignores records not written by gh-record (another creator or environment)", async () => {
    const world = lagging(OLD, SERVED, {
      deployments: [
        deployment(13, C2, { creator: "someone" }),
        deployment(14, C2, { environment: "preview" }),
        deployment(10, PROD_SHA),
      ],
      statuses: { 13: SUCCESS, 14: SUCCESS, 10: SUCCESS },
    });
    const { fn, calls } = fake(world);
    expect((await checkProductionLag(fn, env, NOW)).map((p) => p.key)).toEqual([
      `prod-lag:${PROD_SHA}`,
    ]);
    expect(calls.filter((u) => u.includes("/statuses"))).toHaveLength(1);
  });

  it("production already at or past the cutoff commit (compare identical/behind) → no alert", async () => {
    for (const status of ["identical", "behind"]) {
      const world = lagging(OLD, SERVED);
      world.compare = { [`${PROD_SHA}...${C1}`]: { status, files: SERVED } };
      expect(await checkProductionLag(fake(world).fn, env, NOW)).toEqual([]);
    }
  });

  for (const [name, over] of [
    ["deployments list error", { deployments: 500 }],
    ["statuses error", { statuses: { 10: 502 } }],
    ["commits error", { commits: 500 }],
    ["compare error", { compare: 500 }],
    ["no successful record", { statuses: { 10: [{ state: "failure" }] } }],
    [
      "diverged history",
      { compare: { [`${PROD_SHA}...${C1}`]: { status: "diverged", files: [] } } },
    ],
  ] as Array<[string, Partial<LagWorld>]>) {
    it(`${name} → one low-priority could-not-verify problem`, async () => {
      const problems = await checkProductionLag(fake(lagging(OLD, SERVED, over)).fn, env, NOW);
      expect(problems.map((p) => p.key)).toEqual([PRODUCTION_LAG_UNVERIFIED_KEY]);
      expect(problems[0]!.message.startsWith("【低優先】")).toBe(true);
    });
  }

  it("a truncated compare (300 files) with no served file listed → could-not-verify; with one → alert", async () => {
    const many = Array.from({ length: 300 }, (_, i) => ({ filename: `docs/f${i}.md` }));
    expect(
      (await checkProductionLag(fake(lagging(OLD, many)).fn, env, NOW)).map((p) => p.key),
    ).toEqual([PRODUCTION_LAG_UNVERIFIED_KEY]);
    expect(
      (await checkProductionLag(fake(lagging(OLD, [...many, ...SERVED])).fn, env, NOW)).map(
        (p) => p.key,
      ),
    ).toEqual([`prod-lag:${PROD_SHA}`]);
  });

  it("bounds the GitHub reads per tick: 1 list, ≤3 statuses, 1 commits page, ≤1 compare — all to this repo", async () => {
    const deps = Array.from({ length: 10 }, (_, i) => deployment(100 + i, PROD_SHA));
    const statuses: Record<number, unknown[]> = {};
    for (let i = 0; i < 10; i++) statuses[100 + i] = [{ state: "inactive" }];
    const { fn, calls } = fake(lagging(OLD, SERVED, { deployments: deps, statuses }));
    const problems = await checkProductionLag(fn, env, NOW);
    expect(problems.map((p) => p.key)).toEqual([PRODUCTION_LAG_UNVERIFIED_KEY]);
    expect(calls.filter((u) => u.includes("/statuses"))).toHaveLength(
      PRODUCTION_LAG_MAX_STATUS_READS,
    );

    const ok = fake(lagging(OLD, SERVED));
    await checkProductionLag(ok.fn, env, NOW);
    expect(ok.calls.filter((u) => u.includes("/deployments?"))).toHaveLength(1);
    expect(ok.calls.filter((u) => u.includes("/deployments?"))[0]).toContain("per_page=30");
    expect(ok.calls.filter((u) => u.includes("/commits?"))).toHaveLength(1);
    expect(ok.calls.filter((u) => u.includes("/compare/"))).toHaveLength(1);
    expect(ok.calls.length).toBeLessThanOrEqual(1 + PRODUCTION_LAG_MAX_STATUS_READS + 2);
    for (const u of [...calls, ...ok.calls]) {
      expect(u.startsWith("https://api.github.com/repos/o/r/")).toBe(true);
    }
  });

  it("never puts a non-hex sha from the response into a URL", async () => {
    const evil = "../../../other/repo";
    const { fn, calls } = fake({
      deployments: [{ ...deployment(10, PROD_SHA), sha: evil, payload: { source_sha: evil } }],
      statuses: { 10: SUCCESS },
    });
    expect((await checkProductionLag(fn, env, NOW)).map((p) => p.key)).toEqual([
      PRODUCTION_LAG_UNVERIFIED_KEY,
    ]);
    expect(calls.every((u) => !u.includes("other/repo"))).toBe(true);
  });
});

describe("#925 developCutoff (first-parent walk)", () => {
  it("follows first parents only (a merged branch commit dated before the cutoff is not the cutoff)", () => {
    const M = "3".repeat(40); // merge commit, landed RECENT
    const B = "4".repeat(40); // branch commit, authored/committed OLD, merged at M
    const commits = [
      commit(M, RECENT, [C1, B]),
      commit(B, OLD, [PROD_SHA]),
      commit(C1, "2026-12-24T00:00:00Z", [PROD_SHA]),
      commit(PROD_SHA, "2026-12-23T00:00:00Z", []),
    ];
    expect(developCutoff(commits, PROD_SHA, NOW.getTime() - 3_600_000)).toEqual({ sha: C1 });
  });

  it("null when one page does not reach the cutoff", () => {
    const commits = [commit(C2, RECENT, [C1])];
    expect(developCutoff(commits, PROD_SHA, NOW.getTime() - 3_600_000)).toBeNull();
  });
});

describe("#925 runScheduled: dedupe like the other checks", () => {
  function memKv(): WatchdogKv & { store: Record<string, string> } {
    const store: Record<string, string> = {};
    return {
      store,
      async get(k) {
        return store[k] ?? null;
      },
      async put(k, v) {
        store[k] = v;
      },
    };
  }
  const SITE = "https://site.test";
  function scheduledFetch(world: LagWorld, calls: string[]) {
    return async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("/dispatches")) return new Response(null, { status: 204 });
      const lag = lagResponse(url, world);
      if (lag) return lag;
      if (url.startsWith("https://api.github.com/"))
        return Response.json({
          workflow_runs: [{ id: 1, status: "completed", conclusion: "success" }],
        });
      if (url.startsWith("https://raw.githubusercontent.com/"))
        return new Response("", { status: 404 });
      if (url.endsWith("/lineage-quality-v1.json"))
        return Response.json({
          collections: [{ kind: "theme", availability: "ready", publication_tier: "unaudited" }],
        });
      return new Response("ok", { status: 200 });
    };
  }
  const fullEnv = {
    ...env,
    DISPATCH_MODE: "live",
    CONFIG_KV: { get: async (k: string) => (k === "accepting" ? "true" : null) },
    QUOTA: {
      idFromName: (name: string) => ({ name }),
      get: () => ({ fetch: async () => Response.json({ request_id: null }) }),
    },
  } as unknown as Env;
  const alerts = (calls: string[]) => calls.filter((u) => u.endsWith("/alert.yml/dispatches"));

  async function tick(world: LagWorld, kv: ReturnType<typeof memKv>, at: Date) {
    const calls: string[] = [];
    const r = await runScheduled(fullEnv, at.getTime(), {
      fetch: scheduledFetch(world, calls),
      kv,
      siteOrigin: SITE,
      now: () => at,
      log: () => undefined,
    });
    return { r, calls };
  }

  const day = (n: number) => new Date(NOW.getTime() + n * 86_400_000);
  const BROKEN = () => lagging(OLD, SERVED, { deployments: 500 });

  it("could-not-verify alerts only on the 2nd consecutive tick, then stays silent", async () => {
    const kv = memKv();
    const t1 = await tick(BROKEN(), kv, day(0));
    expect(t1.r.problems).toEqual([]);
    expect(alerts(t1.calls)).toHaveLength(0);
    const t2 = await tick(BROKEN(), kv, day(1));
    expect(t2.r.problems.map((p) => p.key)).toEqual([PRODUCTION_LAG_UNVERIFIED_KEY]);
    expect(alerts(t2.calls)).toHaveLength(1);
    expect(alerts((await tick(BROKEN(), kv, day(2))).calls)).toHaveLength(0);
  });

  it("a good tick between two failed ones resets the count (no open/close)", async () => {
    const kv = memKv();
    const healthy = lagging(OLD, NOT_SERVED);
    for (const [i, world] of [BROKEN(), healthy, BROKEN(), healthy].entries()) {
      expect(alerts((await tick(world, kv, day(i))).calls)).toHaveLength(0);
    }
  });

  it("one failed tick does not resolve (close) an open lag alert", async () => {
    const kv = memKv();
    await tick(lagging(OLD, SERVED), kv, day(0));
    const t2 = await tick(BROKEN(), kv, day(1));
    expect(t2.r.decision).toEqual({ action: "none" });
    expect(t2.r.problems.map((p) => p.key)).toEqual([`prod-lag:${PROD_SHA}`]);
    const t3 = await tick(lagging(OLD, SERVED), kv, day(2));
    expect(t3.r.decision).toEqual({ action: "none" });
  });

  it("a throwing lag check becomes could-not-verify and keeps the other checks' problems", async () => {
    const kv = memKv();
    const run = async (at: Date) => {
      const base = scheduledFetch(lagging(OLD, SERVED), []);
      return runScheduled(fullEnv, at.getTime(), {
        fetch: async (input) => {
          const url = String(input);
          if (url.includes("/deployments?")) {
            const bomb = {
              get id(): number {
                throw new Error("boom");
              },
            };
            return { ok: true, status: 200, json: async () => [bomb] } as unknown as Response;
          }
          if (url.endsWith("/lineage-quality-v1.json")) return new Response("x", { status: 500 });
          return base(input);
        },
        kv,
        siteOrigin: SITE,
        now: () => at,
        log: () => undefined,
      });
    };
    const first = await run(day(0));
    expect(first.problems.length).toBeGreaterThan(0);
    expect(first.problems.filter((p) => p.key.startsWith("prod-lag:"))).toEqual([]);
    const second = await run(day(1));
    expect(second.problems.map((p) => p.key)).toContain(PRODUCTION_LAG_UNVERIFIED_KEY);
    expect(second.problems.length).toBeGreaterThan(1);
  });

  const LAG = `prod-lag:${PROD_SHA}`;
  const UNVERIFIED = PRODUCTION_LAG_UNVERIFIED_KEY;
  const keys = (r: { problems: Array<{ key: string }> }) => r.problems.map((p) => p.key).sort();

  it("an open lag stays next to could-not-verify, and recovery does not report it as new", async () => {
    const kv = memKv();
    await tick(lagging(OLD, SERVED), kv, day(0));
    await tick(BROKEN(), kv, day(1));
    for (const n of [2, 3]) {
      const t = await tick(BROKEN(), kv, day(n));
      expect(keys(t.r)).toEqual([LAG, UNVERIFIED].sort());
      expect(alerts(t.calls)).toHaveLength(n === 2 ? 1 : 0);
    }
    const back = await tick(lagging(OLD, SERVED), kv, day(4));
    expect(keys(back.r)).toEqual([LAG]);
    const { decision } = back.r;
    if (decision.action !== "problem") throw new Error(decision.action);
    const summary = buildSummary(`${LAG}\n${UNVERIFIED}`, decision, day(4));
    expect(summary).not.toContain("🆕");
  });

  /** One tick whose GitHub reads matched by `refused` answer 401. */
  async function refusedTick(
    world: LagWorld,
    kv: ReturnType<typeof memKv>,
    at: Date,
    refused: (url: string) => boolean = () => true,
  ) {
    const base = scheduledFetch(world, []);
    return runScheduled(fullEnv, at.getTime(), {
      fetch: async (input) => {
        const url = String(input);
        if (
          url.startsWith("https://api.github.com/") &&
          !url.endsWith("/dispatches") &&
          refused(url)
        )
          return new Response("{}", { status: 401 });
        return base(input);
      },
      kv,
      siteOrigin: SITE,
      now: () => at,
      log: () => undefined,
    });
  }

  it("a refused-PAT tick keeps an open lag, and recovery does not report it as new (#937)", async () => {
    const kv = memKv();
    await tick(lagging(OLD, SERVED), kv, day(0));
    const refused = await refusedTick(lagging(OLD, SERVED), kv, day(1));
    expect(keys(refused)).toEqual(["github:auth:401", LAG]);
    const back = await tick(lagging(OLD, SERVED), kv, day(2));
    expect(keys(back.r)).toEqual([LAG]);
    const { decision } = back.r;
    if (decision.action !== "problem") throw new Error(decision.action);
    const summary = buildSummary(refused.state.alerted_fingerprint, decision, day(2));
    expect(summary).not.toContain("🆕");
  });

  it("a lag healed after a refused-PAT tick is resolved (#937)", async () => {
    const kv = memKv();
    await tick(lagging(OLD, SERVED), kv, day(0));
    await refusedTick(lagging(OLD, SERVED), kv, day(1));
    const healed = await tick(lagging(OLD, NOT_SERVED), kv, day(2));
    expect(keys(healed.r)).toEqual([]);
    expect(healed.r.decision).toEqual({ action: "resolved" });
  });

  it("a refused PAT does not keep a lag the lag check itself could verify as healed (#937)", async () => {
    const kv = memKv();
    await tick(lagging(OLD, SERVED), kv, day(0));
    const r = await refusedTick(lagging(OLD, NOT_SERVED), kv, day(1), (url) =>
      url.includes("/actions/workflows/"),
    );
    expect(keys(r)).toEqual(["github:auth:401"]);
  });

  it("a refused-PAT tick does not carry an open could-not-verify (#937)", async () => {
    const kv = memKv();
    await tick(BROKEN(), kv, day(0));
    await tick(BROKEN(), kv, day(1));
    const refused = await refusedTick(BROKEN(), kv, day(2));
    expect(keys(refused)).toEqual(["github:auth:401"]);
  });

  it("words the carried line by the key's type", async () => {
    const rollbackKey = `prod-lag:rollback:${PROD_SHA}`;
    const kv = memKv();
    kv.store[KV_KEY_WATCHDOG_STATE] = JSON.stringify({
      alerted_fingerprint: [LAG, rollbackKey, UNVERIFIED].sort().join("\n"),
      alerted_at: day(-1).toISOString(),
    });
    const t = await tick(BROKEN(), kv, day(0));
    const message = (key: string) => t.r.problems.find((p) => p.key === key)?.message;
    expect(message(LAG)).toContain("本番の遅れ");
    expect(message(rollbackKey)).toContain("ロールバック後");
    expect(message(UNVERIFIED)).toContain("まだ確かめられていない");
  });

  it("legacy state (could-not-verify open, no streak) does not flap", async () => {
    const kv = memKv();
    kv.store[KV_KEY_WATCHDOG_STATE] = JSON.stringify({
      alerted_fingerprint: UNVERIFIED,
      alerted_at: day(-1).toISOString(),
    });
    for (const n of [0, 1]) {
      const t = await tick(BROKEN(), kv, day(n));
      expect(keys(t.r)).toEqual([UNVERIFIED]);
      expect(alerts(t.calls)).toHaveLength(0);
    }
  });

  it("a refused PAT resets the could-not-verify count", async () => {
    const kv = memKv();
    await tick(BROKEN(), kv, day(0));
    const base = scheduledFetch({}, []);
    const r = await runScheduled(fullEnv, day(1).getTime(), {
      fetch: async (input) => {
        const url = String(input);
        if (url.startsWith("https://api.github.com/") && !url.endsWith("/dispatches"))
          return new Response("{}", { status: 401 });
        return base(input);
      },
      kv,
      siteOrigin: SITE,
      now: () => day(1),
      log: () => undefined,
    });
    expect(r.state.lag_unverified_streak).toBeUndefined();
    expect((await tick(BROKEN(), kv, day(2))).r.problems).toEqual([]);
  });

  it("a failed alert dispatch is retried while the count keeps advancing", async () => {
    const kv = memKv();
    await tick(BROKEN(), kv, day(0));
    const base = scheduledFetch(BROKEN(), []);
    const failed = await runScheduled(fullEnv, day(1).getTime(), {
      fetch: async (input) =>
        String(input).endsWith("/alert.yml/dispatches")
          ? new Response("x", { status: 500 })
          : base(input),
      kv,
      siteOrigin: SITE,
      now: () => day(1),
      log: () => undefined,
    });
    expect(failed.alertDispatched).toBe(false);
    expect(failed.state.alerted_fingerprint).toBe("");
    const next = await tick(BROKEN(), kv, day(2));
    expect(next.r.state.lag_unverified_streak).toBe(3);
    expect(alerts(next.calls)).toHaveLength(1);
  });

  it("a lag alert is sent once while production stays on the same version", async () => {
    const kv = memKv();
    const world = lagging(OLD, SERVED);
    expect(alerts((await tick(world, kv, NOW)).calls)).toHaveLength(1);
    expect(
      alerts((await tick(world, kv, new Date(NOW.getTime() + 86_400_000))).calls),
    ).toHaveLength(0);
  });

  it("a refused PAT is reported once by the workflows check, not again as could-not-verify", async () => {
    const calls: string[] = [];
    const base = scheduledFetch({}, calls);
    const r = await runScheduled(fullEnv, NOW.getTime(), {
      fetch: async (input) => {
        const url = String(input);
        if (url.startsWith("https://api.github.com/") && !url.endsWith("/dispatches"))
          return new Response("{}", { status: 401 });
        return base(input);
      },
      kv: memKv(),
      siteOrigin: SITE,
      now: () => NOW,
      log: () => undefined,
    });
    const keys = r.problems.map((p) => p.key);
    expect(keys).toContain("github:auth:401");
    expect(keys).not.toContain(PRODUCTION_LAG_UNVERIFIED_KEY);
  });
});
