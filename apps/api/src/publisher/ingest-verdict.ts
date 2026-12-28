/**
 * design 57 §5.6・§12 PR8e-3c-2 (#968, stage 3): the ingest-verdict job.
 * A pipeline run of the Container gate's INGEST form (PR8e-3c-1, #969) that
 * answered `pass` left a release (`kind: ingest`) and its verdict
 * `shadow/<slot>/<runId>/gate.json` in the private shadow bucket. One
 * operator call (`POST /api/publisher-jobs/ingest-verdict`, D-57-19 ★a)
 * hands that run to the Publisher DO:
 *
 *   re-read + re-check the run's release      (manifest ↔ verdict ↔ objects)
 *   enqueue (ingest, payload = the run)         (a recorded run answers `already_applied`)
 *   claim                                       (lease, epoch, the DO's cursor)
 *   cursor binding                              gate.json cursor == base == the DO's cursor
 *   App token, `contents: write`
 *     T reachable from develop                  compare(T...develop) ahead | identical
 *     cursor ≤ T                                compare(cursor...T) ahead | identical
 *     T's P on GitHub = the release's P         (only the three aggregates may be rebuilt)
 *     removed = P(cursor) − P(T) on GitHub; removed_by re-fetched (bounded) or unknown
 *     served diff vs cf/shadow → commitVersionToShadow (kind ingest) — or none
 *   record_ingest_verdict                       (DO, ONE transaction: the cursor binding
 *                                                again against the stored cursor, flip or
 *                                                done(unchanged) → cursor = T, the verdict
 *                                                onto the ingest-shadow rows of T)
 *
 * The chain the Container gated is made of trees only (D-57-18 ★a), so the
 * real order base ≤ cursor ≤ T on develop is checked HERE, on GitHub, and
 * the cursor is the DO's — never the start body's or gate.json's word.
 * Every refusal after the claim ends the item `failed` (or `retry` when the
 * channel moved under the job) and leaves the cursor where it was; every
 * refusal before the claim writes nothing at all.
 *
 * Trust (D-57-17 ★a): as for the theme-build shadow, the verdict comes
 * from the Container and decides only the SHADOW channel; the DO's
 * `register_version` keeps refusing a Container verdict on any other
 * channel (`container_verdict_unprotected`, #963 1; since #1054 an ingest
 * has no verify form, so the provenance rule keeps it shadow only). The Worker's own reads
 * here are stronger than (b′) for the ingest form: every served file of the
 * release but the three aggregates must be T's own git blob on GitHub.
 */

import { isPublisherAppIdentity, PUBLISHER_APP_BOT_LOGIN } from "@paperpilot/core/publisher-app";
import {
  isServedRepoPath,
  SERVED_EXACT_PATHS,
  SERVED_FILE_MODE,
  servedThemeSlug,
} from "@paperpilot/core/served-paths";
import type { PublisherBackend } from "../durable/publisher-object.js";
import { AppConfigError, type PublisherAppConfig, withPublisherJobToken } from "./app-config.js";
import {
  type FileChange,
  type GitHubReader,
  STAGE3_REF,
  Stage3CommitClient,
} from "./commit-client.js";
import { type FetchLike, GitHubApiError, TokenScopeError } from "./github-app.js";
import { MAX_VERDICT_REMOVED } from "./ingest-verdict-state.js";
import { filesDigest, RELEASE_OBJECT_PREFIX } from "./manifest-check.js";
import { GATE_IDS, GATE_VERDICT_SCHEMA, parseGateSummary } from "./rules.js";
import {
  changedFiles,
  isAncestorOn,
  MAX_FILES,
  parseShadowBuildInput,
  type ReleaseBucket,
  type ReleaseFile,
  SHADOW_RUN_ID_PREFIX,
  type ShadowBuildInput,
  ShadowBuildRefusal,
  servedBlobsAt,
  tipOnDevelop,
  writePublisherManifest,
} from "./shadow-build.js";
import { commitVersionToShadow, observeUnresolvedOnShadow } from "./shadow-commit.js";

const SHA1_RE = /^[0-9a-f]{40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const VERSION_ID_RE = /^v-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6}$/;
const SHADOW_MANIFEST_KEY_RE =
  /^releases\/shadow\/[0-9]{8}T[0-9]{6}Z-(v-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6})\.json$/;
const MAX_MANIFEST_BYTES = 512 * 1024;
const MAX_VERDICT_BYTES = 512 * 1024;
/**
 * D-57-15 (#968): `removed_by` is re-fetched from GitHub, one
 * `GET /commits?sha=T&path=<p>&per_page=1` per removed path, for at most
 * this many paths; the rest (and any failed lookup) are recorded as unknown
 * (`removed_by_known: false`, `app: null`).
 */
export const MAX_REMOVED_BY_LOOKUPS = 20;
const SHADOW_BRANCH = STAGE3_REF.slice("refs/heads/".length);

// ------------------------------------------------------------ the run's release

export interface IngestRunRelease {
  input: ShadowBuildInput;
  manifest: Record<string, unknown>;
  /** T: the develop commit the run gated (the manifest's `base_tip`, the verdict's `tip`). */
  tip: string;
  /** The verdict's cursor (= its base). Only ever compared with the DO's own cursor. */
  cursor: string;
  files: Record<string, ReleaseFile>;
  /** Served paths the verdict says cursor has and T does not (sorted). */
  removed: string[];
  tree: string;
  files_sha256: string;
  /** The reduced verdict passed to `register_version`. */
  gate: {
    schema: string;
    mode: "ingest";
    verdict: "pass";
    tip: string;
    tree: string;
    files_sha256: string;
    gates: Array<{ id: string; status: string }>;
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

async function readJson(bucket: ReleaseBucket, key: string, max: number, what: string) {
  const o = await bucket.get(key);
  if (o === null) throw new ShadowBuildRefusal(`${what}_missing`);
  const text = await o.text();
  if (new TextEncoder().encode(text).byteLength > max) throw new ShadowBuildRefusal("too_large");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ShadowBuildRefusal(`${what}_invalid`, "not JSON");
  }
}

const sortedUnique = (xs: readonly string[]) => [...new Set(xs)].sort();
const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Reads and re-checks an ingest run's release (nothing is trusted as
 * written): the manifest is the pipeline's shadow form for THIS run with
 * kind `ingest` (`data_commit` = `base_tip` = T, no Publisher commit,
 * request/queue id `shadow-run-<runId>`, version id = the key's, `removed`
 * = served paths); the verdict is the ingest form, `pass`, G1..G10, for T,
 * with a tree, `base` = `cursor` (stage 3), the same `removed`, and its
 * `files_sha256` is the digest of the manifest's `files`; every object exists.
 */
export async function loadIngestRunRelease(
  bucket: ReleaseBucket,
  input: ShadowBuildInput,
): Promise<IngestRunRelease> {
  const m = await readJson(bucket, input.manifest_key, MAX_MANIFEST_BYTES, "manifest");
  const bad = (why: string): never => {
    throw new ShadowBuildRefusal("manifest_invalid", why);
  };
  if (!isRecord(m)) return bad("not an object");
  const keyVersion = SHADOW_MANIFEST_KEY_RE.exec(input.manifest_key)![1];
  const runRef = `${SHADOW_RUN_ID_PREFIX}${input.run_id}`;
  if (m.schema !== "paperpilot-release-v1") bad("schema");
  if (m.channel !== "shadow") bad("channel");
  if (m.version_id !== keyVersion) bad("version_id differs from the key");
  // #1044: a verify run's release is never an ingest (nor a rollback's input).
  if (Object.hasOwn(m, "verify")) throw new ShadowBuildRefusal("verify_release", "manifest");
  if (m.kind !== "ingest") throw new ShadowBuildRefusal("not_an_ingest_run");
  if (m.queue_item_id !== runRef || m.request_id !== runRef) bad("not this run's release");
  if (typeof m.base_tip !== "string" || !SHA1_RE.test(m.base_tip)) bad("base_tip");
  if (m.data_commit !== m.base_tip) bad("data_commit is not base_tip");
  if (m.publisher_commit !== null) bad("publisher_commit");
  if (!Array.isArray(m.removed) || !m.removed.every((p) => typeof p === "string")) bad("removed");
  const removed = m.removed as string[];
  if (!sameList(removed, sortedUnique(removed))) bad("removed is not sorted and unique");
  for (const p of removed) if (!isServedRepoPath(p)) bad(`removed outside P: ${p.slice(0, 200)}`);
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
  for (const p of removed) if (Object.hasOwn(files, p)) bad(`removed path still served: ${p}`);
  const tip = m.base_tip as string;

  const v = await readJson(
    bucket,
    `shadow/${input.slot}/${input.run_id}/gate.json`,
    MAX_VERDICT_BYTES,
    "verdict",
  );
  const parsed = parseGateSummary(v);
  if (parsed === null || !isRecord(v))
    throw new ShadowBuildRefusal("verdict_invalid", "not a gate verdict");
  if (parsed.mode !== "ingest") throw new ShadowBuildRefusal("verdict_invalid", "mode");
  if (!parsed.passed || parsed.tree === null || typeof parsed.files_sha256 !== "string")
    throw new ShadowBuildRefusal("verdict_not_passed");
  if (parsed.tip !== tip) throw new ShadowBuildRefusal("verdict_tip_mismatch");
  const cursor = v.cursor;
  if (typeof cursor !== "string" || !SHA1_RE.test(cursor))
    throw new ShadowBuildRefusal("verdict_invalid", "cursor");
  // Stage 3: base = cursor (design 57 §12 PR8e-3c-1 (4)).
  if (v.base !== cursor) throw new ShadowBuildRefusal("verdict_base_not_cursor");
  if (
    !Array.isArray(v.removed) ||
    !sameList(
      v.removed.filter((p): p is string => typeof p === "string"),
      removed,
    ) ||
    v.removed.length !== removed.length
  )
    throw new ShadowBuildRefusal("verdict_removed_mismatch");
  if ((await filesDigest(bySha)) !== parsed.files_sha256)
    throw new ShadowBuildRefusal("verdict_files_mismatch");
  for (const sha of [...new Set(Object.values(bySha))].sort()) {
    if ((await bucket.head(`${RELEASE_OBJECT_PREFIX}${sha}`)) === null)
      throw new ShadowBuildRefusal("object_missing", sha);
  }
  return {
    input,
    manifest: m,
    tip,
    cursor,
    files,
    removed,
    tree: parsed.tree,
    files_sha256: parsed.files_sha256,
    gate: {
      schema: GATE_VERDICT_SCHEMA,
      mode: "ingest",
      verdict: "pass",
      tip,
      tree: parsed.tree,
      files_sha256: parsed.files_sha256,
      gates: GATE_IDS.map((id) => ({ id, status: "passed" })),
    },
  };
}

// ------------------------------------------------------------ GitHub reads

// #973 5: moved to shadow-build.ts (the theme-build shadow checks cursor ≤ T too).
export { isAncestorOn };

type RemovedBy = Array<{
  path: string;
  commit: { sha: string; author: string; author_email: string; app: boolean } | null;
  landed: null;
  app: boolean | null;
}>;

const clip = (v: unknown, n = 256) => (typeof v === "string" ? v.slice(0, n) : "");

/**
 * D-57-15 (#968): who deleted each removed path, re-fetched from GitHub —
 * the newest commit of T's history that touched the path (for a path T no
 * longer has, the deleting commit). `landed` is not looked up (null); `app`
 * is the Publisher App's identity on that commit's author or committer.
 * Bounded; a path not looked up (or a failed lookup) is `commit: null,
 * app: null` and the whole list `known: false`. Information only — it
 * never gates anything (S3, #959).
 */
export async function removedByFromGitHub(
  client: GitHubReader,
  tip: string,
  removed: readonly string[],
): Promise<{ entries: RemovedBy; known: boolean }> {
  const entries: RemovedBy = [];
  let known = removed.length <= MAX_VERDICT_REMOVED;
  for (const [i, path] of removed.slice(0, MAX_VERDICT_REMOVED).entries()) {
    const unknown = () => {
      known = false;
      entries.push({ path, commit: null, landed: null, app: null });
    };
    if (i >= MAX_REMOVED_BY_LOOKUPS) {
      unknown();
      continue;
    }
    let first: Record<string, unknown> | undefined;
    try {
      const { body } = await client.get(
        `/commits?sha=${tip}&path=${encodeURIComponent(path)}&per_page=1`,
      );
      first = Array.isArray(body) && isRecord(body[0]) ? body[0] : undefined;
    } catch (err) {
      if (!(err instanceof GitHubApiError)) throw err;
      first = undefined;
    }
    if (!first || typeof first.sha !== "string" || !SHA1_RE.test(first.sha)) {
      unknown();
      continue;
    }
    const c = isRecord(first.commit) ? first.commit : {};
    const author = isRecord(c.author) ? c.author : {};
    const committer = isRecord(c.committer) ? c.committer : {};
    const login = (x: unknown) => (isRecord(x) && typeof x.login === "string" ? x.login : null);
    const str = (x: unknown) => (typeof x === "string" ? x : null);
    const app =
      isPublisherAppIdentity(str(author.name), str(author.email)) ||
      isPublisherAppIdentity(str(committer.name), str(committer.email)) ||
      login(first.author) === PUBLISHER_APP_BOT_LOGIN ||
      login(first.committer) === PUBLISHER_APP_BOT_LOGIN;
    entries.push({
      path,
      commit: {
        sha: first.sha,
        author: clip(str(author.name) ?? login(first.author)),
        author_email: clip(author.email),
        app,
      },
      landed: null,
      app,
    });
  }
  return { entries, known };
}

/**
 * #999: the GitHub half of the ingest form's checks, shared by the
 * ingest-verdict job and the stage-3 rollback job (`rollback-run.ts`, whose
 * revert version Vr is T's tree as the ingest form gated it). In order:
 * T on develop (compare T...develop ahead | identical), cursor ≤ T
 * (compare cursor...T), every served file of the release is T's own blob
 * except the three aggregates (which the gate rebuilds), the changed
 * objects re-read (sha256, blob id, size, UTF-8; a dropped file refuses), a
 * release with no change has T's tree as the verdict's, and `removed` =
 * P(cursor) − P(T) read on GitHub. Throws ShadowBuildRefusal on any miss.
 */
export async function ingestReleaseOnGitHub(
  client: GitHubReader,
  bucket: ReleaseBucket,
  rel: Pick<IngestRunRelease, "tip" | "files" | "tree" | "removed">,
  cursor: string,
): Promise<{
  atT: Map<string, { mode: string; sha: string }>;
  aggregate_changes: string[];
  changes: FileChange[];
  removed: string[];
}> {
  const T = rel.tip;
  // T on develop: compare(T...develop) ahead | identical.
  if (!(await tipOnDevelop(client, T))) throw new ShadowBuildRefusal("tip_not_on_develop", T);
  // cursor ≤ T: compare(cursor...T) ahead | identical.
  if (!(await isAncestorOn(client, cursor, T)))
    throw new ShadowBuildRefusal("cursor_not_ancestor", cursor);
  const atT = await servedBlobsAt(client, T);
  // The ingest form gates T as it is: every served file is T's own
  // blob, except the three aggregates, which the gate rebuilds.
  for (const p of Object.keys(rel.files)) {
    if (!atT.has(p)) throw new ShadowBuildRefusal("release_adds_file", p);
  }
  const aggregate_changes: string[] = [];
  for (const [p, f] of Object.entries(rel.files)) {
    const t = atT.get(p)!;
    if (t.sha === f.git_blob && t.mode === SERVED_FILE_MODE) continue;
    if (!(SERVED_EXACT_PATHS as readonly string[]).includes(p))
      throw new ShadowBuildRefusal("release_not_tip", p);
    aggregate_changes.push(p);
  }
  aggregate_changes.sort();
  // Re-reads the changed objects (sha256, blob id, size, UTF-8); refuses a dropped file.
  const changes = await changedFiles(bucket, rel, atT);
  if (changes.length === 0 && (await client.commit(T)).tree !== rel.tree)
    throw new ShadowBuildRefusal("gate_tree_not_tip");
  // removed = P(cursor) − P(T), read on GitHub (the verdict's list must be exactly it).
  const atCursor = cursor === T ? atT : await servedBlobsAt(client, cursor);
  const removed = [...atCursor.keys()].filter((p) => !atT.has(p)).sort();
  if (!sameList(removed, rel.removed)) throw new ShadowBuildRefusal("removed_mismatch");
  return { atT, aggregate_changes, changes, removed };
}

// ------------------------------------------------------------ the job

export interface IngestVerdictDeps {
  publisher: PublisherBackend;
  bucket: ReleaseBucket;
  config: PublisherAppConfig;
  fetch: FetchLike;
  now: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  newVersionId?: () => string;
  log?: (message: string) => void;
}

export type IngestVerdictOutcome = (
  | {
      ok: true;
      state: "committed" | "unchanged" | "already_applied";
      tip: string;
      cursor: string | null;
      version_id: string | null;
      commit_sha: string | null;
      reapplies: number;
      /** The served paths cf/shadow changes by (vs its tip before the job). */
      changed: string[];
      aggregate_changes: string[];
      removed: string[];
      removed_by_known: boolean | null;
      /** Ingest-shadow rows of T the verdict was written onto. */
      rows: number;
    }
  | {
      ok: false;
      stage: "input" | "release" | "enqueue" | "claim" | "job";
      error: string;
      detail?: string;
      item_outcome?: string;
      /** #990: the run that holds the ingest slot (409 `ingest_run_pending`). */
      pending_run_id?: string;
    }
) & { run_id: string | null };

type Unnamed<T> = T extends unknown ? Omit<T, "run_id"> : never;
type JobOutcome = Unnamed<IngestVerdictOutcome>;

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

function codeOf(err: unknown): { code: string; retryable: boolean; detail: string } {
  if (err instanceof ShadowBuildRefusal)
    return { code: err.code, retryable: false, detail: err.detail };
  if (err instanceof GitHubApiError)
    return { code: `github_${err.status}`, retryable: err.retryable, detail: "" };
  if (err instanceof TokenScopeError) return { code: "token_scope", retryable: false, detail: "" };
  if (err instanceof AppConfigError) return { code: err.code, retryable: false, detail: "" };
  return { code: "unexpected", retryable: false, detail: "" };
}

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

/** The DO refusals of `record_ingest_verdict` after which the item may be handed back. */
const RECORD_RETRYABLE = new Set([
  "epoch_mismatch",
  "rollback_hold",
  "stale_lease",
  "shadow_ref_ahead_of_pointer",
  "storage_error",
  "tip_not_reverted_tip",
]);

interface ClaimedItem {
  item_id: string;
  kind: string;
  payload: Record<string, unknown>;
  /** #988 3: the DO's mark; absent = treated as a Container job (older DO). */
  container?: boolean;
}

function payloadInput(item: ClaimedItem): ShadowBuildInput | null {
  if (item.container === false) return null;
  if (item.kind !== "ingest") return null;
  try {
    return parseShadowBuildInput({
      slot: item.payload.slot,
      run_id: item.payload.run_id,
      manifest_key: item.payload.manifest_key,
    });
  } catch {
    return null;
  }
}

/** Serve map of a release: what cf/shadow would serve after the job. */
export function servedOf(
  files: Record<string, ReleaseFile>,
): Map<string, { mode: string; sha: string }> {
  return new Map(
    Object.entries(files).map(([p, f]) => [p, { mode: SERVED_FILE_MODE, sha: f.git_blob }]),
  );
}

export function diffPaths(
  a: Map<string, { mode: string; sha: string }>,
  b: Map<string, { mode: string; sha: string }>,
): string[] {
  const out: string[] = [];
  for (const p of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(p);
    const y = b.get(p);
    if (!x || !y || x.sha !== y.sha || x.mode !== y.mode) out.push(p);
  }
  return out.sort();
}

/**
 * One ingest-verdict job: re-check and enqueue the run, claim the next item
 * and run it to its end. A pending item that is not a Container ingest run
 * is deferred (no stage-3 handler); an older pending ingest run is run
 * first (the outcome names it).
 */
export async function runIngestVerdict(
  deps: IngestVerdictDeps,
  rawInput: unknown,
): Promise<IngestVerdictOutcome> {
  const log = deps.log ?? (() => {});
  let input: ShadowBuildInput;
  try {
    input = parseShadowBuildInput(rawInput);
  } catch (err) {
    return { ok: false, stage: "input", error: codeOf(err).code, run_id: null };
  }
  const named = (o: JobOutcome, id: string | null = input.run_id): IngestVerdictOutcome => ({
    ...o,
    run_id: id,
  });
  let release: IngestRunRelease;
  try {
    release = await loadIngestRunRelease(deps.bucket, input);
  } catch (err) {
    const c = codeOf(err);
    return named({
      ok: false,
      stage: "release",
      error: c.code,
      ...(c.detail ? { detail: c.detail } : {}),
    });
  }
  // #986 1: marked as a Container job by the op itself (internal, never the public enqueue).
  const enq = await call(deps.publisher, "enqueue_container", {
    kind: "ingest",
    channel: "shadow",
    payload: { ...input },
  });
  if (enq.status !== 200) {
    return named({
      ok: false,
      stage: "enqueue",
      error: errorOf(enq),
      ...(typeof enq.body.pending_run_id === "string"
        ? { pending_run_id: enq.body.pending_run_id }
        : {}),
    });
  }
  if (enq.body.status === "applied" && isRecord(enq.body.verdict)) {
    const v = enq.body.verdict;
    if (v.slot !== input.slot || v.manifest_key !== input.manifest_key)
      return named({ ok: false, stage: "enqueue", error: "run_id_reused" });
    return named({
      ok: true,
      state: "already_applied",
      tip: String(v.tip),
      cursor: null,
      version_id: typeof v.version_id === "string" ? v.version_id : null,
      commit_sha: typeof v.commit_sha === "string" ? v.commit_sha : null,
      reapplies: 0,
      changed: [],
      aggregate_changes: Array.isArray(v.aggregate_changes)
        ? (v.aggregate_changes as string[])
        : [],
      removed: Array.isArray(v.removed) ? (v.removed as string[]) : [],
      removed_by_known: typeof v.removed_by_known === "boolean" ? v.removed_by_known : null,
      rows: 0,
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
  const itemInput = payloadInput(item);
  if (itemInput === null) {
    const d = await call(deps.publisher, "defer", { lease_id: lease, reason: "no_stage3_handler" });
    log(`publisher ingest-verdict: deferred ${item.kind} ${item.item_id} (no stage-3 handler)`);
    return named(
      { ok: false, stage: "job", error: "no_stage3_handler", item_outcome: `defer_${d.status}` },
      null,
    );
  }
  const same =
    itemInput.run_id === input.run_id &&
    itemInput.slot === input.slot &&
    itemInput.manifest_key === input.manifest_key;
  const out = await runClaimed(deps, {
    item,
    lease,
    epoch: claimed.body.epoch as number,
    cursor: typeof claimed.body.cursor === "string" ? claimed.body.cursor : null,
    input: itemInput,
    release: same ? release : null,
    pointerVersionId:
      typeof claimed.body.pointer_version_id === "string" ? claimed.body.pointer_version_id : null,
    pointerCommit:
      typeof claimed.body.pointer_commit === "string" ? claimed.body.pointer_commit : null,
    holds: Array.isArray(claimed.body.holds)
      ? (claimed.body.holds as Array<{ slug?: unknown }>).map((h) => String(h.slug))
      : [],
    unresolved: Array.isArray(claimed.body.unresolved_commits)
      ? (claimed.body.unresolved_commits as string[])
      : [],
  });
  return named(out, itemInput.run_id);
}

interface Prepared {
  kind: "unchanged" | "committed";
  version_id: string | null;
  commit_sha: string | null;
  reapplies: number;
  changed: string[];
  aggregate_changes: string[];
  removed_by: { entries: RemovedBy; known: boolean };
}

async function runClaimed(
  deps: IngestVerdictDeps,
  job: {
    item: ClaimedItem;
    lease: string;
    epoch: number;
    cursor: string | null;
    input: ShadowBuildInput;
    release: IngestRunRelease | null;
    pointerVersionId: string | null;
    pointerCommit: string | null;
    holds: string[];
    unresolved: string[];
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
    log(`publisher ingest-verdict: ${job.item.item_id} ${outcome} (${error})`);
    return {
      ok: false,
      stage: "job",
      error,
      ...(detail ? { detail } : {}),
      item_outcome: d.status === 200 ? outcome : `${outcome}_${errorOf(d)}`,
    };
  };
  if (job.holds.includes("*")) {
    await call(publisher, "defer", { lease_id: job.lease, reason: "rollback_hold" });
    return { ok: false, stage: "job", error: "rollback_hold", item_outcome: "deferred" };
  }
  let release = job.release;
  try {
    release ??= await loadIngestRunRelease(deps.bucket, job.input);
  } catch (err) {
    const c = codeOf(err);
    return end("failed", c.code, c.detail);
  }
  const rel = release;
  const T = rel.tip;
  // The cursor binding, first against the DO's cursor of this claim (the DO
  // checks it again when it moves, in record_ingest_verdict). Before any
  // GitHub read: a newer-but-valid, an unrelated, or a `cursor == T` verdict
  // while the DO is elsewhere is refused here.
  if (job.cursor === null) return end("failed", "cursor_unset");
  if (rel.cursor !== job.cursor) {
    return end(
      "failed",
      "cursor_mismatch",
      `do ${job.cursor.slice(0, 12)} verdict ${rel.cursor.slice(0, 12)}`,
    );
  }
  const cursor = job.cursor;
  const newVersionId = deps.newVersionId ?? defaultVersionId(deps.now);
  let prepared: Prepared;
  try {
    prepared = await withPublisherJobToken(
      deps.config,
      "shadow_commit",
      { fetch: deps.fetch, nowMs: deps.now() },
      async (token): Promise<Prepared> => {
        const client = new Stage3CommitClient(deps.fetch, token, deps.config.repo);
        if (job.unresolved.length > 0) {
          await observeUnresolvedOnShadow(publisher, client, job.lease, job.unresolved);
        }
        const { aggregate_changes, changes, removed } = await ingestReleaseOnGitHub(
          client,
          deps.bucket,
          rel,
          cursor,
        );
        const removed_by = await removedByFromGitHub(client, T, removed);
        // The served diff against what cf/shadow serves now.
        const shadowTip = await client.branchTip(SHADOW_BRANCH);
        const atShadow = shadowTip === null ? null : await servedBlobsAt(client, shadowTip);
        const next = servedOf(rel.files);
        const changed = atShadow === null ? [...next.keys()].sort() : diffPaths(atShadow, next);
        // #973: `unchanged` only when cf/shadow's tip IS the commit the pointer serves. A tip
        // ahead of the pointer (a commit whose record never ran: X) serves the right bytes but
        // is not flipped; the DO would refuse `unchanged` (1c) forever, so commit over it
        // (possibly an empty change list: X' [X, T]) and let record flip it.
        if (changed.length === 0 && shadowTip === job.pointerCommit) {
          return {
            kind: "unchanged",
            version_id: null,
            commit_sha: null,
            reapplies: 0,
            changed,
            aggregate_changes,
            removed_by,
          };
        }
        // #973: a stranded tip X also serves bytes the pointer does not; a theme that matches X
        // but differs from the pointer is still a theme this commit flips, so the themes (held
        // check, version.themes) come from the union of both diffs (all paths when no pointer).
        let themePaths = changed;
        if (shadowTip !== job.pointerCommit) {
          const atPointer =
            job.pointerCommit === null ? null : await servedBlobsAt(client, job.pointerCommit);
          const vsPointer = atPointer === null ? [...next.keys()] : diffPaths(atPointer, next);
          themePaths = [...new Set([...changed, ...vsPointer])];
        }
        const themes = [
          ...new Set(themePaths.map((p) => servedThemeSlug(p)).filter((s) => s !== null)),
        ].sort() as string[];
        const held = themes.filter((s) => job.holds.includes(s));
        if (held.length > 0) throw new ShadowBuildRefusal("theme_held", held.join(","));
        const out = await commitVersionToShadow(publisher, client, {
          lease_id: job.lease,
          kind: "ingest",
          base_tip: T,
          label: "ingest",
          changes,
          themes,
          gate: rel.gate,
          // #973 5/6 (D-57-20/21): cursor ≤ T was checked above; the rebuilt aggregates
          // are the Container's word only.
          cursor_from: cursor,
          aggregates_unverified: aggregate_changes,
          newVersionId,
          writeManifest: (vid, dataCommit) => {
            if (!VERSION_ID_RE.test(vid)) throw new TypeError("bad version id");
            return writePublisherManifest(deps, rel, {
              versionId: vid,
              dataCommit,
              epoch: job.epoch,
              parent: job.pointerVersionId,
              queueItemId: job.item.item_id,
              requestId: null,
            });
          },
          ...(deps.sleep ? { sleep: deps.sleep } : {}),
          ...(deps.random ? { random: deps.random } : {}),
        });
        if (!out.ok) {
          throw new CommitStop(out.reason, out.retryable);
        }
        return {
          kind: "committed",
          version_id: out.version_id,
          commit_sha: out.commit_sha,
          reapplies: out.reapplies,
          changed,
          aggregate_changes,
          removed_by,
        };
      },
    );
  } catch (err) {
    if (err instanceof CommitStop) return end(err.retryable ? "retry" : "failed", err.code);
    const c = codeOf(err);
    return end(c.retryable ? "retry" : "failed", c.code, c.detail);
  }
  const verdict = {
    run_id: job.input.run_id,
    slot: job.input.slot,
    manifest_key: job.input.manifest_key,
    tip: T,
    cursor,
    tree: rel.tree,
    files_sha256: rel.files_sha256,
    aggregate_changes: prepared.aggregate_changes,
    rebuild_match: prepared.aggregate_changes.length === 0,
    removed: rel.removed.slice(0, MAX_VERDICT_REMOVED),
    removed_count: rel.removed.length,
    removed_by: prepared.removed_by.entries,
    removed_by_known: prepared.removed_by.known,
  };
  const rec = await call(publisher, "record_ingest_verdict", {
    lease_id: job.lease,
    outcome: prepared.kind,
    ...(prepared.kind === "committed"
      ? { version_id: prepared.version_id, expected_epoch: job.epoch }
      : {}),
    verdict,
  });
  if (rec.status !== 200) {
    const code = errorOf(rec);
    // A moved epoch / a new hold: the committed version stays unflipped; build again later.
    return end(RECORD_RETRYABLE.has(code) ? "retry" : "failed", `record_${code}`);
  }
  return {
    ok: true,
    state: prepared.kind,
    tip: T,
    cursor: typeof rec.body.cursor === "string" ? rec.body.cursor : null,
    version_id: prepared.version_id,
    commit_sha: prepared.commit_sha,
    reapplies: prepared.reapplies,
    changed: prepared.changed,
    aggregate_changes: prepared.aggregate_changes,
    removed: rel.removed,
    removed_by_known: prepared.removed_by.known,
    rows: typeof rec.body.rows === "number" ? rec.body.rows : 0,
  };
}

/** commitVersionToShadow stopped (its reason is the job's error). */
class CommitStop extends Error {
  constructor(
    readonly code: string,
    readonly retryable: boolean,
  ) {
    super(code);
    this.name = "CommitStop";
  }
}
