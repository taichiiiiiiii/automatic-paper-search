// Safety rails for the stage 0 orchestrator, with every side effect injected
// so vitest can exercise them. Throwaway (#724).

/** Run statuses that mean "not finished yet" (queued runs will start soon). */
export const ACTIVE_STATUSES = ["in_progress", "queued", "waiting", "pending", "requested"];
export const STAGE0_WORKFLOW = "stage0-s2-probe.yml";
/** Workflows that send to S2 / arXiv with the production key. */
export const BUSY_WORKFLOWS = [
  "theme-on-demand.yml",
  "regen-themes.yml",
  "regen-retry.yml",
  "conference-lineage-regen.yml",
  "conference-on-demand.yml",
  "conference-watch.yml",
  "collect-weekly.yml",
  "collect-daily-watch.yml",
  "theme-feeds.yml",
];

const base = (path) =>
  String(path ?? "")
    .split("/")
    .pop();
const active = (r) => ACTIVE_STATUSES.includes(r.status);

/** @param {{id:number,path:string,status:string}[]} runs */
export function productionBusy(runs) {
  return runs
    .filter((r) => active(r) && BUSY_WORKFLOWS.includes(base(r.path)))
    .map((r) => `${base(r.path)}#${r.id}`);
}

/**
 * Full preflight: production runs, a stage0 G run still alive, or C still
 * running on the Worker (so a rerun after a crash can never overlap arms).
 */
export function makePreflight({ listRuns, getMeta }) {
  return async () => {
    const runs = await listRuns();
    const reasons = productionBusy(runs);
    for (const r of runs) {
      if (active(r) && base(r.path) === STAGE0_WORKFLOW) {
        reasons.push(`${STAGE0_WORKFLOW}#${r.id} (${r.status})`);
      }
    }
    const meta = await getMeta();
    if (meta?.state === "running") reasons.push("Worker probe run still running (arm C)");
    return reasons;
  };
}

/** Idempotent best-effort cleanup: stop C, cancel the G run this process started. */
export function makeCleanup({ stopC, cancelG, getGRun }) {
  let done = false;
  return async () => {
    if (done) return;
    done = true;
    try {
      await stopC();
    } catch {}
    const id = getGRun();
    if (id !== null && id !== undefined) {
      try {
        await cancelG(id);
      } catch {}
    }
  };
}

/** Run fn with SIGINT/SIGTERM + finally cleanup. */
export async function withCleanup(fn, cleanup, proc = process) {
  const onSignal = (code) => () => {
    void cleanup().finally(() => proc.exit(code));
  };
  const int = onSignal(130);
  const term = onSignal(143);
  proc.on("SIGINT", int);
  proc.on("SIGTERM", term);
  try {
    return await fn();
  } finally {
    proc.off("SIGINT", int);
    proc.off("SIGTERM", term);
    await cleanup();
  }
}

/**
 * Arm C: start on the Worker, poll /results. Hard deadline total*interval+60 s,
 * after which the run is stopped and an error thrown.
 */
export async function runCArm({ probe, kind, sleep, now = Date.now, log = () => {} }) {
  const started = await probe(`/start?arm=C&kind=${kind}`, "POST");
  if (started.status !== 202) {
    throw new Error(`C start failed: ${started.status} ${JSON.stringify(started.body)}`);
  }
  const total = started.body?.total ?? 96;
  const intervalMs = started.body?.intervalMs ?? 16_000;
  const deadline = now() + total * intervalMs + 60_000;
  const pollMs = kind === "arxiv" ? 15_000 : 10_000;
  for (;;) {
    await sleep(pollMs);
    const r = await probe("/results");
    const state = r.body?.meta?.state;
    if (state === "done" || state === "stopped") return r.body;
    if (now() > deadline) {
      log(`C ${kind}: deadline exceeded, stopping`);
      await probe("/stop", "POST").catch(() => {});
      throw new Error(`C ${kind} run exceeded its deadline (${total}x${intervalMs}ms + 60s)`);
    }
  }
}
