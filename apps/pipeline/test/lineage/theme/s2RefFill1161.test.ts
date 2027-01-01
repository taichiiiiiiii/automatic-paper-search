/** #1161: the night-time filler: what it asks for, and when it waits or stops. */
import { describe, expect, it } from "vitest";
import type { FetchLike, HttpResponseLike } from "../../../src/collect/http/requestWithRetry.js";
import {
  type FillDeps,
  type FillPaper,
  fillStore,
  HttpStoreAdmin,
  listHighlyCited,
  windowEnd,
} from "../../../src/lineage/theme/s2RefFill.js";
import { main } from "../../../src/lineage/theme/s2RefFillCli.js";

const papers = (n: number): FillPaper[] =>
  Array.from({ length: n }, (_, i) => ({
    key: `W${i + 1}`,
    paper: { paperId: `openalex:W${i + 1}`, title: `Paper ${i + 1}`, externalIds: {} },
  }));

function world(over: Partial<{ stored: string[]; busyFor: number; stepMs: number }> = {}) {
  let t = Date.parse("2027-01-10T14:00:00Z");
  let busyLeft = over.busyFor ?? 0;
  const asked: string[] = [];
  const put: string[] = [];
  const source = {
    breaker: { trips: 0, refused: 0 },
    stats: { forbidden: 0 },
    fetchForStore: async (p: Record<string, unknown>) => {
      asked.push(String(p.paperId).slice("openalex:".length));
      t += over.stepMs ?? 1_000;
      return {
        got: { s2: "DOI:x", refs: [] },
        trace: { missing: [], title: null, partial: false },
      };
    },
  };
  const deps = {
    source,
    admin: {
      busy: async () => busyLeft-- > 0,
      missing: async (keys: readonly string[]) =>
        keys.filter((k) => !(over.stored ?? []).includes(k)),
      put: async (key: string) => {
        put.push(key);
      },
    },
    now: () => new Date(t),
    sleep: async (ms: number) => {
      t += ms;
    },
    paced: () => true,
    logger: { warn: () => {} },
  };
  const opts = { deadline: new Date("2027-01-10T20:00:00Z"), limit: 1_000 };
  const run = (n: number, o: Partial<typeof opts> = {}) =>
    fillStore(papers(n), { ...opts, ...o }, deps as unknown as FillDeps);
  return { deps, source, asked, put, run };
}

describe("#1161 fillStore", () => {
  it("fetches the missing papers only, in the given order", async () => {
    const w = world({ stored: ["W1", "W3"] });
    expect(await w.run(5)).toMatchObject({ stop: "done", seen: 5, stored: 3, skipped: 0 });
    expect(w.asked).toEqual(["W2", "W4", "W5"]);
    expect(w.put).toEqual(w.asked);
  });

  it("waits while a Container runs, before any request", async () => {
    const w = world({ busyFor: 3 });
    const r = await w.run(1);
    expect(r).toMatchObject({ stored: 1, busyWaitMs: 180_000 });
  });

  it("a Container that runs all night means no request at all", async () => {
    const w = world({ busyFor: 100_000 });
    expect((await w.run(3)).stop).toBe("deadline");
    expect(w.asked).toEqual([]);
  });

  it("looks for a running Container again after a minute", async () => {
    const w = world({ stepMs: 30_000 });
    let checks = 0;
    w.deps.admin.busy = async () => {
      checks += 1;
      return false;
    };
    await w.run(5);
    expect(checks).toBe(3);
  });

  it("stops at the deadline and at the limit", async () => {
    const w = world({ stepMs: 3_600_000 });
    expect(await w.run(50)).toMatchObject({ stop: "deadline", stored: 6 });
    expect(await world().run(50, { limit: 4 })).toMatchObject({ stop: "limit", stored: 4 });
  });

  it("ends the night when S2 keeps refusing, answers 403, or the Pacer is off", async () => {
    const refusing = world();
    refusing.source.breaker.trips = 1;
    expect(await refusing.run(5)).toMatchObject({ stop: "s2_refusing", stored: 0 });
    expect(refusing.asked).toHaveLength(1);
    const forbidden = world();
    forbidden.source.stats.forbidden = 1;
    expect((await forbidden.run(5)).stop).toBe("s2_forbidden");
    const unpaced = world();
    unpaced.deps.paced = () => false;
    expect((await unpaced.run(5)).stop).toBe("pacer_off");
    expect(unpaced.asked).toEqual([]);
  });

  it("gives up after three uploads in a row failed", async () => {
    const w = world();
    w.deps.admin.put = async () => {
      throw new Error("down");
    };
    expect(await w.run(9)).toMatchObject({ stop: "store_failing", stored: 0, skipped: 3 });
  });
});

describe("#1161 the paper list and the window", () => {
  const work = (n: number) => ({
    id: `https://openalex.org/W${n}`,
    display_name: `Paper ${n}`,
    doi: `https://doi.org/10.1/${n}`,
  });

  it("pages through OpenAlex by citations and keeps what it has when a page fails", async () => {
    const urls: URL[] = [];
    const fetchImpl =
      (failSecond: boolean): FetchLike =>
      async (url) => {
        const u = new URL(url);
        urls.push(u);
        const second = u.searchParams.get("cursor") === "c2";
        return {
          status: second && failSecond ? 404 : 200,
          headers: new Headers(),
          json: async () =>
            second
              ? { results: [work(3)], meta: { next_cursor: null } }
              : { results: [work(1), work(2)], meta: { next_cursor: "c2" } },
        } as HttpResponseLike;
      };
    const all = await listHighlyCited(500, { fetchImpl: fetchImpl(false) });
    expect(all.complete).toBe(true);
    expect(all.papers.map((p) => p.key)).toEqual(["W1", "W2", "W3"]);
    expect(urls[0]?.searchParams.get("sort")).toBe("cited_by_count:desc");
    expect(urls[0]?.searchParams.get("filter")).toBe(
      "primary_topic.field.id:17,publication_year:>2011,cited_by_count:>500",
    );
    const cut = await listHighlyCited(500, { fetchImpl: fetchImpl(true) });
    expect(cut.complete).toBe(false);
    expect(cut.papers.map((p) => p.key)).toEqual(["W1", "W2"]);
  });

  it("works 14:00-20:00 UTC only", () => {
    expect(windowEnd(new Date("2027-01-10T13:59:59Z"))).toBeNull();
    expect(windowEnd(new Date("2027-01-10T14:00:00Z"))?.toISOString()).toBe(
      "2027-01-10T20:00:00.000Z",
    );
    expect(windowEnd(new Date("2027-01-10T20:00:00Z"))).toBeNull();
    expect(windowEnd(new Date("2027-01-10T00:30:00Z"))).toBeNull();
  });

  it("a closed store is an error that names the cause; the CLI needs its settings", async () => {
    const closed = new HttpStoreAdmin(
      "https://x.example",
      "t",
      (async () => new Response("", { status: 404 })) as unknown as typeof fetch,
    );
    await expect(closed.busy()).rejects.toThrow("the store is closed on the Worker");
    await expect(main([], {})).rejects.toThrow("PIPELINE_URL is not set");
  });
});
