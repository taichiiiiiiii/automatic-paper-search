// #1067 (design 57 §19.7.8, D-57-40): the stage-4 prod rollback job end to
// end, with prod still closed. The REAL Publisher DO (in-memory storage) over
// a fake prod bucket holding two published prod versions (Vp, then the bad
// Vb), the fake GitHub with a contents: write App token.
//
// The prod channel is opened ONLY by test-only injection (the DO's and the
// job's `channels`). Production code passes neither: the first describe pins
// the defaults (prodClosed1054.test.ts pins that nothing in src reaches it).
//
// Paths are built from SERVED_REPO_PREFIX / SERVED_EXACT_PATHS (this test
// reads no repo file, so it stays out of the gate's data-only selection).

import { createHash, generateKeyPairSync } from "node:crypto";
import {
  SERVED_EXACT_PATHS,
  SERVED_REPO_PREFIX,
  servedFilesDigestText,
} from "@paperpilot/core/served-paths";
import { beforeEach, describe, expect, it } from "vitest";
import {
  fromRows,
  PUBLISHER_INTERNAL_OPS,
  PUBLISHER_OPS,
  Publisher,
  type PublisherBackend,
  toRows,
} from "../../src/durable/publisher-object.js";
import { PUBLISHER_REPO, publisherAppConfig } from "../../src/publisher/app-config.js";
import {
  PROD_ROLLBACK_REFUSAL,
  type ProdRollbackDeps,
  planProdRollback,
  runProdRollback,
} from "../../src/publisher/prod-rollback.js";
import {
  AUDITED_SLUGS,
  emptyPublisherState,
  PROD_ROLLBACK_EVIDENCE_SCHEMA,
  type ProdRollbackEvidence,
  PUBLISHER_LIMITS,
  type PublisherState,
  parseProdRollbackEvidence,
  prodRollbackEvidenceProblem,
  prune,
  publishedFilesDigest,
  type QueueItem,
  repairConditions,
  type VersionRow,
} from "../../src/publisher/rules.js";
import type { ReleaseBucket } from "../../src/publisher/shadow-build.js";
import { createPublisherHandler } from "../../src/routes/publisher.js";
import { FakeGitHub } from "./fake-github.js";
import { memoryState, passedGate } from "./harness.js";

const KEY = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
}).privateKey;
const APP_ENV = {
  PUBLISHER_ENABLED: "1",
  GITHUB_APP_PRIVATE_KEY: KEY,
  GITHUB_APP_ID: "6393265",
  GITHUB_APP_INSTALLATION_ID: "197390234",
};
const MIN = 60_000;
const START = Date.UTC(2026, 11, 28, 3, 0, 0);
const THEMES = `${SERVED_REPO_PREFIX}themes/`;
const theme = (slug: string, name = "lineage.json") => `${THEMES}${slug}/${name}`;
const AUDITED = AUDITED_SLUGS[0]!;
const QUALITY = SERVED_EXACT_PATHS[1]!;
const VP = "v-20261228T010000Z-00000a";
const VB = "v-20261228T020000Z-00000b";
const VG = "v-20261228T023000Z-00000c";
const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const gitBlob = (s: string) =>
  createHash("sha1")
    .update(`blob ${Buffer.byteLength(s, "utf8")}\0`)
    .update(s, "utf8")
    .digest("hex");
const iso = (ms: number) => new Date(ms).toISOString();

class FakeBucket implements ReleaseBucket {
  data = new Map<string, string>();
  puts: string[] = [];
  async get(key: string) {
    const t = this.data.get(key);
    if (t === undefined) return null;
    const b = new TextEncoder().encode(t);
    return {
      size: b.byteLength,
      text: async () => t,
      arrayBuffer: async () => b.slice().buffer as ArrayBuffer,
    };
  }
  async head(key: string) {
    return this.data.has(key) ? { key } : null;
  }
  async put(key: string, value: string, options?: { onlyIf?: Headers }) {
    if (options?.onlyIf?.get("if-none-match") === "*" && this.data.has(key)) return null;
    this.puts.push(key);
    this.data.set(key, value);
    return { key };
  }
}

let clock: number;
let gh: FakeGitHub;
let prodBucket: FakeBucket;
let storage: ReturnType<typeof memoryState>;
let pub: Publisher;
let publisher: PublisherBackend;
let ops: string[];
let crashAt: string | null;
let crashed: boolean;
let P1: string;
let P2: string;

const OPEN = ["shadow", "prod"] as const;
const state = (): PublisherState => fromRows(new Map(storage.data));
const develop = () => gh.refs.get("heads/develop")!;
const repoWrites = () =>
  gh.requests.filter((r) => r.method !== "GET" && r.path.startsWith("/repos/"));
const refWrites = () => repoWrites().filter((r) => /\/git\/refs/.test(r.path));
const alerts = (kind?: string) =>
  state().alerts.filter((a) => kind === undefined || a.kind === kind);

function newDo(channels: readonly ("shadow" | "prod")[] = OPEN) {
  pub = new Publisher(
    storage.state,
    { RELEASES_BUCKET: new FakeBucket(), PROD_RELEASES_BUCKET: prodBucket },
    { now: () => clock, channels },
  );
  publisher = async (op, body) => {
    ops.push(op);
    if (crashAt !== null && (crashed || op === crashAt)) {
      crashed = true;
      throw new Error(`crash before ${op}`);
    }
    return pub.fetch(
      new Request(`https://publisher.internal/${op}`, {
        method: op === "state" ? "GET" : "POST",
        headers: { "content-type": "application/json" },
        ...(op === "state" ? {} : { body: JSON.stringify(body) }),
      }),
    );
  };
}

function revive() {
  crashAt = null;
  crashed = false;
  newDo();
}

function deps(over: Partial<ProdRollbackDeps> = {}): ProdRollbackDeps {
  return {
    publisher,
    prodBucket,
    config: publisherAppConfig(APP_ENV)!,
    fetch: gh.fetch,
    now: () => clock,
    channels: OPEN,
    sleep: async () => {},
    ...over,
  };
}

/** The files' objects in the prod bucket, their manifest entries and digest. */
function putObjects(files: Record<string, string>) {
  const entries: Record<
    string,
    { sha256: string; size: number; git_blob: string; content_type: string }
  > = {};
  for (const [p, c] of Object.entries(files)) {
    prodBucket.data.set(`objects/sha256/${sha256(c)}`, c);
    entries[p] = {
      sha256: sha256(c),
      size: Buffer.byteLength(c),
      git_blob: gitBlob(c),
      content_type: "application/json",
    };
  }
  const digest = sha256(
    servedFilesDigestText(
      Object.fromEntries(Object.entries(entries).map(([p, e]) => [p, e.sha256])),
    ),
  );
  return { entries, digest };
}

/** One published prod version: objects + manifest in the prod bucket, its DO row. */
function publishedVersion(
  s: PublisherState,
  v: {
    id: string;
    commit: string;
    base: string;
    files: Record<string, string>;
    seq: number;
    themes: string[];
  },
): VersionRow {
  const { entries, digest } = putObjects(v.files);
  const key = `releases/prod/${v.id.slice(2, 18)}-${v.id}.json`;
  const manifest = {
    schema: "paperpilot-release-v1",
    channel: "prod",
    version_id: v.id,
    parent_version_id: null,
    kind: "publish",
    queue_item_id: `q-${v.id}`,
    request_id: `req-${v.id}`,
    base_tip: v.base,
    data_commit: v.commit,
    publisher_commit: v.commit,
    build_epoch: v.seq,
    int8_kernel: "x64-vnni",
    files: entries,
    removed: [],
    created_at: iso(START - (10 - v.seq) * MIN),
    publisher_provenance: { schema: "x", verify: {}, source: {} },
  };
  prodBucket.data.set(key, `${JSON.stringify(manifest, null, 2)}\n`);
  const row = {
    version_id: v.id,
    channel: "prod",
    kind: "publish",
    state: "flipped",
    base_tip: v.base,
    data_commit: v.commit,
    publisher_commit: v.commit,
    build_epoch: v.seq,
    queue_item_id: `q-${v.id}`,
    lease_id: "",
    request_id: `req-${v.id}`,
    manifest_key: key,
    themes: v.themes,
    will_commit: true,
    created_at: START - (10 - v.seq) * MIN,
    committed_at: START - (10 - v.seq) * MIN,
    flipped_at: START - (10 - v.seq) * MIN,
    flip_seq: v.seq,
    built_seq: v.seq,
    gate: {
      mode: "publish",
      passed: true,
      tip: v.base,
      tree: "e".repeat(40),
      files_sha256: digest,
    },
    container: true,
  } as unknown as VersionRow;
  s.versions[v.id] = row;
  s.ledger[v.commit] = {
    commit_sha: v.commit,
    seq: v.seq,
    parent_shas: [v.base],
    version_id: v.id,
    ref: "refs/heads/develop",
    kind: "publish",
    state: "on_ref",
    request_id: `req-${v.id}`,
    created_at: START - (10 - v.seq) * MIN,
  } as never;
  return row;
}

interface Seed {
  /** Vb also adds a file Vp lacks (its theme is held). */
  addsFile?: boolean;
  /** The rolled-back theme is an audited one. */
  audited?: boolean;
  /** The DO's prod cursor (default the newest version's commit; null = none yet, D-57-37). */
  cursor?: string | null;
  /** A third version Vg on this theme, published after the bad Vb (prod serves Vg). */
  later?: "alpha" | "beta";
  /** What the operator names bad (default: nothing, the one version after Vp). */
  bad?: string[];
}

/** T0 → P1 (Vp: alpha 2, quality 2) → P2 (Vb: alpha 3 bad, quality 3) [→ P3 (Vg)]; no rollback yet. */
function seedVersions(o: Seed = {}) {
  const slug = o.audited ? AUDITED : "alpha";
  const base: Record<string, string> = {
    [SERVED_EXACT_PATHS[0]!]: '{"themes":["alpha","beta"]}\n',
    [SERVED_EXACT_PATHS[1]!]: '{"generated_at":"2026-12-27T00:00:00Z"}\n',
    [SERVED_EXACT_PATHS[2]!]: '{"rows":[]}\n',
    [theme(slug)]: '{"nodes":[1],"edges":[]}\n',
    [theme("beta")]: '{"nodes":[1,2],"edges":[1]}\n',
  };
  const T0 = gh.seedCommit([], base, { date: iso(START - 30 * MIN) });
  const vp = {
    ...base,
    [theme(slug)]: '{"nodes":[1,2],"edges":[1]}\n',
    [QUALITY]: '{"generated_at":"2026-12-28T01:00:00Z"}\n',
  };
  P1 = gh.seedCommit([T0], vp, { login: "publisher[bot]", date: iso(START - 20 * MIN) });
  const vb: Record<string, string> = {
    ...vp,
    [theme(slug)]: '{"nodes":[],"edges":[]}\n',
    [QUALITY]: '{"generated_at":"2026-12-28T02:00:00Z"}\n',
  };
  if (o.addsFile) vb[theme(slug, "extra.json")] = '{"x":1}\n';
  P2 = gh.seedCommit([P1], vb, { login: "publisher[bot]", date: iso(START - 10 * MIN) });
  const s = emptyPublisherState();
  publishedVersion(s, { id: VP, commit: P1, base: T0, files: vp, seq: 1, themes: [slug] });
  publishedVersion(s, { id: VB, commit: P2, base: P1, files: vb, seq: 2, themes: [slug] });
  s.versions[VP]!.state = "superseded";
  let tip = P2;
  let serving = VB;
  let vg: Record<string, string> | null = null;
  if (o.later) {
    vg = {
      ...vb,
      [theme(o.later)]: '{"nodes":[1,2,3],"edges":[1,2]}\n',
      [QUALITY]: '{"generated_at":"2026-12-28T02:30:00Z"}\n',
    };
    tip = gh.seedCommit([P2], vg, { login: "publisher[bot]", date: iso(START - 5 * MIN) });
    publishedVersion(s, { id: VG, commit: tip, base: P2, files: vg, seq: 3, themes: [o.later] });
    s.versions[VB]!.state = "superseded";
    serving = VG;
  }
  gh.refs.set("heads/develop", tip);
  s.pointer.prod = { version_id: serving, epoch: 2 };
  s.cursor.prod = o.cursor === undefined ? tip : o.cursor;
  s.seq = 10;
  for (const [k, v] of toRows(s)) storage.data.set(k, v);
  newDo();
  return { slug, vp, vb, vg, tip };
}

/** One DO op, answered as `[status, body]`. */
async function op(name: string, body: Record<string, unknown>) {
  const r = await publisher(name as never, body);
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
}

/** `seedVersions`, then the operator's `rollback` to Vp. */
async function seed(o: Seed = {}) {
  const w = seedVersions(o);
  const r = await op("rollback", {
    channel: "prod",
    to_version_id: VP,
    ...(o.bad ? { bad_version_ids: o.bad } : {}),
  });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return { ...w, rollbackId: r.body.rollback_id as string };
}

const apply = (rollbackId: string, over: Partial<ProdRollbackDeps> = {}) =>
  runProdRollback(deps(over), { channel: "prod", rollback_id: rollbackId, apply: true });

/** Rewrites the DO's stored state (as if it had been stored so) and restarts the DO. */
function editState(edit: (s: PublisherState) => void) {
  const s = state();
  edit(s);
  storage.data.clear();
  for (const [k, v] of toRows(s)) storage.data.set(k, v);
  newDo();
}

const snapshot = () => JSON.stringify([...storage.data]);
const rebuilds = () => Object.values(state().queue).filter((i) => i.kind === "rebuild");
const prodHold = () => state().holds["prod|*"];

beforeEach(() => {
  clock = START;
  gh = new FakeGitHub({ owner: PUBLISHER_REPO.owner, repo: PUBLISHER_REPO.repo });
  prodBucket = new FakeBucket();
  storage = memoryState();
  ops = [];
  crashAt = null;
  crashed = false;
  newDo();
});

const servedAt = (commit: string) => {
  const out: Record<string, string> = {};
  for (const [p, b] of gh.flat(gh.commits.get(commit)!.tree)) {
    if (p.startsWith(SERVED_REPO_PREFIX)) out[p] = (b as { sha: string }).sha;
  }
  return out;
};
const blobsOf = (files: Record<string, string>) =>
  Object.fromEntries(Object.entries(files).map(([p, c]) => [p, gitBlob(c)]));

// ---------------------------------------------------------------- closed

describe("#1067: prod stays closed — the defaults", () => {
  it("the job answers prod_channel_closed before any DO, R2 or GitHub call", async () => {
    const { channels: _o, ...closed } = deps();
    const out = await runProdRollback(closed, { channel: "prod", rollback_id: "r-1", apply: true });
    expect(out).toMatchObject({ ok: false, stage: "closed", error: "prod_channel_closed" });
    expect(ops).toEqual([]);
    expect(gh.requests).toEqual([]);
  });

  it("the DO with its default channels refuses the prod rollback and the job's read", async () => {
    newDo(["shadow"]);
    const rb = await publisher("rollback" as never, { channel: "prod", to_version_id: VP });
    expect([rb.status, ((await rb.json()) as { error: string }).error]).toEqual([
      400,
      "channel_not_allowed",
    ]);
    const ins = await publisher("prod_rollback_inspect" as never, { rollback_id: "r-1" });
    expect([ins.status, ((await ins.json()) as { error: string }).error]).toEqual([
      409,
      "channel_not_allowed",
    ]);
  });

  it("the job's DO read is internal: the public op route answers 404, open channel or not", async () => {
    expect(PUBLISHER_OPS as readonly string[]).not.toContain("prod_rollback_inspect");
    expect(PUBLISHER_INTERNAL_OPS as readonly string[]).toContain("prod_rollback_inspect");
    const reached: string[] = [];
    const env = { PUBLISHER_ENABLED: "1", PUBLISHER_TOKEN: "t".repeat(32) } as never;
    const handle = createPublisherHandler({
      publisher: () => async (name, body) => {
        reached.push(name);
        return publisher(name, body);
      },
    });
    const send = (name: string) =>
      handle(
        new Request(`https://worker.example/api/publisher/${name}`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${"t".repeat(32)}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ rollback_id: "r-1" }),
        }),
        env,
        name,
      );
    // control: the same call reaches the DO for a public op
    expect((await send("retry_rollback")).status).toBe(404);
    expect(reached).toEqual(["retry_rollback"]);
    expect((await send("prod_rollback_inspect")).status).toBe(404);
    expect(reached).toEqual(["retry_rollback"]);
  });

  it("input: prod only, known keys, apply a boolean", async () => {
    for (const bad of [
      { channel: "shadow", rollback_id: "r-1" },
      { channel: "prod", rollback_id: "r 1" },
      { channel: "prod", rollback_id: "r-1", apply: "yes" },
      { channel: "prod", rollback_id: "r-1", force: true },
      { channel: "prod", to_version_id: VP, rollback_id: "r-1" },
      { channel: "prod", to_version_id: VP, apply: true },
      { channel: "prod", to_version_id: VP, bad_version_ids: "x" },
    ]) {
      expect((await runProdRollback(deps(), bad)).ok).toBe(false);
    }
    expect(ops).toEqual([]);
  });
});

// ---------------------------------------------------------------- dry run

describe("#1067: the dry run is the default and writes nothing", () => {
  it("answers the plan (ok: false, stage dry_run) with no DO write and no GitHub write", async () => {
    const { rollbackId, slug } = await seed();
    const before = JSON.stringify([...storage.data]);
    ops = [];
    const out = await runProdRollback(deps(), { channel: "prod", rollback_id: rollbackId });
    expect(out).toMatchObject({
      ok: false,
      stage: "dry_run",
      error: "dry_run",
      plan: { outcome: "revert", restore: [theme(slug)], aggregates: [QUALITY], refused: [] },
    });
    expect(ops).toEqual(["prod_rollback_inspect"]);
    expect(JSON.stringify([...storage.data])).toBe(before);
    expect(repoWrites().filter((r) => !r.path.includes("/installation"))).toEqual([]);
    expect(develop()).toBe(P2);
  });
});

// ---------------------------------------------------------------- revert

describe("#1067: apply — Vr serves exactly Vp's published bytes", () => {
  it("one fast-forward commit on develop, the record done, the pointer on Vr, the hold gone", async () => {
    const { rollbackId, vp } = await seed();
    expect(state().pointer.prod?.version_id).toBe(VP);
    const out = await runProdRollback(deps(), {
      channel: "prod",
      rollback_id: rollbackId,
      apply: true,
    });
    expect(out, JSON.stringify(out)).toMatchObject({
      ok: true,
      state: "reverted",
      to_version_id: VP,
    });
    if (!out.ok) throw new Error("run");
    const vr = develop();
    expect(gh.commits.get(vr)!.parents).toEqual([P2]);
    expect(servedAt(vr)).toEqual(blobsOf(vp));
    const patches = refWrites();
    expect(patches).toHaveLength(1);
    expect((patches[0]!.body as { force: boolean }).force).toBe(false);
    const s = state();
    expect(s.pointer.prod?.version_id).toBe(out.version_id);
    expect(s.rollbacks[rollbackId]?.state ?? "done").toBe("done");
    expect(
      Object.values(s.holds).filter((h) => (h as { channel?: string }).channel === "prod"),
    ).toEqual([]);
    const row = s.versions[out.version_id!]!;
    expect(row.rollback_evidence).toMatchObject({
      schema: PROD_ROLLBACK_EVIDENCE_SCHEMA,
      to_version_id: VP,
      to_files_sha256: publishedFilesDigest(s.versions[VP]!),
      base_tip: P2,
    });
    const manifest = JSON.parse(prodBucket.data.get(row.manifest_key!)!);
    expect(manifest).toMatchObject({
      kind: "rollback",
      base_tip: P2,
      publisher_commit: vr,
      parent_version_id: VP,
      rollback: { rollback_id: rollbackId, to_version_id: VP },
    });
    // a Vr that was published is itself a valid target later (its pin = Vp's)
    expect(publishedFilesDigest(row)).toBe(publishedFilesDigest(s.versions[VP]!));
    expect(alerts("job_failed")).toEqual([]);
  });
});

// ---------------------------------------------------------------- refusals

describe("#1067: what a prod rollback never does", () => {
  it("a later bot commit on another theme: stuck, develop untouched, Vp stays, one alert", async () => {
    const { rollbackId } = await seed();
    const moved = gh.seedCommit(
      [P2],
      { [theme("beta")]: '{"nodes":[9],"edges":[]}\n' },
      {
        login: "github-actions[bot]",
      },
    );
    gh.refs.set("heads/develop", moved);
    const nAlerts = alerts().length;
    const out = await runProdRollback(deps(), {
      channel: "prod",
      rollback_id: rollbackId,
      apply: true,
    });
    expect(out).toMatchObject({
      ok: false,
      stage: "job",
      error: "rollback_stuck",
      item_outcome: "stuck",
    });
    if (out.ok) throw new Error("ok");
    expect(out.plan?.refused).toEqual([
      { path: theme("beta"), reason: PROD_ROLLBACK_REFUSAL.outsideTheme },
    ]);
    expect(develop()).toBe(moved);
    expect(refWrites()).toEqual([]);
    const s = state();
    expect(s.rollbacks[rollbackId]?.state).toBe("stuck");
    expect(s.pointer.prod?.version_id).toBe(VP);
    expect(alerts().length - nAlerts).toBe(1);
    // asked again: refused before anything, no second alert
    const again = await runProdRollback(deps(), {
      channel: "prod",
      rollback_id: rollbackId,
      apply: true,
    });
    expect(again).toMatchObject({ ok: false, stage: "precheck", error: "rollback_not_reverting" });
    expect(alerts().length - nAlerts).toBe(1);
  });

  it("a file the bad version added: the theme is held (a person deletes it), nothing committed", async () => {
    const { rollbackId, slug } = await seed({ addsFile: true });
    const out = await runProdRollback(deps(), {
      channel: "prod",
      rollback_id: rollbackId,
      apply: true,
    });
    expect(out).toMatchObject({ ok: false, error: "rollback_held", item_outcome: "held" });
    if (out.ok) throw new Error("ok");
    expect(out.plan?.held_slugs).toEqual([slug]);
    expect(refWrites()).toEqual([]);
    expect(state().pointer.prod?.version_id).toBe(VP);
  });

  it("an audited theme's lineage.json never changes: stuck", async () => {
    const { rollbackId } = await seed({ audited: true });
    const out = await runProdRollback(deps(), {
      channel: "prod",
      rollback_id: rollbackId,
      apply: true,
    });
    expect(out).toMatchObject({ ok: false, error: "rollback_stuck" });
    if (out.ok) throw new Error("ok");
    expect(out.plan?.refused).toEqual([
      { path: theme(AUDITED), reason: PROD_ROLLBACK_REFUSAL.auditedChanged },
    ]);
    expect(refWrites()).toEqual([]);
  });

  it("Vp's bytes not as pinned (a changed manifest in the bucket): refused before the claim", async () => {
    const { rollbackId } = await seed();
    const key = state().versions[VP]!.manifest_key!;
    const m = JSON.parse(prodBucket.data.get(key)!);
    // one entry now names other bytes (an object that is in the bucket)
    m.files[QUALITY] = m.files[SERVED_EXACT_PATHS[0]!];
    prodBucket.data.set(key, `${JSON.stringify(m, null, 2)}\n`);
    ops = [];
    for (const apply of [false, true]) {
      const out = await runProdRollback(deps(), {
        channel: "prod",
        rollback_id: rollbackId,
        apply,
      });
      expect(out).toMatchObject({ ok: false, stage: "evidence" });
    }
    expect(ops).not.toContain("claim");
    expect(refWrites()).toEqual([]);
  });

  it("a version without a DO-pinned digest (never published through the DO): target_not_published", async () => {
    const { rollbackId } = await seed();
    const s = state();
    delete (s.versions[VP] as { gate?: unknown }).gate;
    storage.data.clear();
    for (const [k, v] of toRows(s)) storage.data.set(k, v);
    newDo();
    const out = await runProdRollback(deps(), { channel: "prod", rollback_id: rollbackId });
    expect(out).toMatchObject({ ok: false, stage: "evidence", error: "target_not_published" });
  });

  it("a GitHub-era version (no DO row) cannot be a target: the DO refuses the rollback", async () => {
    await seed();
    const r = await publisher("rollback" as never, {
      channel: "prod",
      to_version_id: "v-20261201T000000Z-0000ff",
    });
    expect(r.status).not.toBe(200);
  });

  it("Vr's manifest changed before prepare_commit: rollback_bytes_not_target, stuck with one alert, develop untouched", async () => {
    const { rollbackId } = await seed();
    const nAlerts = alerts().length;
    const out = await runProdRollback(
      deps({
        between: (step) => {
          if (step !== "manifest_written") return;
          const key = [...prodBucket.data.keys()].find(
            (k) => k.startsWith("releases/prod/") && !k.includes(VP) && !k.includes(VB),
          )!;
          const m = JSON.parse(prodBucket.data.get(key)!);
          const other = state().versions[VB]!.manifest_key!;
          m.files = JSON.parse(prodBucket.data.get(other)!).files;
          prodBucket.data.set(key, `${JSON.stringify(m, null, 2)}\n`);
        },
      }),
      { channel: "prod", rollback_id: rollbackId, apply: true },
    );
    expect(out).toMatchObject({
      ok: false,
      error: "rollback_bytes_not_target",
      item_outcome: "failed",
    });
    expect(refWrites()).toEqual([]);
    expect(state().rollbacks[rollbackId]?.state).toBe("stuck");
    expect(state().pointer.prod?.version_id).toBe(VP);
    const told = alerts().slice(nAlerts);
    expect(told.map((a) => a.kind)).toEqual(["rollback_stuck"]);
    expect(told[0]!.detail).toContain("rollback_bytes_not_target");
  });
});

// ---------------------------------------------------------------- states and crashes

describe("#1067: holds, double start, moved develop, cursor, crashes", () => {
  it("double start: a second call while the first holds the lease touches nothing", async () => {
    const { rollbackId } = await seed();
    const c = await publisher("claim" as never, {});
    expect(c.status).toBe(200);
    const out = await runProdRollback(deps(), {
      channel: "prod",
      rollback_id: rollbackId,
      apply: true,
    });
    expect(out).toMatchObject({ ok: false, stage: "precheck", error: "rollback_running" });
    expect(refWrites()).toEqual([]);
  });

  /** develop moves right before the job's update (after its reads). */
  const movedBy = (files: Record<string, string>, login = "human") => ({
    between: (step: string) => {
      if (step !== "prepared") return;
      gh.refs.set("heads/develop", gh.seedCommit([develop()], files, { login }));
    },
  });

  it("develop moves between the read and the update (another theme): retry with no alert, then stuck once", async () => {
    const { rollbackId } = await seed();
    const nAlerts = alerts().length;
    const first = await apply(
      rollbackId,
      movedBy({ [theme("beta")]: '{"nodes":[7],"edges":[]}\n' }, "github-actions[bot]"),
    );
    expect(first).toMatchObject({
      ok: false,
      stage: "job",
      error: "not_fast_forward",
      item_outcome: "retry",
    });
    const moved = develop();
    expect(state().rollbacks[rollbackId]?.state).toBe("reverting");
    expect(alerts()).toHaveLength(nAlerts);
    const second = await apply(rollbackId);
    expect(second).toMatchObject({ ok: false, error: "rollback_stuck", item_outcome: "stuck" });
    // never written over the bot's commit: stuck, Vp served, develop = the bot's
    expect(state().rollbacks[rollbackId]?.state).toBe("stuck");
    expect(develop()).toBe(moved);
    expect(state().pointer.prod?.version_id).toBe(VP);
    expect(alerts()).toHaveLength(nAlerts + 1);
  });

  it("develop moves by a code-only commit: retry, and the second call reverts on the new tip", async () => {
    const { rollbackId, vp } = await seed();
    const first = await apply(rollbackId, movedBy({ "apps/x.ts": "code\n" }));
    expect(first).toMatchObject({ ok: false, error: "not_fast_forward", item_outcome: "retry" });
    const moved = develop();
    const second = await apply(rollbackId);
    expect(second, JSON.stringify(second)).toMatchObject({
      ok: true,
      state: "reverted",
      tip: moved,
    });
    expect(gh.commits.get(develop())!.parents).toEqual([moved]);
    expect(servedAt(develop())).toEqual(blobsOf(vp));
    expect(gh.fileAt(develop(), "apps/x.ts")).toBe("code\n");
    expect(state().rollbacks[rollbackId]?.state).toBe("done");
    expect(alerts("rollback_stuck")).toEqual([]);
    expect(alerts("job_failed")).toEqual([]);
  });

  it("develop moves under every call: three attempts, then stuck with one alert", async () => {
    const { rollbackId } = await seed();
    const nAlerts = alerts().length;
    const outcomes: unknown[] = [];
    for (let i = 0; i < 3; i += 1) {
      const out = await apply(rollbackId, movedBy({ "apps/x.ts": `code ${i}\n` }));
      if (out.ok) throw new Error("ok");
      outcomes.push(out.item_outcome);
    }
    expect(outcomes).toEqual(["retry", "retry", "retries_exhausted"]);
    expect(state().rollbacks[rollbackId]?.state).toBe("stuck");
    expect(prodHold()?.rollback_id).toBe(rollbackId);
    expect(
      alerts()
        .slice(nAlerts)
        .map((a) => a.kind),
    ).toEqual(["rollback_stuck"]);
    const nPatches = refWrites().length;
    expect(await apply(rollbackId)).toMatchObject({ error: "rollback_not_reverting" });
    expect(refWrites()).toHaveLength(nPatches);
  });

  it("no cursor yet and develop already serves Vp (a person's revert): unchanged, record done, told once (D-57-37)", async () => {
    const { rollbackId, vp } = await seed({ cursor: null });
    const fixed = gh.seedCommit([P2], vp, { login: "human" });
    gh.refs.set("heads/develop", fixed);
    const out = await runProdRollback(deps(), {
      channel: "prod",
      rollback_id: rollbackId,
      apply: true,
    });
    expect(out, JSON.stringify(out)).toMatchObject({
      ok: true,
      state: "unchanged",
      version_id: null,
    });
    expect(refWrites()).toEqual([]);
    expect(state().cursor.prod ?? null).toBeNull();
    expect(alerts("prod_cursor_not_advanced")).toHaveLength(1);
  });

  for (const step of ["ref_updated", "flip"] as const) {
    it(`a stop before ${step} (develop already moved): the next call ends unchanged and closes its own Vr; the alarm queues no rebuild`, async () => {
      const { rollbackId, vp } = await seed();
      crashAt = step;
      // the crashed call throws (its DO is gone); what counts is what it left
      await apply(rollbackId).catch(() => undefined);
      revive();
      const vr = develop();
      // the repair looks while the dead call's lease still runs
      clock += 6 * MIN;
      await pub.alarm();
      expect(rebuilds()).toEqual([]);
      expect(state().pointer.prod?.version_id).toBe(VP);
      clock += 10 * MIN;
      const out = await apply(rollbackId);
      // Only a job flips its own Vr (repair condition 5); the next lease sees
      // develop already serving Vp's bytes and closes the record unchanged.
      expect(out, JSON.stringify(out)).toMatchObject({ ok: true, state: "unchanged" });
      if (!out.ok) throw new Error("run");
      const s = state();
      const row = Object.values(s.versions).find((v) => v.publisher_commit === vr)!;
      expect(out.version_id).toBe(row.version_id);
      expect(row.state).toBe("superseded");
      expect(s.rollbacks[rollbackId]).toMatchObject({
        state: "done",
        revert_version_id: row.version_id,
      });
      // and every later alarm finds nothing to repair
      for (let i = 0; i < 3; i += 1) {
        clock += 6 * MIN;
        await pub.alarm();
      }
      expect(rebuilds()).toEqual([]);
      expect(state().pointer.prod?.version_id).toBe(VP);
      expect(refWrites()).toHaveLength(1);
      expect(develop()).toBe(vr);
      expect(state().cursor.prod).toBe(vr);
      expect(servedAt(develop())).toEqual(blobsOf(vp));
      expect(alerts("job_failed")).toEqual([]);
      expect(alerts("rollback_stuck")).toEqual([]);
    });
  }

  for (const step of ["register_version_internal", "ledger_created", "prepare_commit"] as const) {
    it(`a stop before ${step} (develop not moved): the next call builds Vr again, one develop write`, async () => {
      const { rollbackId, vp } = await seed();
      crashAt = step;
      // the crashed call throws (its DO is gone); what counts is what it left
      await runProdRollback(deps(), {
        channel: "prod",
        rollback_id: rollbackId,
        apply: true,
      }).catch(() => undefined);
      revive();
      clock += 16 * MIN;
      const out = await runProdRollback(deps(), {
        channel: "prod",
        rollback_id: rollbackId,
        apply: true,
      });
      expect(out, JSON.stringify(out)).toMatchObject({ ok: true, state: "reverted" });
      expect(refWrites()).toHaveLength(1);
      expect(servedAt(develop())).toEqual(blobsOf(vp));
    });
  }

  it("the develop update's answer is lost: the item waits, the next call finds Vr on develop and ends unchanged", async () => {
    const { rollbackId, vp } = await seed();
    gh.faults.push({
      method: "PATCH",
      path: /\/git\/refs\/heads\/develop$/,
      status: 502,
      apply: true,
    });
    const first = await runProdRollback(deps(), {
      channel: "prod",
      rollback_id: rollbackId,
      apply: true,
    });
    expect(first).toMatchObject({ ok: false, item_outcome: "deferred" });
    clock += 6 * MIN;
    const out = await runProdRollback(deps(), {
      channel: "prod",
      rollback_id: rollbackId,
      apply: true,
    });
    // found on develop: develop serves Vp's bytes, the record closes unchanged
    expect(out, JSON.stringify(out)).toMatchObject({ ok: true, state: "unchanged" });
    expect(refWrites()).toHaveLength(1);
    expect(servedAt(develop())).toEqual(blobsOf(vp));
  });
});

// ---------------------------------------------------------------- M2: several later versions

describe("#1067 (review M2): a later good version is never rewound", () => {
  it("Vp, Vb(alpha), Vg(beta), no list: 409 bad_version_ids_required names both, nothing written", async () => {
    seedVersions({ later: "beta" });
    const before = snapshot();
    const r = await op("rollback", { channel: "prod", to_version_id: VP });
    expect([r.status, r.body.error]).toEqual([409, "bad_version_ids_required"]);
    expect(r.body.versions).toMatchObject([
      { version_id: VB, kind: "publish", themes: ["alpha"] },
      { version_id: VG, kind: "publish", themes: ["beta"] },
    ]);
    expect(snapshot()).toBe(before);
    expect(state().pointer.prod?.version_id).toBe(VG);
  });

  it("only Vb named: readers go to Vp, the job stops stuck naming Vg, beta stays on develop", async () => {
    const { rollbackId, tip } = await seed({ later: "beta", bad: [VB] });
    expect(state().rollbacks[rollbackId]).toMatchObject({
      bad_version_ids: [VB],
      kept_version_ids: [VG],
    });
    const nAlerts = alerts().length;
    const out = await apply(rollbackId);
    expect(out).toMatchObject({ ok: false, error: "rollback_stuck", item_outcome: "stuck" });
    if (out.ok) throw new Error("ok");
    expect(out.plan?.refused).toEqual(
      expect.arrayContaining([
        { path: theme("beta"), reason: `${PROD_ROLLBACK_REFUSAL.keptVersion} ${VG}` },
        { path: QUALITY, reason: PROD_ROLLBACK_REFUSAL.aggregateChanged },
      ]),
    );
    expect(develop()).toBe(tip);
    expect(refWrites()).toEqual([]);
    expect(alerts()).toHaveLength(nAlerts + 1);
  });

  it("Vg changed the SAME theme and is left out: stuck, never rewound with the bad one", async () => {
    const { rollbackId, tip } = await seed({ later: "alpha", bad: [VB] });
    const out = await apply(rollbackId);
    expect(out).toMatchObject({ ok: false, error: "rollback_stuck" });
    if (out.ok) throw new Error("ok");
    expect(out.plan?.refused).toContainEqual({
      path: theme("alpha"),
      reason: `${PROD_ROLLBACK_REFUSAL.keptVersion} ${VG}`,
    });
    expect(develop()).toBe(tip);
    expect(refWrites()).toEqual([]);
  });

  it("both named: both go back to Vp's bytes", async () => {
    const { rollbackId, vp } = await seed({ later: "beta", bad: [VB, VG] });
    expect(state().rollbacks[rollbackId]).not.toHaveProperty("kept_version_ids");
    expect(await apply(rollbackId)).toMatchObject({ ok: true, state: "reverted" });
    expect(servedAt(develop())).toEqual(blobsOf(vp));
  });

  it("an earlier rollback's Vr left out serves Vp's very bytes: nothing to keep", async () => {
    const { rollbackId, vp, vb } = await seed();
    const first = await apply(rollbackId);
    if (!first.ok) throw new Error("run");
    const bad = gh.seedCommit([develop()], vb, { login: "publisher[bot]" });
    editState((s) => {
      s.versions[first.version_id!]!.state = "superseded";
      s.seq += 1;
      publishedVersion(s, {
        id: VG,
        commit: bad,
        base: develop(),
        files: vb,
        seq: s.seq,
        themes: ["alpha"],
      });
      s.pointer.prod = { version_id: VG, epoch: s.pointer.prod!.epoch + 1 };
      s.cursor.prod = bad;
    });
    gh.refs.set("heads/develop", bad);
    const r = await op("rollback", { channel: "prod", to_version_id: VP, bad_version_ids: [VG] });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).not.toHaveProperty("kept_version_ids");
    expect(await apply(r.body.rollback_id as string)).toMatchObject({
      ok: true,
      state: "reverted",
    });
    expect(servedAt(develop())).toEqual(blobsOf(vp));
  });
});

// ---------------------------------------------------------------- the plan before the rollback

describe("#1067 (review): the plan by to_version_id, before the pointer moves", () => {
  const preview = (extra: Record<string, unknown> = {}) =>
    runProdRollback(deps(), { channel: "prod", to_version_id: VP, ...extra });

  it("answers the plan and who loses what; the DO, develop and the pointer are untouched", async () => {
    const { slug } = seedVersions();
    const before = snapshot();
    ops = [];
    const out = await preview();
    expect(out, JSON.stringify(out)).toMatchObject({
      ok: false,
      stage: "dry_run",
      error: "dry_run",
      rollback_id: null,
      plan: {
        outcome: "revert",
        to_commit: P1,
        restore: [theme(slug)],
        aggregates: [QUALITY],
        hidden_from_readers: [{ version_id: VB, themes: [slug], bad: true }],
      },
    });
    expect(ops).toEqual(["prod_rollback_inspect"]);
    expect(snapshot()).toBe(before);
    expect(state().pointer.prod?.version_id).toBe(VB);
    expect(repoWrites()).toEqual([]);
    // what it said is what the rollback then does
    const r = await op("rollback", { channel: "prod", to_version_id: VP });
    expect(await apply(r.body.rollback_id as string)).toMatchObject({
      ok: true,
      state: "reverted",
      changed: [QUALITY, theme(slug)].sort(),
    });
  });

  it("two later versions: refused as `rollback` refuses it, with the list; with a list: stuck, Vg hidden", async () => {
    seedVersions({ later: "beta" });
    expect(await preview()).toMatchObject({
      ok: false,
      stage: "precheck",
      error: "bad_version_ids_required",
      refusal: { versions: [{ version_id: VB }, { version_id: VG }] },
    });
    expect(await preview({ bad_version_ids: [VB] })).toMatchObject({
      stage: "dry_run",
      plan: {
        outcome: "stuck",
        hidden_from_readers: [
          { version_id: VB, themes: ["alpha"], bad: true },
          { version_id: VG, themes: ["beta"], bad: false },
        ],
      },
    });
  });

  it("runs apply's checks: a cursor off develop, a T not after Vp, a lost object", async () => {
    const { vp } = seedVersions();
    const stray = gh.seedCommit([], { "stray.txt": "x" }, { message: "stray" });
    editState((s) => {
      s.cursor.prod = stray;
    });
    expect(await preview()).toMatchObject({ stage: "dry_run", error: "cursor_regress" });
    editState((s) => {
      s.cursor.prod = P2;
      s.versions[VP]!.base_tip = stray;
    });
    expect(await preview()).toMatchObject({
      stage: "dry_run",
      error: "tip_not_after_pointer",
      plan: { outcome: "revert" },
    });
    // an object of Vp is gone: refused by the DO, exactly as `rollback`
    prodBucket.data.delete(`objects/sha256/${sha256(vp[theme("alpha")]!)}`);
    const asked = await preview();
    const real = await op("rollback", { channel: "prod", to_version_id: VP });
    expect(asked).toMatchObject({ stage: "precheck", error: "bad_rollback_target" });
    expect(real.body).toMatchObject({ error: "bad_rollback_target" });
  });

  it("an object lost after the rollback started: the dry run says so", async () => {
    const { rollbackId, vp } = await seed();
    prodBucket.data.delete(`objects/sha256/${sha256(vp[theme("alpha")]!)}`);
    expect(
      await runProdRollback(deps(), { channel: "prod", rollback_id: rollbackId }),
    ).toMatchObject({ stage: "dry_run", error: "object_missing" });
  });

  it("closed by default: the DO refuses the preview too", async () => {
    seedVersions();
    newDo(["shadow"]);
    const r = await op("prod_rollback_inspect", { to_version_id: VP });
    expect([r.status, r.body.error]).toEqual([409, "channel_not_allowed"]);
  });
});

// ---------------------------------------------------------------- operator exits (runbook)

/** A request of a fixed theme, as the site enqueues it. */
const enqueuePublish = (id: string, slug: string) =>
  op("enqueue", {
    kind: "publish",
    channel: "prod",
    request_id: id,
    payload: { slug, event_time: iso(clock) },
  });

/**
 * The next prod publish, built from `tip` with the DO's own ops (the real
 * publish job needs a verify run; the DO's rules are what the exits rest on).
 * Answers the first refusal, or the flip.
 */
async function publishFrom(tip: string, versionId: string, change: Record<string, string>) {
  const c = await op("claim", {});
  expect((c.body.item as { kind?: string } | null)?.kind, JSON.stringify(c.body)).toBe("publish");
  const lease_id = c.body.lease_id as string;
  const commit = gh.seedCommit([tip], change, { login: "publisher[bot]" });
  const files: Record<string, string> = {};
  for (const p of Object.keys(servedAt(commit))) files[p] = gh.fileAt(commit, p)!;
  const { entries, digest } = putObjects(files);
  const tree = gh.commits.get(commit)!.tree;
  const reg = await op("register_version_internal", {
    lease_id,
    version_id: versionId,
    base_tip: tip,
    will_commit: true,
    themes: ["alpha"],
    gate: passedGate(tip, "publish", { tree, files_sha256: digest }),
    cursor_from: c.body.cursor,
    aggregates_unverified: [],
    prod_freshness: {
      pointer_base: c.body.pointer_base_tip,
      develop_tip: tip,
      behind_by: 0,
      behind_ms: 0,
    },
  });
  if (reg.status !== 200) {
    await op("done", { lease_id, outcome: "retry" });
    return reg;
  }
  const led = await op("ledger_created", {
    lease_id,
    version_id: versionId,
    commit_sha: commit,
    parent_shas: [tip],
    commit_tree: tree,
  });
  expect(led.status, JSON.stringify(led.body)).toBe(200);
  const manifest_key = `releases/prod/${versionId.slice(2, 18)}-${versionId}.json`;
  prodBucket.data.set(
    manifest_key,
    JSON.stringify({
      schema: "paperpilot-release-v1",
      channel: "prod",
      version_id: versionId,
      kind: "publish",
      data_commit: commit,
      publisher_commit: commit,
      build_epoch: c.body.epoch,
      int8_kernel: "x64-vnni",
      files: entries,
    }),
  );
  const prep = await op("prepare_commit", { lease_id, version_id: versionId, manifest_key });
  expect(prep.status, JSON.stringify(prep.body)).toBe(200);
  gh.refs.set("heads/develop", commit);
  expect((await op("ref_updated", { lease_id, version_id: versionId })).status).toBe(200);
  return op("flip", { lease_id, version_id: versionId, expected_epoch: c.body.epoch });
}

/** The `*` hold stands: a waiting publish is never handed out. */
async function publishingStopped() {
  const c = await op("claim", {});
  expect(c.body.item, JSON.stringify(c.body)).toBeNull();
}

describe("#1067 (review M3): every operator exit of the runbook, end to end", () => {
  const V_NEXT = "v-20261228T040000Z-0000e1";
  const FIXED = '{"nodes":[1,2,3,4],"edges":[1,2]}\n';

  /** stuck because a bot changed beta after the bad version */
  async function stuckOnBeta() {
    const w = await seed();
    const beta = '{"nodes":[9],"edges":[]}\n';
    gh.refs.set(
      "heads/develop",
      gh.seedCommit([P2], { [theme("beta")]: beta }, { login: "github-actions[bot]" }),
    );
    expect(await apply(w.rollbackId)).toMatchObject({ error: "rollback_stuck" });
    expect((await enqueuePublish("req-next", "alpha")).status).toBe(200);
    await publishingStopped();
    return { ...w, beta };
  }

  it("exit A (stuck): a person makes develop equal Vp, retry_rollback, the job ends unchanged, publishing goes on", async () => {
    const { rollbackId, vp } = await stuckOnBeta();
    // retried without the person's change: stuck again, the hold stays
    expect((await op("retry_rollback", { rollback_id: rollbackId })).status).toBe(200);
    expect(await apply(rollbackId)).toMatchObject({ error: "rollback_stuck" });
    expect(prodHold()?.rollback_id).toBe(rollbackId);
    gh.refs.set("heads/develop", gh.seedCommit([develop()], vp, { login: "human" }));
    expect((await op("retry_rollback", { rollback_id: rollbackId })).status).toBe(200);
    const out = await apply(rollbackId);
    expect(out, JSON.stringify(out)).toMatchObject({ ok: true, state: "unchanged" });
    expect(state().rollbacks[rollbackId]?.state).toBe("done");
    expect(prodHold()).toBeUndefined();
    const f = await publishFrom(develop(), V_NEXT, { [theme("alpha")]: FIXED });
    expect(f.status, JSON.stringify(f.body)).toBe(200);
    expect(state().pointer.prod?.version_id).toBe(V_NEXT);
  });

  it("exit B (stuck): a person fixes only alpha, clear_rollback_hold with that tip; the next publish from it serves the later beta again", async () => {
    const { rollbackId, vp, beta } = await stuckOnBeta();
    const fix = { [theme("alpha")]: vp[theme("alpha")]!, [QUALITY]: vp[QUALITY]! };
    const bare = await op("clear_rollback_hold", {
      channel: "prod",
      rollback_id: rollbackId,
      confirm_ref_reverted: true,
    });
    expect([bare.status, bare.body.error]).toEqual([409, "reverted_tip_required"]);
    const tip1 = gh.seedCommit([develop()], fix, { login: "human" });
    gh.refs.set("heads/develop", tip1);
    const clear = (reverted_tip: string) =>
      op("clear_rollback_hold", { channel: "prod", rollback_id: rollbackId, reverted_tip });
    expect((await clear(tip1)).status).toBe(200);
    expect(prodHold()).toBeUndefined();
    // readers stay on Vp until the next publish flips
    expect(state().pointer.prod?.version_id).toBe(VP);
    // develop moved on: refused until the operator names the new tip
    const tip2 = gh.seedCommit([tip1], { "apps/x.ts": "code\n" }, { login: "human" });
    gh.refs.set("heads/develop", tip2);
    const early = await publishFrom(tip2, V_NEXT, { [theme("alpha")]: FIXED });
    expect([early.status, early.body.error]).toEqual([409, "tip_not_reverted_tip"]);
    expect((await clear(tip2)).body).toMatchObject({ ok: true, rebound: true });
    const f = await publishFrom(tip2, V_NEXT, { [theme("alpha")]: FIXED });
    expect(f.status, JSON.stringify(f.body)).toBe(200);
    expect(state().pointer.prod?.version_id).toBe(V_NEXT);
    expect(state().reverted_tips.prod).toBeUndefined();
    const served = JSON.parse(prodBucket.data.get(state().versions[V_NEXT]!.manifest_key!)!);
    expect(served.files[theme("beta")].git_blob).toBe(gitBlob(beta));
  });

  it("exit C (held): a person deletes the added file, retry_rollback, the job reverts the rest, publishing goes on", async () => {
    const { rollbackId, slug, vp } = await seed({ addsFile: true });
    expect(await apply(rollbackId)).toMatchObject({ error: "rollback_held", item_outcome: "held" });
    expect((await enqueuePublish("req-next", "alpha")).status).toBe(200);
    await publishingStopped();
    // a held record is never cleared by hand
    const clear = await op("clear_rollback_hold", {
      channel: "prod",
      rollback_id: rollbackId,
      reverted_tip: develop(),
    });
    expect([clear.status, clear.body.error]).toEqual([409, "rollback_held_use_retry"]);
    expect((await op("retry_rollback", { rollback_id: rollbackId })).status).toBe(200);
    expect(await apply(rollbackId)).toMatchObject({ item_outcome: "held" });
    gh.refs.set(
      "heads/develop",
      gh.seedCommit([develop()], { [theme(slug, "extra.json")]: null }, { login: "human" }),
    );
    expect((await op("retry_rollback", { rollback_id: rollbackId })).status).toBe(200);
    const out = await apply(rollbackId);
    expect(out, JSON.stringify(out)).toMatchObject({ ok: true, state: "reverted" });
    expect(servedAt(develop())).toEqual(blobsOf(vp));
    expect(prodHold()).toBeUndefined();
    const f = await publishFrom(develop(), V_NEXT, { [theme("alpha")]: FIXED });
    expect(f.status, JSON.stringify(f.body)).toBe(200);
  });

  it("exit D (Vp's evidence is gone while reverting): mark_rollback_stuck, then exit B", async () => {
    const { rollbackId, vp } = await seed();
    prodBucket.data.delete(state().versions[VP]!.manifest_key!);
    expect(await apply(rollbackId)).toMatchObject({
      stage: "evidence",
      error: "target_manifest_missing",
    });
    // nothing recorded, so the record would wait for ever: the operator ends it
    expect(state().rollbacks[rollbackId]?.state).toBe("reverting");
    const soft = await op("mark_rollback_stuck", { rollback_id: rollbackId });
    expect([soft.status, soft.body.error]).toEqual([409, "force_required"]);
    const hard = await op("mark_rollback_stuck", { rollback_id: rollbackId, force: true });
    expect(hard.status).toBe(200);
    const tip = gh.seedCommit([develop()], vp, { login: "human" });
    gh.refs.set("heads/develop", tip);
    const clear = await op("clear_rollback_hold", {
      channel: "prod",
      rollback_id: rollbackId,
      reverted_tip: tip,
    });
    expect(clear.status, JSON.stringify(clear.body)).toBe(200);
    expect((await enqueuePublish("req-next", "alpha")).status).toBe(200);
    const f = await publishFrom(tip, V_NEXT, { [theme("alpha")]: FIXED });
    expect(f.status, JSON.stringify(f.body)).toBe(200);
  });
});

// ---------------------------------------------------------------- the review's lows and prod-shaped gaps

describe("#1067 (review): Vr after a stop, repair, the claim, aggregates", () => {
  it("L1: Vr landed, then another theme changed: stuck, the record and the one alert name the path; retry closes Vr", async () => {
    const { rollbackId, vp } = await seed();
    crashAt = "flip";
    await apply(rollbackId).catch(() => undefined);
    revive();
    const vr = Object.values(state().versions).find((v) => v.publisher_commit === develop())!;
    gh.refs.set(
      "heads/develop",
      gh.seedCommit([develop()], { [theme("beta")]: '{"nodes":[9],"edges":[]}\n' }),
    );
    clock += 16 * MIN;
    const nAlerts = alerts().length;
    const out = await apply(rollbackId);
    expect(out).toMatchObject({
      ok: false,
      error: "stuck_stuck_after_commit",
      item_outcome: "failed",
      plan: { refused: [{ path: theme("beta") }] },
    });
    expect(state().rollbacks[rollbackId]).toMatchObject({
      state: "stuck",
      stuck_refusals: [{ path: theme("beta"), reason: PROD_ROLLBACK_REFUSAL.outsideTheme }],
    });
    const told = alerts().slice(nAlerts);
    expect(told.map((a) => a.kind)).toEqual(["rollback_stuck"]);
    expect(told[0]!.detail).toContain(theme("beta"));
    // the ended record's Vr: superseded by the repair, never flipped, no rebuild
    clock += 6 * MIN;
    await pub.alarm();
    expect(state().versions[vr.version_id]!.state).toBe("superseded");
    expect(rebuilds()).toEqual([]);
    expect(state().pointer.prod?.version_id).toBe(VP);
    // exit A
    gh.refs.set("heads/develop", gh.seedCommit([develop()], vp, { login: "human" }));
    expect((await op("retry_rollback", { rollback_id: rollbackId })).status).toBe(200);
    expect(await apply(rollbackId)).toMatchObject({
      ok: true,
      state: "unchanged",
      version_id: vr.version_id,
    });
  });

  it("held after Vr landed: Vr's commit serves Vp, so it is not recorded as a partial revert", async () => {
    const { rollbackId, slug } = await seed();
    crashAt = "flip";
    await apply(rollbackId).catch(() => undefined);
    revive();
    gh.refs.set(
      "heads/develop",
      gh.seedCommit([develop()], { [theme(slug, "new.json")]: '{"y":1}\n' }),
    );
    clock += 16 * MIN;
    expect(await apply(rollbackId)).toMatchObject({ item_outcome: "held" });
    expect(state().rollbacks[rollbackId]).toMatchObject({ state: "held", partial_version_ids: [] });
    clock += 6 * MIN;
    await pub.alarm();
    expect(rebuilds()).toEqual([]);
  });

  it("flip re-checks the evidence: Vp's pin changed after prepare_commit, Vr never serves", async () => {
    const { rollbackId } = await seed();
    const out = await apply(rollbackId, {
      between: (step) => {
        if (step !== "prepared") return;
        editState((s) => {
          s.versions[VP]!.gate!.files_sha256 = "f".repeat(64);
        });
      },
    });
    expect(out).toMatchObject({
      ok: false,
      error: "flip_rollback_evidence_digest_mismatch",
      item_outcome: "retry",
    });
    expect(state().pointer.prod?.version_id).toBe(VP);
    expect(prodHold()?.rollback_id).toBe(rollbackId);
    clock += 6 * MIN;
    await pub.alarm();
    expect(state().pointer.prod?.version_id).toBe(VP);
    expect(await apply(rollbackId)).toMatchObject({
      stage: "evidence",
      error: "target_bytes_unpinned",
    });
  });

  it("repair never flips a prod Vr (condition 5): found on develop after its hold was cleared", async () => {
    const { rollbackId } = await seed();
    gh.faults.push({
      method: "PATCH",
      path: /\/git\/refs\/heads\/develop$/,
      status: 502,
      apply: true,
    });
    expect(await apply(rollbackId)).toMatchObject({ item_outcome: "deferred" });
    const vr = develop();
    const mark = await op("mark_rollback_stuck", { rollback_id: rollbackId, force: true });
    expect(mark.status).toBe(200);
    const clear = await op("clear_rollback_hold", {
      channel: "prod",
      rollback_id: rollbackId,
      reverted_tip: vr,
    });
    expect(clear.status, JSON.stringify(clear.body)).toBe(200);
    // the next job of any kind looks the commit up
    expect((await op("enqueue", { kind: "ingest", channel: "prod" })).status).toBe(200);
    const c = await op("claim", {});
    expect(c.body.unresolved_commits).toEqual([vr]);
    const seen = await op("ref_observed", {
      lease_id: c.body.lease_id,
      channel: "prod",
      commits: { [vr]: true },
    });
    expect(seen.body.commits).toEqual({ [vr]: "committed" });
    clock += 6 * MIN;
    const [res] = await pub.runRepair();
    expect(res?.body).toMatchObject({ action: "superseded" });
    expect(res?.body.reasons).toContain("5: a rollback version flips only in its job");
    expect(state().pointer.prod?.version_id).toBe(VP);
    expect(rebuilds()).toEqual([]);
  });

  it("L2: called during its own wait, the job leaves a shadow item alone (claim_request, not claim)", async () => {
    const { rollbackId } = await seed();
    gh.faults.push({
      method: "PATCH",
      path: /\/git\/refs\/heads\/develop$/,
      status: 502,
      apply: true,
    });
    expect(await apply(rollbackId)).toMatchObject({ item_outcome: "deferred" });
    expect((await op("enqueue", { kind: "ingest", channel: "shadow" })).status).toBe(200);
    const shadowItem = () => Object.values(state().queue).find((i) => i.channel === "shadow");
    const before = shadowItem();
    ops = [];
    expect(await apply(rollbackId)).toMatchObject({ stage: "claim", error: "target_not_ready" });
    expect(shadowItem()).toEqual(before);
    expect(ops).toEqual(["prod_rollback_inspect", "claim_request"]);
  });

  it("claim_request for a rollback: closed by default, prod only, a known reverting record", async () => {
    const { rollbackId } = await seed();
    const ask = (over: Record<string, unknown> = {}) =>
      op("claim_request", {
        channel: "prod",
        kind: "rollback",
        rollback_id: rollbackId,
        ...over,
      });
    expect((await ask({ channel: "shadow" })).body.error).toBe("claim_target_not_prod");
    expect((await ask({ rollback_id: "" })).body.error).toBe("bad_claim_target");
    expect((await ask({ rollback_id: "r-none" })).body).toMatchObject({
      item: null,
      reason: "target_missing",
    });
    newDo(["shadow"]);
    const closed = await ask();
    expect([closed.status, closed.body.error]).toEqual([400, "channel_not_allowed"]);
    newDo();
    expect((await ask()).body.item).toMatchObject({ kind: "rollback", channel: "prod" });
    expect((await ask()).body).toMatchObject({ item: null, reason: "busy" });
  });

  it("L3: someone changed an aggregate after the bad version: stuck, not rewound", async () => {
    const { rollbackId } = await seed();
    const table = SERVED_EXACT_PATHS[2]!;
    const moved = gh.seedCommit([P2], { [table]: '{"rows":[1]}\n' }, { login: "human" });
    gh.refs.set("heads/develop", moved);
    const out = await apply(rollbackId);
    expect(out).toMatchObject({
      ok: false,
      error: "rollback_stuck",
      plan: { refused: [{ path: table, reason: PROD_ROLLBACK_REFUSAL.aggregateChanged }] },
    });
    expect(develop()).toBe(moved);
  });

  it("retry_rollback on prod: only a held/stuck record that still owns the '*' hold", async () => {
    const { rollbackId } = await seed({ addsFile: true });
    const retry = async (id: string) => {
      const r = await op("retry_rollback", { rollback_id: id });
      return [r.status, r.body.error];
    };
    expect((await retry("r-nope"))[0]).toBe(404);
    expect(await retry(rollbackId)).toEqual([409, "rollback_not_held_or_stuck"]);
    expect(await apply(rollbackId)).toMatchObject({ item_outcome: "held" });
    editState((s) => {
      s.holds["prod|*"]!.rollback_id = "r-other";
    });
    expect(await retry(rollbackId)).toEqual([409, "hold_of_another_rollback"]);
  });

  it("prune keeps the versions a record must not rewind (kept_version_ids)", async () => {
    const { rollbackId } = await seed({ later: "beta", bad: [VB] });
    expect(await apply(rollbackId)).toMatchObject({ item_outcome: "stuck" });
    const s = state();
    s.pointer.prod!.version_id = VP;
    // as when the bad version is the newest one: the kept one is named nowhere else
    s.rollbacks[rollbackId]!.from_version_id = VB;
    for (let i = 0; i < PUBLISHER_LIMITS.keepFlippedPerChannel + 1; i += 1) {
      const id = `v-20261228T050000Z-${i.toString(16).padStart(6, "0")}`;
      s.versions[id] = { ...s.versions[VB]!, version_id: id, flip_seq: 1_000 + i };
    }
    const n = Object.keys(s.versions).length;
    prune(s, START + 40 * 24 * 60 * MIN);
    expect(Object.keys(s.versions).length).toBeLessThan(n);
    expect(s.versions[VG]).toBeDefined();
  });

  it("repair of a shadow Vr whose queue item was pruned is judged by the shadow rules", () => {
    const s = emptyPublisherState();
    const v = {
      version_id: VP,
      channel: "shadow",
      kind: "rollback",
      state: "committed",
      base_tip: "b".repeat(40),
      publisher_commit: "c".repeat(40),
      build_epoch: 0,
      queue_item_id: "pruned",
      request_id: null,
      themes: [],
    } as unknown as VersionRow;
    const reasons = repairConditions(s, v, START);
    expect(reasons).toContain("6: gate_required");
    expect(reasons).not.toContain("6: rollback_evidence_required");
  });
});

// ---------------------------------------------------------------- the DO's rule

describe("#1067: the DO's Vr rule (D-57-40)", () => {
  it("register_version_internal: a prod Vr without evidence, or with another digest, is refused", async () => {
    const { rollbackId } = await seed();
    const c = await publisher("claim" as never, {});
    const claimed = (await c.json()) as { lease_id: string; cursor: string | null };
    const body = {
      lease_id: claimed.lease_id,
      version_id: "v-20261228T030000Z-0000c1",
      base_tip: P2,
      will_commit: true,
      themes: ["alpha"],
      cursor_from: claimed.cursor,
      aggregates_unverified: [QUALITY],
    };
    const reg = async (extra: Record<string, unknown>) => {
      const r = await publisher("register_version_internal" as never, { ...body, ...extra });
      return [r.status, ((await r.json()) as { error?: string }).error];
    };
    expect(await reg({})).toEqual([409, "rollback_evidence_required"]);
    const s = state();
    const good = {
      schema: PROD_ROLLBACK_EVIDENCE_SCHEMA,
      rollback_id: rollbackId,
      to_version_id: VP,
      to_manifest_key: s.versions[VP]!.manifest_key!,
      to_files_sha256: publishedFilesDigest(s.versions[VP]!)!,
      base_tip: P2,
    };
    expect(await reg({ rollback_evidence: { ...good, to_files_sha256: "f".repeat(64) } })).toEqual([
      409,
      "rollback_evidence_digest_mismatch",
    ]);
    expect(await reg({ rollback_evidence: { ...good, base_tip: P1 } })).toEqual([
      409,
      "rollback_evidence_tip_mismatch",
    ]);
    // the public op never takes it
    const pubReg = await publisher("register_version" as never, {
      ...body,
      rollback_evidence: good,
    });
    expect(pubReg.status).toBe(400);
    expect(Object.keys(state().versions)).not.toContain(body.version_id);
  });

  const ev = (over: Partial<ProdRollbackEvidence> = {}): ProdRollbackEvidence => ({
    schema: PROD_ROLLBACK_EVIDENCE_SCHEMA,
    rollback_id: "r-1",
    to_version_id: VP,
    to_manifest_key: `releases/prod/x-${VP}.json`,
    to_files_sha256: "a".repeat(64),
    base_tip: "b".repeat(40),
    ...over,
  });
  function world() {
    const s = emptyPublisherState();
    s.versions[VP] = {
      version_id: VP,
      channel: "prod",
      kind: "publish",
      state: "flipped",
      manifest_key: `releases/prod/x-${VP}.json`,
      flipped_at: 1,
      gate: {
        mode: "publish",
        passed: true,
        tip: "c".repeat(40),
        tree: "e".repeat(40),
        files_sha256: "a".repeat(64),
      },
    } as unknown as VersionRow;
    const item = {
      item_id: "q-1",
      kind: "rollback",
      channel: "prod",
      payload: { rollback_id: "r-1" },
    } as unknown as QueueItem;
    s.queue["q-1"] = item;
    s.rollbacks["r-1"] = {
      rollback_id: "r-1",
      channel: "prod",
      to_version_id: VP,
      queue_item_id: "q-1",
      state: "reverting",
      bad_version_ids: [VB],
    } as never;
    return { s, item };
  }

  it("accepts only the record's target by its pinned digest, manifest and tip", () => {
    const { s, item } = world();
    const tip = "b".repeat(40);
    expect(prodRollbackEvidenceProblem(s, item, ev(), tip)).toBeNull();
    expect(prodRollbackEvidenceProblem(s, item, ev({ to_files_sha256: "f".repeat(64) }), tip)).toBe(
      "rollback_evidence_digest_mismatch",
    );
    expect(
      prodRollbackEvidenceProblem(s, item, ev({ to_manifest_key: "releases/prod/y.json" }), tip),
    ).toBe("rollback_evidence_manifest_mismatch");
    expect(prodRollbackEvidenceProblem(s, item, ev({ to_version_id: VB }), tip)).toBe(
      "rollback_evidence_other_rollback",
    );
    expect(prodRollbackEvidenceProblem(s, item, ev(), "d".repeat(40))).toBe(
      "rollback_evidence_tip_mismatch",
    );
    s.versions[VP]!.flipped_at = null;
    expect(prodRollbackEvidenceProblem(s, item, ev(), tip)).toBe("rollback_target_not_published");
    s.versions[VP]!.flipped_at = 1;
    s.rollbacks["r-1"]!.state = "stuck";
    expect(prodRollbackEvidenceProblem(s, item, ev(), tip)).toBe("rollback_not_reverting");
  });

  it("a failed gate is no pin; parse takes exactly the six fields", () => {
    const { s } = world();
    (s.versions[VP]!.gate as { passed: boolean }).passed = false;
    expect(publishedFilesDigest(s.versions[VP]!)).toBeNull();
    expect(parseProdRollbackEvidence(ev())).toEqual(ev());
    expect(parseProdRollbackEvidence({ ...ev(), extra: 1 })).toBeNull();
    expect(
      parseProdRollbackEvidence({ ...ev(), to_manifest_key: "releases/shadow/x.json" }),
    ).toBeNull();
  });

  it("the plan never touches another theme and refuses a removal on develop", () => {
    const f = (c: string) => ({
      sha256: sha256(c),
      size: c.length,
      git_blob: gitBlob(c),
      content_type: "application/json",
    });
    const plan = planProdRollback({
      tip: "b".repeat(40),
      toVersionId: VP,
      target: { [theme("alpha")]: f("a1"), [theme("alpha", "x.json")]: f("x"), [QUALITY]: f("q1") },
      atTip: new Map([
        [theme("alpha"), { mode: "100644", sha: gitBlob("a2") }],
        [QUALITY, { mode: "100644", sha: gitBlob("q2") }],
      ]),
      themes: ["alpha"],
      audited: [],
      badBytes: new Map([
        [QUALITY, gitBlob("q2")],
        [theme("alpha"), gitBlob("a2")],
      ]),
    });
    expect(plan.outcome).toBe("stuck");
    expect(plan.refused).toEqual([
      { path: theme("alpha", "x.json"), reason: PROD_ROLLBACK_REFUSAL.removedOnDevelop },
    ]);
  });
});

// ---------------------------------------------------------------- #1067, before prod opens

describe("#1067 before prod (N1): a later change to the rolled-back theme is never overwritten", () => {
  const LATER = '{"nodes":[1,2,3,4,5],"edges":[1]}\n';
  const later = (parent: string) =>
    gh.seedCommit([parent], { [theme("alpha")]: LATER }, { login: "human" });

  it("a person changed alpha after the bad version: stuck, one alert, develop untouched; exit A ends it", async () => {
    const { rollbackId, vp } = await seed();
    const moved = later(P2);
    gh.refs.set("heads/develop", moved);
    const nAlerts = alerts().length;
    const dry = await runProdRollback(deps(), { channel: "prod", rollback_id: rollbackId });
    const out = await apply(rollbackId);
    for (const o of [dry, out]) {
      if (o.ok) throw new Error("ok");
      expect(o.plan).toMatchObject({
        outcome: "stuck",
        refused: [{ path: theme("alpha"), reason: PROD_ROLLBACK_REFUSAL.themeChanged }],
      });
    }
    expect(out).toMatchObject({ error: "rollback_stuck", item_outcome: "stuck" });
    expect(develop()).toBe(moved);
    expect(refWrites()).toEqual([]);
    expect(
      alerts()
        .slice(nAlerts)
        .map((a) => a.kind),
    ).toEqual(["rollback_stuck"]);
    // the forward path (exit A): a person puts Vp's bytes back, then the retry closes the record
    gh.refs.set("heads/develop", gh.seedCommit([moved], vp, { login: "human" }));
    expect((await op("retry_rollback", { rollback_id: rollbackId })).status).toBe(200);
    expect(await apply(rollbackId)).toMatchObject({ ok: true, state: "unchanged" });
    expect(prodHold()).toBeUndefined();
  });

  it("only the file mode changed since: stuck too", async () => {
    const { rollbackId, vb } = await seed();
    const content = vb[theme("alpha")]!;
    const moved = gh.seedCommit(
      [P2],
      { [theme("alpha")]: { content, mode: "100755" } },
      { login: "human" },
    );
    gh.refs.set("heads/develop", moved);
    const out = await apply(rollbackId);
    if (out.ok) throw new Error("ok");
    expect(out.plan?.refused).toEqual([
      { path: theme("alpha"), reason: PROD_ROLLBACK_REFUSAL.themeChanged },
    ]);
    expect(develop()).toBe(moved);
  });

  it("changed between two bad versions (Vb alpha, a person's alpha, Vg beta, both named): stuck", async () => {
    const { vb } = seedVersions();
    const human = later(P2);
    const vg = {
      ...vb,
      [theme("alpha")]: LATER,
      [theme("beta")]: '{"nodes":[1,2,3],"edges":[1,2]}\n',
      [QUALITY]: '{"generated_at":"2026-12-28T02:30:00Z"}\n',
    };
    const tip = gh.seedCommit([human], vg, { login: "publisher[bot]" });
    editState((s) => {
      publishedVersion(s, {
        id: VG,
        commit: tip,
        base: human,
        files: vg,
        seq: 3,
        themes: ["beta"],
      });
      s.versions[VB]!.state = "superseded";
      s.pointer.prod = { version_id: VG, epoch: 3 };
      s.cursor.prod = tip;
    });
    gh.refs.set("heads/develop", tip);
    const r = await op("rollback", {
      channel: "prod",
      to_version_id: VP,
      bad_version_ids: [VB, VG],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const out = await apply(r.body.rollback_id as string);
    expect(out).toMatchObject({ ok: false, error: "rollback_stuck" });
    if (out.ok) throw new Error("ok");
    expect(out.plan?.refused).toEqual([
      { path: theme("alpha"), reason: PROD_ROLLBACK_REFUSAL.themeChanged },
    ]);
    expect(develop()).toBe(tip);
  });
});

describe("#1067 before prod: `rollback` with the pointer the plan was read on", () => {
  it("the plan names it; the same pointer passes, another one is 409 and writes nothing", async () => {
    seedVersions();
    const plan = await runProdRollback(deps(), { channel: "prod", to_version_id: VP });
    if (plan.ok) throw new Error("ok");
    expect(plan.plan?.pointer_version_id).toBe(VB);
    const ask = (expected_pointer_version_id: unknown) =>
      op("rollback", { channel: "prod", to_version_id: VP, expected_pointer_version_id });
    const before = snapshot();
    const moved = await ask(VG);
    expect([moved.status, moved.body.error, moved.body.pointer_version_id]).toEqual([
      409,
      "pointer_version_moved",
      VB,
    ]);
    for (const bad of [null, 7]) {
      const r = await ask(bad);
      expect([r.status, r.body.error]).toEqual([400, "bad_expected_pointer_version_id"]);
    }
    expect(snapshot()).toBe(before);
    expect(state().pointer.prod?.version_id).toBe(VB);
    // forward: the plan read again names the pointer as it is now
    expect((await ask(plan.plan!.pointer_version_id)).status).toBe(200);
    expect(state().pointer.prod?.version_id).toBe(VP);
  });
});

describe("#1067 before prod: a wait that ended the rollback is not called a wait", () => {
  it("the 30 minutes of waits are over: the record is stuck, `waits_exhausted`", async () => {
    const { rollbackId } = await seed();
    gh.faults.push({
      method: "PATCH",
      path: /\/git\/refs\/heads\/develop$/,
      status: 502,
    });
    expect(await apply(rollbackId)).toMatchObject({ item_outcome: "deferred" });
    clock += 31 * MIN;
    gh.faults.push({ method: "GET", path: /\/git\/ref\/heads\/develop$/, status: 503 });
    expect(await apply(rollbackId)).toMatchObject({
      error: "ref_look_failed",
      item_outcome: "waits_exhausted",
    });
    expect(state().rollbacks[rollbackId]?.state).toBe("stuck");
    expect(alerts("rollback_stuck")).toHaveLength(1);
  });
});
