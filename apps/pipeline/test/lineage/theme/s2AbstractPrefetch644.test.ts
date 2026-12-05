/**
 * #644: the S2 abstract read-ahead (`S2AbstractPrefetch`) changes how many
 * `/paper/batch` requests the topic-gate pool sends, never what the gate
 * sees.
 *
 *  1. Same outcome per fallback call sequence: for the same S2 answer per
 *     id (and the same refusal rules per request content), running the
 *     pool's per-list fallback calls with and without read-ahead leaves
 *     every paper copy with the same `_gate_abstract`, the same stats
 *     (asked / filled / title-mismatch / not-found / failed-chunks), the
 *     same `tried` set and the same ids asked of S2 -- under several
 *     failure models (a poisoned id that fails every request containing
 *     it, a permanent 429, a body-length mismatch above a size, transient
 *     503s, MAX_FAILED_CHUNKS reached). Every request, the read-ahead's
 *     included, goes through the shared pacer. With > 250 ids (two
 *     read-ahead chunks, the 2nd refused) a list spanning both chunks
 *     goes to the network as a whole, as without read-ahead (a `take`
 *     that answered its unheld ids with null fails this). The read-ahead
 *     stops at its first failed chunk and sends nothing once the
 *     fallback reached MAX_FAILED_CHUNKS.
 *  2. The BFS with the topic gate (`runBfsAndDescendants`, pool + depth 2)
 *     returns the same nodes, edges, admissions and gate meta with and
 *     without read-ahead, and the read-ahead turns the pool's per-list
 *     requests into one. The pool the embedder sees equals the pool built
 *     the pre-#644 way (origin/develop: `related()` list by list).
 *
 * No network: S2 and the list source are injected.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FetchInit, HttpResponseLike } from "../../../src/collect/http/requestWithRetry.js";
import { runBfsAndDescendants } from "../../../src/lineage/theme/bfs.js";
import type { ThemePaper } from "../../../src/lineage/theme/openalexWork.js";
import {
  type AbstractFallbackPaper,
  hasGateText,
  MAX_FAILED_CHUNKS,
  S2AbstractPrefetch,
  type S2AbstractStats,
  s2AbstractPrefetchEnabled,
  supplementAbstracts,
} from "../../../src/lineage/theme/s2AbstractFallback.js";
import {
  paperEmbeddingText,
  type TopicEmbedder,
} from "../../../src/lineage/theme/topicEmbedding.js";
import { TopicScope } from "../../../src/lineage/theme/topicScope.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** FNV-1a: stable per-string choices. */
function fnv(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

// ---------------------------------------------------------------------------
// A synthetic Semantic Scholar /paper/batch
// ---------------------------------------------------------------------------

const arxivOf = (n: number): string => `2${n % 10}0${(n % 9) + 1}.${String(10000 + n)}`;
const lookupOf = (n: number): string => `ARXIV:${arxivOf(n)}`;
const titleOf = (n: number): string =>
  n % 3 === 0 ? `Prompt tuning study number ${n}` : `Image classification benchmark ${n}`;

/** What S2 holds for paper `n`: a matching title with an abstract, a
 * different paper (title mismatch), no abstract, or nothing. */
function s2Record(n: number): { title: string; abstract: string | null } | null {
  switch (n % 7) {
    case 0:
      return null;
    case 1:
      return { title: `A different paper ${n}`, abstract: "prompt tuning of language models" };
    case 2:
      return { title: titleOf(n), abstract: "   " };
    default:
      return {
        title: titleOf(n).toUpperCase(),
        abstract:
          n % 2 === 0 ? "We study prompt tuning of large language models." : "Images and labels.",
      };
  }
}
const byLookup = new Map<string, number>();
for (let n = 0; n < 800; n++) byLookup.set(lookupOf(n), n);

type Model = "none" | "poison" | "always-429" | "big-body-malformed" | "transient" | "max-failed";
const POISON = lookupOf(31);
const POISON2 = lookupOf(37);

interface S2Net {
  bodies: string[][];
  paced: number;
  attempts: Map<string, number>;
}

function s2Net(model: Model) {
  const net: S2Net = { bodies: [], paced: 0, attempts: new Map() };
  const respond = (status: number, body: unknown): HttpResponseLike =>
    ({
      status,
      headers: new Headers(),
      json: async () => structuredClone(body),
      text: async () => "",
    }) as unknown as HttpResponseLike;
  const fetchImpl = async (_url: string, init?: FetchInit): Promise<HttpResponseLike> => {
    const ids = (JSON.parse(String(init?.body ?? "{}")) as { ids: string[] }).ids;
    net.bodies.push(ids);
    const key = ids.join(",");
    const attempt = (net.attempts.get(key) ?? 0) + 1;
    net.attempts.set(key, attempt);
    const answer = () => ids.map((id) => s2Record(byLookup.get(id) ?? -1));
    switch (model) {
      case "poison":
        if (ids.includes(POISON)) return respond(500, { error: "down" });
        break;
      case "max-failed":
        if (ids.includes(POISON) || ids.includes(POISON2)) return respond(500, { error: "down" });
        break;
      case "always-429":
        return respond(429, { error: "slow down" });
      case "big-body-malformed":
        if (ids.length > 6) return respond(200, answer().slice(1));
        break;
      case "transient":
        if (attempt === 1 && fnv(key) % 2 === 0) return respond(503, { error: "busy" });
        break;
    }
    return respond(200, answer());
  };
  return { fetchImpl: fetchImpl as never, net };
}

const freshStats = (): S2AbstractStats => ({
  asked: 0,
  filled: 0,
  titleMismatch: 0,
  notFound: 0,
  failedChunks: 0,
});

// ---------------------------------------------------------------------------
// 1. the pool's per-list fallback calls
// ---------------------------------------------------------------------------

/** 20 lists like the pool's (10 seeds x references/citations): papers
 * repeat across lists as NEW copies (a re-parsed cache), some as the SAME
 * object, some have an abstract, some no S2 lookup id. */
function poolLists(): AbstractFallbackPaper[][] {
  const shared = new Map<number, AbstractFallbackPaper>();
  const lists: AbstractFallbackPaper[][] = [];
  for (let l = 0; l < 20; l++) {
    const list: AbstractFallbackPaper[] = [];
    for (let k = 0; k < 9; k++) {
      const n = (l * 7 + k * 11) % 90;
      const p: AbstractFallbackPaper = {
        paperId: `openalex:W${n}`,
        title: titleOf(n),
        externalIds: n % 13 === 0 ? {} : { ArXiv: arxivOf(n) },
        ...(n % 5 === 0 ? { abstract: "Has an OpenAlex abstract about prompt tuning." } : {}),
      };
      if (n % 4 === 0) {
        const s = shared.get(n) ?? p;
        shared.set(n, s);
        list.push(s);
      } else {
        list.push(p);
      }
    }
    lists.push(list);
  }
  return lists;
}

interface FallbackRun {
  gate: (string | null)[][];
  stats: S2AbstractStats;
  tried: string[];
  askedIds: string[];
  requests: number;
  paced: number;
  prefetch: S2AbstractPrefetch | null;
}

async function runPool(model: Model, withPrefetch: boolean): Promise<FallbackRun> {
  const { fetchImpl, net } = s2Net(model);
  const lists = poolLists();
  const stats = freshStats();
  const tried = new Set<string>();
  const prefetch = withPrefetch ? new S2AbstractPrefetch() : null;
  const deps = {
    fetchImpl,
    apiKey: "k",
    sleep: async () => {},
    pace: async () => {
      net.paced += 1;
    },
    prefetched: prefetch,
  };
  if (prefetch !== null) {
    await prefetch.prefetch(
      lists.flatMap((l) => l.filter((p) => !hasGateText(p))),
      deps,
      tried,
      stats,
    );
  }
  for (const list of lists) {
    await supplementAbstracts(
      list.filter((p) => !hasGateText(p)),
      deps,
      tried,
      stats,
    );
  }
  return {
    gate: lists.map((l) => l.map((p) => p._gate_abstract ?? null)),
    stats,
    tried: [...tried].sort(),
    askedIds: [...new Set(net.bodies.flat())].sort(),
    requests: net.bodies.length,
    paced: net.paced,
    prefetch,
  };
}

describe("supplementAbstracts with the S2 abstract read-ahead (#644)", () => {
  const models: Model[] = [
    "none",
    "poison",
    "always-429",
    "big-body-malformed",
    "transient",
    "max-failed",
  ];
  // "always-429" / "big-body-malformed" also reach MAX_FAILED_CHUNKS.
  for (const model of models) {
    it(`same papers, stats, tried set and asked ids (${model})`, async () => {
      const off = await runPool(model, false);
      const on = await runPool(model, true);
      expect(on.gate).toEqual(off.gate);
      expect(on.stats).toEqual(off.stats);
      expect(on.tried).toEqual(off.tried);
      // The read-ahead asks only ids the fallback would ask in this pool;
      // only a read-ahead that failed can have sent ids the fallback then
      // never sent (it stopped asking at MAX_FAILED_CHUNKS).
      for (const id of off.askedIds) expect(on.askedIds).toContain(id);
      if (on.prefetch?.stats.failedChunks === 0) expect(on.askedIds).toEqual(off.askedIds);
      // Every request -- the read-ahead's and each retry -- was paced.
      expect(on.paced).toBe(on.requests);
      expect(off.paced).toBe(off.requests);
    });
  }

  it("the fixture exercises what it claims", async () => {
    const off = await runPool("none", false);
    expect(off.stats.filled).toBeGreaterThan(5);
    expect(off.stats.titleMismatch).toBeGreaterThan(0);
    expect(off.stats.notFound).toBeGreaterThan(0);
    expect(off.requests).toBeGreaterThan(10);
    // A later copy got its text from the run memo (#566), not a new ask.
    expect(off.gate.flat().filter((g) => g !== null).length).toBeGreaterThan(off.stats.filled);
    const poison = await runPool("poison", false);
    expect(poison.stats.failedChunks).toBeGreaterThan(0);
    const maxFailed = await runPool("max-failed", false);
    expect(maxFailed.stats.failedChunks).toBe(MAX_FAILED_CHUNKS);
  });

  it("without failures the pool asks S2 once instead of once per list", async () => {
    const off = await runPool("none", false);
    const on = await runPool("none", true);
    expect(on.requests).toBe(1);
    expect(off.requests).toBeGreaterThan(10);
    expect(on.prefetch?.stats).toMatchObject({ chunks: 1, failedChunks: 0, partial: 0 });
    expect(on.prefetch?.stats.served).toBe(off.requests);
    expect(on.prefetch?.summaryLine()).toMatch(/ unused=0$/);
  });

  it("a failed read-ahead holds nothing and is not a failed fallback chunk", async () => {
    const on = await runPool("always-429", true);
    expect(on.prefetch?.stats).toMatchObject({ chunks: 1, failedChunks: 1, served: 0 });
    const off = await runPool("always-429", false);
    expect(on.stats.failedChunks).toBe(off.stats.failedChunks);
  });

  it("negative control: a read-ahead that saw other answers is caught", async () => {
    const off = await runPool("poison", false);
    const { fetchImpl } = s2Net("none");
    const lists = poolLists();
    const stats = freshStats();
    const tried = new Set<string>();
    const prefetch = new S2AbstractPrefetch();
    const deps = { fetchImpl, apiKey: "k", sleep: async () => {}, prefetched: prefetch };
    // A read-ahead that ignores the request refusals the fallback sees.
    await prefetch.prefetch(
      lists.flatMap((l) => l.filter((p) => !hasGateText(p))),
      deps,
      tried,
    );
    const poisoned = s2Net("poison");
    for (const list of lists) {
      await supplementAbstracts(
        list.filter((p) => !hasGateText(p)),
        { ...deps, fetchImpl: poisoned.fetchImpl },
        tried,
        stats,
      );
    }
    expect(stats).not.toEqual(off.stats);
  });

  // -------------------------------------------------------------------------
  // More than one read-ahead chunk (> 250 ids)
  // -------------------------------------------------------------------------

  /** 25 lists of 12 papers over 300 distinct ids, laid out in the
   * read-ahead's (sorted) id order, so lists 0..19 sit in read-ahead chunk
   * 1 (ids 0..249), list 20 spans chunks 1 and 2 (ids 240..251) and
   * lists 21..24 sit in chunk 2. No paper has an abstract. */
  const BIG_IDS = Array.from({ length: 300 }, (_, k) => k + 100)
    .map((n) => ({ n, id: lookupOf(n) }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const SECOND_CHUNK = new Set(BIG_IDS.slice(250).map((x) => x.id));
  function bigLists(): AbstractFallbackPaper[][] {
    const lists: AbstractFallbackPaper[][] = [];
    for (let i = 0; i < BIG_IDS.length; i += 12) {
      lists.push(
        BIG_IDS.slice(i, i + 12).map(({ n }) => ({
          paperId: `openalex:W${n}`,
          title: titleOf(n),
          externalIds: { ArXiv: arxivOf(n) },
        })),
      );
    }
    return lists;
  }

  /** S2 refuses (500) a request carrying more than 20 ids of the second
   * read-ahead chunk: only that read-ahead chunk itself; every per-list
   * request (<= 12 ids) is answered. Same rule with and without
   * read-ahead (it depends on the request content only). */
  function bigNet() {
    const base = s2Net("none");
    const fetchImpl = async (url: string, init?: FetchInit): Promise<HttpResponseLike> => {
      const ids = (JSON.parse(String(init?.body ?? "{}")) as { ids: string[] }).ids;
      if (ids.filter((id) => SECOND_CHUNK.has(id)).length > 20) {
        base.net.bodies.push(ids);
        return {
          status: 500,
          headers: new Headers(),
          json: async () => ({ error: "down" }),
          text: async () => "",
        } as unknown as HttpResponseLike;
      }
      return (base.fetchImpl as unknown as typeof fetchImpl)(url, init);
    };
    return { fetchImpl: fetchImpl as never, net: base.net };
  }

  async function runBig(withPrefetch: boolean) {
    const { fetchImpl, net } = bigNet();
    const lists = bigLists();
    const stats = freshStats();
    const tried = new Set<string>();
    const prefetch = withPrefetch ? new S2AbstractPrefetch() : null;
    const deps = { fetchImpl, apiKey: "k", sleep: async () => {}, prefetched: prefetch };
    if (prefetch !== null) {
      await prefetch.prefetch(
        lists.flatMap((l) => l.filter((p) => !hasGateText(p))),
        deps,
        tried,
        stats,
      );
    }
    for (const list of lists) {
      await supplementAbstracts(
        list.filter((p) => !hasGateText(p)),
        deps,
        tried,
        stats,
      );
    }
    return {
      gate: lists.map((l) => l.map((p) => p._gate_abstract ?? null)),
      stats,
      tried: [...tried].sort(),
      bodies: net.bodies,
      prefetch,
    };
  }

  it("> 250 ids: 2nd read-ahead chunk fails, the spanning list falls back per list", async () => {
    const lists = bigLists();
    // The fixture is what it claims: list 20 spans both read-ahead chunks.
    expect(lists).toHaveLength(25);
    expect(
      lists[20]!.some((p) => SECOND_CHUNK.has(lookupOf(Number(String(p.paperId).slice(10))))),
    ).toBe(true);
    expect(
      lists[20]!.some((p) => !SECOND_CHUNK.has(lookupOf(Number(String(p.paperId).slice(10))))),
    ).toBe(true);
    const off = await runBig(false);
    const on = await runBig(true);
    // Identical to the per-list path for every paper, stat and tried id.
    expect(on.gate).toEqual(off.gate);
    expect(on.stats).toEqual(off.stats);
    expect(on.tried).toEqual(off.tried);
    expect(off.stats.failedChunks).toBe(0);
    expect(off.stats.filled).toBeGreaterThan(50);
    // The ids of list 20 that were held (chunk 1) got text too.
    expect(on.gate[20]!.filter((g) => g !== null).length).toBeGreaterThan(0);
    // Read-ahead: chunk 1 (250 ids) answered, chunk 2 (50 ids) refused.
    expect(on.prefetch?.stats).toMatchObject({ ids: 300, chunks: 2, failedChunks: 1 });
    // (the refused chunk is retried inside requestWithRetry, as any 5xx)
    expect(on.bodies[0]).toHaveLength(250);
    const aheadBodies = on.bodies.filter((b) => b.length > 12);
    expect(aheadBodies.slice(1).every((b) => b.length === 50)).toBe(true);
    expect(on.bodies.slice(0, aheadBodies.length)).toEqual(aheadBodies);
    // Lists 0..19 served from chunk 1; list 20 was partly held and went to
    // the network as a whole (the same 12 ids as without read-ahead);
    // lists 21..24 went to the network as before.
    expect(on.prefetch?.stats.served).toBe(20);
    expect(on.prefetch?.stats.partial).toBe(1);
    const perList = on.bodies.slice(aheadBodies.length);
    expect(perList).toEqual(off.bodies.slice(20));
    expect(perList[0]!).toEqual(off.bodies[20]);
    expect(on.prefetch?.summaryLine()).toMatch(/ unused=0$/);
  });

  it("the read-ahead stops after its first failed chunk", async () => {
    const { fetchImpl, net } = s2Net("always-429");
    const papers = Array.from({ length: 600 }, (_, n) => ({
      paperId: `openalex:W${n}`,
      title: titleOf(n),
      externalIds: { ArXiv: arxivOf(n) },
    }));
    const prefetch = new S2AbstractPrefetch();
    const deps = { fetchImpl, apiKey: "k", sleep: async () => {}, prefetched: prefetch };
    await prefetch.prefetch(papers, deps, new Set(), freshStats());
    // 600 ids = 3 chunks; the first failed (after its own 429 retries), so
    // the 2nd and 3rd were never sent.
    expect(prefetch.stats).toMatchObject({ ids: 600, chunks: 1, failedChunks: 1 });
    expect(new Set(net.bodies.map((b) => b.join(","))).size).toBe(1);
    // A later call in the same run sends nothing either.
    await prefetch.prefetch(papers.slice(0, 10), deps, new Set(), freshStats());
    expect(prefetch.stats.chunks).toBe(1);
  });

  it("the read-ahead sends nothing once the fallback hit MAX_FAILED_CHUNKS", async () => {
    const { fetchImpl, net } = s2Net("none");
    const prefetch = new S2AbstractPrefetch();
    const deps = { fetchImpl, apiKey: "k", sleep: async () => {}, prefetched: prefetch };
    const stats = { ...freshStats(), failedChunks: MAX_FAILED_CHUNKS };
    await prefetch.prefetch(
      [{ paperId: "openalex:W5", title: titleOf(5), externalIds: { ArXiv: arxivOf(5) } }],
      deps,
      new Set(),
      stats,
    );
    expect(net.bodies).toHaveLength(0);
    expect(prefetch.stats.chunks).toBe(0);
  });

  it("PAPERPILOT_S2_ABSTRACT_PREFETCH=off disables it", () => {
    expect(s2AbstractPrefetchEnabled({})).toBe(true);
    for (const v of ["off", "0", "false", "no", " OFF "]) {
      expect(s2AbstractPrefetchEnabled({ PAPERPILOT_S2_ABSTRACT_PREFETCH: v })).toBe(false);
    }
    expect(s2AbstractPrefetchEnabled({ PAPERPILOT_S2_ABSTRACT_PREFETCH: "on" })).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 2. the BFS with the topic gate
// ---------------------------------------------------------------------------

const ON_TOPIC = "We study prompt tuning of large language models.";
const OFF_TOPIC = "Images and labels for a benchmark.";

function bfsPaper(n: number): ThemePaper {
  const withAbstract = n % 3 !== 1;
  return {
    paperId: `openalex:W${n}`,
    title: titleOf(n),
    year: 2015 + (n % 9),
    venue: "ACL",
    citationCount: 400 - n,
    authors: [{ name: `Author ${n % 11}` }],
    externalIds: n % 13 === 0 ? {} : { ArXiv: arxivOf(n) },
    ...(withAbstract ? { abstract: n % 2 === 0 ? ON_TOPIC : OFF_TOPIC } : {}),
  } as unknown as ThemePaper;
}

/** Seeds 0..3; each node cites some lower-numbered papers and is cited by
 * some higher-numbered ones. Copies are fresh per call (re-parsed cache). */
function relatedOf(id: string, kind: "references" | "citations"): ThemePaper[] {
  const n = Number(id.replace("openalex:W", ""));
  const out: ThemePaper[] = [];
  for (let k = 1; k <= 12; k++) {
    const m = kind === "references" ? n * 5 + 20 + k * 3 : n * 7 + 60 + k * 2;
    if (m < 200) out.push(bfsPaper(m));
  }
  return out;
}

const embedder: TopicEmbedder = {
  model: "fake/644",
  revision: "rev644",
  queryPrefix: "",
  embed: async (texts: readonly string[]) =>
    texts.map((t) => (/prompt/i.test(t) ? [1, 0.1] : [0.1, 1])),
};

const SEEDS = (): ThemePaper[] =>
  [0, 1, 2, 3].map((n) => ({
    ...bfsPaper(n),
    title: `Prompt Tuning seed ${n}`,
    abstract: ON_TOPIC,
  })) as ThemePaper[];
const BFS_WIDTH = 8;

/** The topic-gate pool as `runBfsAndDescendants` built it BEFORE #644
 * (origin/develop `bfs.ts`): per pool list, `related()` = read the list,
 * run the fallback on it, then push its papers with gate text -- one list
 * after another, interleaved. Returned as the texts the embedder sees
 * (seeds first, deduplicated by id, as `buildTopicRelevance` does). */
async function prePrPoolTexts(model: Model): Promise<string[]> {
  const { fetchImpl } = s2Net(model);
  const stats = freshStats();
  const tried = new Set<string>();
  const s2deps = { fetchImpl, apiKey: "k", sleep: async () => {} };
  const seeds = SEEDS();
  const descWidth = Math.max(Math.floor(BFS_WIDTH / 2), 4);
  const pool: ThemePaper[] = [];
  for (const seed of seeds) {
    for (const [kind, limit] of [
      ["references", BFS_WIDTH * 4],
      ["citations", descWidth * 4],
    ] as const) {
      void limit;
      const got = relatedOf(seed.paperId, kind);
      await supplementAbstracts(got.filter((p) => !hasGateText(p)) as never, s2deps, tried, stats);
      pool.push(...got.filter((p) => hasGateText(p)));
    }
  }
  const byId = new Map<string, ThemePaper>();
  for (const p of [...seeds, ...pool]) if (!byId.has(p.paperId)) byId.set(p.paperId, p);
  return [...byId.values()].map(paperEmbeddingText);
}

async function runBfs(model: Model, withPrefetch: boolean) {
  const cacheDir = mkdtempSync(join(tmpdir(), "s2abs-644-"));
  dirs.push(cacheDir);
  const { fetchImpl, net } = s2Net(model);
  /** The first embed call = the pool (theme query text first). */
  const embedCalls: string[][] = [];
  const recordingEmbedder: TopicEmbedder = {
    ...embedder,
    embed: async (texts: readonly string[]) => {
      embedCalls.push([...texts]);
      return embedder.embed(texts);
    },
  };
  const stats = freshStats();
  const tried = new Set<string>();
  const prefetch = withPrefetch ? new S2AbstractPrefetch() : null;
  const s2deps = { fetchImpl, apiKey: "k", sleep: async () => {}, prefetched: prefetch };
  const seeds = SEEDS();
  const expansion = {
    expand: async (p: ThemePaper, kind: "references" | "citations") => relatedOf(p.paperId, kind),
    summary: () => "",
  };
  const r = await runBfsAndDescendants(
    seeds,
    {
      depth: 2,
      width: BFS_WIDTH,
      maxSeedCite: 10 ** 9,
      provider: null,
      llmStrict: "off",
      currentYear: 2026,
      topicScope: new TopicScope("Prompt Tuning", []),
      topicEmbedder: recordingEmbedder,
      s2Expansion: expansion as never,
      abstractFallback: (papers) => supplementAbstracts(papers, s2deps, tried, stats),
      abstractPrefetch:
        prefetch === null ? null : (papers) => prefetch.prefetch(papers, s2deps, tried, stats),
    },
    {
      cacheDir,
      sleep: async () => {},
      fetchImpl: async () => {
        throw new Error("no network");
      },
      logger: { warn: () => {} },
    } as never,
  );
  return {
    out: JSON.stringify({
      nodes: [...r.nodes.entries()],
      edges: r.edges,
      admissions: [...r.admissions.entries()],
      topicGate: r.topicGate,
      seedIds: r.seedIds,
    }),
    stats,
    tried: [...tried].sort(),
    requests: net.bodies.length,
    prefetch,
    nodes: r.nodes.size,
    poolTexts: (embedCalls[0] ?? []).slice(1),
  };
}

describe("runBfsAndDescendants with the S2 abstract read-ahead (#644)", () => {
  for (const model of ["none", "poison", "transient", "big-body-malformed"] as const) {
    it(`same nodes, edges, admissions and gate meta (${model})`, async () => {
      const off = await runBfs(model, false);
      const on = await runBfs(model, true);
      expect(off.nodes).toBeGreaterThan(8);
      expect(on.out).toBe(off.out);
      expect(on.stats).toEqual(off.stats);
      expect(on.tried).toEqual(off.tried);
    });
  }

  for (const model of ["none", "poison", "transient"] as const) {
    it(`regression: the pool equals the pre-#644 interleaved related() pool (${model})`, async () => {
      const expected = await prePrPoolTexts(model);
      const on = await runBfs(model, true);
      const off = await runBfs(model, false);
      // Same papers, same order, same gate text (S2 fallback included).
      expect(on.poolTexts).toEqual(expected);
      expect(off.poolTexts).toEqual(expected);
      // The fixture is what it claims: seeds + candidates, some of them
      // admitted only through the S2 fallback text.
      expect(expected.length).toBeGreaterThan(30);
      expect(expected.some((t) => t.endsWith("Images and labels."))).toBe(true);
    });
  }

  it("the pool's fallback becomes one request; later BFS lists ask as before", async () => {
    const off = await runBfs("none", false);
    const on = await runBfs("none", true);
    expect(off.stats.filled).toBeGreaterThan(0);
    expect(on.prefetch?.stats.chunks).toBe(1);
    expect(on.prefetch?.stats.served).toBeGreaterThan(1);
    expect(on.requests).toBe(off.requests - (on.prefetch?.stats.served ?? 0) + 1);
    expect(on.prefetch?.summaryLine()).toMatch(/ unused=0$/);
  });
});
