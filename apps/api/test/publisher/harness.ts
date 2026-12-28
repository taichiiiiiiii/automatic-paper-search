// Publisher simulation harness (design 57 §11): a fake GitHub (commits with
// full trees, refs, ancestry), a fake private R2 bucket, a fake Container
// (deterministic rebuild + scripted gates), the real Publisher DO class on
// an in-memory storage, one virtual clock, and a Workflow driver that runs
// §5.1 step by step with crash points. Nothing here touches the network.

import { createHash } from "node:crypto";
import {
  isServedRepoPath,
  SERVED_EXACT_PATHS,
  servedFilesDigestText,
  servedThemeSlug,
} from "@paperpilot/core/served-paths";
import { fromRows, Publisher } from "../../src/durable/publisher-object.js";
import { checkVersionManifest, type ReleaseReader } from "../../src/publisher/manifest-check.js";
import {
  CHANNEL_REF,
  type Channel,
  GATE_IDS,
  GATE_VERDICT_SCHEMA,
  type GateSummary,
  PROD_ROLLBACK_EVIDENCE_SCHEMA,
  type PublisherState,
  publishedFilesDigest,
} from "../../src/publisher/rules.js";

export const MANIFEST_PATH = "data/published/themes/themes-manifest.json";
export const THEME_QUALITY_PATH = "data/published/themes/_quality.json";
export const TABLE_PATH = "data/published/lineage-quality-v1.json";
export const CONFIG_BREAK = "data/config/gate-switch.json";
export const themePath = (slug: string, file = "lineage.json") =>
  `data/published/themes/${slug}/${file}`;

/** #884: the default tree / files digest of `passedGate` (rule-level tests pass the same values back). */
export const GATE_TREE = "e".repeat(40);
export const GATE_FILES = "f".repeat(64);

/** #876: the gate summary a Workflow passes with `register_version` (every gate passed). */
export function passedGate(
  tip: string,
  mode: "publish" | "ingest",
  overrides: Partial<GateSummary> = {},
): GateSummary {
  return {
    schema: GATE_VERDICT_SCHEMA,
    mode,
    verdict: "pass",
    tip,
    tree: GATE_TREE,
    files_sha256: GATE_FILES,
    gates: GATE_IDS.map((id) => ({ id, status: "passed" })),
    ...overrides,
  };
}

/**
 * #884: a test's verdict with its placeholder tree / files digest replaced by
 * the real binding (a verdict a test made unbound on purpose stays so).
 */
export function bindGate(gate: unknown, binding: { tree: string; files_sha256: string }): unknown {
  if (typeof gate !== "object" || gate === null) return gate;
  const g = { ...(gate as Record<string, unknown>) };
  if (g.tree === GATE_TREE) g.tree = binding.tree;
  if (g.files_sha256 === GATE_FILES) g.files_sha256 = binding.files_sha256;
  return g;
}

/**
 * #963 3 (D-57-23): rule-level tests — the prod freshness proof of a T that
 * is the develop tip, against the state's prod pointer version.
 */
export function prodFresh(
  s: PublisherState,
  tip: string,
): {
  prod_freshness: {
    pointer_base: string | null;
    develop_tip: string;
    behind_by: number;
    behind_ms: number;
  };
} {
  const p = s.pointer.prod;
  const served = p?.version_id ? s.versions[p.version_id] : undefined;
  return {
    prod_freshness: {
      pointer_base: served?.base_tip ?? null,
      develop_tip: tip,
      behind_by: 0,
      behind_ms: 0,
    },
  };
}

/** #884: the gate form of a job kind (publish / rebuild = publish; ingest / rollback = ingest). */
export function gateModeOf(kind: string): "publish" | "ingest" {
  return kind === "publish" || kind === "rebuild" ? "publish" : "ingest";
}

export type Tree = Map<string, string>;

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const sha1 = (text: string) => createHash("sha1").update(text).digest("hex");

/** #884: a stand-in git tree id of a fake tree (deterministic in its entries). */
export function fakeTreeId(tree: Tree): string {
  return sha1(JSON.stringify([...tree].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));
}

/** #884: the gate's `files_sha256` of served files (what the DO computes from the manifest). */
export function filesDigestOf(files: Tree): string {
  const bySha: Record<string, string> = {};
  for (const [p, v] of files) bySha[p] = sha256(v);
  return sha256(servedFilesDigestText(bySha));
}

export class Clock {
  constructor(public now = Date.UTC(2026, 11, 21, 0, 0, 0)) {}
  advance(ms: number): void {
    this.now += ms;
  }
  iso(): string {
    return `${new Date(this.now).toISOString().slice(0, 19)}Z`;
  }
}

/**
 * In-memory DurableObjectState with the storage calls the DO uses. By
 * default it is SQLite-like (`kv` + `transactionSync`); `{ sync: false }`
 * leaves only the async API (`transaction`). `failWrites` makes the next N
 * writes inside a transaction throw (after part of it was applied, then
 * rolled back), to test that memory never runs ahead of storage (CX4).
 */
export function memoryState(opts: { sync?: boolean } = {}) {
  let data = new Map<string, unknown>();
  let alarm: number | null = null;
  const control = { failWrites: 0, transactions: 0 };
  const maybeFail = () => {
    if (control.failWrites > 0) {
      control.failWrites -= 1;
      throw new Error("injected storage failure");
    }
  };
  const putMany = (keyOrEntries: string | Record<string, unknown>, value?: unknown) => {
    if (typeof keyOrEntries === "string") data.set(keyOrEntries, structuredClone(value));
    else {
      const entries = Object.entries(keyOrEntries);
      if (entries.length > 128) throw new Error("more than 128 keys in one put");
      for (const [k, v] of entries) data.set(k, structuredClone(v));
    }
  };
  const deleteMany = (keys: string | string[]) => {
    const list = typeof keys === "string" ? [keys] : keys;
    if (list.length > 128) throw new Error("more than 128 keys in one delete");
    for (const k of list) data.delete(k);
    return list.length;
  };
  const storage: Record<string, unknown> = {
    get: async (key: string) => structuredClone(data.get(key)),
    put: async (keyOrEntries: string | Record<string, unknown>, value?: unknown) =>
      putMany(keyOrEntries, value),
    delete: async (keys: string | string[]) => deleteMany(keys),
    list: async () => new Map([...data].map(([k, v]) => [k, structuredClone(v)])),
    getAlarm: async () => alarm,
    setAlarm: async (at: number) => {
      alarm = at;
    },
    transaction: async <T>(fn: (txn: unknown) => Promise<T>) => {
      control.transactions += 1;
      const snapshot = new Map(data);
      const txn = {
        put: async (k: string | Record<string, unknown>, v?: unknown) => {
          putMany(k, v);
          maybeFail();
        },
        delete: async (k: string | string[]) => deleteMany(k),
      };
      try {
        return await fn(txn);
      } catch (err) {
        data = snapshot;
        throw err;
      }
    },
  };
  if (opts.sync !== false) {
    storage.kv = {
      get: (key: string) => structuredClone(data.get(key)),
      put: (key: string, value: unknown) => {
        data.set(key, structuredClone(value));
        maybeFail();
      },
      delete: (key: string) => data.delete(key),
      list: () => new Map([...data].map(([k, v]) => [k, structuredClone(v)])),
    };
    storage.transactionSync = <T>(fn: () => T): T => {
      control.transactions += 1;
      const snapshot = new Map(data);
      try {
        return fn();
      } catch (err) {
        data = snapshot;
        throw err;
      }
    };
  }
  const state = {
    storage,
    blockConcurrencyWhile: <T>(fn: () => Promise<T>) => fn(),
  } as unknown as DurableObjectState;
  return {
    state,
    get data() {
      return data;
    },
    control,
    alarmAt: () => alarm,
  };
}

// ------------------------------------------------------------- fake GitHub

export interface Commit {
  parents: string[];
  tree: Tree;
  author: string;
  /** #963 3: the committer time (ms) on the World's clock, when the git has one. */
  at?: number;
}

export class FakeGit {
  commits = new Map<string, Commit>();
  refs = new Map<string, string>();
  private n = 0;
  /** #963 3: the clock commits are stamped with (the World's). */
  now: (() => number) | null = null;

  commit(parents: string[], tree: Tree, author: string): string {
    this.n += 1;
    const sha = sha1(`commit ${this.n}`);
    const at = this.now?.();
    this.commits.set(sha, {
      parents,
      tree: new Map(tree),
      author,
      ...(at === undefined ? {} : { at }),
    });
    return sha;
  }
  /**
   * #963 3: GitHub's `compare base...head` as the prod job reads it — the
   * first-parent commits after `base` up to `head` (oldest first), or null
   * when `base` is not on that chain.
   */
  commitsAfter(base: string, head: string): string[] | null {
    const out: string[] = [];
    let x: string | undefined = head;
    while (x !== undefined && x !== base) {
      out.unshift(x);
      x = this.commits.get(x)?.parents[0];
    }
    return x === base ? out : null;
  }
  /** #963 3: committer time of `head` minus `base`'s (≥ 0; 0 without a clock). */
  spanMs(base: string, head: string): number {
    const a = this.commits.get(base)?.at ?? 0;
    const b = this.commits.get(head)?.at ?? 0;
    return Math.max(0, b - a);
  }
  tip(ref: string): string {
    const sha = this.refs.get(ref);
    if (!sha) throw new Error(`no ref ${ref}`);
    return sha;
  }
  tree(sha: string): Tree {
    const c = this.commits.get(sha);
    if (!c) throw new Error(`no commit ${sha}`);
    return c.tree;
  }
  isAncestor(a: string, b: string): boolean {
    const seen = new Set<string>();
    const stack = [b];
    while (stack.length) {
      const x = stack.pop()!;
      if (x === a) return true;
      if (seen.has(x)) continue;
      seen.add(x);
      stack.push(...(this.commits.get(x)?.parents ?? []));
    }
    return false;
  }
  /** A GitHub writer's commit on develop (null deletes a path). */
  writeDevelop(changes: Record<string, string | null>, author = "github-actions"): string {
    const tip = this.tip("develop");
    const tree = new Map(this.tree(tip));
    for (const [p, v] of Object.entries(changes)) {
      if (v === null) tree.delete(p);
      else tree.set(p, v);
    }
    const sha = this.commit([tip], tree, author);
    this.refs.set("develop", sha);
    return sha;
  }
}

export function servedOf(tree: Tree): Tree {
  return new Map([...tree].filter(([p]) => isServedRepoPath(p)));
}

export function sameTree(a: Tree, b: Tree): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) if (b.get(k) !== v) return false;
  return true;
}

/** Paths that differ between two trees. */
export function diffPaths(a: Tree, b: Tree): string[] {
  const out = new Set<string>();
  for (const [k, v] of a) if (b.get(k) !== v) out.add(k);
  for (const k of b.keys()) if (!a.has(k)) out.add(k);
  return [...out].sort();
}

// -------------------------------------------------------------- fake R2

export class FakeR2 {
  objects = new Map<string, string>();
  manifests = new Map<string, string>();
  reads = 0;
  /** Optional hook awaited inside every manifest read (to interleave ops, S4). */
  onRead: (() => Promise<void>) | null = null;

  reader(): ReleaseReader {
    return {
      getText: async (key) => {
        this.reads += 1;
        if (this.onRead) await this.onRead();
        return this.manifests.get(key) ?? null;
      },
      hasObject: async (sha) => this.objects.has(sha),
    };
  }
}

// ------------------------------------------------------- fake Container

export interface BuildInput {
  tip: Tree;
  candidate?: { slug: string; files: Tree } | null;
  /** Held themes: their directory bytes come from the pointer version. */
  held: Map<string, Tree>;
  eventTime: string | null;
}

export interface BuildOutput {
  files: Tree;
  asOf: string;
  failures: { slug: string | null; gate: string }[];
}

function epochSec(iso: string): number {
  return Math.floor(Date.parse(iso) / 1000);
}
function isoSec(sec: number): string {
  return `${new Date(sec * 1000).toISOString().slice(0, 19)}Z`;
}

export function tipAsOf(tip: Tree): string | null {
  const table = tip.get(TABLE_PATH);
  if (!table) return null;
  return (JSON.parse(table) as { as_of: string }).as_of;
}

/**
 * §5.2: T's served theme files, the candidate's directory on top, held
 * themes back to the pointer version's bytes, the three aggregates rebuilt
 * from scratch with as_of = max(event_time, tip as_of) (§3.4). Gates: a
 * theme file containing "BAD" fails G2 for its slug; a candidate that drops
 * a file of its directory fails G2 (deletion, §6.2); `data/config/gate-switch.json`
 * = "broken" at T fails G5 unattributably (I6; the config is T's, I7).
 */
export function containerBuild(input: BuildInput): BuildOutput {
  const files: Tree = new Map();
  for (const [p, v] of input.tip)
    if (isServedRepoPath(p) && servedThemeSlug(p) !== null) files.set(p, v);
  const failures: BuildOutput["failures"] = [];
  if (input.candidate) {
    const { slug, files: cand } = input.candidate;
    for (const p of [...files.keys()]) {
      if (servedThemeSlug(p) === slug && !cand.has(p)) failures.push({ slug, gate: "G2-delete" });
    }
    for (const [p, v] of cand) files.set(p, v);
  }
  for (const [slug, held] of input.held) {
    for (const p of [...files.keys()]) if (servedThemeSlug(p) === slug) files.delete(p);
    for (const [p, v] of held) files.set(p, v);
  }
  for (const [p, v] of files) {
    if (v.includes("BAD")) failures.push({ slug: servedThemeSlug(p), gate: "G2" });
  }
  if (input.tip.get(CONFIG_BREAK) === "broken") failures.push({ slug: null, gate: "G5" });
  const tipAs = tipAsOf(input.tip);
  const event = input.eventTime ?? tipAs ?? "2026-12-01T00:00:00Z";
  const asOf = isoSec(Math.max(epochSec(event), tipAs ? epochSec(tipAs) : 0));
  const slugs = [...new Set([...files.keys()].map((p) => servedThemeSlug(p)!))].sort();
  files.set(MANIFEST_PATH, JSON.stringify({ themes: slugs }));
  files.set(THEME_QUALITY_PATH, JSON.stringify({ generated_at: asOf, themes: slugs }));
  files.set(TABLE_PATH, JSON.stringify({ as_of: asOf, themes: slugs }));
  return { files, asOf, failures: dedupe(failures) };
}

function dedupe<T>(xs: T[]): T[] {
  const seen = new Set<string>();
  return xs.filter((x) => {
    const k = JSON.stringify(x);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// ------------------------------------------------------------- the world

export type CrashPoint =
  | "after_register"
  | "after_ledger"
  | "after_manifest"
  | "after_ref"
  | "before_flip"
  | "lost_ref_response";

export interface WorldOptions {
  channel?: Channel;
  initialThemes?: Record<string, string>;
  clock?: Clock;
  /** false = storage without the SQLite sync API (the async transaction path). */
  syncStorage?: boolean;
}

type Json = Record<string, unknown>;

export class World {
  clock: Clock;
  git = new FakeGit();
  r2 = new FakeR2();
  storage: ReturnType<typeof memoryState>;
  channel: Channel;
  pub: Publisher;
  /** version id → its served files (what the harness wrote to R2). */
  versionFiles = new Map<string, Tree>();
  manifestKeys = new Map<string, string>();
  imageCovers: (tip: string) => boolean = () => true;
  /** Hook run between steps (to interleave GitHub writers / operators). */
  between: ((step: string) => Promise<void> | void) | null = null;
  log: string[] = [];
  /** §5.1 order trace: `manifest:<version>` and `ref:<version>` in the order they happened. */
  trace: string[] = [];
  private vseq = 0;
  private idseq = 0;

  constructor(opts: WorldOptions = {}) {
    this.clock = opts.clock ?? new Clock();
    this.git.now = () => this.clock.now;
    this.storage = memoryState({ sync: opts.syncStorage ?? true });
    this.channel = opts.channel ?? "prod";
    const tree: Tree = new Map();
    for (const [slug, body] of Object.entries(
      opts.initialThemes ?? { alpha: "alpha-1", beta: "beta-1", "flash-attention": "fa-1" },
    )) {
      tree.set(themePath(slug), body);
    }
    tree.set("data/published/cvpr-2026/lineage.json", "conf-1");
    tree.set(CONFIG_BREAK, "ok");
    tree.set("apps/pipeline/src/x.ts", "code-1");
    const built = containerBuild({ tip: tree, held: new Map(), eventTime: "2026-12-20T00:00:00Z" });
    for (const [p, v] of built.files) tree.set(p, v);
    const root = this.git.commit([], tree, "human");
    this.git.refs.set("develop", root);
    if (this.channel === "shadow") this.git.refs.set("cf/shadow", root);
    this.pub = this.makePublisher();
  }

  makePublisher(): Publisher {
    return new Publisher(
      this.storage.state,
      {},
      {
        now: () => this.clock.now,
        newId: () => {
          this.idseq += 1;
          return `id${String(this.idseq).padStart(6, "0")}`;
        },
        reader: this.r2.reader(),
        channels: [this.channel],
      },
    );
  }

  /** A fresh DO instance on the same storage (eviction / restart). */
  restart(): void {
    this.pub = this.makePublisher();
  }

  refName(): string {
    return CHANNEL_REF[this.channel].replace("refs/heads/", "");
  }

  async call(op: string, body: Json = {}): Promise<{ status: number; body: Json }> {
    const res = await this.pub.fetch(
      new Request(`https://publisher.internal/${op}`, {
        method: op === "state" ? "GET" : "POST",
        headers: { "content-type": "application/json" },
        ...(op === "state" ? {} : { body: JSON.stringify(body) }),
      }),
    );
    return { status: res.status, body: (await res.json()) as Json };
  }

  /**
   * #963 3: `register_version` as the Worker's own job sends it on this
   * channel. Prod: the internal op with the proofs the job computes on GitHub
   * (here from the fake git): `cursor_from` = the DO's prod cursor, and the
   * D-57-23 freshness of `base_tip` against the pointer version and develop.
   */
  async registerAsJob(body: Json) {
    if (this.channel !== "prod") return this.call("register_version", body);
    const evidence = this.rollbackEvidence(body.lease_id as string, body.base_tip as string);
    return this.call("register_version_internal", {
      ...body,
      ...this.prodProofs(body.base_tip as string),
      ...(evidence ? { rollback_evidence: evidence } : {}),
    });
  }

  /**
   * #1067 (D-57-40): what the prod rollback job sends with a Vr — the
   * published version it returns to, by the digest the DO pinned on it (read
   * here from the DO's own rows, as the job reads them). Undefined off prod
   * or for another item: a shadow Vr is gated as before.
   */
  rollbackEvidence(lease: string, baseTip: string): Json | undefined {
    if (this.channel === "shadow") return undefined;
    const s = this.state();
    const item = Object.values(s.queue).find((i) => i.lease_id === lease);
    if (!item || item.kind !== "rollback") return undefined;
    const r = s.rollbacks[item.payload.rollback_id as string];
    const t = r ? s.versions[r.to_version_id] : undefined;
    if (!r || !t) return undefined;
    return {
      schema: PROD_ROLLBACK_EVIDENCE_SCHEMA,
      rollback_id: r.rollback_id,
      to_version_id: t.version_id,
      to_manifest_key: t.manifest_key,
      to_files_sha256: publishedFilesDigest(t),
      base_tip: baseTip,
    };
  }

  /**
   * #1013: `done` as the Worker's own job sends it. Off shadow an `unchanged`
   * goes through the internal `done_internal` with the cursor proof (the DO's
   * cursor now = what a job that just compared on GitHub would send); the
   * public `done` refuses it (409 `unchanged_internal_only`). Other outcomes
   * and shadow stay on the public op.
   */
  async doneAsJob(body: Json) {
    if (this.channel === "shadow" || body.outcome !== "unchanged") return this.call("done", body);
    const cursor = this.state().cursor[this.channel] ?? null;
    // #1018 1: the first prod cursor (no cursor yet) also carries the freshness proof.
    const fresh =
      cursor === null && typeof body.tip === "string"
        ? { prod_freshness: this.prodProofs(body.tip).prod_freshness }
        : {};
    return this.call("done_internal", { ...body, cursor_from: cursor, ...fresh });
  }

  /**
   * #1067 (the #1069 review M2): the operator's `rollback` naming EVERY later
   * version bad. Prod refuses to guess that when there is more than one
   * (409 `bad_version_ids_required`): the operator sends the list it answered.
   * Shadow keeps the default, so its request is the plain one.
   */
  async rollbackNamingAll(to: string, extra: Json = {}) {
    const req = { channel: this.channel, to_version_id: to, ...extra };
    const first = await this.call("rollback", req);
    if (first.body.error !== "bad_version_ids_required") return first;
    const versions = first.body.versions as { version_id: string }[];
    return this.call("rollback", { ...req, bad_version_ids: versions.map((v) => v.version_id) });
  }

  /** #963 3: the prod job's proofs for tip T (see `registerAsJob`). */
  prodProofs(tip: string): Json {
    const s = this.state();
    const p = s.pointer.prod;
    const served = p?.version_id ? s.versions[p.version_id] : undefined;
    const head = this.git.tip("develop");
    const after = this.git.commitsAfter(tip, head) ?? [];
    return {
      cursor_from: s.cursor.prod ?? null,
      prod_freshness: {
        pointer_base: served?.base_tip ?? null,
        develop_tip: head,
        behind_by: after.length,
        behind_ms: this.git.spanMs(tip, head),
      },
    };
  }

  state(): PublisherState {
    return fromRows(new Map(this.storage.data));
  }

  pointer(): { version_id: string | null; epoch: number } {
    return this.state().pointer[this.channel] ?? { version_id: null, epoch: 0 };
  }

  newVersionId(): string {
    this.vseq += 1;
    const stamp = new Date(this.clock.now).toISOString().slice(0, 19).replace(/[-:]/g, "");
    return `v-${stamp}Z-${this.vseq.toString(16).padStart(6, "0")}`;
  }

  /**
   * #884: the tree id and files digest a verdict for `base` + built `files`
   * binds (the tree X gets = T's non-served paths + the built P).
   */
  gateBinding(base: string, files: Tree): { tree: string; files_sha256: string } {
    const tree = new Map([...this.git.tree(base)].filter(([p]) => !isServedRepoPath(p)));
    for (const [p, v] of files) tree.set(p, v);
    return { tree: fakeTreeId(tree), files_sha256: filesDigestOf(files) };
  }

  /** #947: the `int8_kernel` the next manifests carry (tests of the refusal change it). */
  int8Kernel: string | undefined = "x64-vnni";

  /** Writes objects + the manifest for a version (§5.1 step 9) and returns its key. */
  writeManifest(versionId: string, dataCommit: string, buildEpoch: number, files: Tree): string {
    const stamp = new Date(this.clock.now).toISOString().slice(0, 19).replace(/[-:]/g, "");
    const key = `releases/${this.channel}/${stamp}Z-${versionId}.json`;
    const entries: Record<string, { sha256: string }> = {};
    for (const [p, v] of [...files].sort()) {
      const h = sha256(v);
      this.r2.objects.set(h, v);
      entries[p] = { sha256: h };
    }
    this.r2.manifests.set(
      key,
      JSON.stringify({
        schema: "paperpilot-release-v1",
        channel: this.channel,
        version_id: versionId,
        data_commit: dataCommit,
        build_epoch: buildEpoch,
        files: entries,
        // #947: a computed (publish/rebuild) version needs an x64-vnni build.
        int8_kernel: this.int8Kernel,
      }),
    );
    this.versionFiles.set(versionId, new Map(files));
    this.manifestKeys.set(versionId, key);
    this.trace.push(`manifest:${versionId}`);
    return key;
  }

  /** Bytes the Function would serve now (pointer → manifest → objects). */
  servedNow(): Tree | null {
    const p = this.pointer();
    if (p.version_id === null) return null;
    const key = this.manifestKeys.get(p.version_id);
    const text = key ? this.r2.manifests.get(key) : undefined;
    if (!text) return null;
    const m = JSON.parse(text) as { files: Record<string, { sha256: string }> };
    const out: Tree = new Map();
    for (const [path, e] of Object.entries(m.files)) {
      const v = this.r2.objects.get(e.sha256);
      if (v === undefined) return null;
      out.set(path, v);
    }
    return out;
  }

  private async hook(step: string): Promise<void> {
    if (this.between) await this.between(step);
  }

  async enqueuePublish(requestId: string, slug: string, body: string, eventTime?: string) {
    return this.call("enqueue", {
      kind: "publish",
      channel: this.channel,
      request_id: requestId,
      payload: {
        slug,
        files: { [themePath(slug)]: body },
        event_time: eventTime ?? this.clock.iso(),
      },
    });
  }

  async enqueueIngest() {
    return this.call("enqueue", { kind: "ingest", channel: this.channel });
  }

  /**
   * Runs ONE job through §5.1 (claim … done). Returns a label for the log.
   * `crash` stops the Workflow at that point, keeping its lease (it expires).
   */
  async runJob(opts: { crash?: CrashPoint } = {}): Promise<string> {
    const c = await this.call("claim");
    const item = c.body.item as Json | null;
    if (!item) return `idle:${c.body.reason}`;
    const lease = c.body.lease_id as string;
    const epoch = c.body.epoch as number;
    const kind = item.kind as string;
    const payload = item.payload as Json;
    const say = (s: string) => {
      this.log.push(`${kind}:${s}`);
      return `${kind}:${s}`;
    };
    const ref = this.refName();
    // #973 5 (D-57-20): a shadow job proves its tip descends from the claimed
    // cursor (the real jobs compare on GitHub) — without the proof the DO
    // never moves the shadow cursor.
    const claimCursor = (c.body.cursor ?? null) as string | null;
    // #963 3: a prod job goes through the internal op too, which takes the
    // cursor proof as well (the prod cursor is the Publisher commit on develop).
    const cursorProof = (tip: string): Json =>
      claimCursor === null || this.git.isAncestor(claimCursor, tip)
        ? { cursor_from: claimCursor }
        : {};
    // #986 5: the proof is the job's own computation, so it goes through the
    // internal ops (this World is the Worker-internal Workflow); the public
    // `register_version` / `done` refuse the field.
    const proved = (op: "register_version" | "done", proof: Json) =>
      Object.hasOwn(proof, "cursor_from") || Object.hasOwn(proof, "prod_freshness")
        ? (`${op}_internal` as const)
        : op;
    // #963 3 (D-57-23): a prod job proves T is fresh (the real job compares on
    // GitHub): T descends from the pointer version's base_tip, and how far
    // behind the develop tip it is.
    const pointerBase = (c.body.pointer_base_tip ?? null) as string | null;
    const freshnessProof = (tip: string): Json => {
      if (this.channel !== "prod") return {};
      if (pointerBase !== null && !this.git.isAncestor(pointerBase, tip)) return {};
      const head = this.git.tip("develop");
      const after = this.git.commitsAfter(tip, head);
      if (after === null) return {};
      return {
        prod_freshness: {
          pointer_base: pointerBase,
          develop_tip: head,
          behind_by: after.length,
          behind_ms: this.git.spanMs(tip, head),
        },
      };
    };
    // I11 / S6: resolve commits whose ref outcome is unknown.
    const unresolved = c.body.unresolved_commits as string[];
    if (unresolved.length > 0) {
      const commits: Record<string, boolean> = {};
      for (const sha of unresolved) commits[sha] = this.git.isAncestor(sha, this.git.tip(ref));
      await this.call("ref_observed", { lease_id: lease, channel: this.channel, commits });
    }
    if (!this.imageCovers(this.git.tip("develop"))) {
      await this.call("defer", { lease_id: lease, reason: "code_drift" });
      return say("deferred");
    }
    const pointerVid = c.body.pointer_version_id as string | null;
    const pointerFiles = pointerVid ? (this.versionFiles.get(pointerVid) ?? null) : null;
    const held = new Map<string, Tree>();
    for (const h of c.body.holds as { slug: string; version_id: string | null }[]) {
      const src = h.version_id ? this.versionFiles.get(h.version_id) : null;
      held.set(
        h.slug,
        new Map([...(src ?? new Map())].filter(([p]) => servedThemeSlug(p) === h.slug)),
      );
    }
    const candidate =
      kind === "publish"
        ? {
            slug: payload.slug as string,
            files: new Map(Object.entries(payload.files as Record<string, string>)),
          }
        : null;
    let rebuilds = 0;
    rebuild: while (rebuilds < 3) {
      rebuilds += 1;
      const T = this.git.tip("develop");
      const tipTree = this.git.tree(T);
      const built = containerBuild({
        tip: tipTree,
        candidate,
        held,
        eventTime: kind === "publish" ? (payload.event_time as string) : null,
      });
      const unattributable = built.failures.find((f) => f.slug === null);
      if (unattributable) {
        await this.call("done", { lease_id: lease, outcome: "failed", failure: unattributable });
        return say("failed-unattributable");
      }
      const slugFailures = built.failures.filter((f) => f.slug !== null);
      if (slugFailures.length > 0) {
        if (candidate && slugFailures.some((f) => f.slug === candidate.slug)) {
          await this.call("done", { lease_id: lease, outcome: "failed", failure: slugFailures[0] });
          return say("failed-theme");
        }
        for (const f of slugFailures) {
          const r = await this.call("exclude_theme", {
            lease_id: lease,
            slug: f.slug,
            reason: f.gate,
          });
          if (r.status === 409 && r.body.error === "audited_theme_is_unattributable") {
            await this.call("done", {
              lease_id: lease,
              outcome: "failed",
              failure: { slug: null, gate: "G4" },
            });
            return say("failed-audited");
          }
          const src = pointerFiles ?? new Map();
          held.set(f.slug!, new Map([...src].filter(([p]) => servedThemeSlug(p) === f.slug)));
        }
        rebuilds -= 1; // excluding a theme is not a rebuild attempt (bounded by the slug count)
        continue;
      }
      // #1067 (D-57-40): a prod Vr serves exactly the version it returns to
      // (the pointer, after `rollback`), as the prod rollback job builds it.
      const files =
        this.channel !== "shadow" && kind === "rollback" && pointerFiles
          ? new Map(pointerFiles)
          : built.files;
      const tipServed = servedOf(tipTree);
      const changedThemes = [
        ...new Set(
          diffPaths(files, pointerFiles ?? new Map())
            .map((p) => servedThemeSlug(p))
            .filter((s) => s !== null),
        ),
      ] as string[];
      if (
        sameTree(files, tipServed) &&
        pointerFiles &&
        sameTree(files, pointerFiles) &&
        kind !== "publish"
      ) {
        const u = await this.call(proved("done", cursorProof(T)), {
          lease_id: lease,
          outcome: "unchanged",
          tip: T,
          ...cursorProof(T),
        });
        // #1013: off shadow a refused `unchanged` (no proof → public op) is not hidden.
        if (u.status !== 200) return say(`unchanged-refused:${u.body.error}`);
        return say("unchanged");
      }
      let base = T;
      let rebases = 0;
      for (;;) {
        const vid = this.newVersionId();
        // D-57-9 ★a: stage 3 commits to cf/shadow every time; stage 4/5 only on a diff.
        const needsCommit =
          this.channel === "shadow" || !sameTree(files, servedOf(this.git.tree(base)));
        // The tree the gates ran on = the tree X will have (T's non-served paths + the built P).
        const gatedTree = new Map([...this.git.tree(base)].filter(([p]) => !isServedRepoPath(p)));
        for (const [p, v] of files) gatedTree.set(p, v);
        const evidence = this.rollbackEvidence(lease, base);
        const proofs = {
          ...cursorProof(base),
          ...freshnessProof(base),
          ...(evidence ? { rollback_evidence: evidence } : {}),
        };
        const reg = await this.call(proved("register_version", proofs), {
          lease_id: lease,
          version_id: vid,
          base_tip: base,
          will_commit: needsCommit,
          themes: changedThemes,
          ...proofs,
          // #876: the Container gate's verdict (a retried rollback gates in the ingest form).
          // #884: in the job's form, bound to the tree and the served bytes.
          gate: passedGate(base, gateModeOf(kind), {
            tree: fakeTreeId(gatedTree),
            files_sha256: filesDigestOf(files),
          }),
        });
        if (reg.status !== 200) return say(`register-${reg.body.error}`);
        if (opts.crash === "after_register") return say("crash-after-register");
        let dataCommit = base;
        if (needsCommit) {
          const tree = new Map([...this.git.tree(base)].filter(([p]) => !isServedRepoPath(p)));
          for (const [p, v] of files) tree.set(p, v);
          const parents = this.channel === "shadow" ? [this.git.tip("cf/shadow"), base] : [base];
          dataCommit = this.git.commit(parents, tree, "publisher[bot]");
          const led = await this.call("ledger_created", {
            lease_id: lease,
            version_id: vid,
            commit_sha: dataCommit,
            parent_shas: parents,
            commit_tree: fakeTreeId(tree),
          });
          if (led.status !== 200) return say(`ledger-${led.body.error}`);
          if (opts.crash === "after_ledger") return say("crash-after-ledger");
        }
        const key = this.writeManifest(vid, dataCommit, epoch, files);
        const prep = await this.call("prepare_commit", {
          lease_id: lease,
          version_id: vid,
          manifest_key: key,
        });
        if (prep.status !== 200) {
          // A version that can never flip goes back to the queue (the job rebuilds from the new tip).
          await this.call("done", { lease_id: lease, outcome: "retry" });
          return say(`prepare-${prep.body.error}`);
        }
        await this.hook("after_manifest");
        if (opts.crash === "after_manifest") return say("crash-after-manifest");
        if (needsCommit) {
          // §5.3 step 5: non-forced ref update.
          const parentOnRef =
            this.channel === "shadow" ? this.git.commits.get(dataCommit)!.parents[0]! : base;
          if (this.git.tip(ref) !== parentOnRef) {
            await this.call("abandon", {
              lease_id: lease,
              version_id: vid,
              reason: "non_fast_forward",
            });
            const T2 = this.git.tip("develop");
            const effective = diffPaths(this.git.tree(base), this.git.tree(T2)).some(
              (p) => p.startsWith("data/published/") || p.startsWith("data/config/"),
            );
            if (!effective && rebases < 5) {
              rebases += 1;
              base = T2; // §5.4: re-apply the same tree change on T' (no gate rerun), new version id
              continue;
            }
            continue rebuild;
          }
          this.git.refs.set(ref, dataCommit);
          this.trace.push(`ref:${vid}`);
          if (opts.crash === "lost_ref_response") {
            // S6: the update landed but the answer was lost; the Workflow gives up on V.
            await this.call("abandon", {
              lease_id: lease,
              version_id: vid,
              reason: "ref_update_unknown",
            });
            await this.call("done", { lease_id: lease, outcome: "retry" });
            return say("lost-ref-response");
          }
          if (opts.crash === "after_ref") return say("crash-after-ref");
          const upd = await this.call("ref_updated", { lease_id: lease, version_id: vid });
          if (upd.status !== 200) return say(`ref-updated-${upd.body.error}`);
        }
        await this.hook("before_flip");
        if (opts.crash === "before_flip") return say("crash-before-flip");
        const f = await this.call("flip", {
          lease_id: lease,
          version_id: vid,
          expected_epoch: epoch,
        });
        if (f.status !== 200) {
          await this.call("done", { lease_id: lease, outcome: "retry" });
          return say(`flip-${f.body.error}`);
        }
        await this.call("done", { lease_id: lease, outcome: "done" });
        return say(needsCommit ? "flipped" : "flipped-no-commit");
      }
    }
    await this.call("done", { lease_id: lease, outcome: "retry" });
    return say("rebuilds-exhausted");
  }

  /** Runs jobs until the queue is idle (virtual time advances past leases/deferrals). */
  async drain(maxSteps = 500): Promise<string[]> {
    const out: string[] = [];
    for (let i = 0; i < maxSteps; i += 1) {
      const r = await this.runJob();
      out.push(r);
      if (r.startsWith("idle")) {
        const s = this.state();
        const open = Object.values(s.queue).filter(
          (q) => q.state === "pending" || q.state === "leased",
        );
        if (open.length === 0) return out;
        this.clock.advance(60_000);
        await this.pub.alarm();
      }
    }
    throw new Error(`drain did not finish: ${out.slice(-10).join(", ")}`);
  }

  /** design 56 §2.4 invariants 1 and 3 + N1, checked after any step. */
  async assertInvariants(): Promise<void> {
    const s = this.state();
    const p = s.pointer[this.channel];
    if (!p || p.version_id === null) return;
    const v = s.versions[p.version_id]!;
    const check = await checkVersionManifest(v, this.r2.reader());
    if (!check.ok) throw new Error(`pointer ${v.version_id} manifest: ${check.reasons.join("; ")}`);
    const ref = this.refName();
    if (v.publisher_commit !== null && !this.git.isAncestor(v.data_commit, this.git.tip(ref))) {
      throw new Error(`pointer data_commit ${v.data_commit} is not on ${ref}`);
    }
    const served = this.servedNow();
    if (!served || !sameTree(served, servedOf(this.git.tree(v.data_commit)))) {
      throw new Error(`served bytes of ${v.version_id} differ from data_commit`);
    }
  }
}
