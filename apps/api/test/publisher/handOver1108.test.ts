// #1108 (design 57 §19.9.4): the mark of a request that goes on to GitHub when
// it fails, and PUBLISHER_ENABLED as the Publisher's own object has it.

import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { fromRows, Publisher } from "../../src/durable/publisher-object.js";
import { opensBreaker, PROOF_REFUSAL_RE } from "../../src/publisher/rules.js";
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
    "verify_source_changed",
    "object_mismatch",
    "verify_proof_reused",
    // The #1118 review's list (L1).
    "gate_tree_mismatch",
    "gate_files_mismatch",
    "gate_tip_mismatch",
    "parent_is_not_base_tip",
    "bad_verify_provenance",
    "container_verdict_unprotected",
    "aggregate_unverified",
    "allow_list",
    "ref_guard",
    "version_changed",
    "release_drops_file",
  ])("%s says something about the route: told in any case", async (code) => {
    await add();
    await fail(`prod_publish:${code}`);
    expect(told()).toBe(true);
    expect(kinds()).toContain("job_failed");
  });
  const retry = async (gate?: string) => {
    const { body } = await claim();
    await call("done", {
      lease_id: body.lease_id,
      outcome: "retry",
      ...(gate ? { failure: { slug: "alpha", gate } } : {}),
    });
  };
  it.each(["verify_run_manifest_missing", "verdict_missing"])(
    "%s, three times: told once in any case, and no reason to open the breaker (#1162)",
    async (code) => {
      await add();
      for (let i = 0; i < 3; i += 1) await retry(`prod_publish:${code}`);
      expect(state().requests["r-1"]).toMatchObject({
        status: "failed",
        ...(marked ? { failure: `prod_publish:${code}:attempts_exhausted` } : {}),
      });
      expect(
        Object.keys(state().daily_findings).filter((k) => k.includes("prod_request_failed")),
      ).toHaveLength(1);
      expect(kinds().filter((k) => k === "job_failed")).toHaveLength(1);
      expect(opensBreaker(`prod_publish:${code}:attempts_exhausted`)).toBe(false);
    },
  );
  it("the tries are used up: the last code is kept, and decides", async () => {
    await add();
    await retry("prod_publish:github_502");
    await retry("prod_publish:github_502");
    expect(state().requests["r-1"]!.status).not.toBe("failed");
    expect(told()).toBe(false);
    await retry("prod_publish:version_changed");
    expect(state().requests["r-1"]).toMatchObject({
      status: "failed",
      ...(marked ? { failure: "prod_publish:version_changed:attempts_exhausted" } : {}),
    });
    expect(told()).toBe(true);
    expect(JSON.stringify(state())).toContain("version_changed");
    expect(kinds()).toContain("job_failed");
  });
  it.each([
    ["prod_publish:github_502", "prod_publish:github_502:attempts_exhausted"],
    [undefined, "retry:attempts_exhausted"],
  ])("used up for an ordinary reason (%s): GitHub's turn, no operator", async (gate, failure) => {
    await add();
    for (let i = 0; i < 3; i += 1) await retry(gate);
    expect(state().requests["r-1"]).toMatchObject({
      status: "failed",
      ...(marked ? { failure } : {}),
    });
    expect(told()).toBe(!marked);
    expect(kinds().includes("job_failed")).toBe(!marked);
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

describe("every refusal of rules.ts is on one side: told at once, or not (L1)", () => {
  const words = (text: string) => text.trim().split(/\s+/);
  /** What V proved and what would be published do not fit together. */
  const TOLD = words(`
    aggregate_trust_required aggregate_unverified bad_verify_provenance
    container_verdict_unprotected gate_files_mismatch gate_not_passed gate_required
    gate_tip_mismatch gate_tree_mismatch gate_unbound manifest_invalid parent_is_not_base_tip
    verify_aggregates_mismatch verify_aggregates_unexpected verify_aggregates_unknown
    verify_event_time_out_of_range verify_files_mismatch verify_lane_not_quick
    verify_proof_reused verify_provenance_not_container verify_provenance_not_prod
    verify_provenance_not_publish verify_removes_files verify_shadow_only verify_source_kernel
    verify_theme_mismatch verify_theme_not_requested verify_theme_shrinks verify_tip_mismatch
    version_changed
  `);
  /** An ordinary end of a visitor's publish, a malformed call, or another job's. */
  const NOT_TOLD = words(`
    aggregates_unverified_required audited_theme_is_unattributable bad_aggregates_unverified
    bad_base_tip bad_claim_target bad_commit_sha bad_commit_tree bad_commits
    bad_confirm_ref_reverted bad_cursor_from bad_expected_pointer_version_id bad_gate
    bad_held_slugs bad_ingest_payload bad_inspect_request bad_kind bad_manifest_key bad_outcome
    bad_parents bad_payload bad_prod_freshness bad_refused bad_request_id bad_reverted_tip
    bad_rollback_evidence bad_rollback_id bad_rollback_target bad_slug bad_themes bad_tip
    bad_to_version_id bad_version_id bad_version_ids bad_version_ids_required bad_version_set
    bad_version_state channel_not_allowed claim_target_not_prod commit_in_ledger
    commit_unresolved confirmation_required container_job_internal_only
    contradictory_confirmation cursor_from_required cursor_moved drill_not_committed
    drill_shadow_only drill_theme_build_only epoch_mismatch event_time_in_future
    event_time_required force_required hand_over_internal_only handback_path_not_allowed
    held_is_for_rollback held_slug_outside_rollback hold_of_another_rollback ingest_run_pending
    internal_proof_field ledger_entry_missing manifest_already_recorded no_pointer
    no_rollback_hold not_a_container_kind not_a_rollback_job not_flippable not_this_rollback
    nothing_flipped nothing_to_roll_back partial_revert_ungated payload_too_large
    plain_ingest_pending pointer_moved pointer_not_on_rollback_target pointer_version_moved
    prod_freshness_not_prod prod_freshness_required prod_version_in_flight publish_must_flip
    registered_without_commit request_id_kind_mismatch request_id_required
    reverted_tip_is_bad_commit reverted_tip_required rollback_bytes_not_target
    rollback_evidence_digest_mismatch rollback_evidence_manifest_mismatch
    rollback_evidence_not_prod_rollback rollback_evidence_other_rollback
    rollback_evidence_required rollback_evidence_tip_mismatch rollback_held_use_retry
    rollback_hold rollback_id_required rollback_in_progress rollback_item_missing
    rollback_job_shadow_only rollback_not_held_or_stuck rollback_not_prod
    rollback_not_reverting rollback_not_stuck rollback_on_another_channel rollback_pending
    rollback_running rollback_target_missing rollback_target_not_published
    rollback_version_flipped run_id_reused stale_lease stuck_after_commit stuck_is_for_rollback
    target_changed tip_not_reverted_tip tip_too_far_behind tip_too_old unchanged_internal_only
    unchanged_pointer_not_flipped unchanged_without_pointer unknown_rollback unknown_version
    use_rollback_operation verify_request_expired verify_request_failed version_exists
    version_of_another_lease version_on_another_channel will_commit_required
  `);
  const source = readFileSync(new URL("../../src/publisher/rules.ts", import.meta.url), "utf8");
  /** `refuse(status, "code")`; `refuse(status, x)` with x from a `…Problem` function. */
  const literal = [...source.matchAll(/\brefuse\(\s*\d{3},\s*"(\w+)"/g)].map((m) => m[1]!);
  const byVariable = [
    ...source.matchAll(/\brefuse\((?!\s*\d{3},\s*")[^;]*?,\s*([a-z]\w*)\s*[,)]/g),
  ].map((m) => m[1]!);
  const functions = [...source.matchAll(/^(?:export )?function (\w+)\([\s\S]*?^}/gm)];
  const problems = functions
    .filter(([, name]) => name!.endsWith("Problem"))
    .flatMap(([body]) => [...body.matchAll(/(?:return|\?|:)\s*"([a-z0-9]+(?:_[a-z0-9]+)+)"/g)])
    .map((m) => m[1]!);

  it("a new code has to be put on one of the two lists", () => {
    const found = [...new Set([...literal, ...problems])].sort();
    expect(found).toEqual([...TOLD, ...NOT_TOLD].sort());
  });
  it("the search misses no form of refusal", () => {
    expect(source.match(/\brefuse\(/g)).toHaveLength(literal.length + byVariable.length);
    expect(byVariable.length).toBeGreaterThan(9);
    for (const name of new Set(byVariable))
      for (const [, from] of source.matchAll(new RegExp(`const ${name} = (\\w+)`, "g")))
        expect(from).toMatch(/Problem$/);
  });
  it.each(["", ":attempts_exhausted"])("the rule reads them so, also with `%s`", (end) => {
    const told = (code: string) => PROOF_REFUSAL_RE.test(`prod_publish:${code}${end}`);
    expect(TOLD.filter((c) => !told(c))).toEqual([]);
    expect(NOT_TOLD.filter(told)).toEqual([]);
    // #1162: all of them open the breaker but a record that is not there.
    const opens = (code: string) => opensBreaker(`prod_publish:${code}${end}`);
    expect(TOLD.filter((c) => !opens(c))).toEqual([]);
    expect(NOT_TOLD.filter(opens)).toEqual([]);
    for (const c of ["verdict_invalid", "verdict_missing_by_hand", "verify_marker_missing"])
      expect([told(c), opens(c)]).toEqual([true, true]);
    for (const c of ["verdict_missing", "verify_run_manifest_missing"])
      expect([told(c), opens(c)]).toEqual([true, false]);
    // A longer code is another code.
    expect(told("version_changed_by_hand")).toBe(false);
  });
});
