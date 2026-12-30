// #1108 PR 6 (design 57 §19.9.8 condition 1): which GitHub run releases a held
// canary, by the operator's route over the real ledger.

import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { productionThemeRouteBackend, QuotaCounter } from "../../src/durable/quota-object.js";
import { patReader } from "../../src/theme-route/github.js";
import { releaseProblem } from "../../src/theme-route/release.js";
import type { Env } from "../../src/types.js";
import { FakeDoState, namespaceOf } from "../helpers/fakeDoState.js";
import { THEMES } from "./world.js";

const sha = (c: string) => c.repeat(40);
const T = sha("a");
const TREE = sha("b");
const TESTED = sha("c");
const TESTED_TREE = sha("d");
const ID = "theme-11111111-1111-4111-8111-111111111111";
const KEY = "releases/shadow/x-v-1.json";
const LINEAGE = `${THEMES}alpha-net/lineage.json`;
const LIST = `${THEMES}themes-manifest.json`;
const item = (path: string, id: string, over = {}) => ({
  path,
  type: "blob",
  mode: "100644",
  sha: sha(id),
  ...over,
});

let github: Record<string, unknown>;
let manifest: Record<string, unknown>;
let state: FakeDoState;
beforeEach(() => {
  github = {
    "/actions/runs/7": {
      path: ".github/workflows/tests.yml",
      event: "workflow_dispatch",
      status: "completed",
      conclusion: "success",
      head_sha: TESTED,
    },
    "/actions/runs/7/jobs?per_page=100": {
      jobs: [
        { name: "test", conclusion: "success" },
        { name: "system", conclusion: "success" },
      ],
    },
    [`/git/commits/${T}`]: { tree: { sha: TREE }, parents: [{ sha: sha("0") }] },
    [`/git/commits/${TESTED}`]: { tree: { sha: TESTED_TREE }, parents: [{ sha: T }] },
    [`/git/trees/${TREE}?recursive=1`]: {
      tree: [
        item("data", "9", { type: "tree", mode: "040000" }),
        item("run.sh", "1", { mode: "100755" }),
        item(LIST, "2"),
      ],
      truncated: false,
    },
    [`/git/trees/${TESTED_TREE}?recursive=1`]: {
      tree: [
        item("data", "8", { type: "tree", mode: "040000" }),
        item("run.sh", "1", { mode: "100755" }),
        item(LIST, "3"),
        item(LINEAGE, "4"),
      ],
      truncated: false,
    },
  };
  manifest = {
    version_id: "v-1",
    base_tip: T,
    files: { [LIST]: { git_blob: sha("3") }, [LINEAGE]: { git_blob: sha("4") } },
  };
  state = new FakeDoState();
});
const ns = () => namespaceOf(new QuotaCounter(state.asState(), {}));
const edit = (path: string, over: Record<string, unknown>) => {
  github[path] = { ...(github[path] as object), ...over };
};
async function held() {
  const ledger = productionThemeRouteBackend(ns());
  const own = { request_id: ID, epoch: 1 };
  const setting = { v: 1, mode: "canary", slugs: ["alpha-net"] };
  await ledger("take", { ...own, slug: "alpha-net", theme: "Alpha Net", setting });
  await ledger("move", { ...own, from: "accepted", to: "building", t: T, tree: TREE });
  const version = { version_id: "v-1", manifest_key: KEY };
  await ledger("move", { ...own, from: "building", to: "verified", ...version });
  return ledger;
}
async function release(body: unknown = { request_id: ID, tests_run_id: 7 }) {
  const app = createApp({
    fetch: (() => Promise.reject(new Error("not used"))) as unknown as typeof fetch,
    quota: () => {
      throw new Error("not used");
    },
    themeRoute: () => productionThemeRouteBackend(ns()),
    releaseProblem: (env, version, runId) =>
      releaseProblem(
        {
          github: patReader(env, async (url) => {
            const body = github[url.slice("https://api.github.com/repos/o/r".length)];
            return body ? Response.json(body) : Response.json({}, { status: 404 });
          }),
          bucket: {
            get: async (key: string) =>
              key === KEY ? ({ text: async () => JSON.stringify(manifest) } as never) : null,
          },
        },
        version,
        runId,
      ),
  });
  const env = { GH_OWNER: "o", GH_REPO: "r", GH_DISPATCH_PAT: "pat", PUBLISHER_TOKEN: "t" };
  const res = await app.request(
    "/api/theme-route/release",
    {
      method: "POST",
      headers: { authorization: "Bearer t", "content-type": "application/json" },
      body: JSON.stringify(body),
    },
    env as unknown as Env,
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
const hold = async () =>
  (
    (await productionThemeRouteBackend(ns())("lookup", { request_id: ID })).body.row as {
      hold: boolean;
    }
  ).hold;

describe("release", () => {
  it("a green full test of exactly this version; again changes nothing", async () => {
    await held();
    expect(await release()).toMatchObject({ status: 200, body: { ok: true, changed: true } });
    expect(await hold()).toBe(false);
    expect(await release()).toMatchObject({ status: 200, body: { changed: false } });
  });

  const RUN = "/actions/runs/7";
  const TREE_PATH = `/git/trees/${TESTED_TREE}?recursive=1`;
  const treeWith =
    (...items: unknown[]) =>
    () =>
      edit(TREE_PATH, { tree: items });
  it.each([
    [
      "another workflow",
      () => edit(RUN, { path: ".github/workflows/x.yml" }),
      "not_a_full_test_run",
    ],
    ["a push's run", () => edit(RUN, { event: "push" }), "not_a_full_test_run"],
    ["still running", () => edit(RUN, { status: "in_progress" }), "tests_not_finished"],
    ["failed", () => edit(RUN, { conclusion: "failure" }), "tests_not_green"],
    [
      "without the system tests",
      () => edit(`${RUN}/jobs?per_page=100`, { jobs: [{ name: "test", conclusion: "success" }] }),
      "tests_not_green",
    ],
    [
      "on another base",
      () => edit(`/git/commits/${TESTED}`, { parents: [{ sha: sha("e") }] }),
      "tests_other_base",
    ],
    [
      "a merge",
      () => edit(`/git/commits/${TESTED}`, { parents: [{ sha: T }, { sha: sha("e") }] }),
      "tests_other_base",
    ],
    [
      "another content",
      treeWith(item("run.sh", "1", { mode: "100755" }), item(LIST, "3"), item(LINEAGE, "5")),
      "tests_other_files",
    ],
    [
      "a file less",
      treeWith(item("run.sh", "1", { mode: "100755" }), item(LIST, "3")),
      "tests_other_files",
    ],
    [
      "a changed test beside it",
      treeWith(item("run.sh", "6", { mode: "100755" }), item(LIST, "3"), item(LINEAGE, "4")),
      "tests_other_files",
    ],
  ])("refused: %s", async (_name, change, error) => {
    await held();
    change();
    expect(await release()).toEqual({ status: 409, body: { ok: false, error } });
    expect(await hold()).toBe(true);
  });

  it.each([
    ["an unknown run", () => delete github[RUN]],
    ["a cut-off tree", () => edit(TREE_PATH, { truncated: true })],
    ["another version's manifest", () => Object.assign(manifest, { version_id: "v-2" })],
  ])("can not be checked: %s", async (_name, change) => {
    await held();
    change();
    expect(await release()).toEqual({
      status: 503,
      body: { ok: false, error: "tests_unreadable" },
    });
    expect(await hold()).toBe(true);
  });

  it("only a row that waits, and only these two fields", async () => {
    expect((await release()).status).toBe(404);
    const ledger = await held();
    for (const body of [
      { request_id: ID },
      { request_id: ID, tests_run_id: "7" },
      { request_id: ID, tests_run_id: 7, version_id: "v-1" },
    ])
      expect((await release(body)).status).toBe(400);
    await ledger("move", {
      request_id: ID,
      epoch: 1,
      from: "verified",
      to: "github:pending",
      reason: "hold_expired",
    });
    expect(await release()).toMatchObject({ status: 409, body: { error: "not_waiting" } });
  });
});
