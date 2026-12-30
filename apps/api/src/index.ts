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
  productionThemeRouteBackend,
} from "./durable/quota-object.js";
import type { Env } from "./types.js";
import { runForDailyCron } from "./watchdog/cron.js";
import { runScheduled, type WatchdogKv } from "./watchdog/scheduled.js";

export { Pacer } from "./durable/pacer-object.js";
export { Publisher } from "./durable/publisher-object.js";
export { QuotaCounter } from "./durable/quota-object.js";
// #1012 (PR8f-1, D-57-30): the Pages Function's pointer read, reachable only
// through a service binding with `entrypoint: "PublisherPointer"` (not a URL).
export { PublisherPointer } from "./pointer-entrypoint.js";

// Wrapped in an arrow function (not passed bare) for the same reason as
// worker/index.ts: a bare method reference would detach `this` from
// workerd's JSG-wrapped global fetch and can throw "Illegal invocation".
const globalFetch = (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init);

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
  // #1108: /api/themes/status and the operator's routes. The visitor's POST
  // route does not take it (PR 6 of design 57 §19.9.14 wires that).
  themeRoute: (env: Env) => {
    if (!env.QUOTA) {
      throw new TypeError("QUOTA Durable Object binding is required in production");
    }
    return productionThemeRouteBackend(env.QUOTA);
  },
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
    runForDailyCron(controller.cron, () =>
      ctx.waitUntil(
        runScheduled(env, controller.scheduledTime, { fetch: globalFetch, kv }).then(
          () => undefined,
        ),
      ),
    );
  },
} satisfies ExportedHandler<Env>;
