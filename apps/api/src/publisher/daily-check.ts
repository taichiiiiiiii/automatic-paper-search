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
 *
 * `evaluateDailyCheck` is pure. `collectDailyCheckInput` reads GitHub with
 * a `contents: read` token (§5.7) and never writes. What an App commit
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
}

export interface ShadowContinuity {
  previous_tip: string | null;
  current_tip: string | null;
  /** previous_tip is an ancestor of (or equal to) current_tip; null when not compared. */
  contains_previous: boolean | null;
}

export interface DailyCheckInput {
  app_commits: AppCommit[];
  ledger: readonly Pick<LedgerEntry, "commit_sha" | "kind" | "ref" | "parent_shas">[];
  shadow: ShadowContinuity;
}

export type FindingKind =
  | "path_outside_p"
  | "bad_mode"
  | "unledgered_app_commit"
  | "ledger_ref_mismatch"
  | "ledger_parents_mismatch"
  | "unexpected_commit_shape"
  | "handback_violation"
  | "shadow_rewritten"
  | "shadow_missing";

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

function finding(
  kind: FindingKind,
  sha: string | null,
  path: string | null,
  message: string,
): DailyFinding {
  return { key: `publisher-daily:${kind}:${sha ?? "-"}:${path ?? "-"}`, kind, sha, path, message };
}

/** The four checks over already-collected facts. Empty = healthy. */
export function evaluateDailyCheck(input: DailyCheckInput): DailyFinding[] {
  const out: DailyFinding[] = [];
  const ledger = new Map(input.ledger.map((e) => [e.commit_sha, e]));
  const seen = new Set<string>();
  for (const c of input.app_commits) {
    const where = `${branchOf(c.ref)} の ${short(c.sha)}`;
    const entry = ledger.get(c.sha);
    if (!entry) {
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

export interface CollectOptions {
  /** ISO time: commits since then are listed (the check runs daily; give it some overlap). */
  since: string;
  /** The App's bot login, e.g. `paperpilot-publisher[bot]`. */
  app_bot_login: string;
  ledger: DailyCheckInput["ledger"];
  /** cf/shadow tip recorded by yesterday's run (null on the first run). */
  previous_shadow_tip: string | null;
  /** Bound on listed commits per ref (100 per page). */
  max_pages?: number;
}

interface ListedCommit {
  sha: string;
  parents: string[];
  author: string | null;
  committer: string | null;
}

async function listCommits(
  gh: GitHubReader,
  branch: string,
  since: string,
  maxPages: number,
): Promise<{ commits: ListedCommit[]; exists: boolean }> {
  const out: ListedCommit[] = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const q = new URLSearchParams({ sha: branch, since, per_page: "100", page: String(page) });
    const { status, body } = await gh.get(`/commits?${q.toString()}`, [404, 409]);
    // 404: no such branch; 409: empty repository.
    if (status === 404 || status === 409) return { commits: out, exists: false };
    const items = Array.isArray(body) ? body : [];
    for (const it of items as Record<string, unknown>[]) {
      out.push({
        sha: String(it.sha),
        parents: ((it.parents as { sha: string }[] | undefined) ?? []).map((p) => p.sha),
        author: ((it.author as { login?: string } | null) ?? null)?.login ?? null,
        committer: ((it.committer as { login?: string } | null) ?? null)?.login ?? null,
      });
    }
    if (items.length < 100) return { commits: out, exists: true };
  }
  throw new GitHubApiError(
    `more than ${maxPages * 100} commits on ${branch} since ${since}`,
    0,
    false,
  );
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
 * Read GitHub for the daily check (contents: read). Returns the input for
 * `evaluateDailyCheck` plus today's cf/shadow tip, which the caller stores
 * as tomorrow's `previous_shadow_tip`.
 */
export async function collectDailyCheckInput(
  gh: GitHubReader,
  opts: CollectOptions,
): Promise<DailyCheckInput> {
  const ledgerShas = new Set(opts.ledger.map((e) => e.commit_sha));
  const appCommits: AppCommit[] = [];
  const treeCache = new Map<string, Map<string, { mode: string; type: string; sha: string }>>();
  const listed = new Set<string>();
  for (const ref of CHECKED_REFS) {
    const branch = branchOf(ref);
    const { commits } = await listCommits(gh, branch, opts.since, opts.max_pages ?? 10);
    for (const c of commits) {
      // cf/shadow's history contains develop's (second parents): report each commit once,
      // under develop when it is reachable from there.
      if (listed.has(c.sha)) continue;
      listed.add(c.sha);
      const byApp = c.author === opts.app_bot_login || c.committer === opts.app_bot_login;
      if (!byApp && !ledgerShas.has(c.sha)) continue;
      let files: AppCommitFile[] = [];
      const base = c.parents.length === 2 ? c.parents[1] : c.parents[0];
      if (base !== undefined && c.parents.length <= 2) {
        const { body } = await gh.get(`/compare/${base}...${c.sha}`);
        const raw = ((body as { files?: Record<string, unknown>[] }).files ?? []).map((f) => ({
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
      appCommits.push({ sha: c.sha, ref, parents: c.parents, by_app: byApp, files });
    }
  }
  const current = await gh.branchTip(branchOf(STAGE3_REF));
  let contains: boolean | null = null;
  if (opts.previous_shadow_tip !== null && current !== null) {
    if (current === opts.previous_shadow_tip) contains = true;
    else {
      const { status, body } = await gh.get(
        `/compare/${opts.previous_shadow_tip}...${current}`,
        [404],
      );
      // 404: yesterday's tip is no longer reachable (rewritten and collected).
      const st = status === 404 ? null : (body as { status?: string }).status;
      contains = st === "ahead" || st === "identical";
    }
  }
  return {
    app_commits: appCommits,
    ledger: opts.ledger,
    shadow: {
      previous_tip: opts.previous_shadow_tip,
      current_tip: current,
      contains_previous: contains,
    },
  };
}
