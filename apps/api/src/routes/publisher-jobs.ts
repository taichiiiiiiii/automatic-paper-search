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
// answer is its outcome. Nothing here writes develop: the commit client's
// only ref is cf/shadow.

import type { PublisherBackend } from "../durable/publisher-object.js";
import { contentTypeAllowed, readBoundedBody } from "../lib/bounded-body.js";
import { AppConfigError, publisherAppConfig } from "../publisher/app-config.js";
import type { FetchLike } from "../publisher/github-app.js";
import { type ReleaseBucket, runShadowBuild } from "../publisher/shadow-build.js";
import type { Env } from "../types.js";
import { tokenMatches } from "./pacer.js";
import { bearer, publisherEnabled, reply } from "./publisher.js";

const MAX_BODY_BYTES = 4 * 1024;
export const PUBLISHER_JOBS = ["shadow-build"] as const;

export interface PublisherJobsDeps {
  publisher?: (env: Env) => PublisherBackend;
  fetch: FetchLike;
  now?: () => number;
  log?: (message: string) => void;
  /** Tests: no real waits between re-applies. */
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

function bucketOf(env: Env): ReleaseBucket | null {
  const b = env.RELEASES_BUCKET as unknown;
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
    const bucket = bucketOf(env);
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
      const out = await runShadowBuild(
        {
          publisher,
          bucket,
          config,
          fetch: deps.fetch,
          now,
          ...(deps.sleep ? { sleep: deps.sleep } : {}),
          ...(deps.random ? { random: deps.random } : {}),
          ...(deps.log ? { log: deps.log } : {}),
        },
        body,
      );
      if (out.ok) return reply({ ...out }, 200);
      const status = out.stage === "input" ? 400 : out.stage === "release" ? 422 : 409;
      return reply({ ...out }, status);
    } catch {
      return reply({ ok: false, error: "publisher_unavailable" }, 503);
    }
  };
}
