// #1158 (design 57 §19.10): a new theme shown before the site has it. The
// publish, GitHub's objects, both Durable Objects and the app are the real code
// over the fakes of visitor-world.ts.

import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/app.js";
import {
  FRESH_MAX_MS,
  FRESH_NAMES,
  freshKey,
  freshPaths,
  parseFreshRecord,
} from "../../src/lib/theme-fresh.js";
import { parseFreshMode, readFreshMode } from "../../src/lib/theme-fresh-mode.js";
import {
  createThemeFreshHandlers,
  FRESH_READS_PER_WINDOW,
  FRESH_SEND_MS,
} from "../../src/routes/theme-fresh.js";
import {
  FRESH_AFTER_SITE_MS,
  FRESH_EAGER_MS,
  FRESH_TTL_MS,
  FRESH_WAIT_MS,
  type FreshKeeper,
} from "../../src/theme-route/fresh.js";
import { handOff } from "../../src/theme-route/handoff.js";
import { watchSite } from "../../src/theme-route/site.js";
import type { Env } from "../../src/types.js";
import { createVisitorWorld, ID, LINEAGE, SLUG, type VisitorWorld } from "./visitor-world.js";
import { Engine, MIN, T0 } from "./world.js";

const ON = '{"v":1,"mode":"on"}';
const RECORD = '{"v":1,"mode":"record"}';
const ORIGIN = "https://site.test";
const TOKEN = "operator";
const KEY = freshKey(SLUG);
const PATHS = freshPaths(SLUG);
const SUPPRESSIONS = "data/config/theme_suppressions.json";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const blocked = (slug: string) => ({
  schema: "paperpilot-theme-suppressions-v1",
  suppressions: [{ slug_sha256: sha(slug), date: "2027-01-31" }],
});

let w: VisitorWorld;
let engine: Engine;
const start = (mode: string | null = ON) => {
  vi.setSystemTime(T0);
  w = createVisitorWorld();
  w.themeFresh = mode;
  engine = new Engine();
};
beforeEach(() => {
  vi.useFakeTimers({ now: T0, toFake: ["Date"] });
  start();
});
afterEach(() => {
  vi.useRealTimers();
});

/** The app a reader and the operator talk to. Without `ledger` any use of it fails the test. */
function site(opts: { ledger?: boolean; env?: Partial<Env> } = {}) {
  const used: string[] = [];
  const no = (what: string) => () => {
    used.push(what);
    throw new Error(what);
  };
  const app = createApp({
    fetch: no("fetch") as never,
    quota: no("quota") as never,
    publisher: no("publisher") as never,
    themeRoute: opts.ledger ? () => w.ledger : (no("ledger") as never),
  });
  const env = {
    PUBLISHER_TOKEN: TOKEN,
    PROD_RELEASES_BUCKET: w.prod,
    CONFIG_KV: {
      get: async (key: string) =>
        key === "theme_fresh"
          ? w.themeFresh
          : key === "origin_allowlist"
            ? JSON.stringify([ORIGIN])
            : null,
    },
    ...opts.env,
  } as unknown as Env;
  const get = (path: string, init: RequestInit = { headers: { origin: ORIGIN } }) =>
    Promise.resolve(app.request(path, init, env));
  const operator = async (method: string, path: string, body?: unknown, token = TOKEN) => {
    const res = await get(`/api/theme-route/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  return { get, operator, used, env };
}
const lookup = async (slug = SLUG) =>
  ((await (await site().get(`/api/themes/fresh?slug=${slug}`)).json()) as { fresh: unknown })
    .fresh as null | {
    commit: string;
    expires_at: string;
    files: Record<string, { sha256: string; size: number }>;
  };
const fileOf = async (name: string) =>
  (await site().get(`/api/themes/fresh/file?slug=${SLUG}&name=${name}`)).text();
const NOTHING = '{"ok":true,"fresh":null}';
const record = () => JSON.parse(w.prod.data.get(KEY) ?? "null");
const recordPuts = () => w.prod.puts.filter((k) => k.startsWith("fresh/"));
const look = (pages = true) => watchSite(w.hands, w.params, { pages });
const commitOf = async () => String((await w.row())!.commit);

/** The quality table, with the theme's row changed by `over` (null: without it). */
const table = (over: Record<string, unknown> | null = {}, as_of = "1") => {
  const row = (slug: string) => ({
    kind: "theme",
    slug,
    path: `themes/${slug}/lineage.json`,
    availability: "ready",
    publication_tier: "unaudited",
    input_sha256: "a".repeat(64),
  });
  const own = over === null ? [] : [{ ...row(SLUG), ...over }];
  return `${JSON.stringify({ as_of, collections: [null, row("beta"), ...own] })}\n`;
};

/** On develop, the row in `committed`, no look at the site yet. */
async function published(mode: string | null = ON) {
  start(mode);
  // What V's own table says of the theme; the fakes take it over from develop.
  commit({ [PATHS.quality]: table() });
  w.pagesOnPush = false;
  await w.take();
  expect(await w.drive(engine, { step: "apply-1", when: "after" })).toBe("cut");
  expect((await w.row())!.state).toBe("committed");
  expect(recordPuts()).toEqual([]);
}
/** And one look later. */
async function shown(mode: string = ON) {
  await published(mode);
  await look();
  expect(recordPuts()).toEqual([KEY]);
}
/** A commit on develop that starts nothing. */
const commit = (changes: Record<string, string | null>) =>
  w.gh.refs.set("heads/develop", w.gh.seedCommit([w.develop()], changes));

describe("the switch", () => {
  it("is off for everything but the three exact values", async () => {
    for (const mode of ["off", "record", "on"]) expect(parseFreshMode({ v: 1, mode })).toBe(mode);
    for (const bad of [null, [], "on", { mode: "on" }, { v: 2, mode: "on" }, { v: 1, mode: "ON" }])
      expect(parseFreshMode(bad)).toBeNull();
    expect(parseFreshMode({ v: 1, mode: "on", slugs: [] })).toBeNull();
    const read = (get: () => Promise<string | null>) => readFreshMode({ get });
    expect(await read(async () => null)).toEqual({ mode: "off", key: "missing" });
    expect(await read(async () => "on")).toEqual({ mode: "off", key: "invalid" });
    expect(await read(() => Promise.reject(new Error("kv")))).toEqual({
      mode: "off",
      key: "unreadable",
    });
    expect(await read(async () => ON)).toEqual({ mode: "on", key: "valid" });
  });
  it.each([null, '{"v":1,"mode":"off"}', "on", "{"])(
    "%s: nothing is written or read",
    async (m) => {
      await published(m);
      const reads = w.gh.requests.length;
      await look(false);
      expect(recordPuts()).toEqual([]);
      expect(w.gh.requests.length).toBe(reads);
      expect(await lookup()).toBeNull();
    },
  );
  it("turned off later, it hides a record that is there", async () => {
    await shown();
    expect(await lookup()).not.toBeNull();
    for (const off of [null, RECORD, "x"]) {
      w.themeFresh = off;
      expect(await lookup()).toBeNull();
      expect(await fileOf("lineage")).toBe(NOTHING);
    }
  });
  it("`record`: readers and the status see nothing, the operator sees all of it", async () => {
    await shown(RECORD);
    expect(await lookup()).toBeNull();
    for (const name of FRESH_NAMES) expect(await fileOf(name)).toBe(NOTHING);
    const s = site({ ledger: true });
    const status = await (await s.get(`/api/themes/status?request_id=${ID}`)).json();
    expect(status).toMatchObject({ run: { stage: "publish" } });
    expect(JSON.stringify(status)).not.toContain("fresh");
    const { body } = await s.operator("GET", `fresh?slug=${SLUG}`);
    expect(body).toMatchObject({ ok: true, mode: "record", live: true, files_ok: true });
    expect(body.record).toEqual(record());
  });
});

describe("what is shown", () => {
  it("the first look after the commit records it; the bytes are the commit's", async () => {
    await shown();
    const x = await commitOf();
    const fresh = (await lookup())!;
    expect(fresh).toMatchObject({ slug: SLUG, commit: x });
    expect(Object.keys(fresh).sort()).toEqual(["commit", "expires_at", "files", "slug"]);
    expect(Date.parse(fresh.expires_at)).toBe(Date.now() + FRESH_TTL_MS);
    for (const name of FRESH_NAMES) {
      const committed = w.gh.fileAt(x, PATHS[name])!;
      expect(await fileOf(name)).toBe(committed);
      expect(fresh.files[name]).toEqual({
        sha256: sha(committed),
        size: Buffer.byteLength(committed),
      });
    }
    expect(Object.keys(record())).not.toContain("request_id");
  });
  it("never before the commit is on develop, at any point of a whole request", async () => {
    const { settle } = w;
    const seen: string[] = [];
    w.settle = async () => {
      await settle();
      const state = String((await w.row())?.state);
      seen.push(state);
      if (state !== "committed" && state !== "visible") expect(await lookup()).toBeNull();
    };
    const { put } = w.prod;
    w.prod.put = async (key, value, options) => {
      if (key.startsWith("fresh/")) {
        expect((await w.row())!.state).not.toBe("applying");
        expect(w.gh.fileAt(w.develop(), LINEAGE)).not.toBeNull();
      }
      return put.call(w.prod, key, value, options);
    };
    await w.take();
    expect(await w.drive(engine)).toEqual({ outcome: "visible" });
    expect(seen).toEqual(expect.arrayContaining(["building", "committed"]));
    expect(recordPuts().length).toBeGreaterThan(0);
    // A request GitHub took over leaves no record.
    start();
    await w.take();
    const why = { reason: "workflow_not_created", detail: null } as const;
    expect(await handOff(w.hands, w.params, why, "accepted")).toEqual({ to: "github" });
    await w.patrolUntilDone();
    expect(recordPuts()).toEqual([]);
  });

  const twice = () => {
    const t = JSON.parse(table());
    t.collections.push(t.collections.at(-1));
    return JSON.stringify(t);
  };
  const reasons: [string, () => Promise<void> | void][] = [
    [
      "another's commit",
      () => {
        w.hands.ledger = asRow({ published_by: "other" });
      },
    ],
    [
      "no commit",
      () => {
        w.hands.ledger = asRow({ commit: undefined });
      },
    ],
    ["the theme taken down", () => void commit({ [LINEAGE]: null })],
    ["its row taken off the list", () => void commit({ [PATHS.manifest]: '[{"slug":"beta"}]\n' })],
    ["corrected on develop", () => void commit({ [LINEAGE]: '{"nodes":[],"edges":[]}\n' })],
    ["on the block list", () => void commit({ [SUPPRESSIONS]: JSON.stringify(blocked(SLUG)) })],
    [
      "another name of it on the block list",
      () =>
        void commit({
          [SUPPRESSIONS]: JSON.stringify(blocked("beta-net")),
          "data/config/theme_aliases.json": '{"alpha net":["beta net"]}',
        }),
    ],
    ["taken out of the quality table", () => void commit({ [PATHS.quality]: table(null) })],
    ["two rows in the quality table", () => void commit({ [PATHS.quality]: twice() })],
    [
      "hidden in the quality table",
      () => void commit({ [PATHS.quality]: table({ availability: "unavailable" }) }),
    ],
    [
      "demoted in the quality table",
      () => void commit({ [PATHS.quality]: table({ publication_tier: "blocked" }) }),
    ],
    [
      "another file in the quality table",
      () => void commit({ [PATHS.quality]: table({ input_sha256: "b".repeat(64) }) }),
    ],
    ["no quality table", () => void commit({ [PATHS.quality]: null })],
    ["a quality table not in shape", () => void commit({ [PATHS.quality]: "{}" })],
    ["a block list not in shape", () => void commit({ [SUPPRESSIONS]: "{}" })],
    [
      "develop without the commit",
      async () => {
        const x = await commitOf();
        const parent = w.gh.commits.get(x)!.parents[0]!;
        const same = {
          [LINEAGE]: w.gh.fileAt(x, LINEAGE)!,
          [PATHS.manifest]: w.gh.fileAt(x, PATHS.manifest)!,
        };
        w.gh.refs.set("heads/develop", w.gh.seedCommit([parent], { ...same, "README.md": "2" }));
      },
    ],
    ["an object missing", async () => void w.prod.data.delete(await objectOf(LINEAGE))],
    [
      "an object of the same size with other bytes",
      async () => {
        const key = await objectOf(LINEAGE);
        w.prod.data.set(key, w.prod.data.get(key)!.replace("n1", "n9"));
      },
    ],
    [
      "a manifest that names other bytes",
      async () => {
        const other = '{"planted":true}\n';
        w.prod.data.set(`objects/sha256/${sha(other)}`, other);
        const key = String((await w.row())!.manifest_key);
        const m = JSON.parse(w.shadow.data.get(key)!);
        m.files[LINEAGE].sha256 = sha(other);
        m.files[LINEAGE].size = other.length;
        w.shadow.data.set(key, JSON.stringify(m));
      },
    ],
    ["no manifest", async () => void w.shadow.data.delete(String((await w.row())!.manifest_key))],
    [
      "GitHub unreadable",
      () => {
        w.gh.refs.delete("heads/develop");
      },
    ],
  ];
  const asRow =
    (over: Record<string, unknown>): VisitorWorld["hands"]["ledger"] =>
    async (op, body) => {
      const r = await w.ledger(op, body);
      return op === "lookup" && r.body.row
        ? { ...r, body: { ...r.body, row: { ...(r.body.row as object), ...over } } }
        : r;
    };
  const objectOf = async (path: string) =>
    `objects/sha256/${sha(w.gh.fileAt(await commitOf(), path)!)}`;
  it.each(reasons)("not written: %s", async (_name, change) => {
    await published();
    await change();
    expect(await look()).toEqual({ to: "wait", for: "site" });
    expect(recordPuts()).toEqual([]);
    expect(await lookup()).toBeNull();
  });
  it("a later commit that leaves the theme alone does not matter", async () => {
    await published();
    commit({ "README.md": "2", [PATHS.rollup]: '{"generated_at":"later"}\n' });
    await look();
    const x = await commitOf();
    expect(await lookup()).toMatchObject({ commit: x });
    // The commit's own copy, not the tip's.
    expect(await fileOf("rollup")).toBe(w.gh.fileAt(x, PATHS.rollup));
  });
  it("a quality table that changed for other themes does not matter; the same one is not read", async () => {
    await published();
    const blob = w.gh.putBlob(table());
    const tables = () => w.gh.requests.filter((r) => r.path.endsWith(`/git/blobs/${blob}`)).length;
    const before = tables();
    await look();
    expect(await lookup()).not.toBeNull();
    expect(tables()).toBe(before);
    commit({ [PATHS.quality]: table({ audit_status: "x" }, "2") });
    vi.setSystemTime(Date.now() + 5 * MIN);
    await look();
    expect(record().checked_at).toBe(Date.now());
    expect(tables()).toBe(before + 1);
    expect(await lookup()).not.toBeNull();
    expect(await fileOf("quality")).toBe(table());
  });
  it("a failed first try is made good at the next look, then once a minute", async () => {
    await published();
    const key = await objectOf(LINEAGE);
    const bytes = w.prod.data.get(key)!;
    w.prod.data.delete(key);
    await look(false);
    w.prod.data.set(key, bytes);
    await look(false);
    expect(recordPuts()).toEqual([KEY]);
    await published();
    vi.setSystemTime(Date.now() + FRESH_EAGER_MS);
    await look(false);
    expect(recordPuts()).toEqual([]);
    await look(true);
    expect(recordPuts()).toEqual([KEY]);
  });
});

describe("how it ends", () => {
  it("nobody extends it: 30 minutes", async () => {
    await shown();
    vi.setSystemTime(Date.now() + FRESH_TTL_MS - 1);
    expect(await lookup()).not.toBeNull();
    vi.setSystemTime(Date.now() + 1);
    expect(await lookup()).toBeNull();
    expect(await fileOf("lineage")).toBe(NOTHING);
  });
  it("the patrol extends it while the site lacks the theme, 24 hours at most", async () => {
    await shown();
    const t = Date.now();
    w.hands.onSite = async () => false;
    await w.later(12 * MIN);
    await w.patrol();
    await w.later(25 * MIN);
    expect(Date.now() - t).toBeGreaterThan(FRESH_TTL_MS);
    expect(await lookup()).not.toBeNull();
    while (Date.now() - t < FRESH_MAX_MS - 6 * MIN) {
      vi.setSystemTime(Date.now() + 5 * MIN);
      await w.patrol();
    }
    expect(await lookup()).not.toBeNull();
    expect(record().expires_at).toBe(t + FRESH_MAX_MS);
    vi.setSystemTime(t + FRESH_MAX_MS);
    await w.patrol();
    expect(await lookup()).toBeNull();
    expect(record().first_at).toBe(t);
  });
  it.each(["the Workflow", "the patrol"])("taken down on develop: %s ends it", async (who) => {
    await shown();
    commit({ [LINEAGE]: null, [PATHS.manifest]: '[{"slug":"beta"}]\n' });
    if (who === "the patrol") {
      await w.later(11 * MIN);
      expect(await lookup()).not.toBeNull();
      await w.patrol();
    } else {
      vi.setSystemTime(Date.now() + 5 * MIN);
      await look();
    }
    expect(await lookup()).toBeNull();
    // Nothing brings it back while it is down.
    vi.setSystemTime(Date.now() + 5 * MIN);
    await look();
    expect(await lookup()).toBeNull();
  });
  it.each(["the Workflow", "the patrol"])(
    "hidden by the quality table alone: %s ends a live record",
    async (who) => {
      await shown();
      commit({ [PATHS.quality]: table({ availability: "unavailable" }) });
      if (who === "the patrol") {
        await w.later(11 * MIN);
        await w.patrol();
      } else {
        vi.setSystemTime(Date.now() + 5 * MIN);
        await look();
      }
      expect(await lookup()).toBeNull();
      expect(await fileOf("lineage")).toBe(NOTHING);
      // Shown again on develop: the record comes back after the same checks.
      commit({ [PATHS.quality]: table({}, "3") });
      w.hands.onSite = async () => false;
      vi.setSystemTime(Date.now() + 5 * MIN);
      await (who === "the patrol" ? w.patrol() : look());
      expect(await lookup()).not.toBeNull();
    },
  );
  it("develop is asked again after 4 minutes, and only when GitHub is looked at anyway", async () => {
    await shown();
    const before = record();
    const asked = () => w.gh.requests.filter((r) => r.path.includes("/git/")).length;
    const n = asked();
    for (let i = 0; i < 15; i += 1) {
      vi.setSystemTime(Date.now() + 15_000);
      await look(i % 4 === 0);
    }
    vi.setSystemTime(Date.now() + 15_000);
    await look(false);
    expect(asked()).toBe(n);
    expect(record()).toEqual(before);
    await look(true);
    expect(asked()).toBeGreaterThan(n);
    expect(record().checked_at).toBe(Date.now());
  });
  it("develop unreadable: not extended, not ended", async () => {
    await shown();
    const before = record();
    w.gh.refs.delete("heads/develop");
    vi.setSystemTime(Date.now() + 5 * MIN);
    await look();
    expect(record()).toEqual(before);
  });
  it("the site has the theme: 10 more minutes", async () => {
    await shown();
    w.site.add(SLUG);
    expect(await look()).toEqual({ to: "visible" });
    expect(record().expires_at).toBe(Date.now() + FRESH_AFTER_SITE_MS);
  });
  it("the operator's drop: at once, for good, without the ledger and the switch", async () => {
    await shown();
    const s = site();
    for (const mode of [ON, null]) {
      w.themeFresh = mode;
      expect(await s.operator("POST", "fresh_drop", { slug: SLUG })).toMatchObject({
        status: 200,
        body: { ok: true, slug: SLUG },
      });
    }
    w.themeFresh = ON;
    expect(await lookup()).toBeNull();
    expect(await fileOf("lineage")).toBe(NOTHING);
    const mark = record();
    for (let i = 0; i < 3; i += 1) {
      vi.setSystemTime(Date.now() + 5 * MIN);
      await look();
    }
    w.site.add(SLUG);
    await look();
    expect(record()).toEqual(mark);
    expect(s.used).toEqual([]);
  });
  it.each(["first write", "extension"])("a drop during the %s wins", async (which) => {
    if (which === "first write") await published();
    else {
      await shown();
      vi.setSystemTime(Date.now() + 5 * MIN);
    }
    const { put } = w.prod;
    w.prod.put = async (key, value, options) => {
      w.prod.put = put;
      await site().operator("POST", "fresh_drop", { slug: SLUG });
      return put.call(w.prod, key, value, options);
    };
    await look();
    expect(record()).toMatchObject({ dropped_at: expect.any(Number) });
    expect(await lookup()).toBeNull();
  });
  it("a record of another shape is not shown and not written over", async () => {
    await published();
    for (const text of ["{}", "x", JSON.stringify({ v: 2, slug: SLUG, dropped_at: 1 })]) {
      w.prod.data.set(KEY, text);
      await look();
      expect(w.prod.data.get(KEY)).toBe(text);
      expect(await lookup()).toBeNull();
    }
  });
});

describe("the publish path does not notice it", () => {
  const whole = async (break_: () => void) => {
    start();
    break_();
    await w.take();
    const end = await w.drive(engine);
    return {
      end,
      ran: [...engine.ran],
      ops: [...w.ops],
      writes: w.gh.requests.filter((r) => r.method !== "GET").map((r) => `${r.method} ${r.path}`),
      runs: w.runs1.map((r) => r.file),
      state: (await w.row())?.state,
      publishes: w.publishes(),
      at: Date.now(),
      alerts: w.publisherState().alerts.length,
    };
  };
  const keeper = (f: () => Promise<void>): FreshKeeper => ({ keep: f, settle: f });
  it("absent, off, on or broken: the same request, step for step", async () => {
    const today = await whole(() => void Object.assign(w.deps, { fresh: undefined }));
    expect(today).toMatchObject({ end: { outcome: "visible" }, publishes: 1 });
    const fail = () => Promise.reject(new Error("down"));
    const ways: (() => void)[] = [
      () => {
        w.themeFresh = null;
      },
      () => {
        w.themeFresh = ON;
      },
      () => {
        w.deps.fresh = keeper(() => {
          throw new Error("sync");
        });
      },
      () => {
        w.deps.fresh = keeper(fail);
      },
      () => {
        const { put, get } = w.prod;
        w.prod.put = (k, v, o) => (k.startsWith("fresh/") ? fail() : put.call(w.prod, k, v, o));
        w.prod.get = (k) => (k.startsWith("fresh/") ? fail() : get.call(w.prod, k));
      },
    ];
    for (const way of ways) expect(await whole(way)).toEqual(today);
  });
  it("a look waits 10 seconds at most, and nothing is written after that", async () => {
    await published();
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const { get } = w.shadow;
    w.shadow.get = async (key) => {
      await gate;
      return get.call(w.shadow, key);
    };
    vi.useFakeTimers({ now: Date.now(), toFake: ["Date", "setTimeout", "clearTimeout"] });
    const looking = look();
    await vi.advanceTimersByTimeAsync(FRESH_WAIT_MS - 1);
    expect(await Promise.race([looking, Promise.resolve("waiting")])).toBe("waiting");
    await vi.advanceTimersByTimeAsync(1);
    expect(await looking).toEqual({ to: "wait", for: "site" });
    release();
    for (let i = 0; i < 200; i += 1) await new Promise((r) => setImmediate(r));
    expect(recordPuts()).toEqual([]);
  });

  /** Only the clock moves, inside the reads: how fast the machine is does not matter. */
  const slowKey = (ms: number) => {
    w.beforeFreshKey = async () => {
      vi.setSystemTime(Date.now() + ms);
    };
  };
  it.each([
    [8_900, 0],
    [7_000, 1],
  ])("the 10 seconds count from before the key is read (+%i ms: %i writes)", async (ms, writes) => {
    await published();
    slowKey(1_900);
    const { get } = w.shadow;
    w.shadow.get = async (key) => {
      vi.setSystemTime(Date.now() + ms);
      return get.call(w.shadow, key);
    };
    expect(await look()).toEqual({ to: "wait", for: "site" });
    expect(recordPuts()).toHaveLength(writes);
  });
  it("the last 10 minutes count from there too", async () => {
    await shown();
    w.site.add(SLUG);
    slowKey(1_900);
    const t = Date.now();
    expect(await look()).toEqual({ to: "visible" });
    expect(record().expires_at).toBe(t + FRESH_AFTER_SITE_MS);
  });
});

describe("the answers", () => {
  const ask = async (path: string, init?: RequestInit, env?: Partial<Env>) => {
    const res = await site({ env }).get(path, init);
    return {
      status: res.status,
      text: await res.text(),
      headers: Object.fromEntries([...(res.headers as unknown as Iterable<[string, string]>)]),
    };
  };
  it('every cause of "not there" is the same answer', async () => {
    await shown();
    const wrong = [
      "fresh",
      "fresh?slug=",
      "fresh?slug=beta",
      "fresh?slug=unknown-theme",
      "fresh?slug=Alpha-Net",
      "fresh?slug=../alpha-net",
      `fresh?slug=${"a".repeat(65)}`,
      "fresh/file",
      `fresh/file?slug=${SLUG}`,
      `fresh/file?slug=${SLUG}&name=gate`,
      `fresh/file?slug=${SLUG}&name=constructor`,
      `fresh/file?slug=${SLUG}&name=${encodeURIComponent(PATHS.lineage)}`,
      "fresh/file?slug=beta&name=lineage",
    ];
    const there = await ask(`/api/themes/fresh?slug=${SLUG}`);
    expect(there.text).toContain(SLUG);
    for (const path of wrong)
      expect(await ask(`/api/themes/${path}`), path).toEqual({ ...there, text: NOTHING });
    const down = { get: () => Promise.reject(new Error("r2")) };
    for (const env of [{ PROD_RELEASES_BUCKET: undefined }, { PROD_RELEASES_BUCKET: down }])
      for (const path of ["fresh?slug=", "fresh/file?name=lineage&slug="])
        expect(await ask(`/api/themes/${path}${SLUG}`, undefined, env)).toEqual({
          ...there,
          text: NOTHING,
        });
  });
  it("headers: never cached, never indexed, CORS for the allowed origins only", async () => {
    await shown();
    for (const path of [`fresh?slug=${SLUG}`, `fresh/file?slug=${SLUG}&name=lineage`]) {
      const { status, headers } = await ask(`/api/themes/${path}`);
      expect(status).toBe(200);
      expect(headers).toMatchObject({
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-robots-tag": "noindex",
        "x-content-type-options": "nosniff",
        "access-control-allow-origin": ORIGIN,
        vary: "Origin",
      });
      for (const init of [{}, { headers: { origin: "https://evil.test" } }])
        expect((await ask(`/api/themes/${path}`, init)).headers).not.toHaveProperty(
          "access-control-allow-origin",
        );
    }
    for (const path of [`fresh?slug=${SLUG}`, `fresh/file?slug=${SLUG}&name=lineage`])
      for (const method of ["HEAD", "POST", "PUT", "DELETE"]) {
        const other = await ask(`/api/themes/${path}`, { method, headers: { origin: ORIGIN } });
        expect([method, other.status, other.text]).toEqual([
          method,
          404,
          method === "HEAD" ? "" : "Not Found",
        ]);
        expect(other.headers).not.toHaveProperty("access-control-allow-origin");
      }
  });
  it("bytes that changed in the bucket are not sent", async () => {
    await shown();
    const key = `objects/sha256/${record().files.lineage.sha256}`;
    const good = w.prod.data.get(key)!;
    for (const bad of [good.replace("n1", "n9"), `${good} `, undefined]) {
      if (bad === undefined) w.prod.data.delete(key);
      else w.prod.data.set(key, bad);
      expect(await fileOf("lineage")).toBe(NOTHING);
      expect((await site().operator("GET", `fresh?slug=${SLUG}`)).body.files_ok).toBe(false);
    }
  });
  it("the bundled block list stops it, other names included", async () => {
    await shown();
    const request = () => new Request(`https://w.test/api/themes/fresh?slug=${SLUG}`);
    const asked = async (suppressions: unknown, aliases: unknown = {}) =>
      (
        await createThemeFreshHandlers({ blockList: { suppressions, aliases } }).lookup(
          request(),
          site().env,
        )
      ).text();
    expect(await asked({ ...blocked("x"), suppressions: [] })).toContain(SLUG);
    expect(await asked(blocked(SLUG))).toBe(NOTHING);
    expect(await asked(blocked("beta-net"), { "alpha net": ["beta net"] })).toBe(NOTHING);
    expect(await asked({})).toBe(NOTHING);
  });
  it("one isolate reads a limited number, and no slug out of shape", async () => {
    await shown();
    const { lookup: ask1 } = createThemeFreshHandlers({ now: () => T0 + 60 * MIN });
    let gets = 0;
    const env = {
      ...site().env,
      PROD_RELEASES_BUCKET: {
        get: async () => {
          gets += 1;
          return null;
        },
      },
    } as unknown as Env;
    const call = (slug: string) => ask1(new Request(`https://w.test/?slug=${slug}`), env);
    for (let i = 0; i < 10; i += 1) await call("NOT_A_SLUG");
    for (let i = 0; i < FRESH_READS_PER_WINDOW + 20; i += 1) await call(`s${i}`);
    expect(gets).toBe(FRESH_READS_PER_WINDOW);
  });
  it("files in preparation at once are limited, and given back", async () => {
    await shown();
    const size = 8 * 1024 * 1024;
    const r = record();
    for (const name of FRESH_NAMES) r.files[name].size = size;
    let open = 0;
    let most = 0;
    const env = {
      ...site().env,
      PROD_RELEASES_BUCKET: {
        get: async (key: string) => {
          if (key === KEY) {
            const text = JSON.stringify(r);
            return { size: text.length, etag: "e", text: async () => text };
          }
          open += 1;
          most = Math.max(most, open);
          await new Promise((resolve) => setTimeout(resolve, 5));
          open -= 1;
          return null;
        },
      },
    } as unknown as Env;
    const { file } = createThemeFreshHandlers();
    const call = () => file(new Request(`https://w.test/?slug=${SLUG}&name=lineage`), env);
    await Promise.all(Array.from({ length: 12 }, call));
    expect(most).toBe(2);
    most = 0;
    await call();
    expect(most).toBe(1);
  });
  describe("an answer nobody reads to the end", () => {
    const size = 8 * 1024 * 1024;
    const text = "x".repeat(size);
    const world8 = async () => {
      await shown();
      const r = record();
      r.files.lineage = { ...r.files.lineage, sha256: sha(text), size };
      w.prod.data.set(KEY, JSON.stringify(r));
      w.prod.data.set(`objects/sha256/${sha(text)}`, text);
      const { file } = createThemeFreshHandlers();
      const { env } = site();
      return () => file(new Request(`https://w.test/?slug=${SLUG}&name=lineage`), env);
    };
    it("counts until it is read, given up, or too old", async () => {
      const ask8 = await world8();
      const { get } = w.prod;
      let taken = 0;
      w.prod.get = (key) => {
        if (key.startsWith("objects/")) taken += 1;
        return get.call(w.prod, key);
      };
      /** An answer that got its room: a refused one never reads the object. */
      const call = async () => {
        const before = taken;
        const answer = await ask8();
        expect(taken).toBe(before + 1);
        return answer;
      };
      const refused = async () => expect(await (await ask8()).text()).toBe(NOTHING);
      const first = await call();
      const second = await call();
      await refused();
      // A part of it is not the end.
      const reader = first.body!.getReader();
      expect((await reader.read()).value!.byteLength).toBeGreaterThan(0);
      await refused();
      await reader.cancel();
      const third = await call();
      await refused();
      expect(sha(await second.text())).toBe(sha(text));
      await third.body!.cancel();
      const left = [await call(), await call()];
      await refused();
      vi.setSystemTime(Date.now() + FRESH_SEND_MS);
      const again = await call();
      expect(sha(await again.text())).toBe(sha(text));
      for (const one of left) await one.body!.cancel();
    });
    it("a reader that is too slow is cut off, never given a short file as a whole one", async () => {
      const call = await world8();
      vi.useFakeTimers({ now: Date.now(), toFake: ["Date", "setTimeout", "clearTimeout"] });
      const reader = (await call()).body!.getReader();
      await reader.read();
      await vi.advanceTimersByTimeAsync(FRESH_SEND_MS);
      await expect(reader.read()).rejects.toThrow("too slow");
    });
  });
  it("the time to read the file counts: cut off when its room is given away", async () => {
    await shown();
    vi.useFakeTimers({ now: Date.now(), toFake: ["Date", "setTimeout", "clearTimeout"] });
    const { get } = w.prod;
    w.prod.get = async (key) => {
      if (key.startsWith("objects/")) vi.setSystemTime(Date.now() + 8_000);
      return get.call(w.prod, key);
    };
    const { file } = createThemeFreshHandlers();
    const url = `https://w.test/?slug=${SLUG}&name=lineage`;
    for (const [ms, cut] of [
      [FRESH_SEND_MS - 8_001, false],
      [FRESH_SEND_MS - 8_000, true],
    ] as const) {
      const reader = (await file(new Request(url), site().env)).body!.getReader();
      await vi.advanceTimersByTimeAsync(ms);
      if (cut) await expect(reader.read()).rejects.toThrow("too slow");
      else expect((await reader.read()).value!.byteLength).toBeGreaterThan(0);
      await reader.cancel().catch(() => undefined);
    }
  });
  it("the status says `fresh` only while the record of this commit can be read", async () => {
    await published();
    const status = async () => {
      vi.setSystemTime(Date.now() + 4_000);
      const res = await site({ ledger: true }).get(`/api/themes/status?request_id=${ID}`);
      return ((await res.json()) as { run: Record<string, unknown> }).run;
    };
    const plain = { status: "in_progress", conclusion: null, stage: "publish", notice: null };
    expect(await status()).toEqual(plain);
    await look();
    expect(await status()).toEqual({ ...plain, fresh: true });
    const text = w.prod.data.get(KEY)!;
    w.prod.data.set(KEY, JSON.stringify({ ...record(), commit: "a".repeat(40) }));
    expect(await status()).toEqual(plain);
    w.prod.data.set(KEY, text);
    await site().operator("POST", "fresh_drop", { slug: SLUG });
    expect(await status()).toEqual(plain);
  });
  it("the operator's ops need the token, their method and a slug", async () => {
    await shown();
    const s = site();
    expect((await s.operator("GET", `fresh?slug=${SLUG}`, undefined, "x")).status).toBe(401);
    expect((await s.operator("POST", "fresh_drop", { slug: SLUG }, "x")).status).toBe(401);
    expect((await s.get("/api/theme-route/fresh_drop")).status).toBe(404);
    expect((await s.operator("GET", "fresh")).status).toBe(400);
    for (const body of [{}, { slug: "A" }, { slug: SLUG, x: 1 }])
      expect((await s.operator("POST", "fresh_drop", body)).status).toBe(400);
    expect(await lookup()).not.toBeNull();
    const none = await s.operator("GET", "fresh?slug=unknown");
    expect(none.body).toMatchObject({ record: null, live: false, files_ok: null });
    const broken = site({ env: { PROD_RELEASES_BUCKET: { put: async () => null } } });
    expect(await broken.operator("POST", "fresh_drop", { slug: SLUG })).toMatchObject({
      status: 503,
      body: { error: "not_dropped" },
    });
  });
  it("the record is read strictly", async () => {
    await shown();
    const good = record();
    expect(parseFreshRecord(good, SLUG)).toEqual(good);
    expect(parseFreshRecord(good, "beta")).toBeNull();
    const file = good.files.lineage;
    for (const bad of [
      { ...good, extra: 1 },
      { ...good, commit: "main" },
      { ...good, expires_at: "soon" },
      { ...good, files: { lineage: file } },
      { ...good, files: { ...good.files, lineage: { ...file, sha256: "../x" } } },
      { ...good, files: { ...good.files, lineage: { ...file, size: 9 * 1024 * 1024 } } },
      { v: 1, slug: SLUG, dropped_at: 0 },
    ])
      expect(parseFreshRecord(bad, SLUG)).toBeNull();
  });
});
