// #1024 2: the one cut for a rollback's held themes. The record's list
// (`mergeHeldSlugs`) and the rollback job's plan keep their NEWEST
// `maxHeldSlugs` entries in insertion order (the record's older themes first,
// the latest job's last), so a list near the limit drops its OLDEST themes —
// never the ones the latest job just held, which the old sorted-first cut did.
// The list only informs: `clear_rollback_hold` asks for a checked tip whatever
// it says (that part is pinned in rollback-run.test.ts).

import { describe, expect, it } from "vitest";
import { keepNewestHeld, PUBLISHER_LIMITS } from "../../src/publisher/rules.js";

const seq = (n: number) => Array.from({ length: n }, (_, i) => `s${String(i).padStart(3, "0")}`);

describe("#1024 2: keepNewestHeld keeps the newest maxHeldSlugs in insertion order", () => {
  it("201 entries: the first (oldest) drops, the last 200 stay in their order (not sorted)", () => {
    const out = keepNewestHeld(seq(201));
    expect(out).toHaveLength(PUBLISHER_LIMITS.maxHeldSlugs);
    expect(out).toEqual(seq(201).slice(1));
    expect(out[0]).toBe("s001");
    expect(out.at(-1)).toBe("s200");
    expect(out).not.toContain("s000");
  });

  it("at or under the limit the list is kept whole, in insertion order", () => {
    expect(keepNewestHeld([])).toEqual([]);
    expect(keepNewestHeld(["zeta", "alpha", "mid"])).toEqual(["zeta", "alpha", "mid"]);
    expect(keepNewestHeld(seq(PUBLISHER_LIMITS.maxHeldSlugs))).toEqual(seq(200));
  });

  it("max 0 or negative keeps nothing (slice(-0) would keep everything)", () => {
    expect(keepNewestHeld(seq(3), 0)).toEqual([]);
    expect(keepNewestHeld(seq(3), -1)).toEqual([]);
  });

  it("a smaller max keeps the tail, not the head", () => {
    expect(keepNewestHeld(seq(5), 2)).toEqual(["s003", "s004"]);
  });
});
