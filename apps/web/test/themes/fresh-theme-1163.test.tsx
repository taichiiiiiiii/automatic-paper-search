// @vitest-environment jsdom
//
// #1163 (design 57 §19.10): a theme that is published but not on the site yet
// is read from the theme-request Worker. The whole page runs against a stubbed
// `fetch`, so the requests, the gate and the words on screen are the real ones.
import { Buffer } from "node:buffer";
import { createHash, webcrypto } from "node:crypto";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemesClient } from "../../components/themes/ThemesClient";
import {
  FRESH_CONFIRM_MS,
  FRESH_FILES_TIMEOUT_MS,
  FRESH_LOOKUP_TIMEOUT_MS,
  FRESH_RETRY_MS,
  fetchFreshTheme,
  lookUpFreshTheme,
} from "../../lib/themes-fresh";
import { MAX_JSON_BYTES } from "../../lib/themes-quality";

const API = "https://api.example.test";
vi.mock("../../lib/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/config")>();
  return { ...actual, API_BASE: "https://api.example.test" };
});

let search = "";
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(search),
}));

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const AT = "2026-12-31T00:00:00Z";

function lineage(theme: string): Record<string, unknown> {
  return {
    schema_version: "lineage-artifact-v1",
    root: "a",
    nodes: [
      { id: "a", is_focus: true, seed_paper_id: "1".repeat(40), title: "Alpha", year: 2018 },
      { id: "b", is_focus: false, title: "Beta", year: 2020 },
    ],
    edges: [
      {
        src: "a",
        dst: "b",
        rel: "extends",
        relation: "extends",
        conf: 0.9,
        confidence: 0.9,
        rationale: "Beta extends Alpha",
        provenance: {
          producer: { name: "fixture", version: "1" },
          evidence: { source: "fixture", kind: "citation", sha256: "a".repeat(64) },
          classification: {
            method: "citation_heuristic",
            provider: null,
            model: null,
            prompt_version: null,
            schema_version: "fixture-v1",
          },
        },
      },
    ],
    clusters: [],
    meta: { kind: "theme", generator: "fixture", generated_at: AT, theme, keywords: [] },
  };
}

function qualityRow(slug: string, bytes: string, over: Record<string, unknown> = {}) {
  return {
    collection_id: `theme:${slug}`,
    kind: "theme",
    slug,
    label: slug,
    path: `themes/${slug}/lineage.json`,
    availability: "ready",
    audit_status: "unknown",
    publication_tier: "unaudited",
    freshness: "fresh",
    generated_at: AT,
    snapshot_date: null,
    node_count: 2,
    edge_count: 1,
    artifact_schema_version: "lineage-artifact-v1",
    input_sha256: sha(bytes),
    audit: {
      fixture_sha256: null,
      evaluated_at: AT,
      actor: "ci:audit-v1",
      checks: [
        { name: "artifact_contract_v1", status: "passed", observed: 0, expected: 0, evidence: [] },
        {
          name: "golden_fixture",
          status: "unknown",
          observed: null,
          expected: "matching frozen fixture",
          evidence: [],
        },
      ],
    },
    ...over,
  };
}
const BLOCKED = {
  audit_status: "failed",
  publication_tier: "blocked",
  audit: {
    fixture_sha256: null,
    evaluated_at: AT,
    actor: "ci:audit-v1",
    checks: [
      { name: "artifact_contract_v1", status: "failed", observed: 1, expected: 0, evidence: [] },
    ],
  },
};
const table = (rows: unknown[]) => ({
  schema_version: "lineage-quality-v1",
  as_of: AT,
  audit_version: "audit-v1",
  collections: rows,
});
const listed = (slug: string, theme: unknown, over: Record<string, unknown> = {}) => ({
  slug,
  theme,
  paper_count: 2,
  year_range: [2018, 2020],
  generated_at: AT,
  ...over,
});

const SLUG = "new-theme";
const GNN = JSON.stringify(lineage("Graph Neural Network"));
const NEW = JSON.stringify(lineage("New Theme"));

type Name = "manifest" | "rollup" | "quality" | "lineage";
interface World {
  /** Site path -> body. */
  site: Record<string, string>;
  /** What the Worker serves, and the hashes its lookup names. */
  files: Record<Name, string>;
  lookup: () => Response | Promise<Response>;
  file: (name: Name) => Response | Promise<Response>;
  /** The substitute theme's lineage waits for this. */
  substitute: Promise<void>;
}
let world: World;
let calls: string[];

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const NOT_THERE = { ok: true, fresh: null };
const found = (
  over: Record<string, unknown> = {},
): { ok: true; fresh: Record<string, unknown> } => ({
  ok: true,
  fresh: {
    slug: SLUG,
    commit: "c".repeat(40),
    expires_at: "2027-01-01T05:30:00.000Z",
    files: Object.fromEntries(
      Object.entries(world.files).map(([name, text]) => [
        name,
        { sha256: sha(text), size: text.length },
      ]),
    ),
    ...over,
  },
});

/** The commit also holds another theme the site does not have, and says that
 * side files exist. */
function freshFiles(over: { entry?: unknown; row?: Record<string, unknown>; lineage?: string }) {
  const text = over.lineage ?? NEW;
  return {
    manifest: JSON.stringify([
      listed("gnn", "Graph Neural Network"),
      over.entry ?? listed(SLUG, "New Theme", { has_new_papers: true, has_code_links: true }),
      listed("other-new", "Other New Theme"),
    ]),
    rollup: JSON.stringify({ themes: { [SLUG]: { edge_count: 1 }, gnn: { edge_count: 99 } } }),
    quality: JSON.stringify(
      table([
        qualityRow("gnn", GNN),
        qualityRow(SLUG, text, over.row),
        qualityRow("other-new", NEW),
      ]),
    ),
    lineage: text,
  };
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("pp.theme.onboarded", "1");
  // jsdom brings its own Uint8Array; the bytes of a (Node) Response are Node's.
  vi.stubGlobal("Uint8Array", Object.getPrototypeOf(Buffer));
  vi.stubGlobal("crypto", webcrypto);
  calls = [];
  world = {
    site: {
      "/themes/themes-manifest.json": JSON.stringify([listed("gnn", "Graph Neural Network")]),
      "/themes/_quality.json": JSON.stringify({ themes: {} }),
      "/lineage-quality-v1.json": JSON.stringify(table([qualityRow("gnn", GNN)])),
      "/themes/gnn/lineage.json": GNN,
    },
    files: freshFiles({}),
    lookup: () => json(found()),
    file: (name) => new Response(world.files[name], { status: 200 }),
    substitute: Promise.resolve(),
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      calls.push(url);
      if (!url.startsWith(API)) {
        if (url === "/themes/gnn/lineage.json") await world.substitute;
        const body = world.site[url];
        return body === undefined
          ? new Response("not found", { status: 404 })
          : new Response(body, { status: 200 });
      }
      // Simple GETs only: nothing that needs a preflight or sends a cookie.
      expect(init?.method ?? "GET").toBe("GET");
      expect(init?.headers).toBeUndefined();
      expect(init?.credentials).toBe("omit");
      expect(init?.cache).toBe("no-store");
      // #1204: the page also reads the accept switch for its button's label.
      if (url === HEALTH) return json({ accepting: false });
      const name = new URL(url).searchParams.get("name");
      return name === null ? world.lookup() : world.file(name as Name);
    }),
  );
  open(`theme=${SLUG}`);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function open(query: string) {
  search = query;
  window.history.replaceState(null, "", `/themes/${query ? `?${query}` : ""}`);
}
const HEALTH = `${API}/api/health`;
const asked = () => calls.filter((url) => url.startsWith(API) && url !== HEALTH);
const LOOKUP = `${API}/api/themes/fresh?slug=${SLUG}`;
const fileUrl = (name: Name) => `${API}/api/themes/fresh/file?slug=${SLUG}&name=${name}`;
const heading = () => screen.getByRole("heading", { level: 1 }).textContent;
const fallback = () => document.querySelector("[data-theme-fallback]");
const note = () => document.querySelector("[data-theme-fresh]");
const settle = (ms = 30) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

async function expectSubstitute() {
  await waitFor(() => expect(fallback()).not.toBeNull());
  expect(fallback()?.textContent).toContain(`"${SLUG}"`);
  expect(fallback()?.textContent).toContain("存在しません");
  expect(heading()).toContain("Graph Neural Network");
  expect(note()).toBeNull();
}
async function expectFresh() {
  await waitFor(() => expect(note()).not.toBeNull());
  expect(heading()).toContain("New Theme");
  expect(fallback()).toBeNull();
}

describe("#1163: nothing to show from the Worker = the page as before", () => {
  it("the switch is off: the same notice, after one request and no second", async () => {
    world.lookup = () => json(NOT_THERE);
    render(<ThemesClient />);
    await expectSubstitute();
    await settle(FRESH_RETRY_MS + 300);
    expect(asked()).toEqual([LOOKUP]);
    await expectSubstitute();
    // The status region is there for the swap, but says and shows nothing.
    const empty = [...document.querySelectorAll("header [role='status']")];
    expect(empty.map((el) => [el.textContent, el.className])).toEqual([["", "sr-only"]]);
  });

  it.each<[string, () => Response | Promise<Response>]>([
    ["an older Worker (404)", () => new Response("404 Not Found", { status: 404 })],
    ["a CORS refusal or no network", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["no answer at all", () => new Promise<Response>(() => {})],
    ["a page instead of JSON", () => new Response("<!doctype html>", { status: 200 })],
    ["an unknown shape", () => json({ ok: true })],
    ["another theme", () => json(found({ slug: "gnn" }))],
    ["a malformed hash", () => json(found({ files: { manifest: { sha256: "x", size: 1 } } }))],
  ])(
    "%s: the same notice at once, and one more try",
    { timeout: 15_000 },
    async (_name, answer) => {
      world.lookup = answer;
      render(<ThemesClient />);
      // waitFor gives up after 1 s, so "no answer" (limit 3 s) proves no delay.
      await expectSubstitute();
      await waitFor(() => expect(asked()).toHaveLength(2), { timeout: 6_000 });
      await settle(FRESH_RETRY_MS + 300);
      expect(asked()).toEqual([LOOKUP, LOOKUP]);
      await expectSubstitute();
    },
  );

  it("refuses an oversized file before asking for it", async () => {
    const answer = found();
    (answer.fresh.files as Record<string, { size: number }>).lineage!.size = MAX_JSON_BYTES + 1;
    world.lookup = () => json(answer);
    render(<ThemesClient />);
    await expectSubstitute();
    await waitFor(() => expect(asked()).toHaveLength(2), { timeout: 3_000 });
    await settle();
    expect(asked()).toEqual([LOOKUP, LOOKUP]);
  });
});

describe("#1163: the site's own data always wins, without asking for it", () => {
  it.each([
    ["a published theme", "theme=gnn"],
    ["no theme in the URL", ""],
    ["a malformed slug", "theme=../evil"],
  ])("%s", async (_name, query) => {
    open(query);
    render(<ThemesClient />);
    await screen.findByRole("heading", { level: 1 });
    await settle();
    expect(heading()).toContain("Graph Neural Network");
    expect(asked()).toEqual([]);
  });

  it("a theme the site lists or has blocked is never looked past", async () => {
    world.site["/lineage-quality-v1.json"] = JSON.stringify(
      table([qualityRow("gnn", GNN), qualityRow(SLUG, NEW, BLOCKED)]),
    );
    const view = render(<ThemesClient />);
    await waitFor(() => expect(fallback()?.textContent).toContain("合格しなかった"));
    view.unmount();
    world.site["/lineage-quality-v1.json"] = JSON.stringify(table([qualityRow("gnn", GNN)]));
    world.site["/themes/themes-manifest.json"] = JSON.stringify([
      listed("gnn", "Graph Neural Network"),
      listed(SLUG, "New Theme"),
    ]);
    render(<ThemesClient />);
    await expectSubstitute();
    await settle();
    expect(asked()).toEqual([]);
  });

  it("once the site has the theme, the site's copy is shown with no note", async () => {
    world.site["/themes/themes-manifest.json"] = world.files.manifest;
    world.site["/lineage-quality-v1.json"] = world.files.quality;
    world.site[`/themes/${SLUG}/lineage.json`] = NEW;
    world.site["/themes/other-new/lineage.json"] = NEW;
    render(<ThemesClient />);
    await screen.findByRole("heading", { level: 1 });
    expect(heading()).toContain("New Theme");
    expect(note()).toBeNull();
    expect(asked()).toEqual([]);
  });
});

describe("#1163: a theme the site does not have yet", () => {
  it("is shown as unaudited, from its own rows only, with one note", async () => {
    render(<ThemesClient />);
    await expectFresh();
    await settle();
    expect(asked()).toEqual([
      LOOKUP,
      fileUrl("manifest"),
      fileUrl("rollup"),
      fileUrl("quality"),
      fileUrl("lineage"),
    ]);
    expect(
      document.querySelector("[data-publication-notice] [data-publication-tier]")?.textContent,
    ).toBe("未監査（自動生成）");
    expect(note()?.getAttribute("role")).toBe("status");
    // The other new theme of that commit is not offered: its link would fail.
    const links = screen.getByRole("region", { name: "テーマ一覧" }).querySelectorAll("a");
    expect([...links].map((a) => a.getAttribute("title"))).toEqual([
      "New Theme",
      "Graph Neural Network",
    ]);
    // Side files are not on the site yet, whatever the row says.
    expect(calls.filter((url) => /new-papers|code-links|feed\.xml/.test(url))).toEqual([]);
    expect(calls).not.toContain(`/themes/${SLUG}/lineage.json`);
  });

  it.each<Name>(["manifest", "rollup", "quality", "lineage"])(
    "%s with other bytes than the lookup named: not shown",
    async (name) => {
      const answer = found();
      world.lookup = () => json(answer);
      world.files[name] += " ";
      render(<ThemesClient />);
      await expectSubstitute();
    },
  );

  it.each<[string, Parameters<typeof freshFiles>[0]]>([
    ["a lineage that is not the audited one", { row: { input_sha256: "d".repeat(64) } }],
    ["a blocked row", { row: BLOCKED }],
    ["a tier its checks do not support", { row: { publication_tier: "audited" } }],
    ["a quality table with an unknown key", { row: { extra: 1 } }],
    ["no manifest row", { entry: listed("something-else", "Something") }],
    ["a broken lineage", { lineage: JSON.stringify({ ...lineage("New Theme"), root: "b" }) }],
  ])("%s does not pass the gate", async (_name, over) => {
    world.files = freshFiles(over);
    render(<ThemesClient />);
    await expectSubstitute();
    expect(asked()).toHaveLength(5);
  });

  it("is withdrawn between the lookup and the files: not shown", async () => {
    world.file = () => json(NOT_THERE);
    render(<ThemesClient />);
    await expectSubstitute();
  });

  it("shows text as text and ignores a name that is not one", async () => {
    world.files = freshFiles({ entry: listed(SLUG, "<img src=x onerror=alert(1)>") });
    const view = render(<ThemesClient />);
    await waitFor(() => expect(note()).not.toBeNull());
    expect(heading()).toContain("<img src=x onerror=alert(1)>");
    expect(document.querySelector("img")).toBeNull();
    view.unmount();
    world.files = freshFiles({
      entry: listed(SLUG, { a: 1 }, { year_range: "x", paper_count: "<b>9</b>" }),
    });
    render(<ThemesClient />);
    await waitFor(() => expect(note()).not.toBeNull());
    expect(heading()).toContain(SLUG);
    expect(document.querySelector("[data-theme-stats]")?.textContent).toContain("0 論文");
  });
});

describe("#1163: timing and moving around", () => {
  function gate() {
    let release: () => void = () => {};
    const opened = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { opened, release: () => act(async () => release()) };
  }

  it("a slow lookup shows the notice first, then the theme", async () => {
    const slow = gate();
    world.lookup = () => slow.opened.then(() => json(found()));
    render(<ThemesClient />);
    await expectSubstitute();
    await slow.release();
    await expectFresh();
  });

  it("never says 'not there' while the theme's files are on the way", async () => {
    const slow = gate();
    const substitute = gate();
    world.substitute = substitute.opened;
    world.file = async (name) => {
      await slow.opened;
      return new Response(world.files[name], { status: 200 });
    };
    render(<ThemesClient />);
    await waitFor(() => expect(asked()).toHaveLength(5));
    await substitute.release();
    await settle(60);
    expect(calls).toContain("/themes/gnn/lineage.json");
    expect(fallback()).toBeNull();
    expect(screen.getByRole("status").textContent).toContain("描画中");
    await slow.release();
    await expectFresh();
  });

  it("a late answer does not pull the reader back; going back asks again", async () => {
    const slow = gate();
    world.lookup = () => slow.opened.then(() => json(found()));
    const view = render(<ThemesClient />);
    await expectSubstitute();
    open("theme=gnn");
    view.rerender(<ThemesClient />);
    await waitFor(() => expect(fallback()).toBeNull());
    await slow.release();
    await settle();
    expect(heading()).toContain("Graph Neural Network");
    expect(asked()).toEqual([LOOKUP]);
    open(`theme=${SLUG}`);
    view.rerender(<ThemesClient />);
    await expectFresh();
    // Leaving again: the list is the site's own once more.
    open("theme=gnn");
    view.rerender(<ThemesClient />);
    await waitFor(() => expect(heading()).toContain("Graph Neural Network"));
    expect(screen.queryByTitle("New Theme")).toBeNull();
  });

  it("one lost answer does not hide the theme", async () => {
    world.lookup = () => {
      world.lookup = () => json(found());
      return Promise.reject(new TypeError("Failed to fetch"));
    };
    render(<ThemesClient />);
    await expectSubstitute();
    await waitFor(() => expect(note()).not.toBeNull(), { timeout: 3_000 });
    await expectFresh();
    expect(asked().filter((url) => url === LOOKUP)).toHaveLength(2);
  });

  it("does not ask again for a reader who has left", async () => {
    world.lookup = () => Promise.reject(new TypeError("Failed to fetch"));
    const view = render(<ThemesClient />);
    await expectSubstitute();
    open("theme=gnn");
    view.rerender(<ThemesClient />);
    await settle(FRESH_RETRY_MS + 300);
    expect(asked()).toEqual([LOOKUP]);
  });

  it("leaving while the files load: they do not pull the reader back", async () => {
    const slow = gate();
    world.file = async (name) => {
      await slow.opened;
      return new Response(world.files[name], { status: 200 });
    };
    const view = render(<ThemesClient />);
    await waitFor(() => expect(asked()).toHaveLength(5));
    open("theme=gnn");
    view.rerender(<ThemesClient />);
    await screen.findByRole("heading", { level: 1 });
    await slow.release();
    await settle(100);
    expect(heading()).toContain("Graph Neural Network");
    expect(note()).toBeNull();
    expect(screen.queryByTitle("New Theme")).toBeNull();
  });

  /** The reader comes back to the tab `later` ms after the theme was shown. */
  async function comeBack(later = 61_000) {
    const now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now + later);
    calls = [];
    await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
    await settle(60);
  }
  const LIST = "/themes/themes-manifest.json";
  const lost = () => Promise.reject(new TypeError("Failed to fetch"));

  it("coming back: taken away only after a second 'not there'", { timeout: 15_000 }, async () => {
    render(<ThemesClient />);
    await expectFresh();
    world.lookup = () => json(NOT_THERE);
    await comeBack();
    expect(calls).toEqual([LIST, LOOKUP]);
    await expectFresh();
    await settle(FRESH_CONFIRM_MS + 100);
    await expectSubstitute();
  });

  it.each<[string, () => Response | Promise<Response>]>([
    ["there again", () => json(found())],
    ["no answer", lost],
  ])("coming back: one 'not there', then %s: it stays", { timeout: 15_000 }, async (_n, second) => {
    render(<ThemesClient />);
    await expectFresh();
    world.lookup = () => {
      world.lookup = second;
      return json(NOT_THERE);
    };
    await comeBack();
    await settle(FRESH_CONFIRM_MS + 100);
    expect(calls).toEqual([LIST, LOOKUP, LOOKUP]);
    await expectFresh();
  });

  it.each<[string, number, () => void, string[]]>([
    ["a moment ago", 30_000, () => {}, []],
    [
      "no answer",
      61_000,
      () => {
        world.lookup = lost;
      },
      [LIST, LOOKUP],
    ],
    [
      "the site's list cannot be read",
      61_000,
      () => {
        delete world.site[LIST];
      },
      [LIST],
    ],
  ])("coming back, %s: it stays", async (_name, later, change, expected) => {
    render(<ThemesClient />);
    await expectFresh();
    world.lookup = () => json(NOT_THERE);
    change();
    await comeBack(later);
    expect(calls).toEqual(expected);
    await expectFresh();
  });

  it("coming back: a lost answer is not the first 'not there'", { timeout: 15_000 }, async () => {
    render(<ThemesClient />);
    await expectFresh();
    world.lookup = () => {
      world.lookup = () => json(NOT_THERE);
      return lost();
    };
    await comeBack();
    await settle(FRESH_CONFIRM_MS + 100);
    expect(calls).toEqual([LIST, LOOKUP]);
    await expectFresh();
  });

  it("coming back when the site has it: only the note goes, and nobody is asked again", async () => {
    render(<ThemesClient />);
    await expectFresh();
    const tree = document.querySelector("svg[data-zoom]");
    expect(tree).not.toBeNull();
    world.site[LIST] = world.files.manifest;
    await comeBack();
    expect(calls).toEqual([LIST]);
    expect(note()).toBeNull();
    expect(heading()).toContain("New Theme");
    expect(document.querySelector("svg[data-zoom]")).toBe(tree);
    await comeBack(200_000);
    expect(calls).toEqual([]);
  });

  it("the note fills a status region that was already in the page", async () => {
    const slow = gate();
    world.lookup = () => slow.opened.then(() => json(found()));
    render(<ThemesClient />);
    await expectSubstitute();
    const region = document.querySelector("header [role='status']");
    await slow.release();
    await expectFresh();
    expect(note()).toBe(region);
  });
});

describe("#1163: the limits of the two reads", () => {
  it("gives up and aborts", async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init: RequestInit) => {
        signals.push(init.signal as AbortSignal);
        return new Promise<Response>(() => {});
      }),
    );
    const done = vi.fn();
    void lookUpFreshTheme(API, SLUG).then(done);
    await vi.advanceTimersByTimeAsync(FRESH_LOOKUP_TIMEOUT_MS - 1);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveBeenCalledWith({ kind: "unknown" });
    const hash = "a".repeat(64);
    const files = { manifest: hash, rollup: hash, quality: hash, lineage: hash };
    const loaded = vi.fn();
    void fetchFreshTheme(API, SLUG, files).then(loaded);
    await vi.advanceTimersByTimeAsync(FRESH_FILES_TIMEOUT_MS);
    expect(loaded).toHaveBeenCalledWith(null);
    expect(signals).toHaveLength(5);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });

  it("asks nothing without a Worker or a usable slug", async () => {
    for (const [base, slug] of [
      [null, SLUG],
      [API, "a b"],
      [API, "a".repeat(65)],
    ] as const) {
      expect(await lookUpFreshTheme(base, slug)).toEqual({ kind: "unknown" });
    }
    expect(calls).toEqual([]);
  });
});
