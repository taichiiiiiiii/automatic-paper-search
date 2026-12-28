// #1067 / #1073 (the #1072 and #1075 reviews): what an ended prod request, a
// prod commit the repair refused and a prod commit that landed out of order
// tell the watchdog issue, as rules over the DO's state. The same steps on
// shadow open no finding and raise the same alerts as before. The job-level
// cases are in prodPublish1058.test.ts and prodPublishRoute1073.test.ts.

import { describe, expect, it } from "vitest";
import { ackDailyFindings } from "../../src/publisher/daily-state.js";
import {
  applyRepair,
  type Channel,
  claim,
  defer,
  done,
  emptyPublisherState,
  enqueue,
  type PublisherState,
  type RuleContext,
  refObserved,
  tick,
  type VersionRow,
} from "../../src/publisher/rules.js";
import { GATE_FILES, passedGate } from "./harness.js";

const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 28, 3, 0, 0);
const SHA = (c: string) => c.repeat(40);
const VID = "v-20261228T030000Z-00000a";
const FAILED = "publisher-daily:prod_request_failed:-:req-1";
let n = 0;
const at = (now: number): RuleContext => ({
  now,
  newId: () => `id${n++}`,
  channels: ["shadow", "prod"],
});
const kinds = (s: PublisherState) => s.alerts.map((a) => a.kind);

function ask(s: PublisherState, channel: Channel, eventTime = T0) {
  return enqueue(
    s,
    at(T0),
    {
      kind: "publish",
      channel,
      request_id: "req-1",
      payload: { slug: "alpha", event_time: new Date(eventTime).toISOString() },
    },
    { container: true },
  );
}
const lease = (s: PublisherState, channel: Channel, now: number) =>
  claim(s, at(now), channel).body.lease_id as string;

/** Every way a publish request ends failed, and the one alert it always raised. */
const ENDS: Array<[string, string, (s: PublisherState, c: Channel) => void]> = [
  [
    "the job refuses it",
    "job_failed",
    (s, c) => {
      ask(s, c);
      done(s, at(T0 + MIN), lease(s, c, T0), {
        outcome: "failed",
        failure: { slug: "alpha", gate: "prod_publish:object_missing", detail: "releases/prod/x" },
      });
    },
  ],
  [
    "three runs die",
    "job_failed",
    (s, c) => {
      ask(s, c);
      for (let i = 0; i < 3; i += 1) {
        lease(s, c, T0 + i * 16 * MIN);
        tick(s, at(T0 + (i + 1) * 16 * MIN));
      }
    },
  ],
  [
    "30 minutes of waits",
    "code_drift_timeout",
    (s, c) => {
      ask(s, c);
      defer(s, at(T0), lease(s, c, T0), "rollback_hold");
      defer(s, at(T0 + 31 * MIN), lease(s, c, T0 + 31 * MIN), "rollback_hold");
    },
  ],
  [
    "it waits behind an unattributable failure",
    "publish_failed_while_blocked",
    (s, c) => {
      ask(s, c);
      s.unattributable[c] = { since: T0, detail: "x" };
      tick(s, at(T0 + 31 * MIN));
    },
  ],
  [
    "its event time is in the future",
    "future_event_time",
    (s, c) => {
      expect(ask(s, c, T0 + 60 * MIN).status).toBe(422);
    },
  ],
];

describe("#1067 before the drill: a prod request that ended failed reaches the issue once", () => {
  for (const [name, kind, end] of ENDS) {
    it(`${name}: one finding named by the request; shadow: the same alert, no finding`, () => {
      const s = emptyPublisherState();
      end(s, "prod");
      expect(s.requests["req-1"]?.status).toBe("failed");
      expect(kinds(s)).toEqual([kind]);
      expect(Object.keys(s.daily_findings)).toEqual([FAILED]);
      const f = s.daily_findings[FAILED]!;
      expect(f).toMatchObject({ kind: "prod_request_failed", sha: null, path: "req-1" });
      expect(f.message).toContain("req-1");
      expect(f.message).toContain("失敗");
      // The issue is public: codes only, never the detail.
      expect(f.message).not.toMatch(/releases\/|[\r\n]/);
      // Acknowledged: later ticks and a second enqueue do not open it again.
      expect(ackDailyFindings(s, at(T0 + 60 * MIN), { keys: [FAILED], reason: "r" }).status).toBe(
        200,
      );
      tick(s, at(T0 + 90 * MIN));
      ask(s, "prod");
      expect(Object.keys(s.daily_findings)).not.toContain(FAILED);

      const shadow = emptyPublisherState();
      end(shadow, "shadow");
      expect(shadow.requests["req-1"]?.status).toBe("failed");
      expect(kinds(shadow)).toEqual([kind]);
      expect(shadow.daily_findings).toEqual({});
    });
  }

  it("nobody runs it for 45 minutes: prod_request_expired, one finding", () => {
    const s = emptyPublisherState();
    ask(s, "prod");
    tick(s, at(T0 + 44 * MIN));
    expect(s.daily_findings).toEqual({});
    tick(s, at(T0 + 46 * MIN));
    expect(kinds(s)).toEqual(["prod_request_expired"]);
    expect(s.daily_findings[FAILED]?.message).toContain("prod_request_expired");
  });

  it("a request a version already published did not fail: no finding", () => {
    const s = emptyPublisherState();
    ask(s, "prod");
    const l = lease(s, "prod", T0);
    s.requests["req-1"]!.status = "published";
    done(s, at(T0 + MIN), l, {
      outcome: "failed",
      failure: { slug: "alpha", gate: "prod_publish:unexpected" },
    });
    expect(s.requests["req-1"]?.status).toBe("published");
    expect(s.daily_findings).toEqual({});
  });
});

function version(
  channel: Channel,
  state: "built" | "committing" | "committed" | "flipped",
  kind: VersionRow["kind"],
) {
  return {
    version_id: VID,
    channel,
    kind,
    state,
    base_tip: SHA("1"),
    data_commit: SHA("2"),
    publisher_commit: SHA("2"),
    build_epoch: 0,
    queue_item_id: "gone",
    lease_id: "l",
    request_id: "req-1",
    manifest_key: `releases/${channel}/20261228T030000Z-${VID}.json`,
    themes: ["alpha"],
    will_commit: true,
    created_at: T0 - 60 * MIN,
    committed_at: T0 - 60 * MIN,
    flipped_at: null,
    flip_seq: null,
    built_seq: 0,
    gate: { ...passedGate(SHA("1"), "publish"), passed: true } as never,
    aggregates_unverified: [],
    container: true,
  } satisfies VersionRow as VersionRow;
}

describe("#1067 before the drill: a prod commit the repair refused is told on its own", () => {
  const KEY = `publisher-daily:prod_commit_superseded:${SHA("2")}:-`;
  const repair = (channel: Channel, kind: VersionRow["kind"] = "publish") => {
    const s = emptyPublisherState();
    s.versions[VID] = version(channel, "committed", kind);
    // Condition 4 may name a private key: it stays in the DO's own alert.
    const reasons = [`releases/${channel}/x.json is missing`];
    const manifest = { ok: false, reasons, files_sha256: GATE_FILES };
    const first = applyRepair(s, at(T0), VID, manifest);
    expect(first.body).toMatchObject({ action: "superseded" });
    expect(applyRepair(s, at(T0 + MIN), VID, manifest).body).toMatchObject({ action: "skipped" });
    return s;
  };

  it("prod: one alert with every reason, one finding with the condition numbers only", () => {
    const s = repair("prod");
    expect(kinds(s)).toEqual(["prod_commit_superseded"]);
    expect(s.alerts[0]!.detail).toContain("releases/prod/x.json is missing");
    expect(Object.keys(s.daily_findings)).toEqual([KEY]);
    const { message } = s.daily_findings[KEY]!;
    expect(message).toMatch(/条件 [0-9・]*4/);
    expect(message).not.toContain("releases/");
  });

  it("shadow, and a prod rollback's own version (its record tells its end): nothing new", () => {
    for (const s of [repair("shadow"), repair("prod", "rollback")]) {
      expect(s.alerts).toEqual([]);
      expect(s.daily_findings).toEqual({});
    }
  });
});

describe("#1067 before the drill: a commit on the ref before its manifest", () => {
  const observe = (channel: Channel) => {
    const s = emptyPublisherState();
    s.versions[VID] = { ...version(channel, "built", "publish"), manifest_key: null };
    s.ledger[SHA("2")] = {
      commit_sha: SHA("2"),
      seq: 1,
      parent_shas: [SHA("1")],
      version_id: VID,
      ref: channel === "prod" ? "refs/heads/develop" : "refs/heads/cf/shadow",
      kind: "publish",
      state: "created",
      request_id: "req-1",
      created_at: T0,
    };
    ask(s, channel);
    const l = lease(s, channel, T0);
    const r = refObserved(s, at(T0), l, { channel, commits: { [SHA("2")]: true } });
    expect(r.body).toMatchObject({ commits: { [SHA("2")]: "out_of_order" } });
    return s;
  };

  it("prod: the alert as before, and one finding; shadow: the alert only", () => {
    const s = observe("prod");
    expect(kinds(s)).toEqual(["ref_before_manifest"]);
    const key = `publisher-daily:ref_before_manifest:${SHA("2")}:-`;
    expect(Object.keys(s.daily_findings)).toEqual([key]);
    expect(s.daily_findings[key]!.message).toContain(SHA("2").slice(0, 12));
    const shadow = observe("shadow");
    expect(kinds(shadow)).toEqual(["ref_before_manifest"]);
    expect(shadow.daily_findings).toEqual({});
  });
});

describe("#1067 (the #1076 review): the unattributable wait never fails a prod request that landed", () => {
  const blocked = (channel: Channel, state: "committing" | "committed" | "flipped") => {
    const s = emptyPublisherState();
    ask(s, channel);
    s.versions[VID] = { ...version(channel, state, "publish"), created_at: T0, committed_at: T0 };
    if (state === "flipped")
      Object.assign(s.requests["req-1"]!, {
        status: "published",
        published_at: T0,
        published_version_id: VID,
      });
    s.unattributable[channel] = { since: T0, detail: "x" };
    tick(s, at(T0 + 31 * MIN));
    return s;
  };
  const item = (s: PublisherState) => Object.values(s.queue)[0]!;

  for (const state of ["committing", "committed"] as const)
    it(`prod, its version ${state}: the item keeps waiting, nothing is told as failed`, () => {
      const s = blocked("prod", state);
      expect(item(s).state).toBe("pending");
      expect(s.requests["req-1"]?.status).not.toBe("failed");
      expect(kinds(s)).toEqual([]);
      expect(s.daily_findings).toEqual({});
    });

  it("prod, already published: the item ends done (published), nothing is told as failed", () => {
    const s = blocked("prod", "flipped");
    expect([item(s).state, item(s).outcome]).toEqual(["done", "published"]);
    expect(s.requests["req-1"]?.status).toBe("published");
    expect(kinds(s)).toEqual([]);
    expect(s.daily_findings).toEqual({});
  });

  it("shadow with a version in flight: fails after 30 minutes with the same alert as before", () => {
    const s = blocked("shadow", "committing");
    expect([item(s).state, item(s).outcome]).toEqual([
      "failed",
      "blocked_by_unattributable_failure",
    ]);
    expect(s.requests["req-1"]?.status).toBe("failed");
    expect(kinds(s)).toEqual(["publish_failed_while_blocked"]);
    expect(s.daily_findings).toEqual({});
  });
});
