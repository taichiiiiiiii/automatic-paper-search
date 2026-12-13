// Arm G of the stage 0 experiment: the same 96 requests as the Worker's arm
// C, sent from a GitHub runner at 1 request / 1.25 s, NO retry. Prints a
// JSON summary to stdout and writes the full result to $ARM_G_OUT (default
// arm-g-result.json). The key comes from PAPERPILOT_S2_API_KEY and is only
// ever put into the x-api-key header. THROWAWAY (Issue #724).
import { writeFileSync } from "node:fs";
import { buildPlan, pickHeaders } from "../shared/constants.mjs";
import { summarize } from "../shared/summary.mjs";

const REQUEST_TIMEOUT_MS = 20_000;

export async function runArm({ fetchImpl = fetch, sleep, now = Date.now, keys }) {
  const plan = buildPlan("s2", keys);
  const wait = sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const rows = [];
  for (let index = 0; index < plan.requests.length; index++) {
    const req = plan.requests[index];
    const started = now();
    let status = 0;
    let headers = {};
    let error = null;
    try {
      const res = await fetchImpl(req.url, {
        method: "GET",
        headers: req.headers,
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      status = res.status;
      headers = pickHeaders(res.headers);
      await res.body?.cancel().catch(() => undefined);
    } catch (e) {
      error = e instanceof Error ? e.name : "error";
    }
    const finished = now();
    rows.push({
      index,
      id: req.id,
      status,
      durationMs: finished - started,
      startedAt: started,
      headers,
      error,
    });
    if (index + 1 < plan.requests.length) {
      // start-to-start spacing; no retry whatever the status was
      await wait(Math.max(0, started + plan.intervalMs - finished));
    }
  }
  return { arm: "G", kind: "s2", summary: summarize(rows), rows };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const s2ApiKey = process.env.PAPERPILOT_S2_API_KEY;
  if (!s2ApiKey) {
    console.error("PAPERPILOT_S2_API_KEY is not set");
    process.exit(1);
  }
  const result = await runArm({ keys: { s2ApiKey } });
  writeFileSync(process.env.ARM_G_OUT ?? "arm-g-result.json", JSON.stringify(result, null, 2));
  console.log(JSON.stringify({ arm: result.arm, kind: result.kind, summary: result.summary }));
}
