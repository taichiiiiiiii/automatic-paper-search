/**
 * design 57 §5.7・§8・§10・I11・I12 (#799, stage 3 PR6): the daily check of
 * the App's commits — the after-the-fact detection of D-56-15 b (the App
 * token can write any branch and any path; the code-side guards are in
 * commit-client.ts).
 *
 * Four checks, on both `develop` and `cf/shadow`:
 *   1. every App commit changes only served paths (P), mode 100644;
 *   2. every App commit is in the Publisher ledger (a ledger commit on the
 *      wrong ref, or with other parents than recorded, also counts);
 *   3. the hand-back exception (§8): only a ledger `handback` commit may
 *      touch `data/state`, exactly one file from the fixed table, and it
 *      may touch nothing else;
 *   4. `cf/shadow` still contains the previous day's tip (it is outside
 *      develop's ruleset, so a force-push is possible: §5.6).
 *   5. (#805) every first-parent commit on `cf/shadow` since the previous
 *      run is in the ledger, whoever wrote it (only the Publisher writes
 *      cf/shadow's own line); a diff GitHub truncated (≥ 300 files) and a
 *      walk that could not reach the previous tip are findings too.
 *   6. (#808) `develop` still contains the previous run's develop tip
 *      (compare `diverged`/`behind` = develop was force-pushed or reset).
 *
 * `evaluateDailyCheck` is pure. `collectDailyCheckInput` reads GitHub with
 * a `contents: read` token (§5.7) and never writes. It walks each ref from
 * its tip back to the tip the previous run recorded (#805: not by commit
 * date — `since` trusts a date the committer chooses). What an App commit
 * "changes" is its diff against the base it was built on: the second
 * parent for a two-parent stage-3 commit (`[cf/shadow tip, T]`, §5.3), the
 * only parent otherwise. Other shapes (root, octopus) are findings.
 */

import { isServedRepoPath, SERVED_FILE_MODE } from "@paperpilot/core/served-paths";
import type { GitHubReader } from "./commit-client.js";
import { DEVELOP_REF, STAGE3_REF } from "./commit-client.js";
import { GitHubApiError } from "./github-app.js";
import { HANDBACK_PATHS, type LedgerEntry } from "./rules.js";

export const CHECKED_REFS: readonly string[] = Object.freeze([DEVELOP_REF, STAGE3_REF]);

export interface AppCommitFile {
  path: string;
  status: "added" | "modified" | "removed" | "renamed" | "copied" | "changed" | "unchanged";
  /** Git mode in the commit's tree; null for a removed file. */
  mode: string | null;
  /** The old path of a rename/copy (it changes too). */
  previous_path?: string | null;
}

export interface AppCommit {
  sha: string;
  /** The ref whose history it was found in (`refs/heads/...`). */
  ref: string;
  parents: string[];
  /** The App authored or committed it (false: found only because it is in the ledger). */
  by_app: boolean;
  files: AppCommitFile[];
  /** #805: GitHub's compare lists at most 300 files; at or above that the list may be cut. */
  files_truncated?: boolean;
}

export interface ShadowContinuity {
  previous_tip: string | null;
  current_tip: string | null;
  /** previous_tip is an ancestor of (or equal to) current_tip; null when not compared. */
  contains_previous: boolean | null;
}

export interface DailyCheckInput {
  app_commits: AppCommit[];
  ledger: readonly (Pick<LedgerEntry, "commit_sha" | "kind" | "ref" | "parent_shas"> &
    Partial<Pick<LedgerEntry, "state">>)[];
  shadow: ShadowContinuity;
  /** #805: cf/shadow's first-parent commits since the previous run (tip first). */
  shadow_first_parent?: string[];
  /** #805: a ref whose walk did not reach the previous run's tip. */
  walk_problems?: { ref: string; reason: WalkProblemReason }[];
  /**
   * #808: develop's compare status from the previous develop tip to the
   * current one (`ahead`/`identical` healthy; `diverged`/`behind` = the
   * previous tip is no longer in develop's history). null when not compared.
   */
  develop_continuity?: {
    previous_tip: string;
    current_tip: string;
    status: string | null;
  };
  /** #805: the tips this run walked from; the caller stores them as the next run's anchors. */
  tips?: { develop: string; shadow: string | null };
}

/** #808: `total_commits_missing` — compare gave no `total_commits`, so completeness is unknown. */
export type WalkProblemReason = "anchor_missing" | "too_many_commits" | "total_commits_missing";

export type FindingKind =
  | "path_outside_p"
  | "bad_mode"
  | "unledgered_app_commit"
  | "ledger_ref_mismatch"
  | "ledger_parents_mismatch"
  | "unexpected_commit_shape"
  | "handback_violation"
  | "shadow_rewritten"
  | "develop_rewritten"
  | "shadow_missing"
  | "unledgered_shadow_commit"
  | "diff_truncated"
  | "walk_incomplete"
  | "abandoned_commit_on_ref"
  // Added by daily-run.ts / daily-state.ts, never by evaluateDailyCheck.
  | "findings_truncated"
  | "anchor_reset"
  | "findings_invalid";

export interface DailyFinding {
  /** Stable de-dup key (same problem tomorrow = same key), as in watchdog/checks.ts. */
  key: string;
  kind: FindingKind;
  sha: string | null;
  path: string | null;
  /** Japanese, for the owner (it ends up in the watchdog issue). */
  message: string;
}

const HANDBACK_SET = new Set(Object.values(HANDBACK_PATHS));
const short = (sha: string) => sha.slice(0, 12);
const branchOf = (ref: string) => ref.replace(/^refs\/heads\//, "");

/** FNV-1a (32 bit) as 8 hex digits: a short, stable tag of a long path (not a security hash). */
function hash8(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

const PATH_KEEP = 900;
/**
 * A path longer than `max` becomes its first 900 characters + "…" + the hash of
 * the whole path (so two long paths with one prefix keep different keys, and the
 * result is always within what the DO accepts: 1000 characters).
 */
function clipPath(path: string, max: number): string {
  if (path.length <= max) return path;
  // L3: never cut between the two halves of a surrogate pair.
  const hi = path.charCodeAt(PATH_KEEP - 1);
  const cut = hi >= 0xd800 && hi <= 0xdbff ? PATH_KEEP - 1 : PATH_KEEP;
  return `${path.slice(0, cut)}…${hash8(path)}`;
}

function finding(
  kind: FindingKind,
  sha: string | null,
  path: string | null,
  message: string,
): DailyFinding {
  // #958: the key is stored in the DO and listed in the watchdog issue; keep it one line
  // and bounded (a path of any length must not make the DO refuse the whole run: M1).
  const keyPath = path === null ? "-" : clipPath(path.replace(/[\r\n]/g, "?"), PATH_KEEP);
  return {
    key: `publisher-daily:${kind}:${sha ?? "-"}:${keyPath}`,
    kind,
    sha,
    path: path === null ? null : clipPath(path, 1000),
    message,
  };
}

/** The four checks over already-collected facts. Empty = healthy. */
export function evaluateDailyCheck(input: DailyCheckInput): DailyFinding[] {
  const out: DailyFinding[] = [];
  const ledger = new Map(input.ledger.map((e) => [e.commit_sha, e]));
  const seen = new Set<string>();
  const unledgered = new Set<string>();
  for (const c of input.app_commits) {
    const where = `${branchOf(c.ref)} の ${short(c.sha)}`;
    const entry = ledger.get(c.sha);
    if (c.files_truncated === true) {
      out.push(
        finding(
          "diff_truncated",
          c.sha,
          null,
          `${where}: GitHub の差分が 300 ファイル以上で切れている（パスと mode を全部は確かめられない）`,
        ),
      );
    }
    if (!entry) {
      unledgered.add(c.sha);
      out.push(
        finding(
          "unledgered_app_commit",
          c.sha,
          null,
          `${where}: 台帳に無い GitHub App の commit（Publisher が作っていない書き込み）`,
        ),
      );
    } else {
      if (entry.ref !== c.ref && !seen.has(`ref:${c.sha}`)) {
        seen.add(`ref:${c.sha}`);
        out.push(
          finding(
            "ledger_ref_mismatch",
            c.sha,
            null,
            `${where}: 台帳では ${branchOf(entry.ref)} の commit なのに ${branchOf(c.ref)} の履歴にある`,
          ),
        );
      }
      if (JSON.stringify(entry.parent_shas) !== JSON.stringify(c.parents)) {
        out.push(finding("ledger_parents_mismatch", c.sha, null, `${where}: 親が台帳の記録と違う`));
      }
      // #958 (#952 review low 5): a job already found it NOT on the ref and the
      // DO stopped asking; it landed afterwards (a late ref update).
      if (entry.state === "not_on_ref") {
        out.push(
          finding(
            "abandoned_commit_on_ref",
            c.sha,
            null,
            `${where}: 取りやめた版の commit が後から ref に載った（台帳では ref に無いと確かめ済み。作り直しが要るか確かめる）`,
          ),
        );
      }
    }
    if (c.parents.length === 0 || c.parents.length > 2) {
      out.push(
        finding(
          "unexpected_commit_shape",
          c.sha,
          null,
          `${where}: 親が ${c.parents.length} 個の App の commit（Publisher は 1 個か 2 個しか作らない）`,
        ),
      );
    }
    const handback = entry?.kind === "handback";
    if (handback) {
      const ok =
        c.files.length === 1 &&
        HANDBACK_SET.has(c.files[0]!.path) &&
        c.files[0]!.status !== "removed" &&
        (c.files[0]!.previous_path ?? null) === null &&
        c.files[0]!.mode === SERVED_FILE_MODE;
      if (!ok) {
        out.push(
          finding(
            "handback_violation",
            c.sha,
            null,
            `${where}: 戻しの commit が §8 の表の 1 ファイルだけを書いていない（${c.files
              .map((f) => f.path)
              .join(", ")}）`,
          ),
        );
      }
      continue;
    }
    for (const f of c.files) {
      for (const p of [f.path, f.previous_path ?? null]) {
        if (p === null || isServedRepoPath(p)) continue;
        const why = HANDBACK_SET.has(p)
          ? "（data/state は台帳の handback の commit だけが書ける）"
          : "";
        out.push(
          finding("path_outside_p", c.sha, p, `${where}: 許可の外のパス ${p} を変えた${why}`),
        );
      }
      if (f.status !== "removed" && f.mode !== SERVED_FILE_MODE && isServedRepoPath(f.path)) {
        out.push(
          finding(
            "bad_mode",
            c.sha,
            f.path,
            `${where}: ${f.path} の mode が ${String(f.mode)}（100644 だけを許す）`,
          ),
        );
      }
    }
  }
  for (const sha of input.shadow_first_parent ?? []) {
    if (ledger.has(sha) || unledgered.has(sha)) continue;
    out.push(
      finding(
        "unledgered_shadow_commit",
        sha,
        null,
        `cf/shadow の ${short(sha)}: 台帳に無い commit が cf/shadow の線にある（Publisher 以外の書き込み）`,
      ),
    );
  }
  for (const w of input.walk_problems ?? []) {
    const why =
      w.reason === "anchor_missing"
        ? "前回の先端が見つからない"
        : w.reason === "total_commits_missing"
          ? "GitHub の compare の答えに total_commits が無く、読み切れたか分からない"
          : "前回の先端までの commit が多すぎて読み切れない";
    out.push(
      finding(
        "walk_incomplete",
        null,
        w.ref,
        `${branchOf(w.ref)}: ${why}（この範囲の App の commit を確かめられていない）`,
      ),
    );
  }
  const d = input.develop_continuity;
  if (d && (d.status === "diverged" || d.status === "behind")) {
    out.push(
      finding(
        "develop_rewritten",
        d.current_tip,
        null,
        `develop の先端 ${short(d.current_tip)} が前回の先端 ${short(
          d.previous_tip,
        )} を含まない（compare が ${d.status}。force-push か巻き戻しの疑い）`,
      ),
    );
  }
  const s = input.shadow;
  if (s.previous_tip !== null) {
    if (s.current_tip === null) {
      out.push(
        finding(
          "shadow_missing",
          s.previous_tip,
          null,
          `cf/shadow が消えている（前日の先端 ${short(s.previous_tip)}）`,
        ),
      );
    } else if (s.contains_previous === false) {
      out.push(
        finding(
          "shadow_rewritten",
          s.current_tip,
          null,
          `cf/shadow の先端 ${short(s.current_tip)} が前日の先端 ${short(
            s.previous_tip,
          )} を含まない（force-push の疑い）`,
        ),
      );
    }
  }
  return out;
}

// ------------------------------------------------------------------ I/O

/** GitHub's compare API lists at most this many files (#805). */
export const COMPARE_MAX_FILES = 300;

export interface CollectOptions {
  /**
   * Tips the previous run recorded (`DailyCheckInput.tips`). `develop` is
   * required — on the first run, the develop tip when the App was
   * installed; `shadow` is null until cf/shadow has been seen once.
   *
   * Anchor rule (#808, enforced by `collectDailyCheckInput`): the returned
   * `tips` advance a ref's anchor only when that ref's walk reached the
   * previous anchor completely. A ref with a walk problem (anchor_missing,
   * too_many_commits, total_commits_missing) keeps its previous anchor, so
   * the unchecked range is walked again next run and the `walk_incomplete`
   * finding repeats until an operator resolves it (never silently skipped).
   * When cf/shadow disappears, `tips.shadow` keeps the last non-null tip
   * (never null after it was seen once), so `shadow_missing` repeats and a
   * re-created cf/shadow is compared against the last tip it had. Store the
   * returned `tips` as they are; do not substitute the current branch tips.
   */
  previous_tips: { develop: string; shadow: string | null };
  /** The App's bot login, e.g. `paperpilot-publisher[bot]`. */
  app_bot_login: string;
  ledger: DailyCheckInput["ledger"];
  /** Bound on compare pages per ref (100 commits per page). */
  max_pages?: number;
}

interface ListedCommit {
  sha: string;
  parents: string[];
  author: string | null;
  committer: string | null;
}

const SHA1_RE = /^[0-9a-f]{40}$/;

/**
 * Commits reachable from `head` but not from `base` (GitHub's three-dot
 * compare, paginated). `anchor_missing`: `base` is gone (404).
 */
async function commitsSince(
  gh: GitHubReader,
  base: string,
  head: string,
  maxPages: number,
): Promise<{
  commits: ListedCommit[];
  status: string | null;
  problem: WalkProblemReason | null;
}> {
  const out: ListedCommit[] = [];
  let status: string | null = null;
  for (let page = 1; page <= maxPages; page += 1) {
    const q = new URLSearchParams({ per_page: "100", page: String(page) });
    const res = await gh.get(`/compare/${base}...${head}?${q.toString()}`, [404]);
    if (res.status === 404) return { commits: out, status: null, problem: "anchor_missing" };
    const body = res.body as { status?: unknown; total_commits?: unknown; commits?: unknown };
    if (page === 1) status = typeof body.status === "string" ? body.status : null;
    const items = Array.isArray(body.commits) ? (body.commits as Record<string, unknown>[]) : [];
    for (const it of items) {
      out.push({
        sha: String(it.sha),
        parents: ((it.parents as { sha: string }[] | undefined) ?? []).map((p) => p.sha),
        author: ((it.author as { login?: string } | null) ?? null)?.login ?? null,
        committer: ((it.committer as { login?: string } | null) ?? null)?.login ?? null,
      });
    }
    // #808: without total_commits we cannot tell a complete walk from a cut one.
    if (typeof body.total_commits !== "number") {
      return { commits: out, status, problem: "total_commits_missing" };
    }
    if (out.length >= body.total_commits || items.length === 0) {
      return { commits: out, status, problem: null };
    }
  }
  return { commits: out, status, problem: "too_many_commits" };
}

/** Mode of each path in a commit's tree, walking directory trees (cached by tree sha). */
async function modesAt(
  gh: GitHubReader,
  commitSha: string,
  paths: readonly string[],
  cache: Map<string, Map<string, { mode: string; type: string; sha: string }>>,
): Promise<Map<string, string | null>> {
  const root = (await gh.commit(commitSha)).tree;
  const entries = async (treeSha: string) => {
    let m = cache.get(treeSha);
    if (!m) {
      const { body } = await gh.get(`/git/trees/${treeSha}`);
      m = new Map();
      for (const e of (body as { tree?: Record<string, string>[] }).tree ?? []) {
        m.set(e.path!, { mode: e.mode!, type: e.type!, sha: e.sha! });
      }
      cache.set(treeSha, m);
    }
    return m;
  };
  const out = new Map<string, string | null>();
  for (const path of paths) {
    let tree = root;
    let mode: string | null = null;
    const segs = path.split("/");
    for (let i = 0; i < segs.length; i += 1) {
      const e = (await entries(tree)).get(segs[i]!);
      if (!e) break;
      if (i === segs.length - 1) mode = e.mode;
      else if (e.type === "tree") tree = e.sha;
      else break;
    }
    out.set(path, mode);
  }
  return out;
}

/**
 * Read GitHub for the daily check (contents: read only, #805 asserts it).
 * Each ref is walked from its tip back to the previous run's tip; the
 * returned `tips` are the next run's `previous_tips`.
 */
export async function collectDailyCheckInput(
  gh: GitHubReader,
  opts: CollectOptions,
): Promise<DailyCheckInput> {
  if (gh.scope !== "read") throw new TypeError("the daily check needs a contents: read token");
  const prev = opts.previous_tips;
  if (!SHA1_RE.test(prev.develop))
    throw new TypeError("previous_tips.develop must be a commit sha");
  if (prev.shadow !== null && !SHA1_RE.test(prev.shadow)) {
    throw new TypeError("previous_tips.shadow must be a commit sha or null");
  }
  const maxPages = opts.max_pages ?? 10;
  const ledgerShas = new Set(opts.ledger.map((e) => e.commit_sha));
  const walkProblems: NonNullable<DailyCheckInput["walk_problems"]> = [];

  const developTip = await gh.branchTip(branchOf(DEVELOP_REF));
  if (developTip === null) throw new GitHubApiError("develop does not exist", 404, false);
  const shadowTip = await gh.branchTip(branchOf(STAGE3_REF));

  // develop: everything since the previous develop tip.
  let developNew: ListedCommit[] = [];
  let developStatus: string | null = "identical";
  if (developTip !== prev.develop) {
    const r = await commitsSince(gh, prev.develop, developTip, maxPages);
    developNew = r.commits;
    developStatus = r.status;
    if (r.problem) walkProblems.push({ ref: DEVELOP_REF, reason: r.problem });
  }
  // cf/shadow: since its previous tip (or, before it was first seen / when
  // that tip is gone, since the previous develop tip).
  let shadowNew: ListedCommit[] = [];
  let contains: boolean | null = null;
  if (shadowTip !== null) {
    let anchorDone = false;
    if (prev.shadow !== null) {
      if (shadowTip === prev.shadow) {
        contains = true;
        anchorDone = true;
      } else {
        const r = await commitsSince(gh, prev.shadow, shadowTip, maxPages);
        // 404: yesterday's tip is no longer reachable (rewritten and collected).
        contains = r.status === "ahead" || r.status === "identical";
        if (r.problem !== "anchor_missing") {
          shadowNew = r.commits;
          anchorDone = true;
          if (r.problem) walkProblems.push({ ref: STAGE3_REF, reason: r.problem });
        }
      }
    }
    if (!anchorDone) {
      const r = await commitsSince(gh, prev.develop, shadowTip, maxPages);
      shadowNew = r.commits;
      if (r.problem) walkProblems.push({ ref: STAGE3_REF, reason: r.problem });
    }
  }

  // cf/shadow's own line: first parents from the tip, down to the previous
  // tip or to develop's history (the first shadow commit's first parent).
  const developSet = new Set(developNew.map((c) => c.sha));
  const shadowById = new Map(shadowNew.map((c) => [c.sha, c]));
  const firstParent: string[] = [];
  let at: string | undefined = shadowTip ?? undefined;
  while (at !== undefined && shadowById.has(at) && !developSet.has(at)) {
    firstParent.push(at);
    at = shadowById.get(at)!.parents[0];
  }

  const appCommits: AppCommit[] = [];
  const treeCache = new Map<string, Map<string, { mode: string; type: string; sha: string }>>();
  const listed = new Set<string>();
  const walks: [string, ListedCommit[]][] = [
    [DEVELOP_REF, developNew],
    [STAGE3_REF, shadowNew],
  ];
  for (const [ref, commits] of walks) {
    for (const c of commits) {
      // cf/shadow's history contains develop's (second parents): report each commit once,
      // under develop when it is reachable from there.
      if (listed.has(c.sha)) continue;
      listed.add(c.sha);
      const byApp = c.author === opts.app_bot_login || c.committer === opts.app_bot_login;
      if (!byApp && !ledgerShas.has(c.sha)) continue;
      let files: AppCommitFile[] = [];
      let truncated = false;
      const base = c.parents.length === 2 ? c.parents[1] : c.parents[0];
      if (base !== undefined && c.parents.length <= 2) {
        const { body } = await gh.get(`/compare/${base}...${c.sha}`);
        const rawFiles = (body as { files?: Record<string, unknown>[] }).files ?? [];
        truncated = rawFiles.length >= COMPARE_MAX_FILES;
        const raw = rawFiles.map((f) => ({
          path: String(f.filename),
          status: String(f.status) as AppCommitFile["status"],
          previous_path: typeof f.previous_filename === "string" ? f.previous_filename : null,
        }));
        const modes = await modesAt(
          gh,
          c.sha,
          raw.filter((f) => f.status !== "removed").map((f) => f.path),
          treeCache,
        );
        files = raw.map((f) => ({
          ...f,
          mode: f.status === "removed" ? null : (modes.get(f.path) ?? null),
        }));
      }
      const commit: AppCommit = { sha: c.sha, ref, parents: c.parents, by_app: byApp, files };
      if (truncated) commit.files_truncated = true;
      appCommits.push(commit);
    }
  }
  // #808: a ref with a walk problem keeps its previous anchor; a vanished
  // cf/shadow keeps its last non-null tip.
  const problemRefs = new Set(walkProblems.map((w) => w.ref));
  const nextTips = {
    develop: problemRefs.has(DEVELOP_REF) ? prev.develop : developTip,
    shadow: shadowTip === null || problemRefs.has(STAGE3_REF) ? prev.shadow : shadowTip,
  };
  return {
    app_commits: appCommits,
    ledger: opts.ledger,
    shadow: {
      previous_tip: prev.shadow,
      current_tip: shadowTip,
      contains_previous: contains,
    },
    shadow_first_parent: firstParent,
    walk_problems: walkProblems,
    develop_continuity: {
      previous_tip: prev.develop,
      current_tip: developTip,
      status: developStatus,
    },
    tips: nextTips,
  };
}
