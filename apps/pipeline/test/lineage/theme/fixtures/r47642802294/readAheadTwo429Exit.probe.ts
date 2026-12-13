/**
 * Child-process probe for the 2x429 read-ahead sleep-ref case (#697, the
 * "always unref" mutant that survived #688's single-429 probe): the walk is
 * ALREADY waiting for the read-ahead job (urgent) when the job hits a SECOND
 * 429 and enters another backoff. That second sleep is created with
 * `job.urgent === true`, so `readAheadSleep` must NOT unref it — there is no
 * later `.ref()` call to rescue it (the walk refs only once, when it starts
 * waiting, before this second timer exists). An "always unref" mutation
 * unrefs this second timer, Node drains the event loop and exits 0 without
 * printing `done`.
 *
 * The FIRST backoff (job not yet urgent) is unref'd in both the correct code
 * and the mutant, and is rescued by the walk's `.ref()` — which is exactly
 * why the single-429 probe (`readAheadUrgentExit.probe.ts`) let the mutant
 * survive. Here the second backoff has no such rescue.
 */
import { S2CitationSource } from "../../../../../src/lineage/theme/s2Citations.js";

let sends = 0;
const src = new S2CitationSource(null, {
  fetchImpl: async () => {
    sends += 1;
    if (sends <= 2) {
      return { status: 429, headers: new Headers(), json: async () => ({}) } as never;
    }
    return {
      status: 200,
      headers: new Headers(),
      json: async () => ({ data: [] }),
    } as never;
  },
  sleep: (ms: number) => new Promise((r) => setTimeout(r, ms)),
  apiKey: "k",
});
const citing = { paperId: "openalex:W1", title: "Classic", arxiv_id: "1411.4038" };
src.startReadAhead();
src.readAhead([citing]);
src.noteWalkIdle(60_000);
// Let the read-ahead send its first request (429) and enter the first backoff.
const waitFirst = async (): Promise<void> => {
  for (let i = 0; i < 1000 && sends === 0; i++) await new Promise((r) => setImmediate(r));
  for (let i = 0; i < 100; i++) await new Promise((r) => setImmediate(r));
};
void (async () => {
  await waitFirst();
  // The walk now waits: job.urgent = true and the FIRST backoff timer is
  // ref'd. The second 429's backoff must stay ref'd on its own (no second
  // `.ref()` ever runs), or the loop drains here.
  const refs = await src.referenceList(citing);
  process.stdout.write(`done sends=${sends} refs=${refs === null ? "null" : refs.length}\n`);
  src.closeReadAhead();
})();
