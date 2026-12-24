// #925: a fake of the four GitHub endpoints the production-lag check reads
// (deployments list, deployment statuses, develop commits, compare). Tests
// that do not exercise the lag check use `healthyProductionLag` so the
// check sees production at the develop tip (no problem).

export const PROD_SHA = "a".repeat(40);

export interface LagWorld {
  /** Deployments list (newest first) or an HTTP status. */
  deployments?: unknown[] | number;
  /** deployment id → statuses (newest first) or an HTTP status. */
  statuses?: Record<number, unknown[] | number>;
  /** develop commits (newest first) or an HTTP status. */
  commits?: unknown[] | number;
  /** `base...head` → compare body or an HTTP status. */
  compare?: Record<string, unknown> | number;
}

export function deployment(
  id: number,
  sha: string,
  over: { kind?: string; creator?: string; environment?: string; createdAt?: string } = {},
) {
  return {
    id,
    sha,
    environment: over.environment ?? "cloudflare-pages-production",
    created_at: over.createdAt ?? "2026-12-23T00:00:00Z",
    creator: { login: over.creator ?? "github-actions[bot]" },
    payload: {
      source_sha: sha,
      cf_deployment_id: "cf-1",
      release_kind: over.kind ?? "normal",
      request_id: null,
      artifact_name: `cf-pages-${sha}`,
    },
  };
}

export const SUCCESS = [{ state: "success", creator: { login: "github-actions[bot]" } }];

export function commit(sha: string, date: string, parents: string[]) {
  return { sha, parents: parents.map((p) => ({ sha: p })), commit: { committer: { date } } };
}

/** Production = develop tip: the commits walk reaches it at once. */
export const healthyProductionLag: LagWorld = {
  deployments: [deployment(1, PROD_SHA)],
  statuses: { 1: SUCCESS },
  commits: [commit(PROD_SHA, "2026-10-01T00:00:00Z", ["b".repeat(40)])],
};

/** Answers a lag-check URL from `world`, or null when the URL is not one of them. */
export function lagResponse(url: string, world: LagWorld = healthyProductionLag): Response | null {
  const reply = (v: unknown) =>
    typeof v === "number" ? new Response("x", { status: v }) : Response.json(v ?? null);
  if (/\/deployments\?environment=/.test(url)) return reply(world.deployments ?? []);
  let m = url.match(/\/deployments\/(\d+)\/statuses\?/);
  if (m) return reply(world.statuses?.[Number(m[1])] ?? []);
  if (/\/commits\?sha=/.test(url)) return reply(world.commits ?? []);
  m = url.match(/\/compare\/([0-9a-f]{40}\.\.\.[0-9a-f]{40})$/);
  if (m) {
    if (typeof world.compare === "number") return reply(world.compare);
    return reply(world.compare?.[m[1]!] ?? { status: "identical", files: [] });
  }
  return null;
}
