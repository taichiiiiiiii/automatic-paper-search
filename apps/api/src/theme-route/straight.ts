// #1151 (design 57 §19.9.18): may a visitor's request go from V's release straight
// to the publish job? The job makes every check of the separate one (drive.ts
// `check`) again, before its first write. What the job would only WAIT for is
// looked at here, so that such a request is still handed over within minutes.
//
// False is never a refusal: the separate check runs then, as it does for a held
// request and for a rehearsal, and says what is wrong.

import type { PublisherAppConfig } from "../publisher/app-config.js";
import { type HandDeps, type Own, ownRow } from "./handoff.js";
import { inspectPublisher } from "./preflight.js";

export async function goesStraight(
  deps: Pick<HandDeps, "ledger" | "publisher" | "log"> & { config: PublisherAppConfig | null },
  own: Own,
  tip: string,
): Promise<boolean> {
  const { request_id, slug } = own;
  try {
    const row = await ownRow(deps, own);
    // Past `building`, an instance that began on an older version is replayed: its
    // own steps, the check among them, are saved under their names.
    if (deps.config === null || row?.state !== "building" || row.hold) return false;
    const now = await inspectPublisher(deps.publisher, {
      request_id,
      verify_run: `v-${request_id}`,
      source_run: `a-${request_id}`,
    });
    return (
      now.unused &&
      !now.lease &&
      !now.in_flight &&
      !now.holds.includes("*") &&
      !now.holds.includes(slug) &&
      !now.unattributable &&
      (now.reverted_tip === null || now.reverted_tip === tip)
    );
  } catch {
    deps.log(`theme-route ${request_id}: no look before the publish, checked apart`);
    return false;
  }
}
