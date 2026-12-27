// #1027 (design 57 §19.6 PR-a, D-57-31; review M1): the wrapper's own
// confirmation that it runs the gate's `image` code form, as the pipeline
// Durable Object records it.
//
// The start body's `gate.code: "image"` only REQUESTS the form (it reaches the
// wrapper as PAPERPILOT_RUN_GATE_CODE=image). An image built before #1027 —
// gradual Container rollout, a partial rollback — ignores that variable and
// gates with T's own code (the tree form), so the request alone must never
// label a release `gate_code: image`. A wrapper that WILL run the image form
// (the same value it passes to the gate: containerRunCli.ts
// `prepareGateCode`) and has read its image's code record POSTs
// `/v1/code/<sha256 of the record file>` (no body) as one of the first things
// it does — after the #947 kernel report, before it spawns the theme CLI or
// fetches T — and carries the same digest in its summary (`image_code`).
//
// The record takes it once, under the same refusals as the kernel report
// (run-kernel.ts): only the stored, still-open, image-form run, before its
// gate phase, its first release upload and its summary. T's code never runs
// in the image form, and in the tree form it runs only after the gate-phase
// lock, so it can neither set a missing digest nor change a recorded one.
// finalizeShadowRelease (run-release.ts) writes an image-form release only
// when the record has the digest AND the summary names the same one
// (`gate_code_unconfirmed` otherwise): a wrapper that never confirmed — an
// old image, a lost report, a second wrapper from another image — leaves no
// `gate_code: image` release.
//
// Pure (no `cloudflare:workers` import) so it is unit-tested in Node.

import type { RunStore } from "./container-run.js";

/** The wrapper's report path prefix (apps/pipeline containerGateEnv.ts
 * RUN_CODE_PATH_PREFIX; a test pins the two equal). */
export const PIPELINE_CODE_PATH_PREFIX = "/v1/code/";

/** A record digest: sha256, 64 lower-case hex. */
export const IMAGE_CODE_DIGEST_RE = /^[0-9a-f]{64}$/;

/** The digest a report path names, or null (bad path → 404). */
export function imageCodeOfPath(pathname: string): string | null {
  if (!pathname.startsWith(PIPELINE_CODE_PATH_PREFIX)) return null;
  const d = pathname.slice(PIPELINE_CODE_PATH_PREFIX.length);
  return IMAGE_CODE_DIGEST_RE.test(d) ? d : null;
}

export type ImageCodeReportResult =
  | { ok: true; imageCode: string }
  | {
      ok: false;
      error:
        | "stale_run"
        | "run_ended"
        | "not_image"
        | "summary_recorded"
        | "gate_phase_started"
        | "release_started"
        | "code_recorded";
    };

/**
 * Records `runId`'s image code digest. Only the stored, still-open run that
 * was started with `gate.code: "image"`, before its gate phase, before any
 * release upload and before its summary may report; the same digest again
 * answers ok (a retried POST), another is refused (`code_recorded`, the
 * first stays).
 */
export async function recordRunImageCode(
  store: Pick<RunStore, "get" | "put">,
  runId: string,
  digest: string,
  now: () => number,
): Promise<ImageCodeReportResult> {
  const cur = await store.get();
  if (cur === null || cur.runId !== runId) return { ok: false, error: "stale_run" };
  if (cur.endedAt !== undefined) return { ok: false, error: "run_ended" };
  if (cur.gate?.code !== "image") return { ok: false, error: "not_image" };
  if (cur.imageCode !== undefined)
    return cur.imageCode === digest
      ? { ok: true, imageCode: digest }
      : { ok: false, error: "code_recorded" };
  if (cur.summary !== undefined) return { ok: false, error: "summary_recorded" };
  if (cur.gatePhaseAt !== undefined) return { ok: false, error: "gate_phase_started" };
  const r = cur.release;
  if (r !== undefined && (r.objects.length > 0 || r.draft !== undefined))
    return { ok: false, error: "release_started" };
  await store.put({ ...cur, imageCode: digest, imageCodeAt: now() });
  return { ok: true, imageCode: digest };
}

/**
 * The image form's confirmation for a release (null = confirmed, or the
 * tree form): the record's digest, and the summary naming the same one.
 */
export function imageCodeRefusal(record: {
  gate?: { code?: string };
  imageCode?: string;
  summary?: { image_code?: string };
}): "gate_code_unconfirmed" | null {
  if (record.gate?.code !== "image") return null;
  const d = record.imageCode;
  if (d === undefined || !IMAGE_CODE_DIGEST_RE.test(d)) return "gate_code_unconfirmed";
  return record.summary?.image_code === d ? null : "gate_code_unconfirmed";
}
