// #1108: index.ts `scheduled()` has three ways: the patrol, the daily job, and
// for any other schedule one log line and no call at all.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const jobs = vi.hoisted(() => ({ daily: vi.fn(async () => ({})), patrol: vi.fn(async () => {}) }));
vi.mock("cloudflare:workers", () => {
  class Base {}
  return { DurableObject: Base, WorkerEntrypoint: Base, WorkflowEntrypoint: Base };
});
vi.mock("../src/watchdog/scheduled.js", async (original) => ({
  ...(await original<object>()),
  runScheduled: jobs.daily,
}));
vi.mock("../src/theme-route/patrol.js", async (original) => ({
  ...(await original<object>()),
  runPatrol: jobs.patrol,
}));
const { default: worker } = await import("../src/index.js");

const touched = vi.fn();
const log = vi.fn();
const fetchMock = vi.fn();
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "log").mockImplementation(log);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function fire(cron: string) {
  const waits: Promise<unknown>[] = [];
  const binding = new Proxy(
    {},
    {
      get: (_target, name) => () => {
        touched(name);
        return {};
      },
    },
  );
  const env = {
    QUOTA: binding,
    CONFIG_KV: binding,
    ROUTED_RUNS: binding,
    THEME_ROUTE_WORKFLOW: binding,
  };
  await worker.scheduled(
    { cron, scheduledTime: 1, noRetry: () => {} } as never,
    env as never,
    { waitUntil: (p: Promise<unknown>) => waits.push(p) } as never,
  );
  await Promise.all(waits);
  return waits.length;
}

it("every 5 minutes: the patrol once, never the daily job", async () => {
  expect(await fire("*/5 * * * *")).toBe(1);
  expect(jobs.patrol).toHaveBeenCalledTimes(1);
  expect(jobs.daily).not.toHaveBeenCalled();
  expect(log).not.toHaveBeenCalled();
});

it("daily: runScheduled once, with the ledger, never the patrol", async () => {
  expect(await fire("30 0 * * *")).toBe(1);
  expect(jobs.daily).toHaveBeenCalledTimes(1);
  expect(jobs.daily).toHaveBeenCalledWith(
    expect.anything(),
    1,
    expect.objectContaining({ themeRoute: expect.any(Function) }),
  );
  expect(jobs.patrol).not.toHaveBeenCalled();
});

it.each(["0 0 * * *", "*/10 * * * *", "", "30 0 * * * "])("%j: logged, no call", async (cron) => {
  expect(await fire(cron)).toBe(0);
  expect(jobs.daily).not.toHaveBeenCalled();
  expect(jobs.patrol).not.toHaveBeenCalled();
  expect(touched).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();
  expect(log.mock.calls).toEqual([[`scheduled: unknown cron ignored: ${cron}`]]);
});
