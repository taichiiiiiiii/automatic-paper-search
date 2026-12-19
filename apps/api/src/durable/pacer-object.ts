// Stage 1 global Pacer Durable Object (design 56 §1.5, #742). One named
// instance (`pacer`) holds the reservation ledger of src/lib/pacer.ts for
// every resource. SQLite-backed (`new_sqlite_classes` in wrangler.jsonc,
// migration tag v2). Classic fetch-style DO like quota-object.ts, so tests
// run it in plain Node with a fake DurableObjectState.
//
// Atomicity: the state is cached in memory (loaded once inside
// blockConcurrencyWhile) and every operation mutates it synchronously, then
// writes it back. No await sits between the read and the mutation, so two
// requests can never interleave inside one reserve/cancel/commit.
//
// Only src/routes/pacer.ts calls this object, after the flag and bearer
// checks; the DO itself is not reachable from the internet.

import {
  cancel,
  commit,
  DEFAULT_PACER_CONFIG,
  emptyResourceState,
  outdatedClientRefusal,
  PACER_RESOURCES,
  type PacerConfig,
  type PacerResource,
  type PacerResourceState,
  type PacerResult,
  parseCommitRequest,
  parseReserveRequest,
  parseS2BackgroundShare,
  reserve,
} from "../lib/pacer.js";

export const PACER_INSTANCE_NAME = "pacer";
export const PACER_OPS = ["reserve", "cancel", "commit"] as const;
export type PacerOp = (typeof PACER_OPS)[number];

const storageKey = (resource: PacerResource) => `pacer:${resource}`;

interface PacerEnv {
  PACER_S2_BACKGROUND_SHARE?: string;
}

export class Pacer {
  private readonly storage: DurableObjectStorage;
  private readonly config: PacerConfig;
  private readonly states = new Map<PacerResource, PacerResourceState>();
  private readonly now: () => number;
  private readonly ready: Promise<void>;

  constructor(state: DurableObjectState, env: PacerEnv | undefined, now: () => number = Date.now) {
    this.storage = state.storage;
    this.now = now;
    this.config = {
      ...DEFAULT_PACER_CONFIG,
      s2BackgroundShare: parseS2BackgroundShare(env?.PACER_S2_BACKGROUND_SHARE),
    };
    this.ready = state.blockConcurrencyWhile(async () => {
      for (const resource of PACER_RESOURCES) {
        const stored = await this.storage.get<PacerResourceState>(storageKey(resource));
        this.states.set(resource, stored ?? emptyResourceState());
      }
    });
  }

  private stateOf(resource: PacerResource): PacerResourceState {
    let s = this.states.get(resource);
    if (!s) {
      s = emptyResourceState();
      this.states.set(resource, s);
    }
    return s;
  }

  private async run(
    resource: PacerResource,
    op: (s: PacerResourceState, now: number) => PacerResult,
  ): Promise<Response> {
    const state = this.stateOf(resource);
    const result = op(state, this.now());
    await this.storage.put(storageKey(resource), state);
    return Response.json(result.body, { status: result.status });
  }

  async fetch(request: Request): Promise<Response> {
    const op = new URL(request.url).pathname.slice(1);
    if (request.method !== "POST" || !PACER_OPS.includes(op as PacerOp)) {
      return new Response("Not Found", { status: 404 });
    }
    await this.ready;
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json({ ok: false, error: "invalid_body" }, { status: 400 });
    }
    if (op === "reserve") {
      const req = parseReserveRequest(body);
      if (!req) return Response.json({ ok: false, error: "invalid_body" }, { status: 400 });
      // #769: an old client is refused before the ledger is touched (no
      // slot, no waiter, nothing stored).
      const outdated = outdatedClientRefusal(req);
      if (outdated) return Response.json(outdated.body, { status: outdated.status });
      return this.run(req.resource, (s, now) =>
        reserve(s, req, now, () => crypto.randomUUID(), this.config),
      );
    }
    const ref = parseCommitRequest(body);
    if (!ref) return Response.json({ ok: false, error: "invalid_body" }, { status: 400 });
    if (op === "cancel") {
      return this.run(ref.resource, (s, now) => cancel(s, ref.reservationId, now, this.config));
    }
    return this.run(ref.resource, (s, now) =>
      commit(s, ref.reservationId, now, this.config, { consume: ref.consume }),
    );
  }
}

export type PacerBackend = (op: PacerOp, body: unknown) => Promise<Response>;

export function productionPacerBackend(namespace: DurableObjectNamespace): PacerBackend {
  const stub = namespace.get(namespace.idFromName(PACER_INSTANCE_NAME));
  return (op, body) =>
    stub.fetch(`https://pacer.internal/${op}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
}
