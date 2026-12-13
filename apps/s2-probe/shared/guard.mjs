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
    // Fail closed: an unreadable or unrecognised Worker state is "busy".
    try {
      const meta = await getMeta();
      const state = meta?.state;
      if (state === "running") reasons.push("Worker probe run still running (arm C)");
      else if (!["idle", "done", "stopped"].includes(state)) {
        reasons.push(`Worker state unknown (${JSON.stringify(state)})`);
      }
    } catch (e) {
      reasons.push(`Worker /results unreadable: ${e instanceof Error ? e.message : String(e)}`);
    }
    return reasons;
  };
}

/**
 * POST /stop, then VERIFY via /results that the run is no longer "running";
 * retry up to 3 times. A failed POST is logged loudly and re-tried. Returns
 * true only when confirmed.
 */
export async function stopCVerified({ probe, sleep, log = (_m) => {}, tries = 3 }) {
  for (let i = 1; i <= tries; i++) {
    try {
      const r = await probe("/stop", "POST");
      if (r.status !== 200) log(`!! POST /stop failed: HTTP ${r.status} (try ${i}/${tries})`);
    } catch (e) {
      log(`!! POST /stop failed: ${e instanceof Error ? e.message : e} (try ${i}/${tries})`);
    }
    try {
      const r = await probe("/results");
      const state = r.body?.meta?.state;
      if (r.status === 200 && state && state !== "running") return true;
    } catch {}
    await sleep(2_000);
  }
  log(
    `!!!! UNCONFIRMED: arm C may still be running on the Worker (dead-man lease stops it within 30 s)`,
  );
  return false;
}

/** Idempotent best-effort cleanup: stop C, cancel every stage0 G run if one was dispatched. */
export function makeCleanup({ stopC, cancelAllG, hasG }) {
  let done = false;
  return async () => {
    if (done) return;
    done = true;
    try {
      await stopC();
    } catch {}
    if (hasG()) {
      try {
        await cancelAllG();
      } catch {}
    }
  };
}

/** Run fn with SIGINT/SIGTERM + finally cleanup. */
export async function withCleanup(fn, cleanup, proc = process) {
  let cancelling = false;
  const onSignal = (code) => () => {
    if (cancelling) {
      // Interrupting the cancel could orphan the G run: ignore further signals.
      console.error("cancel in progress, do not interrupt");
      return;
    }
    cancelling = true;
    void cleanup().finally(() => proc.exit(code));
  };
  const int = onSignal(130);
  const term = onSignal(143);
  proc.on("SIGINT", int);
  proc.on("SIGTERM", term);
  try {
    return await fn();
  } finally {
    cancelling = true; // signals during the final cleanup are ignored too
    try {
      await cleanup();
    } finally {
      proc.off("SIGINT", int);
      proc.off("SIGTERM", term);
    }
  }
}

/**
 * Arm C: start on the Worker, poll /results. Hard deadline total*interval+60 s,
 * after which the run is stopped and an error thrown.
 */
export async function runCArm({ probe, kind, sleep, now = Date.now, log = (_m) => {} }) {
  const started = await probe(`/start?arm=C&kind=${kind}`, "POST");
  if (started.status !== 202) {
    throw new Error(`C start failed: ${started.status} ${JSON.stringify(started.body)}`);
  }
  const total = started.body?.total ?? 96;
  const intervalMs = started.body?.intervalMs ?? 16_000;
  const deadline = now() + total * intervalMs + 60_000;
  const pollMs = 5_000; // also the dead-man lease heartbeat (Worker lease 30 s)
  for (;;) {
    await sleep(pollMs);
    const r = await probe("/results");
    const state = r.body?.meta?.state;
    if (state === "done" || state === "stopped") {
      // A "stopped" nobody asked for (dead-man lease stop, alarm failure) or a
      // block with fewer finished rows than planned is NOT a valid block.
      const finished = (r.body?.rows ?? []).filter((x) => x.status !== -1).length;
      const truncated = state === "stopped" || finished < total;
      if (truncated) log(`C ${kind}: block truncated (state ${state}, ${finished}/${total} rows)`);
      return truncated ? { ...r.body, truncated: true } : r.body;
    }
    if (now() > deadline) {
      log(`C ${kind}: deadline exceeded, stopping`);
      await probe("/stop", "POST").catch(() => {});
      throw new Error(`C ${kind} run exceeded its deadline (${total}x${intervalMs}ms + 60s)`);
    }
  }
}
