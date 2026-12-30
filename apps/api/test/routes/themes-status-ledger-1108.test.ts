// #1108 PR 4 (design 57 §19.9.9, D-57-56): the status of a request the ledger
// follows. The real app over the real QuotaCounter: rows are made and moved by
// the ledger's own operations, never written by hand.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/app.js";
import {
  productionInflightBackend,
  productionQuotaBackend,
  productionRehearsalBackend,
  productionThemeRouteBackend,
  QuotaCounter,
} from "../../src/durable/quota-object.js";
import {
  createRequestStatus,
  FOUND_TTL_MS,
  LEDGER_READS_PER_WINDOW,
  LEDGER_WINDOW_MS,
  LIST_LAG_MS,
} from "../../src/lib/request-status.js";
import type { RouteOp } from "../../src/lib/route-ledger.js";
import { clearRunStatusCache } from "../../src/lib/run-status.js";
import type { Env } from "../../src/types.js";
import { FakeDoState, namespaceOf } from "../helpers/fakeDoState.js";

const ORIGIN = "https://site.test";
const T0 = Date.parse("2026-12-30T03:00:00Z");
const MIN = 60_000;
const ID = "theme-11111111-1111-4111-8111-111111111111";
const SLUG = "vision-transformer";
const SHA = "a".repeat(40);

type Step = [RouteOp, Record<string, unknown>];
const move = (from: string, to: string, over: Record<string, unknown> = {}): Step => [
  "move",
  { from, to, ...over },
];
const BUILDING = [move("accepted", "building", { t: SHA, tree: SHA })];
const VERIFIED = [...BUILDING, move("building", "verified", { version_id: "secret-version" })];
const APPLYING = [...VERIFIED, move("verified", "applying")];
const COMMITTED = [...APPLYING, move("applying", "committed", { by: "self", commit: SHA })];
const PENDING = [
  ...BUILDING,
  move("building", "github:pending", { reason: "a_failed", detail: "secret_detail" }),
];
const SENT = [...PENDING, move("github:pending", "github:sent", { run_id: 987654321 })];
/** Handed over by the preflight: no Container had started. */
const PENDING_EARLY = [move("accepted", "github:pending", { reason: "image_stale" })];
const stuck = (state: string): Step => ["stuck", { state, reason: "secret_reason" }];

function world() {
  const state = new FakeDoState();
  const ns = namespaceOf(new QuotaCounter(state.asState(), {}));
  const github = {
    runs: [] as unknown[] | "down",
    jobs: [] as unknown[],
    /** develop's list: the slugs, or a broken answer. */
    list: [] as string[] | "down" | "broken",
    calls: [] as string[],
  };
  const ledger = productionThemeRouteBackend(ns);
  let lookups = 0;
  const logs: string[] = [];
  const app = createApp({
    fetch: (async (url: string, init?: RequestInit) => {
      github.calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.startsWith("https://raw.githubusercontent.com")) {
        if (github.list === "down") return new Response("x", { status: 500 });
        if (github.list === "broken") return new Response("{}");
        return Response.json(github.list.map((slug) => ({ slug })));
      }
      if (github.runs === "down") return new Response("x", { status: 500 });
      if (url.includes("/jobs")) return Response.json({ jobs: github.jobs });
      return Response.json({ workflow_runs: github.runs });
    }) as unknown as typeof fetch,
    quota: () => productionQuotaBackend(ns),
    inflight: () => productionInflightBackend(ns),
    themeRoute: () => (op, body) => {
      if (op === "lookup") lookups += 1;
      return ledger(op, body);
    },
    randomUUID: () => "99999999-9999-4999-8999-999999999999",
    log: (m) => logs.push(m),
  });
  const env = {
    GH_OWNER: "o",
    GH_REPO: "r",
    GH_WORKFLOW_FILE: "theme-on-demand.yml",
    GH_REF: "develop",
    GH_DISPATCH_PAT: "pat",
    DISPATCH_MODE: "live",
    CONFIG_KV: {
      get: async (key: string) =>
        ({ origin_allowlist: JSON.stringify([ORIGIN]), accepting: "true" })[key] ?? null,
    },
  } as unknown as Env;
  return {
    github,
    lookups: () => lookups,
    logs,
    rehearsal: productionRehearsalBackend(ns),
    /** A Cloudflare request, moved by `steps`. */
    async row(steps: Step[]) {
      const setting = { v: 1, mode: "cloudflare" };
      const all: Step[] = [
        ["take", { slug: SLUG, theme: "Vision Transformer", setting }],
        ...steps,
      ];
      for (const [op, body] of all) {
        const answer = await ledger(op, { request_id: ID, epoch: 1, ...body });
        expect(answer.body, `${op} ${JSON.stringify(body)}`).toMatchObject({ ok: true });
      }
    },
    async status(id = ID) {
      const response = await app.fetch(
        new Request(`https://w.test/api/themes/status?request_id=${id}`, {
          headers: { origin: ORIGIN },
        }),
        env,
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("access-control-allow-origin")).toBe(ORIGIN);
      const text = await response.text();
      return { text, run: JSON.parse(text).run };
    },
    async post(theme: string) {
      const response = await app.fetch(
        new Request("https://w.test/api/themes", {
          method: "POST",
          headers: {
            origin: ORIGIN,
            "content-type": "application/json",
            "cf-connecting-ip": "203.0.113.5",
          },
          body: JSON.stringify({ theme }),
        }),
        env,
      );
      return (await response.json()) as Record<string, unknown>;
    },
  };
}

const ghRun = (over: Record<string, unknown> = {}) => ({
  id: 987654321,
  display_title: `theme-on-demand / Vision Transformer / ${ID}`,
  status: "completed",
  conclusion: "failure",
  html_url: "https://github.com/o/r/actions/runs/987654321",
  created_at: new Date(T0).toISOString(),
  updated_at: new Date(T0).toISOString(),
  ...over,
});

const waiting = (stage: string | null, notice: string | null = null) => ({
  status: stage === "queued" ? "queued" : "in_progress",
  conclusion: null,
  stage,
  notice,
});
const FAILED = { status: "completed", conclusion: "failure", stage: null, notice: null };
const REBUILDING = waiting("generate", "rebuilding");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  clearRunStatusCache();
});
afterEach(() => vi.useRealTimers());

const STATES: Array<[string, Step[], Record<string, unknown>]> = [
  ["accepted", [], waiting("queued")],
  ["building", BUILDING, waiting("generate")],
  ["verified", VERIFIED, waiting("check")],
  ["applying", APPLYING, waiting("publish")],
  ["committed", COMMITTED, waiting("publish")],
  [
    "visible",
    [...COMMITTED, move("committed", "visible")],
    { status: "completed", conclusion: "success", stage: "publish", notice: null },
  ],
  ["handed over, not started", PENDING, REBUILDING],
  [
    "alias",
    [...BUILDING, move("building", "alias", { alias_of: "vit" })],
    {
      status: "completed",
      conclusion: "cancelled",
      stage: null,
      notice: "same_theme",
      theme: "vit",
    },
  ],
  [
    "suppressed",
    [...BUILDING, move("building", "suppressed")],
    { status: "completed", conclusion: "cancelled", stage: null, notice: "not_public" },
  ],
  ["stuck: accepted", [stuck("accepted")], waiting("queued", "stopped")],
  ["stuck: building", [...BUILDING, stuck("building")], waiting("generate", "stopped")],
  ["stuck: verified", [...VERIFIED, stuck("verified")], waiting("check", "publish_stopped")],
  ["stuck: applying", [...APPLYING, stuck("applying")], waiting("publish", "publish_stopped")],
  ["stuck: committed", [...COMMITTED, stuck("committed")], waiting("publish", "publish_stopped")],
  ["stuck: hand-off", [...PENDING, stuck("github:pending")], waiting("generate", "stopped")],
  [
    "moved on after a stop",
    [stuck("accepted"), move("accepted", "committed", { by: "other" })],
    waiting("publish"),
  ],
];

/** Nothing of the row, the route or the machinery behind it. */
const PRIVATE =
  /cloudflare|github|handoff|stuck|secret|route|epoch|987654321|slug|request_id|theme-1|html_url|display_title|version|commit|hold|suppress|alias|vision/i;

describe("#1108: the status answer from the ledger", () => {
  it("a rehearsal is nobody's request: its uuid as a visitor's id is answered as today", async () => {
    const own = { request_id: ID.replace("theme-", "rehearsal-"), epoch: 1 };
    const setting = { v: 1, mode: "cloudflare" };
    const steps: Array<[Parameters<ReturnType<typeof world>["rehearsal"]>[0], object]> = [
      ["take", { slug: SLUG, theme: "Vision Transformer", setting }],
      ["move", { from: "accepted", to: "building", t: SHA, tree: SHA }],
      ["end", { state: "building", outcome: "would_hand_over", reason: "a_failed" }],
    ];
    const w = world();
    for (const [op, body] of steps) {
      expect((await w.rehearsal(op, { ...own, ...body })).body.ok).toBe(true);
      clearRunStatusCache();
      const before = w.github.calls.length;
      expect((await w.status()).run, op).toBeNull();
      // The run lookup answered, as for an id nobody knows.
      expect(w.github.calls.length, op).toBeGreaterThan(before);
    }
    expect(w.lookups()).toBe(steps.length);
  });

  it.each(STATES)("%s", async (_name, steps, want) => {
    const w = world();
    await w.row(steps);
    const { run, text } = await w.status();
    expect(run).toEqual(want);
    expect(text).not.toMatch(PRIVATE);
    expect(w.github.calls).toEqual([]); // GitHub is not asked
  });

  it.each([
    ["visible", [...COMMITTED, move("committed", "visible")], "success"],
    ["alias", [move("accepted", "alias", { alias_of: "vit" })], "same_theme"],
    ["suppressed", [move("accepted", "suppressed")], "not_public"],
  ] as Array<[string, Step[], string]>)(
    "a second visitor of an ended row (%s) gets its status for 50 minutes",
    async (_name, steps, want) => {
      const w = world();
      await w.row(steps);
      vi.setSystemTime(T0 + 50 * MIN - 1);
      const again = await w.post("vision transformer");
      expect(again).toMatchObject({ status: "queued", deduplicated: true, request_id: ID });
      expect((await w.status(again.request_id as string)).text).toContain(want);
      vi.setSystemTime(T0 + 50 * MIN);
      expect((await w.status()).run).toBeNull();
    },
  );
});

describe("#1108: a request handed over to GitHub", () => {
  const sent = async (over: Partial<ReturnType<typeof world>["github"]>) => {
    const w = world();
    await w.row(SENT);
    Object.assign(w.github, over);
    return w;
  };

  it("follows the run's stage, without its id or link", async () => {
    const w = await sent({
      runs: [ghRun({ status: "in_progress", conclusion: null })],
      jobs: [
        { name: "generate", status: "completed" },
        { name: "promote", status: "in_progress" },
      ],
    });
    const { run, text } = await w.status();
    expect(run).toEqual(waiting("check", "rebuilding"));
    expect(text).not.toMatch(PRIVATE);
  });

  it("not found yet, or GitHub unreachable: still being rebuilt", async () => {
    expect((await (await sent({ runs: [] })).status()).run).toEqual(REBUILDING);
    clearRunStatusCache();
    expect((await (await sent({ runs: "down" })).status()).run).toEqual(REBUILDING);
  });

  const ENDS = ["failure", "cancelled", "timed_out", "success"];

  it.each(ENDS)("ended (%s) with the theme on develop: being published", async (conclusion) => {
    const w = await sent({ runs: [ghRun({ conclusion })], list: ["other", SLUG] });
    vi.setSystemTime(T0 + 30 * MIN);
    const { run, text } = await w.status();
    expect(run).toEqual(waiting("publish"));
    expect(text).not.toMatch(PRIVATE);
  });

  it("a green run that wrote nothing is no failure until the patrol has ended the row", async () => {
    const w = await sent({ runs: [ghRun({ conclusion: "success" })], list: ["other"] });
    vi.setSystemTime(T0 + 40 * MIN);
    expect((await w.status()).run).toEqual(waiting(null, "rebuilding"));
  });

  it.each([
    ["not started", PENDING_EARLY, waiting("generate")],
    ["started", [...PENDING_EARLY, SENT.at(-1) as Step], waiting("generate")],
  ])(
    "before anything was built (%s): nothing is said to be built again",
    async (_n, steps, want) => {
      const w = world();
      await w.row(steps as Step[]);
      expect((await w.status()).run).toEqual(want);
    },
  );

  it.each(ENDS.filter((c) => c !== "success"))(
    "ended (%s) without the theme: a failure, once the list is current",
    async (c) => {
      const w = await sent({ runs: [ghRun({ conclusion: c })], list: ["other"] });
      vi.setSystemTime(T0 + LIST_LAG_MS - 1);
      expect((await w.status()).run).toEqual(waiting(null, "rebuilding"));
      vi.setSystemTime(T0 + LIST_LAG_MS);
      const { run, text } = await w.status();
      expect(run).toEqual(FAILED);
      expect(text).not.toMatch(PRIVATE);
    },
  );

  it.each(["down", "broken"] as const)("an unreadable list (%s) decides nothing", async (list) => {
    const w = await sent({ runs: [ghRun()], list });
    vi.setSystemTime(T0 + 40 * MIN);
    expect((await w.status()).run).toEqual(waiting(null, "rebuilding"));
  });

  it("a run without an end time decides nothing either", async () => {
    const w = await sent({ runs: [ghRun({ updated_at: undefined })] });
    vi.setSystemTime(T0 + 40 * MIN);
    expect((await w.status()).run).toEqual(waiting(null, "rebuilding"));
  });

  it("told that it failed, the visitor can ask again at once", async () => {
    const w = await sent({ runs: [ghRun()] });
    vi.setSystemTime(T0 + 10 * MIN);
    expect((await w.status()).run).toEqual(FAILED);
    const again = await w.post("Vision Transformer");
    expect(again.deduplicated).toBeUndefined();
    expect(again.request_id).not.toBe(ID);
  });
});

describe("#1108: a request that ended without a theme", () => {
  it("failed: the patrol has read develop itself, so it is said at once, to everybody", async () => {
    const w = world();
    await w.row([...SENT, move("github:sent", "failed", { reason: "secret_code" })]);
    // Two visitors on one row hold the same id.
    for (const { run, text } of [await w.status(), await w.status()]) {
      expect(run).toEqual(FAILED);
      expect(text).not.toMatch(PRIVATE);
    }
    const again = await w.post("Vision Transformer");
    expect(again.deduplicated).toBeUndefined();
    expect(again.request_id).not.toBe(ID);
  });

  const ENDED: Array<[string, Step[]]> = [
    ["closed", [stuck("accepted"), ["close_row", { state: "accepted", reason: "secret words" }]]],
  ];
  it.each(ENDED)("%s", async (_name, steps) => {
    const w = world();
    await w.row(steps);
    expect((await w.status()).run).toEqual(waiting(null));
    vi.setSystemTime(T0 + LIST_LAG_MS);
    const { run, text } = await w.status();
    expect(run).toEqual(FAILED);
    expect(text).not.toMatch(PRIVATE);
    w.github.list = "down";
    expect((await w.status()).run).toEqual(waiting(null));
    w.github.list = [SLUG];
    expect((await w.status()).run).toEqual(waiting("publish"));
  });
});

describe("#1108: the ledger is asked within limits", () => {
  it("no answer is given up after exactly 2 seconds", async () => {
    vi.useFakeTimers();
    const status = createRequestStatus({
      fetch: (() => Promise.reject(new Error("not used"))) as unknown as typeof fetch,
      themeRoute: () => () => new Promise(() => {}),
    });
    let got: unknown = "waiting";
    void status(ID, {} as Env).then((answer) => {
      got = answer;
    });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(got).toBe("waiting");
    await vi.advanceTimersByTimeAsync(1);
    expect(got).toBeNull();
  });

  it("an id with a row is not counted, and still asked for in a flood", async () => {
    const w = world();
    await w.row(BUILDING);
    for (let i = 0; i < LEDGER_READS_PER_WINDOW * 2; i++) {
      vi.setSystemTime(T0 + i);
      expect((await w.status()).run).toEqual(waiting("generate"));
    }
    // Nor can it be used to flood the ledger.
    expect(w.lookups()).toBe(1);
    const other = "theme-22222222-2222-4222-8222-222222222222";
    for (let i = 0; i < LEDGER_READS_PER_WINDOW + 5; i++) await w.status(other);
    expect(w.lookups()).toBe(1 + LEDGER_READS_PER_WINDOW);
    vi.setSystemTime(T0 + FOUND_TTL_MS);
    expect((await w.status()).run).toEqual(waiting("generate"));
    expect(w.lookups()).toBe(2 + LEDGER_READS_PER_WINDOW);
  });

  it("a ledger that refuses is logged, and the run is looked up as before", async () => {
    const logs: string[] = [];
    const status = createRequestStatus({
      fetch: (() => Promise.reject(new Error("not used"))) as unknown as typeof fetch,
      themeRoute: () => async () => ({ status: 500, body: { ok: false } }),
      log: (m) => logs.push(m),
    });
    expect(await status(ID, {} as Env)).toBeNull();
    expect(logs).toEqual(["request ledger lookup failed: 500"]);
  });

  it("a flood of ids stops reaching the Durable Object until the next window", async () => {
    const w = world();
    await w.row(BUILDING);
    const other = "theme-22222222-2222-4222-8222-222222222222";
    for (let i = 0; i < LEDGER_READS_PER_WINDOW + 5; i++) await w.status(other);
    expect(w.lookups()).toBe(LEDGER_READS_PER_WINDOW);
    expect((await w.status()).run).toBeNull(); // today's answer, not an error
    expect(w.logs.filter((l) => l.includes("read limit"))).toHaveLength(1);
    vi.setSystemTime(T0 + LEDGER_WINDOW_MS);
    expect((await w.status()).run).toEqual(waiting("generate"));
  });
});
