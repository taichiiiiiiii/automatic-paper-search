/**
 * design 57 §3.3 / §4.3 condition 4 / §5.2 / §11 I8 (#785): the version
 * format library — manifest validation, the repair's manifest check, the
 * rebuild from T + candidate, and `removed`. Property tests use a seeded
 * generator (no new dependency).
 */
import { describe, expect, it, vi } from "vitest";
import { DATA_ONLY_EXACT_PATHS, isDataOnlyPath } from "../../../src/release/dataOnly.js";
import { resolveAsOf } from "../../../src/release/version/asOf.js";
import {
  checkRepairManifest,
  describeFiles,
  fileEntry,
  gitBlobSha,
  type ManifestStore,
  makeVersionId,
  manifestKey,
  objectKey,
  parseManifest,
  parseManifestKey,
  type ReleaseManifest,
  serializeManifest,
  type VersionRow,
  validateManifest,
} from "../../../src/release/version/manifest.js";
import {
  candidateFailures,
  changedServedPaths,
  type FileMap,
  needsCommit,
  planRevert,
  rebuildServedTree,
  revertDoneBody,
  revertHeldDetails,
  versionFiles,
} from "../../../src/release/version/rebuild.js";
import {
  AGGREGATE_PATHS,
  isServedPath,
  themeSlugOf,
  urlPathFor,
} from "../../../src/release/version/servedPaths.js";

// Generous for loaded CI runners (the default 5 s timed out a sibling test).
vi.setConfig({ testTimeout: 30_000 });

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const enc = (s: string) => new TextEncoder().encode(s);
const T = "data/published/themes";
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

/** Deterministic fake aggregate refresh: the bytes depend only on the overlay. */
function fakeAggregates(overlay: FileMap): Record<string, Uint8Array> {
  const listing = [...overlay.keys()]
    .sort()
    .map((p) => `${p}:${overlay.get(p)!.byteLength}`)
    .join("\n");
  return Object.fromEntries(AGGREGATE_PATHS.map((p) => [p, enc(`${p}\n${listing}\n`)]));
}

function manifestFor(
  files: FileMap,
  overrides: Partial<ReleaseManifest> = {},
  parent: ReleaseManifest | null = null,
): ReleaseManifest {
  const { files: described, removed } = versionFiles(files, parent?.files ?? null);
  const r = resolveAsOf({
    kind: "publish",
    eventTime: "2026-12-21T01:02:03Z",
    tipAsOf: "2026-12-21T00:00:00Z",
    now: new Date("2026-12-21T01:05:00Z"),
  });
  return {
    schema: "paperpilot-release-v1",
    channel: "shadow",
    version_id: makeVersionId(new Date("2026-12-21T01:02:03Z"), "3f9a1c"),
    parent_version_id: parent?.version_id ?? null,
    kind: "publish",
    queue_item_id: "q-1",
    request_id: "req-1",
    base_tip: SHA_A,
    data_commit: SHA_B,
    publisher_commit: SHA_B,
    build_epoch: 42,
    image: { code_sha: "c".repeat(40), digest: `sha256:${"d".repeat(64)}` },
    inputs: { "data/config/lineage-quality-policy-v1.json": "e".repeat(40) },
    as_of: r.asOf,
    as_of_inputs: r.inputs,
    files: described,
    removed,
    gates: [{ id: "PUB-CF-1/schema", result: "passed", ms: 812 }],
    held_themes: [],
    ...overrides,
  };
}

function tipWith(
  themes: Record<string, string[]>,
  extra: Record<string, string> = {},
): Map<string, Uint8Array> {
  const m = new Map<string, Uint8Array>();
  for (const [slug, names] of Object.entries(themes)) {
    for (const n of names) m.set(`${T}/${slug}/${n}`, enc(`${slug}/${n} v1`));
  }
  for (const p of AGGREGATE_PATHS) m.set(p, enc("old aggregate"));
  for (const [p, v] of Object.entries(extra)) m.set(p, enc(v));
  return m;
}

describe("served-path set P (design 57 §3.1)", () => {
  it("is exactly isDataOnlyPath, with the three aggregates and theme json/feed.xml", () => {
    const samples = [
      ...DATA_ONLY_EXACT_PATHS,
      `${T}/foo/lineage.json`,
      `${T}/foo/feed.xml`,
      `${T}/foo/feed.rss`,
      `${T}/-foo/lineage.json`,
      `${T}/foo/sub/lineage.json`,
      "data/published/neurips/lineage.json",
      "data/published/conferences.json",
      "data/state/seen_ids.json",
      "data/config/lineage-quality-policy-v1.json",
      `${T}/${"a".repeat(65)}/lineage.json`,
    ];
    for (const p of samples) expect(isServedPath(p)).toBe(isDataOnlyPath(p));
    expect(AGGREGATE_PATHS).toEqual(DATA_ONLY_EXACT_PATHS);
    expect(urlPathFor(`${T}/foo/lineage.json`)).toBe("/themes/foo/lineage.json");
    expect(urlPathFor("data/published/lineage-quality-v1.json")).toBe("/lineage-quality-v1.json");
    expect(() => urlPathFor("data/published/conferences.json")).toThrow();
    expect(themeSlugOf(`${T}/foo/feed.xml`)).toBe("foo");
    expect(themeSlugOf("data/published/themes/_quality.json")).toBeNull();
  });
});

describe("manifest paperpilot-release-v1 (design 57 §3.3)", () => {
  const files = rebuildServedTree({
    tip: tipWith({ foo: ["lineage.json", "feed.xml"] }),
    refreshAggregates: fakeAggregates,
  }).files;

  it("a well-formed manifest validates and round-trips through its canonical bytes", () => {
    const m = manifestFor(files);
    const v = validateManifest(m);
    expect(v).toEqual({ ok: true, manifest: m });
    const bytes = serializeManifest(m);
    expect(serializeManifest(JSON.parse(bytes) as ReleaseManifest)).toBe(bytes);
    // key order of files/inputs does not change the bytes
    const shuffled = { ...m, files: Object.fromEntries(Object.entries(m.files).reverse()) };
    expect(serializeManifest(shuffled)).toBe(bytes);
    expect(parseManifest(bytes).ok).toBe(true);
  });

  it("keys and ids follow §3.2", () => {
    const at = new Date("2026-12-21T01:02:03.456Z");
    const id = makeVersionId(at, "3f9a1c");
    expect(id).toBe("v-20261221T010203Z-3f9a1c");
    const key = manifestKey("shadow", at, id);
    expect(key).toBe("releases/shadow/20261221T010203Z-v-20261221T010203Z-3f9a1c.json");
    expect(parseManifestKey(key)).toEqual({
      channel: "shadow",
      stamp: "20261221T010203Z",
      versionId: id,
    });
    expect(parseManifestKey("releases/dev/x.json")).toBeNull();
    expect(objectKey("f".repeat(64))).toBe(`objects/sha256/${"f".repeat(64)}`);
    expect(() => makeVersionId(at, "XYZ")).toThrow();
    // git blob id matches `git hash-object` for a known value
    expect(gitBlobSha(enc("hello\n"))).toBe("ce013625030ba8dba906f756967f9e9ca394464a");
  });

  const broken: Array<[string, (m: ReleaseManifest) => unknown]> = [
    ["wrong schema", (m) => ({ ...m, schema: "paperpilot-release-v2" })],
    ["unknown channel", (m) => ({ ...m, channel: "dev" })],
    ["bad version id", (m) => ({ ...m, version_id: "v-1" })],
    ["unknown key", (m) => ({ ...m, extra: 1 })],
    [
      "missing key",
      (m) => {
        const { gates: _g, ...rest } = m;
        return rest;
      },
    ],
    ["publish without request id", (m) => ({ ...m, request_id: null })],
    ["data_commit ≠ publisher_commit", (m) => ({ ...m, data_commit: SHA_A })],
    ["no commit but data_commit ≠ base_tip", (m) => ({ ...m, publisher_commit: null })],
    ["negative epoch", (m) => ({ ...m, build_epoch: -1 })],
    ["bad digest", (m) => ({ ...m, image: { ...m.image, digest: "sha256:xyz" } })],
    ["input outside data/config", (m) => ({ ...m, inputs: { "apps/x.ts": "e".repeat(40) } })],
    ["as_of not the max", (m) => ({ ...m, as_of: "2026-12-21T00:00:00Z" })],
    ["as_of with milliseconds", (m) => ({ ...m, as_of: "2026-12-21T01:02:03.000Z" })],
    [
      "file outside P",
      (m) => ({
        ...m,
        files: { ...m.files, "data/published/conferences.json": m.files[AGGREGATE_PATHS[0]!] },
      }),
    ],
    [
      "aggregate missing",
      (m) => {
        const f = { ...m.files };
        delete f[AGGREGATE_PATHS[1]!];
        return { ...m, files: f };
      },
    ],
    [
      "wrong content type",
      (m) => ({
        ...m,
        files: {
          ...m.files,
          [`${T}/foo/feed.xml`]: {
            ...m.files[`${T}/foo/feed.xml`]!,
            content_type: "application/json",
          },
        },
      }),
    ],
    [
      "oversized file",
      (m) => ({
        ...m,
        files: {
          ...m.files,
          [`${T}/foo/lineage.json`]: {
            ...m.files[`${T}/foo/lineage.json`]!,
            size: 21 * 1024 * 1024,
          },
        },
      }),
    ],
    ["removed also served", (m) => ({ ...m, removed: [`${T}/foo/lineage.json`] })],
    ["removed unsorted", (m) => ({ ...m, removed: [`${T}/z/a.json`, `${T}/a/a.json`] })],
    ["removed outside P", (m) => ({ ...m, removed: ["data/state/seen_ids.json"] })],
    ["bad gate", (m) => ({ ...m, gates: [{ id: "G1", result: "maybe", ms: 1 }] })],
    ["bad held theme", (m) => ({ ...m, held_themes: ["Foo"] })],
    ["ingest event_time ≠ tip", (m) => ({ ...m, kind: "ingest" })],
    // #890: only a shadow version may lack the image (the Container's own).
    ["prod without an image", (m) => ({ ...m, channel: "prod", image: null })],
    ["image half null", (m) => ({ ...m, image: { code_sha: "c".repeat(40), digest: null } })],
  ];
  it("#890: a shadow version written by the pipeline Container may carry image: null", () => {
    const m = { ...manifestFor(files), image: null };
    const v = validateManifest(m);
    expect(v).toMatchObject({ ok: true });
    expect(parseManifest(serializeManifest(m))).toMatchObject({ ok: true });
  });
  it("#992: the optional replay marker is only a shadow publish's pair of two 40-hex ids", () => {
    const pair = { promoted: "a".repeat(40), promoted_tree: "b".repeat(40) };
    const shadow = { ...manifestFor(files), channel: "shadow" as const, image: null };
    const m = { ...shadow, replay: pair };
    expect(validateManifest(m)).toMatchObject({ ok: true });
    expect(parseManifest(serializeManifest(m))).toMatchObject({ ok: true });
    expect(JSON.parse(serializeManifest(m)).replay).toEqual(pair);
    expect(Object.hasOwn(JSON.parse(serializeManifest(shadow)), "replay")).toBe(false);
    for (const bad of [
      { ...m, replay: { ...pair, promoted: "x" } },
      { ...m, replay: { promoted: pair.promoted } },
      { ...m, replay: { ...pair, extra: 1 } },
      { ...m, replay: null },
      {
        ...m,
        channel: "prod" as const,
        image: { code_sha: "c".repeat(40), digest: "d".repeat(64) },
      },
    ])
      expect(validateManifest(bad).ok, JSON.stringify(bad.replay)).toBe(false);
  });
  it("#947: int8_kernel is optional on shadow, one of three classes, and a prod publish/rebuild needs x64-vnni", () => {
    const prod = {
      ...manifestFor(files),
      channel: "prod" as const,
    };
    const shadow = { ...manifestFor(files), image: null };
    // shadow history (no field) and any class on shadow stay valid
    expect(validateManifest(shadow)).toMatchObject({ ok: true });
    for (const k of ["x64-vnni", "x64-maddubs", "unknown"] as const)
      expect(validateManifest({ ...shadow, int8_kernel: k }), k).toMatchObject({ ok: true });
    // prod publish / rebuild: only x64-vnni (a rebuild's other rules aside)
    const kernelErrors = (v: ReturnType<typeof validateManifest>) =>
      v.ok ? [] : v.errors.filter((e) => e.includes("int8_kernel"));
    expect(validateManifest({ ...prod, int8_kernel: "x64-vnni" })).toMatchObject({ ok: true });
    for (const kind of ["publish", "rebuild"] as const) {
      expect(kernelErrors(validateManifest({ ...prod, kind, int8_kernel: "x64-vnni" }))).toEqual(
        [],
      );
      for (const bad of [{}, { int8_kernel: "x64-maddubs" }, { int8_kernel: "unknown" }]) {
        const v = validateManifest({ ...prod, kind, ...bad });
        expect(kernelErrors(v), `${kind} ${JSON.stringify(bad)}`).toEqual([
          "a prod publish/rebuild version needs int8_kernel x64-vnni",
        ]);
      }
    }
    // a prod ingest / rollback computes none: no kernel needed
    for (const kind of ["ingest", "rollback"] as const)
      expect(kernelErrors(validateManifest({ ...prod, kind })), kind).toEqual([]);
    // a malformed value is refused everywhere
    for (const bad of ["X64-VNNI", "", null, 1, ["x64-vnni"]])
      expect(validateManifest({ ...shadow, int8_kernel: bad as never }).ok, String(bad)).toBe(
        false,
      );
    // canonical bytes keep it (and leave it out when absent)
    const m = { ...prod, int8_kernel: "x64-vnni" as const };
    expect(JSON.parse(serializeManifest(m)).int8_kernel).toBe("x64-vnni");
    expect(parseManifest(serializeManifest(m))).toMatchObject({ ok: true });
    expect(Object.hasOwn(JSON.parse(serializeManifest(shadow)), "int8_kernel")).toBe(false);
  });
  for (const [name, mutate] of broken) {
    it(`rejects: ${name}`, () => {
      const v = validateManifest(mutate(manifestFor(files)));
      expect(v.ok).toBe(false);
    });
  }
});

describe("repair condition 4 (design 57 §4.3, N1)", () => {
  const files = rebuildServedTree({
    tip: tipWith({ foo: ["lineage.json"] }),
    refreshAggregates: fakeAggregates,
  }).files;
  const m = manifestFor(files);
  const key = manifestKey("shadow", new Date("2026-12-21T01:02:03Z"), m.version_id);
  const row: VersionRow = {
    version_id: m.version_id,
    channel: "shadow",
    data_commit: m.data_commit,
    build_epoch: m.build_epoch,
    manifest_key: key,
  };
  function store(
    objects: Map<string, Uint8Array>,
    missing: Set<string> = new Set(),
  ): ManifestStore {
    return {
      get: async (k) => objects.get(k) ?? null,
      hasObject: async (sha) => !missing.has(sha),
    };
  }
  const good = new Map([[key, enc(serializeManifest(m))]]);

  it("passes when the manifest is in R2, valid, agrees with the row, and every object exists", async () => {
    const r = await checkRepairManifest(row, store(good));
    expect(r).toMatchObject({ ok: true, reasons: [] });
  });
  it("fails without a manifest_key or with the manifest missing from R2 (would 404 every path)", async () => {
    expect((await checkRepairManifest({ ...row, manifest_key: null }, store(good))).ok).toBe(false);
    const r = await checkRepairManifest(row, store(new Map()));
    expect(r.ok).toBe(false);
    expect(r.reasons.join()).toMatch(/missing from R2/);
  });
  it("fails on corrupt bytes or an invalid manifest", async () => {
    expect((await checkRepairManifest(row, store(new Map([[key, enc("{")]])))).ok).toBe(false);
    const bad = new Map([[key, enc(serializeManifest({ ...m, as_of: "2020-01-01T00:00:00Z" }))]]);
    expect((await checkRepairManifest(row, store(bad))).reasons.join()).toMatch(/invalid/);
  });
  it("fails when the manifest disagrees with the DO row", async () => {
    for (const patch of [
      { data_commit: SHA_A },
      { build_epoch: 43 },
      { channel: "prod" as const },
      { version_id: makeVersionId(new Date("2026-12-21T01:02:03Z"), "000000") },
    ]) {
      expect((await checkRepairManifest({ ...row, ...patch }, store(good))).ok).toBe(false);
    }
  });
  it("fails when any object named in files is missing; read errors fail closed", async () => {
    const someSha = Object.values(m.files)[0]!.sha256;
    const r = await checkRepairManifest(row, store(good, new Set([someSha])));
    expect(r.ok).toBe(false);
    expect(r.reasons.join()).toContain(someSha);
    const throwing: ManifestStore = {
      get: async () => {
        throw new Error("R2 down");
      },
      hasObject: async () => true,
    };
    expect((await checkRepairManifest(row, throwing)).ok).toBe(false);
  });
});

describe("rebuild from T (design 57 §5.2) and deletions/removed (I8)", () => {
  it("overlays the candidate's theme directory and always rebuilds the aggregates", () => {
    const tip = tipWith(
      { foo: ["lineage.json"], bar: ["lineage.json", "feed.xml"] },
      {
        "data/published/neurips/lineage.json": "conf",
        "data/published/conferences.json": "[]",
      },
    );
    const candidate = new Map([
      [`${T}/baz/lineage.json`, enc("baz v1")],
      [`${T}/baz/feed.xml`, enc("<rss/>")],
    ]);
    const r = rebuildServedTree({ tip, candidate, refreshAggregates: fakeAggregates });
    expect(r.failures).toEqual([]);
    expect(r.candidateSlugs).toEqual(["baz"]);
    expect([...r.files.keys()].every(isServedPath)).toBe(true);
    expect(r.files.has("data/published/neurips/lineage.json")).toBe(false);
    for (const p of AGGREGATE_PATHS)
      expect(new TextDecoder().decode(r.files.get(p))).not.toBe("old aggregate");
    expect(r.files.get(`${T}/foo/lineage.json`)).toEqual(tip.get(`${T}/foo/lineage.json`));
  });

  it("a candidate is an overlay like promote: a file it lacks keeps T's bytes (§5.6, §6.2, #796)", () => {
    const tip = tipWith({ foo: ["lineage.json", "feed.xml"] });
    const r = rebuildServedTree({
      tip,
      candidate: new Map([[`${T}/foo/lineage.json`, enc("foo v2")]]),
      refreshAggregates: fakeAggregates,
    });
    expect(r.failures).toEqual([]);
    expect(new TextDecoder().decode(r.files.get(`${T}/foo/lineage.json`))).toBe("foo v2");
    expect(r.files.get(`${T}/foo/feed.xml`)).toEqual(tip.get(`${T}/foo/feed.xml`));
  });

  const entry = (c: string) => ({
    sha256: c.repeat(64),
    size: 1,
    git_blob: "b".repeat(40),
    content_type: "application/json",
  });
  const files = (m: Record<string, string>) =>
    Object.fromEntries(Object.entries(m).map(([p, c]) => [p, entry(c)]));
  const tipOf = (m: Record<string, string>) =>
    new Map(Object.entries(m).map(([p, c]) => [p, c.repeat(64)]));
  const bad = (
    parent: Record<string, string>,
    after: Record<string, string>,
    kind = "publish",
  ) => ({
    version_id: "v-20261221T000000Z-bbbbbb",
    kind: kind as "publish" | "ingest",
    parent_files: files(parent),
    files: files(after),
  });

  it("a rollback revert restores what it can and holds only the themes it would delete from (D-57-16, #802)", () => {
    const vp = { [`${T}/foo/lineage.json`]: "a", [`${T}/baz/feed.xml`]: "c" };
    const after = {
      [`${T}/foo/lineage.json`]: "d",
      [`${T}/bar/lineage.json`]: "e",
      [`${T}/bar/feed.xml`]: "f",
      [`${T}/baz/feed.xml`]: "c",
    };
    const plan = planRevert({
      vp: files(vp),
      bad: [bad({ ...vp, [`${T}/gone/feed.xml`]: "9" }, after)],
      tip: tipOf({ ...after, [AGGREGATE_PATHS[0]!]: "7" }),
      audited: [],
    });
    // bad versions {modify foo, add bar}: foo is restored now, bar is held.
    expect(plan.restore).toEqual([`${T}/foo/lineage.json`]);
    // gone/feed.xml is neither in Vp nor at the tip: nothing to restore or delete.
    expect(plan.wouldDelete).toEqual([`${T}/bar/feed.xml`, `${T}/bar/lineage.json`]);
    expect(plan.held).toEqual(["bar"]);
    expect(plan.refuse).toEqual([]);
    expect(plan.outcome).toBe("held");
    expect(plan.unchanged).toBe(false);
    const details = revertHeldDetails(plan.wouldDelete);
    expect(details).toHaveLength(1);
    expect(details[0]).toMatch(
      /^bar: the bad version added .*bar\/feed\.xml, .*bar\/lineage\.json/,
    );
    expect(details[0]).toContain("human PR, then retry_rollback");
  });

  it("a held theme is held whole: a bad version that added one file to a theme in Vp restores none of it", () => {
    const vp = { [`${T}/baz/feed.xml`]: "c" };
    const after = { [`${T}/baz/feed.xml`]: "d", [`${T}/baz/new-papers.json`]: "e" };
    const plan = planRevert({
      vp: files(vp),
      bad: [bad(vp, after)],
      tip: tipOf(after),
      audited: [],
    });
    expect(plan).toMatchObject({
      restore: [],
      wouldDelete: [`${T}/baz/new-papers.json`],
      held: ["baz"],
      refuse: [],
      outcome: "held",
      unchanged: false,
    });
  });

  it("the retry after the human PR: the tip already serves Vp's bytes, so the plan is unchanged", () => {
    const vp = { [`${T}/foo/lineage.json`]: "a" };
    const after = { [`${T}/foo/lineage.json`]: "d", [`${T}/bar/lineage.json`]: "e" };
    // The partial revert committed foo = Vp; the human PR removed bar.
    const plan = planRevert({
      vp: files(vp),
      bad: [bad(vp, after)],
      tip: tipOf({ [`${T}/foo/lineage.json`]: "a" }),
      audited: [],
    });
    expect(plan).toMatchObject({ restore: [], wouldDelete: [], held: [], refuse: [] });
    expect(plan.outcome).toBe("unchanged");
    expect(plan.unchanged).toBe(true);
    // Before the human PR the retry restores nothing more and still holds bar.
    const before = planRevert({
      vp: files(vp),
      bad: [bad(vp, after)],
      tip: tipOf({ [`${T}/foo/lineage.json`]: "a", [`${T}/bar/lineage.json`]: "e" }),
      audited: [],
    });
    expect(before).toMatchObject({
      restore: [],
      wouldDelete: [`${T}/bar/lineage.json`],
      held: ["bar"],
      outcome: "held",
      unchanged: false,
    });
  });

  it("#876: the pipeline plan has the DO's S3 refusals (the job ends stuck, nothing restored)", () => {
    // Before #876 the pipeline plan restored both paths: it resurrected c's
    // lineage.json that a human removed after the bad version, and put an
    // audited theme's re-audited lineage.json back to Vp's bytes.
    const fa = `${T}/flash-attention/lineage.json`;
    const c = `${T}/c/lineage.json`;
    const vp = { [fa]: "1", [c]: "2" };
    const plan = planRevert({
      vp: files(vp),
      bad: [bad(vp, { [fa]: "3", [c]: "4" }, "ingest")],
      tip: tipOf({ [fa]: "5" }),
      audited: ["flash-attention"],
    });
    expect(plan.restore).toEqual([]);
    expect(plan.refuse).toEqual([
      { path: c, reason: "removed on develop after the bad version" },
      { path: fa, reason: "audited theme changed since the target (re-audit)" },
    ]);
    expect(plan.outcome).toBe("stuck");
    expect(plan.unchanged).toBe(false);
  });

  it("#877: a stuck plan that also holds themes sends them with done(stuck)", () => {
    // A human removed c (Vp has it) after the bad version: S3 refusal. g,
    // which the bad version added, is still on the tip: held. Before #877
    // done(stuck) named only the refusals, so the DO forgot g was held and a
    // bare confirm_ref_reverted cleared the hold (the next ingest served g).
    const c = `${T}/c/lineage.json`;
    const g = `${T}/g/lineage.json`;
    const vp = { [c]: "1" };
    const plan = planRevert({
      vp: files(vp),
      bad: [bad(vp, { [c]: "2", [g]: "bad" })],
      tip: tipOf({ [g]: "bad" }),
      audited: [],
    });
    expect(plan).toMatchObject({ outcome: "stuck", held: ["g"], wouldDelete: [g] });
    expect(revertDoneBody(plan, SHA_A)).toEqual({
      outcome: "stuck",
      refused: [{ path: c, reason: "removed on develop after the bad version" }],
      held_slugs: ["g"],
    });
    // the other outcomes map one to one
    const held = planRevert({
      vp: files(vp),
      bad: [bad(vp, { [c]: "1", [g]: "bad" })],
      tip: tipOf({ [c]: "1", [g]: "bad" }),
      audited: [],
    });
    expect(revertDoneBody(held, SHA_A)).toEqual({ outcome: "held", held_slugs: ["g"] });
    const same = planRevert({
      vp: files(vp),
      bad: [bad(vp, { [c]: "2" })],
      tip: tipOf({ [c]: "1" }),
      audited: [],
    });
    expect(revertDoneBody(same, SHA_A)).toEqual({ outcome: "unchanged", tip: SHA_A });
    const revert = planRevert({
      vp: files(vp),
      bad: [bad(vp, { [c]: "2" })],
      tip: tipOf({ [c]: "2" }),
      audited: [],
    });
    expect(revertDoneBody(revert, SHA_A)).toBeNull();
  });

  it("#876: an audited theme's side file (not bound to the fixture) is restored like any theme's", () => {
    const feed = `${T}/flash-attention/feed.xml`;
    const plan = planRevert({
      vp: files({ [feed]: "1" }),
      bad: [bad({ [feed]: "1" }, { [feed]: "2" })],
      tip: tipOf({ [feed]: "3" }),
      audited: ["flash-attention"],
    });
    expect(plan).toMatchObject({ restore: [feed], refuse: [], outcome: "revert" });
  });

  it("a candidate outside P or carrying an aggregate fails G1", () => {
    const tip = tipWith({});
    expect(candidateFailures(tip, new Map([[`${T}/foo/notes.txt`, enc("x")]]))).toEqual([
      { slug: "foo", gate: "G1", detail: `candidate path outside P: ${T}/foo/notes.txt` },
    ]);
    expect(candidateFailures(tip, new Map([[AGGREGATE_PATHS[0]!, enc("x")]]))[0]).toMatchObject({
      slug: null,
      gate: "G1",
    });
    expect(
      candidateFailures(tip, new Map([["data/state/seen_ids.json", enc("x")]]))[0],
    ).toMatchObject({
      slug: null,
      gate: "G1",
    });
  });

  it("an ingest of an unchanged T needs no commit (§5.1 step 7, I2(1))", () => {
    const tip0 = tipWith({ foo: ["lineage.json"] });
    const first = rebuildServedTree({ tip: tip0, refreshAggregates: fakeAggregates });
    expect(needsCommit(tip0, first.files)).toBe(true); // aggregates were stale
    // T' = the commit of `first`: rebuilding it again changes nothing
    const second = rebuildServedTree({ tip: first.files, refreshAggregates: fakeAggregates });
    expect(needsCommit(first.files, second.files)).toBe(false);
    expect(changedServedPaths(first.files, second.files)).toEqual([]);
  });

  it("property (I8): files ∩ removed = ∅, files ∪ removed ⊇ parent, only P, conference changes never matter", () => {
    const rnd = mulberry32(8);
    const slugs = ["alpha", "beta", "gamma", "delta", "eps"];
    const names = ["lineage.json", "feed.xml", "new-papers.json", "code-links.json"];
    let parent: ReleaseManifest | null = null;
    let parentFiles: Map<string, Uint8Array> | null = null;
    for (let step = 0; step < 300; step += 1) {
      // a random T: some themes, some files, plus non-P noise
      const themes: Record<string, string[]> = {};
      for (const s of slugs) {
        if (rnd() < 0.7) themes[s] = names.filter(() => rnd() < 0.6).concat(["lineage.json"]);
      }
      const noise = {
        "data/published/iclr/lineage.json": String(rnd()),
        "data/state/x.json": String(rnd()),
      };
      const tip = tipWith(themes, noise);
      // a random candidate: one theme, a superset of T's files for it (no deletion)
      const slug = slugs[Math.floor(rnd() * slugs.length)]!;
      const candidate = new Map<string, Uint8Array>();
      for (const [p, b] of tip)
        if (p.startsWith(`${T}/${slug}/`)) candidate.set(p, rnd() < 0.5 ? enc(`${p} v2`) : b);
      if (rnd() < 0.5) candidate.set(`${T}/${slug}/lineage.json`, enc(`${slug} new`));
      const r = rebuildServedTree({ tip, candidate, refreshAggregates: fakeAggregates });
      expect(r.failures).toEqual([]);
      const m = manifestFor(
        r.files,
        {
          version_id: makeVersionId(
            new Date(Date.UTC(2026, 11, 21, 0, 0, step % 60)),
            (step + 4096).toString(16).padStart(6, "0").slice(-6),
          ),
        },
        parent,
      );
      const v = validateManifest(m);
      if (!v.ok) throw new Error(v.errors.join("; "));
      const served = new Set(Object.keys(m.files));
      for (const p of m.removed) expect(served.has(p)).toBe(false);
      if (parent)
        for (const p of Object.keys(parent.files))
          expect(served.has(p) || m.removed.includes(p)).toBe(true);
      for (const p of served) expect(isServedPath(p)).toBe(true);
      // the removed set is exactly what the parent served and T no longer has
      if (parentFiles) {
        const expected = [...parentFiles.keys()].filter((p) => !r.files.has(p)).sort();
        expect(m.removed).toEqual(expected);
      }
      // changing only non-P noise in T never changes the version's bytes
      const tip2 = new Map(tip);
      tip2.set("data/published/iclr/lineage.json", enc("changed"));
      tip2.set("data/published/conferences.json", enc("[1]"));
      const r2 = rebuildServedTree({ tip: tip2, candidate, refreshAggregates: fakeAggregates });
      expect(describeFiles(r2.files)).toEqual(m.files);
      parent = m;
      parentFiles = r.files;
    }
  });

  it("a human PR's deletion already in T is recorded in removed, never resurrected", () => {
    const parentTip = tipWith({ foo: ["lineage.json", "feed.xml"], gone: ["lineage.json"] });
    const p = rebuildServedTree({ tip: parentTip, refreshAggregates: fakeAggregates });
    const parent = manifestFor(p.files);
    const tip = tipWith({ foo: ["lineage.json"] }); // PR removed foo/feed.xml and theme `gone`
    const r = rebuildServedTree({ tip, refreshAggregates: fakeAggregates });
    expect(r.failures).toEqual([]);
    const m = manifestFor(
      r.files,
      { version_id: makeVersionId(new Date("2026-12-22T00:00:00Z"), "000001") },
      parent,
    );
    expect(m.removed).toEqual([`${T}/foo/feed.xml`, `${T}/gone/lineage.json`]);
    expect(validateManifest(m).ok).toBe(true);
  });

  it("fileEntry pins sha256/size/git_blob/content_type", () => {
    const e = fileEntry(`${T}/foo/feed.xml`, enc("hello\n"));
    expect(e).toEqual({
      sha256: "5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03",
      size: 6,
      git_blob: "ce013625030ba8dba906f756967f9e9ca394464a",
      content_type: "application/xml",
    });
    expect(() => fileEntry("data/state/x.json", enc("x"))).toThrow();
  });
});
