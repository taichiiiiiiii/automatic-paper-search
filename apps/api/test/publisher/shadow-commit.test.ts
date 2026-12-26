// design 57 §5.1 steps 8–10・§5.3・§5.4・§5.6 (#951, stage 3 PR8e-1): one
// version's commit to cf/shadow through the REAL Publisher DO (in-memory
// storage, fake R2) and the fake GitHub. develop is never written.
import { SERVED_EXACT_PATHS, SERVED_REPO_PREFIX } from "@paperpilot/core/served-paths";
import { beforeEach, describe, expect, it } from "vitest";
import type { PublisherBackend } from "../../src/durable/publisher-object.js";
import {
  type FileChange,
  STAGE3_REF,
  Stage3CommitClient,
} from "../../src/publisher/commit-client.js";
import { createInstallationToken } from "../../src/publisher/github-app.js";
import {
  commitVersionToShadow,
  observeUnresolvedOnShadow,
  PREPARE_RETRYABLE_ERRORS,
  reapplyBackoffMs,
  SHADOW_REAPPLY_BACKOFF_CAP_MS,
  SHADOW_REAPPLY_MAX,
  type ShadowCommitRequest,
} from "../../src/publisher/shadow-commit.js";
import { FakeGitHub } from "./fake-github.js";
import { filesDigestOf, passedGate, type Tree, World } from "./harness.js";

const REPO = { owner: "owner", repo: "repo" };
const LINEAGE = `${SERVED_REPO_PREFIX}themes/alpha/lineage.json`;
const QUALITY = `${SERVED_REPO_PREFIX}themes/_quality.json`;
const BOT = "paperpilot-publisher[bot]";

let gh: FakeGitHub;
let world: World;
let publisher: PublisherBackend;
let client: Stage3CommitClient;
let c0: string;
let t: string;
let devBefore: string;

function seed(): void {
  const base: Record<string, string> = {
    "apps/web/app/page.tsx": "page",
    "data/state/seen_ids.json": "[]",
    [LINEAGE]: '{"v":0}',
  };
  for (const p of SERVED_EXACT_PATHS) base[p] = `{"agg":"${p}","v":0}`;
  c0 = gh.seedCommit([], base);
  t = gh.seedCommit([c0], { [LINEAGE]: '{"v":1}' });
  gh.refs.set("heads/develop", t);
  devBefore = t;
}

/** The served files of `commit` after `changes` (what the manifest lists). */
function servedAfter(commit: string, changes: readonly FileChange[]): Tree {
  const out: Tree = new Map();
  for (const p of [LINEAGE, ...SERVED_EXACT_PATHS]) out.set(p, gh.fileAt(commit, p)!);
  for (const c of changes) {
    if (c.content === null) out.delete(c.path);
    else out.set(c.path, c.content);
  }
  return out;
}

/** The git tree X will get: T's tree with the changes (the gate's `tree`). */
function treeAfter(commit: string, changes: readonly FileChange[]): string {
  const flat = gh.flat(gh.commits.get(commit)!.tree);
  for (const c of changes) {
    if (c.content === null) flat.delete(c.path);
    else flat.set(c.path, { mode: "100644", sha: gh.putBlob(c.content) });
  }
  return gh.build(flat);
}

async function claim(): Promise<{ lease: string; epoch: number; unresolved: string[] }> {
  for (let i = 0; i < 50; i += 1) {
    const c = await world.call("claim");
    if (c.body.item) {
      return {
        lease: c.body.lease_id as string,
        epoch: c.body.epoch as number,
        unresolved: c.body.unresolved_commits as string[],
      };
    }
    world.clock.advance(60_000);
    await world.pub.alarm();
  }
  throw new Error("nothing to claim");
}

const CHANGES: FileChange[] = [{ path: QUALITY, content: '{"agg":"rebuilt","v":1}' }];

function request(
  lease: string,
  epoch: number,
  over: Partial<ShadowCommitRequest> = {},
): ShadowCommitRequest & { manifestAt: number[] } {
  const changes = over.changes ?? CHANGES;
  const files = servedAfter(t, changes);
  const manifestAt: number[] = [];
  return {
    lease_id: lease,
    kind: "ingest",
    base_tip: t,
    label: "ingest",
    changes,
    themes: [],
    gate: passedGate(t, "ingest", {
      tree: treeAfter(t, changes),
      files_sha256: filesDigestOf(files),
    }),
    // #986 5: the internal register needs both proofs (the cursor is unset here).
    cursor_from: null,
    aggregates_unverified: [],
    newVersionId: () => world.newVersionId(),
    writeManifest: async (vid, dataCommit) => {
      manifestAt.push(gh.requests.length);
      return world.writeManifest(vid, dataCommit, epoch, files);
    },
    manifestAt,
    // #961: no real waits between re-applies in tests (the jitter has its own test).
    sleep: async () => {},
    ...over,
  };
}

/** No request ever moved or created develop (or any ref but cf/shadow). */
function assertDevelopUntouched(): void {
  expect(gh.refs.get("heads/develop")).toBe(devBefore);
  for (const w of gh.writes()) {
    expect(w.path).not.toMatch(/develop/);
    const ref = (w.body as { ref?: unknown } | undefined)?.ref;
    if (ref !== undefined) expect(ref).toBe(STAGE3_REF);
    if (/\/git\/refs/.test(w.path) && w.method === "PATCH") {
      expect(w.path).toBe(`/repos/owner/repo/git/refs/heads/cf/shadow`);
      expect((w.body as { force?: unknown }).force).toBe(false);
    }
  }
}

const refWrites = () => gh.writes().filter((w) => /\/git\/refs/.test(w.path));

beforeEach(async () => {
  gh = new FakeGitHub();
  gh.appLogin = BOT;
  seed();
  world = new World({ channel: "shadow" });
  publisher = (op, body) =>
    world.pub.fetch(
      new Request(`https://publisher.internal/${op}`, {
        method: op === "state" ? "GET" : "POST",
        headers: { "content-type": "application/json" },
        ...(op === "state" ? {} : { body: JSON.stringify(body) }),
      }),
    );
  const token = await createInstallationToken({
    fetch: gh.fetch,
    appJwt: "a.b.c",
    installationId: "7",
    repo: REPO,
    scope: "write",
  });
  client = new Stage3CommitClient(gh.fetch, token, REPO);
  // #986 1: commitVersionToShadow registers through the internal op, which takes only a
  // job the DO marked as a Container job.
  expect(
    (
      await world.call("enqueue_container", {
        kind: "ingest",
        channel: "shadow",
        payload: { slot: "shadow-0", run_id: "r1", manifest_key: "releases/shadow/r1.json" },
      })
    ).status,
  ).toBe(200);
});

describe("commitVersionToShadow: ledger → manifest → ref, on cf/shadow only", () => {
  it("first commit creates cf/shadow ([T^1, T]); the DO records it committed and it can flip", async () => {
    const { lease, epoch } = await claim();
    const req = request(lease, epoch);
    const out = await commitVersionToShadow(publisher, client, req);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.reapplies).toBe(0);
    expect(out.parent_shas).toEqual([c0, t]);
    expect(gh.refs.get("heads/cf/shadow")).toBe(out.commit_sha);
    expect(gh.commits.get(out.commit_sha)!.login).toBe(BOT);
    const created = refWrites();
    expect(created).toHaveLength(1);
    expect(created[0]!.method).toBe("POST");
    expect((created[0]!.body as { ref: string }).ref).toBe("refs/heads/cf/shadow");
    // N1: the manifest was written before the ref write (manifestAt = requests sent so far).
    const refIndex = gh.requests.indexOf(created[0]!);
    expect(req.manifestAt).toHaveLength(1);
    expect(req.manifestAt[0]!).toBeLessThanOrEqual(refIndex);
    expect(gh.requests.slice(0, req.manifestAt[0]!).some((r) => /\/git\/refs/.test(r.path))).toBe(
      false,
    );
    const s = world.state();
    expect(s.versions[out.version_id]!.state).toBe("committed");
    expect(s.ledger[out.commit_sha]!.state).toBe("on_ref");
    expect(s.ledger[out.commit_sha]!.ref).toBe(STAGE3_REF);
    expect(s.ledger[out.commit_sha]!.parent_shas).toEqual([c0, t]);
    const f = await world.call("flip", {
      lease_id: lease,
      version_id: out.version_id,
      expected_epoch: epoch,
    });
    expect(f.status).toBe(200);
    expect(world.pointer().version_id).toBe(out.version_id);
    assertDevelopUntouched();
  });

  it("an existing cf/shadow: parents [cf/shadow tip, T], a PATCH with force: false", async () => {
    const s0 = gh.seedCommit([c0], { "data/state/seen_ids.json": "[1]" }, { login: BOT });
    gh.refs.set("heads/cf/shadow", s0);
    const { lease, epoch } = await claim();
    const out = await commitVersionToShadow(publisher, client, request(lease, epoch));
    expect(out.ok && out.parent_shas).toEqual([s0, t]);
    expect(refWrites().map((w) => w.method)).toEqual(["PATCH"]);
    assertDevelopUntouched();
  });

  it("§5.4 stage 3: cf/shadow moved under the job → X abandoned, the same tree re-applied as X′ with a new version", async () => {
    const s0 = gh.seedCommit([c0], { "data/state/seen_ids.json": "[1]" }, { login: BOT });
    gh.refs.set("heads/cf/shadow", s0);
    const { lease, epoch } = await claim();
    let s1 = "";
    let moved = false;
    const req = request(lease, epoch, {
      between: (step) => {
        if (step === "prepared" && !moved) {
          moved = true;
          s1 = gh.seedCommit([s0], { "data/state/seen_ids.json": "[2]" }, { login: BOT });
          gh.refs.set("heads/cf/shadow", s1);
        }
      },
    });
    const out = await commitVersionToShadow(publisher, client, req);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.reapplies).toBe(1);
    expect(out.abandoned).toHaveLength(1);
    expect(out.parent_shas).toEqual([s1, t]);
    expect(gh.refs.get("heads/cf/shadow")).toBe(out.commit_sha);
    const s = world.state();
    const first = s.versions[out.abandoned[0]!]!;
    expect(first.state).toBe("abandoned");
    expect(first.publisher_commit).not.toBe(out.commit_sha);
    // Same tree (T + the same bytes), so the gates were not rerun.
    expect(gh.commits.get(first.publisher_commit!)!.tree).toBe(out.tree_sha);
    expect(s.versions[out.version_id]!.state).toBe("committed");
    expect(req.manifestAt).toHaveLength(2);
    assertDevelopUntouched();
  });

  it("a racing first commit (cf/shadow created meanwhile) re-applies on the new ref", async () => {
    const { lease, epoch } = await claim();
    let other = "";
    const out = await commitVersionToShadow(
      publisher,
      client,
      request(lease, epoch, {
        between: (step) => {
          if (step === "prepared" && other === "") {
            other = gh.seedCommit([c0], { "data/state/seen_ids.json": "[9]" }, { login: BOT });
            gh.refs.set("heads/cf/shadow", other);
          }
        },
      }),
    );
    expect(out.ok && out.parent_shas).toEqual([other, t]);
    expect(refWrites().map((w) => w.method)).toEqual(["POST", "PATCH"]);
    assertDevelopUntouched();
  });

  it(`re-applies at most ${SHADOW_REAPPLY_MAX} times (D-57-8), then gives the item back`, async () => {
    const { lease, epoch } = await claim();
    let tip = c0;
    const out = await commitVersionToShadow(
      publisher,
      client,
      request(lease, epoch, {
        between: (step) => {
          if (step !== "prepared") return;
          tip = gh.seedCommit([tip], { "data/state/seen_ids.json": `[${tip}]` }, { login: BOT });
          gh.refs.set("heads/cf/shadow", tip);
        },
      }),
    );
    expect(out).toMatchObject({ ok: false, reason: "reapply_exhausted", retryable: true });
    if (out.ok) return;
    expect(out.abandoned).toHaveLength(SHADOW_REAPPLY_MAX + 1);
    const s = world.state();
    for (const vid of out.abandoned) expect(s.versions[vid]!.state).toBe("abandoned");
    expect(Object.values(s.versions).some((v) => v.state === "committed")).toBe(false);
    expect(gh.refs.get("heads/cf/shadow")).toBe(tip);
    assertDevelopUntouched();
  });

  it("prepare_commit refused (bad manifest) → no ref write at all", async () => {
    const { lease, epoch } = await claim();
    const base = request(lease, epoch);
    const out = await commitVersionToShadow(publisher, client, {
      ...base,
      // data_commit = T instead of X: the DO's manifest check refuses it.
      writeManifest: async (vid) => world.writeManifest(vid, t, epoch, servedAfter(t, CHANGES)),
    });
    expect(out).toMatchObject({ ok: false, step: "prepare_commit", reason: "manifest_invalid" });
    expect(refWrites()).toHaveLength(0);
    expect(gh.refs.has("heads/cf/shadow")).toBe(false);
    expect(world.state().versions[out.ok ? "" : out.version_id!]!.state).toBe("abandoned");
    assertDevelopUntouched();
  });

  it("ledger_created refused (verdict for another tree) → no manifest, no ref write", async () => {
    const { lease, epoch } = await claim();
    const base = request(lease, epoch);
    const out = await commitVersionToShadow(publisher, client, {
      ...base,
      gate: passedGate(t, "ingest", {
        tree: "d".repeat(40),
        files_sha256: filesDigestOf(servedAfter(t, CHANGES)),
      }),
    });
    expect(out).toMatchObject({ ok: false, step: "ledger_created", reason: "gate_tree_mismatch" });
    expect(base.manifestAt).toHaveLength(0);
    expect(refWrites()).toHaveLength(0);
    assertDevelopUntouched();
  });

  it("a lost ref-update answer → abandoned (S6); the next claim resolves X on cf/shadow via ref_observed", async () => {
    const { lease, epoch } = await claim();
    gh.faults = [{ method: "POST", path: /\/git\/refs$/, status: 502 }];
    const out = await commitVersionToShadow(publisher, client, request(lease, epoch));
    expect(out).toMatchObject({ ok: false, reason: "ref_update_unknown", retryable: true });
    if (out.ok) return;
    const vid = out.version_id!;
    const x = world.state().versions[vid]!.publisher_commit!;
    expect(world.state().versions[vid]!.state).toBe("abandoned");
    // Suppose the update did land: X is the tip of cf/shadow.
    gh.refs.set("heads/cf/shadow", x);
    expect((await world.call("done", { lease_id: lease, outcome: "retry" })).status).toBe(200);
    const next = await claim();
    expect(next.unresolved).toContain(x);
    const reader = new Stage3CommitClient(
      gh.fetch,
      await createInstallationToken({
        fetch: gh.fetch,
        appJwt: "a.b.c",
        installationId: "7",
        repo: REPO,
        scope: "write",
      }),
      REPO,
    );
    const obs = await observeUnresolvedOnShadow(publisher, reader, next.lease, next.unresolved);
    expect(obs?.status).toBe(200);
    expect((obs!.body.commits as Record<string, string>)[x]).toBe("abandoned");
    expect(world.state().ledger[x]!.state).toBe("on_ref");
    assertDevelopUntouched();
  });

  it("ref_observed answers false for a commit that never reached cf/shadow", async () => {
    const { lease, epoch } = await claim();
    gh.faults = [{ method: "POST", path: /\/git\/refs$/, status: 502 }];
    const out = await commitVersionToShadow(publisher, client, request(lease, epoch));
    const x = world.state().versions[out.ok ? "" : out.version_id!]!.publisher_commit!;
    await world.call("done", { lease_id: lease, outcome: "retry" });
    const next = await claim();
    const obs = await observeUnresolvedOnShadow(publisher, client, next.lease, next.unresolved);
    expect(obs?.status).toBe(200);
    // #958 (#952 review low 5): settled as not on the ref (no repeated compare).
    expect(world.state().ledger[x]!.state).toBe("not_on_ref");
    expect(gh.refs.has("heads/cf/shadow")).toBe(false);
  });

  it("cf/shadow deleted under the job → stop with ref_missing, never re-created here", async () => {
    const s0 = gh.seedCommit([c0], { "data/state/seen_ids.json": "[1]" }, { login: BOT });
    gh.refs.set("heads/cf/shadow", s0);
    const { lease, epoch } = await claim();
    const out = await commitVersionToShadow(
      publisher,
      client,
      request(lease, epoch, {
        between: (step) => {
          if (step === "prepared") gh.refs.delete("heads/cf/shadow");
        },
      }),
    );
    expect(out).toMatchObject({ ok: false, reason: "ref_missing", retryable: false });
    expect(gh.refs.has("heads/cf/shadow")).toBe(false);
    expect(refWrites().map((w) => w.method)).toEqual(["PATCH"]);
    assertDevelopUntouched();
  });

  it("the allow-list still applies: a path outside P is refused before any write", async () => {
    const { lease, epoch } = await claim();
    const changes = [{ path: "apps/web/app/page.tsx", content: "evil" }];
    await expect(
      commitVersionToShadow(publisher, client, request(lease, epoch, { changes })),
    ).rejects.toThrow(/allow-list/);
    expect(gh.writes().filter((w) => w.path.startsWith("/repos/"))).toHaveLength(0);
    expect(Object.keys(world.state().versions)).toHaveLength(0);
  });
});

// #958: the #952 review's low findings (1, 2, 3, 5, 6).
describe("#952 review lows", () => {
  const repoWrites = () => gh.writes().filter((w) => w.path.startsWith("/repos/"));

  it("low 1: a verdict made at another commit than base_tip (T^1 = c0) is refused before any write", async () => {
    const { lease, epoch } = await claim();
    const base = request(lease, epoch);
    const out = await commitVersionToShadow(publisher, client, {
      ...base,
      gate: passedGate(c0, "ingest", {
        tree: treeAfter(t, CHANGES),
        files_sha256: filesDigestOf(servedAfter(t, CHANGES)),
      }),
    });
    expect(out).toMatchObject({
      ok: false,
      step: "register_version",
      reason: "gate_tip_mismatch",
      retryable: false,
      version_id: null,
    });
    expect(repoWrites()).toHaveLength(0);
    expect(Object.keys(world.state().versions)).toHaveLength(0);
    expect(Object.keys(world.state().ledger)).toHaveLength(0);
    expect(base.manifestAt).toHaveLength(0);
    assertDevelopUntouched();
  });

  it("low 2: writeManifest throws → abandoned as manifest_failed, retryable, no ref write", async () => {
    const { lease, epoch } = await claim();
    const out = await commitVersionToShadow(
      publisher,
      client,
      request(lease, epoch, {
        writeManifest: async () => {
          throw new Error("R2 put failed");
        },
      }),
    );
    expect(out).toMatchObject({
      ok: false,
      step: "write_manifest",
      reason: "manifest_failed",
      retryable: true,
    });
    if (out.ok) return;
    expect(world.state().versions[out.version_id!]!.state).toBe("abandoned");
    expect(refWrites()).toHaveLength(0);
    expect(gh.refs.has("heads/cf/shadow")).toBe(false);
    // The item can be handed back.
    expect((await world.call("done", { lease_id: lease, outcome: "retry" })).status).toBe(200);
  });

  it("low 3: the ref moved but the 2xx answer is not JSON → ref_update_unknown (abandoned, retryable)", async () => {
    const { lease, epoch } = await claim();
    gh.faults = [{ method: "POST", path: /\/git\/refs$/, status: 201, raw: "<html>", apply: true }];
    const out = await commitVersionToShadow(publisher, client, request(lease, epoch));
    expect(out).toMatchObject({ ok: false, reason: "ref_update_unknown", retryable: true });
    if (out.ok) return;
    const v = world.state().versions[out.version_id!]!;
    expect(v.state).toBe("abandoned");
    // It did land: the next claim's ref_observed finds it (S6) and queues a rebuild.
    expect(gh.refs.get("heads/cf/shadow")).toBe(v.publisher_commit);
    assertDevelopUntouched();
  });

  it("low 3: a 200 answer naming another sha is not taken as success", async () => {
    const s0 = gh.seedCommit([c0], { "data/state/seen_ids.json": "[1]" }, { login: BOT });
    gh.refs.set("heads/cf/shadow", s0);
    const { lease, epoch } = await claim();
    gh.faults = [
      {
        method: "PATCH",
        path: /\/git\/refs\/heads\/cf\/shadow$/,
        status: 200,
        body: { ref: STAGE3_REF, object: { sha: "0".repeat(40) } },
      },
    ];
    const out = await commitVersionToShadow(publisher, client, request(lease, epoch));
    expect(out).toMatchObject({ ok: false, reason: "ref_update_unknown", retryable: true });
    if (out.ok) return;
    expect(world.state().versions[out.version_id!]!.state).toBe("abandoned");
    expect(gh.refs.get("heads/cf/shadow")).toBe(s0);
  });

  it("low 6: prepare_commit refused for gate_files_mismatch is not retryable", async () => {
    const { lease, epoch } = await claim();
    const out = await commitVersionToShadow(
      publisher,
      client,
      request(lease, epoch, {
        gate: passedGate(t, "ingest", {
          tree: treeAfter(t, CHANGES),
          files_sha256: "e".repeat(64),
        }),
      }),
    );
    expect(out).toMatchObject({
      ok: false,
      step: "prepare_commit",
      reason: "gate_files_mismatch",
      retryable: false,
    });
    expect(refWrites()).toHaveLength(0);
    expect(PREPARE_RETRYABLE_ERRORS.has("gate_files_mismatch")).toBe(false);
    for (const code of ["stale_lease", "rollback_hold", "epoch_mismatch", "version_changed"]) {
      expect(PREPARE_RETRYABLE_ERRORS.has(code)).toBe(true);
    }
  });

  it("low 5: an abandoned commit found not on cf/shadow is handed out by claim only once", async () => {
    const { lease, epoch } = await claim();
    gh.faults = [{ method: "POST", path: /\/git\/refs$/, status: 502 }];
    const out = await commitVersionToShadow(publisher, client, request(lease, epoch));
    const x = world.state().versions[out.ok ? "" : out.version_id!]!.publisher_commit!;
    await world.call("done", { lease_id: lease, outcome: "retry" });
    const second = await claim();
    expect(second.unresolved).toEqual([x]);
    await observeUnresolvedOnShadow(publisher, client, second.lease, second.unresolved);
    expect(world.state().ledger[x]!.state).toBe("not_on_ref");
    await world.call("done", { lease_id: second.lease, outcome: "retry" });
    const third = await claim();
    expect(third.unresolved).toEqual([]);
    // A later `true` (it landed after all) still marks it on the ref.
    gh.refs.set("heads/cf/shadow", x);
    const obs = await world.call("ref_observed", {
      lease_id: third.lease,
      channel: "shadow",
      commits: { [x]: true },
    });
    expect((obs.body.commits as Record<string, string>)[x]).toBe("abandoned");
    expect(world.state().ledger[x]!.state).toBe("on_ref");
  });
});

describe("#961 (#952 review note 4): lease across re-applies, jittered backoff", () => {
  it("the lease is extended before every attempt: re-applies past the first lease's end still commit", async () => {
    const s0 = gh.seedCommit([c0], { "data/state/seen_ids.json": "[1]" }, { login: BOT });
    gh.refs.set("heads/cf/shadow", s0);
    const { lease, epoch } = await claim();
    let tip = s0;
    let moves = 0;
    const out = await commitVersionToShadow(
      publisher,
      client,
      request(lease, epoch, {
        between: (step) => {
          if (step !== "prepared" || moves >= 2) return;
          moves += 1;
          // 8 minutes per attempt: two re-applies run past the claim's 15-minute lease.
          world.clock.advance(8 * 60_000);
          tip = gh.seedCommit([tip], { "data/state/seen_ids.json": `[${moves}]` }, { login: BOT });
          gh.refs.set("heads/cf/shadow", tip);
        },
      }),
    );
    expect(out).toMatchObject({ ok: true, reapplies: 2 });
    if (!out.ok) return;
    expect(world.state().versions[out.version_id]!.state).toBe("committed");
    assertDevelopUntouched();
  });

  it("a lease that is already gone stops before any DO row or GitHub write (extend_lease)", async () => {
    const { lease, epoch } = await claim();
    world.clock.advance(16 * 60_000);
    const before = gh.requests.length;
    const out = await commitVersionToShadow(publisher, client, request(lease, epoch));
    expect(out).toMatchObject({ ok: false, step: "extend_lease", reason: "stale_lease" });
    expect(gh.requests.length).toBe(before);
    expect(Object.keys(world.state().versions)).toHaveLength(0);
  });

  it("waits a full-jitter backoff before each re-apply (none before the first attempt)", async () => {
    const { lease, epoch } = await claim();
    let tip = c0;
    const waits: number[] = [];
    const out = await commitVersionToShadow(
      publisher,
      client,
      request(lease, epoch, {
        sleep: async (ms) => {
          waits.push(ms);
        },
        random: () => 0.999,
        between: (step) => {
          if (step !== "prepared") return;
          tip = gh.seedCommit([tip], { "data/state/seen_ids.json": `[${tip}]` }, { login: BOT });
          gh.refs.set("heads/cf/shadow", tip);
        },
      }),
    );
    expect(out).toMatchObject({ ok: false, reason: "reapply_exhausted" });
    expect(waits).toEqual([499, 999, 1998, 3996, 7992]);
    expect(reapplyBackoffMs(0, () => 0.5)).toBe(0);
    expect(reapplyBackoffMs(1, () => 0)).toBe(0);
    for (let n = 1; n <= 10; n += 1) {
      for (const r of [0, 0.3, 0.999999, Number.NaN, 7, -1]) {
        const ms = reapplyBackoffMs(n, () => r);
        expect(ms).toBeGreaterThanOrEqual(0);
        expect(ms).toBeLessThanOrEqual(SHADOW_REAPPLY_BACKOFF_CAP_MS);
      }
    }
  });
});

describe("#986 4/5: the register step is the internal op; `cursor_moved` is retryable", () => {
  it("a proof about another cursor than the DO's: cursor_moved, retryable, nothing written to GitHub", async () => {
    const { lease, epoch } = await claim();
    const writesBefore = gh.writes().length; // the installation token of beforeEach
    const out = await commitVersionToShadow(
      publisher,
      client,
      request(lease, epoch, { cursor_from: "a".repeat(40) }),
    );
    // Before #986 retryable was false: the job ended `failed` and a second call was
    // `request_already_failed`, although nothing had been written.
    expect(out).toMatchObject({
      ok: false,
      step: "register_version",
      reason: "cursor_moved",
      retryable: true,
      version_id: expect.any(String),
    });
    expect(gh.writes()).toHaveLength(writesBefore);
    // Any other register refusal stays final (e.g. a bad aggregate report).
    const bad = await commitVersionToShadow(
      publisher,
      client,
      request(lease, epoch, { aggregates_unverified: ["not/an/aggregate.json"] }),
    );
    expect(bad).toMatchObject({ reason: "bad_aggregates_unverified", retryable: false });
  });

  it("an unmarked job cannot go through it: the public register refuses the proofs", async () => {
    const r = await world.call("register_version", {
      lease_id: "x",
      version_id: "v-20261226T000000Z-000001",
      base_tip: t,
      will_commit: true,
      cursor_from: null,
    });
    expect(r).toMatchObject({ status: 400, body: { error: "internal_proof_field" } });
  });
});
