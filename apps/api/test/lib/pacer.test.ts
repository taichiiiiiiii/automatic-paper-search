// #742 stage 1 global Pacer: the reservation ledger rules (design 56 §1.5).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  cancel,
  commit,
  DEFAULT_PACER_CONFIG,
  emptyResourceState,
  outdatedClientRefusal,
  PACER_CLAIM_ALLOWANCE_MS,
  PACER_CLAIM_POLL_MS,
  PACER_CLIENT_OUTDATED_RETRY_MS,
  PACER_INTERVAL_MS,
  PACER_MAX_SPAN,
  PACER_MAX_SPAN_BY_RESOURCE,
  PACER_MAX_TOMBSTONES,
  PACER_MIN_GAP_MS,
  PACER_PROTOCOL_VERSION,
  type PacerConfig,
  type PacerLane,
  type PacerResource,
  type PacerResourceState,
  type PacerResult,
  parseReservationRef,
  parseReserveRequest,
  parseS2BackgroundShare,
  reserve,
} from "../../src/lib/pacer.js";

const T0 = 1_800_000_000_000;
const S2 = PACER_INTERVAL_MS.s2;
const AX = PACER_INTERVAL_MS.arxiv;

let counter = 0;
const newId = () => {
  counter += 1;
  return `00000000-0000-4000-8000-${String(counter).padStart(12, "0")}`;
};

function ask(
  state: PacerResourceState,
  resource: PacerResource,
  lane: PacerLane,
  now: number,
  config: PacerConfig = DEFAULT_PACER_CONFIG,
  runId = "run-1",
): PacerResult {
  return reserve(state, { resource, lane, runId }, now, newId, config);
}

const nb = (r: PacerResult) => r.body.notBefore as number;
const rid = (r: PacerResult) => r.body.reservationId as string;

describe("intervals keep the real gap above each limit after the client's grace (PR2b, #766)", () => {
  const read = (p: string) =>
    readFileSync(new URL(`../../../pipeline/src/${p}`, import.meta.url), "utf8");
  const constant = (file: string, name: string): number => {
    const m = new RegExp(`export const ${name} = ([0-9_]+);`).exec(read(file));
    expect(m, `${name} in ${file}`).not.toBeNull();
    return Number(m?.[1]?.replaceAll("_", ""));
  };
  const CLIENT = "lineage/shared/pacerClient.ts";
  it("S2 ≥ S2_KEYED_INTERVAL_MS (s2Citations.ts): the global spacing is never tighter than a run's own", () => {
    expect(S2).toBeGreaterThanOrEqual(
      constant("lineage/theme/s2Citations.ts", "S2_KEYED_INTERVAL_MS"),
    );
  });
  it("min gap ≥ provider limit + margin (S2 1 req/s + 300 ms for a cold TLS connection, #768; arXiv Crawl-delay 15 s + 500 ms)", () => {
    expect(PACER_MIN_GAP_MS.s2).toBeGreaterThanOrEqual(1000 + 300);
    const crawlDelay = constant("lineage/theme/arxivPacer.ts", "ARXIV_CRAWL_DELAY_MS");
    expect(crawlDelay).toBe(15_000);
    expect(PACER_MIN_GAP_MS.arxiv).toBeGreaterThanOrEqual(crawlDelay + 500);
  });
  it("S2: interval − grace ≥ min gap; the grace covers the measured reserve round trip (#766: max 296 ms)", () => {
    const grace = constant(CLIENT, "PACER_GRACE_S2_MS");
    expect(grace).toBeGreaterThanOrEqual(300);
    expect(S2 - grace).toBeGreaterThanOrEqual(PACER_MIN_GAP_MS.s2);
  });
  it("arXiv: interval − grace ≥ min gap", () => {
    const grace = constant(CLIENT, "PACER_GRACE_ARXIV_MS");
    expect(grace).toBeGreaterThan(0);
    expect(AX - grace).toBeGreaterThanOrEqual(PACER_MIN_GAP_MS.arxiv);
  });
  it("the client's copy of the min gap matches (it caps its grace by intervalMs − min gap)", () => {
    expect(constant(CLIENT, "PACER_MIN_GAP_S2_MS")).toBe(PACER_MIN_GAP_MS.s2);
    expect(constant(CLIENT, "PACER_MIN_GAP_ARXIV_MS")).toBe(PACER_MIN_GAP_MS.arxiv);
  });
  it("#768: the client's copies of the intervals and the per-resource max span match", () => {
    const src = read(CLIENT);
    const block = (name: string): string => {
      const m = new RegExp(`export const ${name}[^=]*= \\{([^}]*)\\}`).exec(src);
      expect(m, name).not.toBeNull();
      return m?.[1] ?? "";
    };
    const intervals = block("PACER_DEFAULT_INTERVAL_MS");
    expect(intervals).toContain(`s2: ${S2}`);
    expect(intervals.replaceAll("_", "")).toContain(`arxiv: ${AX}`);
    const spans = block("PACER_MAX_SPAN_BY_RESOURCE");
    expect(spans).toContain("s2: PACER_MAX_SPAN");
    expect(spans).toContain(`arxiv: ${PACER_MAX_SPAN_BY_RESOURCE.arxiv}`);
    expect(constant(CLIENT, "PACER_MAX_SPAN")).toBe(PACER_MAX_SPAN);
    expect(PACER_MAX_SPAN_BY_RESOURCE).toEqual({ s2: PACER_MAX_SPAN, arxiv: 1 });
  });
});

describe("spacing", () => {
  it("first reservation is due now; next ones are one interval apart", () => {
    for (const [resource, interval] of [
      ["s2", S2],
      ["arxiv", AX],
    ] as const) {
      const s = emptyResourceState();
      const a = ask(s, resource, "quick", T0);
      const b = ask(s, resource, "quick", T0 + 1);
      const c = ask(s, resource, "quick", T0 + 2, DEFAULT_PACER_CONFIG, "run-2");
      expect(a.status).toBe(200);
      expect(nb(a)).toBe(T0);
      expect(a.body.waitMs).toBe(0);
      expect(nb(b)).toBe(T0 + interval);
      expect(nb(c)).toBe(T0 + 2 * interval);
      expect(c.body.waitMs).toBe(2 * interval - 2);
      expect(c.body.intervalMs).toBe(interval);
      expect(rid(c)).toMatch(new RegExp(`^${resource}_`));
    }
  });

  it("two runs interleaving never get slots closer than the interval", () => {
    const s = emptyResourceState();
    const slots: number[] = [];
    let now = T0;
    for (let i = 0; i < 40; i += 1) {
      const r = ask(s, "s2", "quick", now, DEFAULT_PACER_CONFIG, i % 2 ? "a" : "b");
      slots.push(nb(r));
      now += 300;
    }
    for (let i = 1; i < slots.length; i += 1) {
      expect(slots[i]! - slots[i - 1]!).toBeGreaterThanOrEqual(S2);
    }
  });

  it("after an idle gap the next slot is now", () => {
    const s = emptyResourceState();
    ask(s, "arxiv", "quick", T0);
    expect(nb(ask(s, "arxiv", "quick", T0 + 60_000))).toBe(T0 + 60_000);
  });

  it("resources are independent states (caller keeps one per resource)", () => {
    const s2 = emptyResourceState();
    const ax = emptyResourceState();
    ask(ax, "arxiv", "quick", T0);
    expect(nb(ask(s2, "s2", "quick", T0))).toBe(T0);
  });
});

describe("expiry: unused = sent", () => {
  it("an unused reservation still holds its slot after it expires", () => {
    const s = emptyResourceState();
    const a = ask(s, "arxiv", "quick", T0);
    const expiresAt = a.body.expiresAt as number;
    expect(expiresAt).toBe(T0 + DEFAULT_PACER_CONFIG.ttlMs);
    // After expiry the reservation is dropped but its slot stays in the anchor.
    const b = ask(s, "arxiv", "quick", expiresAt + 1);
    expect(s.reservations.map((r) => r.id)).toEqual([rid(b)]);
    expect(nb(b)).toBe(T0 + AX);
  });

  it("commit/cancel of an expired id answers 404", () => {
    const s = emptyResourceState();
    const a = ask(s, "s2", "quick", T0);
    const later = T0 + DEFAULT_PACER_CONFIG.ttlMs + 1;
    expect(commit(s, rid(a), later).status).toBe(404);
    expect(cancel(s, rid(a), later).status).toBe(404);
  });
});

describe("cancel", () => {
  it("returns the tail slot before notBefore", () => {
    const s = emptyResourceState();
    ask(s, "arxiv", "quick", T0);
    const b = ask(s, "arxiv", "quick", T0 + 1);
    expect(cancel(s, rid(b), T0 + 2)).toEqual({ status: 200, body: { ok: true } });
    expect(nb(ask(s, "arxiv", "quick", T0 + 3))).toBe(T0 + AX);
    expect(cancel(s, rid(b), T0 + 4)).toEqual({
      status: 409,
      body: { ok: false, error: "cancelled" },
    });
  });

  it("cannot cancel once notBefore has passed (counts as sent)", () => {
    const s = emptyResourceState();
    const a = ask(s, "arxiv", "quick", T0);
    expect(cancel(s, rid(a), T0)).toEqual({
      status: 409,
      body: { ok: false, error: "already_started" },
    });
    expect(nb(ask(s, "arxiv", "quick", T0 + 1))).toBe(T0 + AX);
  });

  it("cancelling a middle slot never pulls later slots closer", () => {
    const s = emptyResourceState();
    ask(s, "s2", "quick", T0);
    const b = ask(s, "s2", "quick", T0);
    const c = ask(s, "s2", "quick", T0);
    cancel(s, rid(b), T0 + 1);
    expect(nb(ask(s, "s2", "quick", T0 + 2))).toBe(nb(c) + S2);
  });

  it("unknown id answers 404", () => {
    expect(cancel(emptyResourceState(), "s2_00000000-0000-4000-8000-999999999999", T0).status).toBe(
      404,
    );
  });
});

describe("commit", () => {
  it("is refused before notBefore and moves the anchor to the commit time", () => {
    const s = emptyResourceState();
    ask(s, "s2", "quick", T0);
    const b = ask(s, "s2", "quick", T0);
    expect(commit(s, rid(b), T0 + S2 - 1)).toEqual({
      status: 409,
      body: { ok: false, error: "too_early" },
    });
    // Sent late (400 ms after notBefore): the next slot counts from then.
    expect(commit(s, rid(b), T0 + S2 + 400).status).toBe(200);
    expect(nb(ask(s, "s2", "quick", T0 + S2 + 401))).toBe(T0 + 2 * S2 + 400);
  });

  it("is idempotent", () => {
    const s = emptyResourceState();
    const a = ask(s, "s2", "quick", T0);
    expect(commit(s, rid(a), T0 + 10).status).toBe(200);
    expect(commit(s, rid(a), T0 + 900).status).toBe(200);
    expect(nb(ask(s, "s2", "quick", T0 + 901))).toBe(T0 + 10 + S2);
  });

  it("#758: 200 tells a first claim from a repeat (plain commit stays idempotent)", () => {
    const s = emptyResourceState();
    const a = ask(s, "s2", "quick", T0);
    // #766: every 200 also carries sendWithinMs (toMatchObject).
    expect(commit(s, rid(a), T0 + 10)).toMatchObject({
      status: 200,
      body: { ok: true, firstClaim: true },
    });
    expect(commit(s, rid(a), T0 + 20)).toMatchObject({
      status: 200,
      body: { ok: true, firstClaim: false },
    });
  });

  it("#758: consume is single use and independent of the client's own commit", () => {
    const s = emptyResourceState();
    const a = ask(s, "s2", "quick", T0);
    const b = ask(s, "s2", "quick", T0 + 1);
    // client committed first; the egress consume is still the first use
    expect(commit(s, rid(a), T0 + 10).body.firstClaim).toBe(true);
    expect(commit(s, rid(a), T0 + 11, DEFAULT_PACER_CONFIG, { consume: true }).body).toMatchObject({
      ok: true,
      firstClaim: true,
    });
    for (const at of [T0 + 12, T0 + 500]) {
      expect(commit(s, rid(a), at, DEFAULT_PACER_CONFIG, { consume: true })).toMatchObject({
        status: 200,
        body: { ok: true, firstClaim: false },
      });
    }
    // a plain commit after the consume is still a 200 (client path unchanged)
    expect(commit(s, rid(a), T0 + 600).status).toBe(200);
    // consume without a prior commit also claims (anchor moves to it)
    expect(
      commit(s, rid(b), nb(b) + 30, DEFAULT_PACER_CONFIG, { consume: true }).body.firstClaim,
    ).toBe(true);
    expect(nb(ask(s, "s2", "quick", nb(b) + 31))).toBe(nb(b) + 30 + S2);
    // consume follows the same refusals as commit
    const c = ask(s, "s2", "quick", nb(b) + 40);
    expect(commit(s, rid(c), nb(c) - 1, DEFAULT_PACER_CONFIG, { consume: true }).body.error).toBe(
      "too_early",
    );
  });
});

describe("commit widens the next reserve (#742 review)", () => {
  it("a background claim after notBefore pushes the next slot past notBefore + interval", () => {
    for (const [resource, interval] of [
      ["s2", S2],
      ["arxiv", AX],
    ] as const) {
      const s = emptyResourceState();
      const a = ask(s, resource, "background", T0, DEFAULT_PACER_CONFIG, "bg");
      const claimAt = nb(a) + 180; // claim (and send) 180 ms late
      expect(commit(s, rid(a), claimAt).status).toBe(200);
      const next = ask(s, resource, "quick", claimAt + 1, DEFAULT_PACER_CONFIG, "q");
      expect(nb(next)).toBe(claimAt + interval);
      expect(nb(next)).toBeGreaterThan(nb(a) + interval);
    }
  });

  it("a slot already granted before the commit keeps its time (never pulled closer)", () => {
    const s = emptyResourceState();
    const a = ask(s, "s2", "quick", T0);
    const b = ask(s, "s2", "quick", T0 + 1);
    expect(commit(s, rid(a), T0 + 100).status).toBe(200);
    expect(nb(b)).toBe(T0 + S2);
    expect(nb(ask(s, "s2", "quick", T0 + 101))).toBe(T0 + 2 * S2);
  });
});

describe("background claim race (#742 review)", () => {
  it("preempted before notBefore: the claim answers 409 preempted, never 200", () => {
    const s = emptyResourceState();
    ask(s, "s2", "background", T0, DEFAULT_PACER_CONFIG, "bg");
    const bg = ask(s, "s2", "background", T0 + 1, DEFAULT_PACER_CONFIG, "bg");
    const q = ask(s, "s2", "quick", nb(bg) - 1, DEFAULT_PACER_CONFIG, "q");
    expect(nb(q)).toBe(nb(bg));
    for (const at of [nb(bg), nb(bg) + 50]) {
      expect(commit(s, rid(bg), at)).toEqual({
        status: 409,
        body: { ok: false, error: "preempted" },
      });
    }
    // Re-reserving (once the S2 share allows it) gives a slot after the
    // quick one.
    const early = ask(s, "s2", "background", nb(bg) + 60, DEFAULT_PACER_CONFIG, "bg");
    expect(early.body.error).toBe("background_share");
    const again = ask(s, "s2", "background", nb(q) + 10_000, DEFAULT_PACER_CONFIG, "bg");
    expect(again.status).toBe(200);
    expect(nb(again) - nb(q)).toBeGreaterThanOrEqual(S2);
  });

  it("too_early before notBefore; claimed at notBefore, then quick cannot take it", () => {
    const s = emptyResourceState();
    ask(s, "arxiv", "background", T0, DEFAULT_PACER_CONFIG, "bg");
    const bg = ask(s, "arxiv", "background", T0 + 1, DEFAULT_PACER_CONFIG, "bg");
    expect(commit(s, rid(bg), nb(bg) - 1).body.error).toBe("too_early");
    expect(commit(s, rid(bg), nb(bg)).status).toBe(200);
    const q = ask(s, "arxiv", "quick", nb(bg), DEFAULT_PACER_CONFIG, "q");
    expect(nb(q)).toBe(nb(bg) + AX);
    expect(s.tombstones).toEqual([]);
  });
});

describe("tombstone cap (#742 review)", () => {
  it(`keeps at most ${PACER_MAX_TOMBSTONES} tombstones, dropping the oldest`, () => {
    expect(PACER_MAX_TOMBSTONES).toBe(256);
    const s = emptyResourceState();
    const ids: string[] = [];
    let now = T0;
    ask(s, "s2", "quick", now); // due now; later ones are pending
    for (let i = 0; i < PACER_MAX_TOMBSTONES + 40; i += 1) {
      const r = ask(s, "s2", "quick", now);
      expect(cancel(s, rid(r), now).status).toBe(200);
      ids.push(rid(r));
      now += 1;
    }
    expect(s.tombstones).toHaveLength(PACER_MAX_TOMBSTONES);
    expect(s.tombstones[0]!.id).toBe(ids[40]);
    expect(cancel(s, ids[0]!, now).status).toBe(404);
    expect(cancel(s, ids.at(-1)!, now).body.error).toBe("cancelled");
  });

  it("preemption tombstones count toward the same cap", () => {
    const small = { ...DEFAULT_PACER_CONFIG, maxTombstones: 2 };
    const s = emptyResourceState();
    const victims: string[] = [];
    let now = T0;
    for (let i = 0; i < 4; i += 1) {
      ask(s, "s2", "background", now, small, "bg"); // due now
      const bg = ask(s, "s2", "background", now + 1, small, "bg");
      ask(s, "s2", "quick", now + 2, small, "q");
      victims.push(rid(bg));
      now += 20_000; // past quick-active and every slot; tombstones still live
    }
    expect(s.tombstones.map((t) => t.id)).toEqual(victims.slice(-2));
  });
});

describe("lanes", () => {
  it("background holds at most one pending reservation per resource", () => {
    const s = emptyResourceState();
    ask(s, "s2", "background", T0, DEFAULT_PACER_CONFIG, "bg-1"); // due now
    const b = ask(s, "s2", "background", T0 + 1, DEFAULT_PACER_CONFIG, "bg-1"); // pending
    expect(b.status).toBe(200);
    const c = ask(s, "s2", "background", T0 + 2, DEFAULT_PACER_CONFIG, "bg-2");
    expect(c.status).toBe(429);
    expect(c.body).toEqual({ ok: false, error: "background_busy", retryAfterMs: nb(b) - T0 - 2 });
    // #766: once the pending one is due AND claimed, background may reserve
    // again (until the claim it is still the lane's slot).
    expect(ask(s, "s2", "background", nb(b), DEFAULT_PACER_CONFIG, "bg-2").status).toBe(429);
    expect(commit(s, rid(b), nb(b)).status).toBe(200);
    expect(ask(s, "s2", "background", nb(b), DEFAULT_PACER_CONFIG, "bg-2").status).toBe(200);
  });

  it("quick preempts a pending background slot; the background id becomes invalid", () => {
    const s = emptyResourceState();
    const sent = ask(s, "arxiv", "background", T0); // background sends at T0
    const bg = ask(s, "arxiv", "background", T0 + 1_000); // next bg slot T0+15s
    expect(nb(bg)).toBe(T0 + AX);
    const q = ask(s, "arxiv", "quick", T0 + 2_000);
    // quick waits at most one interval after the last real send (§4.1 (2)).
    expect(nb(q)).toBe(nb(sent) + AX);
    expect(q.body.waitMs as number).toBeLessThanOrEqual(AX);
    expect(commit(s, rid(bg), T0 + AX).body).toEqual({ ok: false, error: "preempted" });
    expect(cancel(s, rid(bg), T0 + 3_000).body).toEqual({ ok: false, error: "preempted" });
  });

  it("quick does not preempt a background slot that is already due", () => {
    const s = emptyResourceState();
    const bg = ask(s, "arxiv", "background", T0);
    const q = ask(s, "arxiv", "quick", T0 + 100);
    expect(commit(s, rid(bg), T0 + 200).status).toBe(200);
    expect(nb(q)).toBe(T0 + AX);
  });

  it("quick reservations are first come, first served", () => {
    const s = emptyResourceState();
    const a = ask(s, "arxiv", "quick", T0, DEFAULT_PACER_CONFIG, "q1");
    const b = ask(s, "arxiv", "quick", T0 + 1, DEFAULT_PACER_CONFIG, "q2");
    const c = ask(s, "arxiv", "quick", T0 + 2, DEFAULT_PACER_CONFIG, "q1");
    expect([nb(a), nb(b), nb(c)]).toEqual([T0, T0 + AX, T0 + 2 * AX]);
  });

  it("arXiv background is blocked while quick is active, then resumes", () => {
    const s = emptyResourceState();
    const q = ask(s, "arxiv", "quick", T0);
    const bg = ask(s, "arxiv", "background", T0 + 1);
    expect(bg.status).toBe(429);
    expect(bg.body.error).toBe("background_blocked");
    const activeUntil = nb(q) + DEFAULT_PACER_CONFIG.quickActiveMs.arxiv;
    expect(bg.body.retryAfterMs).toBe(activeUntil - T0 - 1);
    expect(ask(s, "arxiv", "background", activeUntil).status).toBe(200);
  });

  it("S2 background gets at most 1 of every N slots while quick is active", () => {
    // One quick run and one background run, each sending as soon as its
    // reservation is due and then asking for the next one.
    const s = emptyResourceState();
    const granted: Array<{ lane: PacerLane; at: number }> = [];
    const next: Record<PacerLane, number> = { quick: T0, background: T0 };
    for (let now = T0; now < T0 + 60_000; now += 50) {
      for (const lane of ["quick", "background"] as const) {
        if (now < next[lane]) continue;
        const r = ask(s, "s2", lane, now, DEFAULT_PACER_CONFIG, lane);
        if (r.status === 200) {
          granted.push({ lane, at: nb(r) });
          next[lane] = nb(r);
        } else {
          expect(["background_share", "background_busy"]).toContain(r.body.error);
          next[lane] = now + (r.body.retryAfterMs as number);
        }
      }
    }
    const order = granted.sort((a, b) => a.at - b.at);
    for (let i = 1; i < order.length; i += 1) {
      expect(order[i]!.at - order[i - 1]!.at).toBeGreaterThanOrEqual(S2);
    }
    const lanes = order.map((g) => g.lane);
    const bgCount = lanes.filter((l) => l === "background").length;
    expect(bgCount).toBeGreaterThan(5);
    for (let i = 0; i + 4 <= lanes.length; i += 1) {
      expect(lanes.slice(i, i + 4).filter((l) => l === "background").length).toBeLessThanOrEqual(1);
    }
  });

  it("a background slot granted under the S2 share is not preempted", () => {
    const s = emptyResourceState();
    for (let i = 0; i < 3; i += 1) ask(s, "s2", "quick", T0);
    const bg = ask(s, "s2", "background", T0);
    expect(bg.status).toBe(200);
    const q = ask(s, "s2", "quick", T0);
    // #766: + the claim allowance (the bg slot is claimed one round trip late).
    expect(nb(q)).toBe(nb(bg) + PACER_CLAIM_ALLOWANCE_MS.s2 + S2);
    expect(commit(s, rid(bg), nb(bg)).status).toBe(200);
  });

  it("share 0 blocks S2 background while quick is active; share 1 = no limit", () => {
    const blocked = { ...DEFAULT_PACER_CONFIG, s2BackgroundShare: 0 };
    const s = emptyResourceState();
    ask(s, "s2", "quick", T0, blocked);
    expect(ask(s, "s2", "background", T0, blocked).body.error).toBe("background_blocked");
    const open = { ...DEFAULT_PACER_CONFIG, s2BackgroundShare: 1 };
    const t = emptyResourceState();
    ask(t, "s2", "quick", T0, open);
    expect(ask(t, "s2", "background", T0, open).status).toBe(200);
  });

  it("refuses with queue_full beyond maxLive", () => {
    const small = { ...DEFAULT_PACER_CONFIG, maxLive: 3 };
    const s = emptyResourceState();
    for (let i = 0; i < 3; i += 1) expect(ask(s, "s2", "quick", T0, small).status).toBe(200);
    expect(ask(s, "s2", "quick", T0, small).body.error).toBe("queue_full");
  });
});

describe("parsers", () => {
  it("accepts only known resources, lanes and safe run ids", () => {
    expect(parseReserveRequest({ resource: "s2", lane: "quick", runId: "123-1" })).toEqual({
      resource: "s2",
      lane: "quick",
      runId: "123-1",
    });
    expect(parseReserveRequest({ resource: "openalex", lane: "quick", runId: "x" })).toBeNull();
    expect(parseReserveRequest({ resource: "s2", lane: "urgent", runId: "x" })).toBeNull();
    expect(parseReserveRequest({ resource: "s2", lane: "quick", runId: "" })).toBeNull();
    expect(parseReserveRequest({ resource: "s2", lane: "quick", runId: "a b" })).toBeNull();
    expect(
      parseReserveRequest({ resource: "s2", lane: "quick", runId: "x".repeat(129) }),
    ).toBeNull();
    expect(parseReserveRequest(null)).toBeNull();
    expect(parseReserveRequest([])).toBeNull();
  });

  it("#769: the protocol version v (optional integer 1–1000; absent = an old client)", () => {
    const base = { resource: "s2", lane: "quick", runId: "1-1" };
    expect(parseReserveRequest({ ...base, v: 2 })).toEqual({ ...base, v: 2 });
    expect(parseReserveRequest({ ...base, v: 2, span: 2 })).toEqual({ ...base, v: 2, span: 2 });
    // absent is NOT a 400: an old client must get the 429 below, never a
    // 400 (it would fall back to its own pacer on a 400)
    expect(parseReserveRequest(base)).toEqual(base);
    for (const v of ["2", 2.5, 0, -1, 1001, null]) {
      expect(parseReserveRequest({ ...base, v })).toBeNull();
    }
  });

  it("#769: outdatedClientRefusal — 429 client_outdated (10 min) below v 2, null from v 2", () => {
    expect(PACER_PROTOCOL_VERSION).toBe(2);
    const refusal = {
      status: 429,
      body: { ok: false, error: "client_outdated", retryAfterMs: 600_000 },
    };
    expect(PACER_CLIENT_OUTDATED_RETRY_MS).toBe(600_000);
    expect(outdatedClientRefusal({ resource: "s2", lane: "quick", runId: "1" })).toEqual(refusal);
    expect(
      outdatedClientRefusal({ resource: "arxiv", lane: "background", runId: "1", v: 1 }),
    ).toEqual(refusal);
    expect(outdatedClientRefusal({ resource: "s2", lane: "quick", runId: "1", v: 2 })).toBeNull();
    expect(outdatedClientRefusal({ resource: "s2", lane: "quick", runId: "1", v: 3 })).toBeNull();
  });

  it("#769: the pipeline client sends the same protocol version", () => {
    const src = readFileSync(
      new URL("../../../pipeline/src/lineage/shared/pacerClient.ts", import.meta.url),
      "utf8",
    );
    expect(src).toMatch(
      new RegExp(`export const PACER_PROTOCOL_VERSION = ${PACER_PROTOCOL_VERSION};`),
    );
  });

  it("takes the resource from the reservation id prefix", () => {
    const id = "arxiv_00000000-0000-4000-8000-000000000001";
    expect(parseReservationRef({ reservationId: id })).toEqual({
      reservationId: id,
      resource: "arxiv",
    });
    expect(parseReservationRef({ reservationId: "x_1" })).toBeNull();
    expect(parseReservationRef({})).toBeNull();
  });

  it("PACER_S2_BACKGROUND_SHARE: integer or default 4", () => {
    expect(parseS2BackgroundShare(undefined)).toBe(4);
    expect(parseS2BackgroundShare("0")).toBe(0);
    expect(parseS2BackgroundShare("8")).toBe(8);
    expect(parseS2BackgroundShare("-1")).toBe(4);
    expect(parseS2BackgroundShare("1.5")).toBe(4);
    expect(parseS2BackgroundShare("abc")).toBe(4);
  });
});

describe("#766: commit answers sendWithinMs (lateness of a committed slot counts from the claim)", () => {
  const G = PACER_MIN_GAP_MS;
  it("nothing after the slot: interval − min gap from the claim, whatever the reserve round trip", () => {
    for (const [resource, interval] of [
      ["s2", S2],
      ["arxiv", AX],
    ] as const) {
      const s = emptyResourceState();
      ask(s, resource, "background", T0, DEFAULT_PACER_CONFIG, "bg");
      const a = ask(s, resource, "background", T0 + 1, DEFAULT_PACER_CONFIG, "bg");
      // Claimed 280 ms after notBefore (reserve + commit round trips).
      const c = commit(s, rid(a), nb(a) + 280);
      expect(c.status).toBe(200);
      expect(c.body.sendWithinMs).toBe(interval - G[resource]);
      // Any later reservation is ≥ claim + interval, so a send by then
      // leaves ≥ min gap.
      const next = ask(s, resource, "quick", nb(a) + 281, DEFAULT_PACER_CONFIG, "q");
      expect(nb(next) - (nb(a) + 280 + (c.body.sendWithinMs as number))).toBeGreaterThanOrEqual(
        G[resource],
      );
    }
  });

  it("a slot granted before the claim bounds it (the claim does not move it)", () => {
    const s = emptyResourceState();
    ask(s, "s2", "background", T0, DEFAULT_PACER_CONFIG, "bg");
    const a = ask(s, "s2", "background", T0 + 1, DEFAULT_PACER_CONFIG, "bg");
    // a is due but not claimed yet: a quick slot counts from a's notBefore +
    // the claim allowance, or from now once that has passed (the claim can
    // only come later).
    const b = ask(s, "s2", "quick", nb(a) + 10, DEFAULT_PACER_CONFIG, "q");
    expect(nb(b)).toBe(nb(a) + PACER_CLAIM_ALLOWANCE_MS.s2 + S2);
    const s4 = emptyResourceState();
    ask(s4, "s2", "background", T0, DEFAULT_PACER_CONFIG, "bg");
    const a4 = ask(s4, "s2", "background", T0 + 1, DEFAULT_PACER_CONFIG, "bg");
    expect(nb(ask(s4, "s2", "quick", nb(a4) + 500, DEFAULT_PACER_CONFIG, "q"))).toBe(
      nb(a4) + 500 + S2,
    );
    const c = commit(s, rid(a), nb(a) + 150);
    // min(the slot granted before, any later one ≥ claim + interval).
    expect(c.body.sendWithinMs).toBe(Math.min(nb(b), nb(a) + 150 + S2) - G.s2 - (nb(a) + 150));
    // Claimed too late to send at all: negative, the caller must not send.
    const s3 = emptyResourceState();
    ask(s3, "s2", "background", T0, DEFAULT_PACER_CONFIG, "bg");
    const a3 = ask(s3, "s2", "background", T0 + 1, DEFAULT_PACER_CONFIG, "bg");
    ask(s3, "s2", "quick", nb(a3) + 10, DEFAULT_PACER_CONFIG, "q");
    expect(commit(s3, rid(a3), nb(a3) + 600).body.sendWithinMs).toBeLessThan(0);
  });

  it("another background run waits for the due slot's claim (background_busy), then counts from it", () => {
    const s = emptyResourceState();
    ask(s, "s2", "background", T0, DEFAULT_PACER_CONFIG, "bg");
    const a = ask(s, "s2", "background", T0 + 1, DEFAULT_PACER_CONFIG, "bg");
    const busy = ask(s, "s2", "background", nb(a) + 10, DEFAULT_PACER_CONFIG, "bg2");
    expect(busy.status).toBe(429);
    expect(busy.body).toEqual({
      ok: false,
      error: "background_busy",
      retryAfterMs: PACER_CLAIM_POLL_MS,
    });
    const c = commit(s, rid(a), nb(a) + 140);
    // The holder keeps its whole window: interval − min gap.
    expect(c.body.sendWithinMs).toBe(S2 - G.s2);
    const b = ask(s, "s2", "background", nb(a) + 150, DEFAULT_PACER_CONFIG, "bg2");
    expect(nb(b)).toBe(nb(a) + 140 + S2);
    // A due-at-once background slot (waitMs 0) is never claimed: no wait.
    const s2 = emptyResourceState();
    const d = ask(s2, "s2", "background", T0, DEFAULT_PACER_CONFIG, "bg");
    expect(d.body.waitMs).toBe(0);
    expect(ask(s2, "s2", "background", T0 + 10, DEFAULT_PACER_CONFIG, "bg2").status).toBe(200);
  });

  it("a holder that never claims blocks the background lane only until its slot expires", () => {
    const s = emptyResourceState();
    ask(s, "s2", "background", T0, DEFAULT_PACER_CONFIG, "bg");
    const a = ask(s, "s2", "background", T0 + 1, DEFAULT_PACER_CONFIG, "bg");
    expect(ask(s, "s2", "background", nb(a) + 4_000, DEFAULT_PACER_CONFIG, "bg2").status).toBe(429);
    const after = ask(s, "s2", "background", nb(a) + 5_000, DEFAULT_PACER_CONFIG, "bg2");
    expect(after.status).toBe(200);
    expect(nb(after)).toBe(nb(a) + 5_000);
  });

  it("a repeated (idempotent) commit counts from the first claim", () => {
    const s = emptyResourceState();
    const a = ask(s, "s2", "quick", T0);
    expect(commit(s, rid(a), T0 + 10).body.sendWithinMs).toBe(S2 - G.s2);
    expect(commit(s, rid(a), T0 + 110).body.sendWithinMs).toBe(S2 - G.s2 - 100);
  });
});

describe("#766: wide slots (span)", () => {
  it("parses span 1–PACER_MAX_SPAN, refuses anything else; span 1 is the old request", () => {
    const base = { resource: "s2", lane: "quick", runId: "r" };
    expect(parseReserveRequest({ ...base, span: 1 })).toEqual(base);
    expect(parseReserveRequest({ ...base, span: 2 })).toEqual({ ...base, span: 2 });
    expect(parseReserveRequest({ ...base, span: PACER_MAX_SPAN })?.span).toBe(PACER_MAX_SPAN);
    for (const span of [0, PACER_MAX_SPAN + 1, 1.5, "2", null]) {
      expect(parseReserveRequest({ ...base, span })).toBeNull();
    }
  });

  it("keeps span − 1 slots empty behind it, echoes span, and never preempts", () => {
    const s = emptyResourceState();
    ask(s, "s2", "background", T0, DEFAULT_PACER_CONFIG, "bg");
    const bg = ask(s, "s2", "background", T0 + 1, DEFAULT_PACER_CONFIG, "bg");
    const wide = reserve(s, { resource: "s2", lane: "quick", runId: "q", span: 2 }, T0 + 2, newId);
    expect(wide.body.span).toBe(2);
    // Not the background slot's time (no preemption): after it.
    expect(nb(wide)).toBe(nb(bg) + PACER_CLAIM_ALLOWANCE_MS.s2 + S2);
    // A normal quick reserve still preempts the background slot…
    const preempting = ask(s, "s2", "quick", T0 + 3, DEFAULT_PACER_CONFIG, "q2");
    expect(nb(preempting)).toBe(nb(bg));
    // …and the next one comes after the wide slot's empty slot.
    const after = ask(s, "s2", "quick", T0 + 4, DEFAULT_PACER_CONFIG, "q3");
    expect(nb(after)).toBe(nb(wide) + 2 * S2);
    expect(after.body.span).toBe(1);
  });

  it("a committed wide slot may send up to (span − 1) × interval later", () => {
    const s = emptyResourceState();
    const a = reserve(s, { resource: "s2", lane: "background", runId: "bg", span: 2 }, T0, newId);
    const c = commit(s, rid(a), T0 + 300);
    expect(c.body.sendWithinMs).toBe(2 * S2 - PACER_MIN_GAP_MS.s2 - 300);
    const next = ask(s, "s2", "quick", T0 + 301, DEFAULT_PACER_CONFIG, "q");
    expect(nb(next)).toBe(T0 + 2 * S2);
  });

  it("an expired wide slot folds its tail into the anchor", () => {
    const s = emptyResourceState();
    reserve(s, { resource: "s2", lane: "quick", runId: "q", span: 2 }, T0, newId);
    const later = T0 + S2 + 6_000;
    expect(nb(ask(s, "s2", "quick", later))).toBe(Math.max(later, T0 + 2 * S2));
  });

  it("#768 (L3): arXiv is never widened — a span request is granted span 1", () => {
    const s = emptyResourceState();
    const a = reserve(s, { resource: "arxiv", lane: "quick", runId: "q", span: 4 }, T0, newId);
    expect(a.status).toBe(200);
    expect(a.body.span).toBe(1);
    expect(s.reservations[0]?.span).toBeUndefined();
    expect(nb(ask(s, "arxiv", "quick", T0 + 1, DEFAULT_PACER_CONFIG, "q2"))).toBe(T0 + AX);
  });

  it("#768 (L3): a quick arXiv wait stays ≤ one interval even when background asked for span 4", () => {
    const s = emptyResourceState();
    // background holds a due slot (claimed) and asks for a wide pending one
    const due = reserve(
      s,
      { resource: "arxiv", lane: "background", runId: "bg", span: 4 },
      T0,
      newId,
    );
    expect(due.body.span).toBe(1);
    const pending = reserve(
      s,
      { resource: "arxiv", lane: "background", runId: "bg", span: 4 },
      T0 + 10,
      newId,
    );
    expect(pending.body.span).toBe(1);
    // quick arrives: it preempts the pending background slot (≤ one interval)
    const now = T0 + 20;
    const q = ask(s, "arxiv", "quick", now, DEFAULT_PACER_CONFIG, "q");
    expect(nb(q) - now).toBeLessThanOrEqual(AX);
    // and right after the due background slot was claimed late, too
    const s2 = emptyResourceState();
    const b = reserve(
      s2,
      { resource: "arxiv", lane: "background", runId: "bg", span: 4 },
      T0,
      newId,
    );
    commit(s2, rid(b), T0 + 500);
    const q2 = ask(s2, "arxiv", "quick", T0 + 600, DEFAULT_PACER_CONFIG, "q");
    expect(nb(q2) - (T0 + 600)).toBeLessThanOrEqual(AX);
  });
});

describe("#766: background runs are served first refused, first served", () => {
  it("a run refused earlier gets the next background slot; the other waits its turn", () => {
    const s = emptyResourceState();
    ask(s, "s2", "background", T0, DEFAULT_PACER_CONFIG, "a"); // due now, no claim
    const a = ask(s, "s2", "background", T0 + 1, DEFAULT_PACER_CONFIG, "a");
    // b is refused first (busy), then c.
    expect(ask(s, "s2", "background", T0 + 2, DEFAULT_PACER_CONFIG, "b").status).toBe(429);
    expect(ask(s, "s2", "background", T0 + 3, DEFAULT_PACER_CONFIG, "c").status).toBe(429);
    commit(s, rid(a), nb(a));
    // c comes back first but it is b's turn.
    const c = ask(s, "s2", "background", nb(a) + 1, DEFAULT_PACER_CONFIG, "c");
    expect(c.body.error).toBe("background_turn");
    expect(ask(s, "s2", "background", nb(a) + 2, DEFAULT_PACER_CONFIG, "b").status).toBe(200);
  });

  it("a waiter that went away (past its retry + slack) loses its turn; state stays bounded", () => {
    const s = emptyResourceState();
    ask(s, "s2", "background", T0, DEFAULT_PACER_CONFIG, "a");
    ask(s, "s2", "background", T0 + 1, DEFAULT_PACER_CONFIG, "a"); // pending
    const x = ask(s, "s2", "background", T0 + 2, DEFAULT_PACER_CONFIG, "x");
    expect(x.body.error).toBe("background_busy");
    // x never came back; long after its retry + slack, c is served.
    expect(ask(s, "s2", "background", T0 + 10_000, DEFAULT_PACER_CONFIG, "c").status).toBe(200);
    expect(s.backgroundWaiters).toEqual([]);
    const many = emptyResourceState();
    ask(many, "s2", "background", T0, DEFAULT_PACER_CONFIG, "h");
    ask(many, "s2", "background", T0 + 1, DEFAULT_PACER_CONFIG, "h");
    for (let i = 0; i < 40; i += 1)
      ask(many, "s2", "background", T0 + 2 + i, DEFAULT_PACER_CONFIG, `w${i}`);
    expect(many.backgroundWaiters?.length).toBe(DEFAULT_PACER_CONFIG.maxWaiters);
    // #768 review: a full queue drops the newcomers, never the head.
    expect(many.backgroundWaiters?.map((w) => w.runId)).toEqual(
      Array.from({ length: DEFAULT_PACER_CONFIG.maxWaiters }, (_, i) => `w${i}`),
    );
  });

  it("#768: a waiter k places back is told to come back ≥ k intervals later (Worker requests)", () => {
    const s = emptyResourceState();
    ask(s, "s2", "background", T0, DEFAULT_PACER_CONFIG, "h");
    const pending = ask(s, "s2", "background", T0 + 1, DEFAULT_PACER_CONFIG, "h");
    const now = T0 + 2;
    const base = nb(pending) - now;
    const a = ask(s, "s2", "background", now, DEFAULT_PACER_CONFIG, "a");
    const b = ask(s, "s2", "background", now + 1, DEFAULT_PACER_CONFIG, "b");
    const c = ask(s, "s2", "background", now + 2, DEFAULT_PACER_CONFIG, "c");
    expect(a.body.retryAfterMs).toBe(base);
    expect(b.body.retryAfterMs).toBe(base - 1 + S2);
    expect(c.body.retryAfterMs).toBe(base - 2 + 2 * S2);
    // a repeat poll keeps its place (and its offset)
    const b2 = ask(s, "s2", "background", now + 3, DEFAULT_PACER_CONFIG, "b");
    expect(b2.body.retryAfterMs).toBe(base - 3 + S2);
    expect(s.backgroundWaiters?.map((w) => w.runId)).toEqual(["a", "b", "c"]);
  });

  it("#768: ≥ 3 background runs are served in the order they were first refused", () => {
    const s = emptyResourceState();
    ask(s, "s2", "background", T0, DEFAULT_PACER_CONFIG, "h");
    let pending = ask(s, "s2", "background", T0 + 1, DEFAULT_PACER_CONFIG, "h");
    for (const [i, run] of ["a", "b", "c"].entries()) {
      expect(ask(s, "s2", "background", T0 + 2 + i, DEFAULT_PACER_CONFIG, run).status).toBe(429);
    }
    const served: string[] = [];
    let t = nb(pending);
    for (let round = 0; round < 3; round += 1) {
      commit(s, rid(pending), t);
      // everyone comes back (reverse order); only the head of the queue gets it
      for (const run of ["c", "b", "a"]) {
        if (served.includes(run)) continue;
        const r = ask(s, "s2", "background", t + 1, DEFAULT_PACER_CONFIG, run);
        if (r.status === 200) {
          served.push(run);
          pending = r;
        }
      }
      t = Math.max(t + 1, nb(pending));
    }
    expect(served).toEqual(["a", "b", "c"]);
  });
});

describe("#766 × #758: the egress consume and the claim", () => {
  it("a consume claims a needsClaim slot (others stop waiting) and moves the anchor to the real send", () => {
    const s = emptyResourceState();
    ask(s, "s2", "background", T0, DEFAULT_PACER_CONFIG, "bg");
    const a = ask(s, "s2", "background", T0 + 1, DEFAULT_PACER_CONFIG, "bg");
    expect(ask(s, "s2", "background", nb(a) + 10, DEFAULT_PACER_CONFIG, "bg2").status).toBe(429);
    const c = commit(s, rid(a), nb(a) + 100, DEFAULT_PACER_CONFIG, { consume: true });
    expect(c.body).toMatchObject({
      ok: true,
      firstClaim: true,
      sendWithinMs: S2 - PACER_MIN_GAP_MS.s2,
    });
    const b = ask(s, "s2", "background", nb(a) + 110, DEFAULT_PACER_CONFIG, "bg2");
    expect(nb(b)).toBe(nb(a) + 100 + S2);
  });

  it("the first consume after the client's own commit moves the anchor later; its own consume never cuts its window", () => {
    const s = emptyResourceState();
    const a = ask(s, "s2", "quick", T0);
    commit(s, rid(a), T0 + 10);
    const c = commit(s, rid(a), T0 + 60, DEFAULT_PACER_CONFIG, { consume: true });
    expect(s.anchor).toBe(T0 + 60);
    expect(c.body.sendWithinMs).toBe(S2 - PACER_MIN_GAP_MS.s2);
    expect(nb(ask(s, "s2", "quick", T0 + 61))).toBe(T0 + 60 + S2);
    // a repeat consume does not move it again
    commit(s, rid(a), T0 + 900, DEFAULT_PACER_CONFIG, { consume: true });
    expect(s.anchor).toBe(T0 + 60);
  });
});
