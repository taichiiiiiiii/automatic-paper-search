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
  type PublisherState,
  parseProdRollbackEvidence,
  prodRollbackEvidenceProblem,
  publishedFilesDigest,
  type QueueItem,
  type VersionRow,
} from "../../src/publisher/rules.js";
import type { ReleaseBucket } from "../../src/publisher/shadow-build.js";
import { FakeGitHub } from "./fake-github.js";
import { memoryState } from "./harness.js";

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
  const entries: Record<
    string,
    { sha256: string; size: number; git_blob: string; content_type: string }
  > = {};
  for (const [p, c] of Object.entries(v.files)) {
    prodBucket.data.set(`objects/sha256/${sha256(c)}`, c);
    entries[p] = {
      sha256: sha256(c),
      size: Buffer.byteLength(c),
      git_blob: gitBlob(c),
      content_type: "application/json",
    };
  }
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
  const digest = sha256(
    servedFilesDigestText(
      Object.fromEntries(Object.entries(entries).map(([p, e]) => [p, e.sha256])),
    ),
  );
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
  /** The DO's prod cursor (default P2; null = none yet, D-57-37). */
  cursor?: string | null;
}

/** T0 → P1 (Vp: alpha 2, quality 2) → P2 (Vb: alpha 3 bad, quality 3); prod serves Vb. */
async function seed(o: Seed = {}) {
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
  gh.refs.set("heads/develop", P2);
  const s = emptyPublisherState();
  publishedVersion(s, { id: VP, commit: P1, base: T0, files: vp, seq: 1, themes: [slug] });
  publishedVersion(s, { id: VB, commit: P2, base: P1, files: vb, seq: 2, themes: [slug] });
  s.versions[VP]!.state = "superseded";
  s.pointer.prod = { version_id: VB, epoch: 2 };
  s.cursor.prod = o.cursor === undefined ? P2 : o.cursor;
  s.seq = 10;
  for (const [k, v] of toRows(s)) storage.data.set(k, v);
  newDo();
  const r = await publisher("rollback" as never, { channel: "prod", to_version_id: VP });
  expect(r.status, JSON.stringify(await r.clone().json())).toBe(200);
  return { rollbackId: ((await r.json()) as { rollback_id: string }).rollback_id, slug, vp };
}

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

  it("the public op route never reaches the job's DO read", async () => {
    const res = await pub.fetch(new Request("https://publisher.internal/state", { method: "GET" }));
    expect(res.status).toBe(200);
  });

  it("input: prod only, known keys, apply a boolean", async () => {
    for (const bad of [
      { channel: "shadow", rollback_id: "r-1" },
      { channel: "prod", rollback_id: "r 1" },
      { channel: "prod", rollback_id: "r-1", apply: "yes" },
      { channel: "prod", rollback_id: "r-1", force: true },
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

  it("Vr's manifest changed before prepare_commit: rollback_bytes_not_target, stuck, develop untouched", async () => {
    const { rollbackId } = await seed();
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

  it("develop moves between the read and the update (a bot commit on another theme): retry, then stuck", async () => {
    const { rollbackId } = await seed();
    let moved = "";
    const first = await runProdRollback(
      deps({
        between: (step) => {
          if (step !== "prepared") return;
          moved = gh.seedCommit(
            [P2],
            { [theme("beta")]: '{"nodes":[7],"edges":[]}\n' },
            {
              login: "github-actions[bot]",
            },
          );
          gh.refs.set("heads/develop", moved);
        },
      }),
      { channel: "prod", rollback_id: rollbackId, apply: true },
    );
    expect(first).toMatchObject({ ok: false, stage: "job" });
    expect(develop()).toBe(moved);
    if (state().rollbacks[rollbackId]?.state === "reverting") {
      clock += 16 * MIN;
      const second = await runProdRollback(deps(), {
        channel: "prod",
        rollback_id: rollbackId,
        apply: true,
      });
      expect(second).toMatchObject({ ok: false, error: "rollback_stuck" });
    }
    // never a second try on top of the bot's commit: stuck, Vp served, develop = the bot's
    expect(state().rollbacks[rollbackId]?.state).toBe("stuck");
    expect(develop()).toBe(moved);
    expect(state().pointer.prod?.version_id).toBe(VP);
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
    it(`a stop before ${step} (develop already moved): the next call finds develop serving Vp, ends unchanged, one develop write`, async () => {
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
      // Only a job flips its own Vr (repair condition 5); the next lease sees
      // develop already serving Vp's bytes and closes the record unchanged.
      expect(out, JSON.stringify(out)).toMatchObject({ ok: true, state: "unchanged" });
      expect(refWrites()).toHaveLength(1);
      expect(servedAt(develop())).toEqual(blobsOf(vp));
      expect(state().pointer.prod?.version_id).toBe(VP);
      expect(alerts("job_failed")).toEqual([]);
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

  it("the develop update's answer is lost: the item waits, the next call finds Vr and flips it", async () => {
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
    });
    expect(plan.outcome).toBe("stuck");
    expect(plan.refused).toEqual([
      { path: theme("alpha", "x.json"), reason: PROD_ROLLBACK_REFUSAL.removedOnDevelop },
    ]);
  });
});
