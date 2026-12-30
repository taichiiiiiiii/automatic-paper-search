// #1108 (design 57 §19.9.3 stage 7): what a published theme still needs. The
// larger rebuild that theme-on-demand.yml's own `upgrade` job asks for, by the
// same rules, and the full tests on develop. Both only UPDATE a published theme
// or look at it, so neither carries `new_only`.

import type { ReleaseBucket } from "../publisher/shadow-build.js";
import type { GitHubHands } from "./github.js";
import { findBuild } from "./github.js";

export type FollowUp = "expand" | "arxiv-rebuild";

/** A's files in the shadow bucket (pipeline run-output.ts `shadowPrefix`; pinned by a test). */
export const aOutputKey = (requestId: string, name: "lineage.json" | "result.json") =>
  `shadow/shadow-0/a-${requestId}/${name}`;

/** The two rules of theme-on-demand.yml's "candidate" step. */
export function followUpOf(lineage: unknown, result: unknown): FollowUp | null {
  const { meta, nodes, edges } = lineage as {
    meta?: { depth?: unknown };
    nodes: unknown[];
    edges: unknown[];
  };
  if (!Array.isArray(nodes) || !Array.isArray(edges)) throw new Error("lineage: shape");
  if (meta?.depth === 1 && (nodes.length < 30 || edges.length < 5)) return "expand";
  return (result as { arxiv_html_truncated?: unknown } | null)?.arxiv_html_truncated === true
    ? "arxiv-rebuild"
    : null;
}

/** Its own helper: `dispatchInputs` takes a visitor's id only and knows no `expand`. */
export function followUpInputs(kind: FollowUp, theme: string, requestId: string) {
  return { theme, expand: String(kind === "expand"), request_id: `${kind}-${requestId}` };
}

/** Starts at most one. Throws when it can not tell, or GitHub did not take it. */
export async function startFollowUp(
  deps: { bucket: ReleaseBucket; github: GitHubHands },
  request: { request_id: string; theme: string },
  since: number,
): Promise<FollowUp | null> {
  const { request_id, theme } = request;
  const read = async (name: "lineage.json" | "result.json") => {
    const o = await deps.bucket.get(aOutputKey(request_id, name));
    if (o === null) throw new Error(`${name} is missing`);
    return JSON.parse(await o.text()) as unknown;
  };
  const kind = followUpOf(await read("lineage.json"), await read("result.json"));
  if (kind === null) return null;
  const inputs = followUpInputs(kind, theme, request_id);
  if ((await findBuild(deps.github, inputs.request_id, since)) === null) {
    if (!(await deps.github.start("theme-on-demand.yml", inputs)))
      throw new Error("follow-up not started");
  }
  return kind;
}

/**
 * The newest full test run on develop that has the commit: `none` (start one),
 * `running`, `passed`, or the failed run's id. A cancelled run was replaced by a
 * newer one and does not count.
 */
export async function testsOf(
  github: GitHubHands,
  commit: string,
  since: number,
): Promise<"none" | "running" | "passed" | { failed: number }> {
  for (const run of await github.runs("tests.yml", since)) {
    if (run.conclusion === "cancelled" || !(await github.contains(commit, run.head_sha))) continue;
    if (run.conclusion === null) return "running";
    return run.conclusion === "success" ? "passed" : { failed: run.id };
  }
  return "none";
}
