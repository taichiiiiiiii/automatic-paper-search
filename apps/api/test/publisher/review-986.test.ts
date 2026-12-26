// #986 (before stage 4, the rest of #985):
//  1. a Container job is MARKED by the DO at enqueue (`container`, set only by
//     the internal op `enqueue_container`), and every Container rule judges
//     the mark — not the request id prefix / `manifest_key` heuristic, which
//     missed a job named neither way. Rows stored before #986 (no mark, e.g.
//     the live `shadow-run-` items) keep the heuristic.
//  3. a theme build's version that an ingest flip settles as `superseded`
//     (first step of the chain) can only be one whose job already ended: a
//     live theme-build job is claimed ahead of any ingest.
//  5. the proofs (`cursor_from`, `aggregates_unverified`) come from the
//     Worker's own jobs through internal ops; a raw PUBLISHER_TOKEN caller
//     on /api/publisher/:op can neither send them nor register a Container
//     job (D-57-20/21).
// Paths come from SERVED_EXACT_PATHS (this test reads no repo file, G8).

import { describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import {
  PUBLISHER_INTERNAL_OPS,
  PUBLISHER_OPS,
  Publisher,
  type PublisherBackend,
} from "../../src/durable/publisher-object.js";
import { recordIngestVerdict } from "../../src/publisher/ingest-verdict-state.js";
import {
  claim,
  containerVerdictJob,
  containerVersion,
  done,
  donePublic,
  emptyPublisherState,
  enqueue,
  ledgerCreated,
  type PublisherState,
  prepareCommit,
  type RuleContext,
  refUpdated,
  registerVersion,
  registerVersionInternal,
  registerVersionPublic,
  type VersionRow,
} from "../../src/publisher/rules.js";
import type { Env } from "../../src/types.js";
import { GATE_FILES, memoryState, passedGate } from "./harness.js";

const T0 = Date.UTC(2026, 11, 26);
const SHA = (c: string) => c.repeat(40);
const T = SHA("2");
const EVENT = "2026-12-26T00:00:00Z";
const RUN_PAYLOAD = { slot: "shadow-0", run_id: "r1", manifest_key: "releases/shadow/r1.json" };
const vid = (n: number) => `v-20261226T000000Z-${n.toString(16).padStart(6, "0")}`;
const MARKED = { container: true } as const;

function ctxAt(now: number, channels: RuleContext["channels"] = ["shadow", "prod"]): RuleContext {
  let n = 0;
  return {
    now,
    newId: () => {
      n += 1;
      return `id${n}`;
    },
    channels,
  };
}

function claimedOne(
  enq: Parameters<typeof enqueue>[2],
  opts: { container?: boolean } = {},
  s: PublisherState = emptyPublisherState(),
) {
  const c = ctxAt(T0);
  const e = enqueue(s, c, enq, opts);
  expect(e.status).toBe(200);
  const cl = claim(s, c).body;
  return { s, c, lease: cl.lease_id as string, itemId: (cl.item as { item_id: string }).item_id };
}

const reg = (over: Record<string, unknown> = {}) => ({
  version_id: vid(1),
  base_tip: T,
  will_commit: true,
  gate: passedGate(T, "publish"),
  ...over,
});

describe("#986 1: the DO judges a Container job by its mark", () => {
  it("counterexample: a marked job named neither `shadow-run-` nor with a `manifest_key` meets the tripwire on prod", () => {
    const j = claimedOne(
      { kind: "publish", channel: "prod", request_id: "stage4-r1", payload: { event_time: EVENT } },
      MARKED,
    );
    expect(j.s.queue[j.itemId]!.container).toBe(true);
    expect(containerVerdictJob(j.s.queue[j.itemId]!)).toBe(true);
    // Before #986 the heuristic said "not a Container job": this registered (200) on prod.
    const r = registerVersionInternal(
      j.s,
      j.c,
      j.lease,
      reg({ cursor_from: null, aggregates_unverified: [] }),
    );
    expect(r).toMatchObject({ status: 409, body: { error: "container_verdict_unprotected" } });
    expect(Object.keys(j.s.versions)).toHaveLength(0);
  });

  it("the public enqueue stores every item unmarked and refuses Container-shaped jobs", () => {
    const s = emptyPublisherState();
    const c = ctxAt(T0);
    for (const req of [
      {
        kind: "publish",
        channel: "shadow",
        request_id: "shadow-run-x",
        payload: { event_time: EVENT },
      },
      {
        kind: "publish",
        channel: "shadow",
        request_id: "req-1",
        payload: { ...RUN_PAYLOAD, event_time: EVENT },
      },
      { kind: "ingest", channel: "shadow", payload: RUN_PAYLOAD },
      { kind: "rebuild", channel: "shadow", payload: { slug: "beta", manifest_key: "k" } },
    ] as const) {
      expect(enqueue(s, c, req as never)).toMatchObject({
        status: 400,
        body: { error: "container_job_internal_only" },
      });
    }
    expect(Object.keys(s.queue)).toHaveLength(0);
    expect(enqueue(s, c, { kind: "ingest", channel: "shadow" }).status).toBe(200);
    expect(Object.values(s.queue).map((i) => i.container)).toEqual([false]);
  });

  it("enqueue_container: only publish / ingest, an ingest must name its run, one request id is one kind", () => {
    const s = emptyPublisherState();
    const c = ctxAt(T0);
    expect(
      enqueue(s, c, { kind: "rebuild", channel: "shadow", payload: {} }, MARKED),
    ).toMatchObject({
      status: 400,
      body: { error: "not_a_container_kind" },
    });
    expect(enqueue(s, c, { kind: "ingest", channel: "shadow", payload: {} }, MARKED)).toMatchObject(
      {
        status: 400,
        body: { error: "bad_ingest_payload" },
      },
    );
    const pub = {
      kind: "publish",
      channel: "shadow",
      request_id: "req-1",
      payload: { event_time: EVENT },
    } as const;
    expect(enqueue(s, c, pub).status).toBe(200);
    expect(enqueue(s, c, pub, MARKED)).toMatchObject({
      status: 409,
      body: { error: "request_id_kind_mismatch" },
    });
  });

  it("backward compatibility: a row stored before #986 (no mark) keeps the old heuristic", () => {
    const j = claimedOne(
      {
        kind: "publish",
        channel: "prod",
        request_id: "shadow-run-live",
        payload: { event_time: EVENT },
      },
      MARKED,
    );
    delete j.s.queue[j.itemId]!.container; // as the live DO stored it
    expect(containerVerdictJob(j.s.queue[j.itemId]!)).toBe(true);
    expect(registerVersionPublic(j.s, j.c, j.lease, reg())).toMatchObject({
      status: 409,
      body: { error: "container_job_internal_only" },
    });
    expect(
      registerVersionInternal(
        j.s,
        j.c,
        j.lease,
        reg({ cursor_from: null, aggregates_unverified: [] }),
      ),
    ).toMatchObject({ status: 409, body: { error: "container_verdict_unprotected" } });
    // A version row: its own mark, else its item's, else (item pruned) the request id.
    const row = { request_id: "shadow-run-old", queue_item_id: "gone" } as VersionRow;
    expect(containerVersion(j.s, row)).toBe(true);
    expect(containerVersion(j.s, { ...row, container: false })).toBe(false);
    expect(containerVersion(j.s, { ...row, request_id: "stage4-x", container: true })).toBe(true);
  });

  it("the version row keeps the item's mark (the repair judges it after the item is pruned)", () => {
    const j = claimedOne(
      {
        kind: "publish",
        channel: "shadow",
        request_id: "stage4-r2",
        payload: { event_time: EVENT },
      },
      MARKED,
    );
    expect(
      registerVersionInternal(
        j.s,
        j.c,
        j.lease,
        reg({ cursor_from: null, aggregates_unverified: [] }),
      ).status,
    ).toBe(200);
    expect(j.s.versions[vid(1)]!.container).toBe(true);
  });

  it("record_ingest_verdict refuses an ingest item the DO did not mark", () => {
    const j = claimedOne({ kind: "ingest", channel: "shadow", payload: RUN_PAYLOAD }, MARKED);
    j.s.cursor.shadow = SHA("1");
    j.s.queue[j.itemId]!.container = false;
    const r = recordIngestVerdict(j.s, j.c, {
      lease_id: j.lease,
      outcome: "unchanged",
      verdict: {} as never,
    });
    expect(r).toMatchObject({ status: 409, body: { error: "not_a_container_job" } });
  });
});

describe("#986 5: the proofs are the Worker's; a raw PUBLISHER_TOKEN caller cannot set them", () => {
  const TOKEN = "publisher-test-token-0123456789";
  function setup() {
    const { state } = memoryState();
    const publisher = new Publisher(state, {}, { now: () => T0 });
    const backend: PublisherBackend = (op, body) =>
      publisher.fetch(
        new Request(`https://publisher.internal/${op}`, {
          method: op === "state" ? "GET" : "POST",
          headers: { "content-type": "application/json" },
          ...(op === "state" ? {} : { body: JSON.stringify(body) }),
        }),
      );
    const app = createApp({
      fetch: async () => {
        throw new Error("no upstream fetch");
      },
      quota: () => {
        throw new Error("quota unused");
      },
      publisher: () => backend,
    });
    const env = {
      GH_OWNER: "o",
      GH_REPO: "r",
      GH_WORKFLOW_FILE: "theme-on-demand.yml",
      GH_REF: "develop",
      DISPATCH_MODE: "live",
      CONFIG_KV: { get: async () => null },
      PUBLISHER_ENABLED: "1",
      PUBLISHER_TOKEN: TOKEN,
    } as unknown as Env;
    /** The raw bearer caller: /api/publisher/:op with the PUBLISHER_TOKEN. */
    const bearer = async (op: string, body: unknown = {}) => {
      const r = await app.request(
        `/api/publisher/${op}`,
        {
          method: op === "state" ? "GET" : "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
          ...(op === "state" ? {} : { body: JSON.stringify(body) }),
        },
        env,
      );
      const text = await r.text();
      let json: Record<string, unknown> = {};
      try {
        json = JSON.parse(text) as Record<string, unknown>;
      } catch {}
      return { status: r.status, body: json, text };
    };
    const internal = async (op: string, body: unknown) => {
      const r = await backend(op as never, body);
      return { status: r.status, body: (await r.json()) as Record<string, unknown> };
    };
    return { bearer, internal };
  }

  it("the internal ops are not on /api/publisher/:op (404)", async () => {
    const { bearer } = setup();
    for (const op of ["enqueue_container", "register_version_internal", "done_internal"]) {
      expect(PUBLISHER_OPS as readonly string[]).not.toContain(op);
      expect(PUBLISHER_INTERNAL_OPS as readonly string[]).toContain(op);
      const r = await bearer(op, {});
      expect(r.status).toBe(404);
      expect(r.text).toBe("Not Found");
    }
  });

  it("counterexample: the bearer claims the Worker's theme-build job and forges cursor_from / aggregates_unverified: [] — refused, no version row", async () => {
    const { bearer, internal } = setup();
    expect(
      (
        await internal("enqueue_container", {
          kind: "publish",
          channel: "shadow",
          request_id: "shadow-run-r1",
          payload: { event_time: EVENT },
        })
      ).status,
    ).toBe(200);
    const c = await bearer("claim");
    expect(c.status).toBe(200);
    const base = {
      lease_id: c.body.lease_id,
      version_id: vid(1),
      base_tip: T,
      will_commit: true,
      themes: ["beta"],
      gate: passedGate(T, "publish"),
    };
    // Before #986 this answered 200: the stored cursor is null, so the forged proof matched
    // and the flip would have moved the shadow cursor to T on the caller's word.
    expect(await bearer("register_version", { ...base, cursor_from: null })).toMatchObject({
      status: 400,
      body: { error: "internal_proof_field" },
    });
    expect(await bearer("register_version", { ...base, aggregates_unverified: [] })).toMatchObject({
      status: 400,
      body: { error: "internal_proof_field" },
    });
    // Without the fields: a Container job is the Worker's to register.
    expect(await bearer("register_version", base)).toMatchObject({
      status: 409,
      body: { error: "container_job_internal_only" },
    });
    // The public enqueue cannot make one unmarked either.
    expect(
      await bearer("enqueue", {
        kind: "publish",
        channel: "shadow",
        request_id: "shadow-run-r2",
        payload: { event_time: EVENT },
      }),
    ).toMatchObject({ status: 400, body: { error: "container_job_internal_only" } });
    const st = await bearer("state");
    expect(st.status).toBe(200);
    // The Worker's own internal register still works on the same lease.
    expect(
      (
        await internal("register_version_internal", {
          ...base,
          cursor_from: null,
          aggregates_unverified: [],
        })
      ).status,
    ).toBe(200);
  });

  it("done: the bearer cannot send cursor_from, nor end a Container job `unchanged`", async () => {
    const { bearer, internal } = setup();
    await internal("enqueue_container", {
      kind: "ingest",
      channel: "shadow",
      payload: RUN_PAYLOAD,
    });
    const c = await bearer("claim");
    const lease = c.body.lease_id;
    expect(
      await bearer("done", { lease_id: lease, outcome: "unchanged", tip: T, cursor_from: null }),
    ).toMatchObject({ status: 400, body: { error: "internal_proof_field" } });
    expect(await bearer("done", { lease_id: lease, outcome: "unchanged", tip: T })).toMatchObject({
      status: 409,
      body: { error: "container_job_internal_only" },
    });
    // retry / failed stay public (the Worker's jobs end those through `done`).
    expect((await bearer("done", { lease_id: lease, outcome: "retry" })).status).toBe(200);
  });

  it("a plain (unmarked) job registers through the public op without proofs, as before", async () => {
    const { bearer } = setup();
    expect((await bearer("enqueue", { kind: "ingest", channel: "shadow" })).status).toBe(200);
    const c = await bearer("claim");
    const r = await bearer("register_version", {
      lease_id: c.body.lease_id,
      version_id: vid(1),
      base_tip: T,
      will_commit: false,
      gate: passedGate(T, "ingest"),
    });
    expect(r.status).toBe(200);
  });

  it("the internal register requires both proofs from a Container job", () => {
    const j = claimedOne({ kind: "ingest", channel: "shadow", payload: RUN_PAYLOAD }, MARKED);
    expect(
      registerVersionInternal(j.s, j.c, j.lease, reg({ aggregates_unverified: [] })),
    ).toMatchObject({
      status: 400,
      body: { error: "cursor_from_required" },
    });
    expect(registerVersionInternal(j.s, j.c, j.lease, reg({ cursor_from: null }))).toMatchObject({
      status: 400,
      body: { error: "aggregates_unverified_required" },
    });
    expect(Object.keys(j.s.versions)).toHaveLength(0);
  });

  it("donePublic and the rule agree on everything but the proof (unit)", () => {
    const j = claimedOne({ kind: "ingest", channel: "shadow" });
    expect(
      donePublic(j.s, j.c, j.lease, { outcome: "unchanged", tip: T, cursor_from: null }),
    ).toMatchObject({
      status: 400,
    });
    expect(donePublic(j.s, j.c, j.lease, { outcome: "unchanged", tip: T }).status).toBe(200);
  });
});

describe("#986 3: a theme build superseded at the chain's first step", () => {
  /** A theme-build version P committed on cf/shadow (ref updated) but not flipped. */
  function committedThemeBuild() {
    const s = emptyPublisherState();
    s.cursor.shadow = SHA("1");
    const c = ctxAt(T0, ["shadow"]);
    enqueue(
      s,
      c,
      {
        kind: "publish",
        channel: "shadow",
        request_id: "shadow-run-p",
        payload: { event_time: EVENT },
      },
      MARKED,
    );
    const cl = claim(s, c).body;
    const lease = cl.lease_id as string;
    expect(
      registerVersion(s, c, lease, {
        ...reg(),
        themes: ["beta"],
        gate: passedGate(T, "publish", { files_sha256: GATE_FILES }),
        cursor_from: SHA("1"),
        aggregates_unverified: [],
      }).status,
    ).toBe(200);
    const P = SHA("e");
    ledgerCreated(s, c, lease, {
      version_id: vid(1),
      commit_sha: P,
      parent_shas: [SHA("5"), T],
      commit_tree: SHA("e"),
    });
    prepareCommit(
      s,
      c,
      lease,
      { version_id: vid(1), manifest_key: `releases/shadow/20261226T000000Z-${vid(1)}.json` },
      { ok: true, reasons: [], files_sha256: GATE_FILES },
    );
    refUpdated(s, c, lease, { version_id: vid(1) });
    expect(s.versions[vid(1)]!.state).toBe("committed");
    return { s, c, lease, itemId: (cl.item as { item_id: string }).item_id };
  }

  it("while the theme-build job lives (back in the queue after a refused flip), it is claimed before any ingest", () => {
    const k = committedThemeBuild();
    expect(done(k.s, k.c, k.lease, { outcome: "retry" }).status).toBe(200);
    enqueue(k.s, k.c, { kind: "ingest", channel: "shadow", payload: RUN_PAYLOAD }, MARKED);
    const next = claim(k.s, { ...k.c, now: k.c.now + 60_000 }).body;
    // So no ingest can flip over P while P's request can still publish its theme.
    expect(next.item).toMatchObject({ item_id: k.itemId, kind: "publish" });
    expect(k.s.requests["shadow-run-p"]!.status).toBe("building");
  });

  it("once its job has failed, the request stays failed with a job_failed alert (re-run under a new run id)", () => {
    const k = committedThemeBuild();
    expect(done(k.s, k.c, k.lease, { outcome: "failed" }).status).toBe(200);
    expect(k.s.requests["shadow-run-p"]!.status).toBe("failed");
    expect(Object.values(k.s.alerts).map((a) => a.kind)).toContain("job_failed");
  });
});
