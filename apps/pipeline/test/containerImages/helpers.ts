import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PruneOptions, PruneSources } from "../../src/containerImages/prunePlan.js";

const here = dirname(fileURLToPath(import.meta.url));

export interface Measured {
  images: Array<{ name: string; tags: string[] }>;
  versions: Array<{ id: string; number: number }>;
  deployment: { versions: Array<{ version_id: string; percentage: number }> };
  views: Record<string, unknown>;
  apps: Array<{ id: string; name: string }>;
  instances: Array<Record<string, unknown>>;
  tagDigests: Record<string, string>;
  /** GitHub answers for pipeline-deploy runs by status; absent = none (total_count 0). */
  deploy?: Record<string, unknown>;
  /** Instance pages after the first (page token -> page); absent = one page. */
  instancePages?: Record<string, unknown>;
}

/** One page of `wrangler containers instances --json --per-page 100`. */
export const instancePage = (instances: unknown, next: string | null = null): unknown => ({
  instances,
  result_info: { per_page: 100, page_token: null, next_page_token: next },
});

/** Answers of the real account on 2026-12-28 (read-only measurement, scrubbed). */
export function measured(): Measured {
  return JSON.parse(readFileSync(join(here, "fixtures", "measured-20261228.json"), "utf8"));
}

export const OPTS: PruneOptions = { keepTags: 5, keepVersions: 10, maxDelete: 5 };

export interface Calls {
  names: string[];
}

/** A fake registry/wrangler made of the measured answers; `over` replaces single sources. */
export function sourcesOf(
  m: Measured,
  over: Partial<PruneSources> = {},
  calls: Calls = { names: [] },
): PruneSources {
  const rec = <T>(name: string, v: () => T): Promise<T> => {
    calls.names.push(name);
    return Promise.resolve(v());
  };
  return {
    listImages: () => rec("listImages", () => m.images),
    tagDigest: (t) =>
      rec("tagDigest", () => {
        const d = m.tagDigests[t];
        if (d === undefined) throw new Error("no such tag");
        return d;
      }),
    listVersions: () => rec("listVersions", () => m.versions),
    liveDeployment: () => rec("liveDeployment", () => m.deployment),
    viewVersion: (id) => rec("viewVersion", () => m.views[id]),
    listApps: () => rec("listApps", () => m.apps),
    listInstances: (_id, token) =>
      rec("listInstances", () =>
        token === undefined
          ? instancePage(m.instances, m.instancePages ? "p2" : null)
          : (m.instancePages ?? {})[token],
      ),
    deployRuns: (status) =>
      rec("deployRuns", () => m.deploy?.[status] ?? { total_count: 0, workflow_runs: [] }),
    ...over,
  };
}

export const REPO = "paperpilot-pipeline-pipelinecontainer-base";
export const ACCT = "855c20d8575913dd1e55d5c5231df797";
/** A valid sha256 digest string derived from one character (every character gives another digest). */
export const hex = (c: string): string =>
  `sha256:${c.charCodeAt(0).toString(16).padStart(2, "0").repeat(32)}`;
export const imageRef = (digest: string, repo = REPO): string =>
  `registry.cloudflare.com/${ACCT}/${repo}@${digest}`;
