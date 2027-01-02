// #1187: each Container reports its own memory peak, CPU time and memory kills.
import { parseRunTiming, RUN_USAGE_FIELDS } from "@paperpilot/core/run-timing";
import { describe, expect, it } from "vitest";
import {
  addRunUsage,
  buildRunSummary,
  fitRunSummary,
  readRunUsage,
  runVerify,
} from "../../../src/lineage/theme/containerRunCli.js";

const MIB = 2 ** 20;
const files = (map: Record<string, string>) => (path: string) => {
  const text = map[path.replace("/sys/fs/cgroup/", "")];
  if (text === undefined) throw new Error("ENOENT");
  return text;
};
const V2 = {
  "memory.peak": `${1_987 * MIB}\n`,
  "memory.max": `${4_096 * MIB}\n`,
  "cpu.stat": "usage_usec 91234567\nuser_usec 80000000\nsystem_usec 11234567\n",
  "memory.events": "low 0\nhigh 0\nmax 12\noom 3\noom_kill 2\noom_group_kill 0\n",
};

describe("readRunUsage", () => {
  it("reads cgroup v2", () => {
    expect(readRunUsage(files(V2), 8_192 * MIB)).toEqual({
      memory_peak_mib: 1_987,
      memory_limit_mib: 4_096,
      cpu_ms: 91_235,
      oom_kills: 2,
    });
  });

  it("reads cgroup v1; without a limit of its own the machine's memory is the limit", () => {
    const v1 = {
      "memory/memory.max_usage_in_bytes": `${512 * MIB}`,
      "memory/memory.limit_in_bytes": "9223372036854771712",
      "cpuacct/cpuacct.usage": "1500000000",
      "memory/memory.oom_control": "oom_kill_disable 0\nunder_oom 0\noom_kill 1\n",
    };
    const want = { memory_peak_mib: 512, memory_limit_mib: 3_900, cpu_ms: 1_500, oom_kills: 1 };
    expect(readRunUsage(files(v1), 3_900 * MIB)).toEqual(want);
    expect(readRunUsage(files({ ...V2, "memory.max": "max\n" }), 3_900 * MIB)).toMatchObject({
      memory_limit_mib: 3_900,
    });
  });

  it("leaves out what it can not read, and never throws", () => {
    expect(readRunUsage(files({ "cpu.stat": V2["cpu.stat"] }), 4_096 * MIB)).toEqual({
      cpu_ms: 91_235,
      memory_limit_mib: 4_096,
    });
    expect(readRunUsage(files({ "memory.peak": "garbage" }))).toBeNull();
    expect(readRunUsage(files({}))).toBeNull();
  });
});

describe("the summary", () => {
  const usage = { memory_peak_mib: 1_987, memory_limit_mib: 4_096, cpu_ms: 91_235, oom_kills: 0 };
  const fresh = () => buildRunSummary({ exitCode: 0, durationMs: 1, result: {} });

  it("carries the numbers in `timing`, which the Worker's parser keeps; nothing else rides along", () => {
    const s = fresh();
    addRunUsage(s, null);
    expect(s.timing).toBeUndefined();
    addRunUsage(s, usage);
    expect(s.timing).toEqual({ usage });
    expect(parseRunTiming(s.timing)).toEqual({ usage });
    expect(Object.keys(usage)).toEqual([...RUN_USAGE_FIELDS]);
    expect(parseRunTiming({ usage: { ...usage, host: "secret", cpu_ms: "x" } })).toEqual({
      usage: { memory_peak_mib: 1_987, memory_limit_mib: 4_096, oom_kills: 0 },
    });
  });

  it("is the last of the timing to go when the summary is too large", () => {
    const s = fresh();
    s.timing = { cli: { s2_requests: 1 }, gate_stages_ms: { G8: 1 }, usage };
    const size = (x: unknown) => Buffer.byteLength(JSON.stringify(x));
    expect(fitRunSummary(s, size(s)).timing).toEqual(s.timing);
    expect(fitRunSummary(s, size(s) - 1).timing).toEqual({ gate_stages_ms: { G8: 1 }, usage });
    const only = size({ ...fresh(), timing: { usage } });
    expect(fitRunSummary(s, only).timing).toEqual({ usage });
    expect(fitRunSummary(s, only - 1).timing).toBeUndefined();
  });

  it("a verify run posts them", async () => {
    const posted: unknown[] = [];
    await runVerify("invalid", {
      url: "http://run-result.test/v1/summary",
      workParent: "/nowhere",
      write: () => {},
      usage: () => usage,
      fetchImpl: (async (_url: string, init: { body: string }) => {
        posted.push(JSON.parse(init.body));
        return new Response(null, { status: 204 });
      }) as never,
    });
    expect(posted).toMatchObject([{ exitCode: 2, timing: { usage } }]);
  });
});
