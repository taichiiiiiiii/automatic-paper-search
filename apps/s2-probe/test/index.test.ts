import { afterEach, describe, expect, it, vi } from "vitest";
import { ProbeDO } from "../src/index.js";
import { ProbeRunner } from "../src/runner.js";

afterEach(() => vi.restoreAllMocks());

describe("GET /results", () => {
  it("calls runner.touch() (dead-man lease heartbeat)", async () => {
    const touch = vi.spyOn(ProbeRunner.prototype, "touch");
    const sql = { exec: () => ({ toArray: () => [] }) };
    const state = {
      storage: { sql, setAlarm: async () => {}, deleteAlarm: async () => {} },
    };
    const o = new ProbeDO(state as never, {} as never);
    const res = await o.fetch(new Request("https://probe.example/results"));
    expect(res.status).toBe(200);
    expect(touch).toHaveBeenCalledTimes(1);
  });
});
