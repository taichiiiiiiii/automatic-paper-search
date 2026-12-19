/**
 * design 57 §3.4 / §11 I2 (#785): property tests of the as_of rule
 * `as_of = max(event_time, tip_as_of)`. Seeded generator (no new
 * dependency); every property runs over the same 2000 random cases.
 */
import { describe, expect, it } from "vitest";
import {
  AS_OF_RE,
  asOfNow,
  CLOCK_SKEW_ALLOWANCE_SECONDS,
  epochSecond,
  FutureEventTimeError,
  formatAsOf,
  type ReleaseJobKind,
  resolveAsOf,
  tipAsOfFromQualityManifest,
} from "../../../src/release/version/asOf.js";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const BASE = epochSecond("2026-12-20T00:00:00Z");
const DAY = 86_400;

interface Case {
  eventSec: number;
  tipSec: number | null;
  /** tip written with a sub-second fraction or a +00:00 offset (still valid input). */
  tipText: string | null;
  nowSec: number;
}

function cases(n: number, seed = 785): Case[] {
  const rnd = mulberry32(seed);
  const out: Case[] = [];
  for (let i = 0; i < n; i += 1) {
    const eventSec = BASE + Math.floor(rnd() * 30 * DAY);
    const r = rnd();
    let tipSec: number | null = null;
    if (r > 0.1) {
      // near the event time most of the time (the interesting region), sometimes far
      const spread = r > 0.8 ? 30 * DAY : 600;
      tipSec = eventSec + Math.floor((rnd() * 2 - 1) * spread);
    }
    let tipText: string | null = null;
    if (tipSec !== null) {
      const shape = rnd();
      tipText =
        shape < 0.6
          ? formatAsOf(tipSec)
          : shape < 0.8
            ? `${formatAsOf(tipSec).slice(0, -1)}.${String(Math.floor(rnd() * 1000)).padStart(3, "0")}Z`
            : `${formatAsOf(tipSec).slice(0, -1)}+00:00`;
    }
    const nowSec = Math.max(eventSec, tipSec ?? 0) + Math.floor(rnd() * 3600);
    out.push({ eventSec, tipSec, tipText, nowSec });
  }
  return out;
}

const CASES = cases(2000);
const at = (sec: number) => new Date(sec * 1000);

describe("design 57 §3.4 as_of = max(event_time, tip_as_of) (I2)", () => {
  it("is deterministic: same inputs → same as_of, whatever the wall clock", () => {
    for (const c of CASES) {
      const eventTime = formatAsOf(c.eventSec);
      const a = resolveAsOf({ kind: "publish", eventTime, tipAsOf: c.tipText, now: at(c.nowSec) });
      const b = resolveAsOf({
        kind: "publish",
        eventTime,
        tipAsOf: c.tipText,
        now: at(c.nowSec + 7 * DAY),
      });
      expect(b.asOf).toBe(a.asOf);
      expect(b.inputs).toEqual(a.inputs);
    }
  });

  it("is ≥ event_time and ≥ tip_as_of, and equals the larger one (whole seconds)", () => {
    for (const c of CASES) {
      const { asOf } = resolveAsOf({
        kind: "publish",
        eventTime: formatAsOf(c.eventSec),
        tipAsOf: c.tipText,
        now: at(c.nowSec),
      });
      expect(asOf).toMatch(AS_OF_RE);
      const s = epochSecond(asOf);
      expect(s).toBeGreaterThanOrEqual(c.eventSec);
      if (c.tipSec !== null) expect(s).toBeGreaterThanOrEqual(c.tipSec);
      expect(s).toBe(Math.max(c.eventSec, c.tipSec ?? c.eventSec));
    }
  });

  it("returns the event time byte-for-byte when the tip is not later (non-overlapping runs unchanged)", () => {
    let hits = 0;
    for (const c of CASES) {
      if (c.tipSec !== null && c.tipSec > c.eventSec) continue;
      hits += 1;
      const eventTime = formatAsOf(c.eventSec);
      expect(
        resolveAsOf({ kind: "publish", eventTime, tipAsOf: c.tipText, now: at(c.nowSec) }).asOf,
      ).toBe(eventTime);
    }
    expect(hits).toBeGreaterThan(500);
  });

  it("is monotone in tip_as_of (never smaller than the tip it was built from)", () => {
    for (const c of CASES) {
      if (c.tipSec === null) continue;
      const eventTime = formatAsOf(c.eventSec);
      const lo = resolveAsOf({
        kind: "publish",
        eventTime,
        tipAsOf: formatAsOf(c.tipSec),
        now: at(c.nowSec),
      });
      const hi = resolveAsOf({
        kind: "publish",
        eventTime,
        tipAsOf: formatAsOf(c.tipSec + 1),
        now: at(c.nowSec + 1),
      });
      expect(epochSecond(hi.asOf)).toBeGreaterThanOrEqual(epochSecond(lo.asOf));
    }
  });

  it("refuses only a publish event time more than 120 s in the future", () => {
    const now = BASE;
    for (let skew = -5; skew <= CLOCK_SKEW_ALLOWANCE_SECONDS + 5; skew += 1) {
      const eventTime = formatAsOf(now + skew);
      const run = () => resolveAsOf({ kind: "publish", eventTime, tipAsOf: null, now: at(now) });
      if (skew > CLOCK_SKEW_ALLOWANCE_SECONDS) expect(run).toThrow(FutureEventTimeError);
      else expect(run().asOf).toBe(eventTime);
    }
    // sub-second wall clock is floored, never rounded up
    expect(() =>
      resolveAsOf({
        kind: "publish",
        eventTime: formatAsOf(now + CLOCK_SKEW_ALLOWANCE_SECONDS),
        tipAsOf: null,
        now: new Date(now * 1000 + 999),
      }),
    ).not.toThrow();
  });

  it("a future tip_as_of only yields a notice, for every kind, and still wins", () => {
    const now = BASE;
    const tip = formatAsOf(now + 3 * 3600);
    for (const kind of ["publish", "ingest", "rebuild", "rollback"] as ReleaseJobKind[]) {
      const r = resolveAsOf({
        kind,
        eventTime: kind === "publish" ? formatAsOf(now) : undefined,
        tipAsOf: tip,
        now: at(now),
      });
      expect(r.asOf).toBe(tip);
      expect(r.notices).toHaveLength(1);
      expect(r.notices[0]).toMatch(/continuing/);
    }
    const quiet = resolveAsOf({
      kind: "ingest",
      tipAsOf: formatAsOf(now + CLOCK_SKEW_ALLOWANCE_SECONDS),
      now: at(now),
    });
    expect(quiet.notices).toEqual([]);
  });

  it("non-publish kinds take the tip's as_of as their event time; publish needs one", () => {
    for (const c of CASES.slice(0, 200)) {
      if (c.tipSec === null) continue;
      const r = resolveAsOf({ kind: "ingest", tipAsOf: c.tipText, now: at(c.nowSec) });
      expect(epochSecond(r.asOf)).toBe(c.tipSec);
      expect(r.inputs.event_time).toBe(formatAsOf(c.tipSec));
      expect(r.inputs.tip_as_of).toBe(c.tipText);
    }
    expect(() => resolveAsOf({ kind: "publish", tipAsOf: null, now: at(BASE) })).toThrow(
      /event time/,
    );
    expect(() => resolveAsOf({ kind: "ingest", tipAsOf: null, now: at(BASE) })).toThrow(/as_of/);
    expect(() =>
      resolveAsOf({
        kind: "publish",
        eventTime: "2026-12-20T00:00:00.5Z",
        tipAsOf: null,
        now: at(BASE),
      }),
    ).toThrow(TypeError);
  });

  it("reads tip_as_of from a quality manifest; malformed values throw", () => {
    expect(tipAsOfFromQualityManifest(null)).toBeNull();
    expect(tipAsOfFromQualityManifest('{"as_of":"2026-12-11T04:46:18Z"}')).toBe(
      "2026-12-11T04:46:18Z",
    );
    expect(() => tipAsOfFromQualityManifest("{}")).toThrow();
    expect(() => tipAsOfFromQualityManifest('{"as_of":"yesterday"}')).toThrow();
    expect(() => tipAsOfFromQualityManifest('{"as_of":"2026-12-11T04:46:18"}')).toThrow(/timezone/);
    expect(() => tipAsOfFromQualityManifest("not json")).toThrow();
    expect(asOfNow(new Date("2026-12-20T01:02:03.999Z"))).toBe("2026-12-20T01:02:03Z");
  });
});
