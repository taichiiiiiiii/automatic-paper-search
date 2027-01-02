// @vitest-environment jsdom
//
// #1163: the waiting page moves to the lineage as soon as the theme can be
// read from the Worker, and otherwise waits for the site exactly as before.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { ThemeRequestForm } from "../../components/themes/ThemeRequestForm";
import { ThemesClient } from "../../components/themes/ThemesClient";
import * as dataThemes from "../../lib/data-themes";
import * as themesFresh from "../../lib/themes-fresh";
import {
  FRESH_MAX_TRIES,
  type GithubActionsRun,
  POLL_INTERVAL_MS,
  POLL_TIMEOUT_MS,
} from "../../lib/themes-request";

const API = "https://api.example.test";
vi.mock("../../lib/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/config")>();
  return { ...actual, API_BASE: "https://api.example.test" };
});

vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams("") }));

const ROUND = POLL_INTERVAL_MS * 2;
const THEME = { entry: { slug: "theme-a" } } as unknown as themesFresh.FreshTheme;
const publishing = (over: GithubActionsRun = {}): GithubActionsRun => ({
  status: "in_progress",
  conclusion: null,
  stage: "publish",
  notice: null,
  ...over,
});

let answer: GithubActionsRun | null;
let load: MockInstance<typeof themesFresh.loadFreshTheme>;

beforeEach(() => {
  answer = publishing();
  vi.useFakeTimers();
  vi.spyOn(dataThemes, "fetchThemesManifest").mockResolvedValue({ status: "ok", data: [] });
  vi.spyOn(dataThemes, "fetchThemeRunStatus").mockImplementation(async () => answer);
  load = vi.spyOn(themesFresh, "loadFreshTheme").mockResolvedValue(null);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const step = () => document.querySelector("li.font-medium")?.getAttribute("data-step") ?? null;
const statusReads = () => vi.mocked(dataThemes.fetchThemeRunStatus).mock.calls.length;

async function start(freshOn?: boolean, page?: () => Promise<void>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            ok: true,
            status: "queued",
            slug: "theme-a",
            request_id: "theme-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          }),
        ),
    ),
  );
  const onReady = vi.fn();
  if (page) await page();
  else render(<ThemeRequestForm onReady={onReady} freshOn={freshOn} />);
  fireEvent.change(screen.getByLabelText(/テーマを依頼する/), { target: { value: "Theme A" } });
  fireEvent.click(screen.getByRole("button", { name: "依頼する" }));
  await pass(ROUND + 50);
  return onReady;
}

describe("#1163: the waiting page", () => {
  it.each([undefined, false])(
    "without the mark it never asks for the theme, and polls as often as before (switch %s)",
    async (freshOn) => {
      const onReady = await start(freshOn);
      await pass(ROUND * 6);
      expect(step()).toBe("publish");
      expect(load).not.toHaveBeenCalled();
      expect(statusReads()).toBe(7);
      expect(onReady).not.toHaveBeenCalled();
    },
  );

  it("with the mark it checks the theme, announces the last step and opens it once", async () => {
    const onReady = await start();
    expect(step()).toBe("publish");
    answer = publishing({ fresh: true });
    load.mockResolvedValue(THEME);
    await pass(POLL_INTERVAL_MS - 100); // the next status read is at 15 s
    expect(load).not.toHaveBeenCalled();
    await pass(100);
    expect(load).toHaveBeenCalledWith(API, "theme-a");
    expect(step()).toBe("ready");
    expect(screen.getByTestId("progress-step-status").textContent).toContain("公開（未監査）");
    expect((screen.getByRole("progressbar") as HTMLProgressElement).value).toBe(100);
    // Never backwards, whatever the next answer would say.
    answer = publishing({ stage: "generate" });
    await pass(800);
    expect(onReady.mock.calls).toEqual([["theme-a"]]);
    await pass(ROUND * 3);
    expect(step()).toBe("ready");
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it.each([1, "true", {}])("a mark that is not exactly true (%j) is ignored", async (fresh) => {
    answer = publishing({ fresh: fresh as unknown as boolean });
    await start();
    expect(load).not.toHaveBeenCalled();
  });

  it("when the check fails it tries a few times, then waits for the site", async () => {
    answer = publishing({ fresh: true });
    const onReady = await start();
    await pass(ROUND * (FRESH_MAX_TRIES + 3));
    expect(load).toHaveBeenCalledTimes(FRESH_MAX_TRIES);
    expect(step()).toBe("publish");
    expect(screen.queryByRole("alert")).toBeNull();
    vi.mocked(dataThemes.fetchThemesManifest).mockResolvedValue({
      status: "ok",
      data: [{ slug: "theme-a" }],
    });
    vi.spyOn(dataThemes, "pollThemeQualityOutcome").mockResolvedValue("ready");
    await pass(POLL_INTERVAL_MS + 800);
    expect(onReady.mock.calls).toEqual([["theme-a"]]);
  });

  it("the site's copy comes first when both are there", async () => {
    answer = publishing({ fresh: true });
    load.mockResolvedValue(THEME);
    vi.mocked(dataThemes.fetchThemesManifest).mockResolvedValue({
      status: "ok",
      data: [{ slug: "theme-a" }],
    });
    vi.spyOn(dataThemes, "pollThemeQualityOutcome").mockResolvedValue("ready");
    const onReady = await start();
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(load).not.toHaveBeenCalled();
  });

  it("the site lists it but its quality row is not there yet: keeps waiting", async () => {
    answer = publishing({ fresh: true });
    load.mockResolvedValue(THEME);
    vi.mocked(dataThemes.fetchThemesManifest).mockResolvedValue({
      status: "ok",
      data: [{ slug: "theme-a" }],
    });
    const quality = vi.spyOn(dataThemes, "pollThemeQualityOutcome").mockResolvedValue("pending");
    const onReady = await start(true);
    await pass(ROUND * 2);
    expect(load).not.toHaveBeenCalled();
    expect(onReady).not.toHaveBeenCalled();
    expect(step()).toBe("publish");
    quality.mockResolvedValue("ready");
    await pass(POLL_INTERVAL_MS + 800);
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  it("switch on: asks every round in the publish step, as before in the others", async () => {
    answer = publishing({ stage: "check" });
    await start(true);
    await pass(ROUND * 2); // 30 s: read at 5, 15 and 25 s
    expect(statusReads()).toBe(3);
    answer = publishing();
    await pass(ROUND * 2); // 50 s: at 35 (now publishing), 40, 45 and 50 s
    expect(statusReads()).toBe(7);
  });

  it("switch on: back to the old pace once it has given up on the Worker", async () => {
    answer = publishing({ fresh: true });
    await start(true);
    await pass(ROUND * 6); // 70 s: at 5, 10, 15 s, then 25, 35, 45, 55 and 65 s
    expect(load).toHaveBeenCalledTimes(FRESH_MAX_TRIES);
    expect(statusReads()).toBe(8);
  });

  it.each([
    [true, 2],
    [false, 1],
  ])("the page hands the switch it read with the form on (%s)", async (freshOn, reads) => {
    vi.spyOn(dataThemes, "fetchThemeQualityRollup").mockResolvedValue({});
    vi.spyOn(dataThemes, "fetchLineageQualityManifest").mockResolvedValue(null);
    const health = vi
      .spyOn(dataThemes, "fetchThemeApiState")
      .mockResolvedValue({ accepting: true, paused: false, freshOn });
    await start(undefined, async () => {
      render(<ThemesClient />);
      await pass(0);
      await act(async () => void (await vi.dynamicImportSettled()));
      await pass(0);
    });
    expect(statusReads()).toBe(reads);
    expect(health).toHaveBeenCalledTimes(1);
  });

  it("closing the panel during the check opens nothing", async () => {
    let finish: (theme: themesFresh.FreshTheme) => void = () => {};
    load.mockImplementation(
      () =>
        new Promise<themesFresh.FreshTheme>((resolve) => {
          finish = resolve;
        }),
    );
    answer = publishing({ fresh: true });
    const onReady = await start();
    expect(load).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "キャンセルして既存テーマを見る" }));
    finish(THEME);
    await pass(ROUND);
    expect(onReady).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "依頼する" })).toBeTruthy();
  });

  it("the time limit is unchanged", async () => {
    answer = publishing({ fresh: true });
    await start();
    await pass(POLL_TIMEOUT_MS);
    expect(screen.getByRole("alert").textContent).toContain("再試行");
  });
});
