// #1108 PR 6: the small parts of a visitor's request, one by one: GitHub's run
// list and the four workflows, the site's list, the follow-up rules, the
// ledger's marks.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RouteLedger } from "../../src/lib/route-ledger.js";
import { shadowPrefix } from "../../src/pipeline/run-output.js";
import { GitHubApiError } from "../../src/publisher/github-app.js";
import { aOutputKey, followUpOf } from "../../src/theme-route/after.js";
import {
  findBuild,
  GITHUB_TIMEOUT_MS,
  gitHubHands,
  readCode,
  Unreadable,
  withDeadline,
} from "../../src/theme-route/github.js";
import { siteLists } from "../../src/theme-route/visitor-deps.js";
import { FakeDoState } from "../helpers/fakeDoState.js";
import { idOf, MIN, T0 } from "./world.js";

const ENV = {
  GH_OWNER: "o",
  GH_REPO: "r",
  GH_REF: "develop",
  GH_DISPATCH_PAT: "pat",
  DISPATCH_MODE: "live",
};
const run = (id: number, at: number, over: Record<string, unknown> = {}) => ({
  id,
  display_title: `theme-on-demand: X / ${idOf(1, "theme")}`,
  head_sha: "a".repeat(40),
  created_at: new Date(at).toISOString(),
  updated_at: new Date(at).toISOString(),
  status: "completed",
  conclusion: "success",
  ...over,
});
const hands = (pages: unknown[], env: Partial<typeof ENV> = {}) => {
  const asked: string[] = [];
  const github = gitHubHands(
    { ...ENV, ...env },
    null,
    async (url, init) => {
      asked.push(`${init?.method ?? "GET"} ${url}`);
      if (init?.method === "POST") return new Response(null, { status: 204 });
      const page = Number(new URL(url).searchParams.get("page"));
      return Response.json({ workflow_runs: pages[page - 1] ?? [] });
    },
    () => T0,
  );
  return { github, asked };
};

describe("GitHub's run list", () => {
  it("finds the exact id on a later page, and stops at the window's start", async () => {
    const other = Array.from({ length: 100 }, (_, i) =>
      run(i, T0, { display_title: `theme-on-demand: X / ${idOf(1, "theme")}0` }),
    );
    const { github, asked } = hands([other, [run(7, T0), run(8, T0 - 10 * MIN)]]);
    expect(await findBuild(github, idOf(1, "theme"), T0)).toMatchObject({ id: 7 });
    expect(asked).toHaveLength(2);
    const old = hands([[run(8, T0 - 10 * MIN)]]);
    expect(await findBuild(old.github, idOf(1, "theme"), T0)).toBeNull();
  });
  it("a list too long or of another shape throws: it is not `not found`", async () => {
    const full = Array.from({ length: 100 }, (_, i) => run(i, T0, { display_title: "x" }));
    await expect(findBuild(hands([full, full, full]).github, "x-1", T0)).rejects.toThrow(
      "too long",
    );
    await expect(findBuild(hands(["no list"]).github, "x-1", T0)).rejects.toThrow("shape");
    await expect(findBuild(hands([[{ id: 1 }]]).github, "x-1", T0)).rejects.toThrow("entry");
    await expect(findBuild(hands([], { GH_DISPATCH_PAT: "" }).github, "x-1", T0)).rejects.toThrow(
      "not set",
    );
  });
});

describe("what it may start", () => {
  it("four workflows, on develop, and nothing in dry-run mode", async () => {
    const { github, asked } = hands([]);
    for (const file of ["theme-on-demand.yml", "pages.yml", "tests.yml", "alert.yml"] as const)
      expect(await github.start(file, {})).toBe(true);
    expect(asked).toHaveLength(4);
    expect(await github.start("pages-rollback.yml" as never, {})).toBe(false);
    expect(await hands([], { DISPATCH_MODE: "dry-run" }).github.start("pages.yml", {})).toBe(false);
    expect(asked).toHaveLength(4);
  });
});

describe("a GitHub call that never ends", () => {
  /** As the real one: it ends only when its signal does. */
  const hangs = (_url: string, init?: RequestInit) =>
    new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    });
  it("ends at the deadline: a read throws `github_0`, a start is `not known`", async () => {
    const github = gitHubHands(ENV, null, withDeadline(hangs, 20), () => T0);
    const read = await github.runs("tests.yml", T0).catch(readCode);
    expect(read).toBe("github_0");
    expect(await github.start("tests.yml", {})).toBe(false);
  });
  it("has a limit by default; a caller's own stays", async () => {
    const seen: (AbortSignal | null | undefined)[] = [];
    const limited = withDeadline(async (_url, init) => {
      seen.push(init?.signal);
      return new Response("{}");
    });
    const { signal } = new AbortController();
    await limited("https://x.test", { method: "POST" });
    await limited("https://x.test", { signal });
    expect(seen[0]).toBeInstanceOf(AbortSignal);
    expect(seen[1]).toBe(signal);
    expect(GITHUB_TIMEOUT_MS).toBeLessThan(60_000); // a step's own limit
  });
  it("its code is a word, never a message", () => {
    expect(readCode(new GitHubApiError("GET /secret: HTTP 403", 403, false))).toBe("github_403");
    expect(readCode(new Unreadable("no_run"))).toBe("no_run");
    expect(readCode(new Error("secret"))).toBe("unexpected");
  });
});

it("the site's list: a slug, or an error that is not `absent`", async () => {
  const answer =
    (body: unknown, status = 200) =>
    async () =>
      Response.json(body, { status });
  expect(await siteLists(answer([{ slug: "a" }, null]), "a")).toBe(true);
  expect(await siteLists(answer([{ slug: "a-b" }]), "a")).toBe(false);
  await expect(siteLists(answer([], 503), "a")).rejects.toThrow("503");
  await expect(siteLists(answer({}), "a")).rejects.toThrow("shape");
});

describe("the follow-up, by the rules of theme-on-demand.yml", () => {
  const lineage = (depth: number, nodes: number, edges: number) => ({
    meta: { depth },
    nodes: Array(nodes).fill({}),
    edges: Array(edges).fill({}),
  });
  it.each([
    [1, 29, 9, false, "expand"],
    [1, 30, 4, true, "expand"],
    [1, 30, 5, false, null],
    [1, 30, 5, true, "arxiv-rebuild"],
    [2, 3, 1, false, null],
    [2, 3, 1, true, "arxiv-rebuild"],
  ])("depth %s, %s papers, %s links, truncated %s: %s", (d, n, e, cut, want) => {
    expect(followUpOf(lineage(d, n, e), { arxiv_html_truncated: cut })).toBe(want);
  });
  it("reads A's files where the pipeline puts them", () => {
    expect(aOutputKey("theme-x", "result.json")).toBe(
      `${shadowPrefix("shadow-0", "a-theme-x")}result.json`,
    );
  });
});

describe("the ledger's marks", () => {
  const ID = idOf(1, "theme");
  let ledger: RouteLedger;
  beforeEach(() => {
    vi.useFakeTimers({ now: T0, toFake: ["Date"] });
    ledger = new RouteLedger(new FakeDoState().storage as never);
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const call = async (op: string, body: Record<string, unknown> = {}) =>
    (await ledger.handle(op, { request_id: ID, epoch: 1, ...body })).body;
  const committed = async () => {
    await call("take", {
      theme: "Alpha Net",
      slug: "alpha-net",
      setting: { v: 1, mode: "cloudflare" },
    });
    await call("move", { from: "accepted", to: "committed", by: "other", commit: "a".repeat(40) });
  };
  it("of two callers that saw the same, one starts the workflow", async () => {
    await committed();
    const mark = { state: "committed", mark: "pages_start", seen: null };
    expect(await call("mark", mark)).toMatchObject({ ok: true, changed: true });
    expect(await call("mark", mark)).toMatchObject({ ok: true, changed: false });
    vi.setSystemTime(T0 + MIN);
    expect(await call("mark", { ...mark, seen: T0 })).toMatchObject({ changed: true });
    for (const bad of [
      { ...mark, mark: "x" },
      { ...mark, seen: "x" },
      { ...mark, epoch: 2 },
    ])
      expect((await call("mark", bad)).ok).toBe(false);
  });
  it.each(["after", "rebuild", "tests"])(
    "`%s` is for a visible row only, and does not make it open",
    async (name) => {
      await committed();
      const after = { mark: name, seen: null };
      expect(await call("mark", { ...after, state: "committed" })).toMatchObject({
        error: "not_open",
      });
      await call("move", { from: "committed", to: "visible" });
      expect(await call("mark", { ...after, state: "visible" })).toMatchObject({ changed: true });
      expect((await call("lookup")).row).toMatchObject({ expiresAt: expect.any(Number) });
      expect(
        await call("mark", { state: "visible", mark: "pages_start", seen: null }),
      ).toMatchObject({
        error: "not_open",
      });
    },
  );
  it("closed is due once after a told opening, for an hour, never after an untold one", async () => {
    const due = async () => (await call("state")).closed_due;
    await call("breaker_open", { reason: "x" });
    await call("breaker_close", { seq: 1, reason: "x" });
    expect(await due()).toBe(false);
    await call("breaker_open", { reason: "x" });
    await call("breaker_alerted", { seq: 3 });
    await call("breaker_close", { seq: 3, reason: "x" });
    expect(await due()).toBe(true);
    vi.setSystemTime(T0 + 60 * MIN);
    expect(await due()).toBe(false);
    vi.setSystemTime(T0 + MIN);
    await call("breaker_alerted", { seq: 4 });
    expect(await due()).toBe(false);
  });
  it("the theme's text is answered to the row's owner alone", async () => {
    await call("take", {
      theme: "Alpha Net",
      slug: "alpha-net",
      setting: { v: 1, mode: "cloudflare" },
    });
    expect((await call("heartbeat", { state: "accepted" })).theme).toBe("Alpha Net");
    for (const op of ["lookup", "state"])
      expect(JSON.stringify(await call(op))).not.toContain("Alpha Net");
    expect(JSON.stringify(await call("heartbeat", { state: "accepted", epoch: 2 }))).not.toContain(
      "Alpha Net",
    );
  });
});
