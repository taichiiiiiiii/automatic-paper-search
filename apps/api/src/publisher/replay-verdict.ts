/**
 * design 57 §5.6 (#992, stage 3 acceptance A1): the replay-verdict job.
 *
 * A pipeline run of the Container gate's REPLAY form (`gate.mode: "replay"`)
 * gated GitHub's promote commit P again: candidate = the theme files P^..P
 * added or changed (P's bytes), publish form on T = P^, event time = P's
 * quality-table `as_of`. It left `shadow/<slot>/<runId>/gate.json` and, for
 * a passing verdict, a release (kind `publish`, base_tip = T) in the private
 * shadow bucket. One operator call (`POST /api/publisher-jobs/replay-verdict`)
 * compares that run with P on GitHub and records ONE row per P in the
 * Publisher DO (`record_replay`, internal):
 *
 *   re-read the run                gate.json (publish form, tip = T) and, on
 *                                  `pass`, the release (manifest ↔ verdict ↔
 *                                  objects, the theme-build shadow's checks)
 *   App token, `contents: read`    (revoked afterwards)
 *     P reachable from develop     compare(P...develop) ahead | identical
 *     P^ = T                       P has exactly one parent, and it is T
 *     P is a theme promote         T → P changes only served theme files
 *                                  (added / modified, 100644) and the three
 *                                  aggregates; nothing else in the tree
 *     the bytes                    every served path: the release's git blob
 *                                  = P's; `_quality.json` differing only in
 *                                  `generated_at` = masked (#970)
 *     the tier                     each changed theme's `publication_tier` in
 *                                  P's quality table = in the replay's
 *     as_of                        the verdict's = P's quality table's
 *   record_replay                  `replay:<P>`; counts and streaks (A1)
 *
 * D-57-24 ★a: nothing is committed (no cf/shadow commit, no queue item, no
 * version, no cursor move): the job only measures. A refusal records nothing;
 * a second replay of the same P answers `already_applied`.
 *
 * Trust (D-57-17): the verdict comes from the Container; here it decides
 * nothing but a counter. The bytes are compared with GitHub's own blobs.
 */

import {
  isServedRepoPath,
  SERVED_EXACT_PATHS,
  SERVED_FILE_MODE,
  servedThemeSlug,
} from "@paperpilot/core/served-paths";
import type { PublisherBackend } from "../durable/publisher-object.js";
import { AppConfigError, type PublisherAppConfig, withPublisherJobToken } from "./app-config.js";
import { GitHubReader } from "./commit-client.js";
import { type FetchLike, GitHubApiError, TokenScopeError } from "./github-app.js";
import { RELEASE_OBJECT_PREFIX } from "./manifest-check.js";
import { MAX_REPLAY_PATHS } from "./replay-state.js";
import { GATE_IDS, parseGateSummary } from "./rules.js";
import {
  gitBlobId,
  hasVerifyMarker,
  loadShadowRunRelease,
  type ReleaseBucket,
  type ReleaseFile,
  replayMarkerOf,
  SHADOW_BUILD_SLOTS,
  ShadowBuildRefusal,
  servedBlobsAt,
  tipOnDevelop,
} from "./shadow-build.js";

const RUN_ID_RE = /^[A-Za-z0-9_-]{1,48}$/;
const SHA1_RE = /^[0-9a-f]{40}$/;
const SHADOW_MANIFEST_KEY_RE =
  /^releases\/shadow\/[0-9]{8}T[0-9]{6}Z-(v-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6})\.json$/;
const MAX_VERDICT_BYTES = 512 * 1024;
/** A served file is at most 20 MiB (served-paths); the blob API answers base64. */
const MAX_BLOB_BYTES = 20 * 1024 * 1024;
export const REPLAY_QUALITY_PATH = "data/published/themes/_quality.json";
export const REPLAY_TABLE_PATH = "data/published/lineage-quality-v1.json";
const MASK = '"generated_at":"<masked>"';
const GENERATED_AT_RE = /"generated_at"\s*:\s*"[^"\\]*"/;

// ------------------------------------------------------------ the request

export interface ReplayInput {
  slot: string;
  run_id: string;
  /** GitHub's promote commit P the run replayed. */
  promoted: string;
  /** The run's release (`/status` → `release.key`); absent when the verdict is not `pass`. */
  manifest_key: string | null;
}

export function parseReplayInput(raw: unknown): ReplayInput {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new ShadowBuildRefusal("invalid_body");
  const r = raw as Record<string, unknown>;
  const keys = Object.keys(r).sort().join(",");
  if (keys !== "promoted,run_id,slot" && keys !== "manifest_key,promoted,run_id,slot")
    throw new ShadowBuildRefusal("invalid_body");
  if (typeof r.slot !== "string" || !(SHADOW_BUILD_SLOTS as readonly string[]).includes(r.slot))
    throw new ShadowBuildRefusal("bad_slot");
  if (typeof r.run_id !== "string" || !RUN_ID_RE.test(r.run_id))
    throw new ShadowBuildRefusal("bad_run_id");
  if (typeof r.promoted !== "string" || !SHA1_RE.test(r.promoted))
    throw new ShadowBuildRefusal("bad_promoted");
  if (
    r.manifest_key !== undefined &&
    (typeof r.manifest_key !== "string" || !SHADOW_MANIFEST_KEY_RE.test(r.manifest_key))
  )
    throw new ShadowBuildRefusal("bad_manifest_key");
  return {
    slot: r.slot,
    run_id: r.run_id,
    promoted: r.promoted,
    manifest_key: (r.manifest_key as string | undefined) ?? null,
  };
}

// ------------------------------------------------------------ the run

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export interface ReplayRun {
  /** T: the verdict's tip (= its base, the publish form on T). */
  tip: string;
  verdict: "pass" | "fail";
  first_failed: string | null;
  tree: string | null;
  as_of: string | null;
  /** A passing verdict's release files (null on `fail`). */
  files: Record<string, ReleaseFile> | null;
  /** #992: P's tree as the run's start body named it (checked against GitHub's P). */
  promoted_tree: string;
}

/**
 * Reads the replay run: its verdict (publish form; `pass` with G1..G10 all
 * passed, or `fail` with a named first failure), and for `pass` the release
 * through the theme-build shadow's own checks (`loadShadowRunRelease`: the
 * manifest for THIS run, the verdict's tip / files digest, every object).
 */
export async function loadReplayRun(bucket: ReleaseBucket, input: ReplayInput): Promise<ReplayRun> {
  const o = await bucket.get(`shadow/${input.slot}/${input.run_id}/gate.json`);
  if (o === null) throw new ShadowBuildRefusal("verdict_missing");
  // #1044: a verify run's gate.json (any part of its marker) is never a replay.
  if (hasVerifyMarker(o.customMetadata))
    throw new ShadowBuildRefusal("verify_release", "gate.json");
  // #997: the size first, so an oversized object is never read into memory.
  if (typeof o.size === "number" && o.size > MAX_VERDICT_BYTES)
    throw new ShadowBuildRefusal("too_large");
  const text = await o.text();
  if (new TextEncoder().encode(text).byteLength > MAX_VERDICT_BYTES)
    throw new ShadowBuildRefusal("too_large");
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new ShadowBuildRefusal("verdict_invalid", "not JSON");
  }
  const parsed = parseGateSummary(v);
  if (parsed === null || !isRecord(v))
    throw new ShadowBuildRefusal("verdict_invalid", "not a gate verdict");
  if (parsed.mode !== "publish") throw new ShadowBuildRefusal("not_a_replay", "mode");
  // #992: only a run STARTED as a replay of THIS P is its replay (the pair is the pipeline
  // DO's, on the object's metadata; a theme-build run or a replay of P' has none / another).
  const marker = replayMarkerOf(o.customMetadata);
  if (marker === null || marker.promoted !== input.promoted || marker.promoted_tree === null)
    throw new ShadowBuildRefusal("not_a_replay", "marker");
  const pair = { promoted: input.promoted, promoted_tree: marker.promoted_tree };
  // The publish form on T: base = tip.
  if (v.base !== parsed.tip) throw new ShadowBuildRefusal("verdict_invalid", "base is not tip");
  const asOf = typeof v.as_of === "string" ? v.as_of : null;
  if (v.verdict === "fail") {
    if (input.manifest_key !== null) throw new ShadowBuildRefusal("release_without_pass");
    const failures = Array.isArray(v.failures) ? v.failures : [];
    const first = isRecord(failures[0]) ? failures[0].gate : undefined;
    if (typeof first !== "string" || !(first === "input" || GATE_IDS.includes(first as never)))
      throw new ShadowBuildRefusal("verdict_invalid", "a failing verdict names no gate");
    return {
      tip: parsed.tip,
      verdict: "fail",
      first_failed: first,
      tree: null,
      as_of: asOf,
      files: null,
      promoted_tree: pair.promoted_tree,
    };
  }
  if (!parsed.passed) throw new ShadowBuildRefusal("verdict_invalid", "pass without G1..G10");
  if (v.changed !== true) throw new ShadowBuildRefusal("verdict_unchanged");
  if (input.manifest_key === null) throw new ShadowBuildRefusal("manifest_key_required");
  const release = await loadShadowRunRelease(
    bucket,
    { slot: input.slot, run_id: input.run_id, manifest_key: input.manifest_key },
    pair,
  );
  if (release.base_tip !== parsed.tip) throw new ShadowBuildRefusal("verdict_tip_mismatch");
  return {
    tip: parsed.tip,
    verdict: "pass",
    first_failed: null,
    tree: parsed.tree,
    as_of: asOf,
    files: release.files,
    promoted_tree: pair.promoted_tree,
  };
}

// ------------------------------------------------------------ GitHub reads

interface Item {
  path: string;
  mode: string;
  type: string;
  sha: string;
}

async function items(client: GitHubReader, sha: string, recursive = false): Promise<Item[]> {
  const { body } = await client.get(`/git/trees/${sha}${recursive ? "?recursive=1" : ""}`);
  const b = body as { tree?: unknown; truncated?: unknown };
  if (b.truncated === true) throw new ShadowBuildRefusal("tree_truncated", sha);
  if (!Array.isArray(b.tree)) throw new GitHubApiError("unexpected tree response", 0, false);
  return (b.tree as Item[]).filter(
    (i) =>
      typeof i.path === "string" &&
      typeof i.mode === "string" &&
      typeof i.type === "string" &&
      typeof i.sha === "string" &&
      SHA1_RE.test(i.sha),
  );
}

const byName = (xs: readonly Item[]) => new Map(xs.map((i) => [i.path, i]));

/**
 * Every entry of `a` and `b` is the same, except those in `except`. A
 * differing entry outside it is a change outside the theme promote's paths.
 */
function sameExcept(a: Item[], b: Item[], except: readonly string[], where: string): void {
  const ma = byName(a);
  const mb = byName(b);
  for (const name of new Set([...ma.keys(), ...mb.keys()])) {
    if (except.includes(name)) continue;
    const x = ma.get(name);
    const y = mb.get(name);
    if (x?.sha !== y?.sha || x?.mode !== y?.mode)
      throw new ShadowBuildRefusal("not_a_promote", `${where}${name}`.slice(0, 200));
  }
}

const entry = (xs: Item[], name: string, type: string) =>
  xs.find((i) => i.path === name && i.type === type) ?? null;

/**
 * T → P is a theme promote: the trees are equal outside `data/published`;
 * in it only `lineage-quality-v1.json` and `themes/` may differ, and in
 * `themes/` only served theme files (added or modified, 100644) and the two
 * theme aggregates. Returns the changed theme slugs (sorted). A deletion, a
 * mode change, or any other path is `not_a_promote` (what the Container's
 * replay refuses too, and what promote's data-only table never publishes).
 */
export async function promoteSlugs(
  client: GitHubReader,
  tip: { tree: string },
  promoted: { tree: string },
): Promise<string[]> {
  const [rt, rp] = [await items(client, tip.tree), await items(client, promoted.tree)];
  sameExcept(rt, rp, ["data"], "");
  const [dt, dp] = [entry(rt, "data", "tree"), entry(rp, "data", "tree")];
  if (dt === null || dp === null) throw new ShadowBuildRefusal("not_a_promote", "data");
  const [dti, dpi] = [await items(client, dt.sha), await items(client, dp.sha)];
  sameExcept(dti, dpi, ["published"], "data/");
  const [pt, pp] = [entry(dti, "published", "tree"), entry(dpi, "published", "tree")];
  if (pt === null || pp === null) throw new ShadowBuildRefusal("not_a_promote", "data/published");
  const [pti, ppi] = [await items(client, pt.sha), await items(client, pp.sha)];
  sameExcept(pti, ppi, ["themes", "lineage-quality-v1.json"], "data/published/");
  const lq = byName(ppi).get("lineage-quality-v1.json");
  if (lq !== undefined && (lq.type !== "blob" || lq.mode !== SERVED_FILE_MODE))
    throw new ShadowBuildRefusal("not_a_promote", REPLAY_TABLE_PATH);
  const [tt, tp] = [entry(pti, "themes", "tree"), entry(ppi, "themes", "tree")];
  if (tp === null) throw new ShadowBuildRefusal("not_a_promote", "data/published/themes");
  const before = byName(tt === null ? [] : await items(client, tt.sha, true));
  const after = byName(await items(client, tp.sha, true));
  const slugs = new Set<string>();
  for (const [path, x] of before) {
    if (x.type === "blob" && after.get(path)?.type !== "blob")
      throw new ShadowBuildRefusal("not_a_promote", `deletes data/published/themes/${path}`);
  }
  for (const [path, y] of after) {
    if (y.type === "tree") continue;
    const x = before.get(path);
    if (x !== undefined && x.sha === y.sha && x.mode === y.mode) continue;
    // The OLD entry too: a 100755 → 100644 (or tree → blob) change is not a promote.
    if (x !== undefined && (x.type !== "blob" || x.mode !== SERVED_FILE_MODE))
      throw new ShadowBuildRefusal(
        "not_a_promote",
        `mode of data/published/themes/${path}`.slice(0, 200),
      );
    const full = `data/published/themes/${path}`;
    if (y.type !== "blob" || y.mode !== SERVED_FILE_MODE || !isServedRepoPath(full))
      throw new ShadowBuildRefusal("not_a_promote", full.slice(0, 200));
    if (SERVED_EXACT_PATHS.includes(full)) continue;
    const slug = servedThemeSlug(full);
    if (slug === null) throw new ShadowBuildRefusal("not_a_promote", full.slice(0, 200));
    slugs.add(slug);
  }
  if (slugs.size === 0) throw new ShadowBuildRefusal("not_a_promote", "no theme file changed");
  if (slugs.size > MAX_REPLAY_PATHS)
    throw new ShadowBuildRefusal("not_a_promote", "too many themes");
  return [...slugs].sort();
}

function decodeBase64(text: string): Uint8Array {
  const bin = atob(text.replace(/\s+/g, ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

/** A blob's bytes from GitHub (`GET /git/blobs/<sha>`), checked against its id. */
export async function githubBlobBytes(client: GitHubReader, sha: string): Promise<Uint8Array> {
  const { body } = await client.get(`/git/blobs/${sha}`);
  const b = body as { content?: unknown; encoding?: unknown; size?: unknown };
  if (b.encoding !== "base64" || typeof b.content !== "string")
    throw new GitHubApiError("unexpected blob response", 0, false);
  if (typeof b.size === "number" && b.size > MAX_BLOB_BYTES)
    throw new ShadowBuildRefusal("too_large", sha);
  const bytes = decodeBase64(b.content);
  if ((await gitBlobId(bytes)) !== sha) throw new ShadowBuildRefusal("blob_mismatch", sha);
  return bytes;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource));
  return [...d].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** A release object's bytes from R2, checked (sha256, git blob id, size). */
async function releaseBytes(bucket: ReleaseBucket, f: ReleaseFile, path: string) {
  const o = await bucket.get(`${RELEASE_OBJECT_PREFIX}${f.sha256}`);
  if (o === null) throw new ShadowBuildRefusal("object_missing", f.sha256);
  const bytes = new Uint8Array(await o.arrayBuffer());
  if (
    bytes.byteLength !== f.size ||
    (await sha256Hex(bytes)) !== f.sha256 ||
    (await gitBlobId(bytes)) !== f.git_blob
  )
    throw new ShadowBuildRefusal("object_mismatch", path);
  return bytes;
}

/**
 * #970's masked comparison, byte-strict: the two texts are equal once the
 * FIRST `"generated_at": "<…>"` of each is replaced by the same mask, and
 * that occurrence is the top-level key (the masked text parses with
 * `generated_at` = the mask). Any other byte difference (number formatting,
 * key order, whitespace) is not masked.
 */
export function equalExceptGeneratedAt(a: string, b: string): boolean {
  if (!GENERATED_AT_RE.test(a) || !GENERATED_AT_RE.test(b)) return false;
  const ma = a.replace(GENERATED_AT_RE, MASK);
  const mb = b.replace(GENERATED_AT_RE, MASK);
  if (ma !== mb) return false;
  try {
    const doc = JSON.parse(ma) as unknown;
    return isRecord(doc) && doc.generated_at === "<masked>";
  } catch {
    return false;
  }
}

/** Each slug's `publication_tier` in a lineage-quality table (null: no row / unreadable). */
export function tiersOf(bytes: Uint8Array | null, slugs: readonly string[]) {
  const out: Record<string, string | null> = Object.fromEntries(slugs.map((s) => [s, null]));
  if (bytes === null) return out;
  let doc: unknown;
  try {
    doc = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return out;
  }
  const rows = isRecord(doc) && Array.isArray(doc.collections) ? doc.collections : [];
  for (const slug of slugs) {
    const hits = rows.filter((r) => isRecord(r) && r.collection_id === `theme:${slug}`);
    const tier = hits.length === 1 && isRecord(hits[0]) ? hits[0].publication_tier : null;
    out[slug] = tier === "audited" || tier === "unaudited" || tier === "blocked" ? tier : null;
  }
  return out;
}

function asOfOf(bytes: Uint8Array | null): string | null {
  if (bytes === null) return null;
  try {
    const doc = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    return isRecord(doc) && typeof doc.as_of === "string" ? doc.as_of : null;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------ the job

export interface ReplayVerdictDeps {
  publisher: PublisherBackend;
  bucket: ReleaseBucket;
  config: PublisherAppConfig;
  fetch: FetchLike;
  now: () => number;
  log?: (message: string) => void;
}

export type ReplayVerdictOutcome =
  | {
      ok: true;
      state: "recorded" | "already_applied";
      promoted: string;
      run_id: string;
      /** #997: true when the row was evicted by the bound; the result fields are then null (unknown). */
      evicted?: boolean;
      match: boolean | null;
      match_exact: boolean | null;
      verdict: "pass" | "fail" | null;
      differing: string[];
      masked: string[];
      tier_match: boolean | null;
      tree_match: boolean | null;
      as_of_match: boolean | null;
      streak: number | null;
      streak_exact: number | null;
    }
  | {
      ok: false;
      stage: "input" | "release" | "github" | "record";
      error: string;
      detail?: string;
      run_id: string | null;
    };

function codeOf(err: unknown): { code: string; detail: string } {
  if (err instanceof ShadowBuildRefusal) return { code: err.code, detail: err.detail };
  if (err instanceof GitHubApiError) return { code: `github_${err.status}`, detail: "" };
  if (err instanceof TokenScopeError) return { code: "token_scope", detail: "" };
  if (err instanceof AppConfigError) return { code: err.code, detail: "" };
  return { code: "unexpected", detail: "" };
}

/** What the GitHub side of one replay measured (the row's fields). */
interface Measured {
  base: string;
  slugs: string[];
  tree_match: boolean | null;
  compared: number;
  differing: string[];
  differing_count: number;
  masked: string[];
  tiers: Record<string, { github: string | null; container: string | null }>;
  tier_match: boolean | null;
  as_of_match: boolean | null;
}

async function measure(
  client: GitHubReader,
  bucket: ReleaseBucket,
  input: ReplayInput,
  run: ReplayRun,
): Promise<Measured> {
  const P = input.promoted;
  if (!(await tipOnDevelop(client, P))) throw new ShadowBuildRefusal("promoted_not_on_develop");
  const pc = await client.commit(P);
  if (pc.parents.length !== 1) throw new ShadowBuildRefusal("promoted_not_single_parent");
  if (pc.parents[0] !== run.tip) throw new ShadowBuildRefusal("base_not_parent");
  // #992: the run was started for THIS P's tree (not another commit's).
  if (run.promoted_tree !== pc.tree) throw new ShadowBuildRefusal("not_a_replay", "tree");
  const tc = await client.commit(run.tip);
  const slugs = await promoteSlugs(client, tc, pc);
  const atP = await servedBlobsAt(client, P);
  const table = atP.get(REPLAY_TABLE_PATH);
  const tableBytes = table ? await githubBlobBytes(client, table.sha) : null;
  const githubTiers = tiersOf(tableBytes, slugs);
  const pAsOf = asOfOf(tableBytes);
  const asOfMatch = run.as_of === null || pAsOf === null ? null : run.as_of === pAsOf;
  if (run.files === null) {
    return {
      base: run.tip,
      slugs,
      tree_match: null,
      compared: 0,
      differing: [],
      differing_count: 0,
      masked: [],
      tiers: Object.fromEntries(
        slugs.map((s) => [s, { github: githubTiers[s]!, container: null }]),
      ),
      tier_match: null,
      as_of_match: asOfMatch,
    };
  }
  const files = run.files;
  const paths = [...new Set([...atP.keys(), ...Object.keys(files)])].sort();
  const differing: string[] = [];
  const masked: string[] = [];
  for (const path of paths) {
    const g = atP.get(path);
    const f = files[path];
    if (g && f && g.sha === f.git_blob && g.mode === SERVED_FILE_MODE) continue;
    if (g && f && path === REPLAY_QUALITY_PATH && g.mode === SERVED_FILE_MODE) {
      const dec = new TextDecoder("utf-8", { fatal: true });
      try {
        const a = dec.decode(await githubBlobBytes(client, g.sha));
        const b = dec.decode(await releaseBytes(bucket, f, path));
        if (equalExceptGeneratedAt(a, b)) {
          masked.push(path);
          continue;
        }
      } catch (e) {
        if (!(e instanceof TypeError)) throw e; // not UTF-8: a plain difference
      }
    }
    differing.push(path);
  }
  const releaseTable = files[REPLAY_TABLE_PATH];
  const containerTableBytes =
    releaseTable === undefined
      ? null
      : table && table.sha === releaseTable.git_blob
        ? tableBytes
        : await releaseBytes(bucket, releaseTable, REPLAY_TABLE_PATH);
  const containerTiers = tiersOf(containerTableBytes, slugs);
  const tiers = Object.fromEntries(
    slugs.map((s) => [s, { github: githubTiers[s]!, container: containerTiers[s]! }]),
  );
  return {
    base: run.tip,
    slugs,
    tree_match: run.tree === pc.tree,
    compared: paths.length,
    differing: differing.slice(0, MAX_REPLAY_PATHS),
    differing_count: differing.length,
    masked,
    tiers,
    tier_match: Object.values(tiers).every((t) => t.github !== null && t.github === t.container),
    as_of_match: asOfMatch,
  };
}

/**
 * The job (see the module comment). Never throws: every refusal is an
 * outcome with its stage, and nothing is recorded unless the row was built
 * from both sides.
 */
export async function runReplayVerdict(
  deps: ReplayVerdictDeps,
  raw: unknown,
): Promise<ReplayVerdictOutcome> {
  let input: ReplayInput;
  try {
    input = parseReplayInput(raw);
  } catch (err) {
    return { ok: false, stage: "input", error: codeOf(err).code, run_id: null };
  }
  const fail = async (
    stage: "release" | "github" | "record",
    err: unknown,
  ): Promise<ReplayVerdictOutcome> => {
    const { code, detail } = codeOf(err);
    // A replay with no usable verdict is a gap in the streak (best effort; never a row).
    if (stage === "release") {
      try {
        await deps.publisher("record_replay_gap", {
          code,
          promoted: input.promoted,
          run_id: input.run_id,
        });
      } catch {
        // a counter only
      }
    }
    return {
      ok: false,
      stage,
      error: code,
      ...(detail ? { detail: detail.slice(0, 200) } : {}),
      run_id: input.run_id,
    };
  };
  let run: ReplayRun;
  try {
    run = await loadReplayRun(deps.bucket, input);
  } catch (err) {
    return fail("release", err);
  }
  if (run.tip === input.promoted) return fail("release", new ShadowBuildRefusal("base_not_parent"));
  let m: Measured;
  try {
    m = await withPublisherJobToken(
      deps.config,
      "daily_check",
      { fetch: deps.fetch, nowMs: deps.now() },
      (token) =>
        measure(new GitHubReader(deps.fetch, token, deps.config.repo), deps.bucket, input, run),
    );
  } catch (err) {
    return fail("github", err);
  }
  const match =
    run.verdict === "pass" &&
    m.differing_count === 0 &&
    m.compared > 0 &&
    m.tier_match === true &&
    m.as_of_match === true;
  const record = {
    promoted: input.promoted,
    base: m.base,
    slot: input.slot,
    run_id: input.run_id,
    verdict: run.verdict,
    first_failed: run.first_failed,
    slugs: m.slugs,
    tree_match: m.tree_match,
    compared: m.compared,
    differing: m.differing,
    differing_count: m.differing_count,
    masked: m.masked,
    tiers: m.tiers,
    tier_match: m.tier_match,
    as_of_match: m.as_of_match,
    match,
    match_exact: match && m.masked.length === 0,
  };
  let status: number;
  let body: Record<string, unknown> = {};
  try {
    const res = await deps.publisher("record_replay", { record });
    status = res.status;
    try {
      const parsed = (await res.json()) as unknown;
      if (isRecord(parsed)) body = parsed;
    } catch {
      body = {};
    }
  } catch (err) {
    return fail("record", err);
  }
  if (status !== 200) {
    return {
      ok: false,
      stage: "record",
      error: typeof body.error === "string" ? body.error : `http_${status}`,
      run_id: input.run_id,
    };
  }
  if (body.already_applied === true) {
    if (!isRecord(body.record)) {
      // The row was evicted by the bound: what it said is unknown, not a pass.
      return {
        ok: true,
        state: "already_applied",
        evicted: true,
        promoted: input.promoted,
        run_id: input.run_id,
        match: null,
        match_exact: null,
        verdict: null,
        differing: [],
        masked: [],
        tier_match: null,
        tree_match: null,
        as_of_match: null,
        streak: null,
        streak_exact: null,
      };
    }
    const prev = body.record;
    deps.log?.(`publisher replay: ${input.promoted.slice(0, 12)} already recorded`);
    return {
      ok: true,
      state: "already_applied",
      promoted: input.promoted,
      run_id: typeof prev.run_id === "string" ? prev.run_id : input.run_id,
      match: prev.match === true,
      match_exact: prev.match_exact === true,
      verdict: prev.verdict === "fail" ? "fail" : "pass",
      differing: Array.isArray(prev.differing) ? (prev.differing as string[]) : [],
      masked: Array.isArray(prev.masked) ? (prev.masked as string[]) : [],
      tier_match: typeof prev.tier_match === "boolean" ? prev.tier_match : null,
      tree_match: typeof prev.tree_match === "boolean" ? prev.tree_match : null,
      as_of_match: typeof prev.as_of_match === "boolean" ? prev.as_of_match : null,
      streak: null,
      streak_exact: null,
    };
  }
  deps.log?.(
    `publisher replay: ${input.promoted.slice(0, 12)} run ${input.run_id} match=${String(match)} masked=${m.masked.length} differing=${m.differing_count}`,
  );
  return {
    ok: true,
    state: "recorded",
    promoted: input.promoted,
    run_id: input.run_id,
    match,
    match_exact: record.match_exact,
    verdict: run.verdict,
    differing: m.differing,
    masked: m.masked,
    tier_match: m.tier_match,
    tree_match: m.tree_match,
    as_of_match: m.as_of_match,
    streak: typeof body.streak === "number" ? body.streak : null,
    streak_exact: typeof body.streak_exact === "number" ? body.streak_exact : null,
  };
}
