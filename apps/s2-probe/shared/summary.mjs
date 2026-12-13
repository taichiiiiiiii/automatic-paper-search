// Per-block summary shared by the Worker (/results), arm G and the
// orchestrator, so both arms are scored by the same code. Throwaway (#724).

/** @typedef {{index: number, status: number, durationMs: number|null}} Row */

export function median(values) {
  const xs = values
    .filter((v) => typeof v === "number" && Number.isFinite(v))
    .sort((a, b) => a - b);
  if (xs.length === 0) return null;
  const mid = Math.floor(xs.length / 2);
  return xs.length % 2 === 1 ? xs[mid] : (xs[mid - 1] + xs[mid]) / 2;
}

/** Achieved start-to-start gaps between consecutive requests. */
function spacings(sorted) {
  const out = [];
  for (let i = 1; i < sorted.length; i++) {
    const a = sorted[i - 1].startedAt;
    const b = sorted[i].startedAt;
    if (typeof a === "number" && typeof b === "number") out.push(b - a);
  }
  return out;
}

/**
 * @param {Row[]} rows in send order. status 0 = network error / timeout.
 */
export function summarize(rows) {
  const sorted = [...rows].sort((a, b) => a.index - b.index);
  const n = sorted.length;
  const statusCounts = {};
  for (const r of sorted) statusCounts[r.status] = (statusCounts[r.status] ?? 0) + 1;
  const n429 = statusCounts[429] ?? 0;
  const pos = sorted.findIndex((r) => r.status === 429);
  return {
    n,
    n429,
    rate429: n === 0 ? null : n429 / n,
    firstRequest429: pos === -1 ? null : pos + 1,
    medianLatencyMs: median(sorted.map((r) => r.durationMs)),
    medianSpacingMs: median(spacings(sorted)),
    statusCounts,
  };
}

/** design 55 §6 judgement: C lower than G by >= 20 points in all pairs. */
export function judge(pairs, expectedPairs = 0) {
  const diffs = pairs.map((p) =>
    p.g.rate429 === null || p.c.rate429 === null ? null : p.g.rate429 - p.c.rate429,
  );
  const complete =
    diffs.length > 0 && diffs.length >= expectedPairs && diffs.every((d) => d !== null);
  const cLowerAll = complete && diffs.every((d) => d >= 0.2);
  return {
    diffs,
    verdict: !complete
      ? "incomplete"
      : cLowerAll
        ? "C-lower-in-all-pairs (>=20pt): stage 2 worth pursuing"
        : "no-consistent-difference: S2 throttling is not source-dependent",
  };
}

export function formatTable(pairs) {
  const pct = (x) => (x === null ? "-" : `${(x * 100).toFixed(1)}%`);
  const lines = ["pair | arm | n | 429 rate | first 429 at | median ms | spacing ms | statuses"];
  pairs.forEach((p, i) => {
    for (const [arm, s] of [
      ["G", p.g],
      ["C", p.c],
    ]) {
      lines.push(
        `${i + 1} | ${arm} | ${s.n} | ${pct(s.rate429)} | ${s.firstRequest429 ?? "-"} | ${s.medianLatencyMs ?? "-"} | ${s.medianSpacingMs ?? "-"} | ${JSON.stringify(s.statusCounts)}`,
      );
    }
  });
  return lines.join("\n");
}
