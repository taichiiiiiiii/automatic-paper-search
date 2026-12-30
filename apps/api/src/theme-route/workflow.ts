// #1108 (design 57 §19.9.3, §19.9.12): the Workflow class, and the only place
// that gives a request its hands. A visitor's request (`publish: true`, a
// visitor's id) gets those of visitor-deps.ts. A rehearsal's are made apart from
// them, cut to what it needs:
//
//  - the Publisher answers `prod_publish_inspect` and no other op;
//  - the shadow bucket can be read, not written; the prod bucket is not passed;
//  - GH_DISPATCH_PAT is not passed: a rehearsal can not start a GitHub workflow.

import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { type PublisherBackend, productionPublisherBackend } from "../durable/publisher-object.js";
import {
  productionRehearsalBackend,
  productionThemeRouteBackend,
} from "../durable/quota-object.js";
import { isRehearsalId } from "../lib/rehearsal-ledger.js";
import { isRequestId } from "../lib/request-id.js";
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
import { withDeadline } from "./github.js";
import type { RoutedRunsService } from "./pair.js";
import { driveVisitor, type VisitorParams, type VisitorResult } from "./visitor.js";
import { visitorHands } from "./visitor-deps.js";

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
export function appConfig(env: Env): PublisherAppConfig | null {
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
    fetch: withDeadline((input, init) => fetch(input, init)),
    now: Date.now,
    log: (line) => console.log(line),
  };
}

export class ThemeRouteWorkflow extends WorkflowEntrypoint<Env, RouteParams | VisitorParams> {
  override async run(
    event: Readonly<WorkflowEvent<RouteParams | VisitorParams>>,
    step: WorkflowStep,
  ): Promise<DriveResult | VisitorResult> {
    const { payload } = event;
    const runner = step as unknown as StepRunner;
    // The kind of the id and the literal have to agree, whoever created it.
    if (payload?.publish === false && isRehearsalId(payload.request_id))
      return driveRequest(runner, driveDeps(this.env), payload);
    if (
      payload?.publish === true &&
      isRequestId(payload.request_id) &&
      !isRehearsalId(payload.request_id)
    ) {
      const { env } = this;
      const deps = { ...visitorHands(env, appConfig(env)), build: buildDeps(env) };
      return driveVisitor(runner, deps, payload);
    }
    throw new TypeError("not a request of this route");
  }
}

/** The shared part of a visitor's request: a rehearsal's hands and the visitors' ledger. */
const buildDeps = (env: Env) => ({
  ...driveDeps(env),
  ledger: productionThemeRouteBackend(env.QUOTA as DurableObjectNamespace),
});
