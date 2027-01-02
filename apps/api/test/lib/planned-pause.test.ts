// #1204: the operator's `planned_pause` mark. Only the exact form counts.

import { describe, expect, it } from "vitest";
import { KV_KEY_PLANNED_PAUSE } from "../../src/config.js";
import { parsePlannedPause, readPlannedPause } from "../../src/lib/planned-pause.js";

const NOW = new Date("2027-01-03T00:30:00Z");
const MARK = { v: 1, reason: "accounts are being built", since: "2027-01-02T08:16:00Z" };
const kv = (value: string | null) => ({
  get: async (key: string) => (key === KV_KEY_PLANNED_PAUSE ? value : null),
});

describe("parsePlannedPause", () => {
  it("accepts exactly version, reason and since", () => {
    expect(parsePlannedPause(MARK)).toEqual(MARK);
    expect(parsePlannedPause({ ...MARK, reason: "あ".repeat(200) })).not.toBeNull();
  });

  it.each<[string, unknown]>([
    ["null", null],
    ["a string", "true"],
    ["an array", [MARK]],
    ["an extra field", { ...MARK, until: "2027-02-01T00:00:00Z" }],
    ["no version", { reason: MARK.reason, since: MARK.since }],
    ["another version", { ...MARK, v: 2 }],
    ["a version as text", { ...MARK, v: "1" }],
    ["no reason", { v: 1, since: MARK.since }],
    ["an empty reason", { ...MARK, reason: "  " }],
    ["a long reason", { ...MARK, reason: "a".repeat(201) }],
    ["a reason of two lines", { ...MARK, reason: "a\nb" }],
    ["no since", { v: 1, reason: MARK.reason }],
    ["a date without a time", { ...MARK, since: "2027-01-02" }],
    ["a time without a zone", { ...MARK, since: "2027-01-02T08:16:00" }],
    ["another zone", { ...MARK, since: "2027-01-02T17:16:00+09:00" }],
    ["a day that does not exist", { ...MARK, since: "2026-02-30T00:00:00Z" }],
    ["a since as a number", { ...MARK, since: 1_798_877_760_000 }],
  ])("refuses %s", (_name, value) => {
    expect(parsePlannedPause(value)).toBeNull();
  });
});

describe("readPlannedPause", () => {
  it("tells a valid mark from a missing, malformed or future one", async () => {
    const read = async (value: string | null) => (await readPlannedPause(kv(value), NOW)).state;
    expect(await readPlannedPause(kv(JSON.stringify(MARK)), NOW)).toEqual({
      state: "valid",
      mark: MARK,
    });
    expect(await read(null)).toBe("missing");
    expect(await read("")).toBe("invalid");
    expect(await read("{")).toBe("invalid");
    expect(await read("true")).toBe("invalid");
    expect(await read(JSON.stringify({ ...MARK, since: "2027-01-03T00:30:00Z" }))).toBe("valid");
    expect(await read(JSON.stringify({ ...MARK, since: "2027-01-03T00:30:01Z" }))).toBe("future");
  });

  it("a KV error is unreadable, never thrown", async () => {
    const broken = { get: () => Promise.reject(new Error("KV unavailable")) };
    expect(await readPlannedPause(broken, NOW)).toEqual({ state: "unreadable" });
  });
});
