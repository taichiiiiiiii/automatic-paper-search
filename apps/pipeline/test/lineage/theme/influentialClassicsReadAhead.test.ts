/**
 * #677 x #676: the influential-classics pass (R2-77) is a second cross-node
 * pass whose citing papers are the admitted classics. The build runs it
 * while the S2 read-ahead (#669) is still open and closes the read-ahead
 * only after it; the pass queues the classics' reference lists. Proven
 * here on a fake clock against a real `S2CitationSource`: read-ahead off,
 * on, and already closed give the same edges, cache bytes, counters and
 * warnings, and the open read-ahead serves the classics' lists.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HttpResponseLike } from "../../../src/collect/http/requestWithRetry.js";
import type { ThemeGraphNode } from "../../../src/lineage/shared/node.js";
import { addInfluentialClassics, type NodeAdmission } from "../../../src/lineage/theme/bfs.js";
import type { ThemeEdge } from "../../../src/lineage/theme/edges.js";
import {
  type OutsideReferenceTally,
  recordOutsideReference,
} from "../../../src/lineage/theme/influentialClassics.js";
import type { ThemePaper } from "../../../src/lineage/theme/openalexWork.js";
import { S2CitationSource } from "../../../src/lineage/theme/s2Citations.js";
import {
  newS2RelationStats,
  type S2RelationContext,
} from "../../../src/lineage/theme/s2Relations.js";
import { TopicScope } from "../../../src/lineage/theme/topicScope.js";

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function onFakeClock<T>(work: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(new Date("2026-12-01T00:00:00Z"));
  let settled = false;
  const p = work().finally(() => {
    settled = true;
  });
  p.catch(() => {});
  for (let i = 0; !settled && i < 200_000; i++) await vi.advanceTimersToNextTimerAsync();
  const value = await p;
  vi.useRealTimers();
  return value;
}
const fakeSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

function jsonResp(status: number, body: unknown): HttpResponseLike {
  return { status, headers: new Headers(), json: async () => body } as HttpResponseLike;
}

const sha = (n: number) => n.toString(16).padStart(40, "0");
const LIN = Array.from({ length: 12 }, (_, i) => sha(0x100 + i));
const FCN_ID = sha(0xf1);
const DEEPLAB_ID = sha(0xd1);

function classic(paperId: string, title: string, year: number, arxiv: string): ThemePaper {
  return {
    paperId,
    title,
    citationCount: 40_000,
    year,
    abstract: "We study dense prediction of images with convolutional networks for every pixel.",
    venue: "CVPR",
    authors: [],
    externalIds: { ArXiv: arxiv },
  };
}
const FCN = classic(
  FCN_ID,
  "Fully Convolutional Networks for Semantic Segmentation",
  2015,
  "1411.04038",
);
const DEEPLAB = classic(
  DEEPLAB_ID,
  "DeepLab: Semantic Segmentation with Atrous Convolution",
  2017,
  "1606.00915",
);

function lineageNodes(): Map<string, ThemeGraphNode> {
  const nodes = new Map<string, ThemeGraphNode>();
  for (const [i, id] of LIN.entries()) {
    nodes.set(id, {
      id,
      title: `Lineage paper ${i} for semantic segmentation`,
      year: 2019,
      venue: "CVPR",
      venue_tier: "top",
      authors: [],
      kinds: [],
      citation_count: 900,
      github_stars: 0,
      tldr: "",
      arxiv_id: `1905.${String(i).padStart(5, "0")}`,
    } as unknown as ThemeGraphNode);
  }
  return nodes;
}

const ref = (p: ThemePaper, contexts: string[]) => ({
  citedPaper: { paperId: p.paperId, title: p.title, year: p.year, externalIds: p.externalIds },
  isInfluential: false,
  intents: [],
  contexts,
});

/** S2: every lineage node cites both classics (no contexts: the pair asks
 * arXiv HTML); DeepLab cites FCN with a build-on sentence; FCN cites none.
 * A few 429s per URL so the lists take a while. */
function s2Answer(url: string, attempt: number): HttpResponseLike {
  const id = /\/paper\/([0-9a-f]{40})\/references/.exec(url)?.[1];
  if (id === undefined) return jsonResp(404, {});
  if (attempt <= hash(id) % 3) return jsonResp(429, {});
  if (LIN.includes(id)) return jsonResp(200, { data: [ref(FCN, []), ref(DEEPLAB, [])] });
  if (id === DEEPLAB_ID) {
    return jsonResp(200, {
      data: [
        ref(FCN, ["We build upon the fully convolutional network [12] with atrous convolution."]),
      ],
    });
  }
  return jsonResp(200, { data: [] });
}

type Mode = "off" | "on" | "closed";

async function run(mode: Mode, seed: number, arxivMaxFetches = Number.POSITIVE_INFINITY) {
  const cacheDir = mkdtempSync(join(tmpdir(), "classics-ra-"));
  dirs.push(cacheDir);
  const cachePath = join(cacheDir, "s2_references.json");
  const warns: string[] = [];
  const tries = new Map<string, number>();
  let sends = 0;
  return onFakeClock(async () => {
    const src = new S2CitationSource(cachePath, {
      fetchImpl: async (url) => {
        sends += 1;
        const k = (tries.get(url) ?? 0) + 1;
        tries.set(url, k);
        await fakeSleep(300 + (hash(`${seed}|${url}|${k}`) % 1_500));
        return s2Answer(url, k);
      },
      sleep: fakeSleep,
      now: () => new Date("2026-12-01T00:00:00Z"),
      monotonicNow: () => Date.now(),
      apiKey: "k",
      logger: { warn: (m) => warns.push(m) },
    });
    const t0 = Date.now();
    if (mode !== "off") src.startReadAhead();
    if (mode === "closed") src.closeReadAhead();
    // arXiv HTML behind its 15 s pacer, announced to S2 like the build's
    // `onDemandWait`: the read-ahead's idle window.
    const asked: string[] = [];
    const stats = { fetches: 0 };
    const html = {
      stats,
      contexts: async (arxiv: string) => {
        asked.push(arxiv);
        stats.fetches += 1;
        src.noteWalkIdle(15_000);
        await fakeSleep(15_000);
        return { kind: "none", reason: "no-html" } as const;
      },
    };
    const s2: S2RelationContext = {
      source: src,
      provider: null,
      stats: newS2RelationStats(),
      arxivHtml: html as unknown as S2RelationContext["arxivHtml"],
    };
    const nodes = lineageNodes();
    const edges: ThemeEdge[] = [];
    const tally: OutsideReferenceTally = new Map();
    for (const id of LIN.slice(0, 9)) recordOutsideReference(tally, FCN, id);
    for (const id of LIN.slice(0, 10)) recordOutsideReference(tally, DEEPLAB, id);
    const res = await addInfluentialClassics(nodes, edges, {
      tally,
      scope: new TopicScope("Semantic Segmentation", []),
      relevance: null,
      maxSeedCite: 3797,
      admissions: new Map<string, NodeAdmission>(),
      currentYear: 2026,
      provider: null,
      strictMode: "off",
      s2Relations: s2,
      apiCitations: true,
      arxivMaxFetches,
      crossNode: {
        deps: {
          fetchImpl: async () => {
            throw new Error("no OpenAlex request expected");
          },
          sleep: async () => {},
        } as never,
      },
    });
    const elapsedMs = Date.now() - t0;
    // What the build does after both passes.
    src.closeReadAhead();
    src.flush();
    return {
      admitted: res.admitted.map((a) => a.id),
      walkEdges: res.walkEdges,
      edges: JSON.stringify(edges),
      cache: readFileSync(cachePath, "utf8"),
      stats: JSON.stringify({ ...src.stats, breaker: { ...src.breaker } }),
      relStats: JSON.stringify(s2.stats),
      warns,
      asked,
      sends,
      ra: { ...src.readAheadStats },
      elapsedMs,
    };
  });
}

describe("influential classics x S2 read-ahead (#677 x #676)", () => {
  it("same edges, cache, counters with the read-ahead off, open, or already closed", async () => {
    for (const seed of [1, 2, 3]) {
      const off = await run("off", seed);
      const on = await run("on", seed);
      const closed = await run("closed", seed);
      // The fixture exercises what it claims: both classics in, the walk
      // classified DeepLab -> FCN, arXiv HTML only for the citing-node pairs.
      expect(off.admitted.sort()).toEqual([DEEPLAB_ID, FCN_ID].sort());
      expect(off.walkEdges).toBeGreaterThan(0);
      expect(
        JSON.parse(off.edges).some((e: ThemeEdge) => e.src === FCN_ID && e.dst === DEEPLAB_ID),
      ).toBe(true);
      expect(off.asked.every((a) => a.startsWith("1905."))).toBe(true);
      expect(JSON.parse(off.stats).rateLimited).toBeGreaterThan(0);
      for (const other of [on, closed]) {
        expect(other.admitted).toEqual(off.admitted);
        expect(other.edges).toBe(off.edges);
        expect(other.cache).toBe(off.cache);
        expect(other.stats).toBe(off.stats);
        expect(other.relStats).toBe(off.relStats);
        expect(other.warns).toEqual(off.warns);
        expect(other.asked).toEqual(off.asked);
      }
      // Open: the classics' two lists were queued and served by the
      // read-ahead in the arXiv windows; S2 saw the serial requests plus
      // the counted waste.
      expect(on.ra.queued).toBe(2);
      expect(on.ra.used).toBeGreaterThanOrEqual(1);
      expect(on.sends).toBe(off.sends + on.ra.wastedRequests);
      // Closed before the pass: nothing queued, nothing sent ahead.
      expect(closed.ra.queued).toBe(0);
      expect(closed.ra.requests).toBe(0);
      expect(closed.sends).toBe(off.sends);
    }
  });

  it("#689: by default the citing-node pairs skip arXiv HTML: same S2-only edges, minutes shorter", async () => {
    for (const seed of [1, 2]) {
      const html = await run("on", seed);
      const fast = await run("on", seed, 0);
      expect(fast.admitted).toEqual(html.admitted);
      expect(fast.asked).toEqual([]);
      // The fixture's HTML finds nothing, so the edges are the same.
      expect(fast.edges).toBe(html.edges);
      expect(html.asked).toHaveLength(19);
      // 19 pages behind the 15 s pacer (>= 285 s) vs the S2 lists alone.
      expect(html.elapsedMs).toBeGreaterThanOrEqual(19 * 15_000);
      expect(fast.elapsedMs).toBeLessThan(60_000);
    }
  });
});
