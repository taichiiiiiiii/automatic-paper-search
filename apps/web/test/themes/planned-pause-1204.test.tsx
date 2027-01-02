// @vitest-environment jsdom
//
// #1204: while the Worker accepts no requests, the themes page must not invite
// one, and it says why only when the Worker itself said "not accepting".
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeRequestForm } from "../../components/themes/ThemeRequestForm";
import { ThemesClient } from "../../components/themes/ThemesClient";
import * as dataThemes from "../../lib/data-themes";
import { ARTIFACT_VERSION, QUALITY_VERSION, type QualityRow } from "../../lib/lineage/core";

vi.mock("../../lib/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/config")>();
  return { ...actual, API_BASE: "https://api.example.test" };
});
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams("theme=gnn") }));

const INFO = "新しいテーマの受付について";
const INVITE = "＋ 新しいテーマを依頼";
const PAUSED =
  "新しいテーマの受付は、いま止めています。自分だけの家系図を作れるアカウント機能を準備しています。公開中のテーマは、これまでどおり見られます。";
type Api = dataThemes.ThemeApiState;
const OPEN: Api = { accepting: true, paused: false, freshOn: false };
const STOPPED: Api = { accepting: false, paused: true, freshOn: false };
const UNKNOWN: Api = { accepting: false, paused: false, freshOn: false };

const ROW = {
  collection_id: "theme:gnn",
  kind: "theme",
  slug: "gnn",
  label: "Graph Neural Network",
  path: "themes/gnn/lineage.json",
  availability: "ready",
  audit_status: "passed",
  freshness: "fresh",
  generated_at: "2026-08-30T00:00:00Z",
  snapshot_date: null,
  node_count: 2,
  edge_count: 1,
  artifact_schema_version: "lineage-artifact-v1",
  input_sha256: "b".repeat(64),
  audit: {
    fixture_sha256: "9".repeat(64),
    evaluated_at: "2026-08-30T00:00:00Z",
    actor: "ci:audit-v1",
    checks: [
      { name: "artifact_contract_v1", status: "passed", observed: 0, expected: 0, evidence: [] },
      {
        name: "golden_fixture",
        status: "passed",
        observed: "fixture-sha",
        expected: "matching frozen fixture",
        evidence: [],
      },
    ],
  },
} as QualityRow;

function mockPage(rows: QualityRow[] = [ROW]) {
  vi.spyOn(dataThemes, "fetchThemesManifest").mockResolvedValue({
    status: "ok",
    data: [
      { slug: "gnn", theme: "Graph Neural Network", paper_count: 2, year_range: [2018, 2020] },
    ],
  });
  vi.spyOn(dataThemes, "fetchThemeQualityRollup").mockResolvedValue({});
  vi.spyOn(dataThemes, "fetchLineageQualityManifest").mockResolvedValue({
    schema_version: QUALITY_VERSION,
    as_of: "2026-08-30T00:00:00Z",
    audit_version: "audit-v1",
    collections: rows,
  });
  vi.spyOn(dataThemes, "fetchThemeArtifact").mockResolvedValue({
    schema_version: ARTIFACT_VERSION,
    root: null,
    nodes: [
      { id: "a", is_focus: true, title: "Alpha", year: 2018 },
      { id: "b", is_focus: false, title: "Beta", year: 2020 },
    ],
    edges: [],
    clusters: [],
    meta: { generated_at: "2026-10-11T00:00:00Z" },
  });
}
const mockApi = (answer: Api) =>
  vi.spyOn(dataThemes, "fetchThemeApiState").mockResolvedValue(answer);

async function flush() {
  await act(async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
  });
}
async function show() {
  render(<ThemesClient />);
  await screen.findByRole("heading", { level: 1 });
  await flush();
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("pp.theme.onboarded", "1");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("#1204: the themes page while requests are paused", () => {
  it("names the button and the panel without an invitation, and says why", async () => {
    mockPage();
    mockApi(STOPPED);
    await show();
    expect(screen.queryByRole("button", { name: INVITE })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: INFO }));
    const panel = screen.getByRole("region", { name: INFO });
    expect(document.activeElement).toBe(panel);
    // The whole text: nothing about publishing a requested theme, no form.
    expect(panel.textContent).toBe(PAUSED);
    expect(within(panel).getByRole("status").textContent).toBe(PAUSED);
    await flush();
    expect(panel.textContent).toBe(PAUSED);
  });

  it("does not invite before the answer either, and keeps the button's size label", async () => {
    mockPage();
    vi.spyOn(dataThemes, "fetchThemeApiState").mockReturnValue(new Promise<Api>(() => {}));
    await show();
    const button = screen.getByRole("button", { name: INFO });
    expect(button.querySelector(".invisible")?.textContent).toBe(INFO);
    fireEvent.click(button);
    const panel = screen.getByRole("region", { name: INFO });
    expect(panel.textContent).toContain("確かめています");
    expect(panel.textContent).not.toContain("アカウント");
  });

  it("without an answer the text is neutral, and opening the panel asks again", async () => {
    mockPage();
    const api = mockApi(UNKNOWN);
    await show();
    expect(api).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: INFO }));
    const panel = screen.getByRole("region", { name: INFO });
    expect(panel.textContent).toContain("確かめられませんでした");
    expect(panel.textContent).not.toMatch(/アカウント|止めています|公開されます/);
    await flush();
    expect(api).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "✕ 閉じる" }));
    await flush();
    expect(api).toHaveBeenCalledTimes(2);
    api.mockResolvedValue(OPEN);
    fireEvent.click(screen.getByRole("button", { name: INFO }));
    expect(await screen.findByLabelText(/テーマを依頼する/)).toBeTruthy();
  });

  it("a later read without an answer keeps what the Worker said", async () => {
    mockPage();
    const api = mockApi(STOPPED);
    await show();
    api.mockResolvedValue(UNKNOWN);
    fireEvent.click(screen.getByRole("button", { name: INFO }));
    await flush();
    expect(api).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("region", { name: INFO }).textContent).toBe(PAUSED);
  });

  it("open: the invitation, the publishing sentence and the form, asked once", async () => {
    mockPage();
    const api = mockApi(OPEN);
    await show();
    fireEvent.click(screen.getByRole("button", { name: INVITE }));
    const panel = screen.getByRole("region", { name: "新しいテーマの依頼" });
    expect(panel.textContent).toContain("まず未監査として公開されます");
    expect(await within(panel).findByRole("textbox")).toBeTruthy();
    expect(api).toHaveBeenCalledTimes(1);
  });

  it("no published theme at all: the same text instead of the form", async () => {
    mockPage([]);
    mockApi(STOPPED);
    render(<ThemesClient />);
    expect(await screen.findByText(PAUSED)).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
  });
});

it("#1204: paused between opening and sending: the same text, and no public Issue link", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () => new Response(JSON.stringify({ ok: false, status: "paused" }), { status: 503 }),
    ),
  );
  render(<ThemeRequestForm onReady={() => {}} />);
  fireEvent.change(screen.getByLabelText(/テーマを依頼する/), { target: { value: "Theme A" } });
  fireEvent.click(screen.getByRole("button", { name: "依頼する" }));
  const error = await screen.findByText(PAUSED);
  expect(within(error).queryByRole("link")).toBeNull();
});
