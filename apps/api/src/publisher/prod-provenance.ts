/**
 * #1054 (design 57 §19.6 PR-e, D-57-31/32/37): the job-side half of the
 * prod channel's Container rule. A Container verdict may decide a PROD
 * version only when it is a verify run's (V): V ran the gate from the
 * image's code only (`gate.code: image`, confirmed by its wrapper), read no
 * outside data, and gated a candidate that A's Durable Object named by
 * content. Trust (D-57-31; wording fixed in #1058): A's word — the
 * generating run's summary, verdict fields and aggregates — is never
 * evidence here (A read outside data). V's verdict and V's rebuilt
 * aggregates are trusted as the output of the image's own code; what this
 * module proves, from DO-written records only, is that the release really
 * is V's, for A's content-named candidate. The job re-reads,
 * from the private shadow bucket (binding `RELEASES_BUCKET`):
 *
 *   V's release manifest            DO-written; `verify` marker, `gate_code` + record
 *   V's run manifest                DO-written; the same marker (from V's run record)
 *   V's gate.json customMetadata    DO-written; every `verify_*` key (half a marker = refused)
 *   A's manifest                    by the sha256 V's DO pinned at V's start
 *                                   (candidate `candidates/shadow/…` or #1044 release)
 *   A's run manifest (#1044 form)   DO-written; A's start time, lane, features
 *   the changed objects             re-hashed (sha256, size, git blob id)
 *
 * and from GitHub (read only): T's served blobs (no served file dropped; the
 * one changed theme is the request's) and T's `lineage.json` of that theme
 * (the theme does not shrink). The result is the internal proof
 * `verify_provenance` for `register_version_internal`; the DO re-checks it
 * (rules.ts `verifyProvenanceProblem`) at register, flip and repair, and the
 * job sends `aggregates_unverified: []` only together with it (D-57-32: V's
 * aggregates are the ones served).
 *
 * Its callers are the stage-4 prod publish job (prod-publish.ts, #1058) and
 * the same route's dry run (prod-publish-call.ts, #1073). Nothing here writes to R2 or
 * GitHub, and nothing imports it from the DO (the gate's drift set is unchanged).
 */

import {
  isServedRepoPath,
  SERVED_EXACT_PATHS,
  SERVED_FILE_MODE,
  servedThemeSlug,
} from "@paperpilot/core/served-paths";
import type { GitHubReader } from "./commit-client.js";
import { filesDigest, RELEASE_OBJECT_PREFIX } from "./manifest-check.js";
import { inParallel } from "./reads.js";
import { githubBlobBytes } from "./replay-verdict.js";
import {
  CONTAINER_RUN_REQUEST_PREFIX,
  GATE_IDS,
  GATE_VERDICT_SCHEMA,
  parseGateSummary,
  parseVerifyProvenance,
  VERIFY_EVENT_SKEW_MS,
  VERIFY_PROVENANCE_SCHEMA,
  VERIFY_REQUEST_MAX_MS,
  type VerifyProvenanceProof,
  verifyProvenanceProblem,
} from "./rules.js";
import {
  gitBlobId,
  type ReleaseBucket,
  SHADOW_BUILD_SLOTS,
  servedBlobsAt,
} from "./shadow-build.js";

const RUN_ID_RE = /^[A-Za-z0-9_-]{1,48}$/;
const SHA1_RE = /^[0-9a-f]{40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
/** pipeline container-env.ts PIPELINE_RELEASE_KEY_RE (pinned equal by a test). */
export const PROVENANCE_RELEASE_KEY_RE =
  /^releases\/shadow\/[0-9]{8}T[0-9]{6}Z-(v-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6})\.json$/;
/** pipeline container-env.ts PIPELINE_CANDIDATE_KEY_RE (pinned equal by a test). */
export const PROVENANCE_CANDIDATE_KEY_RE =
  /^candidates\/shadow\/[0-9]{8}T[0-9]{6}Z-c-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6}\.json$/;
/** pipeline run-verify.ts VERIFY_*_META (pinned equal by a test). */
export const PROVENANCE_MARKER_META = [
  "verify_run",
  "verify_slot",
  "verify_manifest",
  "verify_manifest_sha256",
  "verify_shadow_only",
] as const;
export const PROVENANCE_SOURCE_META = "verify_source";
/** pipeline container-env.ts PIPELINE_SHADOW_ONLY_FEATURES (pinned equal by a test). */
export const PROVENANCE_SHADOW_ONLY_FEATURES: readonly string[] = ["s2_readahead_early"];
/** pipeline run-candidate.ts CANDIDATE_FILE_NAMES (pinned equal by a test). */
export const PROVENANCE_CANDIDATE_FILES: readonly string[] = [
  "lineage.json",
  "new-papers.json",
  "code-links.json",
  "feed.xml",
];
const SHADOW_RUN_MANIFEST_SCHEMA = "pipeline-shadow-manifest-v1";
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_RUN_MANIFEST_BYTES = 64 * 1024;
/** The theme's lineage.json read back for the size check (the served-file cap of P). */
const MAX_LINEAGE_BYTES = 20 * 1024 * 1024;
const MAX_FILES = 256;

/** A refusal before anything is registered (the job ends the item with this code). */
export class ProvenanceRefusal extends Error {
  constructor(
    readonly code: string,
    readonly detail: string = "",
  ) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "ProvenanceRefusal";
  }
}

export interface ProvenanceInput {
  /** V's slot and runId, and V's release key (`/status` → `release.key`). */
  slot: string;
  run_id: string;
  manifest_key: string;
  /** The theme the request asked for (the prod queue item's `payload.slug`). */
  request_slug: string;
}

/** The exact input (any other key, a bad slot / id / key / slug = refused). */
export function parseProvenanceInput(raw: unknown): ProvenanceInput {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new ProvenanceRefusal("invalid_body");
  const r = raw as Record<string, unknown>;
  if (Object.keys(r).sort().join(",") !== "manifest_key,request_slug,run_id,slot")
    throw new ProvenanceRefusal("invalid_body");
  if (typeof r.slot !== "string" || !(SHADOW_BUILD_SLOTS as readonly string[]).includes(r.slot))
    throw new ProvenanceRefusal("bad_slot");
  if (typeof r.run_id !== "string" || !RUN_ID_RE.test(r.run_id))
    throw new ProvenanceRefusal("bad_run_id");
  if (typeof r.manifest_key !== "string" || !PROVENANCE_RELEASE_KEY_RE.test(r.manifest_key))
    throw new ProvenanceRefusal("bad_manifest_key");
  if (typeof r.request_slug !== "string" || !SLUG_RE.test(r.request_slug))
    throw new ProvenanceRefusal("bad_request_slug");
  return {
    slot: r.slot,
    run_id: r.run_id,
    manifest_key: r.manifest_key,
    request_slug: r.request_slug,
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The bytes of `key` (null = absent), refused above `cap` before or after reading. */
async function readBytes(
  bucket: ReleaseBucket,
  key: string,
  cap: number,
): Promise<{ bytes: Uint8Array; meta: Record<string, string> | undefined } | null> {
  const o = await bucket.get(key);
  if (o === null) return null;
  if (typeof o.size === "number" && o.size > cap) throw new ProvenanceRefusal("too_large", key);
  const bytes = new Uint8Array(await o.arrayBuffer());
  if (bytes.byteLength > cap) throw new ProvenanceRefusal("too_large", key);
  return { bytes, meta: o.customMetadata };
}

function parseJson(bytes: Uint8Array, code: string): Record<string, unknown> {
  let v: unknown;
  try {
    v = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new ProvenanceRefusal(code, "not JSON");
  }
  if (!isRecord(v)) throw new ProvenanceRefusal(code, "not an object");
  return v;
}

export interface FileEntry {
  sha256: string;
  size: number;
  git_blob: string;
  /** #1058: kept for the prod manifest (null when the entry has none; the job refuses that). */
  content_type: string | null;
}

/** A release's `files` (path → entry) with every path in P (null = malformed). */
function releaseFiles(m: Record<string, unknown>): Record<string, FileEntry> | null {
  if (!isRecord(m.files)) return null;
  const entries = Object.entries(m.files);
  if (entries.length === 0 || entries.length > MAX_FILES) return null;
  const out: Record<string, FileEntry> = {};
  for (const [path, e] of entries) {
    if (!isServedRepoPath(path) || !isRecord(e)) return null;
    if (typeof e.sha256 !== "string" || !SHA256_RE.test(e.sha256)) return null;
    if (typeof e.git_blob !== "string" || !SHA1_RE.test(e.git_blob)) return null;
    if (typeof e.size !== "number" || !Number.isInteger(e.size) || e.size < 0) return null;
    out[path] = {
      sha256: e.sha256,
      size: e.size,
      git_blob: e.git_blob,
      content_type: typeof e.content_type === "string" ? e.content_type : null,
    };
  }
  return out;
}

const shaMap = (files: Record<string, FileEntry>): Record<string, string> =>
  Object.fromEntries(Object.entries(files).map(([p, f]) => [p, f.sha256]));

/** The verify marker as the pipeline DO writes it (run-verify.ts VerifyMarker). */
interface Marker {
  run: string;
  slot: string;
  manifest_key: string;
  manifest_sha256: string;
  tree?: string;
  files_sha256: string;
  features: Record<string, string>;
  shadow_only: string[];
  int8_kernel?: string;
  source?: "candidate";
}

const MARKER_KEYS = new Set([
  "run",
  "slot",
  "manifest_key",
  "manifest_sha256",
  "tree",
  "files_sha256",
  "features",
  "shadow_only",
  "int8_kernel",
  "source",
]);

function parseMarker(raw: unknown): Marker | null {
  if (!isRecord(raw)) return null;
  for (const k of Object.keys(raw)) if (!MARKER_KEYS.has(k)) return null;
  const candidate = raw.source === "candidate";
  if (Object.hasOwn(raw, "source") && !candidate) return null;
  if (typeof raw.run !== "string" || !RUN_ID_RE.test(raw.run)) return null;
  if (typeof raw.slot !== "string" || !(SHADOW_BUILD_SLOTS as readonly string[]).includes(raw.slot))
    return null;
  const keyRe = candidate ? PROVENANCE_CANDIDATE_KEY_RE : PROVENANCE_RELEASE_KEY_RE;
  if (typeof raw.manifest_key !== "string" || !keyRe.test(raw.manifest_key)) return null;
  if (typeof raw.manifest_sha256 !== "string" || !SHA256_RE.test(raw.manifest_sha256)) return null;
  if (typeof raw.files_sha256 !== "string" || !SHA256_RE.test(raw.files_sha256)) return null;
  // A #1044 source has A's verdict tree; a candidate has none.
  if (
    candidate ? Object.hasOwn(raw, "tree") : typeof raw.tree !== "string" || !SHA1_RE.test(raw.tree)
  )
    return null;
  if (!isRecord(raw.features)) return null;
  for (const v of Object.values(raw.features)) if (typeof v !== "string") return null;
  if (!Array.isArray(raw.shadow_only) || raw.shadow_only.some((x) => typeof x !== "string"))
    return null;
  if (Object.hasOwn(raw, "int8_kernel") && typeof raw.int8_kernel !== "string") return null;
  return raw as unknown as Marker;
}

/** Marker equality, key order aside (both copies are written by V's DO from one record). */
function sameJson(a: unknown, b: unknown): boolean {
  const norm = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(norm)
      : isRecord(v)
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, norm(v[k])]),
          )
        : v;
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
}

/** Shadow-only features A ran with a value other than `off` (stored form: strings). */
function shadowOnlyOn(features: unknown): string[] {
  if (!isRecord(features)) return [];
  return PROVENANCE_SHADOW_ONLY_FEATURES.filter(
    (k) => Object.hasOwn(features, k) && features[k] !== "off",
  ).sort();
}

function isoMs(v: unknown, code: string): number {
  const ms = typeof v === "string" ? Date.parse(v) : Number.NaN;
  if (!Number.isFinite(ms)) throw new ProvenanceRefusal(code);
  return ms;
}

function lineageSize(bytes: Uint8Array): { nodes: number; edges: number } {
  const j = parseJson(bytes, "verify_theme_unreadable");
  if (!Array.isArray(j.nodes) || !Array.isArray(j.edges))
    throw new ProvenanceRefusal("verify_theme_unreadable", "nodes/edges");
  return { nodes: j.nodes.length, edges: j.edges.length };
}

/** What A contributed, read back by the pin. */
interface Source {
  form: "candidate" | "release";
  lane: string;
  started_at: number;
  /** When A's DO wrote A's manifest (the end of A's run, ms). */
  written_at: number;
  event_time: string;
  slug: string | null;
  int8_kernel: unknown;
  features: unknown;
  /** Theme files A named (path → sha256) and, for a release, A's aggregates. */
  themeFiles: Record<string, string>;
  aggregates: Record<string, string> | null;
}

async function readCandidateSource(
  bucket: ReleaseBucket,
  marker: Marker,
  baseTip: string,
): Promise<Source> {
  const got = await readBytes(bucket, marker.manifest_key, MAX_MANIFEST_BYTES);
  if (got === null) throw new ProvenanceRefusal("verify_source_missing");
  if ((await sha256Hex(got.bytes)) !== marker.manifest_sha256)
    throw new ProvenanceRefusal("verify_source_changed");
  const c = parseJson(got.bytes, "verify_source_invalid");
  const bad = (why: string): never => {
    throw new ProvenanceRefusal("verify_source_invalid", why);
  };
  if (c.schema !== "paperpilot-candidate-v1" || c.kind !== "ungated_candidate" || c.gated !== false)
    bad("schema");
  if (c.channel !== "shadow") bad("channel");
  if (c.run !== marker.run || c.slot !== marker.slot) bad("not the marker's run");
  if (c.base_tip !== baseTip) bad("base_tip");
  if (!Array.isArray(c.removed) || c.removed.length !== 0) bad("removed");
  if (typeof c.slug !== "string" || !SLUG_RE.test(c.slug)) bad("slug");
  if (typeof c.lane !== "string") bad("lane");
  if (typeof c.started_at !== "number" || !Number.isInteger(c.started_at)) bad("started_at");
  if (typeof c.event_time !== "string") bad("event_time");
  if (!isRecord(c.files)) bad("files");
  const files: Record<string, string> = {};
  const slug = c.slug as string;
  let lineage = false;
  for (const [path, e] of Object.entries(c.files as Record<string, unknown>)) {
    const name = path.slice(`data/published/themes/${slug}/`.length);
    if (
      !path.startsWith(`data/published/themes/${slug}/`) ||
      !PROVENANCE_CANDIDATE_FILES.includes(name) ||
      !isServedRepoPath(path)
    )
      bad(`path ${path.slice(0, 200)}`);
    if (!isRecord(e) || typeof e.sha256 !== "string" || !SHA256_RE.test(e.sha256)) bad("entry");
    files[path] = (e as { sha256: string }).sha256;
    if (name === "lineage.json") lineage = true;
  }
  if (!lineage) bad("no lineage.json");
  const digest = await filesDigest(files);
  if (digest !== c.files_sha256 || digest !== marker.files_sha256)
    throw new ProvenanceRefusal("verify_source_changed", "files_sha256");
  return {
    form: "candidate",
    lane: c.lane as string,
    started_at: c.started_at as number,
    written_at: isoMs(c.created_at, "verify_source_invalid"),
    event_time: c.event_time as string,
    slug,
    int8_kernel: c.int8_kernel,
    features: c.features,
    themeFiles: files,
    aggregates: null,
  };
}

async function readReleaseSource(
  bucket: ReleaseBucket,
  marker: Marker,
  baseTip: string,
): Promise<Source> {
  const got = await readBytes(bucket, marker.manifest_key, MAX_MANIFEST_BYTES);
  if (got === null) throw new ProvenanceRefusal("verify_source_missing");
  if ((await sha256Hex(got.bytes)) !== marker.manifest_sha256)
    throw new ProvenanceRefusal("verify_source_changed");
  const m = parseJson(got.bytes, "verify_source_invalid");
  const bad = (why: string): never => {
    throw new ProvenanceRefusal("verify_source_invalid", why);
  };
  const ref = `${CONTAINER_RUN_REQUEST_PREFIX}${marker.run}`;
  if (m.schema !== "paperpilot-release-v1" || m.channel !== "shadow" || m.kind !== "publish")
    bad("schema");
  if (Object.hasOwn(m, "replay") || Object.hasOwn(m, "verify")) bad("not a theme build");
  if (m.request_id !== ref || m.queue_item_id !== ref) bad("not the marker's run");
  if (m.base_tip !== baseTip) bad("base_tip");
  if (!Array.isArray(m.removed) || m.removed.length !== 0) bad("removed");
  const files = releaseFiles(m);
  if (files === null) bad("files");
  if ((await filesDigest(shaMap(files!))) !== marker.files_sha256)
    throw new ProvenanceRefusal("verify_source_changed", "files_sha256");
  const ai = m.as_of_inputs;
  if (!isRecord(ai) || typeof ai.event_time !== "string") bad("event_time");
  // A's start, lane and features: A's DO-written run manifest.
  const runKey = `shadow/${marker.slot}/${marker.run}/manifest.json`;
  const rmGot = await readBytes(bucket, runKey, MAX_RUN_MANIFEST_BYTES);
  if (rmGot === null) throw new ProvenanceRefusal("verify_source_missing", "run manifest");
  const rm = parseJson(rmGot.bytes, "verify_source_invalid");
  if (
    rm.schema !== SHADOW_RUN_MANIFEST_SCHEMA ||
    rm.slot !== marker.slot ||
    rm.runId !== marker.run
  )
    bad("run manifest");
  if (Object.hasOwn(rm, "verify") || Object.hasOwn(rm, "candidate")) bad("run manifest form");
  if (typeof rm.lane !== "string") bad("lane");
  if (typeof rm.startedAt !== "number" || !Number.isInteger(rm.startedAt)) bad("startedAt");
  const themeFiles: Record<string, string> = {};
  const aggregates: Record<string, string> = {};
  for (const [path, f] of Object.entries(files!)) {
    if ((SERVED_EXACT_PATHS as readonly string[]).includes(path)) aggregates[path] = f.sha256;
    else themeFiles[path] = f.sha256;
  }
  return {
    form: "release",
    lane: rm.lane as string,
    started_at: rm.startedAt as number,
    written_at: isoMs(m.created_at, "verify_source_invalid"),
    event_time: (ai as { event_time: string }).event_time,
    slug: null,
    int8_kernel: m.int8_kernel,
    features: rm.features,
    themeFiles,
    aggregates,
  };
}

export interface ProvenanceResult {
  provenance: VerifyProvenanceProof;
  /** D-57-32: V's aggregates are the ones served, counted verified with the proof. */
  aggregates_unverified: [];
  /** V's verdict, reduced for `register_version` (like shadow-build's). */
  gate: {
    schema: string;
    mode: "publish";
    verdict: "pass";
    tip: string;
    tree: string;
    files_sha256: string;
    gates: Array<{ id: string; status: string }>;
  };
  themes: [string];
  base_tip: string;
  /**
   * #1058: V's release as read and checked here (the bytes whose sha256 the
   * proof names): the prod job builds its prod manifest and commit from
   * exactly these, never from a second read.
   */
  release: {
    manifest: Record<string, unknown>;
    files: Record<string, FileEntry>;
  };
}

/**
 * Builds the `verify_provenance` proof for V's release (refuses with a short
 * code on the first problem; nothing is written anywhere).
 */
export async function proveVerifyProvenance(
  deps: { bucket: ReleaseBucket; github: GitHubReader; now: () => number },
  rawInput: unknown,
): Promise<ProvenanceResult> {
  const input = parseProvenanceInput(rawInput);
  const { bucket } = deps;
  // ---- V's release manifest (DO-written) and the sha256 of the bytes read.
  const vGot = await readBytes(bucket, input.manifest_key, MAX_MANIFEST_BYTES);
  if (vGot === null) throw new ProvenanceRefusal("manifest_missing");
  const vSha = await sha256Hex(vGot.bytes);
  const m = parseJson(vGot.bytes, "manifest_invalid");
  const bad = (why: string): never => {
    throw new ProvenanceRefusal("manifest_invalid", why);
  };
  const runRef = `${CONTAINER_RUN_REQUEST_PREFIX}${input.run_id}`;
  if (m.schema !== "paperpilot-release-v1" || m.channel !== "shadow") bad("schema");
  if (m.version_id !== PROVENANCE_RELEASE_KEY_RE.exec(input.manifest_key)![1]) bad("version_id");
  if (m.kind !== "publish") bad("kind");
  if (Object.hasOwn(m, "replay")) throw new ProvenanceRefusal("replay_release");
  if (m.queue_item_id !== runRef || m.request_id !== runRef) bad("not this run's release");
  if (typeof m.base_tip !== "string" || !SHA1_RE.test(m.base_tip)) bad("base_tip");
  if (m.data_commit !== m.base_tip || m.publisher_commit !== null) bad("commits");
  const baseTip = m.base_tip as string;
  // The confirmed image form (#1027): both keys, the record a hex digest.
  if (
    m.gate_code !== "image" ||
    typeof m.gate_code_record !== "string" ||
    !SHA256_RE.test(m.gate_code_record)
  )
    throw new ProvenanceRefusal("verify_not_image");
  if (!Object.hasOwn(m, "verify")) throw new ProvenanceRefusal("verify_marker_missing");
  const rawMarker = isRecord(m.verify) ? { ...m.verify } : null;
  const am = rawMarker?.aggregates_match;
  if (rawMarker === null || (am !== null && typeof am !== "boolean"))
    throw new ProvenanceRefusal("verify_marker_invalid");
  delete rawMarker.aggregates_match;
  const marker = parseMarker(rawMarker);
  if (marker === null) throw new ProvenanceRefusal("verify_marker_invalid");
  if (marker.run === input.run_id) throw new ProvenanceRefusal("verify_marker_invalid", "self");
  if (!Array.isArray(m.removed)) bad("removed");
  const removed = (m.removed as unknown[]).length;
  const files = releaseFiles(m);
  if (files === null) bad("files");
  for (const agg of SERVED_EXACT_PATHS) if (!Object.hasOwn(files!, agg)) bad(`files lacks ${agg}`);
  const ai = m.as_of_inputs;
  if (!isRecord(ai) || typeof ai.event_time !== "string") bad("as_of_inputs.event_time");
  const eventTime = (ai as { event_time: string }).event_time;
  const verdictAt = isoMs(m.created_at, "manifest_invalid");

  // ---- V's run manifest: the same marker (V's DO wrote both from V's record).
  const runKey = `shadow/${input.slot}/${input.run_id}/manifest.json`;
  const rmGot = await readBytes(bucket, runKey, MAX_RUN_MANIFEST_BYTES);
  if (rmGot === null) throw new ProvenanceRefusal("verify_run_manifest_missing");
  const rm = parseJson(rmGot.bytes, "verify_run_manifest_invalid");
  if (
    rm.schema !== SHADOW_RUN_MANIFEST_SCHEMA ||
    rm.slot !== input.slot ||
    rm.runId !== input.run_id
  )
    throw new ProvenanceRefusal("verify_run_manifest_invalid");
  if (rm.gate_code_requested !== "image") throw new ProvenanceRefusal("verify_not_image", "run");
  if (!sameJson(rm.verify, rawMarker)) throw new ProvenanceRefusal("verify_marker_mismatch", "run");

  // ---- V's gate.json: every marker key on its metadata (half a marker = refused).
  const vObj = await bucket.get(`shadow/${input.slot}/${input.run_id}/gate.json`);
  if (vObj === null) throw new ProvenanceRefusal("verdict_missing");
  const meta = vObj.customMetadata ?? {};
  if (Object.hasOwn(meta, "replay_promoted") || Object.hasOwn(meta, "replay_promoted_tree"))
    throw new ProvenanceRefusal("replay_release", "gate.json");
  const want: Record<string, string> = {
    verify_run: marker.run,
    verify_slot: marker.slot,
    verify_manifest: marker.manifest_key,
    verify_manifest_sha256: marker.manifest_sha256,
    verify_shadow_only: JSON.stringify(marker.shadow_only),
  };
  for (const k of PROVENANCE_MARKER_META)
    if (meta[k] !== want[k]) throw new ProvenanceRefusal("verify_marker_half", k);
  if ((meta[PROVENANCE_SOURCE_META] === "candidate") !== (marker.source === "candidate"))
    throw new ProvenanceRefusal("verify_marker_half", PROVENANCE_SOURCE_META);
  const vText = await vObj.text();
  if (new TextEncoder().encode(vText).byteLength > 512 * 1024)
    throw new ProvenanceRefusal("too_large", "gate.json");
  let verdict: unknown;
  try {
    verdict = JSON.parse(vText);
  } catch {
    throw new ProvenanceRefusal("verdict_invalid", "not JSON");
  }
  const parsed = parseGateSummary(verdict);
  if (parsed === null || parsed.mode !== "publish") throw new ProvenanceRefusal("verdict_invalid");
  if (!parsed.passed || parsed.tree === null || typeof parsed.files_sha256 !== "string")
    throw new ProvenanceRefusal("verdict_not_passed");
  if (parsed.tip !== baseTip) throw new ProvenanceRefusal("verdict_tip_mismatch");
  const vDigest = await filesDigest(shaMap(files!));
  if (vDigest !== parsed.files_sha256) throw new ProvenanceRefusal("verdict_files_mismatch");
  await inParallel([...new Set(Object.values(files!).map((f) => f.sha256))].sort(), async (sha) => {
    if ((await bucket.head(`${RELEASE_OBJECT_PREFIX}${sha}`)) === null)
      throw new ProvenanceRefusal("object_missing", sha);
  });

  // ---- A, re-read by the sha256 V's DO pinned at V's start.
  const source =
    marker.source === "candidate"
      ? await readCandidateSource(bucket, marker, baseTip)
      : await readReleaseSource(bucket, marker, baseTip);
  // A's theme files are V's, byte for byte (V gated exactly those).
  for (const [path, sha] of Object.entries(source.themeFiles))
    if (files![path]?.sha256 !== sha)
      throw new ProvenanceRefusal("verify_candidate_mismatch", path);
  let aggregatesMatch: boolean | null = null;
  if (source.aggregates !== null) {
    // A #1044 release: V's theme files are A's too, and the DO's comparison is re-done here.
    for (const path of Object.keys(files!))
      if (
        !(SERVED_EXACT_PATHS as readonly string[]).includes(path) &&
        source.themeFiles[path] !== files![path]!.sha256
      )
        throw new ProvenanceRefusal("verify_candidate_mismatch", path);
    aggregatesMatch = SERVED_EXACT_PATHS.every((p) => source.aggregates![p] === files![p]!.sha256);
  }
  if (aggregatesMatch !== am) throw new ProvenanceRefusal("verify_marker_mismatch", "aggregates");
  if (source.event_time !== eventTime) throw new ProvenanceRefusal("verify_event_time_mismatch");
  const ev = isoMs(eventTime, "manifest_invalid");
  if (
    ev < source.started_at - VERIFY_EVENT_SKEW_MS ||
    ev > source.written_at + VERIFY_EVENT_SKEW_MS
  )
    throw new ProvenanceRefusal("verify_event_time_out_of_range");
  // The shadow-only features: from A's DO-written record AND the marker.
  const shadowOnly = [...new Set([...marker.shadow_only, ...shadowOnlyOn(source.features)])].sort();
  // A's kernel class from A's DO-written manifest (V computes no embeddings).
  const kernel = source.int8_kernel;

  // ---- T (GitHub, read only): no served file dropped; one changed theme.
  const atT = await servedBlobsAt(deps.github, baseTip);
  let dropped = 0;
  for (const path of atT.keys()) if (!Object.hasOwn(files!, path)) dropped += 1;
  // #1058 (#1055 review low): the mode counts too, as in shadow-build's
  // `changedFiles` (the commit writes every file 100644): a served file whose
  // blob is equal but whose mode at T is not is a change of its theme.
  const changed = Object.keys(files!)
    .filter((p) => !(SERVED_EXACT_PATHS as readonly string[]).includes(p))
    .filter((p) => {
      const t = atT.get(p);
      return t === undefined || t.sha !== files![p]!.git_blob || t.mode !== SERVED_FILE_MODE;
    })
    .sort();
  const slugs = new Set(changed.map((p) => servedThemeSlug(p)));
  if (changed.length === 0) throw new ProvenanceRefusal("verify_no_change");
  if (slugs.size !== 1 || slugs.has(null))
    throw new ProvenanceRefusal("verify_theme_mismatch", [...slugs].join(","));
  const slug = [...slugs][0] as string;
  if (source.slug !== null && source.slug !== slug)
    throw new ProvenanceRefusal("verify_theme_mismatch", "candidate");
  // A candidate names every file V changed (V gated nothing else).
  if (source.form === "candidate")
    for (const path of changed)
      if (!Object.hasOwn(source.themeFiles, path))
        throw new ProvenanceRefusal("verify_candidate_mismatch", path);
  if (slug !== input.request_slug) throw new ProvenanceRefusal("verify_theme_not_requested", slug);
  // Every changed object is what its name says (sha256, size, git blob id).
  const bytesOf = new Map<string, Uint8Array>();
  await inParallel(changed, async (path) => {
    const f = files![path]!;
    const got = await readBytes(bucket, `${RELEASE_OBJECT_PREFIX}${f.sha256}`, MAX_LINEAGE_BYTES);
    if (got === null) throw new ProvenanceRefusal("object_missing", f.sha256);
    if (
      got.bytes.byteLength !== f.size ||
      (await sha256Hex(got.bytes)) !== f.sha256 ||
      (await gitBlobId(got.bytes)) !== f.git_blob
    )
      throw new ProvenanceRefusal("object_corrupt", path);
    bytesOf.set(path, got.bytes);
  });
  // The theme does not shrink against T (nodes and edges of its lineage.json).
  const lineagePath = `data/published/themes/${slug}/lineage.json`;
  const lf = files![lineagePath];
  if (lf === undefined) throw new ProvenanceRefusal("verify_theme_unreadable", "no lineage.json");
  let afterBytes = bytesOf.get(lineagePath);
  if (afterBytes === undefined) {
    const got = await readBytes(bucket, `${RELEASE_OBJECT_PREFIX}${lf.sha256}`, MAX_LINEAGE_BYTES);
    if (got === null) throw new ProvenanceRefusal("object_missing", lf.sha256);
    if ((await sha256Hex(got.bytes)) !== lf.sha256)
      throw new ProvenanceRefusal("object_corrupt", lineagePath);
    afterBytes = got.bytes;
  }
  const after = lineageSize(afterBytes);
  const tBlob = atT.get(lineagePath);
  const before =
    tBlob === undefined ? null : lineageSize(await githubBlobBytes(deps.github, tBlob.sha));

  const raw = {
    schema: VERIFY_PROVENANCE_SCHEMA,
    verify: {
      run: input.run_id,
      slot: input.slot,
      manifest_key: input.manifest_key,
      manifest_sha256: vSha,
      gate_code_record: m.gate_code_record as string,
    },
    source: {
      form: source.form,
      run: marker.run,
      slot: marker.slot,
      manifest_key: marker.manifest_key,
      manifest_sha256: marker.manifest_sha256,
      lane: source.lane,
      started_at: source.started_at,
      slug,
    },
    base_tip: baseTip,
    files_sha256: vDigest,
    event_time: eventTime,
    verdict_at: verdictAt,
    shadow_only: shadowOnly,
    aggregates_match: aggregatesMatch,
    removed,
    dropped,
    int8_kernel: typeof kernel === "string" ? kernel : "unrecorded",
    theme_size: { before, after },
  };
  const provenance = parseVerifyProvenance(raw);
  if (provenance === null) throw new ProvenanceRefusal("verify_provenance_invalid");
  const gate = {
    schema: GATE_VERDICT_SCHEMA,
    mode: "publish" as const,
    verdict: "pass" as const,
    tip: baseTip,
    tree: parsed.tree,
    files_sha256: vDigest,
    gates: GATE_IDS.map((id) => ({ id, status: "passed" })),
  };
  // The DO's own rule, run early with the request's slug and the clock: a
  // refusal here writes nothing; the DO re-checks the same at register.
  const problem = verifyProvenanceProblem(
    provenance,
    { base_tip: baseTip, themes: [slug], gate: parseGateSummary(gate) },
    {
      now: deps.now(),
      requestSlug: input.request_slug,
      requestStartedAt: null,
      requestFailed: false,
    },
  );
  if (problem !== null) throw new ProvenanceRefusal(problem);
  if (deps.now() - provenance.source.started_at > VERIFY_REQUEST_MAX_MS)
    throw new ProvenanceRefusal("verify_request_expired");
  return {
    provenance,
    aggregates_unverified: [],
    gate,
    themes: [slug],
    base_tip: baseTip,
    release: { manifest: m, files: files! },
  };
}
