// #1108 (design 57 §19.9.4, §19.9.8, §19.9.12): what a visitor's request does on
// GitHub besides the publish itself: look at develop's tip, find runs, start one
// of four workflows. Rehearsals never get this.
//
// A read that fails throws. "Could not look" is never "nothing there": the
// callers wait and look again.

import { type PublisherAppConfig, withPublisherJobToken } from "../publisher/app-config.js";
import { GitHubReader } from "../publisher/commit-client.js";
import { type FetchLike, GitHubApiError } from "../publisher/github-app.js";
import { lookForTheme, type ThemeLook } from "../publisher/prod-new-theme.js";
import { isAncestorOn } from "../publisher/shadow-build.js";
import type { Env } from "../types.js";
import { dispatchWorkflowFile } from "../watchdog/scheduled.js";

/** Every workflow the route may start (GH_DISPATCH_PAT could start others). */
export const ROUTE_WORKFLOWS = [
  "theme-on-demand.yml",
  "pages.yml",
  "tests.yml",
  "alert.yml",
] as const;
export type RouteWorkflow = (typeof ROUTE_WORKFLOWS)[number];

export interface FoundRun {
  id: number;
  title: string;
  head_sha: string;
  created_at: number;
  updated_at: number;
  /** null while it is queued or running. */
  conclusion: string | null;
}

export interface GitHubHands {
  /** develop's tip now, and whether the theme may still be new there. */
  look(slug: string): Promise<{ tip: string; problem: ThemeLook["problem"] }>;
  /** Runs on develop created at or after `since`, newest first. */
  runs(file: RouteWorkflow, since: number): Promise<FoundRun[]>;
  contains(commit: string, head: string): Promise<boolean>;
  /** True when GitHub took it. False says nothing about whether it did. */
  start(file: RouteWorkflow, inputs: Record<string, string>): Promise<boolean>;
}

/** One GitHub call of this route. A lost answer is handled everywhere; a call that
 * never ends would hold a step, a patrol round or a publish until its own limit. */
export const GITHUB_TIMEOUT_MS = 20_000;
export function withDeadline(fetchImpl: FetchLike, ms = GITHUB_TIMEOUT_MS): FetchLike {
  return (input, init) =>
    fetchImpl(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(ms) });
}

/** Something could not be read, with a code that is safe to log. */
export class Unreadable extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "Unreadable";
  }
}
/** A short code, never a message. `github_0`: no answer (network, or the deadline). */
export function readCode(error: unknown): string {
  if (error instanceof Unreadable) return error.code;
  return error instanceof GitHubApiError ? `github_${error.status}` : "unexpected";
}

const PER_PAGE = 100;
const MAX_PAGES = 3;
/** GitHub's clock against ours. */
const SKEW_MS = 2 * 60_000;

/** Actions reads, and git reads of this public repository without the App. */
export function patReader(
  env: Pick<Env, "GH_OWNER" | "GH_REPO" | "GH_DISPATCH_PAT">,
  fetchImpl: FetchLike,
): GitHubReader {
  const token = env.GH_DISPATCH_PAT?.trim();
  if (!token) throw new Error("GH_DISPATCH_PAT is not set");
  return new GitHubReader(
    fetchImpl,
    { token, expires_at: "", scope: "read" },
    { owner: env.GH_OWNER, repo: env.GH_REPO },
  );
}

export function gitHubHands(
  env: Pick<Env, "GH_OWNER" | "GH_REPO" | "GH_REF" | "GH_DISPATCH_PAT" | "DISPATCH_MODE">,
  config: PublisherAppConfig | null,
  fetchImpl: FetchLike,
  now: () => number,
): GitHubHands {
  const reader = () => patReader(env, fetchImpl);
  const lookWith = async (client: GitHubReader, slug: string) => {
    const tip = await client.branchTip("develop");
    if (tip === null) throw new Error("develop has no tip");
    return { tip, problem: (await lookForTheme(client, tip, slug)).problem };
  };
  return {
    // The App's read token as in the preflight. Without the App (PUBLISHER_ENABLED
    // taken away) a request not yet publishing must still be handed over.
    look: (slug) =>
      config === null
        ? lookWith(reader(), slug)
        : withPublisherJobToken(
            config,
            "daily_check", // the read-only token
            { fetch: fetchImpl, nowMs: now() },
            (token) => lookWith(new GitHubReader(fetchImpl, token, config.repo), slug),
          ),
    runs: async (file, since) => {
      const from = since - SKEW_MS;
      const found: FoundRun[] = [];
      for (let page = 1; page <= MAX_PAGES; page += 1) {
        const { body } = await reader().get(
          `/actions/workflows/${file}/runs?branch=develop&per_page=${PER_PAGE}&page=${page}`,
        );
        const list = (body as { workflow_runs?: unknown } | null)?.workflow_runs;
        if (!Array.isArray(list)) throw new Error("run list: shape");
        for (const raw of list) {
          const run = parseRun(raw);
          if (run.created_at < from) return found;
          found.push(run);
        }
        if (list.length < PER_PAGE) return found;
      }
      // Older runs in the window were not seen: not the same as "none".
      throw new Error("run list: too long");
    },
    contains: async (commit, head) =>
      commit === head || (await isAncestorOn(reader(), commit, head)),
    start: async (file, inputs) => {
      if (!ROUTE_WORKFLOWS.includes(file) || env.DISPATCH_MODE !== "live") return false;
      return (await dispatchWorkflowFile(fetchImpl as typeof fetch, env, file, inputs)).ok;
    },
  };
}

function parseRun(raw: unknown): FoundRun {
  const r = raw as Record<string, unknown> | null;
  const created_at = Date.parse(String(r?.created_at));
  const updated_at = Date.parse(String(r?.updated_at ?? r?.created_at));
  if (
    typeof r?.id !== "number" ||
    typeof r.head_sha !== "string" ||
    Number.isNaN(created_at) ||
    Number.isNaN(updated_at)
  )
    throw new Error("run list: entry");
  return {
    id: r.id,
    title: String(r.display_title),
    head_sha: r.head_sha,
    created_at,
    updated_at,
    conclusion: r.status === "completed" ? String(r.conclusion) : null,
  };
}

/** Theme builds with this request id (the run name ends with it), newest first. */
export async function findBuilds(
  github: GitHubHands,
  requestId: string,
  since: number,
): Promise<FoundRun[]> {
  const runs = await github.runs("theme-on-demand.yml", since);
  return runs.filter((r) => r.title.endsWith(` / ${requestId}`));
}
export const findBuild = async (...args: Parameters<typeof findBuilds>): Promise<FoundRun | null> =>
  (await findBuilds(...args))[0] ?? null;
