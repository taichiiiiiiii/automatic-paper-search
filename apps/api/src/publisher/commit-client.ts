/**
 * design 57 §5.3 (#799, stage 3 PR6): the Publisher's commit client — Git
 * Data API, one installation token per job (github-app.ts).
 *
 *   1. tree items for the changed served files only (`base_tree` = T's
 *      tree, `content` inline, a blob first when large, `sha: null` deletes)
 *   2. a commit: parents `[cf/shadow tip, T]` in stage 3, message
 *      `data(publisher): <kind> <slug|ingest> (<version id>)`
 *   3. (caller) ledger `created`            — prepare_commit, PR4 rules
 *   4. (caller) manifest to R2, verified    — §5.1 step 9, BEFORE step 5
 *   5. the ref update, `force: false`; not a fast-forward → `not_fast_forward`
 *      (the Workflow follows §5.4)
 *
 * Stage 3 only ever writes `refs/heads/cf/shadow` (§5.7): the ref is a
 * module constant, not a parameter, and every write goes through
 * `assertStage3Write`, which refuses any other ref path. The App CAN push
 * to develop (`contents: write` cannot be limited to a branch), so this is
 * the code-side guard; the daily check (daily-check.ts) is the after-the-
 * fact one.
 *
 * Allow-list (§5.3, §8): every tree item is in P (`isServedRepoPath`, the
 * one definition), mode 100644, at most 20 MiB, no `..`/absolute/empty
 * segments. The only exception is a `handback` job: exactly one file, from
 * the fixed §8 table (`HANDBACK_PATHS`), never a deletion.
 *
 * When `cf/shadow` does not exist yet (§5.6: "the App creates the ref"),
 * the first commit's parents are `[first parent of T, T]` and the ref is
 * created pointing at it; that keeps two distinct parents with T second,
 * which PR4's ledger rule (`parent_is_not_base_tip`) requires.
 */

import {
  isServedRepoPath,
  SERVED_FILE_MODE,
  SERVED_MAX_FILE_BYTES,
} from "@paperpilot/core/served-paths";
import {
  assertRepoId,
  type FetchLike,
  GitHubApiError,
  githubRequest,
  type InstallationToken,
  type RepoId,
} from "./github-app.js";
import { CHANNEL_REF, HANDBACK_PATHS, type JobKind } from "./rules.js";

/** The only ref stage 3 writes (§5.3 step 5, §5.7). Same value as the shadow channel's ledger ref. */
export const STAGE3_REF = CHANNEL_REF.shadow;
/** Read-only in stage 3: the base tip T is read from here, never written. */
export const DEVELOP_REF = "refs/heads/develop";

const STAGE3_BRANCH = STAGE3_REF.slice("refs/heads/".length);
const STAGE3_REF_API_PATH = `/git/refs/heads/${STAGE3_BRANCH}`;

/** POST endpoints that only create objects (no ref moves), relative to `/repos/<o>/<r>`. */
const OBJECT_WRITE_PATHS: readonly string[] = Object.freeze([
  "/git/blobs",
  "/git/trees",
  "/git/commits",
]);

/**
 * Files at or above this size are sent as a blob first (§5.3 step 1). The
 * tree `content` size limit is not documented (§15), so this is
 * conservative; the biggest theme `lineage.json` today is well below 20 MiB.
 */
export const INLINE_CONTENT_MAX_BYTES = 512 * 1024;

const SHA1_RE = /^[0-9a-f]{40}$/;
const VERSION_ID_RE = /^v-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6}$/;
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

/** One served file of the new tree: text bytes, or null to delete it. */
export interface FileChange {
  path: string;
  content: string | null;
}

export class AllowListError extends Error {
  constructor(readonly problems: string[]) {
    super(`publisher allow-list refused the tree: ${problems.join("; ")}`);
    this.name = "AllowListError";
  }
}

/** A write aimed at anything but cf/shadow (a bug, never a runtime choice). */
export class RefGuardError extends Error {
  constructor(path: string) {
    super(`stage 3 writes only ${STAGE3_REF}; refused ${path}`);
    this.name = "RefGuardError";
  }
}

function safeRepoPath(path: string): boolean {
  if (path.length === 0 || path.length > 512) return false;
  if (path.startsWith("/") || path.endsWith("/") || path.includes("\\")) return false;
  return path.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;

/**
 * §5.3 allow-list + §8 hand-back exception. Empty = allowed. Every file is
 * written with mode 100644 (the client never sets another mode).
 */
export function allowListProblems(kind: JobKind, changes: readonly FileChange[]): string[] {
  const problems: string[] = [];
  // #968 (PR8e-3c-2): an ingest commits T's own tree (the diff is against
  // cf/shadow, not T), so it may change nothing relative to T. #999: so does
  // the stage-3 rollback's Vr (T's tree as the ingest form gated it).
  if (changes.length === 0 && kind !== "ingest" && kind !== "rollback")
    problems.push("no changes (§5.1 step 7: do not commit)");
  const seen = new Set<string>();
  for (const c of changes) {
    if (typeof c.path !== "string" || !safeRepoPath(c.path)) {
      problems.push(`unsafe path ${JSON.stringify(c.path)}`);
      continue;
    }
    if (seen.has(c.path)) problems.push(`duplicate path ${c.path}`);
    seen.add(c.path);
    if (c.content !== null && typeof c.content !== "string") {
      problems.push(`${c.path}: content must be text or null`);
      continue;
    }
    if (c.content !== null && utf8Bytes(c.content) > SERVED_MAX_FILE_BYTES) {
      problems.push(`${c.path}: larger than ${SERVED_MAX_FILE_BYTES} bytes`);
    }
    if (kind === "handback") continue;
    if (!isServedRepoPath(c.path)) problems.push(`${c.path}: not in the served-path set P`);
  }
  if (kind === "handback") {
    const allowed = new Set(Object.values(HANDBACK_PATHS));
    if (changes.length !== 1) problems.push("handback commits exactly one file (§8)");
    for (const c of changes) {
      if (!allowed.has(c.path)) problems.push(`${c.path}: not a hand-back path (§8)`);
      if (c.content === null) problems.push(`${c.path}: hand-back never deletes`);
    }
  }
  return problems;
}

/** §5.3 step 2's message. `label` is the theme slug, or `ingest`. */
export function commitMessage(kind: JobKind, label: string, versionId: string): string {
  if (!LABEL_RE.test(label)) throw new TypeError(`bad commit label ${JSON.stringify(label)}`);
  if (!VERSION_ID_RE.test(versionId)) throw new TypeError(`bad version id ${versionId}`);
  return `data(publisher): ${kind} ${label} (${versionId})`;
}

/** #1058: shared with the prod client (prod-commit.ts). */
export function base64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

export function asSha(v: unknown, what: string): string {
  if (typeof v !== "string" || !SHA1_RE.test(v)) {
    throw new GitHubApiError(`unexpected ${what} in GitHub response`, 0, false);
  }
  return v;
}

/** Read-only REST access (the daily check's `contents: read` token, and the reads of a commit job). */
export class GitHubReader {
  protected readonly base: string;

  constructor(
    protected readonly fetchImpl: FetchLike,
    protected readonly token: InstallationToken,
    readonly repo: RepoId,
  ) {
    assertRepoId(repo);
    this.base = `/repos/${repo.owner}/${repo.repo}`;
  }

  protected get auth(): string {
    return `token ${this.token.token}`;
  }

  /** The permission the token was asked for (§5.7). */
  get scope(): InstallationToken["scope"] {
    return this.token.scope;
  }

  async get(path: string, allow: readonly number[] = []) {
    return githubRequest(this.fetchImpl, this.auth, "GET", `${this.base}${path}`, undefined, allow);
  }

  /** Tip of `refs/heads/<branch>`, or null when the branch does not exist. */
  async branchTip(branch: string): Promise<string | null> {
    if (!safeRepoPath(branch)) throw new TypeError("bad branch");
    const { status, body } = await this.get(`/git/ref/heads/${branch}`, [404]);
    if (status === 404) return null;
    return asSha((body as { object?: { sha?: unknown } }).object?.sha, "ref sha");
  }

  async commit(sha: string): Promise<{ sha: string; tree: string; parents: string[] }> {
    const { body } = await this.get(`/git/commits/${asSha(sha, "commit sha")}`);
    const b = body as { tree?: { sha?: unknown }; parents?: { sha?: unknown }[] };
    return {
      sha,
      tree: asSha(b.tree?.sha, "tree sha"),
      parents: (b.parents ?? []).map((p) => asSha(p.sha, "parent sha")),
    };
  }
}

export interface BuiltCommit {
  commit_sha: string;
  /** `[cf/shadow tip, T]`, or `[T^1, T]` when cf/shadow does not exist yet. */
  parent_shas: [string, string];
  tree_sha: string;
  /** cf/shadow did not exist: the ref update creates it. */
  create_ref: boolean;
  message: string;
  /** Blob requests made for large files (§5.3: "+1 per large blob"). */
  blobs: number;
}

export type RefUpdate =
  | { ok: true; ref: string; sha: string }
  | {
      ok: false;
      /** §5.4 (tip moved) / a first commit raced another / cf/shadow was deleted meanwhile. */
      reason: "not_fast_forward" | "ref_already_exists" | "ref_missing";
    };

/**
 * Every write of the client goes through here (#805): an exact allow-list,
 * compared for equality against the repository's API base — never a
 * suffix/regex test, so a nested refs path, a query string, `/contents`,
 * `/merges` or any other write endpoint is refused.
 *
 *   POST  <base>/git/blobs | /git/trees | /git/commits   (objects only)
 *   POST  <base>/git/refs   with body.ref === STAGE3_REF  (first commit)
 *   PATCH <base>/git/refs/heads/cf/shadow  with body.force === false (#808)
 */
export function assertStage3Write(
  base: string,
  method: string,
  path: string,
  body?: unknown,
): void {
  if (method === "POST") {
    if (OBJECT_WRITE_PATHS.some((p) => path === `${base}${p}`)) return;
    if (path === `${base}/git/refs`) {
      const ref =
        typeof body === "object" && body !== null ? (body as { ref?: unknown }).ref : undefined;
      if (ref === STAGE3_REF) return;
      throw new RefGuardError(`${path} ref=${typeof ref === "string" ? ref : String(ref)}`);
    }
  }
  if (method === "PATCH" && path === `${base}${STAGE3_REF_API_PATH}`) {
    // #808: a fast-forward only — a missing or truthy `force` is refused.
    const force =
      typeof body === "object" && body !== null ? (body as { force?: unknown }).force : undefined;
    if (force === false) return;
    throw new RefGuardError(`${method} ${path} force=${String(force)}`);
  }
  throw new RefGuardError(`${method} ${path}`);
}

/**
 * The stage-3 commit client: commit objects on top of T, ref updates on
 * `cf/shadow` only. Needs a `contents: write` token.
 */
export class Stage3CommitClient extends GitHubReader {
  readonly ref = STAGE3_REF;

  constructor(fetchImpl: FetchLike, token: InstallationToken, repo: RepoId) {
    super(fetchImpl, token, repo);
    if (token.scope !== "write") throw new TypeError("a commit job needs a contents: write token");
  }

  private async write(method: "POST" | "PATCH", path: string, body: unknown, allow: number[] = []) {
    assertStage3Write(this.base, method, `${this.base}${path}`, body);
    return githubRequest(this.fetchImpl, this.auth, method, `${this.base}${path}`, body, allow);
  }

  /**
   * §5.3 steps 1–2: build commit X on top of T (not on the ref yet). The
   * caller records X in the ledger and writes the manifest BEFORE
   * `updateRef` (§5.1 steps 8–10).
   */
  async createCommit(req: {
    kind: JobKind;
    /** T: the develop commit the bytes were rebuilt from. */
    base_tip: string;
    label: string;
    version_id: string;
    changes: readonly FileChange[];
  }): Promise<BuiltCommit> {
    const problems = allowListProblems(req.kind, req.changes);
    if (problems.length > 0) throw new AllowListError(problems);
    const message = commitMessage(req.kind, req.label, req.version_id);
    const base = await this.commit(asSha(req.base_tip, "base tip"));
    const shadowTip = await this.branchTip(STAGE3_BRANCH);
    let first: string;
    if (shadowTip === null) {
      const t1 = base.parents[0];
      if (t1 === undefined) throw new TypeError("T has no parent: cannot start cf/shadow");
      first = t1;
    } else {
      if (shadowTip === base.sha) {
        throw new TypeError("cf/shadow tip equals T: no two distinct parents");
      }
      first = shadowTip;
    }
    let blobs = 0;
    const tree: Record<string, unknown>[] = [];
    for (const c of [...req.changes].sort((a, b) => (a.path < b.path ? -1 : 1))) {
      const item = { path: c.path, mode: SERVED_FILE_MODE, type: "blob" };
      if (c.content === null) {
        tree.push({ ...item, sha: null });
      } else if (utf8Bytes(c.content) >= INLINE_CONTENT_MAX_BYTES) {
        const { body } = await this.write("POST", "/git/blobs", {
          content: base64Utf8(c.content),
          encoding: "base64",
        });
        blobs += 1;
        tree.push({ ...item, sha: asSha((body as { sha?: unknown }).sha, "blob sha") });
      } else {
        tree.push({ ...item, content: c.content });
      }
    }
    // #968: an ingest with no change relative to T commits T's tree as it is.
    let treeSha = base.tree;
    if (tree.length > 0) {
      const treeRes = await this.write("POST", "/git/trees", { base_tree: base.tree, tree });
      treeSha = asSha((treeRes.body as { sha?: unknown }).sha, "tree sha");
    }
    const parents: [string, string] = [first, base.sha];
    const commitRes = await this.write("POST", "/git/commits", {
      message,
      tree: treeSha,
      parents,
    });
    return {
      commit_sha: asSha((commitRes.body as { sha?: unknown }).sha, "commit sha"),
      parent_shas: parents,
      tree_sha: treeSha,
      create_ref: shadowTip === null,
      message,
      blobs,
    };
  }

  /**
   * §5.3 step 5: move cf/shadow to X, never forced. GitHub answers 422 when
   * the update is not a fast-forward (another commit landed: §5.4) or, for a
   * first commit, when the ref was created meanwhile.
   */
  async updateRef(commit: Pick<BuiltCommit, "commit_sha" | "create_ref">): Promise<RefUpdate> {
    const sha = asSha(commit.commit_sha, "commit sha");
    if (commit.create_ref) {
      const { status, body } = await this.write(
        "POST",
        "/git/refs",
        { ref: STAGE3_REF, sha },
        [422],
      );
      if (status === 422) {
        // #805: only "already exists" is the race of §5.6; anything else
        // (e.g. "Object does not exist") is a bug, not retried.
        const message = String((body as { message?: unknown } | null)?.message ?? "");
        if (/reference already exists/i.test(message)) {
          return { ok: false, reason: "ref_already_exists" };
        }
        throw new GitHubApiError(
          `POST ${STAGE3_REF}: HTTP 422 (${message.slice(0, 200)})`,
          422,
          false,
          message,
        );
      }
      return refAnswer("POST", body, sha);
    }
    const { status, body } = await this.write(
      "PATCH",
      `/git/refs/heads/${STAGE3_BRANCH}`,
      { sha, force: false },
      [422],
    );
    if (status === 422) {
      const message = String((body as { message?: unknown } | null)?.message ?? "");
      if (/fast.?forward/i.test(message)) return { ok: false, reason: "not_fast_forward" };
      if (/reference does not exist/i.test(message)) return { ok: false, reason: "ref_missing" };
      throw new GitHubApiError(
        `PATCH ${STAGE3_REF}: HTTP 422 (${message.slice(0, 200)})`,
        422,
        false,
        message,
      );
    }
    return refAnswer("PATCH", body, sha);
  }
}

/**
 * #958 (#952 review low 3): a 2xx ref answer must name the sha that was
 * sent (`object.sha`). Anything else is not GitHub's refusal, so the caller
 * treats it like a lost answer (`ref_update_unknown`, S6) — the ref may or
 * may not have moved.
 */
function refAnswer(method: string, body: unknown, sha: string): RefUpdate {
  const got = (body as { object?: { sha?: unknown } } | null)?.object?.sha;
  if (got !== sha) {
    throw new TypeError(`${method} ${STAGE3_REF}: the answer does not name the commit sent`);
  }
  return { ok: true, ref: STAGE3_REF, sha };
}
