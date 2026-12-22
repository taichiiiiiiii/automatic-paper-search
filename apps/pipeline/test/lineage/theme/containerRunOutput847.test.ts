// #847: the wrapper logs and retries an output PUT that got NO answer
// (client-side timeout / network); an answered PUT is never retried, and a
// retry answered 409 duplicate/exists is logged as "an earlier attempt took
// the name" (the Worker's manifest decides what was stored).
import { describe, expect, it } from "vitest";
import {
  putOutput,
  RUN_OUTPUT_PUT_ATTEMPTS,
  uploadOutputs,
} from "../../../src/lineage/theme/containerRunCli.js";

const URL_ = "http://run-result.paperpilot.internal/v1/output/lineage.json";
const FILE = { name: "lineage.json", bytes: Buffer.from('{"nodes":[]}\n') };

/** A fetch answering per attempt: "hang" waits until aborted. */
function scripted(steps: Array<"hang" | "throw" | { status: number; error?: string }>) {
  let calls = 0;
  const impl = (async (_url: string, init: RequestInit) => {
    const step = steps[Math.min(calls, steps.length - 1)] ?? "throw";
    calls += 1;
    if (step === "throw") throw new TypeError("fetch failed");
    if (step === "hang")
      return new Promise<Response>((_ok, fail) => {
        init.signal?.addEventListener("abort", () =>
          fail(new DOMException("aborted", "AbortError")),
        );
      });
    return new Response(step.error ? JSON.stringify({ ok: false, error: step.error }) : null, {
      status: step.status,
    });
  }) as unknown as typeof fetch;
  return { impl, calls: () => calls };
}
const fast = (log: string[]) => ({
  timeoutMs: 20,
  pauseMs: 0,
  log: (l: string) => {
    log.push(l);
  },
});

describe("#847 putOutput retries a PUT with no answer", () => {
  it("timed out once, then stored: status 201 after 2 attempts, the timeout logged", async () => {
    const f = scripted(["hang", { status: 201 }]);
    const log: string[] = [];
    const r = await putOutput(URL_, FILE, f.impl, fast(log));
    expect(r).toMatchObject({ status: 201, attempts: 2 });
    expect(f.calls()).toBe(2);
    expect(log).toEqual([
      "container-run: output lineage.json PUT attempt 1/3 timed out; retrying\n",
    ]);
  });

  it("a retry answered 409 duplicate is logged as taken by the earlier attempt", async () => {
    const f = scripted(["hang", { status: 409, error: "duplicate" }]);
    const log: string[] = [];
    const r = await putOutput(URL_, FILE, f.impl, fast(log));
    expect(r).toMatchObject({ status: 409, attempts: 2, error: "duplicate" });
    expect(log[1]).toContain("an earlier attempt took the name (manifest decides)");
  });

  it("gives up after RUN_OUTPUT_PUT_ATTEMPTS with status null (never throws)", async () => {
    const f = scripted(["throw"]);
    const log: string[] = [];
    const r = await putOutput(URL_, FILE, f.impl, fast(log));
    expect(RUN_OUTPUT_PUT_ATTEMPTS).toBe(3);
    expect(r).toMatchObject({ status: null, attempts: 3 });
    expect(f.calls()).toBe(3);
    expect(log.at(-1)).toContain("attempt 3/3 failed (TypeError); giving up");
  });

  it("an answered refusal (e.g. 413, 409 exists on the first try) is not retried", async () => {
    for (const step of [
      { status: 413, error: "too_large" },
      { status: 409, error: "exists" },
    ]) {
      const f = scripted([step]);
      const log: string[] = [];
      const r = await putOutput(URL_, FILE, f.impl, fast(log));
      expect(r).toMatchObject({ status: step.status, attempts: 1, error: step.error });
      expect(f.calls()).toBe(1);
      expect(log).toEqual([]);
    }
  });

  it("uploadOutputs reports attempts and the error code per file", async () => {
    const f = scripted(["hang", { status: 201 }]);
    const lines: string[] = [];
    const report = await uploadOutputs(
      "http://run-result.paperpilot.internal/v1/summary",
      [FILE],
      f.impl,
      (l) => lines.push(l),
      fast([]),
    );
    expect(report).toMatchObject([{ name: "lineage.json", status: 201, attempts: 2 }]);
  });
});
