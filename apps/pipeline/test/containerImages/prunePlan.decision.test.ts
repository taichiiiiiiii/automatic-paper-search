/**
 * #1049 decision table: what is kept, what may be deleted, and when NOTHING is.
 * Each "guard" row fails if the named guard in prunePlan.ts is removed.
 */
import { describe, expect, it } from "vitest";
import {
  buildPlan,
  DEPLOY_BUSY_STATUSES,
  guardDeletion,
  type PruneOptions,
  type PrunePlan,
  readTagNames,
  tagTimeMs,
  validateOptions,
} from "../../src/containerImages/prunePlan.js";
import {
  type Calls,
  hex,
  imageRef,
  instancePage,
  type Measured,
  measured,
  OPTS,
  sourcesOf,
} from "./helpers.js";
import { standard, tagAt, world } from "./world.js";

async function plan(m: Measured, opts: PruneOptions = OPTS, over = {}): Promise<PrunePlan> {
  return buildPlan(sourcesOf(m, over), opts);
}
function ok(p: PrunePlan) {
  if (!p.ok) throw new Error(`expected a plan, got: ${p.reason}`);
  return p;
}
const refused = async (m: Measured, over = {}, opts: PruneOptions = OPTS): Promise<string> => {
  const p = await plan(m, opts, over);
  if (p.ok) throw new Error("expected a refusal");
  return p.reason;
};
const tagsOf = (xs: Array<{ tag: string }>): string[] => xs.map((x) => x.tag);

describe("keep / delete decisions (synthetic account: 12 tags, versions 1..10, live 10)", () => {
  // versions 1..10 -> digests c..l, so only tags 0 (a) and 1 (b) are unreferenced.
  it("deletes only the tags no kept version and no newest-N rule protects, oldest first", async () => {
    const p = ok(await plan(standard(), { keepTags: 3, keepVersions: 10, maxDelete: 20 }));
    expect(tagsOf(p.delete)).toEqual([tagAt(0), tagAt(1)]);
    expect(p.deferred).toEqual([]);
    expect(p.keep).toHaveLength(10);
  });

  it("keeps the live version's digest even when its tag is the OLDEST (guard: live)", async () => {
    // live version 10 points at tag 0's digest 'a'; versions 1..9 point at others.
    const m = standard();
    m.views["ver-10"] = {
      resources: {
        script_runtime: { containers: [{ images: { base: imageRef(hex("a")) } }] },
      },
    };
    const p = ok(await plan(m, { keepTags: 3, keepVersions: 5, maxDelete: 20 }));
    expect(tagsOf(p.keep)).toContain(tagAt(0));
    expect(p.delete.map((d) => d.digest)).not.toContain(hex("a"));
    expect(p.keep.find((k) => k.tag === tagAt(0))?.reasons).toContain("live");
  });

  it("reads the live version even if it is older than the newest N (guard: live outside window)", async () => {
    const m = standard({ live: 2 }); // live = v2 -> digest 'd' (tag 3)
    const p = ok(await plan(m, { keepTags: 3, keepVersions: 5, maxDelete: 20 }));
    expect(p.liveVersions).toEqual([2]);
    expect(tagsOf(p.keep)).toContain(tagAt(3));
    expect(p.delete.map((d) => d.tag)).not.toContain(tagAt(3));
  });

  it("keeps the digests of the newest keepVersions versions, not of older ones (guard: rollback window)", async () => {
    const p = ok(await plan(standard(), { keepTags: 3, keepVersions: 5, maxDelete: 20 }));
    // newest 5 versions = 6..10 -> digests h..l (tags 7..11). Versions 1..5 -> tags 2..6 are free.
    expect(tagsOf(p.delete)).toEqual([0, 1, 2, 3, 4, 5, 6].map(tagAt));
    expect(p.rollbackVersions).toEqual([10, 9, 8, 7, 6]);
  });

  it("keeps the newest keepTags tags even when no version names them (guard: newest tags)", async () => {
    const m = standard();
    m.views = { ...m.views };
    // Point every version at tag 0's digest: only the newest-N rule can save the others.
    for (const id of Object.keys(m.views))
      m.views[id] = {
        resources: { script_runtime: { containers: [{ images: { base: imageRef(hex("a")) } }] } },
      };
    const p = ok(await plan(m, { keepTags: 4, keepVersions: 5, maxDelete: 20 }));
    expect(tagsOf(p.keep).sort()).toEqual([0, 8, 9, 10, 11].map(tagAt).sort());
    expect(tagsOf(p.delete)).toEqual([1, 2, 3, 4, 5, 6, 7].map(tagAt));
  });

  it("protects by digest: a second tag with a kept digest is kept too (guard: digest-level)", async () => {
    const m = world({
      tags: { 0: "a", 1: "b", 2: "a", 3: "c", 4: "d", 5: "e", 6: "f" },
      versions: { 1: "f", 2: "f", 3: "f", 4: "f", 5: "f" },
      live: 5,
    });
    // tag 0 and tag 2 share digest 'a'; tag 2 is among the newest 5 -> tag 0 must stay.
    const p = ok(await plan(m, { keepTags: 5, keepVersions: 5, maxDelete: 20 }));
    expect(tagsOf(p.delete)).toEqual([tagAt(1)]);
    expect(tagsOf(p.keep)).toContain(tagAt(0));
  });

  it("a rollback version without a container resource protects nothing and is not an error", async () => {
    const m = standard();
    m.views["ver-1"] = { resources: { script_runtime: {} } };
    ok(await plan(m));
  });

  it("caps deletions per run and defers the rest, oldest first (guard: cap)", async () => {
    const p = ok(await plan(standard(), { keepTags: 3, keepVersions: 5, maxDelete: 2 }));
    expect(tagsOf(p.delete)).toEqual([tagAt(0), tagAt(1)]);
    expect(tagsOf(p.deferred)).toEqual([2, 3, 4, 5, 6].map(tagAt));
  });

  it("orders by the time inside the tag, not by list order", async () => {
    const m = standard();
    const first = m.images[0] as { tags: string[] };
    first.tags = [...first.tags].sort(); // alphabetical, another order than newest-first
    const a = ok(await plan(m, { keepTags: 3, keepVersions: 5, maxDelete: 20 }));
    first.tags = [...first.tags].reverse();
    const b = ok(await plan(m, { keepTags: 3, keepVersions: 5, maxDelete: 20 }));
    expect(a).toEqual(b);
    expect(tagTimeMs(tagAt(0))).toBe(1_780_000_000_000);
  });

  it("never lists a protected tag in delete or deferred, for any option combination", async () => {
    for (const keepTags of [3, 5, 8]) {
      for (const keepVersions of [5, 7, 10]) {
        const p = ok(await plan(standard(), { keepTags, keepVersions, maxDelete: 20 }));
        const kept = new Set(p.keep.map((k) => k.digest));
        for (const d of [...p.delete, ...p.deferred]) expect(kept.has(d.digest)).toBe(false);
        expect(p.keep.length + p.delete.length + p.deferred.length).toBe(12);
      }
    }
  });
});

describe("instances (guard: any instance that is not inactive stops the run)", () => {
  for (const state of ["running", "provisioning", "stopping", "stopped", "failed", "unhealthy"]) {
    it(`refuses when an instance is ${state}`, async () => {
      const m = standard({ instances: ["inactive", state] });
      expect(await refused(m)).toBe(`an instance is ${state}`);
    });
  }
  it("refuses an unknown state, a row without a state and a non-array", async () => {
    expect(await refused(standard({ instances: ["inactive", "hibernating"] }))).toMatch(
      /unknown state/,
    );
    const m = standard();
    m.instances = [{ name: "x" }];
    expect(await refused(m)).toMatch(/no state/);
    m.instances = { rows: [] } as unknown as Measured["instances"];
    expect(await refused(m)).toMatch(/instance list page is malformed/);
  });
  it("reads nothing else once a busy instance is seen", async () => {
    const calls: Calls = { names: [] };
    const m = standard({ instances: ["running"] });
    const p = await buildPlan(sourcesOf(m, {}, calls), OPTS);
    expect(p.ok).toBe(false);
    expect(calls.names).toEqual([
      ...DEPLOY_BUSY_STATUSES.map(() => "deployRuns"),
      "listApps",
      "listInstances",
    ]);
  });
  it("allows all-inactive and an empty instance list", async () => {
    ok(await plan(standard({ instances: ["inactive", "inactive", "inactive"] })));
    ok(await plan(standard({ instances: [] })));
  });
  it("refuses when the application is missing, duplicated or has no id", async () => {
    const m = standard();
    m.apps = [];
    expect(await refused(m)).toMatch(/application not found/);
    m.apps = [
      { id: "a", name: "paperpilot-pipeline-pipelinecontainer" },
      { id: "b", name: "paperpilot-pipeline-pipelinecontainer" },
    ];
    expect(await refused(m)).toMatch(/application not found/);
    m.apps = [{ id: "", name: "paperpilot-pipeline-pipelinecontainer" }];
    expect(await refused(m)).toMatch(/no id/);
  });
});

describe("instance list is read to its end (guard: pagination)", () => {
  it("follows next_page_token and finds a busy instance on a later page", async () => {
    const m = standard();
    m.instancePages = { p2: instancePage([{ name: "late", state: "running" }], null) };
    expect(await refused(m)).toBe("an instance is running");
  });
  it("accepts several all-inactive pages", async () => {
    const m = standard();
    m.instancePages = {
      p2: instancePage([{ name: "x", state: "inactive" }], "p3"),
      p3: instancePage([], null),
    };
    ok(await plan(m));
  });
  it("refuses a repeated token, an endless listing, a bad token and a malformed page", async () => {
    const m = standard();
    m.instancePages = { p2: instancePage([], "p2") };
    expect(await refused(m)).toMatch(/repeats a page token/);
    const calls: Calls = { names: [] };
    const endless = await buildPlan(
      sourcesOf(
        standard(),
        { listInstances: async (_id, t) => instancePage([], `t${t ?? ""}x`) },
        calls,
      ),
      OPTS,
    );
    expect(endless.ok).toBe(false);
    expect(endless.ok ? "" : endless.reason).toMatch(/too many pages/);
    m.instancePages = { p2: instancePage([], "") };
    expect(await refused(m)).toMatch(/page token is malformed/);
    m.instancePages = { p2: { instances: [], result_info: { per_page: 100 } } };
    expect(await refused(m)).toMatch(/page token is malformed/);
    m.instancePages = { p2: { instances: [] } };
    expect(await refused(m)).toMatch(/page is malformed/);
    m.instancePages = { p2: "nope" };
    expect(await refused(m)).toMatch(/page is malformed/);
  });
  it("a page that throws refuses (an incomplete listing is never accepted)", async () => {
    const m = standard();
    m.instancePages = { p2: instancePage([], null) };
    const p = await plan(m, OPTS, {
      listInstances: async (_id: string, t?: string) => {
        if (t !== undefined) throw new Error("net");
        return instancePage([], "p2");
      },
    });
    expect(p.ok).toBe(false);
  });
});

describe("a pipeline-deploy run stops the prune (guard: deploy busy)", () => {
  for (const status of DEPLOY_BUSY_STATUSES) {
    it(`refuses when a run is ${status}, before reading anything else`, async () => {
      const m = standard();
      m.deploy = { [status]: { total_count: 1, workflow_runs: [{ id: 1 }] } };
      const calls: Calls = { names: [] };
      const p = await buildPlan(sourcesOf(m, {}, calls), OPTS);
      expect(p.ok).toBe(false);
      expect(p.ok ? "" : p.reason).toBe(`a pipeline-deploy run is ${status}`);
      expect(calls.names.every((n) => n === "deployRuns")).toBe(true);
    });
  }
  it("asks for exactly in_progress, queued, waiting, requested and pending", () => {
    expect([...DEPLOY_BUSY_STATUSES].sort()).toEqual(
      ["in_progress", "pending", "queued", "requested", "waiting"].sort(),
    );
  });
  it("refuses when one status cannot be read, whichever it is", async () => {
    for (const bad of DEPLOY_BUSY_STATUSES) {
      const p = await plan(standard(), OPTS, {
        deployRuns: async (st: string) => {
          if (st === bad) throw new Error("403 SECRET-TEXT");
          return { total_count: 0, workflow_runs: [] };
        },
      });
      expect(p.ok).toBe(false);
      expect(JSON.stringify(p)).not.toContain("SECRET-TEXT");
    }
  });
  it("refuses a malformed answer (no count, negative, runs listed with count 0, not an object)", async () => {
    for (const body of [
      {},
      "x",
      null,
      [],
      { total_count: "0", workflow_runs: [] },
      { total_count: -1, workflow_runs: [] },
      { total_count: 0 },
      { total_count: 0, workflow_runs: [{ id: 1 }] },
      { total_count: 0.5, workflow_runs: [] },
    ]) {
      const p = await plan(standard(), OPTS, { deployRuns: async () => body });
      expect(p.ok, JSON.stringify(body)).toBe(false);
    }
  });
  it("allows the plan when every status has no run", async () => {
    ok(await plan(standard()));
  });
});

describe("guardDeletion: re-checked right before each deletion (guard: per-deletion)", () => {
  const target = { tag: tagAt(0), digest: hex("a") };
  const g = (m: Measured, over = {}, opts: PruneOptions = OPTS) =>
    guardDeletion(sourcesOf(m, over), opts, target);
  it("passes for an unprotected tag with its planned digest", async () => {
    expect(await g(standard())).toEqual({ ok: true });
  });
  it("refuses a deploy run that started after the plan", async () => {
    const m = standard();
    m.deploy = { queued: { total_count: 1, workflow_runs: [{ id: 1 }] } };
    expect(await g(m)).toEqual({ ok: false, reason: "a pipeline-deploy run is queued" });
  });
  it("refuses a busy instance that appeared after the plan", async () => {
    expect(await g(standard({ instances: ["running"] }))).toMatchObject({ ok: false });
  });
  it("refuses when the live version now names the digest", async () => {
    const m = standard();
    m.views["ver-10"] = {
      resources: { script_runtime: { containers: [{ images: { base: imageRef(hex("a")) } }] } },
    };
    expect(await g(m)).toEqual({ ok: false, reason: "the image is protected by a version now" });
  });
  it("refuses when a rollback version now names the digest", async () => {
    const m = standard();
    m.views["ver-9"] = {
      resources: { script_runtime: { containers: [{ images: { base: imageRef(hex("a")) } }] } },
    };
    expect(await g(m)).toMatchObject({ ok: false });
  });
  it("refuses when the tag's digest changed or cannot be read", async () => {
    expect(await g(standard(), { tagDigest: async () => hex("z") })).toMatchObject({ ok: false });
    expect(
      await g(standard(), {
        tagDigest: async () => {
          throw new Error("x");
        },
      }),
    ).toMatchObject({ ok: false });
  });
  it("refuses when the live/rollback reads fail", async () => {
    for (const name of ["listVersions", "liveDeployment", "viewVersion", "deployRuns"]) {
      const r = await g(standard(), { [name]: () => Promise.reject(new Error("net")) });
      expect(r.ok, name).toBe(false);
    }
  });
});

describe("rollback version whose image is not in the tag list (guard: rollback digest)", () => {
  it("refuses, naming the version and the digest", async () => {
    const m = standard();
    // version 5 (inside the window of 10) names a digest that no tag has
    m.views["ver-5"] = {
      resources: { script_runtime: { containers: [{ images: { base: imageRef(hex("9")) } }] } },
    };
    const r = await refused(m);
    expect(r).toMatch(/^version 5 names an image that is not in the tag list \(sha256:/);
  });
  it("does not refuse when that version is outside the rollback window", async () => {
    const m = standard();
    m.views["ver-1"] = {
      resources: { script_runtime: { containers: [{ images: { base: imageRef(hex("9")) } }] } },
    };
    ok(await plan(m, { keepTags: 3, keepVersions: 5, maxDelete: 20 }));
  });
  it("does not block the measured account today (all ten versions are in the tag list)", async () => {
    ok(await plan(measured()));
  });
});

describe("one tag per digest per run (guard: one tag per image)", () => {
  it("deletes the oldest tag of a shared digest and defers the others", async () => {
    // tags 0, 1, 2 share digest 'a'; tag 3 has 'd'; versions and the newest 3 tags hold g, h, i
    const m = world({
      tags: { 0: "a", 1: "a", 2: "a", 3: "d", 4: "g", 5: "h", 6: "i" },
      versions: { 1: "g", 2: "h", 3: "i", 4: "i", 5: "i" },
      live: 5,
    });
    const p = ok(await plan(m, { keepTags: 3, keepVersions: 5, maxDelete: 20 }));
    expect(tagsOf(p.delete)).toEqual([tagAt(0), tagAt(3)]);
    expect(p.deferred.map((d) => [d.tag, d.why])).toEqual([
      [tagAt(1), "same-digest"],
      [tagAt(2), "same-digest"],
    ]);
  });
  it("counts a shared digest once against the cap", async () => {
    const m = world({
      tags: { 0: "a", 1: "a", 2: "b", 3: "c", 4: "g", 5: "h", 6: "i" },
      versions: { 1: "g", 2: "h", 3: "i", 4: "i", 5: "i" },
      live: 5,
    });
    const p = ok(await plan(m, { keepTags: 3, keepVersions: 5, maxDelete: 2 }));
    expect(tagsOf(p.delete)).toEqual([tagAt(0), tagAt(2)]);
    expect(p.deferred.map((d) => [d.tag, d.why])).toEqual([
      [tagAt(1), "same-digest"],
      [tagAt(3), "cap"],
    ]);
  });
});

describe("readTagNames", () => {
  it("returns the listed tags or a reason", async () => {
    const m = standard();
    const t = await readTagNames(sourcesOf(m));
    expect(Array.isArray(t) && t.length).toBe(12);
    const bad = await readTagNames(sourcesOf(m, { listImages: async () => ({}) }));
    expect(Array.isArray(bad)).toBe(false);
  });
});

describe("unreadable, partial or unexpected input means nothing is deleted", () => {
  const boom = () => Promise.reject(new Error("boom with SECRET-TEXT"));
  const sources = [
    "listImages",
    "tagDigest",
    "listVersions",
    "liveDeployment",
    "viewVersion",
    "listApps",
    "listInstances",
    "deployRuns",
  ] as const;
  for (const name of sources) {
    it(`${name} throws -> refused, and the reason does not carry the error text`, async () => {
      const p = await plan(standard(), OPTS, { [name]: boom });
      expect(p.ok).toBe(false);
      expect(JSON.stringify(p)).not.toContain("SECRET-TEXT");
    });
  }

  it("refuses an image list that is not an array / lacks the repository / lists it twice / has no tags", async () => {
    const m = standard();
    const good = m.images;
    m.images = { not: "a list" } as unknown as Measured["images"];
    expect(await refused(m)).toMatch(/not an array/);
    m.images = [{ name: "other", tags: ["wrangler-abcd"] }];
    expect(await refused(m)).toMatch(/not found exactly once/);
    m.images = [...(good as []), ...(good as [])];
    expect(await refused(m)).toMatch(/not found exactly once/);
    m.images = [{ name: "paperpilot-pipeline-pipelinecontainer-base", tags: [] }];
    expect(await refused(m)).toMatch(/empty/);
  });

  it("refuses a tag that is not wrangler-<base36>, a non-string tag and a duplicate", async () => {
    for (const bad of ["latest", "wrangler-", "Wrangler-abcd", "wrangler-AB12", 42, null]) {
      const m = standard();
      (m.images[0] as { tags: unknown[] }).tags.push(bad);
      expect(await refused(m)).toMatch(/unexpected tag name/);
    }
    const m = standard();
    (m.images[0] as { tags: string[] }).tags.push(tagAt(3));
    expect(await refused(m)).toMatch(/duplicate tag/);
  });

  it("refuses a malformed tag digest", async () => {
    for (const bad of [
      "",
      "sha256:abc",
      `sha512:${"a".repeat(64)}`,
      `sha256:${"A".repeat(64)}`,
      undefined,
    ]) {
      const m = standard();
      expect(await refused(m, { tagDigest: async () => bad as string })).toMatch(
        /digest is malformed/,
      );
    }
  });

  it("refuses when the live digest is not among the tags (partial or wrong list)", async () => {
    const m = standard();
    m.views["ver-10"] = {
      resources: { script_runtime: { containers: [{ images: { base: imageRef(hex("9")) } }] } },
    };
    expect(await refused(m)).toMatch(/live image digest is not in the tag list/);
  });

  it("refuses when a live version names no image or is not in the version list", async () => {
    const m = standard();
    m.views["ver-10"] = { resources: { script_runtime: {} } };
    expect(await refused(m)).toMatch(/live version names no image/);
    const n = standard();
    n.deployment = { versions: [{ version_id: "ver-99", percentage: 100 }] };
    expect(await refused(n)).toMatch(/live version is not in the list/);
  });

  it("refuses odd deployments: none, percentages not 100, bad rows", async () => {
    const m = standard();
    m.deployment = { versions: [] };
    expect(await refused(m)).toMatch(/no versions/);
    m.deployment = { versions: [{ version_id: "ver-10", percentage: 60 }] };
    expect(await refused(m)).toMatch(/100/);
    m.deployment = { versions: [{ version_id: "ver-10", percentage: "100" as unknown as number }] };
    expect(await refused(m)).toMatch(/malformed/);
    m.deployment = [] as unknown as Measured["deployment"];
    expect(await refused(m)).toMatch(/no versions/);
  });

  it("keeps both versions of a gradual rollout", async () => {
    const m = standard();
    m.deployment = {
      versions: [
        { version_id: "ver-10", percentage: 90 },
        { version_id: "ver-4", percentage: 10 },
      ],
    };
    const p = ok(await plan(m, { keepTags: 3, keepVersions: 5, maxDelete: 20 }));
    expect([...p.liveVersions].sort((a, b) => a - b)).toEqual([4, 10]);
    expect(tagsOf(p.keep)).toContain(tagAt(5)); // v4 -> 'f' -> tag 5
  });

  it("refuses odd version lists and views", async () => {
    const dup = standard();
    dup.versions.push({ id: "ver-3", number: 99 });
    expect(await refused(dup)).toMatch(/duplicate version id/);
    const num = standard();
    num.versions.push({ id: "other", number: 3 });
    expect(await refused(num)).toMatch(/duplicate version number/);
    const empty = standard();
    empty.versions = [];
    expect(await refused(empty)).toMatch(/empty/);
    const noNumber = standard();
    noNumber.versions.push({ id: "x" } as unknown as Measured["versions"][number]);
    expect(await refused(noNumber)).toMatch(/no id or number/);

    for (const bad of [
      null,
      "text",
      {},
      { resources: {} },
      { resources: { script_runtime: { containers: "no" } } },
      { resources: { script_runtime: { containers: [{}] } } },
      { resources: { script_runtime: { containers: [{ images: { base: "nginx:latest" } }] } } },
      {
        resources: {
          script_runtime: {
            containers: [{ images: { base: "registry.cloudflare.com/x/y@sha256:12" } }],
          },
        },
      },
    ]) {
      const m = standard();
      m.views["ver-7"] = bad;
      expect(await refused(m)).toBeTruthy();
    }
  });

  it("ignores a version image of another repository (not managed here) without protecting anything", async () => {
    const m = standard();
    m.views["ver-1"] = {
      resources: {
        script_runtime: { containers: [{ images: { base: imageRef(hex("a"), "other-repo") } }] },
      },
    };
    const p = ok(await plan(m, { keepTags: 3, keepVersions: 10, maxDelete: 20 }));
    expect(tagsOf(p.delete)).toContain(tagAt(0));
  });
});

describe("option limits (guard: floors and ceiling)", () => {
  it("rejects values a typo could turn into a mass deletion", () => {
    expect(validateOptions(OPTS)).toBeNull();
    expect(validateOptions({ ...OPTS, keepTags: 2 })).toMatch(/keep-tags/);
    expect(validateOptions({ ...OPTS, keepTags: 0 })).toMatch(/keep-tags/);
    expect(validateOptions({ ...OPTS, keepVersions: 4 })).toMatch(/keep-versions/);
    // wrangler lists at most 10 versions, so more has no effect: reject it
    expect(validateOptions({ ...OPTS, keepVersions: 11 })).toMatch(/keep-versions/);
    expect(validateOptions({ ...OPTS, keepVersions: 100 })).toMatch(/keep-versions/);
    expect(validateOptions({ ...OPTS, keepVersions: 10 })).toBeNull();
    expect(validateOptions({ ...OPTS, maxDelete: 0 })).toMatch(/max-delete/);
    expect(validateOptions({ ...OPTS, maxDelete: 21 })).toMatch(/max-delete/);
    expect(validateOptions({ ...OPTS, maxDelete: 1.5 })).toMatch(/max-delete/);
    expect(validateOptions({ ...OPTS, keepTags: Number.NaN })).toMatch(/keep-tags/);
  });
  it("buildPlan refuses bad options before reading anything", async () => {
    const calls: Calls = { names: [] };
    const p = await buildPlan(sourcesOf(standard(), {}, calls), { ...OPTS, keepTags: 1 });
    expect(p.ok).toBe(false);
    expect(calls.names).toEqual([]);
  });
});

describe("the measured account (2026-12-28)", () => {
  it("keeps the live digest, the three version digests and the newest tags; deletes the 5 oldest", async () => {
    const m = measured();
    const p = ok(await plan(m));
    expect(p.liveVersions).toEqual([83]);
    expect(p.rollbackVersions).toHaveLength(10);
    expect(p.keep.map((k) => k.tag)).toEqual([
      "wrangler-my5x2sfn",
      "wrangler-my5tl3ju",
      "wrangler-my5k1jwa",
      "wrangler-my4kabhz",
      "wrangler-my49ypao",
    ]);
    expect(p.keep.find((k) => k.tag === "wrangler-my5x2sfn")?.reasons).toContain("live");
    expect(p.delete.map((d) => d.tag)).toEqual([
      "wrangler-mxyuhvn4",
      "wrangler-mxyyk0d3",
      "wrangler-mxz0gnek",
      "wrangler-mxz1jstp",
      "wrangler-mxz5r8om",
    ]);
    expect(p.deferred).toHaveLength(12);
  });
});
