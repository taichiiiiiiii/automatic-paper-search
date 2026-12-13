// Orchestration of the G -> C -> G -> C -> G -> C sequence, with every side
// effect injected so vitest can prove ordering and non-overlap. Throwaway (#724).
import { formatTable, judge, summarize } from "./summary.mjs";

export const SEQUENCE = ["G", "C", "G", "C", "G", "C"];
export const GAP_MS = 3 * 60_000;

/**
 * @param {{
 *  runG: () => Promise<{rows: object[]}>,   // resolves only after the G run has COMPLETED
 *  runC: () => Promise<{rows: object[]}>,   // resolves only after C reports state done/stopped
 *  sleep: (ms:number)=>Promise<void>,
 *  log?: (msg:string)=>void,
 *  gapMs?: number,
 *  sequence?: string[],
 * }} deps
 */
export async function runSequence({
  runG,
  runC,
  sleep,
  log = () => {},
  gapMs = GAP_MS,
  sequence = SEQUENCE,
}) {
  const blocks = [];
  let active = false; // overlap guard: at most one block in flight
  for (let i = 0; i < sequence.length; i++) {
    const arm = sequence[i];
    if (active) throw new Error("overlap: a block is still active");
    active = true;
    log(`block ${i + 1}/${sequence.length}: arm ${arm} start`);
    const res = await (arm === "G" ? runG() : runC());
    active = false;
    blocks.push({ arm, summary: summarize(res.rows) });
    log(`block ${i + 1}: arm ${arm} done`);
    if (i + 1 < sequence.length) await sleep(gapMs);
  }
  const pairs = [];
  for (let i = 0; i + 1 < blocks.length; i += 2) {
    pairs.push({ g: blocks[i].summary, c: blocks[i + 1].summary });
  }
  return { blocks, pairs, judgement: judge(pairs), table: formatTable(pairs) };
}
