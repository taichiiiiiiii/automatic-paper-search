/**
 * #1152 (#570): overlap the surveys of the seeds stage.
 *
 * The canonical-seed step (`build.ts`, R2-17) reads the reference lists of
 * up to three surveys, one survey after the other: the list from Semantic
 * Scholar, its OpenAlex id mapping (`filter=doi:…` pages), then the survey's
 * own OpenAlex reference list. Most of a survey's 4-16 s is OpenAlex, and the
 * S2 lane is idle meanwhile. Here the S2 lists are fetched back to back on
 * that one lane (`S2CitationSource.readAheadNow`), and each survey's OpenAlex
 * requests start when its S2 list is here (`OpenAlexPrefetcher.startChains`).
 *
 * The step itself is unchanged: it still walks the surveys in order and asks
 * for everything itself; only the answers are already there. Counters,
 * warnings, memo, caches and the OpenAlex budget gate change when the walk
 * takes an answer, in the serial order, so the same answers give the same
 * bytes. Requests: S2 sees the serial sequence; OpenAlex sees each survey's
 * serial sequence, those of different surveys interleaved (at most
 * `OPENALEX_PREFETCH_CONCURRENCY` in flight). Nothing is sent that the serial
 * run would not send: every survey is always read to the end, and a chain
 * stops at the first answer that could make the walk skip the next request.
 * The exception is a refusal nobody can foresee (a 429 that closes the budget
 * gate while another survey's request is in flight, or a build that throws).
 *
 * Off: `PAPERPILOT_SEEDS_OVERLAP=off`, an offline capture / replay, no S2
 * read-ahead (keyless runs) or no OpenAlex prefetcher.
 */
import type { OpenAlexPrefetcher } from "./openalexPrefetch.js";
import type { ThemePaper } from "./openalexWork.js";
import type { S2CitationSource } from "./s2Citations.js";
import type { S2Expansion } from "./s2Expansion.js";

export const SEEDS_OVERLAP_ENV = "PAPERPILOT_SEEDS_OVERLAP";

/** `false` when `PAPERPILOT_SEEDS_OVERLAP` is `off`/`0`/`false`/`no`. */
export function seedsOverlapEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const v = (env[SEEDS_OVERLAP_ENV] ?? "").trim().toLowerCase();
  return !(v === "off" || v === "0" || v === "false" || v === "no");
}

export interface SeedsOverlap {
  /** The step is over (also on a throw): nothing new is sent. */
  close(): void;
}

/** Start reading `surveys` ahead; `null` when a part it needs is off. */
export function startSeedsOverlap(
  surveys: readonly ThemePaper[],
  opts: {
    source: S2CitationSource;
    expansion: S2Expansion;
    prefetcher: OpenAlexPrefetcher | null;
    /** The limits the walk passes to `referencesForSeeding` / `fetchRelated`. */
    seedingLimit: number;
    relatedLimit: number;
    cacheDir: string;
    logger?: { info?: (msg: string) => void };
  },
): SeedsOverlap | null {
  const { source, expansion, prefetcher } = opts;
  if (surveys.length === 0 || prefetcher === null || !source.readAheadActive) return null;
  const run = prefetcher.startChains("seeds", { cacheDir: opts.cacheDir, logger: opts.logger });
  if (run === null) return null;
  const openalex = (
    index: number,
    survey: ThemePaper,
    gets: Parameters<typeof run.chain>[1],
  ): void => {
    run.chain(index, gets, {
      paperId: survey.paperId,
      kind: "references",
      limit: opts.relatedLimit,
    });
  };
  const toAsk: Array<{ index: number; survey: ThemePaper }> = [];
  surveys.forEach((survey, index) => {
    if (expansion.seedReferencesCached(survey)) openalex(index, survey, []);
    else toAsk.push({ index, survey });
  });
  source.readAheadNow(
    toAsk.map((t) => t.survey as unknown as Record<string, unknown>),
    (i, refs) => {
      const t = toAsk[i];
      if (t === undefined) return;
      const gets = refs === null ? [] : expansion.seedMappingGets(refs, opts.seedingLimit);
      openalex(t.index, t.survey, gets);
    },
  );
  return {
    close: () => {
      run.close();
    },
  };
}
