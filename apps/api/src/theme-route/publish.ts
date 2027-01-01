// #1108 (design 57 §19.9.3 stage 5): one run of the publish job for a row in
// `applying`, from what the row holds, by the Workflow or the patrol. Whatever
// the job answers short of success, handOff asks the Publisher where the request
// stands: this module never reads "not published" out of an error.
//
// At most one publish: the job itself (one lease, one version in flight, a
// develop update by fast-forward only onto T). A repeat of the same request, a
// late Workflow beside the patrol included, adds none (§19.7.7).

import type { PublisherAppConfig } from "../publisher/app-config.js";
import type { FetchLike } from "../publisher/github-app.js";
import type { ProdPublishOutcome } from "../publisher/prod-publish.js";
import { runRoutedPublish } from "../publisher/prod-publish-call.js";
import type { ReleaseBucket } from "../publisher/shadow-build.js";
import { codeText } from "./drive.js";
import {
  type HandDeps,
  handOff,
  LOST,
  moveRow,
  type Own,
  orStuck,
  ownRow,
  type Pass,
} from "./handoff.js";

export interface PublishDeps extends HandDeps {
  config: PublisherAppConfig | null;
  /** The shadow bucket, reads only. */
  bucket: ReleaseBucket;
  prodBucket: ReleaseBucket;
  fetch: FetchLike;
}

/** V's slot (pipeline routed-runs.ts; pinned equal by a test). */
export const V_SLOT = "shadow-1";

export async function publishOnce(deps: PublishDeps, own: Own): Promise<Pass> {
  const row = await ownRow(deps, own);
  if (row === null) return LOST;
  if (row.state !== "applying")
    return handOff(deps, own, { reason: "publish_failed", detail: "not_applying" });
  const { config } = deps;
  const { request_id, epoch, slug } = own;
  if (config === null) return orStuck(deps, own, { to: "wait", for: "publisher_off" });
  const alive = await deps.ledger("heartbeat", { request_id, epoch, state: "applying" });
  if (alive.body.ok !== true) return LOST;

  let out: ProdPublishOutcome | null = null;
  try {
    out = await runRoutedPublish(
      {
        publisher: deps.publisher,
        bucket: deps.bucket,
        prodBucket: deps.prodBucket,
        config,
        fetch: deps.fetch,
        now: deps.now,
        log: deps.log,
        // A row without it is refused: nothing says what was built.
        builtOn: String(row.t),
      },
      {
        request_id,
        request_slug: slug,
        slot: V_SLOT,
        run_id: `v-${request_id}`,
        manifest_key: String(row.manifest_key),
      },
    );
  } catch {
    // A call was lost on the way: it may have landed. The same request again.
  }
  if (out?.ok) {
    const fields = { by: "self", commit: out.commit_sha };
    return (await moveRow(deps, own, "applying", "committed", fields)) ? { to: "committed" } : LOST;
  }
  // The Durable Object has the flag as it is now (publisher-object.ts).
  if (out?.error === "publisher_off" && out.stage !== "job")
    return orStuck(deps, own, { to: "wait", for: "publisher_off" });
  if (out === null || ("transient" in out && out.transient))
    return orStuck(deps, own, { to: "wait", for: "publish_unsettled" });
  return handOff(deps, own, { reason: "publish_failed", detail: codeText(out.error) });
}
