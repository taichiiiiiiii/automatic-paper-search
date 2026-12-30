// #1108 (design 57 §19.9.3): the Workflow class, and the only place that gives
// driveRequest its hands. They are cut to what a rehearsal needs:
//
//  - the Publisher answers `prod_publish_inspect` and no other op;
//  - the shadow bucket can be read, not written; the prod bucket is not passed;
//  - GH_DISPATCH_PAT is not passed: nothing here can start a GitHub workflow.

import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { type PublisherBackend, productionPublisherBackend } from "../durable/publisher-object.js";
import { productionRehearsalBackend } from "../durable/quota-object.js";
import { isRehearsalId } from "../lib/rehearsal-ledger.js";
import { type PublisherAppConfig, publisherAppConfig } from "../publisher/app-config.js";
import type { ReleaseBucket } from "../publisher/shadow-build.js";
import type { Env } from "../types.js";
import {
  type DriveDeps,
  type DriveResult,
  driveRequest,
  type RouteParams,
  type StepRunner,
} from "./drive.js";
import type { RoutedRunsService } from "./pair.js";

export function inspectOnly(publisher: PublisherBackend): PublisherBackend {
  return (op, body) =>
    op === "prod_publish_inspect"
      ? publisher(op, body)
      : Promise.reject(new Error("a rehearsal only inspects the Publisher"));
}

export function readOnly(bucket: ReleaseBucket): ReleaseBucket {
  return {
    get: (key) => bucket.get(key),
    head: (key) => bucket.head(key),
    put: () => Promise.reject(new Error("a rehearsal writes no bucket")),
  };
}

/** Half configured is as good as off: the request is handed over, not lost. */
function appConfig(env: Env): PublisherAppConfig | null {
  try {
    return publisherAppConfig(env);
  } catch {
    return null;
  }
}

export function driveDeps(env: Env): DriveDeps {
  const { QUOTA, PUBLISHER, ROUTED_RUNS, RELEASES_BUCKET } = env;
  if (!QUOTA || !PUBLISHER || !ROUTED_RUNS || !RELEASES_BUCKET)
    throw new TypeError("a binding of the theme route is missing");
  return {
    ledger: productionRehearsalBackend(QUOTA),
    runs: ROUTED_RUNS as RoutedRunsService,
    config: appConfig(env),
    publisher: inspectOnly(productionPublisherBackend(PUBLISHER)),
    bucket: readOnly(RELEASES_BUCKET as ReleaseBucket),
    fetch: (input, init) => fetch(input, init),
    now: Date.now,
    log: (line) => console.log(line),
  };
}

export class ThemeRouteWorkflow extends WorkflowEntrypoint<Env, RouteParams> {
  override async run(
    event: Readonly<WorkflowEvent<RouteParams>>,
    step: WorkflowStep,
  ): Promise<DriveResult> {
    const { payload } = event;
    // Only rehearsals exist in this version, whoever created the instance.
    if (payload?.publish !== false || !isRehearsalId(payload.request_id))
      throw new TypeError("not a rehearsal");
    return driveRequest(step as unknown as StepRunner, driveDeps(this.env), payload);
  }
}
