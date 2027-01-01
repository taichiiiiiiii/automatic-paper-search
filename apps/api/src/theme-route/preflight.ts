// #1108 (design 57 §19.9.3 stage 1, §19.9.7): everything that can be known
// before a Container starts. Reads only: the pipeline's status, one read-only op
// of the Publisher, and GitHub with a `contents: read` token.
//
// Answers why the request is not for Cloudflare, or develop's commit T to build
// on. A read that fails throws: the step runs again, and in the end the request
// is handed over. "Could not look" is never "nothing there".

import type { PublisherBackend } from "../durable/publisher-object.js";
import type { RefusalReason } from "../lib/rehearsal-ledger.js";
import type { HandoffReason } from "../lib/route-ledger.js";
import { type PublisherAppConfig, withPublisherJobToken } from "../publisher/app-config.js";
import { GitHubReader } from "../publisher/commit-client.js";
import type { FetchLike } from "../publisher/github-app.js";
import { lookForTheme } from "../publisher/prod-new-theme.js";
import { readObjectsOnce } from "../publisher/reads.js";
import { githubBlobBytes } from "../publisher/replay-verdict.js";
import type { RoutedRunsService } from "./pair.js";

/** The gate's code files at a commit (apps/pipeline/src/release/gate/driftSet.ts). */
export const DRIFT_SET_PATH = "apps/pipeline/src/release/gate/drift-set-v1.json";
const DRIFT_SET_SCHEMA = "paperpilot-gate-drift-set-v1";
/** GitHub's compare lists at most this many files, and does not say when it cut. */
const COMPARE_MAX_FILES = 300;

export type Preflight =
  | { go: true; tip: string; tree: string }
  | { go: false; end: "would_hand_over"; reason: HandoffReason; detail: string }
  | { go: false; end: "would_refuse"; reason: RefusalReason; detail: null };

export interface PreflightDeps {
  /** null: PUBLISHER_ENABLED is off. */
  config: PublisherAppConfig | null;
  publisher: PublisherBackend;
  runs: RoutedRunsService;
  fetch: FetchLike;
  now: () => number;
}

const handOver = (reason: HandoffReason, detail: string): Preflight => ({
  go: false,
  end: "would_hand_over",
  reason,
  detail,
});

export async function preflight(
  deps: PreflightDeps,
  request: { request_id: string; slug: string },
): Promise<Preflight> {
  const { config } = deps;
  if (config === null) return handOver("publisher_off", "publisher_off");

  const pair = await deps.runs.status({ request_id: request.request_id });
  if (!pair.ok) throw new Error(`pair status: ${pair.error}`);
  if (pair.stopped) return handOver("start_failed", "request_stopped");
  if (pair.a.busy || pair.v.busy) return handOver("slot_busy", "slot_busy");
  if (pair.pairs_today >= pair.pairs_per_day) return handOver("slot_busy", "daily_limit");
  if (pair.image_commit === null) return handOver("image_stale", "image_unknown");
  const image = pair.image_commit;

  const publisher = await inspectPublisher(deps.publisher, {
    request_id: request.request_id,
    verify_run: pair.v.run_id,
    source_run: pair.a.run_id,
  });
  if (publisher.lease) return handOver("publisher_busy", "publisher_busy");
  if (publisher.in_flight) return handOver("publisher_busy", "prod_version_in_flight");
  if (publisher.holds.includes("*") || publisher.holds.includes(request.slug))
    return handOver("preflight_failed", "rollback_hold");
  if (publisher.unattributable) return handOver("preflight_failed", "unattributable_failure");

  return withPublisherJobToken(
    config,
    "daily_check", // the read-only token
    { fetch: deps.fetch, nowMs: deps.now() },
    async (token) => {
      const reader = readObjectsOnce(new GitHubReader(deps.fetch, token, config.repo));
      const tip = await reader.branchTip("develop");
      if (tip === null) throw new Error("develop has no tip");
      if (publisher.reverted_tip !== null && publisher.reverted_tip !== tip)
        return handOver("preflight_failed", "tip_not_reverted_tip");
      // Side by side, both waited for (the token is revoked after this), and judged
      // in this order: a theme that is there counts, whatever the other look met.
      const [look, drift] = await Promise.allSettled([
        lookForTheme(reader, tip, request.slug),
        imageDrift(reader, image, tip),
      ]);
      if (look.status === "rejected") throw look.reason;
      const { problem } = look.value;
      if (problem) return { go: false, end: "would_refuse", reason: problem.code, detail: null };
      if (drift.status === "rejected") throw drift.reason;
      if (drift.value !== null) return handOver("image_stale", drift.value);
      return { go: true, tip, tree: (await reader.commit(tip)).tree };
    },
  );
}

export interface PublisherNow {
  /** It never saw this request, and no other request used one of its two runs. */
  unused: boolean;
  lease: boolean;
  in_flight: boolean;
  holds: string[];
  unattributable: boolean;
  reverted_tip: string | null;
}

/** An answer of another shape throws. */
export async function inspectPublisher(
  publisher: PublisherBackend,
  body: { request_id: string; verify_run: string; source_run: string },
): Promise<PublisherNow> {
  const res = await publisher("prod_publish_inspect", body);
  const b = (await res.json()) as Record<string, unknown>;
  const { lease, in_flight, holds, unattributable_since: since, reverted_tip: reverted } = b;
  if (
    res.status !== 200 ||
    typeof lease !== "object" ||
    typeof in_flight !== "boolean" ||
    !Array.isArray(holds) ||
    !(since === null || typeof since === "number") ||
    !(reverted === null || typeof reverted === "string")
  )
    throw new Error("publisher unreadable");
  return {
    unused: b.request_status === null && b.proof_reused === false,
    lease: lease !== null,
    in_flight,
    holds: holds.map(String),
    unattributable: since !== null,
    reverted_tip: reverted,
  };
}

/**
 * Why the image's gate code may differ from T's, or null. An early look that
 * saves a useless run of about five minutes; V itself refuses other code
 * (`code_drift`), so an answer that is wrong here publishes nothing wrong.
 */
export async function imageDrift(
  reader: GitHubReader,
  image: string,
  tip: string,
): Promise<string | null> {
  if (image === tip) return null;
  const { status, body } = await reader.get(`/compare/${image}...${tip}?per_page=1`, [404]);
  const b = body as { status?: unknown; files?: unknown } | null;
  if (status === 404 || (b?.status !== "ahead" && b?.status !== "identical"))
    return "image_not_ancestor";
  if (!Array.isArray(b.files)) throw new Error("compare without files");
  if (b.files.length >= COMPARE_MAX_FILES) return "too_many_changes";
  const set = new Set(await driftSetAt(reader, tip));
  for (const raw of b.files as unknown[]) {
    const f = raw as { filename?: unknown; previous_filename?: unknown } | null;
    if (typeof f?.filename !== "string") throw new Error("compare entry without a name");
    if (set.has(f.filename) || set.has(String(f.previous_filename))) return "gate_code_changed";
  }
  return null;
}

async function driftSetAt(reader: GitHubReader, tip: string): Promise<string[]> {
  let sha = (await reader.commit(tip)).tree;
  const parts = DRIFT_SET_PATH.split("/");
  for (const [i, name] of parts.entries()) {
    const { body } = await reader.get(`/git/trees/${sha}`);
    const { tree, truncated } = body as { tree?: unknown; truncated?: unknown };
    if (truncated === true || !Array.isArray(tree)) throw new Error("drift set: listing");
    const type = i === parts.length - 1 ? "blob" : "tree";
    const next = (tree as Array<Record<string, unknown>>).find(
      (e) => e.path === name && e.type === type,
    )?.sha;
    if (typeof next !== "string") throw new Error("drift set: missing");
    sha = next;
  }
  const set = JSON.parse(new TextDecoder().decode(await githubBlobBytes(reader, sha))) as {
    schema?: unknown;
    files?: unknown;
  };
  if (set.schema !== DRIFT_SET_SCHEMA || !Array.isArray(set.files) || set.files.length === 0)
    throw new Error("drift set: shape");
  return set.files.map(String);
}
