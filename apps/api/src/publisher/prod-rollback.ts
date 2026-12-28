/**
 * #1067 (design 57 §19.7.8, D-57-38 ★): the stage-4 prod rollback job — the
 * forward revert Vr on develop after the operator's `rollback` moved the
 * prod pointer back to a published version Vp (D-57-12 ★a). The state
 * machine is the shadow rollback job's (rollback-run.ts, drilled in A5): the
 * DO's `rollback` record and item, `claim`, `ref_observed`, `done(stuck |
 * held | unchanged)`, `commitVersionWith`, `flip` (which ends the record and
 * clears the `*` hold). Only the evidence is new:
 *
 *   A rollback makes no new data, so nothing is gated. Vr is acceptable only
 *   if it serves EXACTLY the served bytes of Vp, a version prod already
 *   published: Vp's manifest is re-read from the prod bucket and hashed to the
 *   digest the DO pinned on Vp's row (`published_files_sha256`), every object
 *   Vr needs is re-hashed (sha256 + git blob id), and the DO compares Vr's
 *   manifest with the same pin at `prepare_commit`. The aggregates come with
 *   those bytes (D-57-21: Vp's, checked when Vp was published). No Container
 *   is asked anything.
 *
 *   Only the rolled-back theme(s) and the aggregates may differ between T
 *   (develop's tip) and Vp, and only with the bad version's own bytes: a file
 *   someone changed since is never overwritten (N1 of the #1069 re-review). A
 *   difference anywhere else — a later publish of
 *   another theme, a bot commit — means "Vp's bytes" would rewind it: the job
 *   stops `stuck` (one alert, nothing written, Vp stays served by the pointer).
 *   A file the bad version added that Vp lacks holds its theme (D-57-16: a
 *   person deletes it). An audited theme's `lineage.json` never changes.
 *   develop only fast-forwards (Vr on [T], `force: false`).
 *
 * Operator-only, and a dry run unless `apply: true`: the dry run reads the DO
 * (`prod_rollback_inspect`), the prod bucket and GitHub with a read token,
 * runs the checks apply runs before its first write (cursor, freshness, the
 * objects' bytes) and answers what it would do — `ok: false, stage:
 * "dry_run"`, never a success. With `to_version_id` instead of `rollback_id`
 * it plans a rollback NOT started yet (the readers have not moved); that form
 * never applies.
 *
 * develop moved between the read and the update (`not_fast_forward`): the
 * item is handed back (`retry`) and the next call plans on the new tip, at
 * most `maxAttempts` times, then the record is `stuck` with one alert.
 *
 * CLOSED. `deps.channels` is a test-only injection: the default is the DO's
 * `STAGE3_CHANNELS` (shadow only), so with production code the job answers
 * `prod_channel_closed` before any DO, R2 or GitHub call. Nothing in src
 * calls this function, the DO refuses every prod rollback (`rollback`,
 * `prod_rollback_inspect`: STAGE3_CHANNELS) and the develop client throws
 * unless given the prod channel (prod-commit.ts). prodClosed1054.test.ts and
 * the CI bundle check pin all of it.
 */

import { isServedRepoPath, SERVED_FILE_MODE, servedThemeSlug } from "@paperpilot/core/served-paths";
import { type PublisherBackend, STAGE3_CHANNELS } from "../durable/publisher-object.js";
import { AppConfigError, type PublisherAppConfig, withPublisherJobToken } from "./app-config.js";
import { AllowListError, GitHubReader } from "./commit-client.js";
import { type FetchLike, GitHubApiError, TokenScopeError } from "./github-app.js";
import { filesDigest } from "./manifest-check.js";
import { ProdClosedError, ProdCommitClient, ProdRefGuardError } from "./prod-commit.js";
import { ProdFreshnessRefusal, proveProdFreshness } from "./prod-freshness.js";
import {
  AUDITED_SLUGS,
  type Channel,
  keepNewestHeld,
  PROD_ROLLBACK_EVIDENCE_SCHEMA,
  type ProdRollbackEvidence,
  PUBLISHER_LIMITS,
} from "./rules.js";
import {
  changedFiles,
  isAncestorOn,
  type ReleaseBucket,
  type ReleaseFile,
  ShadowBuildRefusal,
  servedBlobsAt,
} from "./shadow-build.js";
import {
  commitVersionWith,
  observeUnresolvedOn,
  type ShadowCommitRequest,
} from "./shadow-commit.js";

const SHA1_RE = /^[0-9a-f]{40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const ROLLBACK_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** Refusals and paths reported in one answer (the DO keeps `maxHeldSlugs`). */
export const PROD_ROLLBACK_MAX_REPORTED = 50;

export const PROD_ROLLBACK_REFUSAL = Object.freeze({
  outsideTheme:
    "prod rollback: develop changed this path after the bad version outside the rolled-back theme (a later publish or a bot commit); Vp's bytes would rewind it",
  /** Followed by the version id. */
  keptVersion:
    "prod rollback: a later version that bad_version_ids left out changed this theme; Vp's bytes would rewind",
  aggregateChanged:
    "prod rollback: develop's aggregate is neither Vp's nor the newest bad version's (someone changed it since); Vp's bytes would rewind it",
  /** N1 of the #1069 re-review. */
  themeChanged:
    "prod rollback: develop's file of the rolled-back theme is neither Vp's nor the bad version's (someone changed it since); Vp's bytes would overwrite it",
  removedOnDevelop: "prod rollback: Vp serves this path and develop removed it since",
  auditedChanged: "prod rollback: an audited theme's lineage.json never changes",
});

export type ProdRollbackInput =
  | {
      channel: "prod";
      rollback_id: string;
      /** Default false: the dry run (reads only, answers what it would do). */
      apply: boolean;
    }
  | {
      channel: "prod";
      rollback_id: null;
      apply: false;
      /** The plan of a rollback not started yet, named as `rollback` takes it. */
      preview: { to_version_id: string; bad_version_ids?: string[]; slug?: string };
    };

export class ProdRollbackRefusal extends Error {
  constructor(
    readonly code: string,
    readonly detail: string = "",
  ) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "ProdRollbackRefusal";
  }
}

export function parseProdRollbackInput(raw: unknown): ProdRollbackInput {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new ProdRollbackRefusal("invalid_body");
  const r = raw as Record<string, unknown>;
  const preview = r.to_version_id !== undefined;
  const keys = preview
    ? ["channel", "to_version_id", "bad_version_ids", "slug", "apply"]
    : ["channel", "rollback_id", "apply"];
  for (const k of Object.keys(r)) {
    if (!keys.includes(k)) throw new ProdRollbackRefusal("invalid_body", k.slice(0, 40));
  }
  if (r.channel !== "prod") throw new ProdRollbackRefusal("channel_not_prod");
  if (preview) {
    // A rollback starts only with the DO's `rollback`; this form only reads.
    if (r.apply !== undefined && r.apply !== false)
      throw new ProdRollbackRefusal("preview_never_applies");
    if (typeof r.to_version_id !== "string")
      throw new ProdRollbackRefusal("invalid_body", "to_version_id");
    const bad = r.bad_version_ids;
    if (bad !== undefined && !(Array.isArray(bad) && bad.every((x) => typeof x === "string")))
      throw new ProdRollbackRefusal("invalid_body", "bad_version_ids");
    if (r.slug !== undefined && typeof r.slug !== "string")
      throw new ProdRollbackRefusal("invalid_body", "slug");
    return {
      channel: "prod",
      rollback_id: null,
      apply: false,
      preview: {
        to_version_id: r.to_version_id,
        ...(bad !== undefined ? { bad_version_ids: bad as string[] } : {}),
        ...(r.slug !== undefined ? { slug: r.slug as string } : {}),
      },
    };
  }
  if (typeof r.rollback_id !== "string" || !ROLLBACK_ID_RE.test(r.rollback_id))
    throw new ProdRollbackRefusal("invalid_body", "rollback_id");
  if (r.apply !== undefined && typeof r.apply !== "boolean")
    throw new ProdRollbackRefusal("invalid_body", "apply");
  return { channel: "prod", rollback_id: r.rollback_id, apply: r.apply === true };
}

export interface ProdRollbackDeps {
  publisher: PublisherBackend;
  /** The prod channel's private bucket: published manifests and objects (read; Vr's manifest create-only). */
  prodBucket: ReleaseBucket;
  config: PublisherAppConfig;
  fetch: FetchLike;
  now: () => number;
  /** Tests only (default STAGE3_CHANNELS: closed). */
  channels?: readonly Channel[];
  newVersionId?: () => string;
  log?: (message: string) => void;
  sleep?: (ms: number) => Promise<void>;
  between?: ShadowCommitRequest["between"];
}

/** What the plan would do (the dry run's answer, and the job's after it ran). */
export interface ProdRollbackPlan {
  outcome: "stuck" | "held" | "unchanged" | "revert";
  tip: string;
  to_version_id: string;
  /** The develop commit that carries Vp's bytes (what a person restores from). */
  to_commit: string | null;
  /**
   * Every version flipped after Vp. Readers lose ALL of them the moment
   * `rollback` moves the pointer to Vp, the ones not named bad too.
   */
  hidden_from_readers: Array<{ version_id: string; themes: string[]; bad: boolean }>;
  /**
   * The version the prod pointer was on when this plan was read. Pass it to
   * `rollback` as `expected_pointer_version_id`: a version published since
   * then answers 409 `pointer_version_moved` instead of being hidden unseen.
   */
  pointer_version_id: string | null;
  themes: string[];
  restore: string[];
  aggregates: string[];
  held_slugs: string[];
  refused: Array<{ path: string; reason: string }>;
}

export type ProdRollbackOutcome = (
  | {
      ok: true;
      /**
       * `reverted`: Vr is on develop and flipped; `unchanged`: develop already served Vp's bytes
       * (record ended; `version_id` = this record's Vr when an earlier, stopped call landed it).
       */
      state: "reverted" | "unchanged";
      tip: string;
      to_version_id: string;
      version_id: string | null;
      commit_sha: string | null;
      changed: string[];
      themes: string[];
    }
  | {
      ok: false;
      /** input / closed / precheck / evidence / dry_run / claim: nothing recorded; job: the item's end. */
      stage: "input" | "closed" | "precheck" | "evidence" | "dry_run" | "claim" | "job";
      error: string;
      detail?: string;
      /** The DO's refusal as it came (e.g. `bad_version_ids_required` with its `versions`). */
      refusal?: Record<string, unknown>;
      item_outcome?: string;
      plan?: ProdRollbackPlan;
      version_id?: string;
    }
) & { rollback_id: string | null };

type Unnamed<T> = T extends unknown ? Omit<T, "rollback_id"> : never;
type JobOutcome = Unnamed<ProdRollbackOutcome>;

interface DoAnswer {
  status: number;
  body: Record<string, unknown>;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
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

function codeOf(err: unknown): { code: string; retryable: boolean; detail: string } {
  if (err instanceof ProdRollbackRefusal || err instanceof ShadowBuildRefusal)
    return { code: err.code, retryable: false, detail: err.detail };
  if (err instanceof ProdFreshnessRefusal)
    return { code: err.code, retryable: false, detail: err.detail ?? "" };
  if (err instanceof GitHubApiError)
    return { code: `github_${err.status}`, retryable: err.retryable, detail: "" };
  if (err instanceof TokenScopeError) return { code: "token_scope", retryable: false, detail: "" };
  if (err instanceof AppConfigError) return { code: err.code, retryable: false, detail: "" };
  if (err instanceof ProdClosedError)
    return { code: "prod_channel_closed", retryable: false, detail: "" };
  if (err instanceof ProdRefGuardError) return { code: "ref_guard", retryable: false, detail: "" };
  if (err instanceof AllowListError) return { code: "allow_list", retryable: false, detail: "" };
  // The error's name and message only (never a token or a key: none is in a message).
  const e = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return { code: "unexpected", retryable: false, detail: e.slice(0, 200) };
}

// ------------------------------------------------------------- the DO's read

interface Row {
  version_id: string;
  kind: string;
  state: string;
  themes: string[];
  base_tip: string;
  publisher_commit: string | null;
  manifest_key: string | null;
  published_files_sha256: string | null;
}

interface Inspected {
  /** Null: the preview of a rollback not started yet. */
  rollbackId: string | null;
  toVersionId: string;
  slug: string | null;
  itemId: string | null;
  target: Row | null;
  /** In flip order (the newest last). */
  bad: Array<Row | null>;
  /** Flipped after Vp and not named bad: never rewound. */
  kept: Array<Row | null>;
  own: Row[];
  pointerVersionId: string | null;
  cursor: string | null;
}

function rowOf(raw: unknown): Row | null {
  if (!isRecord(raw) || typeof raw.version_id !== "string") return null;
  return {
    version_id: raw.version_id,
    kind: String(raw.kind),
    state: String(raw.state),
    themes: Array.isArray(raw.themes) ? raw.themes.map(String) : [],
    base_tip: String(raw.base_tip),
    publisher_commit: typeof raw.publisher_commit === "string" ? raw.publisher_commit : null,
    manifest_key: typeof raw.manifest_key === "string" ? raw.manifest_key : null,
    published_files_sha256:
      typeof raw.published_files_sha256 === "string" ? raw.published_files_sha256 : null,
  };
}

function parseInspect(body: Record<string, unknown>, preview: boolean): Inspected | null {
  const r = body.rollback;
  if (!isRecord(r) || typeof r.to_version_id !== "string") return null;
  const named = typeof r.rollback_id === "string" && typeof body.item_id === "string";
  if (preview ? r.rollback_id !== null || body.item_id !== null : !named) return null;
  // Fail closed: without the kept versions the plan could rewind one.
  if (!Array.isArray(body.bad) || !Array.isArray(body.kept)) return null;
  const rows = (xs: unknown[]) => xs.map((b) => (isRecord(b) ? rowOf(b.row) : null));
  return {
    rollbackId: r.rollback_id as string | null,
    toVersionId: r.to_version_id,
    slug: typeof r.slug === "string" ? r.slug : null,
    itemId: body.item_id as string | null,
    target: rowOf(body.target),
    bad: rows(body.bad),
    kept: rows(body.kept),
    own: Array.isArray(body.own_versions)
      ? body.own_versions.map(rowOf).filter((x): x is Row => x !== null)
      : [],
    pointerVersionId: typeof body.pointer_version_id === "string" ? body.pointer_version_id : null,
    cursor: typeof body.cursor === "string" ? body.cursor : null,
  };
}

// ------------------------------------------------------------- the evidence

interface Published {
  manifest: Record<string, unknown>;
  files: Record<string, ReleaseFile>;
  /** Without the record's id and T: those are the job's. */
  evidence: Omit<ProdRollbackEvidence, "base_tip" | "rollback_id">;
}

/**
 * Vp's bytes as the evidence (D-57-38 ★): Vp's manifest re-read from the
 * prod bucket at the key the DO recorded, its identity matching the DO row,
 * its served files hashing to the digest the DO pinned on the row. Anything
 * else — a version prod never served, a GitHub-era version with no DO row,
 * a missing or changed manifest — refuses (`target_*`): nothing is guessed.
 */
export async function readPublished(bucket: ReleaseBucket, target: Row | null): Promise<Published> {
  if (target === null) throw new ProdRollbackRefusal("target_missing");
  const pinned = target.published_files_sha256;
  if (pinned === null || !SHA256_RE.test(pinned) || target.manifest_key === null)
    throw new ProdRollbackRefusal("target_not_published", target.version_id);
  if (!target.manifest_key.startsWith("releases/prod/"))
    throw new ProdRollbackRefusal("target_not_published", target.manifest_key.slice(0, 120));
  const o = await bucket.get(target.manifest_key);
  if (o === null) throw new ProdRollbackRefusal("target_manifest_missing", target.manifest_key);
  let m: unknown;
  try {
    m = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await o.arrayBuffer()));
  } catch {
    throw new ProdRollbackRefusal("target_manifest_invalid", "json");
  }
  if (!isRecord(m) || !isRecord(m.files))
    throw new ProdRollbackRefusal("target_manifest_invalid", "files");
  if (m.channel !== "prod" || m.version_id !== target.version_id)
    throw new ProdRollbackRefusal("target_manifest_invalid", "identity");
  if (target.publisher_commit !== null && m.publisher_commit !== target.publisher_commit)
    throw new ProdRollbackRefusal("target_manifest_invalid", "publisher_commit");
  const files: Record<string, ReleaseFile> = {};
  const bySha: Record<string, string> = {};
  for (const [path, raw] of Object.entries(m.files)) {
    if (!isServedRepoPath(path) || !isRecord(raw))
      throw new ProdRollbackRefusal("target_manifest_invalid", path.slice(0, 200));
    const { sha256, size, git_blob, content_type } = raw;
    if (
      typeof sha256 !== "string" ||
      !SHA256_RE.test(sha256) ||
      typeof size !== "number" ||
      typeof git_blob !== "string" ||
      !SHA1_RE.test(git_blob) ||
      typeof content_type !== "string"
    )
      throw new ProdRollbackRefusal("target_manifest_invalid", path.slice(0, 200));
    files[path] = { sha256, size, git_blob, content_type };
    bySha[path] = sha256;
  }
  if ((await filesDigest(bySha)) !== pinned)
    throw new ProdRollbackRefusal("target_bytes_unpinned", target.version_id);
  return {
    manifest: m,
    files,
    evidence: {
      schema: PROD_ROLLBACK_EVIDENCE_SCHEMA,
      to_version_id: target.version_id,
      to_manifest_key: target.manifest_key,
      to_files_sha256: pinned,
    },
  };
}

/**
 * The plan: every served path where T and Vp differ. The rolled-back
 * theme(s) (the record's slug, else the bad versions' themes) and the
 * aggregates go back to Vp's bytes; a file Vp lacks in such a theme holds
 * the theme; anything else refuses. Vr's served files then equal Vp's.
 * A theme a kept later version changed is never rewound, also when a bad
 * version changed it too. A file goes back only from the bad version's bytes
 * (`badBytes`); any other bytes are someone's later change and refuse.
 */
export function planProdRollback(input: {
  tip: string;
  toVersionId: string;
  target: Readonly<Record<string, ReleaseFile>>;
  atTip: ReadonlyMap<string, { mode: string; sha: string }>;
  themes: readonly string[];
  audited?: readonly string[];
  /**
   * path → blob id as the bad versions left it: the aggregates at the newest
   * bad version's commit, a theme's files at the commit of the newest bad
   * version that changed that theme.
   */
  badBytes: ReadonlyMap<string, string>;
  pointerVersionId?: string | null;
  bad?: ReadonlyArray<Pick<Row, "version_id" | "themes">>;
  kept?: ReadonlyArray<Pick<Row, "version_id" | "themes">>;
  toCommit?: string | null;
}): ProdRollbackPlan {
  const audited = input.audited ?? AUDITED_SLUGS;
  const themes = new Set(input.themes);
  const keptBy = new Map<string, string>();
  for (const v of input.kept ?? []) for (const slug of v.themes) keptBy.set(slug, v.version_id);
  const restore: string[] = [];
  const aggregates: string[] = [];
  const held = new Set<string>();
  const refused: Array<{ path: string; reason: string }> = [];
  const paths = [...new Set([...Object.keys(input.target), ...input.atTip.keys()])].sort();
  for (const p of paths) {
    const want = input.target[p];
    const have = input.atTip.get(p);
    if (want && have && have.sha === want.git_blob && have.mode === SERVED_FILE_MODE) continue;
    const slug = servedThemeSlug(p);
    if (slug === null) {
      if (want && have?.mode === SERVED_FILE_MODE && input.badBytes.get(p) === have.sha)
        aggregates.push(p);
      else refused.push({ path: p, reason: PROD_ROLLBACK_REFUSAL.aggregateChanged });
      continue;
    }
    const keeper = keptBy.get(slug);
    if (keeper !== undefined) {
      refused.push({ path: p, reason: `${PROD_ROLLBACK_REFUSAL.keptVersion} ${keeper}` });
      continue;
    }
    if (!themes.has(slug)) {
      refused.push({ path: p, reason: PROD_ROLLBACK_REFUSAL.outsideTheme });
      continue;
    }
    if (audited.includes(slug) && p.endsWith("/lineage.json")) {
      refused.push({ path: p, reason: PROD_ROLLBACK_REFUSAL.auditedChanged });
      continue;
    }
    if (!want) held.add(slug);
    else if (!have) refused.push({ path: p, reason: PROD_ROLLBACK_REFUSAL.removedOnDevelop });
    else if (have.mode !== SERVED_FILE_MODE || input.badBytes.get(p) !== have.sha)
      refused.push({ path: p, reason: PROD_ROLLBACK_REFUSAL.themeChanged });
    else restore.push(p);
  }
  const outcome =
    refused.length > 0
      ? "stuck"
      : held.size > 0
        ? "held"
        : restore.length + aggregates.length === 0
          ? "unchanged"
          : "revert";
  return {
    outcome,
    tip: input.tip,
    to_version_id: input.toVersionId,
    to_commit: input.toCommit ?? null,
    hidden_from_readers: [
      ...(input.bad ?? []).map((v) => ({ v, bad: true })),
      ...(input.kept ?? []).map((v) => ({ v, bad: false })),
    ].map(({ v, bad }) => ({ version_id: v.version_id, themes: [...v.themes], bad })),
    pointer_version_id: input.pointerVersionId ?? null,
    themes: [...themes].sort(),
    restore,
    aggregates,
    held_slugs: [...held].sort(),
    refused,
  };
}

function rolledBackThemes(ins: Inspected): string[] {
  if (ins.slug !== null) return [ins.slug];
  return [...new Set(ins.bad.flatMap((b) => b?.themes ?? []))].sort();
}

const present = (rows: ReadonlyArray<Row | null>): Row[] =>
  rows.filter((r): r is Row => r !== null);

/**
 * T now, and the plan on it — the same reads and refusals for the dry run
 * and the job, so "would revert" is what apply finds. D-57-20/37: develop
 * never goes behind the DO's cursor (null = no cursor yet).
 */
async function planAtTip(
  client: GitHubReader,
  ins: Inspected,
  pub: Published,
): Promise<{
  plan: ProdRollbackPlan;
  tip: string;
  atTip: Map<string, { mode: string; sha: string }>;
}> {
  const tip = await client.branchTip("develop");
  if (tip === null) throw new ProdRollbackRefusal("develop_missing");
  if (ins.cursor !== null && !(await isAncestorOn(client, ins.cursor, tip)))
    throw new ProdRollbackRefusal("cursor_regress", ins.cursor);
  const atTip = await servedBlobsAt(client, tip);
  // What the bad versions left, from their commits on develop: the aggregates
  // of the newest one, each theme's files of the newest one that changed it
  // (a change between two bad versions is someone else's, too).
  const themes = rolledBackThemes(ins);
  const bad = present(ins.bad);
  const newest = ins.bad[ins.bad.length - 1] ?? null;
  const badBytes = new Map<string, string>();
  const read = new Map([[tip, atTip]]);
  const copyFrom = async (v: Row | null, wanted: string | null) => {
    if (v === null) return;
    const commit = v.publisher_commit ?? v.base_tip;
    const blobs = read.get(commit) ?? (await servedBlobsAt(client, commit));
    read.set(commit, blobs);
    for (const [p, b] of blobs) if (servedThemeSlug(p) === wanted) badBytes.set(p, b.sha);
  };
  await copyFrom(newest, null);
  for (const slug of themes)
    await copyFrom(bad.filter((v) => v.themes.includes(slug)).pop() ?? newest, slug);
  const plan = planProdRollback({
    tip,
    toVersionId: ins.toVersionId,
    toCommit: ins.target?.publisher_commit ?? null,
    target: pub.files,
    atTip,
    themes,
    badBytes,
    pointerVersionId: ins.pointerVersionId,
    bad,
    kept: present(ins.kept),
  });
  return { plan, tip, atTip };
}

/**
 * What a revert needs besides the plan: T's freshness (D-57-23, against Vp —
 * what prod serves once `rollback` ran) and Vp's changed files, re-hashed
 * from the prod bucket.
 */
async function proveRevert(
  deps: Pick<ProdRollbackDeps, "prodBucket">,
  client: GitHubReader,
  ins: Inspected,
  pub: Published,
  at: { tip: string; atTip: Map<string, { mode: string; sha: string }> },
) {
  const freshness = await proveProdFreshness(client, {
    pointerBase: ins.target?.base_tip ?? null,
    tip: at.tip,
  });
  const wanted = new Map([...at.atTip].filter(([p]) => Object.hasOwn(pub.files, p)));
  const changes = await changedFiles(deps.prodBucket, { files: pub.files }, wanted);
  return { freshness, changes };
}

/** Vr's manifest: Vp's, with Vr's identity and where it came from; create-only, read back. */
async function writeRollbackManifest(
  deps: Pick<ProdRollbackDeps, "prodBucket" | "now">,
  pub: Published,
  v: {
    versionId: string;
    rollbackId: string;
    baseTip: string;
    dataCommit: string;
    epoch: number;
    queueItemId: string;
  },
): Promise<string> {
  const created = deps.now();
  const {
    publisher_provenance: _p,
    verify: _v,
    request_id: _r,
    ...base
  } = pub.manifest as Record<string, unknown>;
  const manifest = {
    ...base,
    channel: "prod",
    kind: "rollback",
    base_tip: v.baseTip,
    version_id: v.versionId,
    parent_version_id: pub.evidence.to_version_id,
    queue_item_id: v.queueItemId,
    request_id: null,
    data_commit: v.dataCommit,
    publisher_commit: v.dataCommit,
    build_epoch: v.epoch,
    created_at: new Date(created).toISOString(),
    // #1067: which published version Vr serves (read by no rule; the DO holds the pin).
    rollback: { ...pub.evidence, rollback_id: v.rollbackId },
  };
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  const key = `releases/prod/${stamp(created)}-${v.versionId}.json`;
  const written = await deps.prodBucket.put(key, text, {
    httpMetadata: { contentType: "application/json" },
    onlyIf: new Headers({ "if-none-match": "*" }),
  });
  if (written === null) throw new ProdRollbackRefusal("manifest_exists", key);
  const back = await deps.prodBucket.get(key);
  if (back === null || new TextDecoder().decode(await back.arrayBuffer()) !== text)
    throw new ProdRollbackRefusal("manifest_readback", key);
  return key;
}

const FLIP_ATTEMPTS = 3;

async function flipUntilAnswered(
  deps: ProdRollbackDeps,
  body: { lease_id: string; version_id: string; expected_epoch: number },
): Promise<DoAnswer> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let last: DoAnswer = { status: 503, body: {} };
  for (let attempt = 0; attempt < FLIP_ATTEMPTS; attempt += 1) {
    if (attempt > 0) await sleep(200 * attempt);
    try {
      last = await call(deps.publisher, "flip", body);
      if (last.status < 500) return last;
    } catch {
      last = { status: 503, body: {} };
    }
  }
  return { ...last, body: { error: "no_answer", ...last.body } };
}

// ------------------------------------------------------------- the job

export async function runProdRollback(
  deps: ProdRollbackDeps,
  rawInput: unknown,
): Promise<ProdRollbackOutcome> {
  let input: ProdRollbackInput;
  try {
    input = parseProdRollbackInput(rawInput);
  } catch (err) {
    return { ok: false, stage: "input", error: codeOf(err).code, rollback_id: null };
  }
  const named = (o: JobOutcome): ProdRollbackOutcome => ({ ...o, rollback_id: input.rollback_id });
  const channels = deps.channels ?? STAGE3_CHANNELS;
  // Closed: before any DO, R2 or GitHub call.
  if (!channels.includes("prod"))
    return named({ ok: false, stage: "closed", error: "prod_channel_closed" });
  const log = deps.log ?? (() => {});
  const pre = await call(
    deps.publisher,
    "prod_rollback_inspect",
    input.rollback_id === null ? input.preview : { rollback_id: input.rollback_id },
  );
  if (pre.status !== 200) {
    const { ok: _ok, error: _error, ...refusal } = pre.body;
    return named({
      ok: false,
      stage: "precheck",
      error: errorOf(pre),
      ...(Object.keys(refusal).length > 0 ? { refusal } : {}),
    });
  }
  const ins = parseInspect(pre.body, input.rollback_id === null);
  if (ins === null) return named({ ok: false, stage: "precheck", error: "bad_inspect_answer" });
  let pub: Published;
  try {
    pub = await readPublished(deps.prodBucket, ins.target);
  } catch (err) {
    const c = codeOf(err);
    return named({
      ok: false,
      stage: "evidence",
      error: c.code,
      ...(c.detail ? { detail: c.detail } : {}),
    });
  }
  if (!input.apply || input.rollback_id === null) {
    // The dry run: a read token, GitHub reads only, no DO write.
    const seen: { plan?: ProdRollbackPlan } = {};
    try {
      const waiting = ins.own.find((v) => v.state === "committing");
      if (waiting) throw new ProdRollbackRefusal("rollback_version_in_flight", waiting.version_id);
      await withPublisherJobToken(
        deps.config,
        "daily_check",
        { fetch: deps.fetch, nowMs: deps.now() },
        async (token) => {
          const reader = new GitHubReader(deps.fetch, token, deps.config.repo);
          const at = await planAtTip(reader, ins, pub);
          seen.plan = clip(at.plan);
          // The checks apply runs before its first write: "would revert" means they pass.
          if (at.plan.outcome === "revert") await proveRevert(deps, reader, ins, pub, at);
          log(`publisher prod-rollback-job: dry run would ${at.plan.outcome}`);
        },
      );
      return named({
        ok: false,
        stage: "dry_run",
        error: "dry_run",
        ...seen,
      });
    } catch (err) {
      const c = codeOf(err);
      return named({
        ok: false,
        stage: "dry_run",
        error: c.code,
        ...(c.detail ? { detail: c.detail } : {}),
        ...seen,
      });
    }
  }
  const rollbackId = input.rollback_id;
  // Its own item only (L2 of the #1069 review): another item is never leased or deferred.
  const claimed = await call(deps.publisher, "claim_request", {
    channel: "prod",
    kind: "rollback",
    rollback_id: rollbackId,
  });
  if (claimed.status !== 200) return named({ ok: false, stage: "claim", error: errorOf(claimed) });
  if (!isRecord(claimed.body.item)) {
    return named({
      ok: false,
      stage: "claim",
      error: typeof claimed.body.reason === "string" ? claimed.body.reason : "no_item",
    });
  }
  const item = claimed.body.item as {
    item_id: string;
    kind: string;
    channel?: string;
    payload: Record<string, unknown>;
  };
  const lease = claimed.body.lease_id as string;
  if (item.item_id !== ins.itemId || item.kind !== "rollback" || item.channel !== "prod") {
    // Unreachable with `claim_request`; kept as a fence: give it back untouched.
    const d = await call(deps.publisher, "defer", { lease_id: lease, reason: "not_this_rollback" });
    return named({
      ok: false,
      stage: "claim",
      error: "claimed_another_item",
      detail: `${item.kind} ${item.item_id}`,
      item_outcome: `defer_${d.status}`,
    });
  }
  return named(
    await runClaimed(deps, channels, pub, {
      lease,
      epoch: claimed.body.epoch as number,
      itemId: item.item_id,
      unresolved: Array.isArray(claimed.body.unresolved_commits)
        ? (claimed.body.unresolved_commits as string[])
        : [],
      rollbackId,
    }),
  );
}

function clip(plan: ProdRollbackPlan): ProdRollbackPlan {
  const n = PROD_ROLLBACK_MAX_REPORTED;
  return {
    ...plan,
    restore: plan.restore.slice(0, n),
    aggregates: plan.aggregates.slice(0, n),
    held_slugs: plan.held_slugs.slice(0, n),
    refused: plan.refused.slice(0, n),
    hidden_from_readers: plan.hidden_from_readers.slice(0, n),
  };
}

async function runClaimed(
  deps: ProdRollbackDeps,
  channels: readonly Channel[],
  pub: Published,
  job: { lease: string; epoch: number; itemId: string; unresolved: string[]; rollbackId: string },
): Promise<JobOutcome> {
  const { publisher } = deps;
  const log = deps.log ?? (() => {});
  const max = PUBLISHER_LIMITS.maxHeldSlugs;
  /**
   * The item's end. `failed`: the DO marks the record stuck (Vp stays, the
   * hold stays) with one alert, which names what the plan refused (or, with
   * no plan, the error). `retry` past the last attempt ends the same way.
   */
  const end = async (
    outcome: "retry" | "failed",
    error: string,
    detail = "",
    plan?: ProdRollbackPlan,
  ): Promise<JobOutcome> => {
    const told =
      outcome === "retry"
        ? {}
        : plan
          ? { refused: plan.refused.slice(0, max), held_slugs: keepNewestHeld(plan.held_slugs) }
          : { refused: [{ path: "*", reason: detail ? `${error}: ${detail}` : error }] };
    const d = await call(publisher, "done", { lease_id: job.lease, outcome, ...told });
    log(`publisher prod-rollback-job: ${job.itemId} ${outcome} (${error})`);
    const last = outcome === "retry" && d.body.state === "failed";
    return {
      ok: false,
      stage: "job",
      error,
      ...(detail ? { detail } : {}),
      item_outcome:
        d.status !== 200 ? `${outcome}_${errorOf(d)}` : last ? "retries_exhausted" : outcome,
      ...(plan ? { plan: clip(plan) } : {}),
    };
  };
  const defer = async (error: string, detail = ""): Promise<JobOutcome> => {
    const d = await call(publisher, "defer", { lease_id: job.lease, reason: error });
    // #1067: the 30 minutes of waits are over (the record is `stuck`): never "deferred".
    const last = d.body.state === "failed";
    return {
      ok: false,
      stage: "job",
      error,
      ...(detail ? { detail } : {}),
      item_outcome:
        d.status !== 200 ? `deferred_${errorOf(d)}` : last ? "waits_exhausted" : "deferred",
    };
  };
  const newVersionId = deps.newVersionId ?? defaultVersionId(deps.now);
  try {
    return await withPublisherJobToken(
      deps.config,
      "prod_publish",
      { fetch: deps.fetch, nowMs: deps.now() },
      async (token): Promise<JobOutcome> => {
        const client = new ProdCommitClient(deps.fetch, token, deps.config.repo, channels);
        // S6: an earlier attempt's Vr whose develop outcome is unknown is looked up first.
        try {
          if (job.unresolved.length > 0)
            await observeUnresolvedOn(publisher, client, job.lease, job.unresolved, "prod");
        } catch {
          return defer("ref_look_failed");
        }
        // Re-read the record with the lease: an earlier attempt's Vr decides first.
        const again = await call(publisher, "prod_rollback_inspect", {
          rollback_id: job.rollbackId,
          lease_id: job.lease,
        });
        if (again.status !== 200) return end("retry", `inspect_${errorOf(again)}`);
        const ins = parseInspect(again.body, false);
        if (ins === null) return end("retry", "bad_inspect_answer");
        if (ins.toVersionId !== pub.evidence.to_version_id)
          return end("failed", "rollback_target_changed");
        // Committing: its develop update may still land (D-57-37 / #1067 lows) — wait.
        const inFlight = ins.own.find((v) => v.state === "committing");
        if (inFlight) return defer("rollback_version_in_flight", inFlight.version_id);
        // Committed (on develop, not flipped — a stop between the ref update and
        // the flip): a flip is its own lease's only (repair condition 5), so
        // this lease plans on develop as it is — which then serves Vp's bytes:
        // `unchanged` closes the record (no second commit).
        const at = await planAtTip(client, ins, pub);
        const { plan, tip: T } = at;
        if (plan.outcome === "stuck") {
          const d = await call(publisher, "done", {
            lease_id: job.lease,
            outcome: "stuck",
            refused: plan.refused.slice(0, max),
            held_slugs: keepNewestHeld(plan.held_slugs),
          });
          // 409 `stuck_after_commit`: this record's Vr landed and develop changed after it.
          if (d.status !== 200) return end("failed", `stuck_${errorOf(d)}`, "", plan);
          return {
            ok: false,
            stage: "job",
            error: "rollback_stuck",
            item_outcome: "stuck",
            plan: clip(plan),
          };
        }
        if (plan.outcome === "held") {
          const d = await call(publisher, "done", {
            lease_id: job.lease,
            outcome: "held",
            held_slugs: keepNewestHeld(plan.held_slugs),
          });
          if (d.status !== 200) return end("failed", `held_${errorOf(d)}`, "", plan);
          return {
            ok: false,
            stage: "job",
            error: "rollback_held",
            item_outcome: "held",
            plan: clip(plan),
          };
        }
        if (plan.outcome === "unchanged") {
          const d = await call(publisher, "done_internal", {
            lease_id: job.lease,
            outcome: "unchanged",
            tip: T,
            // D-57-37 (4): no cursor yet → no freshness proof, the cursor stays
            // unset and the DO tells it (`prod_cursor_not_advanced`).
            cursor_from: ins.cursor,
          });
          if (d.status !== 200) {
            const code = errorOf(d);
            return end(code === "cursor_moved" ? "retry" : "failed", `unchanged_${code}`);
          }
          return {
            ok: true,
            state: "unchanged",
            tip: T,
            to_version_id: ins.toVersionId,
            version_id:
              typeof d.body.revert_version_id === "string" ? d.body.revert_version_id : null,
            commit_sha: null,
            changed: [],
            themes: plan.themes,
          };
        }
        // D-57-23: T is fresh against the version prod serves now (= Vp after `rollback`).
        // Vr: T + Vp's bytes on the rolled-back theme(s) and the aggregates (re-hashed from the prod bucket).
        const { freshness, changes } = await proveRevert(deps, client, ins, pub, at);
        const evidence: ProdRollbackEvidence = {
          ...pub.evidence,
          rollback_id: job.rollbackId,
          base_tip: T,
        };
        const out = await commitVersionWith(
          publisher,
          client,
          {
            lease_id: job.lease,
            kind: "rollback",
            base_tip: T,
            // One slug or a fixed word: the commit message takes no list.
            label: plan.themes.length === 1 ? plan.themes[0]! : "rollback",
            changes,
            themes: plan.themes,
            gate: undefined,
            cursor_from: ins.cursor,
            // The aggregates are Vp's published bytes (D-57-21), named here as not T's.
            aggregates_unverified: plan.aggregates,
            proofs: { prod_freshness: freshness, rollback_evidence: evidence },
            newVersionId,
            ...(deps.between ? { between: deps.between } : {}),
            writeManifest: (vid, dataCommit) =>
              writeRollbackManifest(deps, pub, {
                versionId: vid,
                rollbackId: job.rollbackId,
                baseTip: T,
                dataCommit,
                epoch: job.epoch,
                queueItemId: job.itemId,
              }),
          },
          { reapplyMax: 0 },
        );
        if (!out.ok) {
          if (out.reason === "ref_update_unknown" || out.reason === "prod_version_in_flight")
            return defer(out.reason, out.version_id ?? "");
          // develop moved between the read and the update: the next call plans on the new T.
          const retry = out.retryable || out.reason === "not_fast_forward";
          return end(retry ? "retry" : "failed", out.reason);
        }
        return flipAndEnd(
          out.version_id,
          T,
          out.commit_sha,
          changes.map((c) => c.path),
          plan.themes,
        );
      },
    );
  } catch (err) {
    const c = codeOf(err);
    return end(c.retryable ? "retry" : "failed", c.code, c.detail);
  }

  async function flipAndEnd(
    versionId: string,
    tip: string,
    commit: string | null,
    changed: string[],
    themes: string[],
  ): Promise<JobOutcome> {
    const f = await flipUntilAnswered(deps, {
      lease_id: job.lease,
      version_id: versionId,
      expected_epoch: job.epoch,
    });
    if (f.status !== 200) {
      // Vr is on develop: the item goes back; the next run finds develop
      // serving Vp's bytes and ends `unchanged` (no second commit).
      return end("retry", `flip_${errorOf(f)}`);
    }
    // The flip ended the record and the item (#1001 1); a `done` after it is a no-op.
    await call(publisher, "done", { lease_id: job.lease, outcome: "done" });
    log(`publisher prod-rollback-job: ${job.itemId} reverted → ${versionId}`);
    return {
      ok: true,
      state: "reverted",
      tip,
      to_version_id: pub.evidence.to_version_id,
      version_id: versionId,
      commit_sha: commit,
      changed,
      themes,
    };
  }
}
