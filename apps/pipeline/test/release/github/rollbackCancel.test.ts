/**
 * #791: the rollback's cancel selector against a fake GitHub REST API.
 * Pins: only waiting (release jobs all `pending`) caller runs of the six
 * allow-listed workflows on develop are cancelled; theme-on-demand never,
 * a started release never, a run with a job still running never, other
 * workflows/branches/events/run names never; pagination is followed (and
 * capped); a read failure cancels nothing.
 */
import { describe, expect, it } from "vitest";
import {
  type ApiJob,
  type ApiRun,
  CANCELLABLE_CALLERS,
  cancelNotice,
  cancelPendingReleases,
  type GhGet,
  type GhResponse,
  jobsRejection,
  MAX_CANCELS,
  MAX_PAGES,
  nextLink,
  planCancels,
  ROLLBACK_CANCEL_NOTICE_PREFIX,
  runRejection,
} from "../../../src/release/github/rollbackCancel.js";
import { main } from "../../../src/release/github/rollbackCancelCli.js";

const REPO = "o/r";
const API = "https://api.github.com";
const NOW = new Date("2026-12-24T01:00:00Z");

function resp(status: number, body: unknown, link: string | null = null): GhResponse {
  return {
    status,
    headers: { get: (n: string) => (n.toLowerCase() === "link" ? link : null) },
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

interface FakeWorld {
  /** workflow file → pages of runs (each page = one response). */
  runs: Record<string, ApiRun[][]>;
  /** run id → jobs (or an HTTP status). */
  jobs: Record<number, ApiJob[] | number>;
  /** run id → cancel status (default 202). */
  cancelStatus?: Record<number, number>;
  /** workflow file → HTTP status for its runs list. */
  runsStatus?: Record<string, number>;
}

function fake(world: FakeWorld) {
  const calls: Array<{ method: string; url: string; auth: string | undefined }> = [];
  const fn: GhGet = async (url, init) => {
    calls.push({ method: init.method, url, auth: init.headers.Authorization });
    const u = new URL(url);
    let m = u.pathname.match(/^\/repos\/o\/r\/actions\/workflows\/([^/]+)\/runs$/);
    if (m && init.method === "GET") {
      const file = m[1]!;
      if (world.runsStatus?.[file]) return resp(world.runsStatus[file]!, { message: "boom" });
      const pages = world.runs[file] ?? [[]];
      const page = Number(u.searchParams.get("page") ?? "1");
      const link =
        page < pages.length
          ? `<${API}${u.pathname}?branch=develop&per_page=100&page=${page + 1}>; rel="next", <${API}${u.pathname}?page=${pages.length}>; rel="last"`
          : null;
      return resp(200, { total_count: 0, workflow_runs: pages[page - 1] ?? [] }, link);
    }
    m = u.pathname.match(/^\/repos\/o\/r\/actions\/runs\/(\d+)\/jobs$/);
    if (m && init.method === "GET") {
      const j = world.jobs[Number(m[1])];
      if (typeof j === "number") return resp(j, { message: "x" });
      return resp(200, { total_count: 0, jobs: j ?? [] });
    }
    m = u.pathname.match(/^\/repos\/o\/r\/actions\/runs\/(\d+)\/cancel$/);
    if (m && init.method === "POST") {
      return resp(world.cancelStatus?.[Number(m[1])] ?? 202, {});
    }
    return resp(599, "unexpected");
  };
  return { fn, calls };
}

let nextId = 1000;
function run(file: string, over: Partial<ApiRun> = {}): ApiRun {
  const caller = CANCELLABLE_CALLERS.find((c) => c.file === file);
  const name = caller?.name ?? file.replace(/\.yml$/, "");
  return {
    id: nextId++,
    name,
    path: `.github/workflows/${file}`,
    event: "workflow_dispatch",
    status: "pending",
    head_branch: "develop",
    display_title: caller?.title === "prefix" ? `${name}: iclr` : name,
    ...over,
  };
}

const waitingRelease: ApiJob[] = [
  { name: "generate", status: "completed" },
  { name: "promote", status: "completed" },
  { name: "release / fast-publish", status: "pending" },
];

function cancelledIds(calls: Array<{ method: string; url: string }>): number[] {
  return calls
    .filter((c) => c.method === "POST")
    .map((c) => Number(c.url.match(/runs\/(\d+)\/cancel$/)![1]));
}

describe("#791 selector: what is cancelled", () => {
  it("cancels a waiting run of each allow-listed caller and nothing else", async () => {
    const pages = run("pages.yml", { event: "push", display_title: "Merge pull request #1" });
    const weekly = run("collect-weekly.yml");
    const conf = run("conference-on-demand.yml");
    const regen = run("regen-themes.yml");
    const clr = run("conference-lineage-regen.yml");
    const feeds = run("theme-feeds.yml");
    const all = [pages, weekly, conf, regen, clr, feeds];
    const world: FakeWorld = {
      runs: Object.fromEntries(all.map((r) => [String(r.path).split("/").pop()!, [[r]]])),
      jobs: Object.fromEntries(all.map((r) => [r.id as number, waitingRelease])),
    };
    world.jobs[pages.id as number] = [{ name: "release / fast-publish", status: "pending" }];
    world.jobs[regen.id as number] = [
      ...waitingRelease,
      { name: "verdict", status: "completed" },
      { name: "prod-e2e", status: "pending" },
    ];
    const { fn, calls } = fake(world);
    const r = await cancelPendingReleases({ fetchImpl: fn, token: "t0k", repo: REPO, now: NOW });
    expect(r.cancelled.sort()).toEqual(all.map((x) => x.id as number).sort());
    expect(r.failed).toEqual([]);
    expect(cancelledIds(calls).sort()).toEqual(r.cancelled.sort());
    // Every call is authenticated and stays on the repo's API.
    for (const c of calls) {
      expect(c.url.startsWith(`${API}/repos/o/r/`)).toBe(true);
      expect(c.auth).toBe("Bearer t0k");
    }
    // The runs lists are develop-only, last 24 h.
    const list = calls.find((c) => c.url.includes("/workflows/pages.yml/runs"))!.url;
    expect(list).toContain("branch=develop");
    expect(decodeURIComponent(list)).toContain("created=>=2026-12-23T01:00:00Z");
  });

  it("never lists or cancels theme-on-demand, pages-rollback or any other workflow", async () => {
    const { fn, calls } = fake({ runs: {}, jobs: {} });
    await planCancels({ fetchImpl: fn, token: "t", repo: REPO, now: NOW });
    const listed = calls.map((c) => new URL(c.url).pathname.split("/")[6]);
    expect(listed.sort()).toEqual(CANCELLABLE_CALLERS.map((c) => c.file).sort());
    expect(listed).not.toContain("theme-on-demand.yml");
  });

  it("refuses a theme-on-demand run even if an allow-listed list returned it", async () => {
    const tod1 = run("pages.yml", {
      name: "theme-on-demand",
      path: ".github/workflows/theme-on-demand.yml",
      display_title: "theme-on-demand: RAG / theme-1",
    });
    const tod2 = run("collect-weekly.yml", { display_title: "theme-on-demand: RAG / manual" });
    const tod3 = run("pages.yml", { event: "push", display_title: "theme-on-demand: promote RAG" });
    const world: FakeWorld = {
      runs: { "pages.yml": [[tod1, tod3]], "collect-weekly.yml": [[tod2]] },
      jobs: {
        [tod1.id as number]: waitingRelease,
        [tod2.id as number]: waitingRelease,
        [tod3.id as number]: waitingRelease,
      },
    };
    const { fn, calls } = fake(world);
    const r = await cancelPendingReleases({ fetchImpl: fn, token: "t", repo: REPO, now: NOW });
    expect(r.cancelled).toEqual([]);
    expect(r.decisions.every((d) => d.reason === "theme-on-demand is never cancelled")).toBe(true);
    expect(calls.some((c) => c.url.includes("/jobs"))).toBe(false);
  });

  it("never cancels a release that started (queued for a runner, running, a release job done)", async () => {
    const cases: ApiJob[][] = [
      [{ name: "release / fast-publish", status: "queued" }],
      [{ name: "release / fast-publish", status: "in_progress" }],
      [
        { name: "release / fast-publish", status: "completed" },
        { name: "release / validate", status: "pending" },
      ],
      [{ name: "release / validate", status: "waiting" }],
    ];
    const runs = cases.map(() => run("theme-feeds.yml", { status: "in_progress" }));
    const world: FakeWorld = {
      runs: { "theme-feeds.yml": [runs] },
      jobs: Object.fromEntries(runs.map((r, i) => [r.id as number, cases[i]!])),
    };
    const { fn, calls } = fake(world);
    const r = await cancelPendingReleases({ fetchImpl: fn, token: "t", repo: REPO, now: NOW });
    expect(r.cancelled).toEqual([]);
    expect(cancelledIds(calls)).toEqual([]);
    expect(new Set(r.decisions.map((d) => d.reason))).toEqual(new Set(["release already started"]));
  });

  it("never cancels while another job of the run is still running or not yet reached the release", async () => {
    const cases: Array<[ApiJob[], string]> = [
      [
        [...waitingRelease, { name: "verdict", status: "in_progress" }],
        "job verdict is in_progress",
      ],
      [[...waitingRelease, { name: "verdict", status: "queued" }], "job verdict is queued"],
      [[{ name: "generate", status: "in_progress" }], "no release job yet"],
      [
        [
          { name: "generate", status: "completed" },
          { name: "promote", status: "in_progress" },
        ],
        "no release job yet",
      ],
      [
        [...waitingRelease, { name: "prod-e2e", status: "in_progress" }],
        "job prod-e2e is in_progress",
      ],
      [[...waitingRelease, { name: "mystery", status: "pending" }], "job mystery is pending"],
      [[...waitingRelease, { status: "completed" }], "unreadable job"],
    ];
    const runs = cases.map(() => run("regen-themes.yml", { status: "in_progress" }));
    const world: FakeWorld = {
      runs: { "regen-themes.yml": [runs] },
      jobs: Object.fromEntries(runs.map((r, i) => [r.id as number, cases[i]![0]])),
    };
    const { fn } = fake(world);
    const r = await cancelPendingReleases({ fetchImpl: fn, token: "t", repo: REPO, now: NOW });
    expect(r.cancelled).toEqual([]);
    expect(r.decisions.map((d) => d.reason)).toEqual(cases.map((c) => c[1]));
  });

  it("post-release jobs are allowed only for the caller that has them (prod-e2e: regen-themes)", () => {
    const jobs = [...waitingRelease, { name: "prod-e2e", status: "pending" }];
    const regen = CANCELLABLE_CALLERS.find((c) => c.file === "regen-themes.yml")!;
    const feeds = CANCELLABLE_CALLERS.find((c) => c.file === "theme-feeds.yml")!;
    expect(jobsRejection(regen, jobs)).toBeNull();
    expect(jobsRejection(feeds, jobs)).toBe("job prod-e2e is pending");
  });

  it("#966: ingest-shadow is a side job in any status, only for the writers that have it", () => {
    const regen = CANCELLABLE_CALLERS.find((c) => c.file === "regen-themes.yml")!;
    const pages = CANCELLABLE_CALLERS.find((c) => c.file === "pages.yml")!;
    for (const status of ["pending", "queued", "in_progress", "completed"]) {
      const jobs = [...waitingRelease, { name: "ingest-shadow", status }];
      expect(jobsRejection(regen, jobs), status).toBeNull();
    }
    expect(
      jobsRejection(pages, [...waitingRelease, { name: "ingest-shadow", status: "in_progress" }]),
    ).toBe("job ingest-shadow is in_progress");
    // A running non-side job still blocks.
    expect(
      jobsRejection(regen, [...waitingRelease, { name: "verdict", status: "in_progress" }]),
    ).toBe("job verdict is in_progress");
  });

  it("run-level filter: branch, event, path, name, run name, status, id", () => {
    const c = (f: string) => CANCELLABLE_CALLERS.find((x) => x.file === f)!;
    const ok = run("collect-weekly.yml");
    expect(runRejection(c("collect-weekly.yml"), ok)).toBeNull();
    const table: Array<[string, Partial<ApiRun>, string]> = [
      ["collect-weekly.yml", { head_branch: "feat/x" }, "not develop"],
      ["collect-weekly.yml", { event: "push" }, "event not allowed"],
      ["collect-weekly.yml", { event: "schedule" }, "event not allowed"],
      [
        "collect-weekly.yml",
        { path: ".github/workflows/collect-weekly.yml@refs/heads/develop" },
        "workflow path differs",
      ],
      ["collect-weekly.yml", { path: ".github/workflows/other.yml" }, "workflow path differs"],
      ["collect-weekly.yml", { name: "collect-weekly2" }, "workflow name differs"],
      ["collect-weekly.yml", { display_title: "collect-weekly: x" }, "run name differs"],
      ["collect-weekly.yml", { display_title: undefined }, "no run name"],
      ["collect-weekly.yml", { status: "completed" }, "completed"],
      ["collect-weekly.yml", { id: "12" as unknown as number }, "bad id"],
      ["collect-weekly.yml", { id: -1 }, "bad id"],
      ["conference-on-demand.yml", { display_title: "conference-on-demand" }, "run name differs"],
      ["pages.yml", { event: "workflow_dispatch", display_title: "Merge x" }, "run name differs"],
      ["pages.yml", { event: "pull_request" }, "event not allowed"],
    ];
    for (const [file, over, why] of table) {
      const r = { ...run(file), ...over };
      expect(runRejection(c(file), r), `${file} ${JSON.stringify(over)}`).toBe(why);
    }
    // A push run of pages.yml may carry any commit message as its run name.
    expect(
      runRejection(
        c("pages.yml"),
        run("pages.yml", { event: "push", display_title: "data: weekly" }),
      ),
    ).toBeNull();
    expect(
      runRejection(
        c("pages.yml"),
        run("pages.yml", { event: "workflow_dispatch", display_title: "pages" }),
      ),
    ).toBeNull();
  });

  it("follows pagination across pages and skips completed runs without reading their jobs", async () => {
    const done = Array.from({ length: 100 }, () =>
      run("pages.yml", { event: "push", status: "completed", display_title: "c" }),
    );
    const waiting = run("pages.yml", { event: "push", display_title: "late" });
    const world: FakeWorld = {
      runs: { "pages.yml": [done, [waiting]] },
      jobs: { [waiting.id as number]: [{ name: "release / fast-publish", status: "pending" }] },
    };
    const { fn, calls } = fake(world);
    const r = await cancelPendingReleases({ fetchImpl: fn, token: "t", repo: REPO, now: NOW });
    expect(r.cancelled).toEqual([waiting.id]);
    expect(calls.filter((c) => c.url.includes("/workflows/pages.yml/runs")).length).toBe(2);
    expect(calls.filter((c) => c.url.includes("/jobs")).length).toBe(1);
  });

  it("more pages than the cap, or a failing runs list, cancels nothing at all", async () => {
    const many = Array.from({ length: MAX_PAGES + 1 }, () => [
      run("pages.yml", { event: "push", display_title: "x" }),
    ]);
    const w1: FakeWorld = { runs: { "pages.yml": many }, jobs: {} };
    for (const r of many)
      w1.jobs[r[0]!.id as number] = [{ name: "release / fast-publish", status: "pending" }];
    const a = fake(w1);
    await expect(
      cancelPendingReleases({ fetchImpl: a.fn, token: "t", repo: REPO, now: NOW }),
    ).rejects.toThrow(/more than/);
    expect(cancelledIds(a.calls)).toEqual([]);

    const ok = run("theme-feeds.yml");
    const b = fake({
      runs: { "theme-feeds.yml": [[ok]] },
      jobs: { [ok.id as number]: waitingRelease },
      runsStatus: { "regen-themes.yml": 500 },
    });
    await expect(
      cancelPendingReleases({ fetchImpl: b.fn, token: "t", repo: REPO, now: NOW }),
    ).rejects.toThrow(/500/);
    expect(cancelledIds(b.calls)).toEqual([]);
  });

  it("an unreadable jobs list keeps that run (and still decides the others)", async () => {
    const bad = run("theme-feeds.yml");
    const good = run("theme-feeds.yml");
    const { fn } = fake({
      runs: { "theme-feeds.yml": [[bad, good]] },
      jobs: { [bad.id as number]: 502, [good.id as number]: waitingRelease },
    });
    const r = await cancelPendingReleases({ fetchImpl: fn, token: "t", repo: REPO, now: NOW });
    expect(r.cancelled).toEqual([good.id]);
    expect(r.decisions.find((d) => d.id === bad.id)?.reason).toMatch(/^jobs unreadable/);
  });

  it(`cancels at most ${MAX_CANCELS} runs; a refused cancel is reported, not retried`, async () => {
    const runs = Array.from({ length: MAX_CANCELS + 3 }, () => run("theme-feeds.yml"));
    const world: FakeWorld = {
      runs: { "theme-feeds.yml": [runs] },
      jobs: Object.fromEntries(runs.map((r) => [r.id as number, waitingRelease])),
      cancelStatus: { [runs[0]!.id as number]: 409 },
    };
    const { fn, calls } = fake(world);
    const r = await cancelPendingReleases({ fetchImpl: fn, token: "t", repo: REPO, now: NOW });
    expect(cancelledIds(calls).length).toBe(MAX_CANCELS);
    expect(r.failed).toEqual([{ id: runs[0]!.id, status: 409 }]);
    expect(r.cancelled.length).toBe(MAX_CANCELS - 1);
  });

  it("rejects a malformed repo before any request", async () => {
    const { fn, calls } = fake({ runs: {}, jobs: {} });
    await expect(
      planCancels({ fetchImpl: fn, token: "t", repo: "o/r/../x", now: NOW }),
    ).rejects.toThrow();
    expect(calls).toEqual([]);
  });
});

describe("#791 helpers", () => {
  it("nextLink follows only api.github.com links on the same path", () => {
    const cur = `${API}/repos/o/r/actions/workflows/pages.yml/runs?per_page=100`;
    expect(
      nextLink(`<${API}/repos/o/r/actions/workflows/pages.yml/runs?page=2>; rel="next"`, cur),
    ).toBe(`${API}/repos/o/r/actions/workflows/pages.yml/runs?page=2`);
    expect(
      nextLink(
        `<https://evil.test/repos/o/r/actions/workflows/pages.yml/runs?page=2>; rel="next"`,
        cur,
      ),
    ).toBeNull();
    expect(nextLink(`<${API}/repos/o/r/actions/runs/1/cancel>; rel="next"`, cur)).toBeNull();
    expect(nextLink(`<${API}/x>; rel="last"`, cur)).toBeNull();
    expect(nextLink(null, cur)).toBeNull();
  });

  it("the notice is one line in the watchdog's shape", () => {
    expect(cancelNotice([])).toBeNull();
    expect(cancelNotice([5, 6])).toBe(
      `::notice title=${ROLLBACK_CANCEL_NOTICE_PREFIX}::${ROLLBACK_CANCEL_NOTICE_PREFIX} run_ids=5,6`,
    );
  });
});

describe("#791 CLI", () => {
  it("prints the notice, writes the Japanese summary and exits 0", async () => {
    const r = run("theme-feeds.yml");
    const { fn } = fake({
      runs: { "theme-feeds.yml": [[r]] },
      jobs: { [r.id as number]: waitingRelease },
    });
    const logs: string[] = [];
    const orig = console.log;
    console.log = (s: string) => logs.push(s);
    const { mkdtempSync, readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const summary = join(mkdtempSync(join(tmpdir(), "rbc-")), "summary.md");
    try {
      const code = await main(
        { GITHUB_TOKEN: "t", GITHUB_REPOSITORY: REPO, GITHUB_STEP_SUMMARY: summary },
        fn,
      );
      expect(code).toBe(0);
    } finally {
      console.log = orig;
    }
    expect(logs).toContain(
      `::notice title=${ROLLBACK_CANCEL_NOTICE_PREFIX}::${ROLLBACK_CANCEL_NOTICE_PREFIX} run_ids=${r.id}`,
    );
    const text = readFileSync(summary, "utf-8");
    expect(text).toContain("ロールバックのために取り消した");
    expect(text).toContain("promote の commit は develop に残り、次の配備に入る");
  });

  it("dry run cancels nothing; a missing token or an API failure exits 1 without cancelling", async () => {
    const r = run("theme-feeds.yml");
    const world: FakeWorld = {
      runs: { "theme-feeds.yml": [[r]] },
      jobs: { [r.id as number]: waitingRelease },
    };
    const orig = console.log;
    const origErr = console.error;
    console.log = () => undefined;
    console.error = () => undefined;
    try {
      const a = fake(world);
      expect(
        await main(
          { GITHUB_TOKEN: "t", GITHUB_REPOSITORY: REPO, ROLLBACK_CANCEL_DRY_RUN: "1" },
          a.fn,
        ),
      ).toBe(0);
      expect(cancelledIds(a.calls)).toEqual([]);
      const b = fake(world);
      expect(await main({ GITHUB_REPOSITORY: REPO }, b.fn)).toBe(1);
      expect(b.calls).toEqual([]);
      const c = fake({ ...world, runsStatus: { "pages.yml": 403 } });
      expect(await main({ GITHUB_TOKEN: "t", GITHUB_REPOSITORY: REPO }, c.fn)).toBe(1);
      expect(cancelledIds(c.calls)).toEqual([]);
    } finally {
      console.log = orig;
      console.error = origErr;
    }
  });
});
