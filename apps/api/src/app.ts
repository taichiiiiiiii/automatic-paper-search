// Hono wiring for apps/api. TS port of worker/entrypoint.js's route table,
// scoped to the theme routes only — the paper-slide adapter-projection
// machinery (`projectWorkerConfig` / `ownAdapterMethod` / factory opt-in)
// is explicitly out of scope for this phase (paper-slides §12 判断待ち 1,
// not ported here). What IS ported from entrypoint.js: exact-path routing,
// the theme CORS preflight contract, and "unknown path/method -> 404,
// plain 'Not Found' body, no CORS headers on 404" (API-21).
//
// Handler logic itself stays framework-agnostic plain functions
// `(request, env) => Promise<Response>` (see src/routes/*.ts) — Hono only
// does route dispatch, so every handler is still directly unit-testable
// exactly as worker/themes-post.test.mjs did against worker/themes-post.js.

import { Hono } from "hono";
import type { PacerBackend } from "./durable/pacer-object.js";
import type { PublisherBackend } from "./durable/publisher-object.js";
import type { InflightBackend } from "./lib/inflight.js";
import { themePreflight } from "./lib/preflight.js";
import type { QuotaBackend } from "./lib/quota.js";
import type { ThemeRouteBackend } from "./lib/route-ledger.js";
import { createHealthHandler } from "./routes/health.js";
import { createPacerHandler } from "./routes/pacer.js";
import { createPublisherHandler } from "./routes/publisher.js";
import { createPublisherJobsHandler } from "./routes/publisher-jobs.js";
import { createThemeFreshHandlers } from "./routes/theme-fresh.js";
import { createRehearsalHandler, type RehearsalBindings } from "./routes/theme-rehearsal.js";
import { createThemeRouteHandler, type ThemeRouteDeps } from "./routes/theme-route.js";
import {
  createThemeStatusHandler,
  createThemesPostHandler,
  type ThemesPostDeps,
} from "./routes/themes.js";
import type { Env } from "./types.js";

export interface AppDeps {
  fetch: typeof fetch;
  quota: (env: Env) => QuotaBackend;
  inflight?: (env: Env) => InflightBackend;
  themeRoute?: (env: Env) => ThemeRouteBackend;
  visitorRoute?: ThemesPostDeps["visitorRoute"];
  releaseProblem?: ThemeRouteDeps["releaseProblem"];
  patCheck?: ThemeRouteDeps["patCheck"];
  costPermit?: ThemeRouteDeps["costPermit"];
  rehearsal?: (env: Env) => RehearsalBindings;
  pacer?: (env: Env) => PacerBackend;
  publisher?: (env: Env) => PublisherBackend;
  now?: () => number;
  randomUUID?: () => string;
  log?: (message: string) => void;
  refundOnDispatchFailure?: boolean;
}

export function createApp(deps: AppDeps) {
  const app = new Hono<{ Bindings: Env }>();

  const handlePost = createThemesPostHandler(deps);
  const handleStatus = createThemeStatusHandler({
    fetch: deps.fetch,
    themeRoute: deps.themeRoute,
    now: deps.now,
    log: deps.log,
  });
  const fresh = createThemeFreshHandlers({ now: deps.now });
  const handleHealth = createHealthHandler();
  const handleThemeRoute = createThemeRouteHandler({
    themeRoute: deps.themeRoute,
    releaseProblem: deps.releaseProblem,
    patCheck: deps.patCheck,
    costPermit: deps.costPermit,
    now: deps.now,
    log: deps.log,
  });
  const handleRehearsal = createRehearsalHandler({
    rehearsal: deps.rehearsal,
    randomUUID: deps.randomUUID,
  });
  const handlePacer = createPacerHandler({ pacer: deps.pacer });
  const handlePublisher = createPublisherHandler({ publisher: deps.publisher });
  const handlePublisherJob = createPublisherJobsHandler({
    publisher: deps.publisher,
    fetch: deps.fetch,
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.log ? { log: deps.log } : {}),
  });

  app.post("/api/themes", (c) => handlePost(c.req.raw, c.env));
  app.get("/api/themes/status", (c) => handleStatus(c.req.raw, c.env));
  // #1158: a theme on develop that the site does not have yet; KV `theme_fresh`.
  app.get("/api/themes/fresh", (c) => fresh.lookup(c.req.raw, c.env));
  app.get("/api/themes/fresh/file", (c) => fresh.file(c.req.raw, c.env));
  app.get("/api/health", (c) => handleHealth(c.req.raw, c.env));
  // #1108: the operator's ledger and breaker routes; 404 without PUBLISHER_TOKEN.
  app.get("/api/theme-route/:op", (c) => handleThemeRoute(c.req.raw, c.env, c.req.param("op")));
  app.post("/api/theme-route/:op", (c) => handleThemeRoute(c.req.raw, c.env, c.req.param("op")));
  // #1108: rehearsals of the Cloudflare route; the same gate, never a publish.
  app.get("/api/theme-route/rehearsal/:op", (c) =>
    handleRehearsal(c.req.raw, c.env, c.req.param("op")),
  );
  app.post("/api/theme-route/rehearsal/:op", (c) =>
    handleRehearsal(c.req.raw, c.env, c.req.param("op")),
  );
  // #742: stage 1 global Pacer; 404 unless PACER_ENABLED == "1".
  app.post("/api/pacer/:op", (c) => handlePacer(c.req.raw, c.env, c.req.param("op")));
  // #790: stage 3 Publisher DO; 404 unless PUBLISHER_ENABLED == "1".
  app.post("/api/publisher/:op", (c) => handlePublisher(c.req.raw, c.env, c.req.param("op")));
  app.get("/api/publisher/:op", (c) => handlePublisher(c.req.raw, c.env, c.req.param("op")));
  // #961: the shadow jobs (cf/shadow only) and #1073 the prod publish call (prod is
  // closed: checks only); 404 unless PUBLISHER_ENABLED == "1".
  app.post("/api/publisher-jobs/:job", (c) =>
    handlePublisherJob(c.req.raw, c.env, c.req.param("job")),
  );
  // API-21/entrypoint.js: Paper Slide namespace near-misses must never
  // inherit the generic theme CORS preflight (there is no adapter wired in
  // this phase at all, so every /api/paper-slides* path is a plain 404,
  // including OPTIONS — ported from worker/entrypoint.test.mjs's "Paper
  // Slide namespace near-misses never inherit generic theme CORS").
  app.options("/api/*", (c) => {
    // The Pacer is server-to-server only: no CORS preflight either (#742).
    if (
      c.req.path.startsWith("/api/paper-slides") ||
      c.req.path.startsWith("/api/pacer") ||
      c.req.path.startsWith("/api/publisher") ||
      c.req.path.startsWith("/api/theme-route")
    ) {
      return new Response("Not Found", { status: 404 });
    }
    return themePreflight(c.req.raw, c.env.CONFIG_KV);
  });

  // API-21: unknown path/method -> 404 with the exact plain-text body and
  // no CORS headers that worker/entrypoint.js's notFound() returned.
  app.notFound(() => new Response("Not Found", { status: 404 }));

  return app;
}
