// #1108: only the daily schedule may run the daily job.
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { DAILY_CRON, runForDailyCron } from "../../src/watchdog/cron.js";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf-8");

describe("runForDailyCron", () => {
  it("runs the daily job once for the daily schedule", () => {
    const daily = vi.fn();
    expect(runForDailyCron(DAILY_CRON, daily, () => {})).toBe(true);
    expect(daily).toHaveBeenCalledTimes(1);
  });

  it.each(["*/5 * * * *", "0 0 * * *", "", "30 0 * * * "])("ignores %j", (cron) => {
    const daily = vi.fn();
    const log = vi.fn();
    expect(runForDailyCron(cron, daily, log)).toBe(false);
    expect(daily).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("matches wrangler.jsonc, or the daily job would never run", () => {
    const crons = /"crons":\s*(\[[^\]]*\])/.exec(read("../../wrangler.jsonc"))?.[1];
    expect(JSON.parse(crons ?? "[]")).toContain(DAILY_CRON);
  });

  it("is the only way index.ts reaches runScheduled", () => {
    const body = read("../../src/index.ts").split("async scheduled(")[1] ?? "";
    expect(body).toMatch(/runForDailyCron\(controller\.cron, \(\) =>[\s\S]*runScheduled\(/);
    expect(body.match(/runScheduled\(/g)).toHaveLength(1);
  });
});
