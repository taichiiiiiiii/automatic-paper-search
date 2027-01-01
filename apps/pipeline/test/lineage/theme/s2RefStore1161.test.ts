/**
 * #1161: the night-time store of S2 reference lists. For the same S2 answer
 * the build's results are the same with and without the store; anything the
 * store cannot prove falls back to the live request; abstracts never enter it.
 * No network: S2 and the store are in-memory fakes.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FetchLike, HttpResponseLike } from "../../../src/collect/http/requestWithRetry.js";
import { s2RefStoreForRun } from "../../../src/lineage/theme/cli.js";
import { S2CitationSource } from "../../../src/lineage/theme/s2Citations.js";
import {
  buildStoreRecord,
  decodeStoreRecord,
  encodeStoreRecord,
  HttpS2RefStore,
  S2_STORE_SHA_HEADER,
  type S2StoreRecord,
} from "../../../src/lineage/theme/s2RefStore.js";

const NOW = new Date("2027-01-10T00:00:00Z");
const DAY = 86_400_000;
const SHA = "a".repeat(40);
const ABSTRACT = "An abstract that must never be stored.";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function cacheFile(): string {
  const d = mkdtempSync(join(tmpdir(), "s2store-"));
  dirs.push(d);
  return join(d, "s2_references.json");
}

const ref = (title: string, extra: Record<string, unknown> = {}) => ({
  contexts: [`We build on ${title} [3].`],
  intents: ["methodology"],
  isInfluential: true,
  citedPaper: {
    paperId: createHash("sha1").update(title).digest("hex"),
    externalIds: { DOI: `10.1/${title.replaceAll(" ", "-").toLowerCase()}` },
    title,
    year: 2017,
    abstract: ABSTRACT,
    ...extra,
  },
});
const LIST = [ref("Attention Is All You Need"), ref("Layer Normalization")];

const CITED = {
  paperId: "openalex:W2",
  title: "Attention Is All You Need",
  externalIds: { DOI: "10.1/attention-is-all-you-need" },
};
const ABSENT = { paperId: "openalex:W3", title: "Some Other Paper Entirely" };
const CITING = {
  paperId: "openalex:W1",
  title: "FlashAttention",
  externalIds: { ArXiv: "2205.14135", DOI: "10.1/flash" },
};

/** S2: `known` = lookup id -> list; a title match gives SHA. */
function fakeS2(known: Record<string, unknown[]>, match: string | null = null) {
  const urls: string[] = [];
  const fetchImpl: FetchLike = async (url) => {
    urls.push(url);
    const answer = (status: number, body: unknown) =>
      ({ status, headers: new Headers(), json: async () => body }) as HttpResponseLike;
    if (url.includes("/paper/search/match"))
      return match === null
        ? answer(404, {})
        : answer(200, { data: [{ paperId: SHA, title: match }] });
    const id = decodeURIComponent(/\/paper\/(.+)\/references/.exec(url)?.[1] ?? "");
    return known[id] ? answer(200, { data: structuredClone(known[id]) }) : answer(404, {});
  };
  return { fetchImpl, urls };
}

function source(
  s2: { fetchImpl: FetchLike },
  refStore: HttpS2RefStore | null,
  cachePath: string | null = null,
) {
  return new S2CitationSource(cachePath, {
    fetchImpl: s2.fetchImpl,
    sleep: async () => {},
    now: () => NOW,
    apiKey: "k",
    minIntervalMs: 0,
    globalPacer: null,
    refStore,
  });
}

/** What the filler stores for `paper` when S2 answers like `s2`. */
async function record(
  paper: Record<string, unknown>,
  s2: { fetchImpl: FetchLike },
  at = "2027-01-10T00:00:00Z",
): Promise<S2StoreRecord> {
  const r = await source(s2, null).fetchForStore(paper);
  if (r === "failed") throw new Error("fake S2 failed");
  const rec = buildStoreRecord("W1", r.got, r.trace, at);
  if (rec === null) throw new Error("not stored");
  return rec;
}

function store(
  bytes: Uint8Array | null,
  over: { status?: number; sha?: string; error?: Error } = {},
) {
  const urls: string[] = [];
  const warnings: string[] = [];
  const s = new HttpS2RefStore({
    now: () => NOW,
    logger: { warn: (m) => warnings.push(m) },
    fetchImpl: (async (url: string) => {
      urls.push(url);
      if (over.error) throw over.error;
      if (bytes === null || over.status) return new Response("", { status: over.status ?? 404 });
      const sha = over.sha ?? createHash("sha256").update(bytes).digest("hex");
      return new Response(bytes as unknown as BodyInit, {
        headers: { [S2_STORE_SHA_HEADER]: sha },
      });
    }) as unknown as typeof fetch,
  });
  return { s, urls, warnings };
}

describe("#1161 the same S2 answer gives the same result", () => {
  const cases: Array<[string, Record<string, unknown>, ReturnType<typeof fakeS2>, number]> = [
    ["the first id answers", CITING, fakeS2({ "ARXIV:2205.14135": LIST }), 1],
    ["the second id answers", CITING, fakeS2({ "DOI:10.1/flash": LIST }), 2],
    ["the title matches", CITING, fakeS2({ [SHA]: LIST }, "FlashAttention"), 4],
  ];
  it.each(cases)("%s: lookups and cache bytes equal, no S2 request", async (_n, paper, s2, n) => {
    const bytes = encodeStoreRecord(await record(paper, s2));
    const run = async (st: HttpS2RefStore | null) => {
      const path = cacheFile();
      const src = source(s2, st, path);
      s2.urls.length = 0;
      const found = [await src.lookup(paper, CITED), await src.lookup(paper, ABSENT)];
      src.flush();
      return { found, cache: readFileSync(path, "utf8"), requests: s2.urls.length };
    };
    const live = await run(null);
    const { s } = store(bytes);
    const stored = await run(s);
    expect(live.requests).toBe(n);
    expect(live.found[0]).toMatchObject({ kind: "pair", signals: expect.anything() });
    expect(stored.found).toEqual(live.found);
    expect(stored.cache).toBe(live.cache);
    expect(stored.requests).toBe(0);
    expect(s.stats).toMatchObject({ hits: 1, misses: 0, failed: 0, savedRequests: n });
    expect(s.lines()[1]).toBe("s2 store used: W1@2027-01-10T00:00:00Z");
  });

  it("the cache entry carries the time S2 was asked, not the time the store was read", async () => {
    const s2 = fakeS2({ "ARXIV:2205.14135": LIST });
    const at = "2026-12-01T00:00:00Z";
    const path = cacheFile();
    const src = source(s2, store(encodeStoreRecord(await record(CITING, s2, at))).s, path);
    await src.lookup(CITING, CITED);
    src.flush();
    expect(JSON.parse(readFileSync(path, "utf8")).entries["openalex:W1"].fetched_at).toBe(at);
  });

  it("the read-ahead takes the store's answer too", async () => {
    const s2 = fakeS2({ "ARXIV:2205.14135": LIST });
    const { s } = store(encodeStoreRecord(await record(CITING, s2)));
    const src = source(s2, s);
    s2.urls.length = 0;
    src.startReadAhead();
    src.readAhead([CITING]);
    await new Promise((r) => setTimeout(r, 20));
    expect(await src.lookup(CITING, CITED)).toMatchObject({ kind: "pair" });
    src.closeReadAhead();
    expect(src.readAheadStats.used).toBe(1);
    expect(s2.urls).toEqual([]);
    expect(s.stats.hits).toBe(1);
  });
});

describe("#1161 anything unproven asks S2", () => {
  const s2 = fakeS2({ "ARXIV:2205.14135": LIST });
  const good = () => record(CITING, s2);
  const cases: Array<[string, () => Promise<ReturnType<typeof store>>, "misses" | "failed"]> = [
    ["absent", async () => store(null), "misses"],
    [
      "90 days old",
      async () =>
        store(
          encodeStoreRecord({
            ...(await good()),
            fetched_at: new Date(NOW.getTime() - 90 * DAY).toISOString(),
          }),
        ),
      "misses",
    ],
    [
      "dated in the future",
      async () =>
        store(
          encodeStoreRecord({
            ...(await good()),
            fetched_at: new Date(NOW.getTime() + DAY).toISOString(),
          }),
        ),
      "misses",
    ],
    [
      "fetched with other fields",
      async () => store(encodeStoreRecord({ ...(await good()), request: "contexts" })),
      "misses",
    ],
    [
      "S2 had no list then",
      async () => store(encodeStoreRecord({ ...(await good()), s2: null, refs: [], n: 0 })),
      "misses",
    ],
    [
      "another id answered",
      async () => store(encodeStoreRecord({ ...(await good()), s2: "DOI:10.1/flash" })),
      "misses",
    ],
    [
      "another paper's record",
      async () => store(encodeStoreRecord({ ...(await good()), paper: "W9" })),
      "failed",
    ],
    [
      "a shortened list",
      async () => store(encodeStoreRecord({ ...(await good()), refs: LIST.slice(1) })),
      "failed",
    ],
    ["not gzip", async () => store(Buffer.from("{}")), "failed"],
    [
      "sha256 mismatch",
      async () => store(encodeStoreRecord(await good()), { sha: "0".repeat(64) }),
      "failed",
    ],
    [
      "a valid object larger than the cap",
      async () => {
        const padding = randomBytes(1024 * 1024).toString("base64");
        return store(encodeStoreRecord({ ...(await good()), missing: [padding] }));
      },
      "failed",
    ],
    ["a server error", async () => store(null, { status: 502 }), "failed"],
    ["unreachable", async () => store(null, { error: new Error("ENOTFOUND") }), "failed"],
  ];
  it.each(cases)("%s", async (_name, make, counter) => {
    const { s } = await make();
    s2.urls.length = 0;
    const got = await source(s2, s).lookup(CITING, CITED);
    expect(got).toEqual(await source(s2, null).lookup(CITING, CITED));
    expect(s2.urls).toHaveLength(2); // one each
    expect(s.stats).toMatchObject({ hits: 0, misses: 0, failed: 0, [counter]: 1 });
  });

  it("stops asking after three failures in a row, and says so once", async () => {
    const { s, urls, warnings } = store(null, { error: new Error("ENOTFOUND") });
    const src = source(s2, s);
    for (let i = 1; i <= 5; i++) await src.lookup({ ...CITING, paperId: `openalex:W${i}` }, CITED);
    expect(urls).toHaveLength(3);
    expect(warnings).toHaveLength(1);
  });

  it("papers without an OpenAlex id are not asked for", async () => {
    const { s, urls } = store(null);
    await source(s2, s).lookup({ ...CITING, paperId: SHA }, CITED);
    expect(urls).toEqual([]);
  });
});

describe("#1161 abstracts", () => {
  const s2 = fakeS2({ "ARXIV:2205.14135": LIST });

  it("are not stored, and nothing else is removed", async () => {
    const rec = await record(CITING, s2);
    const back = decodeStoreRecord(encodeStoreRecord(rec), "W1") as S2StoreRecord;
    expect(JSON.stringify(back)).not.toContain(ABSTRACT);
    expect(back.abstracts_removed).toBe(2);
    expect(back.refs).toEqual(
      LIST.map((r) => {
        const { abstract: _a, ...cited } = r.citedPaper;
        return { ...r, citedPaper: cited };
      }),
    );
  });

  it("whole lists (whose callers read abstracts) come from S2, also after a stored lookup", async () => {
    const { s } = store(encodeStoreRecord(await record(CITING, s2)));
    const src = source(s2, s);
    s2.urls.length = 0;
    await src.lookup(CITING, CITED);
    expect(s2.urls).toHaveLength(0);
    expect(await src.referenceList(CITING)).toEqual(LIST);
    expect(s2.urls).toHaveLength(1);
    await src.lookup(CITING, ABSENT);
    expect(await src.referenceList(CITING)).toEqual(LIST);
    expect(s2.urls).toHaveLength(1);
  });

  it("whole lists do not take a read-ahead answer that came from the store", async () => {
    const { s } = store(encodeStoreRecord(await record(CITING, s2)));
    const src = source(s2, s);
    src.startReadAhead();
    src.readAhead([CITING]);
    await new Promise((r) => setTimeout(r, 20));
    expect(s.stats.hits).toBe(1);
    expect(await src.referenceList(CITING)).toEqual(LIST);
    src.closeReadAhead();
  });
});

describe("#1161 the seeds stage's early survey fetch (#1152) gets whole lists", () => {
  const s2 = fakeS2({ "ARXIV:2205.14135": LIST });
  const early = async (before: (src: S2CitationSource) => Promise<unknown>) => {
    const { s, urls } = store(encodeStoreRecord(await record(CITING, s2)));
    const src = source(s2, s);
    await before(src);
    s2.urls.length = 0;
    urls.length = 0;
    src.startReadAhead();
    const heard: unknown[] = [];
    src.readAheadNow([CITING], (_i, refs) => heard.push(refs));
    await new Promise((r) => setTimeout(r, 20));
    const walk = await src.referenceList(CITING);
    src.closeReadAhead();
    return { heard, walk, storeReads: urls.length, requests: s2.urls.length };
  };

  it("a survey whose list is in the store: S2 is asked, abstracts included", async () => {
    expect(await early(async () => {})).toEqual({
      heard: [LIST],
      walk: LIST,
      storeReads: 0,
      requests: 1,
    });
  });

  it("also when a pair lookup took the stored list before", async () => {
    const r = await early((src) => src.lookup(CITING, CITED));
    expect(r).toEqual({ heard: [LIST], walk: LIST, storeReads: 0, requests: 1 });
  });
});

describe("#1161 what is not stored, and the switch", () => {
  it("a list whose later page was refused is not stored", () => {
    const trace = { missing: [], title: null, partial: true };
    expect(
      buildStoreRecord("W1", { s2: "x", refs: LIST }, trace, "2027-01-10T00:00:00Z"),
    ).toBeNull();
  });

  it("is off by default and never on in an offline run", () => {
    expect(s2RefStoreForRun({})).toBeNull();
    expect(s2RefStoreForRun({ PAPERPILOT_S2_STORE: "off" })).toBeNull();
    expect(s2RefStoreForRun({ PAPERPILOT_S2_STORE: "on" })).toBeInstanceOf(HttpS2RefStore);
    for (const k of ["PAPERPILOT_OFFLINE_CAPTURE", "PAPERPILOT_OFFLINE_REPLAY"])
      expect(s2RefStoreForRun({ PAPERPILOT_S2_STORE: "on", [k]: "/tmp/x" })).toBeNull();
  });
});
