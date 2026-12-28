// POST /api/publisher-jobs/shadow-build — the theme-build shadow job
// (design 57 §5.6, #961 stage 3 PR8e-3a): the operator hands one gated
// pipeline run's release to the Publisher DO, which commits it to
// `cf/shadow` (src/publisher/shadow-build.ts). Server-to-server only (no
// CORS), the same gates as /api/publisher/:op, each failing closed:
//
//  1. PUBLISHER_ENABLED must be exactly "1"; otherwise the plain 404 of an
//     unknown path (merging and deploying this changes nothing until then).
//  2. PUBLISHER_TOKEN configured (503) and `Authorization: Bearer` (401).
//  3. The PUBLISHER DO and the RELEASES_BUCKET R2 binding (503).
//  4. The GitHub App settings (503 with the variable names only).
//  5. A bounded JSON body `{slot, run_id, manifest_key}` (400).
//
// The job runs inline (a handful of GitHub and R2 calls, seconds) and the
// answer is its outcome. The shadow jobs never write develop: their commit
// client's only ref is cf/shadow.
//
// POST /api/publisher-jobs/ingest-verdict (#968, PR8e-3c-2, D-57-19 ★a) — the
// same gates and body as shadow-build, for a finished pipeline run of the
// Container gate's ingest form (src/publisher/ingest-verdict.ts): the
// verdict is re-read and bound to the Publisher DO's own ingest cursor, then
// recorded onto the ingest-shadow rows of T and, on a served diff, committed
// to cf/shadow (the cursor moves to T only after that succeeded).
//
// POST /api/publisher-jobs/replay-verdict (#992, design 57 §5.6, D-57-24 ★a) —
// the same gates, body `{slot, run_id, promoted, manifest_key?}`: a finished
// pipeline run of the Container gate's REPLAY form is compared with GitHub's
// promote commit P (src/publisher/replay-verdict.ts) and recorded as one
// `replay:<P>` row with the match counts and streaks (stage 3 A1). Nothing
// is queued or committed.
//
// POST /api/publisher-jobs/rollback-run (#999, design 57 §7, D-57-25 ★a) — the
// same gates, body `{channel: "shadow", rollback_id, slot, run_id,
// manifest_key}`: runs the pending rollback item of the shadow channel
// (src/publisher/rollback-run.ts) with a finished ingest-form run on develop's
// T: revert plan → Vr = T's tree committed on cf/shadow → flip → the `*` hold
// clears; or an explicit stuck / held / unchanged end. Any other channel is
// refused before anything is read (400 `channel_not_shadow`).
//
// The theme-build shadow takes one optional extra key (#999, D-57-26 ★a):
// `drill: "skip_flip"` (stage-3 acceptance A3) commits the run's version on
// cf/shadow and skips the flip on purpose (the item ends `failed`, alert
// `drill_skip_flip`) so the repair alarm's flip can be watched live. Only on a
// quiet queue; no other job's body accepts the key.
//
// POST /api/publisher-jobs/prod-publish (#1073, design 57 §19.8.4, D-57-41) —
// the same gates, body `{request_id, request_slug, slot, run_id, manifest_key,
// apply?}`: one call of the prod publish job (src/publisher/prod-publish-call.ts).
// Without `apply: true` it only checks (reads the shadow bucket, GitHub and
// one read-only DO op; writes nothing; works while prod is closed; never
// `ok: true`). `apply: true` runs the job once; while prod is closed
// (STAGE3_CHANNELS, a code constant no env, secret or body reaches) it
// answers 409 `prod_channel_closed` before any DO, R2 or GitHub call. Each
// `apply` leaves two audit lines in the Worker's log (ids and codes only).
//
// POST /api/publisher-jobs/ingest (#964, PR8e-3b, D-56-16 ★a) — a GitHub
// writer's ingest shadow (src/publisher/ingest-shadow.ts). Its own token,
// never PUBLISHER_TOKEN (the ingest token can record a notice, nothing
// else): PUBLISHER_INGEST_TOKEN, and during a 90-day rotation the old one
// in PUBLISHER_INGEST_TOKEN_PREVIOUS; both are compared every time
// (constant time, no short cut). An ingest token equal to PUBLISHER_TOKEN is
// a misconfiguration (503). The Worker reads the commit itself with the
// App's `contents: read` token and records one row through the DO's
// internal `record_ingest_shadow`. No queue item, no GitHub write.

import { servedFilesDigestText } from "@paperpilot/core/served-paths";
import type { PublisherBackend } from "../durable/publisher-object.js";
import { contentTypeAllowed, readBoundedBody } from "../lib/bounded-body.js";
import {
  AppConfigError,
  type PublisherAppConfig,
  publisherAppConfig,
  withPublisherJobToken,
} from "../publisher/app-config.js";
import { GitHubReader } from "../publisher/commit-client.js";
import { type FetchLike, GitHubApiError, TokenScopeError } from "../publisher/github-app.js";
import {
  type IngestNotice,
  IngestNoticeRefusal,
  type IngestPublisherSide,
  parseIngestNotice,
} from "../publisher/ingest-shadow.js";
import { runIngestVerdict } from "../publisher/ingest-verdict.js";
import { runProdPublishCall } from "../publisher/prod-publish-call.js";
import { runReplayVerdict } from "../publisher/replay-verdict.js";
import { runRollbackRun } from "../publisher/rollback-run.js";
import {
  type ReleaseBucket,
  runShadowBuild,
  ShadowBuildRefusal,
  servedBlobsAt,
  tipOnDevelop,
} from "../publisher/shadow-build.js";
import type { Env } from "../types.js";
import { tokenMatches } from "./pacer.js";
import { bearer, publisherEnabled, reply } from "./publisher.js";

const MAX_BODY_BYTES = 4 * 1024;
export const PUBLISHER_JOBS = [
  "shadow-build",
  "ingest",
  "ingest-verdict",
  "replay-verdict",
  "rollback-run",
  "prod-publish",
] as const;

export interface PublisherJobsDeps {
  publisher?: (env: Env) => PublisherBackend;
  fetch: FetchLike;
  now?: () => number;
  log?: (message: string) => void;
  /** Tests: no real waits between re-applies. */
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

function bucketOf(b: unknown): ReleaseBucket | null {
  if (
    typeof b !== "object" ||
    b === null ||
    typeof (b as ReleaseBucket).get !== "function" ||
    typeof (b as ReleaseBucket).head !== "function" ||
    typeof (b as ReleaseBucket).put !== "function"
  )
    return null;
  return b as ReleaseBucket;
}

export function createPublisherJobsHandler(
  deps: PublisherJobsDeps,
): (request: Request, env: Env, job: string) => Promise<Response> {
  return async function handlePublisherJob(request, env, job) {
    if (
      !publisherEnabled(env) ||
      !(PUBLISHER_JOBS as readonly string[]).includes(job) ||
      request.method !== "POST"
    ) {
      return new Response("Not Found", { status: 404 });
    }
    if (job === "ingest") return handleIngest(deps, request, env);
    const expected = env.PUBLISHER_TOKEN;
    if (typeof expected !== "string" || expected.length === 0) {
      return reply({ ok: false, error: "publisher_not_configured" }, 503);
    }
    const given = bearer(request);
    if (given === null || !(await tokenMatches(given, expected))) {
      return reply({ ok: false, error: "unauthorized" }, 401);
    }
    let publisher: PublisherBackend;
    try {
      if (!deps.publisher) throw new TypeError("no publisher backend");
      publisher = deps.publisher(env);
    } catch {
      return reply({ ok: false, error: "publisher_unavailable" }, 503);
    }
    const bucket = bucketOf(env.RELEASES_BUCKET);
    if (bucket === null) return reply({ ok: false, error: "releases_unbound" }, 503);
    let config: ReturnType<typeof publisherAppConfig>;
    try {
      config = publisherAppConfig(env);
    } catch (err) {
      const vars = err instanceof AppConfigError ? err.variables : [];
      const code = err instanceof AppConfigError ? err.code : "app_config_invalid";
      return reply({ ok: false, error: code, variables: vars }, 503);
    }
    if (config === null) return new Response("Not Found", { status: 404 });
    if (!contentTypeAllowed(request))
      return reply({ ok: false, error: "invalid_content_type" }, 415);
    const read = await readBoundedBody(request, MAX_BODY_BYTES);
    if (!read.ok) return reply({ ok: false, error: "invalid_body" }, read.status);
    let body: unknown;
    try {
      body = JSON.parse(read.text);
    } catch {
      return reply({ ok: false, error: "invalid_body" }, 400);
    }
    const now = deps.now ?? Date.now;
    try {
      const jobDeps = {
        publisher,
        bucket,
        config,
        fetch: deps.fetch,
        now,
        ...(deps.sleep ? { sleep: deps.sleep } : {}),
        ...(deps.random ? { random: deps.random } : {}),
        ...(deps.log ? { log: deps.log } : {}),
      };
      if (job === "prod-publish") {
        const res = await runProdPublishCall(
          {
            ...jobDeps,
            prodBucket: bucketOf(env.PROD_RELEASES_BUCKET),
            ...(deps.log ? { audit: deps.log } : {}),
          },
          body,
        );
        const code = res.ok
          ? 200
          : res.stage === "input"
            ? 400
            : res.stage === "config"
              ? 503
              : 409;
        return reply({ ...res }, code);
      }
      // #968: the same gates; the ingest-verdict job takes the same body shape.
      const out =
        job === "ingest-verdict"
          ? await runIngestVerdict(jobDeps, body)
          : job === "replay-verdict"
            ? await runReplayVerdict(jobDeps, body)
            : job === "rollback-run"
              ? await runRollbackRun(jobDeps, body)
              : await runShadowBuild(jobDeps, body);
      if (out.ok) return reply({ ...out }, 200);
      const status =
        out.stage === "input"
          ? 400
          : out.stage === "release"
            ? out.error === "replay_release" || out.error === "verify_release"
              ? 409
              : 422
            : 409;
      return reply({ ...out }, status);
    } catch {
      return reply({ ok: false, error: "publisher_unavailable" }, 503);
    }
  };
}

// ------------------------------------------------------------ ingest (#964)

const MAX_INGEST_BODY_BYTES = 4 * 1024;

/** The configured ingest tokens (the current one, and the old one during a rotation). */
export function ingestTokens(env: Env): string[] {
  return [env.PUBLISHER_INGEST_TOKEN, env.PUBLISHER_INGEST_TOKEN_PREVIOUS].filter(
    (t): t is string => typeof t === "string" && t.length > 0,
  );
}

/** Constant time over every configured token: each one is compared, always. */
export async function ingestTokenMatches(given: string, tokens: readonly string[]) {
  const hits = await Promise.all(tokens.map((t) => tokenMatches(given, t)));
  return hits.reduce((a, b) => a || b, false);
}

async function sha256Hex(text: string): Promise<string> {
  const d = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(text) as unknown as BufferSource,
    ),
  );
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function readErrorCode(err: unknown): string {
  if (err instanceof ShadowBuildRefusal) return err.code;
  if (err instanceof GitHubApiError) return `github_${err.status}`;
  if (err instanceof TokenScopeError) return "token_scope";
  if (err instanceof AppConfigError) return err.code;
  return "unexpected";
}

/**
 * The Worker's own read of the writer's commit (App token `contents: read`,
 * revoked afterwards): reachable from develop, and the served blobs digest
 * (`servedFilesDigestText` over {path: git blob id}, the same text the
 * writer hashed). Never throws: a failure is the side's `error`.
 */
export async function measureIngestCommit(
  config: PublisherAppConfig,
  deps: { fetch: FetchLike; now: () => number },
  commit: string,
): Promise<IngestPublisherSide> {
  try {
    return await withPublisherJobToken(
      config,
      "daily_check",
      { fetch: deps.fetch, nowMs: deps.now() },
      async (token) => {
        const reader = new GitHubReader(deps.fetch, token, config.repo);
        if (!(await tipOnDevelop(reader, commit))) {
          return { on_develop: false, served_blobs_sha256: null, served_files: null, error: null };
        }
        const blobs = await servedBlobsAt(reader, commit);
        const byPath = Object.fromEntries([...blobs].map(([path, b]) => [path, b.sha]));
        return {
          on_develop: true,
          served_blobs_sha256: await sha256Hex(servedFilesDigestText(byPath)),
          served_files: blobs.size,
          error: null,
        };
      },
    );
  } catch (err) {
    return {
      on_develop: null,
      served_blobs_sha256: null,
      served_files: null,
      error: readErrorCode(err),
    };
  }
}

async function handleIngest(deps: PublisherJobsDeps, request: Request, env: Env) {
  const tokens = ingestTokens(env);
  if (tokens.length === 0) return reply({ ok: false, error: "ingest_not_configured" }, 503);
  if (typeof env.PUBLISHER_TOKEN === "string" && tokens.includes(env.PUBLISHER_TOKEN)) {
    // Least privilege: the writers' token must not also open the operator routes.
    return reply({ ok: false, error: "ingest_token_reuses_publisher_token" }, 503);
  }
  const given = bearer(request);
  if (given === null || !(await ingestTokenMatches(given, tokens))) {
    return reply({ ok: false, error: "unauthorized" }, 401);
  }
  let publisher: PublisherBackend;
  try {
    if (!deps.publisher) throw new TypeError("no publisher backend");
    publisher = deps.publisher(env);
  } catch {
    return reply({ ok: false, error: "publisher_unavailable" }, 503);
  }
  if (!contentTypeAllowed(request)) return reply({ ok: false, error: "invalid_content_type" }, 415);
  const read = await readBoundedBody(request, MAX_INGEST_BODY_BYTES);
  if (!read.ok) return reply({ ok: false, error: "invalid_body" }, read.status);
  let notice: IngestNotice;
  try {
    notice = parseIngestNotice(JSON.parse(read.text));
  } catch (err) {
    const code = err instanceof IngestNoticeRefusal ? err.code : "invalid_body";
    return reply({ ok: false, error: code }, 400);
  }
  const now = deps.now ?? Date.now;
  let side: IngestPublisherSide;
  // #966: a duplicate / conflicting key or a source over its hourly cap is answered by the
  // DO without the Worker's own GitHub reads (they would be wasted on a refused row).
  let skip: unknown = null;
  try {
    const pre = await publisher("precheck_ingest_shadow", { notice });
    if (pre.status === 200) skip = ((await pre.json()) as { skip?: unknown }).skip ?? null;
  } catch {
    skip = null; // the record below answers (or fails) on its own
  }
  try {
    const config = publisherAppConfig(env);
    side =
      skip === "duplicate" || skip === "rate_limited"
        ? {
            on_develop: null,
            served_blobs_sha256: null,
            served_files: null,
            error: "precheck_skipped",
          }
        : config === null
          ? { on_develop: null, served_blobs_sha256: null, served_files: null, error: "app_config" }
          : await measureIngestCommit(config, { fetch: deps.fetch, now }, notice.commit);
  } catch (err) {
    side = {
      on_develop: null,
      served_blobs_sha256: null,
      served_files: null,
      error: err instanceof AppConfigError ? err.code : "app_config_invalid",
    };
  }
  try {
    const res = await publisher("record_ingest_shadow", { notice, publisher: side });
    let body: Record<string, unknown> = {};
    try {
      const parsed = (await res.json()) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed))
        body = parsed as Record<string, unknown>;
    } catch {
      body = {};
    }
    if (res.status !== 200) {
      const error = typeof body.error === "string" ? body.error : `http_${res.status}`;
      return reply(
        { ok: false, error },
        res.status === 409 || res.status === 400 || res.status === 429 ? res.status : 503,
      );
    }
    deps.log?.(
      `publisher ingest: ${notice.source} ${notice.run_id}/${notice.run_attempt} ${notice.commit.slice(0, 12)} match=${String(body.match ?? null)}`,
    );
    const pick = (k: string) => (k in body ? { [k]: body[k] } : {});
    return reply(
      {
        ok: true,
        ...pick("recorded"),
        ...pick("duplicate"),
        ...pick("key"),
        ...pick("match"),
        ...pick("tree_match"),
        ...pick("rebuild_match"),
        ...(side.error && side.error !== "precheck_skipped" ? { publisher_error: side.error } : {}),
      },
      200,
    );
  } catch {
    return reply({ ok: false, error: "publisher_unavailable" }, 503);
  }
}
