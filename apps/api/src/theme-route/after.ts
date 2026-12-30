// #1108 (design 57 §19.9.3 stage 7): what a published theme still needs. The
// larger rebuild that theme-on-demand.yml's own `upgrade` job asks for, by the
// same rules, and the full tests on develop. Both only UPDATE a published theme
// or look at it, so neither carries `new_only`.

import type { ReleaseBucket } from "../publisher/shadow-build.js";
import type { StepConfig } from "./drive.js";
import type { GitHubHands } from "./github.js";
import { findBuild } from "./github.js";
import { type HandDeps, markRow, type Own, ownRow, trip } from "./handoff.js";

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

/** A run just started is in GitHub's list by then. */
export const FOLLOW_UP_SETTLE_MS = 2 * 60_000;
/** Each further try comes after the list had that time. */
export const FOLLOW_UP_STEP: StepConfig = {
  retries: { limit: 2, delay: FOLLOW_UP_SETTLE_MS, backoff: "constant" },
  timeout: 60_000,
};

/** Starts one. The row's mark is written before the start, so whoever comes again,
 * after a lost answer or a cut, looks for that run first and waits until it would be
 * listed. Throws when it can not tell yet, or GitHub did not take it. */
export async function startFollowUp(
  deps: HandDeps & { bucket: ReleaseBucket },
  own: Own,
  since: number,
): Promise<FollowUp | null> {
  const { request_id, theme } = own;
  const read = async (name: "lineage.json" | "result.json") => {
    const o = await deps.bucket.get(aOutputKey(request_id, name));
    if (o === null) throw new Error(`${name} is missing`);
    return JSON.parse(await o.text()) as unknown;
  };
  const kind = followUpOf(await read("lineage.json"), await read("result.json"));
  if (kind === null) return null;
  const inputs = followUpInputs(kind, theme, request_id);
  if ((await findBuild(deps.github, inputs.request_id, since)) === null) {
    const row = await ownRow(deps, own);
    if (row === null) throw new Error("the row is not ours");
    const seen = row.marks?.rebuild ?? null;
    if (seen !== null && deps.now() - seen < FOLLOW_UP_SETTLE_MS)
      throw new Error("follow-up not settled");
    if (!(await markRow(deps, own, "visible", "rebuild", seen)))
      throw new Error("follow-up started by another");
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

/** One look for the Workflow and the patrol: true once the result is known. A
 * failure opens the breaker, once per run. */
export async function testsSettled(
  deps: HandDeps,
  own: Own,
  commit: string,
  since: number,
): Promise<boolean> {
  const now = await testsOf(deps.github, commit, since);
  if (now === "none" || now === "running") return false;
  if (typeof now === "object") await trip(deps, own, "tests_failed_after_publish", now.failed);
  await markRow(deps, own, "visible", "tests");
  return true;
}

/** After the last look: told once. Throws when the alert did not go out. */
export async function tellTestsUnknown(
  deps: HandDeps & { alert: (summary: string) => Promise<boolean> },
  own: Own,
): Promise<void> {
  // The theme is public by now, so its slug may be named.
  const sent = await deps.alert(
    `- 【運用】Cloudflare の経路で公開したテーマ \`${own.slug}\` の、公開後の \`tests.yml\` の結果が分かりません（終わっていないか、取り消されたか、起きていません）。develop の \`tests.yml\` を見て、緑の run が無ければ手で起こしてください。`,
  );
  if (!sent) throw new Error("alert not started");
  await markRow(deps, own, "visible", "tests");
}
