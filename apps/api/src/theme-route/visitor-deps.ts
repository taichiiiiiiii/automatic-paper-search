// #1108 (design 57 §19.9.12): the hands of a visitor's request, for the Workflow
// and the patrol: the publish job, GitHub, the site. Not for rehearsals
// (workflow.ts `driveDeps`), which must stay unable to publish.

import { PUBLIC_ORIGIN } from "@paperpilot/core/site";
import { productionPublisherBackend } from "../durable/publisher-object.js";
import { productionThemeRouteBackend } from "../durable/quota-object.js";
import { freshBucketOf } from "../lib/theme-fresh.js";
import type { PublisherAppConfig } from "../publisher/app-config.js";
import { readObjectsOnce } from "../publisher/reads.js";
import type { ReleaseBucket } from "../publisher/shadow-build.js";
import type { Env } from "../types.js";
import type { WatchdogKv } from "../watchdog/scheduled.js";
import { type AlertDeps, tellBreaker } from "./breaker-alert.js";
import { freshKeeper } from "./fresh.js";
import { gitHubHands, patReader, withDeadline } from "./github.js";
import type { PublishDeps } from "./publish.js";
import type { SiteDeps } from "./site.js";

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** The site's own list, as a reader's browser gets it. */
export async function siteLists(fetchImpl: Fetch, slug: string): Promise<boolean> {
  const res = await fetchImpl(`${PUBLIC_ORIGIN}/themes/themes-manifest.json`, {
    redirect: "manual",
    headers: { "cache-control": "no-cache" },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`site list: ${res.status}`);
  const rows: unknown = await res.json();
  if (!Array.isArray(rows)) throw new Error("site list: shape");
  return rows.some((r) => (r as { slug?: unknown } | null)?.slug === slug);
}

export function visitorHands(
  env: Env,
  config: PublisherAppConfig | null,
): PublishDeps & SiteDeps & Pick<AlertDeps, "alert"> {
  const { QUOTA, PUBLISHER, RELEASES_BUCKET, PROD_RELEASES_BUCKET } = env;
  if (!QUOTA || !PUBLISHER || !RELEASES_BUCKET || !PROD_RELEASES_BUCKET)
    throw new TypeError("a binding of the theme route is missing");
  const fetchImpl: Fetch = withDeadline((input, init) => fetch(input, init));
  const shadow = RELEASES_BUCKET as ReleaseBucket;
  const ledger = productionThemeRouteBackend(QUOTA);
  const github = gitHubHands(env, config, fetchImpl, Date.now);
  const log = (line: string) => console.log(line);
  const alert: AlertDeps["alert"] = (summary, status = "problem") =>
    github.start("alert.yml", { status, summary });
  const kv = env.CONFIG_KV as unknown as WatchdogKv;
  return {
    ledger,
    publisher: productionPublisherBackend(PUBLISHER),
    github,
    config,
    // The job reads V's release there and writes to the prod bucket only.
    bucket: {
      get: (key) => shadow.get(key),
      head: (key) => shadow.head(key),
      put: () => Promise.reject(new Error("the shadow bucket is read only here")),
    },
    prodBucket: PROD_RELEASES_BUCKET as ReleaseBucket,
    fetch: fetchImpl,
    now: Date.now,
    onSite: (slug) => siteLists(fetchImpl, slug),
    fresh: freshKeeper({
      kv: env.CONFIG_KV,
      shadow,
      prod: freshBucketOf(env),
      reader: () => readObjectsOnce(patReader(env, fetchImpl)),
      now: Date.now,
      log,
    }),
    tell: () => tellBreaker({ ledger, alert, kv, log }),
    alert,
    log,
  };
}
