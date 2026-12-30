/**
 * design 57 §2.4-1 / §3.4 / §11 I2 (#785): the GitHub promote as_of race,
 * reproduced against real git repositories with the real aggregate builders
 * (generateThemesManifest, computeThemeQuality, buildLineageQuality) run
 * in-process on the promoted tree — the same three steps
 * `refreshCommandsFor("themes")` spawns.
 *
 *  - two overlapping runs: A frozen 10:00, B frozen 10:03 and promoted first;
 *    A promoted later. Old rule (as_of = A's freeze time) blocks B's row
 *    (`timestamp_not_future`); the new rule (max with the tip's as_of) does not.
 *  - three runs with a retry: A's first push loses to B, and C promotes before
 *    A's second attempt. Re-reading tip_as_of on every attempt keeps B's and
 *    C's rows passing; an as_of decided once before the loop blocks them.
 *  - non-overlapping runs publish byte-identical trees under both rules.
 *  - a future freeze time is refused; a future tip as_of only warns.
 *
 * Finding for design 57 §15: in this path the blocked row is PUBLISHED —
 * nothing in promote itself refuses it (the validate table may or may not;
 * the injected validate hook here is a no-op).
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildManifest,
  manifestPayload,
  parseTime,
} from "../../src/lineage/quality/buildLineageQuality.js";
import { writeThemeQuality } from "../../src/lineage/theme/computeThemeQuality.js";
import { writeManifest } from "../../src/lineage/theme/generateThemesManifest.js";
import { createGitAdapter, git } from "../../src/release/git/gitAdapter.js";
import {
  assertCandidateNotMaskedByOverlap,
  candidateGeneratedAts,
  type PromoteOptions,
  PromotionError,
  promote,
  type RefreshSharedOutputsFn,
} from "../../src/release/promote.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const POLICY = readFileSync(join(REPO, "data/config/lineage-quality-policy-v1.json"), "utf8");
const SAMPLE_LINEAGE = readFileSync(
  join(REPO, "data/published/themes/flash-attention/lineage.json"),
  "utf8",
);

const GIT_ENV = {
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};
const adapter = createGitAdapter();
const g = (cwd: string, args: string[]) => git(adapter, cwd, args, { env: GIT_ENV });

const PUB = "data/published";
const THEMES = `${PUB}/themes`;
const QUALITY = `${PUB}/lineage-quality-v1.json`;
const NOW = new Date("2026-12-21T10:06:00Z");

function lineageFor(slug: string, generatedAt: string): string {
  const doc = JSON.parse(SAMPLE_LINEAGE) as { meta: Record<string, unknown> };
  doc.meta = { ...doc.meta, slug, generated_at: generatedAt };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/** The three aggregates, exactly like refreshCommandsFor("themes") with `asOf`. */
function refreshAggregates(tree: string, asOf: string): void {
  const themesDir = join(tree, THEMES);
  writeManifest(themesDir);
  writeThemeQuality({ themesDir, now: parseTime(asOf) });
  const manifest = buildManifest({
    docsRoot: join(tree, PUB),
    asOf,
    fixtures: { collections: [] },
    policy: JSON.parse(POLICY),
  });
  writeFileSync(join(tree, QUALITY), manifestPayload(manifest));
}

/** New rule: the as_of promote hands to the hook. */
const newRuleRefresh: RefreshSharedOutputsFn = ({ tree, asOf }) => refreshAggregates(tree, asOf);
/** Pre-#785 rule: as_of = the run's own freeze time, whatever the tip says. */
const oldRuleRefresh =
  (freeze: string): RefreshSharedOutputsFn =>
  ({ tree }) =>
    refreshAggregates(tree, freeze);
/** "max computed once before the loop": the first as_of is reused on retries. */
function onceRefresh(): RefreshSharedOutputsFn {
  let first: string | undefined;
  return ({ tree, asOf }) => {
    first ??= asOf;
    refreshAggregates(tree, first);
  };
}

interface World {
  base: string;
  remote: string;
  seed: string;
}
let world: World;

function seedWorld(tipAsOf: string): World {
  const base = mkdtempSync(join(tmpdir(), "paperpilot-asof-race-"));
  const remote = join(base, "remote.git");
  mkdirSync(remote);
  g(remote, ["init", "--bare", "--initial-branch=develop"]);
  const seedDir = join(base, "seed");
  mkdirSync(seedDir);
  g(seedDir, ["init", "--initial-branch=develop"]);
  g(seedDir, ["remote", "add", "origin", remote]);
  mkdirSync(join(seedDir, "data/config"), { recursive: true });
  writeFileSync(join(seedDir, "data/config/lineage-quality-policy-v1.json"), POLICY);
  writeFileSync(
    join(seedDir, "data/config/lineage-audit-fixtures-v1.json"),
    '{"collections": []}\n',
  );
  // #1108: promote reads the tip's block list; an empty one changes nothing.
  writeFileSync(
    join(seedDir, "data/config/theme_suppressions.json"),
    '{"schema":"paperpilot-theme-suppressions-v1","suppressions":[]}\n',
  );
  mkdirSync(join(seedDir, THEMES, "existing-theme"), { recursive: true });
  writeFileSync(join(seedDir, PUB, "conferences.json"), "[]\n");
  writeFileSync(
    join(seedDir, THEMES, "existing-theme", "lineage.json"),
    lineageFor("existing-theme", "2026-12-21T08:00:00.000Z"),
  );
  refreshAggregates(seedDir, tipAsOf);
  g(seedDir, ["add", "."]);
  g(seedDir, ["commit", "-m", "seed"]);
  g(seedDir, ["push", "-u", "origin", "develop"]);
  return { base, remote, seed: g(seedDir, ["rev-parse", "HEAD"]) };
}

interface Run {
  slug: string;
  freeze: string;
  checkout: string;
  candidate: string;
}

/** A run that generated `slug` at `generatedAt` and froze at `freeze`, based on the seed. */
function makeRun(w: World, slug: string, generatedAt: string, freeze: string): Run {
  const checkout = join(w.base, `checkout-${slug}`);
  g(w.base, ["clone", "-q", w.remote, checkout]);
  const candidate = join(w.base, `candidate-${slug}`);
  mkdirSync(join(candidate, THEMES, slug), { recursive: true });
  writeFileSync(join(candidate, THEMES, slug, "lineage.json"), lineageFor(slug, generatedAt));
  return { slug, freeze, checkout, candidate };
}

function promoteRun(w: World, run: Run, extra: Partial<PromoteOptions> = {}) {
  return promote({
    kind: "themes",
    candidateDir: run.candidate,
    commitMessage: `data(themes): ${run.slug}`,
    allowedPaths: [`${THEMES}/${run.slug}`],
    git: adapter,
    cwd: run.checkout,
    promoteAsOf: run.freeze,
    promoteBaseSha: w.seed,
    promoteMaxAttempts: 3,
    promoteNoSleep: true,
    refreshSharedOutputs: newRuleRefresh,
    validatePromotedTree: () => {},
    now: () => NOW,
    log: () => {},
    tmpDir: w.base,
    ...extra,
  });
}

function remoteFile(w: World, path: string): string {
  return g(w.base, ["--git-dir", w.remote, "show", `develop:${path}`]);
}

interface Row {
  collection_id: string;
  publication_tier: string;
  audit: { evaluated_at: string; checks: Array<{ name: string; status: string }> };
}
function row(qualityText: string, slug: string): Row {
  const q = JSON.parse(qualityText) as { collections: Row[] };
  const r = q.collections.find((c) => c.collection_id === `theme:${slug}`);
  if (!r) throw new Error(`no row for ${slug}`);
  return r;
}
const timestampStatus = (r: Row) =>
  r.audit.checks.find((c) => c.name === "timestamp_not_future")?.status;

beforeEach(() => {
  world = seedWorld("2026-12-21T09:00:00Z");
});
afterEach(() => {
  rmSync(world.base, { recursive: true, force: true });
});

describe("design 57 §2.4-1: overlapping runs (A frozen 10:00, B frozen 10:03 promoted first)", () => {
  it("the old rule (as_of = A's freeze) publishes B's theme as blocked", async () => {
    const a = makeRun(world, "theme-a", "2026-12-21T09:59:00.000Z", "2026-12-21T10:00:00Z");
    const b = makeRun(world, "theme-b", "2026-12-21T10:02:00.000Z", "2026-12-21T10:03:00Z");
    await promoteRun(world, b);
    await promoteRun(world, a, { refreshSharedOutputs: oldRuleRefresh(a.freeze) });
    const q = remoteFile(world, QUALITY);
    expect(JSON.parse(q).as_of).toBe("2026-12-21T10:00:00Z");
    expect(timestampStatus(row(q, "theme-b"))).toBe("failed");
    expect(row(q, "theme-b").publication_tier).toBe("blocked");
  });

  it("the new rule (max with the tip's as_of) keeps B's theme passing", async () => {
    const a = makeRun(world, "theme-a", "2026-12-21T09:59:00.000Z", "2026-12-21T10:00:00Z");
    const b = makeRun(world, "theme-b", "2026-12-21T10:02:00.000Z", "2026-12-21T10:03:00Z");
    expect((await promoteRun(world, b)).asOf).toBe("2026-12-21T10:03:00Z");
    const ra = await promoteRun(world, a);
    expect(ra.asOf).toBe("2026-12-21T10:03:00Z");
    expect(ra.asOfInputs).toEqual({
      event_time: "2026-12-21T10:00:00Z",
      tip_as_of: "2026-12-21T10:03:00Z",
    });
    const q = remoteFile(world, QUALITY);
    expect(JSON.parse(q).as_of).toBe("2026-12-21T10:03:00Z");
    for (const slug of ["theme-a", "theme-b", "existing-theme"]) {
      expect(timestampStatus(row(q, slug))).toBe("passed");
      expect(row(q, slug).publication_tier).not.toBe("blocked");
    }
    // B1: _quality.json is pinned to the same as_of
    expect(JSON.parse(remoteFile(world, `${THEMES}/_quality.json`)).generated_at).toBe(
      "2026-12-21T10:03:00+00:00",
    );
  });

  it("G7 stays strict: a candidate whose generated_at is after its own freeze is still blocked", async () => {
    const late = makeRun(world, "theme-late", "2026-12-21T10:01:30.000Z", "2026-12-21T10:00:00Z");
    const r = await promoteRun(world, late);
    expect(r.asOf).toBe("2026-12-21T10:00:00Z"); // generated_at never moves as_of
    expect(timestampStatus(row(remoteFile(world, QUALITY), "theme-late"))).toBe("failed");
  });
});

describe("design 57 §11 I2: three runs with a CAS retry (tip_as_of re-read on every attempt)", () => {
  async function threeRuns(refresh: RefreshSharedOutputsFn) {
    const a = makeRun(world, "theme-a", "2026-12-21T09:59:00.000Z", "2026-12-21T10:00:00Z");
    const b = makeRun(world, "theme-b", "2026-12-21T10:02:00.000Z", "2026-12-21T10:03:00Z");
    const c = makeRun(world, "theme-c", "2026-12-21T10:04:00.000Z", "2026-12-21T10:05:00Z");
    let attempts = 0;
    const seen: string[] = [];
    const result = await promoteRun(world, a, {
      promoteNoSleep: false,
      refreshSharedOutputs: (ctx) => {
        seen.push(ctx.asOf);
        return refresh(ctx);
      },
      // B promotes while A validates its first attempt → A's push is not a fast-forward.
      validatePromotedTree: async () => {
        attempts += 1;
        if (attempts === 1) await promoteRun(world, b);
      },
      // C (frozen after A) promotes before A's second attempt.
      sleep: async () => {
        if (attempts === 1) await promoteRun(world, c);
      },
    });
    return { result, seen, attempts };
  }

  it("re-reading the tip each attempt keeps B's and C's rows passing", async () => {
    const { result, seen, attempts } = await threeRuns(newRuleRefresh);
    expect(attempts).toBe(2);
    expect(seen).toEqual(["2026-12-21T10:00:00Z", "2026-12-21T10:05:00Z"]);
    expect(result.asOf).toBe("2026-12-21T10:05:00Z");
    const q = remoteFile(world, QUALITY);
    for (const slug of ["theme-a", "theme-b", "theme-c", "existing-theme"]) {
      expect(timestampStatus(row(q, slug))).toBe("passed");
    }
  });

  it("an as_of decided once before the loop would block B's and C's rows", async () => {
    await threeRuns(onceRefresh());
    const q = remoteFile(world, QUALITY);
    expect(JSON.parse(q).as_of).toBe("2026-12-21T10:00:00Z");
    expect(timestampStatus(row(q, "theme-b"))).toBe("failed");
    expect(timestampStatus(row(q, "theme-c"))).toBe("failed");
    expect(row(q, "theme-c").publication_tier).toBe("blocked");
  });
});

describe("non-overlapping runs are byte-identical under the old and the new rule", () => {
  it("same promoted tree (every file, incl. the three aggregates)", async () => {
    const trees: string[] = [];
    for (const rule of ["old", "new"] as const) {
      const w = seedWorld("2026-12-21T09:00:00Z");
      try {
        const a = makeRun(w, "theme-a", "2026-12-21T09:59:00.000Z", "2026-12-21T10:00:00Z");
        const r = await promoteRun(w, a, {
          refreshSharedOutputs: rule === "old" ? oldRuleRefresh(a.freeze) : newRuleRefresh,
        });
        expect(r.changed).toBe(true);
        trees.push(g(w.base, ["--git-dir", w.remote, "rev-parse", "develop^{tree}"]));
      } finally {
        rmSync(w.base, { recursive: true, force: true });
      }
    }
    expect(trees[1]).toBe(trees[0]);
  });
});

describe("design 57 §3.4 clock skew (publish only)", () => {
  it("refuses a freeze time more than 120 s in the future and pushes nothing", async () => {
    const a = makeRun(world, "theme-a", "2026-12-21T09:59:00.000Z", "2026-12-21T10:08:01Z");
    await expect(promoteRun(world, a)).rejects.toThrow(PromotionError);
    await expect(promoteRun(world, a)).rejects.toThrow(/in the future/);
    expect(g(world.base, ["--git-dir", world.remote, "rev-parse", "develop"])).toBe(world.seed);
    const ok = makeRun(world, "theme-ok", "2026-12-21T09:59:00.000Z", "2026-12-21T10:08:00Z");
    expect((await promoteRun(world, ok)).asOf).toBe("2026-12-21T10:08:00Z");
  });

  it("a future tip as_of only warns, and the rule still applies", async () => {
    rmSync(world.base, { recursive: true, force: true });
    world = seedWorld("2026-12-21T12:00:00Z");
    const a = makeRun(world, "theme-a", "2026-12-21T09:59:00.000Z", "2026-12-21T10:00:00Z");
    const lines: string[] = [];
    const r = await promoteRun(world, a, { log: (l) => lines.push(l) });
    expect(r.asOf).toBe("2026-12-21T12:00:00Z");
    expect(lines.some((l) => l.startsWith("::warning::") && /continuing/.test(l))).toBe(true);
  });

  it("an unreadable tip as_of warns and falls back to the freeze time (pre-#785 behaviour)", async () => {
    const writer = join(world.base, "writer");
    g(world.base, ["clone", "-q", world.remote, writer]);
    writeFileSync(join(writer, QUALITY), '{"as_of": 5}\n');
    g(writer, ["commit", "-qam", "break as_of"]);
    g(writer, ["push", "-q", "origin", "develop"]);
    const a = makeRun(world, "theme-a", "2026-12-21T09:59:00.000Z", "2026-12-21T10:00:00Z");
    const lines: string[] = [];
    const r = await promoteRun(world, a, { log: (l) => lines.push(l) });
    expect(r.asOf).toBe("2026-12-21T10:00:00Z");
    expect(r.asOfInputs.tip_as_of).toBeNull();
    // #787 review: an ::error:: annotation, not a failure.
    expect(
      lines.some((l) => l.startsWith("::error::") && /ignoring the tip's unreadable/.test(l)),
    ).toBe(true);
  });
});

describe("#787 review: G7 stays strict when the tip's as_of lifts as_of (overlap)", () => {
  it("refuses a candidate generated after its own freeze but not after the tip's as_of", async () => {
    const b = makeRun(world, "theme-b", "2026-12-21T10:02:00.000Z", "2026-12-21T10:03:00Z");
    await promoteRun(world, b);
    const afterB = g(world.base, ["--git-dir", world.remote, "rev-parse", "develop"]);
    // A froze at 10:00 but its lineage says 10:01:30 (a clock or freeze bug).
    const a = makeRun(world, "theme-a", "2026-12-21T10:01:30.000Z", "2026-12-21T10:00:00Z");
    await expect(promoteRun(world, a)).rejects.toThrow(/design 57 G7/);
    expect(g(world.base, ["--git-dir", world.remote, "rev-parse", "develop"])).toBe(afterB);
  });

  it("the same candidate without the overlap is published blocked, as before (unchanged)", async () => {
    const a = makeRun(world, "theme-a", "2026-12-21T10:01:30.000Z", "2026-12-21T10:00:00Z");
    const r = await promoteRun(world, a);
    expect(r.asOf).toBe("2026-12-21T10:00:00Z");
    expect(row(remoteFile(world, QUALITY), "theme-a").publication_tier).toBe("blocked");
  });

  it("a sub-second generated_at in the freeze second still passes (second precision)", async () => {
    const b = makeRun(world, "theme-b", "2026-12-21T10:02:00.000Z", "2026-12-21T10:03:00Z");
    await promoteRun(world, b);
    const a = makeRun(world, "theme-a", "2026-12-21T10:00:00.900Z", "2026-12-21T10:00:00Z");
    const r = await promoteRun(world, a);
    expect(r.asOf).toBe("2026-12-21T10:03:00Z");
    expect(timestampStatus(row(remoteFile(world, QUALITY), "theme-a"))).toBe("passed");
  });

  it("generated_at after the tip's as_of is left to the quality table (blocked, as before)", async () => {
    const b = makeRun(world, "theme-b", "2026-12-21T10:02:00.000Z", "2026-12-21T10:03:00Z");
    await promoteRun(world, b);
    const a = makeRun(world, "theme-a", "2026-12-21T10:04:00.000Z", "2026-12-21T10:00:00Z");
    await promoteRun(world, a);
    const r = row(remoteFile(world, QUALITY), "theme-a");
    expect(timestampStatus(r)).toBe("failed");
    expect(r.publication_tier).toBe("blocked");
  });

  it("is re-checked on every attempt: a retry that meets a newer tip refuses", async () => {
    // A (frozen 10:00, generated 10:01:30) first sees the 09:00 tip (no overlap);
    // B promotes during A's first attempt, so A's retry sees as_of 10:03.
    const a = makeRun(world, "theme-a", "2026-12-21T10:01:30.000Z", "2026-12-21T10:00:00Z");
    const b = makeRun(world, "theme-b", "2026-12-21T10:02:00.000Z", "2026-12-21T10:03:00Z");
    let attempts = 0;
    await expect(
      promoteRun(world, a, {
        validatePromotedTree: async () => {
          attempts += 1;
          if (attempts === 1) await promoteRun(world, b);
        },
      }),
    ).rejects.toThrow(/design 57 G7/);
    expect(attempts).toBe(1);
  });

  it("reads theme and conference lineage files only, meta.generated_at first", () => {
    const dir = join(world.base, "cand");
    mkdirSync(join(dir, THEMES, "t1"), { recursive: true });
    mkdirSync(join(dir, PUB, "iclr-2026"), { recursive: true });
    mkdirSync(join(dir, THEMES, "t2", "sub"), { recursive: true });
    writeFileSync(
      join(dir, THEMES, "t1", "lineage.json"),
      lineageFor("t1", "2026-12-21T10:00:00Z"),
    );
    writeFileSync(
      join(dir, PUB, "iclr-2026", "lineage.json"),
      JSON.stringify({ generated_at: "2026-12-21T09:00:00+00:00" }),
    );
    writeFileSync(
      join(dir, THEMES, "t2", "sub", "lineage.json"),
      lineageFor("t2", "2030-01-01T00:00:00Z"),
    );
    writeFileSync(
      join(dir, THEMES, "t1", "new-papers.json"),
      '{"generated_at":"2030-01-01T00:00:00Z"}',
    );
    writeFileSync(join(dir, THEMES, "_quality.json"), '{"generated_at":"2030-01-01T00:00:00Z"}');
    expect(candidateGeneratedAts(dir)).toEqual([
      { path: `${PUB}/iclr-2026/lineage.json`, generatedAt: "2026-12-21T09:00:00+00:00" },
      { path: `${THEMES}/t1/lineage.json`, generatedAt: "2026-12-21T10:00:00Z" },
    ]);
    // A conference row is covered the same way.
    expect(() =>
      assertCandidateNotMaskedByOverlap(
        [{ path: `${PUB}/iclr-2026/lineage.json`, generatedAt: "2026-12-21T10:00:01Z" }],
        "2026-12-21T10:00:00Z",
        "2026-12-21T10:05:00Z",
      ),
    ).toThrow(PromotionError);
    // Unparseable values are left to the quality table.
    expect(() =>
      assertCandidateNotMaskedByOverlap(
        [{ path: "x", generatedAt: "yesterday" }],
        "2026-12-21T10:00:00Z",
        "2026-12-21T10:05:00Z",
      ),
    ).not.toThrow();
  });
});
