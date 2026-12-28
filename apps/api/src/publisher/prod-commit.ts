/**
 * #1058 (design 57 §19.7.5, stage 4): the prod channel's commit client.
 * The same Git Data API steps as the stage-3 client (commit-client.ts), on
 * the prod channel's own ref, with the stage-4 shape of §5.3:
 *
 *   tree items for the changed served files only (`base_tree` = T's tree)
 *   commit X with ONE parent, T           (the DO's ledger rule for prod)
 *   ref update of refs/heads/develop, `force: false`, never a ref creation
 *
 * CLOSED while prod is closed. Constructing the client throws
 * (`ProdClosedError`) unless the channels it is given include `prod`, and
 * every write re-checks the same (`assertProdWrite`). The channels are a
 * constructor argument, never read from the env, a secret or a request: the
 * only caller is the prod publish job (prod-publish.ts), whose default is the
 * DO's `STAGE3_CHANNELS` (shadow only) and which no route, queue handler or
 * alarm calls (prodClosed1054.test.ts / prodPublish1058.test.ts pin both).
 * Opening prod is a reviewed code change (design 57 §19.7.5 list).
 *
 * Allowed writes (exact equality against the repository's API base):
 *   POST  <base>/git/blobs | /git/trees | /git/commits   (objects only)
 *   PATCH <base>/git/refs/heads/develop  with body.force === false
 */

import { SERVED_FILE_MODE } from "@paperpilot/core/served-paths";
import {
  AllowListError,
  allowListProblems,
  asSha,
  base64Utf8,
  commitMessage,
  type FileChange,
  GitHubReader,
  INLINE_CONTENT_MAX_BYTES,
  type RefUpdate,
} from "./commit-client.js";
import {
  type FetchLike,
  GitHubApiError,
  githubRequest,
  type InstallationToken,
  type RepoId,
} from "./github-app.js";
import { CHANNEL_REF, type Channel, type JobKind } from "./rules.js";

/** The prod channel's ref (the DO's ledger ref for prod). */
export const PROD_REF = CHANNEL_REF.prod;
const PROD_BRANCH = PROD_REF.slice("refs/heads/".length);
const PROD_REF_API_PATH = `/git/refs/heads/${PROD_BRANCH}`;
const OBJECT_WRITE_PATHS: readonly string[] = Object.freeze([
  "/git/blobs",
  "/git/trees",
  "/git/commits",
]);

/** The prod channel is not open: nothing is written (a code state, never a runtime choice). */
export class ProdClosedError extends Error {
  constructor(what: string) {
    super(`the prod channel is closed; refused ${what}`);
    this.name = "ProdClosedError";
  }
}

/** A write aimed at anything but the objects and a fast-forward of develop. */
export class ProdRefGuardError extends Error {
  constructor(what: string) {
    super(`the prod client writes only ${PROD_REF} (fast-forward); refused ${what}`);
    this.name = "ProdRefGuardError";
  }
}

const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;

/** Every write of the prod client goes through here (closed first, then the exact allow-list). */
export function assertProdWrite(
  base: string,
  method: string,
  path: string,
  body: unknown,
  channels: readonly Channel[],
): void {
  if (!channels.includes("prod")) throw new ProdClosedError(`${method} ${path}`);
  if (method === "POST" && OBJECT_WRITE_PATHS.some((p) => path === `${base}${p}`)) return;
  if (method === "PATCH" && path === `${base}${PROD_REF_API_PATH}`) {
    const force =
      typeof body === "object" && body !== null ? (body as { force?: unknown }).force : undefined;
    if (force === false) return;
    throw new ProdRefGuardError(`${method} ${path} force=${String(force)}`);
  }
  throw new ProdRefGuardError(`${method} ${path}`);
}

export interface ProdBuiltCommit {
  commit_sha: string;
  /** `[T]`: the DO's ledger rule for a non-shadow channel. */
  parent_shas: [string];
  tree_sha: string;
  /** Never: develop always exists; the client never creates a ref. */
  create_ref: false;
  message: string;
  blobs: number;
}

export class ProdCommitClient extends GitHubReader {
  readonly ref = PROD_REF;

  constructor(
    fetchImpl: FetchLike,
    token: InstallationToken,
    repo: RepoId,
    private readonly channels: readonly Channel[],
  ) {
    super(fetchImpl, token, repo);
    if (!channels.includes("prod")) throw new ProdClosedError("the prod commit client");
    if (token.scope !== "write") throw new TypeError("a commit job needs a contents: write token");
  }

  private async write(method: "POST" | "PATCH", path: string, body: unknown, allow: number[] = []) {
    assertProdWrite(this.base, method, `${this.base}${path}`, body, this.channels);
    return githubRequest(this.fetchImpl, this.auth, method, `${this.base}${path}`, body, allow);
  }

  /** Commit X on T (one parent). The caller records X in the ledger and writes the manifest first. */
  async createCommit(req: {
    kind: JobKind;
    base_tip: string;
    label: string;
    version_id: string;
    changes: readonly FileChange[];
  }): Promise<ProdBuiltCommit> {
    const problems = allowListProblems(req.kind, req.changes);
    if (problems.length > 0) throw new AllowListError(problems);
    const message = commitMessage(req.kind, req.label, req.version_id);
    const base = await this.commit(asSha(req.base_tip, "base tip"));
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
    if (tree.length === 0) throw new TypeError("a prod publish commits at least one change");
    const treeRes = await this.write("POST", "/git/trees", { base_tree: base.tree, tree });
    const treeSha = asSha((treeRes.body as { sha?: unknown }).sha, "tree sha");
    const parents: [string] = [base.sha];
    const commitRes = await this.write("POST", "/git/commits", {
      message,
      tree: treeSha,
      parents,
    });
    return {
      commit_sha: asSha((commitRes.body as { sha?: unknown }).sha, "commit sha"),
      parent_shas: parents,
      tree_sha: treeSha,
      create_ref: false,
      message,
      blobs,
    };
  }

  /** Move develop to X, never forced. 422 not-a-fast-forward = develop moved past T. */
  async updateRef(commit: { commit_sha: string; create_ref: boolean }): Promise<RefUpdate> {
    if (commit.create_ref) throw new ProdRefGuardError("a ref creation");
    const sha = asSha(commit.commit_sha, "commit sha");
    const { status, body } = await this.write(
      "PATCH",
      PROD_REF_API_PATH,
      { sha, force: false },
      [422],
    );
    if (status === 422) {
      const message = String((body as { message?: unknown } | null)?.message ?? "");
      if (/fast.?forward/i.test(message)) return { ok: false, reason: "not_fast_forward" };
      if (/reference does not exist/i.test(message)) return { ok: false, reason: "ref_missing" };
      throw new GitHubApiError(
        `PATCH ${PROD_REF}: HTTP 422 (${message.slice(0, 200)})`,
        422,
        false,
        message,
      );
    }
    // A 2xx must name the sha sent; anything else is a lost answer (S6).
    const got = (body as { object?: { sha?: unknown } } | null)?.object?.sha;
    if (got !== sha)
      throw new TypeError(`PATCH ${PROD_REF}: the answer does not name the commit sent`);
    return { ok: true, ref: PROD_REF, sha };
  }
}
