/**
 * Child-process probe for `s2ReadAheadUrgentExit.test.ts`: the walk asks
 * for a reference list the read-ahead is fetching while that job sleeps
 * out a 429 backoff. Nothing else is pending, so if the job's sleep timer
 * is unref'd Node drains the event loop and exits 0 without printing
 * `done` (the Semantic Segmentation run 47642802294 failure mode).
 */
import { S2CitationSource } from "../../../../../src/lineage/theme/s2Citations.js";

let sends = 0;
const src = new S2CitationSource(null, {
  fetchImpl: async () => {
    sends += 1;
    if (sends === 1) {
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
// Let the read-ahead send its first request (429) and enter the backoff.
const waitFirst = async (): Promise<void> => {
  for (let i = 0; i < 1000 && sends === 0; i++) await new Promise((r) => setImmediate(r));
  for (let i = 0; i < 100; i++) await new Promise((r) => setImmediate(r));
};
void (async () => {
  await waitFirst();
  const refs = await src.referenceList(citing);
  process.stdout.write(`done sends=${sends} refs=${refs === null ? "null" : refs.length}\n`);
  src.closeReadAhead();
})();
