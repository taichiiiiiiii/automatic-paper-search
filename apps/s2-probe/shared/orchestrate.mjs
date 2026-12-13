// Orchestration of the G -> C -> G -> C -> G -> C sequence, with every side
// effect injected so vitest can prove ordering and non-overlap. Throwaway (#724).
import { formatTable, judge, summarize } from "./summary.mjs";

export const SEQUENCE = ["G", "C", "G", "C", "G", "C"];
export const GAP_MS = 3 * 60_000;

export const GUARD_POLL_MS = 5_000;

/**
 * Run one block while polling the production guard. If production work shows
 * up, abort the block (stop C / cancel G) and report it. A guard check that
 * itself fails counts as busy (fail closed).
 * @returns {Promise<{aborted:false,value:any}|{aborted:true,reason:string}>}
 */
export async function runGuarded({ arm, run, poll, abort, pollSleep, pollMs = GUARD_POLL_MS }) {
  let finished = false;
  const work = run().then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
  work.finally(() => {
    finished = true;
  });
  const watcher = (async () => {
    for (;;) {
      await pollSleep(pollMs);
      if (finished) return null;
      let reason = null;
      try {
        const busy = await poll();
        if (busy.length > 0) reason = busy.join(", ");
      } catch (e) {
        reason = `guard check failed: ${e instanceof Error ? e.message : String(e)}`;
      }
      if (reason !== null) {
        await Promise.resolve(abort(arm)).catch(() => {});
        return reason;
      }
    }
  })();
  const first = await Promise.race([
    work.then((w) => ({ w })),
    watcher.then((reason) => ({ reason })),
  ]);
  if ("reason" in first && first.reason !== null) return { aborted: true, reason: first.reason };
  const w = "w" in first ? first.w : await work;
  if ("error" in w) throw w.error;
  return { aborted: false, value: w.value };
}

/**
 * @param {{
 *  preflight: () => Promise<string[]>,       // run before EVERY block; non-empty = refuse
 *  poll: () => Promise<string[]>,            // production-only check, every GUARD_POLL_MS during a block
 *  abort: (arm:string) => Promise<void>,     // stop C / cancel G
 *  runG: () => Promise<{rows: object[]}>,    // resolves only after the G run has COMPLETED
 *  runC: () => Promise<{rows: object[]}>,    // resolves only after C reports state done/stopped
 *  sleep: (ms:number)=>Promise<void>,        // gaps between blocks
 *  pollSleep?: (ms:number)=>Promise<void>,   // guard polling (defaults to sleep)
 *  log?: (msg:string)=>void,
 *  gapMs?: number,
 *  sequence?: string[],
 * }} deps
 */
export async function runSequence({
  preflight,
  poll,
  abort,
  runG,
  runC,
  sleep,
  pollSleep = sleep,
  log = () => {},
  gapMs = GAP_MS,
  sequence = SEQUENCE,
}) {
  if (!preflight || !poll || !abort) throw new Error("preflight, poll and abort are required");
  const blocks = [];
  let aborted = null;
  for (let i = 0; i < sequence.length && aborted === null; i++) {
    const arm = sequence[i];
    const busy = await preflight();
    if (busy.length > 0) {
      aborted = { index: i, arm, reason: busy.join(", ") };
      blocks.push({ arm, aborted: true, summary: null });
      log(`block ${i + 1}: preflight refused: ${aborted.reason}`);
      break;
    }
    log(`block ${i + 1}/${sequence.length}: arm ${arm} start`);
    const res = await runGuarded({
      arm,
      run: arm === "G" ? runG : runC,
      poll,
      abort,
      pollSleep,
    });
    if (res.aborted) {
      aborted = { index: i, arm, reason: res.reason };
      blocks.push({ arm, aborted: true, summary: null });
      log(`block ${i + 1}: arm ${arm} ABORTED: ${res.reason}`);
      break;
    }
    const truncated = res.value.truncated === true;
    blocks.push({ arm, summary: summarize(res.value.rows), ...(truncated ? { truncated } : {}) });
    log(`block ${i + 1}: arm ${arm} ${truncated ? "TRUNCATED (excluded from pairs)" : "done"}`);
    if (i + 1 < sequence.length) await sleep(gapMs);
  }
  const pairs = [];
  for (let i = 0; i + 1 < blocks.length; i += 2) {
    const ok = (b) => b.summary && !b.truncated;
    if (ok(blocks[i]) && ok(blocks[i + 1])) {
      pairs.push({ g: blocks[i].summary, c: blocks[i + 1].summary });
    }
  }
  const judgement = aborted
    ? { diffs: [], verdict: "aborted" }
    : judge(pairs, Math.floor(sequence.length / 2));
  return { blocks, pairs, aborted, judgement, table: formatTable(pairs) };
}
