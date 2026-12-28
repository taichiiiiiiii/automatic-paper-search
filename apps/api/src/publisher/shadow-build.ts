/**
 * design 57 §5.1 steps 1・8–12, §5.6 (#961, stage 3 PR8e-3a): the
 * theme-build shadow job. A gated pipeline run whose Container gate answered
 * `pass` left a release version in the private shadow bucket (PR8d,
 * src/pipeline/run-release.ts: `objects/sha256/*`, the
 * `releases/shadow/*.json` manifest, and the run's verdict
 * `shadow/<slot>/<runId>/gate.json`). One operator call hands that version
 * to the Publisher DO and commits it to `cf/shadow`:
 *
 *   load + re-check the run's release   (manifest ↔ verdict ↔ objects)
 *   enqueue (publish, request id `shadow-run-<runId>`)
 *   claim                               (lease, epoch, unresolved commits)
 *   App token, `contents: write`        (nowMs taken HERE, #952 note 4)
 *     ref_observed for unresolved commits (S6)
 *     T reachable from develop           (§12 PR8c (7)(a); else nothing is written)
 *     T's served blobs → the changed files only
 *     commitVersionToShadow               (ledger → manifest → ref, re-apply)
 *   flip (CAS on the claim's epoch) → done
 *
 * Never writes develop (the commit client's only ref is `cf/shadow`), never
 * moves a production pointer (stage 3 channels = shadow), never serves
 * anything (cf/shadow is not deployed; PR8f previews it). Every refusal
 * before the claim writes nothing at all.
 *
 * Trust (D-57-17 ★, design 57 §12 PR8e-3a): the verdict and the bytes come
 * from the Container, where the gated tree's own code ran (§12 PR8c (7)).
 * For the SHADOW channel the job accepts them once (a) T is reachable from
 * develop — so the code that ran is develop's reviewed code, the same trust
 * the GitHub promote has today — and (b′) the release is consistent with
 * itself (object sha256 and git blob id, the manifest's `files` digest = the
 * verdict's `files_sha256`, and the DO's `ledger_created` refuses a commit
 * whose tree is not the verdict's `tree`). (b′) catches a damaged or mixed-up
 * R2 object, manifest or verdict (another run's, a half-written one); it
 * does NOT catch a Container that lies, because the Container writes all
 * three (#963 2). That is why this job's releases never decide a PROD
 * version: off shadow the DO's `register_version` takes a Container verdict
 * only with a verify run's provenance (#1054, rules.ts
 * `verifyProvenanceProblem`, design 57 D-57-31/32), which this job never sends.
 */

import {
  isServedRepoPath,
  SERVED_EXACT_PATHS,
  SERVED_FILE_MODE,
  servedThemeSlug,
} from "@paperpilot/core/served-paths";
import type { PublisherBackend } from "../durable/publisher-object.js";
import { AppConfigError, type PublisherAppConfig, withPublisherJobToken } from "./app-config.js";
import {
  DEVELOP_REF,
  type FileChange,
  type GitHubReader,
  Stage3CommitClient,
} from "./commit-client.js";
import { type FetchLike, GitHubApiError, TokenScopeError } from "./github-app.js";
import { filesDigest, int8KernelProblem, RELEASE_OBJECT_PREFIX } from "./manifest-check.js";
import {
  CONTAINER_RUN_REQUEST_PREFIX,
  GATE_IDS,
  GATE_VERDICT_SCHEMA,
  parseGateSummary,
} from "./rules.js";
import { commitVersionToShadow, observeUnresolvedOnShadow } from "./shadow-commit.js";

/** The pipeline's slots (src/pipeline/container-env.ts PIPELINE_SLOTS). */
export const SHADOW_BUILD_SLOTS = ["shadow-0", "shadow-1"] as const;
/** A pipeline run's request / queue item id in its manifest (run-release.ts). */
export const SHADOW_RUN_ID_PREFIX = CONTAINER_RUN_REQUEST_PREFIX;

const RUN_ID_RE = /^[A-Za-z0-9_-]{1,48}$/;
const SHA1_RE = /^[0-9a-f]{40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const VERSION_ID_RE = /^v-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6}$/;
const SHADOW_MANIFEST_KEY_RE =
  /^releases\/shadow\/[0-9]{8}T[0-9]{6}Z-(v-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6})\.json$/;
/** A manifest is small (P is ~70 files); a verdict carries findings too. */
const MAX_MANIFEST_BYTES = 512 * 1024;
const MAX_VERDICT_BYTES = 512 * 1024;
/**
 * #963 7: the files one job may handle. Each file costs up to one R2 head,
 * one R2 get and one GitHub blob POST, inside one Worker invocation (a few
 * hundred subrequests at most). P holds 64 files (16 themes, 2026-12-26);
 * 256 leaves room for ~60 themes. A bigger release is refused early with
 * `release_too_large` (nothing queued) instead of failing mid-job.
 */
export const MAX_FILES = 256;
const DEVELOP_BRANCH = DEVELOP_REF.slice("refs/heads/".length);

// ------------------------------------------------------------ R2 access

/** The subset of an R2 bucket binding this module and the DO's reader use. */
export interface ReleaseBucket {
  get(key: string): Promise<{
    text(): Promise<string>;
    /** R2 object size; checked before the body is read (#997). */
    size?: number;
    arrayBuffer(): Promise<ArrayBuffer>;
    /** #992: set by the pipeline DO on a replay run's `gate.json` (never by the Container). */
    customMetadata?: Record<string, string>;
  } | null>;
  head(key: string): Promise<unknown | null>;
  put(
    key: string,
    value: string,
    options?: {
      httpMetadata?: { contentType?: string };
      customMetadata?: Record<string, string>;
      onlyIf?: Headers;
    },
  ): Promise<unknown | null>;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** `git hash-object` of `bytes`. */
export async function gitBlobId(bytes: Uint8Array): Promise<string> {
  const head = new TextEncoder().encode(`blob ${bytes.byteLength}\0`);
  const all = new Uint8Array(head.byteLength + bytes.byteLength);
  all.set(head, 0);
  all.set(bytes, head.byteLength);
  const d = new Uint8Array(await crypto.subtle.digest("SHA-1", all as unknown as BufferSource));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function readCapped(bucket: ReleaseBucket, key: string, max: number): Promise<string | null> {
  const o = await bucket.get(key);
  if (o === null) return null;
  const text = await o.text();
  if (new TextEncoder().encode(text).byteLength > max) throw new ShadowBuildRefusal("too_large");
  return text;
}

// ------------------------------------------------------------ the request

export interface ShadowBuildInput {
  slot: string;
  run_id: string;
  /** The pipeline run's manifest key (`/status` → `release.key`). */
  manifest_key: string;
}

/**
 * #992: the (promoted, promoted_tree) pair on a gate.json object's customMetadata.
 * Null: no marker. A half marker counts as one (it is never a plain build).
 */
export function replayMarkerOf(
  meta: Record<string, string> | undefined,
): { promoted: string | null; promoted_tree: string | null } | null {
  const p = meta?.replay_promoted;
  const t = meta?.replay_promoted_tree;
  if (p === undefined && t === undefined) return null;
  return { promoted: p ?? null, promoted_tree: t ?? null };
}

/**
 * #1044: whether a gate.json object's customMetadata carries any part of the
 * verify marker (`verify_*`, written by the pipeline DO for a verify run only).
 * A half marker counts as one: such a run is never a theme build, an ingest
 * or a replay.
 */
export function hasVerifyMarker(meta: Record<string, string> | undefined): boolean {
  return meta !== undefined && Object.keys(meta).some((k) => k.startsWith("verify_"));
}

/** A refusal with a short, secret-free code (the route's `error`). */
export class ShadowBuildRefusal extends Error {
  constructor(
    readonly code: string,
    readonly detail: string = "",
  ) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "ShadowBuildRefusal";
  }
}

export function parseShadowBuildInput(raw: unknown): ShadowBuildInput {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new ShadowBuildRefusal("invalid_body");
  const r = raw as Record<string, unknown>;
  const keys = Object.keys(r).sort();
  if (keys.join(",") !== "manifest_key,run_id,slot") throw new ShadowBuildRefusal("invalid_body");
  if (typeof r.slot !== "string" || !(SHADOW_BUILD_SLOTS as readonly string[]).includes(r.slot))
    throw new ShadowBuildRefusal("bad_slot");
  if (typeof r.run_id !== "string" || !RUN_ID_RE.test(r.run_id))
    throw new ShadowBuildRefusal("bad_run_id");
  if (typeof r.manifest_key !== "string" || !SHADOW_MANIFEST_KEY_RE.test(r.manifest_key))
    throw new ShadowBuildRefusal("bad_manifest_key");
  return { slot: r.slot, run_id: r.run_id, manifest_key: r.manifest_key };
}

/**
 * #999 (D-57-26 ★a): the shadow-only drills a theme-build shadow call may ask
 * for. `skip_flip` = stage-3 acceptance A3 ("commit succeeded, flip failed"
 * → the repair alarm flips). Only this route takes the key; every other
 * job's body is parsed with exact keys and refuses it.
 */
export const SHADOW_BUILD_DRILLS = ["skip_flip"] as const;
export type ShadowBuildDrill = (typeof SHADOW_BUILD_DRILLS)[number];

/** #999: the optional `drill` key (absent = null; any other value = `bad_drill`). */
export function splitDrill(raw: unknown): { drill: ShadowBuildDrill | null; rest: unknown } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw) || !Object.hasOwn(raw, "drill"))
    return { drill: null, rest: raw };
  const { drill, ...rest } = raw as Record<string, unknown>;
  if (typeof drill !== "string" || !(SHADOW_BUILD_DRILLS as readonly string[]).includes(drill))
    throw new ShadowBuildRefusal("bad_drill");
  return { drill: drill as ShadowBuildDrill, rest };
}

// ------------------------------------------------------------ the run's release

export interface ReleaseFile {
  sha256: string;
  size: number;
  git_blob: string;
  content_type: string;
}

export interface ShadowRunRelease {
  input: ShadowBuildInput;
  /** The pipeline manifest as written (re-used for the Publisher's manifest). */
  manifest: Record<string, unknown>;
  base_tip: string;
  files: Record<string, ReleaseFile>;
  event_time: string;
  /** The reduced verdict passed to `register_version`. */
  gate: {
    schema: string;
    mode: "publish";
    verdict: "pass";
    tip: string;
    tree: string;
    files_sha256: string;
    gates: Array<{ id: string; status: string }>;
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Reads and re-checks the run's release (nothing is trusted as written):
 * the manifest is the pipeline's shadow form for THIS run (`publish`,
 * `data_commit` = `base_tip` = T, no Publisher commit, request/queue id
 * `shadow-run-<runId>`, version id = the key's, no deletions), every file is
 * in P with hex ids, the three aggregates are there, every object exists;
 * the verdict is the publish form, `pass`, G1..G10 passed, for T, with a
 * tree, and its `files_sha256` is the digest of the manifest's `files`.
 */
export async function loadShadowRunRelease(
  bucket: ReleaseBucket,
  input: ShadowBuildInput,
  /**
   * #992: only replay-verdict passes this. Without it any release carrying the
   * replay marker (manifest `replay` or `gate.json` metadata) is refused
   * (`replay_release`): a replay run is never a theme build. With it the marker
   * must be exactly this pair (else `not_a_replay`).
   */
  replay?: { promoted: string; promoted_tree: string },
): Promise<ShadowRunRelease> {
  const text = await readCapped(bucket, input.manifest_key, MAX_MANIFEST_BYTES);
  if (text === null) throw new ShadowBuildRefusal("manifest_missing");
  let m: unknown;
  try {
    m = JSON.parse(text);
  } catch {
    throw new ShadowBuildRefusal("manifest_invalid", "not JSON");
  }
  if (!isRecord(m)) throw new ShadowBuildRefusal("manifest_invalid", "not an object");
  const bad = (why: string): never => {
    throw new ShadowBuildRefusal("manifest_invalid", why);
  };
  const keyVersion = SHADOW_MANIFEST_KEY_RE.exec(input.manifest_key)![1];
  const runRef = `${SHADOW_RUN_ID_PREFIX}${input.run_id}`;
  if (m.schema !== "paperpilot-release-v1") bad("schema");
  if (m.channel !== "shadow") bad("channel");
  if (m.version_id !== keyVersion) bad("version_id differs from the key");
  if (m.kind !== "publish") bad("kind");
  // #1044: a verify run's release (the pipeline DO's `verify` marker) is a
  // re-check of another run's release, never a theme build or a replay; how a
  // verify release may count is stage 4's PR-e. Refused for every caller.
  if (Object.hasOwn(m, "verify")) throw new ShadowBuildRefusal("verify_release", "manifest");
  if (replay === undefined) {
    if (Object.hasOwn(m, "replay")) throw new ShadowBuildRefusal("replay_release", "manifest");
  } else {
    const r = m.replay;
    if (!isRecord(r) || r.promoted !== replay.promoted || r.promoted_tree !== replay.promoted_tree)
      throw new ShadowBuildRefusal("not_a_replay", "manifest");
  }
  // #947 (D-57-28): a theme build's embeddings were computed in the Container;
  // only an x64-vnni run is ever committed (replay-verdict passes `replay`:
  // a replay computes none and is never committed).
  if (replay === undefined) {
    const k = int8KernelProblem(m, "refuse");
    if (k !== null) throw new ShadowBuildRefusal(k);
  }
  if (m.queue_item_id !== runRef || m.request_id !== runRef) bad("not this run's release");
  if (typeof m.base_tip !== "string" || !SHA1_RE.test(m.base_tip)) bad("base_tip");
  if (m.data_commit !== m.base_tip) bad("data_commit is not base_tip");
  if (m.publisher_commit !== null) bad("publisher_commit");
  if (!Array.isArray(m.removed) || m.removed.length !== 0)
    bad("removed (deletions are not a theme build)");
  const ai = m.as_of_inputs;
  if (
    !isRecord(ai) ||
    typeof ai.event_time !== "string" ||
    !Number.isFinite(Date.parse(ai.event_time))
  )
    bad("as_of_inputs.event_time");
  if (!isRecord(m.files)) bad("files");
  const rawFiles = Object.entries(m.files as Record<string, unknown>);
  if (rawFiles.length === 0) bad("files count");
  if (rawFiles.length > MAX_FILES)
    throw new ShadowBuildRefusal("release_too_large", `${rawFiles.length} files > ${MAX_FILES}`);
  const files: Record<string, ReleaseFile> = {};
  const bySha: Record<string, string> = {};
  for (const [path, e] of rawFiles) {
    if (!isServedRepoPath(path)) bad(`path outside P: ${path.slice(0, 200)}`);
    if (
      !isRecord(e) ||
      typeof e.sha256 !== "string" ||
      !SHA256_RE.test(e.sha256) ||
      typeof e.git_blob !== "string" ||
      !SHA1_RE.test(e.git_blob) ||
      typeof e.size !== "number" ||
      !Number.isInteger(e.size) ||
      e.size < 0 ||
      typeof e.content_type !== "string"
    )
      bad(`entry of ${path.slice(0, 200)}`);
    const f = e as unknown as ReleaseFile;
    files[path] = {
      sha256: f.sha256,
      size: f.size,
      git_blob: f.git_blob,
      content_type: f.content_type,
    };
    bySha[path] = f.sha256;
  }
  for (const agg of SERVED_EXACT_PATHS) if (!Object.hasOwn(files, agg)) bad(`files lacks ${agg}`);
  const tip = m.base_tip as string;

  const vObj = await bucket.get(`shadow/${input.slot}/${input.run_id}/gate.json`);
  if (vObj === null) throw new ShadowBuildRefusal("verdict_missing");
  // #992: the marker the pipeline DO put on this run's gate.json.
  const marker = replayMarkerOf(vObj.customMetadata);
  // #1044: any part of the verify marker on gate.json (a half one included).
  if (hasVerifyMarker(vObj.customMetadata))
    throw new ShadowBuildRefusal("verify_release", "gate.json");
  if (replay === undefined) {
    if (marker !== null) throw new ShadowBuildRefusal("replay_release", "gate.json");
  } else if (
    marker === null ||
    marker.promoted !== replay.promoted ||
    marker.promoted_tree !== replay.promoted_tree
  )
    throw new ShadowBuildRefusal("not_a_replay", "gate.json");
  if (typeof vObj.size === "number" && vObj.size > MAX_VERDICT_BYTES)
    throw new ShadowBuildRefusal("too_large");
  const vText = await vObj.text();
  if (new TextEncoder().encode(vText).byteLength > MAX_VERDICT_BYTES)
    throw new ShadowBuildRefusal("too_large");
  let v: unknown;
  try {
    v = JSON.parse(vText);
  } catch {
    throw new ShadowBuildRefusal("verdict_invalid", "not JSON");
  }
  const parsed = parseGateSummary(v);
  if (parsed === null) throw new ShadowBuildRefusal("verdict_invalid", "not a gate verdict");
  if (parsed.mode !== "publish") throw new ShadowBuildRefusal("verdict_invalid", "mode");
  if (!parsed.passed || parsed.tree === null || typeof parsed.files_sha256 !== "string")
    throw new ShadowBuildRefusal("verdict_not_passed");
  if (parsed.tip !== tip) throw new ShadowBuildRefusal("verdict_tip_mismatch");
  if ((await filesDigest(bySha)) !== parsed.files_sha256)
    throw new ShadowBuildRefusal("verdict_files_mismatch");
  for (const sha of [...new Set(Object.values(bySha))].sort()) {
    if ((await bucket.head(`${RELEASE_OBJECT_PREFIX}${sha}`)) === null)
      throw new ShadowBuildRefusal("object_missing", sha);
  }
  return {
    input,
    manifest: m,
    base_tip: tip,
    files,
    event_time: (ai as Record<string, string>).event_time!,
    gate: {
      schema: GATE_VERDICT_SCHEMA,
      mode: "publish",
      verdict: "pass",
      tip,
      tree: parsed.tree,
      files_sha256: parsed.files_sha256,
      gates: GATE_IDS.map((id) => ({ id, status: "passed" })),
    },
  };
}

// ------------------------------------------------------------ GitHub reads

interface TreeItem {
  path: string;
  mode: string;
  type: string;
  sha: string;
}

async function treeItems(client: GitHubReader, sha: string, recursive: boolean) {
  const { body } = await client.get(`/git/trees/${sha}${recursive ? "?recursive=1" : ""}`);
  const b = body as { tree?: unknown; truncated?: unknown };
  if (b.truncated === true) throw new ShadowBuildRefusal("tree_truncated", sha);
  if (!Array.isArray(b.tree)) throw new GitHubApiError("unexpected tree response", 0, false);
  return (b.tree as TreeItem[]).filter(
    (i) =>
      typeof i.path === "string" &&
      typeof i.mode === "string" &&
      typeof i.type === "string" &&
      typeof i.sha === "string" &&
      SHA1_RE.test(i.sha),
  );
}

async function subtree(client: GitHubReader, sha: string, name: string): Promise<string | null> {
  const e = (await treeItems(client, sha, false)).find((i) => i.path === name && i.type === "tree");
  return e ? e.sha : null;
}

/**
 * T's served files (P) → {mode, blob id}: commit → root → `data` →
 * `published` (its own files) + `published/themes` recursively. A truncated
 * listing refuses (never a silent partial diff).
 */
export async function servedBlobsAt(
  client: GitHubReader,
  tip: string,
): Promise<Map<string, { mode: string; sha: string }>> {
  const out = new Map<string, { mode: string; sha: string }>();
  const root = (await client.commit(tip)).tree;
  const data = await subtree(client, root, "data");
  if (data === null) return out;
  const published = await subtree(client, data, "published");
  if (published === null) return out;
  const top = await treeItems(client, published, false);
  for (const i of top) {
    const path = `data/published/${i.path}`;
    if (i.type === "blob" && isServedRepoPath(path)) out.set(path, { mode: i.mode, sha: i.sha });
  }
  const themes = top.find((i) => i.path === "themes" && i.type === "tree");
  if (themes) {
    for (const i of await treeItems(client, themes.sha, true)) {
      const path = `data/published/themes/${i.path}`;
      if (i.type === "blob" && isServedRepoPath(path)) out.set(path, { mode: i.mode, sha: i.sha });
    }
  }
  return out;
}

/** §12 PR8c (7)(a): T is develop's tip or one of its ancestors. */
export async function tipOnDevelop(client: GitHubReader, tip: string): Promise<boolean> {
  const head = await client.branchTip(DEVELOP_BRANCH);
  if (head === null) return false;
  if (head === tip) return true;
  const { status, body } = await client.get(`/compare/${tip}...${head}`, [404]);
  if (status === 404) return false;
  const s = (body as { status?: unknown }).status;
  return s === "ahead" || s === "identical";
}

/** §12 PR8e-3c-2: `ancestor` is `descendant` or one of its ancestors (compare ahead | identical). */
export async function isAncestorOn(
  client: GitHubReader,
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  if (ancestor === descendant) return true;
  const { status, body } = await client.get(`/compare/${ancestor}...${descendant}`, [404]);
  if (status === 404) return false;
  const s = (body as { status?: unknown }).status;
  return s === "ahead" || s === "identical";
}

/**
 * The changed served files: every file of the release whose blob id or mode
 * differs from T's (its bytes read back from R2 and re-checked: sha256,
 * git blob id, size, UTF-8). A served file of T that the release does not
 * list would be a deletion; a theme build never deletes (G2), so it refuses.
 */
export async function changedFiles(
  bucket: ReleaseBucket,
  release: Pick<ShadowRunRelease, "files">,
  atTip: Map<string, { mode: string; sha: string }>,
): Promise<FileChange[]> {
  for (const path of atTip.keys()) {
    if (!Object.hasOwn(release.files, path))
      throw new ShadowBuildRefusal("release_drops_file", path);
  }
  const changes: FileChange[] = [];
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (const path of Object.keys(release.files).sort()) {
    const f = release.files[path]!;
    const t = atTip.get(path);
    if (t && t.sha === f.git_blob && t.mode === SERVED_FILE_MODE) continue;
    const o = await bucket.get(`${RELEASE_OBJECT_PREFIX}${f.sha256}`);
    if (o === null) throw new ShadowBuildRefusal("object_missing", f.sha256);
    const bytes = new Uint8Array(await o.arrayBuffer());
    if (
      bytes.byteLength !== f.size ||
      (await sha256Hex(bytes)) !== f.sha256 ||
      (await gitBlobId(bytes)) !== f.git_blob
    )
      throw new ShadowBuildRefusal("object_mismatch", path);
    let content: string;
    try {
      content = decoder.decode(bytes);
    } catch {
      throw new ShadowBuildRefusal("object_not_utf8", path);
    }
    changes.push({ path, content });
  }
  return changes;
}

// ------------------------------------------------------------ the job

export interface ShadowBuildDeps {
  publisher: PublisherBackend;
  bucket: ReleaseBucket;
  config: PublisherAppConfig;
  fetch: FetchLike;
  now: () => number;
  /** Re-apply wait and jitter (shadow-commit.ts); tests pass no-ops. */
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  /** A fresh version id (default: `v-<now stamp>-<6 random hex>`). */
  newVersionId?: () => string;
  log?: (message: string) => void;
}

/**
 * #963 6: every outcome names the request it is about (`shadow-run-<runId>`):
 * the claimed item's when one was claimed — an older pending item runs first
 * (FIFO), so it can differ from the one in the call — else the call's (null
 * when the body did not parse).
 */
export type ShadowBuildOutcome = (
  | {
      ok: true;
      state: "flipped" | "already_published";
      version_id: string | null;
      commit_sha: string | null;
      reapplies: number;
      changed: string[];
      themes: string[];
      /** #973 6 (D-57-21): aggregate paths committed from the release, not GitHub's T. */
      aggregates_unverified: string[];
      /** #999: `drill: "skip_flip"` was asked for but the DO refused it (the job flipped normally). */
      drill_refused?: string;
    }
  | {
      ok: false;
      /** Where it stopped: before the claim (nothing written), or the job's end. */
      stage: "input" | "release" | "enqueue" | "claim" | "job";
      error: string;
      detail?: string;
      /** The queue item's end (`retry` / `failed` / `deferred`), when one was claimed. */
      item_outcome?: string;
      /**
       * #999 (A3 drill, error `drill_skip_flip`): the version committed on
       * cf/shadow and left unflipped on purpose, and when the repair alarm may
       * flip it (committed_at + 5 min; the alarm runs every 5 min).
       */
      version_id?: string;
      commit_sha?: string;
      repair_after?: number;
    }
) & { request_id: string | null };

type Unnamed<T> = T extends unknown ? Omit<T, "request_id"> : never;
type JobOutcome = Unnamed<ShadowBuildOutcome>;

interface DoAnswer {
  status: number;
  body: Record<string, unknown>;
}

async function call(publisher: PublisherBackend, op: string, body: unknown): Promise<DoAnswer> {
  const res = await publisher(op as never, body);
  let parsed: unknown = null;
  try {
    parsed = await res.json();
  } catch {
    parsed = null;
  }
  return { status: res.status, body: isRecord(parsed) ? parsed : {} };
}

const errorOf = (a: DoAnswer) =>
  typeof a.body.error === "string" ? a.body.error : `http_${a.status}`;

function stamp(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 19).replace(/[-:]/g, "")}Z`;
}

function defaultVersionId(now: () => number): () => string {
  return () => {
    const r = new Uint8Array(3);
    crypto.getRandomValues(r);
    return `v-${stamp(now())}-${[...r].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  };
}

/** A short, secret-free code of a thrown error. */
function codeOf(err: unknown): { code: string; retryable: boolean; detail: string } {
  if (err instanceof ShadowBuildRefusal)
    return { code: err.code, retryable: false, detail: err.detail };
  if (err instanceof GitHubApiError)
    return { code: `github_${err.status}`, retryable: err.retryable, detail: "" };
  if (err instanceof TokenScopeError) return { code: "token_scope", retryable: false, detail: "" };
  if (err instanceof AppConfigError) return { code: err.code, retryable: false, detail: "" };
  return { code: "unexpected", retryable: false, detail: "" };
}

interface ClaimedItem {
  item_id: string;
  kind: string;
  request_id: string | null;
  payload: Record<string, unknown>;
  /** #988 3: the DO's mark; absent on an older Worker/DO pair (treated as a Container job). */
  container?: boolean;
}

/** The payload a shadow-build item carries (validated again after the claim). */
function payloadInput(item: ClaimedItem): ShadowBuildInput | null {
  if (item.container === false) return null;
  if (item.kind !== "publish") return null;
  try {
    const p = item.payload;
    const input = parseShadowBuildInput({
      slot: p.slot,
      run_id: p.run_id,
      manifest_key: p.manifest_key,
    });
    return item.request_id === `${SHADOW_RUN_ID_PREFIX}${input.run_id}` ? input : null;
  } catch {
    return null;
  }
}

/**
 * One theme-build shadow job: re-check and enqueue the run's release, then
 * claim the next item and run it to its end (`done` / `retry` / `failed` /
 * `defer`). Stage 3 has one producer (this call), so the claimed item is
 * normally the one just enqueued; an older pending shadow-build item is run
 * first (FIFO), and any other kind is deferred (no stage-3 handler yet).
 */
export async function runShadowBuild(
  deps: ShadowBuildDeps,
  rawInput: unknown,
): Promise<ShadowBuildOutcome> {
  const log = deps.log ?? (() => {});
  let input: ShadowBuildInput;
  let drill: ShadowBuildDrill | null;
  try {
    ({ drill, rest: rawInput } = splitDrill(rawInput));
    input = parseShadowBuildInput(rawInput);
  } catch (err) {
    return { ok: false, stage: "input", error: codeOf(err).code, request_id: null };
  }
  const requestId = `${SHADOW_RUN_ID_PREFIX}${input.run_id}`;
  const named = (o: JobOutcome, id: string | null = requestId): ShadowBuildOutcome => ({
    ...o,
    request_id: id,
  });
  let release: ShadowRunRelease;
  try {
    release = await loadShadowRunRelease(deps.bucket, input);
  } catch (err) {
    const c = codeOf(err);
    return named({
      ok: false,
      stage: "release",
      error: c.code,
      ...(c.detail ? { detail: c.detail } : {}),
    });
  }
  // #999: a drill runs only on a quiet queue, so the item claimed below is this
  // run's and nothing else moves the pointer while the repair alarm is awaited.
  if (drill !== null) {
    const st = await call(deps.publisher, "state", {});
    const queue = st.status === 200 && Array.isArray(st.body.queue) ? st.body.queue : null;
    if (queue === null)
      return named({ ok: false, stage: "enqueue", error: "drill_state_unreadable" });
    if (queue.length > 0) return named({ ok: false, stage: "enqueue", error: "drill_queue_busy" });
  }
  // #986 1: marked as a Container job by the op itself (internal, never the public enqueue).
  const enq = await call(deps.publisher, "enqueue_container", {
    kind: "publish",
    channel: "shadow",
    request_id: requestId,
    payload: { ...input, event_time: release.event_time },
  });
  if (enq.status !== 200) return named({ ok: false, stage: "enqueue", error: errorOf(enq) });
  if (enq.body.merged === true && enq.body.status === "failed") {
    // A request id is used once (§4.2): a failed run is not retried under the same id.
    return named({ ok: false, stage: "enqueue", error: "request_already_failed" });
  }
  if (enq.body.merged === true && enq.body.status === "published") {
    return named({
      ok: true,
      state: "already_published",
      version_id: null,
      commit_sha: null,
      reapplies: 0,
      changed: [],
      themes: [],
      aggregates_unverified: [],
    });
  }
  const claimed = await call(deps.publisher, "claim", { channel: "shadow" });
  if (claimed.status !== 200) return named({ ok: false, stage: "claim", error: errorOf(claimed) });
  if (!isRecord(claimed.body.item)) {
    return named({
      ok: false,
      stage: "claim",
      error: typeof claimed.body.reason === "string" ? claimed.body.reason : "no_item",
    });
  }
  const item = claimed.body.item as unknown as ClaimedItem;
  const lease = claimed.body.lease_id as string;
  const epoch = claimed.body.epoch as number;
  const itemInput = payloadInput(item);
  if (itemInput === null) {
    const d = await call(deps.publisher, "defer", { lease_id: lease, reason: "no_stage3_handler" });
    log(`publisher shadow-build: deferred ${item.kind} ${item.item_id} (no stage-3 handler)`);
    return named(
      {
        ok: false,
        stage: "job",
        error: "no_stage3_handler",
        item_outcome: `defer_${d.status}`,
      },
      item.request_id,
    );
  }
  // #963 5: the release just loaded is reused only for exactly this item's
  // slot, run and manifest key (same run id with another slot or key = load it).
  const same =
    itemInput.run_id === input.run_id &&
    itemInput.slot === input.slot &&
    itemInput.manifest_key === input.manifest_key;
  if (drill !== null && !same) {
    // #999: never drill on another run's item (a race after the quiet-queue check).
    const d = await call(deps.publisher, "defer", { lease_id: lease, reason: "drill_race" });
    return named(
      { ok: false, stage: "job", error: "drill_race", item_outcome: `defer_${d.status}` },
      item.request_id,
    );
  }
  const out = await runClaimed(deps, {
    item,
    lease,
    epoch,
    drill,
    input: itemInput,
    release: same ? release : null,
    pointerVersionId:
      typeof claimed.body.pointer_version_id === "string" ? claimed.body.pointer_version_id : null,
    holds: Array.isArray(claimed.body.holds)
      ? (claimed.body.holds as Array<{ slug?: unknown }>).map((h) => String(h.slug))
      : [],
    unresolved: Array.isArray(claimed.body.unresolved_commits)
      ? (claimed.body.unresolved_commits as string[])
      : [],
    cursor: typeof claimed.body.cursor === "string" ? claimed.body.cursor : null,
  });
  return named(out, item.request_id);
}

async function runClaimed(
  deps: ShadowBuildDeps,
  job: {
    item: ClaimedItem;
    lease: string;
    epoch: number;
    /** #999: the operator's shadow-only drill for this run (null = a normal job). */
    drill: ShadowBuildDrill | null;
    input: ShadowBuildInput;
    release: ShadowRunRelease | null;
    pointerVersionId: string | null;
    holds: string[];
    unresolved: string[];
    /** #973 5: the DO's shadow cursor at the claim (null = none yet). */
    cursor: string | null;
  },
): Promise<JobOutcome> {
  const { publisher } = deps;
  const log = deps.log ?? (() => {});
  const end = async (
    outcome: "retry" | "failed",
    error: string,
    detail = "",
  ): Promise<JobOutcome> => {
    const d = await call(publisher, "done", { lease_id: job.lease, outcome });
    log(`publisher shadow-build: ${job.item.item_id} ${outcome} (${error})`);
    return {
      ok: false,
      stage: "job",
      error,
      ...(detail ? { detail } : {}),
      item_outcome: d.status === 200 ? outcome : `${outcome}_${errorOf(d)}`,
    };
  };
  if (job.holds.includes("*")) {
    // A rollback hold: prepare_commit would refuse; do not create GitHub objects meanwhile.
    await call(publisher, "defer", { lease_id: job.lease, reason: "rollback_hold" });
    return { ok: false, stage: "job", error: "rollback_hold", item_outcome: "deferred" };
  }
  let release = job.release;
  try {
    release ??= await loadShadowRunRelease(deps.bucket, job.input);
  } catch (err) {
    const c = codeOf(err);
    return end("failed", c.code, c.detail);
  }
  const rel = release;
  const T = rel.base_tip;
  const newVersionId = deps.newVersionId ?? defaultVersionId(deps.now);
  try {
    // #952 note 4: the JWT's time is read here, in the step that mints and
    // uses the token — never carried in from before the claim.
    const result = await withPublisherJobToken(
      deps.config,
      "shadow_commit",
      { fetch: deps.fetch, nowMs: deps.now() },
      async (token) => {
        const client = new Stage3CommitClient(deps.fetch, token, deps.config.repo);
        if (job.unresolved.length > 0) {
          await observeUnresolvedOnShadow(publisher, client, job.lease, job.unresolved);
        }
        if (!(await tipOnDevelop(client, T))) throw new ShadowBuildRefusal("tip_not_on_develop", T);
        // #973 5 (D-57-20 ★): the shadow cursor never moves back. A run gated on a
        // T older than (or beside) the cursor is refused before anything is
        // written; the DO checks the proof against its cursor again.
        if (job.cursor !== null && !(await isAncestorOn(client, job.cursor, T)))
          throw new ShadowBuildRefusal("cursor_regress", job.cursor);
        const changes = await changedFiles(deps.bucket, rel, await servedBlobsAt(client, T));
        if (changes.length === 0) throw new ShadowBuildRefusal("no_changes");
        // #973 6 (D-57-21 ★): the aggregates this commit takes from the release
        // (not T's blob) are the Container's word only; recorded, refused off shadow.
        const aggregatesUnverified = changes
          .map((c) => c.path)
          .filter((p) => (SERVED_EXACT_PATHS as readonly string[]).includes(p))
          .sort();
        const themes = [
          ...new Set(changes.map((c) => servedThemeSlug(c.path)).filter((s) => s !== null)),
        ].sort() as string[];
        const held = themes.filter((s) => job.holds.includes(s));
        if (held.length > 0) throw new ShadowBuildRefusal("theme_held", held.join(","));
        const out = await commitVersionToShadow(publisher, client, {
          lease_id: job.lease,
          kind: "publish",
          base_tip: T,
          label: themes.length === 1 ? themes[0]! : "shadow-build",
          changes,
          themes,
          gate: rel.gate,
          cursor_from: job.cursor,
          aggregates_unverified: aggregatesUnverified,
          newVersionId,
          writeManifest: (vid, dataCommit) =>
            writePublisherManifest(deps, rel, {
              versionId: vid,
              dataCommit,
              epoch: job.epoch,
              parent: job.pointerVersionId,
              queueItemId: job.item.item_id,
              requestId: job.item.request_id,
            }),
          ...(deps.sleep ? { sleep: deps.sleep } : {}),
          ...(deps.random ? { random: deps.random } : {}),
        });
        return { out, changes, themes, aggregatesUnverified };
      },
    );
    const { out, changes, themes, aggregatesUnverified } = result;
    if (!out.ok) return end(out.retryable ? "retry" : "failed", out.reason);
    let drillRefused: string | null = null;
    if (job.drill === "skip_flip") {
      // #999 (A3): "commit succeeded, flip failed" on purpose. The DO ends the
      // item `failed` with a `drill_skip_flip` alert; the repair alarm flips V.
      const dr = await call(publisher, "drill_skip_flip", {
        lease_id: job.lease,
        version_id: out.version_id,
      });
      if (dr.status === 200) {
        log(`publisher shadow-build: drill skip_flip ${out.version_id} (${out.commit_sha})`);
        return {
          ok: false,
          stage: "job",
          error: "drill_skip_flip",
          item_outcome: "failed",
          version_id: out.version_id,
          commit_sha: out.commit_sha,
          ...(typeof dr.body.repair_after === "number"
            ? { repair_after: dr.body.repair_after }
            : {}),
        };
      }
      // Refused: never strand the committed version — flip it as a normal job.
      drillRefused = errorOf(dr);
    }
    const f = await call(publisher, "flip", {
      lease_id: job.lease,
      version_id: out.version_id,
      expected_epoch: job.epoch,
    });
    if (f.status !== 200) {
      // A moved epoch / a new hold: the committed version stays unflipped; build again later.
      return end("retry", `flip_${errorOf(f)}`);
    }
    const d = await call(publisher, "done", { lease_id: job.lease, outcome: "done" });
    if (d.status !== 200) return { ok: false, stage: "job", error: `done_${errorOf(d)}` };
    return {
      ok: true,
      state: "flipped",
      version_id: out.version_id,
      commit_sha: out.commit_sha,
      reapplies: out.reapplies,
      changed: changes.map((c) => c.path),
      themes,
      aggregates_unverified: aggregatesUnverified,
      ...(drillRefused !== null ? { drill_refused: drillRefused } : {}),
    };
  } catch (err) {
    const c = codeOf(err);
    return end(c.retryable ? "retry" : "failed", c.code, c.detail);
  }
}

/**
 * §5.1 step 9 for the Publisher's version: the run's manifest with this
 * version's fields (`version_id`, `data_commit` = `publisher_commit` = X,
 * `build_epoch` = the claim's epoch, the parent = the pointer at the claim,
 * this queue item / request), written create-only under its own key and
 * read back byte for byte. The objects are the run's (content-addressed).
 * #968: the ingest-verdict job writes its version's manifest the same way.
 */
export async function writePublisherManifest(
  deps: Pick<ShadowBuildDeps, "bucket" | "now">,
  rel: Pick<ShadowRunRelease, "manifest">,
  v: {
    versionId: string;
    dataCommit: string;
    epoch: number;
    parent: string | null;
    queueItemId: string;
    requestId: string | null;
  },
): Promise<string> {
  if (!VERSION_ID_RE.test(v.versionId) || !SHA1_RE.test(v.dataCommit))
    throw new TypeError("bad version id or commit");
  const created = deps.now();
  const manifest = {
    ...rel.manifest,
    version_id: v.versionId,
    parent_version_id: v.parent,
    queue_item_id: v.queueItemId,
    request_id: v.requestId,
    data_commit: v.dataCommit,
    publisher_commit: v.dataCommit,
    build_epoch: v.epoch,
    created_at: new Date(created).toISOString(),
  };
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  const key = `releases/shadow/${stamp(created)}-${v.versionId}.json`;
  const written = await deps.bucket.put(key, text, {
    httpMetadata: { contentType: "application/json" },
    customMetadata: { version_id: v.versionId, data_commit: v.dataCommit },
    onlyIf: new Headers({ "if-none-match": "*" }),
  });
  if (written === null) throw new Error("manifest key already exists");
  const back = await deps.bucket.get(key);
  if (back === null || (await back.text()) !== text) throw new Error("manifest read-back differs");
  return key;
}
