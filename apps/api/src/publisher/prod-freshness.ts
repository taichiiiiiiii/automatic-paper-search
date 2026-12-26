// #963 3 (design 57 D-57-23 ★): the job-side half of the prod channel's
// freshness rule, in the D-57-20 pattern — the Worker's own job compares on
// GitHub and hands the result to the DO as a proof through the internal op
// `register_version_internal`; the DO re-checks the proof against its own
// pointer and the limits (rules.ts `prodFreshnessProblem`) at register,
// ledger, flip and the out-of-lease repair.
//
//   T descends from the prod pointer version's base_tip   compare(pointer_base...T) ahead | identical
//   T is on develop, how far behind its tip               compare(T...develop)  ahead | identical, total_commits
//   how long develop has moved on since T                 committer date of the tip minus T's
//
// Stage 3 has no prod job (STAGE3_CHANNELS = shadow): this is the piece the
// stage-4 Workflow calls before it registers a prod version. Nothing here
// writes to GitHub.

import { DEVELOP_REF, type GitHubReader } from "./commit-client.js";
import { PROD_FRESHNESS_LIMITS, type ProdFreshnessProof } from "./rules.js";

const DEVELOP_BRANCH = DEVELOP_REF.slice("refs/heads/".length);
const SHA1_RE = /^[0-9a-f]{40}$/;

/** A refusal before anything is registered (the job ends the item with this code). */
export class ProdFreshnessRefusal extends Error {
  constructor(
    readonly code:
      | "develop_unreadable"
      | "tip_not_after_pointer"
      | "tip_not_on_develop"
      | "compare_incomplete"
      | "tip_too_far_behind"
      | "tip_too_old",
    readonly detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
  }
}

type Reader = Pick<GitHubReader, "get" | "branchTip">;

function committerMs(commit: unknown): number | null {
  const date = (commit as { commit?: { committer?: { date?: unknown } } } | null)?.commit?.committer
    ?.date;
  if (typeof date !== "string") return null;
  const ms = Date.parse(date);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * The proof for building prod from `tip` while the prod pointer serves a
 * version built from `pointerBase` (null: no pointer version yet; the claim's
 * `pointer_base_tip`). Refuses early with the same limits the DO applies, so
 * an old T never reaches the Container gate or a commit.
 */
export async function proveProdFreshness(
  client: Reader,
  input: { pointerBase: string | null; tip: string },
): Promise<ProdFreshnessProof> {
  const { pointerBase, tip } = input;
  if (!SHA1_RE.test(tip) || (pointerBase !== null && !SHA1_RE.test(pointerBase)))
    throw new TypeError("bad sha");
  if (pointerBase !== null && pointerBase !== tip) {
    const { status, body } = await client.get(`/compare/${pointerBase}...${tip}`, [404]);
    const s = status === 404 ? null : (body as { status?: unknown }).status;
    if (s !== "ahead") throw new ProdFreshnessRefusal("tip_not_after_pointer", pointerBase);
  }
  const head = await client.branchTip(DEVELOP_BRANCH);
  if (head === null) throw new ProdFreshnessRefusal("develop_unreadable");
  if (head === tip)
    return { pointer_base: pointerBase, develop_tip: head, behind_by: 0, behind_ms: 0 };
  const { status, body } = await client.get(`/compare/${tip}...${head}`, [404]);
  if (status === 404) throw new ProdFreshnessRefusal("tip_not_on_develop", tip);
  const b = body as {
    status?: unknown;
    total_commits?: unknown;
    base_commit?: unknown;
    commits?: unknown;
  };
  if (b.status !== "ahead") throw new ProdFreshnessRefusal("tip_not_on_develop", String(b.status));
  const n = b.total_commits;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1)
    throw new ProdFreshnessRefusal("compare_incomplete", "total_commits");
  if (n > PROD_FRESHNESS_LIMITS.maxBehindCommits)
    throw new ProdFreshnessRefusal("tip_too_far_behind", String(n));
  // ≤ maxBehindCommits < 250: the first page lists every commit, the tip among them.
  const commits: unknown[] = Array.isArray(b.commits) ? b.commits : [];
  const headCommit = commits.find((c) => (c as { sha?: unknown } | null)?.sha === head);
  if (commits.length !== n || headCommit === undefined)
    throw new ProdFreshnessRefusal("compare_incomplete", "commits");
  const tipMs = committerMs(b.base_commit);
  const headMs = committerMs(headCommit);
  if (tipMs === null || headMs === null)
    throw new ProdFreshnessRefusal("compare_incomplete", "committer date");
  const behindMs = Math.max(0, headMs - tipMs);
  if (behindMs > PROD_FRESHNESS_LIMITS.maxBehindMs)
    throw new ProdFreshnessRefusal("tip_too_old", String(behindMs));
  return { pointer_base: pointerBase, develop_tip: head, behind_by: n, behind_ms: behindMs };
}
