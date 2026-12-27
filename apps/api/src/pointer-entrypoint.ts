// design 57 §3.5・§12 PR8f-1 (#1012, D-57-29): the named entrypoint the Pages
// Function's `PUBLISHER_POINTER` service binding targets
// (`{binding, service: "paperpilot-themes", entrypoint: "PublisherPointer"}`,
// wired in PR8f-2 for the `cf-shadow` preview only). A named entrypoint is
// reachable only through a service binding, never from the internet, and it
// answers nothing but the pointer read (routes/publisher-pointer.ts): the
// Function gets no DO binding (which would expose every DO op) and no token.

import { WorkerEntrypoint } from "cloudflare:workers";
import { productionPublisherBackend } from "./durable/publisher-object.js";
import { createPublisherPointerHandler } from "./routes/publisher-pointer.js";
import type { Env } from "./types.js";

export const handlePublisherPointer = createPublisherPointerHandler({
  publisher: (env: Env) => {
    if (!env.PUBLISHER) throw new TypeError("PUBLISHER Durable Object binding is required");
    return productionPublisherBackend(env.PUBLISHER);
  },
});

export class PublisherPointer extends WorkerEntrypoint<Env> {
  override async fetch(request: Request): Promise<Response> {
    return handlePublisherPointer(request, this.env);
  }
}
