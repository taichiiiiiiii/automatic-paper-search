// Production wiring for apps/api. Mirrors worker/index.ts's role: this
// file carries no request-handling logic of its own — it only injects the
// real global `fetch` and the production Durable-Object-backed quota
// factory into createApp(), and re-exports the Durable Object class so
// wrangler can bind it (see wrangler.jsonc's `durable_objects` + the
// `new_sqlite_classes` migration). R1-6 adds the Cron Trigger entry
// (`scheduled`, wrangler.jsonc `triggers.crons`): the watchdog and the
// weekly conference-watch dispatch in src/watchdog/scheduled.ts.

import { createApp } from "./app.js";
import { productionPacerBackend } from "./durable/pacer-object.js";
import { productionPublisherBackend } from "./durable/publisher-object.js";
import {
  productionInflightBackend,
  productionQuotaBackend,
  productionRehearsalBackend,
  productionThemeRouteBackend,
} from "./durable/quota-object.js";
import type { ReleaseBucket } from "./publisher/shadow-build.js";
import type { RehearsalBindings } from "./routes/theme-rehearsal.js";
import type { VisitorRoute } from "./routes/themes.js";
import { patReader, withDeadline } from "./theme-route/github.js";
import { handOff } from "./theme-route/handoff.js";
import type { RoutedRunsService } from "./theme-route/pair.js";
import { checkPat } from "./theme-route/pat-check.js";
import { PATROL_CRON, runPatrol, terminate } from "./theme-route/patrol.js";
import { releaseProblem } from "./theme-route/release.js";
import type { VisitorParams } from "./theme-route/visitor.js";
import { visitorHands } from "./theme-route/visitor-deps.js";
import { appConfig } from "./theme-route/workflow.js";
import type { Env } from "./types.js";
import { runForDailyCron } from "./watchdog/cron.js";
import {
  ALERT_WORKFLOW_FILE,
  dispatchWorkflowFile,
  runScheduled,
  type WatchdogKv,
} from "./watchdog/scheduled.js";

export { Pacer } from "./durable/pacer-object.js";
export { Publisher } from "./durable/publisher-object.js";
export { QuotaCounter } from "./durable/quota-object.js";
// #1012 (PR8f-1, D-57-30): the Pages Function's pointer read, reachable only
// through a service binding with `entrypoint: "PublisherPointer"` (not a URL).
export { PublisherPointer } from "./pointer-entrypoint.js";
// #1108: the Workflow of the Cloudflare route.
export { ThemeRouteWorkflow } from "./theme-route/workflow.js";

// Wrapped in an arrow function (not passed bare) for the same reason as
// worker/index.ts: a bare method reference would detach `this` from
// workerd's JSG-wrapped global fetch and can throw "Illegal invocation".
const globalFetch = (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init);

/** #1108: GitHub calls of the theme route, each with a time limit. */
const routeFetch = withDeadline(globalFetch) as typeof fetch;

function themeRouteLedger(env: Env) {
  if (!env.QUOTA) {
    throw new TypeError("QUOTA Durable Object binding is required in production");
  }
  return productionThemeRouteBackend(env.QUOTA);
}

function rehearsalBindings(env: Env): RehearsalBindings {
  if (!env.QUOTA || !env.ROUTED_RUNS || !env.THEME_ROUTE_WORKFLOW) {
    throw new TypeError("QUOTA, ROUTED_RUNS and THEME_ROUTE_WORKFLOW bindings are required");
  }
  return {
    ledger: productionRehearsalBackend(env.QUOTA),
    runs: env.ROUTED_RUNS as RoutedRunsService,
    workflow: env.THEME_ROUTE_WORKFLOW as RehearsalBindings["workflow"],
  };
}

/** #1108: only reached for a row the ledger gave to the Cloudflare route. */
function visitorRoute(env: Env): VisitorRoute {
  return {
    create: async (own) => {
      const workflow = env.THEME_ROUTE_WORKFLOW as
        | { create(options: { id: string; params: VisitorParams }): Promise<unknown> }
        | undefined;
      if (!workflow) throw new TypeError("THEME_ROUTE_WORKFLOW binding is required");
      await workflow.create({ id: own.request_id, params: { ...own, publish: true } });
    },
    handOver: async (own) => {
      const why = { reason: "workflow_not_created", detail: null } as const;
      await handOff(visitorHands(env, appConfig(env)), own, why, "accepted");
    },
  };
}

/** #1108: every 5 minutes; a failure is one log line, the next round tries again. */
async function patrol(env: Env): Promise<void> {
  try {
    const { ledger: rehearsals, ...bindings } = rehearsalBindings(env);
    await runPatrol({
      ...bindings,
      rehearsals,
      ledger: themeRouteLedger(env),
      alert: async (summary, status = "problem") =>
        env.DISPATCH_MODE === "live" &&
        (
          await dispatchWorkflowFile(routeFetch, env, ALERT_WORKFLOW_FILE, {
            status,
            summary,
          })
        ).ok,
      kv: env.CONFIG_KV as unknown as WatchdogKv,
      visitors: () => ({
        ...visitorHands(env, appConfig(env)),
        runs: bindings.runs,
        terminate: (id) => terminate(bindings.workflow, id),
      }),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      log: (line) => console.log(line),
    });
  } catch (error) {
    console.log(`theme-route patrol failed: ${error instanceof Error ? error.message : "unknown"}`);
  }
}

const app = createApp({
  fetch: globalFetch,
  quota: (env: Env) => {
    if (!env.QUOTA) {
      throw new TypeError("QUOTA Durable Object binding is required in production");
    }
    return productionQuotaBackend(env.QUOTA);
  },
  inflight: (env: Env) => {
    if (!env.QUOTA) {
      throw new TypeError("QUOTA Durable Object binding is required in production");
    }
    return productionInflightBackend(env.QUOTA);
  },
  // #1108: /api/themes/status, the operator's routes, and a visitor's POST while
  // the KV key `theme_route` says something other than `github`.
  themeRoute: themeRouteLedger,
  visitorRoute,
  releaseProblem: (env, version, runId) =>
    releaseProblem(
      { github: patReader(env, routeFetch), bucket: env.RELEASES_BUCKET as ReleaseBucket },
      version,
      runId,
    ),
  patCheck: (env, startTests) => checkPat(env, routeFetch, startTests, Date.now),
  // #1194: read-only; only reached after the operator's bearer check.
  costPermit: (env) => (env.ROUTED_RUNS as { costPermit(): Promise<{ ok: boolean }> }).costPermit(),
  rehearsal: rehearsalBindings,
  // #742: only reached after the PACER_ENABLED flag and the bearer check.
  pacer: (env: Env) => {
    if (!env.PACER) {
      throw new TypeError("PACER Durable Object binding is required");
    }
    return productionPacerBackend(env.PACER);
  },
  // #790: only reached after the PUBLISHER_ENABLED flag and the bearer check.
  publisher: (env: Env) => {
    if (!env.PUBLISHER) {
      throw new TypeError("PUBLISHER Durable Object binding is required");
    }
    return productionPublisherBackend(env.PUBLISHER);
  },
});

export default {
  fetch: app.fetch,
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    // CONFIG_KV is a real KVNamespace in production (the Env type narrows
    // it to the read-only FlagsKv the request path needs).
    const kv = env.CONFIG_KV as unknown as WatchdogKv;
    if (controller.cron === PATROL_CRON) {
      ctx.waitUntil(patrol(env));
      return;
    }
    // Any schedule that is neither: one log line (watchdog/cron.ts).
    runForDailyCron(controller.cron, () =>
      ctx.waitUntil(
        runScheduled(env, controller.scheduledTime, {
          fetch: globalFetch,
          kv,
          ...(env.QUOTA ? { themeRoute: themeRouteLedger(env) } : {}),
        }).then(() => undefined),
      ),
    );
  },
} satisfies ExportedHandler<Env>;
