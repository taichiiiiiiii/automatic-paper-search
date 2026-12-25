// design 57 §5.1 steps 8–10・§5.3・§5.4・§5.6 (#951, stage 3 PR8e-1): one
// version's commit to cf/shadow through the REAL Publisher DO (in-memory
// storage, fake R2) and the fake GitHub. develop is never written.
import { SERVED_EXACT_PATHS } from "@paperpilot/core/served-paths";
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
  SHADOW_REAPPLY_MAX,
  type ShadowCommitRequest,
} from "../../src/publisher/shadow-commit.js";
import { FakeGitHub } from "./fake-github.js";
import { filesDigestOf, passedGate, type Tree, World } from "./harness.js";

const REPO = { owner: "owner", repo: "repo" };
const LINEAGE = "data/published/themes/alpha/lineage.json";
const QUALITY = "data/published/themes/_quality.json";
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
    newVersionId: () => world.newVersionId(),
    writeManifest: async (vid, dataCommit) => {
      manifestAt.push(gh.requests.length);
      return world.writeManifest(vid, dataCommit, epoch, files);
    },
    manifestAt,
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
  expect((await world.enqueueIngest()).status).toBe(200);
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
    expect(world.state().ledger[x]!.state).toBe("created");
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
