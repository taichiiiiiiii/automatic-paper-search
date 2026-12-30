// #1108 (design 57 §19.9.4): the mark of a request that goes on to GitHub when
// it fails, and PUBLISHER_ENABLED as the Publisher's own object has it.

import { beforeEach, describe, expect, it } from "vitest";
import { fromRows, Publisher } from "../../src/durable/publisher-object.js";
import { memoryState } from "./harness.js";

const T0 = Date.parse("2027-02-01T09:00:00Z");
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
let clock: number;
let storage: ReturnType<typeof memoryState>;
let pub: Publisher;
const boot = (enabled = true) => {
  pub = new Publisher(storage.state, enabled ? { PUBLISHER_ENABLED: "1" } : {}, {
    now: () => clock,
  });
};
beforeEach(() => {
  clock = T0;
  storage = memoryState();
  boot();
});
const call = async (op: string, body: unknown) => {
  const res = await pub.fetch(
    new Request(`https://publisher.internal/${op}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};
const request = (over: Record<string, unknown> = {}) => ({
  kind: "publish",
  channel: "prod",
  request_id: "r-1",
  payload: { slug: "alpha", event_time: iso(clock) },
  ...over,
});
const state = () => fromRows(new Map(storage.data));
const claim = () => call("claim_request", { channel: "prod", kind: "publish", request_id: "r-1" });
const kinds = () => state().alerts.map((a) => a.kind);
const told = () => JSON.stringify(state()).includes("prod_request_failed");

describe("who may set the mark", () => {
  it("not the operator's `enqueue`, and only on a prod publish", async () => {
    for (const [op, body] of [
      ["enqueue", request({ hand_over: true, channel: "shadow" })],
      ["enqueue_container", request({ hand_over: false })],
      ["enqueue_container", request({ hand_over: true, channel: "shadow" })],
    ] as const)
      expect(await call(op, body)).toMatchObject({
        status: 400,
        body: { error: "hand_over_internal_only" },
      });
    expect(state().requests).toEqual({});
  });
  it("whoever records the request first decides; a second call changes nothing", async () => {
    await call("enqueue_container", request({ hand_over: true }));
    await call("enqueue_container", request({ hand_over: true }));
    await call("enqueue_container", request());
    expect(state().requests["r-1"]!.hand_over).toBe(true);
    await call("enqueue_container", request({ request_id: "r-2" }));
    await call("enqueue_container", request({ request_id: "r-2", hand_over: true }));
    expect(state().requests["r-2"]).not.toHaveProperty("hand_over");
  });
});

describe.each([true, false])("a failure of a request with the mark: %s", (marked) => {
  const add = (over: Record<string, unknown> = {}) =>
    call("enqueue_container", request({ ...(marked ? { hand_over: true } : {}), ...over }));
  const fail = async (gate: string) => {
    const { body } = await claim();
    await call("done", {
      lease_id: body.lease_id,
      outcome: "failed",
      failure: { slug: "alpha", gate },
    });
  };
  it("not_fast_forward", async () => {
    await add();
    await fail("prod_publish:not_fast_forward");
    expect(state().requests["r-1"]).toMatchObject({ status: "failed" });
    expect(told()).toBe(!marked);
    expect(kinds().includes("job_failed")).toBe(!marked);
    const { body } = await call("prod_publish_inspect", {
      request_id: "r-1",
      verify_run: "v",
      source_run: "a",
    });
    expect(body.routed).toEqual(
      marked
        ? {
            failure: "prod_publish:not_fast_forward",
            commit: null,
            superseded: false,
            unresolved: false,
          }
        : undefined,
    );
  });
  it("the 30 minutes are over", async () => {
    await add();
    clock += 50 * MIN;
    await pub.alarm();
    expect(state().requests["r-1"]).toMatchObject({ status: "failed" });
    expect(told()).toBe(!marked);
    expect(kinds().includes("prod_request_expired")).toBe(!marked);
  });
  it("an event time in the future fails it without a queue item", async () => {
    await add({ payload: { slug: "alpha", event_time: iso(clock + 60 * MIN) } });
    expect(state().requests["r-1"]).toMatchObject({ status: "failed" });
    expect(told()).toBe(!marked);
  });
  it.each([
    "prod_publish:verify_source_changed",
    "prod_publish:object_mismatch",
    "prod_publish:verify_proof_reused",
  ])("%s says something about the route: told in any case", async (gate) => {
    await add();
    await fail(gate);
    expect(told()).toBe(true);
    expect(kinds()).toContain("job_failed");
  });
});

describe("PUBLISHER_ENABLED is gone for this object", () => {
  it("a marked request is not recorded, not claimed; the operator's own is untouched", async () => {
    await call("enqueue_container", request({ hand_over: true }));
    await call("enqueue_container", request({ request_id: "r-2" }));
    boot(false);
    const off = { status: 409, body: { ok: false, error: "publisher_off" } };
    const before = state();
    expect(await claim()).toEqual(off);
    expect(
      await call("enqueue_container", request({ request_id: "r-3", hand_over: true })),
    ).toEqual(off);
    expect(state()).toEqual(before);
    expect(
      (await call("claim_request", { channel: "prod", kind: "publish", request_id: "r-2" })).body
        .item,
    ).toMatchObject({ request_id: "r-2" });
  });
  it("nor prepared, when the flag went after the claim", async () => {
    await call("enqueue_container", request({ hand_over: true }));
    const { body } = await claim();
    boot(false);
    expect(
      await call("prepare_commit", { lease_id: body.lease_id, version_id: "v", manifest_key: "k" }),
    ).toEqual({ status: 409, body: { ok: false, error: "publisher_off" } });
  });
});
