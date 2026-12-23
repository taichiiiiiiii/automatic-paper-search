/**
 * #895: the wrapper locks the run's egress (run-result POST /v1/phase/gate)
 * just before the Container gate runs the gated tree's commands. Only a 204
 * counts as locked; anything else (and a gated run without a result URL)
 * means the gate does not run (containerGate884.test.ts covers the order).
 */
import { describe, expect, it } from "vitest";
import { RUN_GATE_PHASE_PATH } from "../../../src/lineage/theme/containerGateEnv.js";
import { gateEgressLock, postGatePhase } from "../../../src/lineage/theme/containerRunCli.js";

const RESULT_URL = "http://run-result.paperpilot.internal/v1/summary";

function answering(status: number | Error) {
  const seen: Array<{ url: string; init: RequestInit | undefined }> = [];
  const f = (async (url: string, init?: RequestInit) => {
    seen.push({ url: String(url), init });
    if (status instanceof Error) throw status;
    return new Response(null, { status });
  }) as unknown as typeof fetch;
  return { f, seen };
}

describe("#895: the gate-phase lock request", () => {
  it("POSTs the phase path on the result host once, no body; 204 = locked", async () => {
    const { f, seen } = answering(204);
    expect(await postGatePhase(RESULT_URL, f)).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe(`http://run-result.paperpilot.internal${RUN_GATE_PHASE_PATH}`);
    expect(seen[0]?.init?.method).toBe("POST");
    expect(seen[0]?.init?.body).toBeUndefined();
    expect(seen[0]?.init?.redirect).toBe("manual");
  });

  it("anything but 204 — a refusal, an old Worker's 404, no answer — is not locked", async () => {
    for (const status of [200, 201, 404, 409, 503, new Error("refused")]) {
      const { f } = answering(status);
      expect(await postGatePhase(RESULT_URL, f), String(status)).toBe(false);
    }
  });

  it("a gated run without a result URL cannot lock (fail closed)", async () => {
    expect(await gateEgressLock(null)()).toBe(false);
  });
});
