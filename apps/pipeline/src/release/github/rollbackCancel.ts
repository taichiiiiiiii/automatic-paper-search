/**
 * #791 (design 57 §9.3, D-57-5, stage 3 PR3c): before a rollback, cancel the
 * `pages-release` runs that are still WAITING in the
 * `paperpilot-pages-production` queue, so the rollback does not wait behind
 * releases that would only redeploy develop.
 *
 * `pages-release.yml` is a reusable workflow: a waiting release is a set of
 * `release / <job>` jobs inside its CALLER's run, and only the caller's whole
 * run can be cancelled (experiment run 50582400211, #811/#814: the waiting
 * caller run is `status: pending` and its `release / …` jobs are
 * `status: pending`; a cancel answers 202 and lands).
 *
 * The selector is deliberately strict — a run is cancelled only when ALL of:
 *   - its workflow file is one of CANCELLABLE_CALLERS (pages, collect-weekly,
 *     conference-on-demand, regen-themes, conference-lineage-regen,
 *     theme-feeds) with that workflow's exact `name`, an allowed `event`, and
 *     a run name (`display_title`) of the expected shape;
 *   - it is not theme-on-demand by file, name or run name (a cancelled visitor
 *     request would look failed although its theme is already promoted);
 *   - it runs on develop and is not completed;
 *   - it has at least one `release / …` job and EVERY `release / …` job is
 *     `pending` (waiting for the queue: not queued for a runner, not running,
 *     not finished — a release that holds the queue is never touched);
 *   - every other job is `completed`, except the caller's named post-release
 *     jobs (which need the release and so cannot have started), and the
 *     caller's observe-only side jobs (`ingest-shadow`, #966: any status); a
 *     job that is still running (e.g. regen's `verdict`) makes the run
 *     untouchable.
 * Anything unexpected (a missing field, an unknown job name, a jobs list that
 * cannot be read) means "do not cancel": a missed cancel only makes the
 * rollback wait as long as it does today.
 *
 * The cancelled run ids are announced in one `::notice::` annotation whose
 * message is `ROLLBACK_CANCEL_NOTICE_PREFIX run_ids=<id>,<id>…`; the Worker
 * watchdog reads that annotation from the rollback run's cancel job and does
 * not report those `cancelled` runs as failures
 * (apps/api/src/watchdog/checks.ts, pinned by
 * apps/pipeline/test/workflows/i791-rollback-cancel.test.ts).
 */

/** Marker of the cancel job's annotation; must equal checks.ts's ROLLBACK_CANCEL_NOTICE_PREFIX. */
export const ROLLBACK_CANCEL_NOTICE_PREFIX = "pages-rollback-cancelled";

/** The job id (and API job name) of the cancel job in pages-rollback.yml; must equal checks.ts's ROLLBACK_CANCEL_JOB_NAME. */
export const ROLLBACK_CANCEL_JOB_NAME = "cancel_pending";

/** Never cancelled, by any of file / name / run-name prefix. */
export const PROTECTED_WORKFLOW_FILE = "theme-on-demand.yml";
export const PROTECTED_WORKFLOW_NAME = "theme-on-demand";

/** Prefix of every job of the reusable pages-release.yml inside a caller run (caller job id `release`). */
export const RELEASE_JOB_PREFIX = "release / ";

/** At most this many runs are cancelled by one rollback (the queue is designed to hold ≤ 5). */
export const MAX_CANCELS = 20;

export interface CancellableCaller {
  /** Workflow file under .github/workflows/. */
  file: string;
  /** The workflow's `name:`. */
  name: string;
  /** Allowed `event` values (every trigger of that workflow that can reach the release job). */
  events: readonly string[];
  /**
   * Run-name shape. `"name"` = no `run-name:` (a dispatched run is titled
   * with the workflow name); `"prefix"` = `<name>: …`; `"any"` = a push run
   * is titled with its commit message (only allowed for the push event).
   */
  title: "name" | "prefix" | "any-for-push";
  /** Jobs that `needs: release` (cannot have started while the release waits). */
  postReleaseJobs: readonly string[];
  /**
   * #966: side jobs (observe-only, never part of the release: `ingest-shadow`)
   * that may be in ANY status — a running one does not make the run
   * untouchable (it neither holds the queue nor blocks the cancel).
   */
  sideJobs: readonly string[];
}

export const CANCELLABLE_CALLERS: readonly CancellableCaller[] = [
  {
    file: "pages.yml",
    name: "pages",
    events: ["push", "workflow_dispatch"],
    title: "any-for-push",
    postReleaseJobs: ["post-publish-alert"],
    sideJobs: [],
  },
  {
    file: "collect-weekly.yml",
    name: "collect-weekly",
    events: ["workflow_dispatch"],
    title: "name",
    postReleaseJobs: [],
    sideJobs: ["ingest-shadow"],
  },
  {
    file: "conference-on-demand.yml",
    name: "conference-on-demand",
    events: ["workflow_dispatch"],
    title: "prefix",
    postReleaseJobs: [],
    // #992: the observe-only P notice (PAPERPILOT_REPLAY_SHADOW).
    sideJobs: ["ingest-shadow"],
  },
  {
    file: "regen-themes.yml",
    name: "regen-themes",
    events: ["workflow_dispatch"],
    title: "name",
    postReleaseJobs: ["prod-e2e"],
    sideJobs: ["ingest-shadow"],
  },
  {
    file: "conference-lineage-regen.yml",
    name: "conference-lineage-regen",
    events: ["workflow_dispatch"],
    title: "name",
    postReleaseJobs: [],
    // #992: the observe-only P notice (PAPERPILOT_REPLAY_SHADOW).
    sideJobs: ["ingest-shadow"],
  },
  {
    file: "theme-feeds.yml",
    name: "theme-feeds",
    events: ["workflow_dispatch"],
    title: "name",
    postReleaseJobs: [],
    sideJobs: ["ingest-shadow"],
  },
];

export interface ApiRun {
  id?: unknown;
  name?: unknown;
  path?: unknown;
  event?: unknown;
  status?: unknown;
  head_branch?: unknown;
  display_title?: unknown;
}

export interface ApiJob {
  name?: unknown;
  status?: unknown;
}

export interface Decision {
  id: number | null;
  file: string;
  cancel: boolean;
  reason: string;
}

const NOT_STARTED_POST_RELEASE = new Set(["pending", "queued", "waiting"]);

function isProtected(run: ApiRun): boolean {
  const path = typeof run.path === "string" ? run.path : "";
  const name = typeof run.name === "string" ? run.name : "";
  const title = typeof run.display_title === "string" ? run.display_title : "";
  return (
    path.split("@")[0]!.endsWith(`/${PROTECTED_WORKFLOW_FILE}`) ||
    name === PROTECTED_WORKFLOW_NAME ||
    title.startsWith(PROTECTED_WORKFLOW_NAME)
  );
}

/**
 * Run-level filter (no jobs needed). Returns the reason it is NOT a candidate,
 * or null when the run passes and its jobs must be checked.
 */
export function runRejection(caller: CancellableCaller, run: ApiRun): string | null {
  if (typeof run.id !== "number" || !Number.isSafeInteger(run.id) || run.id <= 0) return "bad id";
  if (isProtected(run)) return "theme-on-demand is never cancelled";
  // `path` is `.github/workflows/<file>` (a called workflow would carry `@ref`).
  if (run.path !== `.github/workflows/${caller.file}`) return "workflow path differs";
  if (run.name !== caller.name) return "workflow name differs";
  if (typeof run.event !== "string" || !caller.events.includes(run.event))
    return "event not allowed";
  if (run.head_branch !== "develop") return "not develop";
  if (typeof run.status !== "string" || run.status === "completed") return "completed";
  const title = typeof run.display_title === "string" ? run.display_title : null;
  if (title === null) return "no run name";
  if (caller.title === "name" && title !== caller.name) return "run name differs";
  if (caller.title === "prefix" && !title.startsWith(`${caller.name}: `)) return "run name differs";
  if (caller.title === "any-for-push" && run.event !== "push" && title !== caller.name) {
    return "run name differs";
  }
  return null;
}

/** Job-level filter. Returns the reason it must NOT be cancelled, or null to cancel. */
export function jobsRejection(caller: CancellableCaller, jobs: readonly ApiJob[]): string | null {
  const release = jobs.filter(
    (j) => typeof j.name === "string" && j.name.startsWith(RELEASE_JOB_PREFIX),
  );
  if (release.length === 0) return "no release job yet";
  if (!release.every((j) => j.status === "pending")) return "release already started";
  for (const j of jobs) {
    if (release.includes(j)) continue;
    if (typeof j.name !== "string" || typeof j.status !== "string") return "unreadable job";
    if (j.status === "completed") continue;
    if (caller.sideJobs.includes(j.name)) continue;
    if (caller.postReleaseJobs.includes(j.name) && NOT_STARTED_POST_RELEASE.has(j.status)) continue;
    return `job ${j.name} is ${j.status}`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// API layer (fetch injected; never the real network in a test)
// ---------------------------------------------------------------------------

export interface GhResponse {
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}

export type GhGet = (
  url: string,
  init: { method: "GET" | "POST"; headers: Record<string, string> },
) => Promise<GhResponse>;

export class RollbackCancelError extends Error {}

const USER_AGENT = "paperpilot-release-cli";
const API = "https://api.github.com";
/** Pages followed per list (100 items each); the pending runs are the newest. */
export const MAX_PAGES = 5;
/** Only runs created this recently are considered (a waiting release older than this is a stuck queue for a human). */
export const LOOKBACK_MS = 24 * 3_600_000;

function headers(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": USER_AGENT,
  };
}

/** `Link: <…>; rel="next"` → the next URL, only when it stays on api.github.com under the same path. */
export function nextLink(link: string | null, current: string): string | null {
  if (!link) return null;
  for (const part of link.split(",")) {
    const m = part.trim().match(/^<([^>]+)>\s*;\s*rel="next"$/);
    if (!m) continue;
    try {
      const next = new URL(m[1]!);
      const cur = new URL(current);
      if (next.origin !== API || next.pathname !== cur.pathname) return null;
      return next.toString();
    } catch {
      return null;
    }
  }
  return null;
}

async function getPaged<T>(
  fetchImpl: GhGet,
  token: string,
  firstUrl: string,
  key: "workflow_runs" | "jobs",
): Promise<T[]> {
  const out: T[] = [];
  let url: string | null = firstUrl;
  for (let page = 0; url !== null && page < MAX_PAGES; page++) {
    const resp = await fetchImpl(url, { method: "GET", headers: headers(token) });
    const text = await resp.text();
    if (resp.status !== 200) {
      throw new RollbackCancelError(`GET ${new URL(url).pathname} answered ${resp.status}`);
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new RollbackCancelError(`GET ${new URL(url).pathname} did not answer JSON`);
    }
    const items = (body as Record<string, unknown> | null)?.[key];
    if (!Array.isArray(items)) {
      throw new RollbackCancelError(`GET ${new URL(url).pathname} has no ${key} array`);
    }
    out.push(...(items as T[]));
    url = nextLink(resp.headers.get("link"), url);
    if (url !== null && page === MAX_PAGES - 1) {
      throw new RollbackCancelError(
        `GET ${new URL(firstUrl).pathname} has more than ${MAX_PAGES} pages`,
      );
    }
  }
  return out;
}

export interface PlanOptions {
  fetchImpl: GhGet;
  token: string;
  /** `owner/repo`. */
  repo: string;
  now: Date;
}

/** Lists the callers' unfinished develop runs and decides each (no writes). */
export async function planCancels(opts: PlanOptions): Promise<Decision[]> {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(opts.repo)) {
    throw new RollbackCancelError("repo must be owner/repo");
  }
  const since = new Date(opts.now.getTime() - LOOKBACK_MS).toISOString().replace(/\.\d{3}Z$/, "Z");
  const decisions: Decision[] = [];
  for (const caller of CANCELLABLE_CALLERS) {
    const url =
      `${API}/repos/${opts.repo}/actions/workflows/${caller.file}/runs` +
      `?branch=develop&exclude_pull_requests=true&per_page=100&created=${encodeURIComponent(`>=${since}`)}`;
    const runs = await getPaged<ApiRun>(opts.fetchImpl, opts.token, url, "workflow_runs");
    for (const run of runs) {
      if (run.status === "completed") continue;
      const id = typeof run.id === "number" ? run.id : null;
      const rejected = runRejection(caller, run);
      if (rejected !== null) {
        decisions.push({ id, file: caller.file, cancel: false, reason: rejected });
        continue;
      }
      let jobs: ApiJob[];
      try {
        jobs = await getPaged<ApiJob>(
          opts.fetchImpl,
          opts.token,
          `${API}/repos/${opts.repo}/actions/runs/${id}/jobs?filter=latest&per_page=100`,
          "jobs",
        );
      } catch (error) {
        decisions.push({
          id,
          file: caller.file,
          cancel: false,
          reason: `jobs unreadable (${error instanceof Error ? error.message : String(error)})`,
        });
        continue;
      }
      const why = jobsRejection(caller, jobs);
      decisions.push({
        id,
        file: caller.file,
        cancel: why === null,
        reason: why ?? "release waiting",
      });
    }
  }
  // Defensive: one id is never decided twice (a run listed by two pages).
  const seen = new Set<number>();
  const unique = decisions.filter((d) => d.id === null || (!seen.has(d.id) && seen.add(d.id)));
  let n = 0;
  for (const d of unique) {
    if (!d.cancel) continue;
    if (++n > MAX_CANCELS) {
      d.cancel = false;
      d.reason = `over the cap of ${MAX_CANCELS}`;
    }
  }
  return unique;
}

export interface CancelResult {
  decisions: Decision[];
  cancelled: number[];
  failed: Array<{ id: number; status: number }>;
}

/** Plans, then POSTs `/cancel` for each selected run (202 = accepted). */
export async function cancelPendingReleases(opts: PlanOptions): Promise<CancelResult> {
  const decisions = await planCancels(opts);
  const cancelled: number[] = [];
  const failed: Array<{ id: number; status: number }> = [];
  for (const d of decisions) {
    if (!d.cancel || d.id === null) continue;
    const resp = await opts.fetchImpl(`${API}/repos/${opts.repo}/actions/runs/${d.id}/cancel`, {
      method: "POST",
      headers: headers(opts.token),
    });
    await resp.text().catch(() => "");
    if (resp.status === 202) cancelled.push(d.id);
    else failed.push({ id: d.id, status: resp.status });
  }
  return { decisions, cancelled, failed };
}

/** The annotation line the watchdog reads (null when nothing was cancelled). */
export function cancelNotice(cancelled: readonly number[]): string | null {
  if (cancelled.length === 0) return null;
  return `::notice title=${ROLLBACK_CANCEL_NOTICE_PREFIX}::${ROLLBACK_CANCEL_NOTICE_PREFIX} run_ids=${cancelled.join(",")}`;
}
