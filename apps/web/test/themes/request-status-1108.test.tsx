// @vitest-environment jsdom
//
// #1108 (design 57 §19.9.9): what the request panel says when the Worker
// answers from the request's own record, and that a page without such answers
// is unchanged. The answers are the ones apps/api's
// test/routes/themes-status-ledger-1108.test.ts pins.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeRequestForm } from "../../components/themes/ThemeRequestForm";
import * as dataThemes from "../../lib/data-themes";
import {
  type GithubActionsRun,
  INTERNAL_TERMS_RE,
  NOT_PUBLIC_MESSAGE,
  POLL_INTERVAL_MS,
  POLL_TIMEOUT_MS,
  PROGRESS_ETA_TEXT,
  PROGRESS_SLOW_AFTER_MS,
  PROGRESS_SLOW_TEXT,
  PUBLISH_STOPPED_MESSAGE,
  REBUILDING_MESSAGE,
  SAME_THEME_MESSAGE,
  STOPPED_MESSAGE,
} from "../../lib/themes-request";

vi.mock("../../lib/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/config")>();
  return { ...actual, API_BASE: "https://api.example.test" };
});

const REQUEST_ID = "theme-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ROUND = POLL_INTERVAL_MS * 2;
const waiting = (stage: string | null, notice: string | null = null): GithubActionsRun => ({
  status: "in_progress",
  conclusion: null,
  stage,
  notice,
});
const FAILED: GithubActionsRun = {
  status: "completed",
  conclusion: "failure",
  stage: null,
  notice: null,
};
/** What today's route answers for a GitHub run: no `notice`. */
const plainRun = (over: GithubActionsRun): GithubActionsRun => ({
  html_url: "https://github.com/o/r/actions/runs/1",
  ...over,
});

let answer: GithubActionsRun | null = null;

beforeEach(() => {
  answer = null;
  vi.useFakeTimers();
  vi.spyOn(dataThemes, "fetchThemesManifest").mockResolvedValue({ status: "ok", data: [] });
  vi.spyOn(dataThemes, "fetchThemeRunStatus").mockImplementation(async () => answer);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

async function request(body: unknown, status = 200) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify(body), { status })),
  );
  const onReady = vi.fn();
  render(<ThemeRequestForm onReady={onReady} />);
  fireEvent.change(screen.getByLabelText(/テーマを依頼する/), { target: { value: "Theme A" } });
  fireEvent.click(screen.getByRole("button", { name: "依頼する" }));
  await pass(0);
  return onReady;
}

/** Submits, then lets the page read `first` as the status. */
async function follow(first: GithubActionsRun | null) {
  answer = first;
  const onReady = await request({
    ok: true,
    status: "queued",
    slug: "theme-a",
    request_id: REQUEST_ID,
    deduplicated: true,
  });
  await pass(ROUND + 50);
  return onReady;
}
async function next(run: GithubActionsRun | null) {
  answer = run;
  await pass(ROUND);
}
const step = () => document.querySelector("li.font-medium")?.getAttribute("data-step") ?? null;
const notice = () => screen.getByTestId("progress-notice");
const panelText = () => document.querySelector(".theme-progress")?.textContent ?? "";

describe("#1108: the wait of a request with its own record", () => {
  it("handed over: says so once, steps back to the generation, then only forward", async () => {
    await follow(waiting("publish"));
    expect(step()).toBe("publish");
    expect(notice().textContent).toBe("");
    const region = notice();

    await next(waiting("generate", "rebuilding"));
    expect(step()).toBe("generate");
    // The region was there before its text: a screen reader announces it.
    expect(notice()).toBe(region);
    expect(region.getAttribute("role")).toBe("status");
    expect(region.textContent).toBe(REBUILDING_MESSAGE);
    expect(region.className).not.toContain("sr-only");
    // The estimate is for one build only.
    expect(panelText()).not.toContain(PROGRESS_ETA_TEXT);
    expect(screen.getByTestId("progress-elapsed").textContent).not.toContain("・");

    await next(waiting("check", "rebuilding"));
    expect(step()).toBe("commit");
    await next(waiting("generate", "rebuilding"));
    expect(step()).toBe("commit");
    await pass(PROGRESS_SLOW_AFTER_MS);
    expect(screen.queryByText(PROGRESS_SLOW_TEXT)).toBeNull(); // one message, not two
    await next(waiting("publish"));
    expect(step()).toBe("publish");
    expect(notice().textContent).toBe("");
    expect(panelText()).toContain(PROGRESS_ETA_TEXT);
  });

  it("a plain failed run after that is the Worker's fallback and ends nothing", async () => {
    await follow(waiting("generate", "rebuilding"));
    await next(plainRun({ status: "completed", conclusion: "failure" }));
    await next(null);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(notice().textContent).toBe(REBUILDING_MESSAGE);
    await next(FAILED);
    expect(screen.getByRole("alert").textContent).toContain("時間をおいて再試行してください");
    expect(panelText()).toContain("生成に失敗しました");
    expect(screen.getByRole("button", { name: "再試行" })).toBeTruthy();
  });

  it.each([
    ["publish_stopped", "publish", PUBLISH_STOPPED_MESSAGE],
    ["stopped", "generate", STOPPED_MESSAGE],
  ])("%s: no bar, no estimate, no retry, not even after the time limit", async (kind, at, text) => {
    await follow(waiting(at, kind));
    expect(notice().textContent).toBe(text);
    expect(panelText()).toContain("「Theme A」の処理が止まっています");
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(panelText()).not.toContain(PROGRESS_ETA_TEXT);
    expect(screen.queryByRole("button", { name: "再試行" })).toBeNull();
    await pass(POLL_TIMEOUT_MS);
    expect(notice().textContent).toBe(text);
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "閉じて既存テーマを見る" }));
    expect(screen.getByRole("button", { name: "依頼する" })).toBeTruthy();
  });

  it("a stopped request that moves again shows the bar again and opens the theme", async () => {
    const onReady = await follow(waiting("publish", "publish_stopped"));
    await next(waiting("publish"));
    expect(screen.getByRole("progressbar")).toBeTruthy();
    vi.spyOn(dataThemes, "fetchThemesManifest").mockResolvedValue({
      status: "ok",
      data: [{ slug: "theme-a" }],
    });
    vi.spyOn(dataThemes, "pollThemeQualityOutcome").mockResolvedValue("ready");
    await pass(ROUND + 800);
    expect(onReady).toHaveBeenCalledWith("theme-a");
  });
});

describe("#1108: a request that ends without its own theme", () => {
  const end = (over: GithubActionsRun): GithubActionsRun => ({
    status: "completed",
    conclusion: "cancelled",
    stage: null,
    ...over,
  });

  it("another name of a published theme: a link to it, no retry", async () => {
    // `notice` alone ends the wait, whatever the conclusion for old pages is.
    await follow(end({ conclusion: "success", notice: "same_theme", theme: "vision-transformer" }));
    expect(screen.getByRole("alert").textContent).toContain(SAME_THEME_MESSAGE);
    expect(screen.getByRole("link", { name: "表示する →" }).getAttribute("href")).toMatch(
      /^\/themes\/?\?theme=vision-transformer$/,
    );
    expect(screen.queryByRole("button", { name: "再試行" })).toBeNull();
    const asked = vi.mocked(dataThemes.fetchThemeRunStatus).mock.calls.length;
    await pass(ROUND * 3);
    expect(vi.mocked(dataThemes.fetchThemeRunStatus).mock.calls.length).toBe(asked);
    fireEvent.click(screen.getByRole("button", { name: "閉じて既存テーマを見る" }));
    expect(screen.getByRole("button", { name: "依頼する" })).toBeTruthy();
  });

  it.each([undefined, "../evil", "https://evil.test"])(
    "without a usable slug (%s) there is no link",
    async (theme) => {
      await follow(end({ notice: "same_theme", theme }));
      expect(screen.queryByRole("link")).toBeNull();
      expect(screen.getByRole("alert").textContent).toContain("テーマ一覧から確認してください");
    },
  );

  it("not public: the neutral sentence and the contact, no reason and no retry", async () => {
    await follow(end({ notice: "not_public" }));
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain(NOT_PUBLIC_MESSAGE);
    expect(panelText()).not.toMatch(/取り下げ|削除|権利|理由/);
    expect(screen.getByRole("link", { name: "運営者への問い合わせ →" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "再試行" })).toBeNull();
  });

  it("refused at the reception: the same sentence and contact", async () => {
    await request({ ok: false, status: "invalid", message: NOT_PUBLIC_MESSAGE }, 400);
    const line = document.querySelector('p[data-kind="err"]');
    expect(line?.textContent).toBe(`${NOT_PUBLIC_MESSAGE} 運営者への問い合わせ →`);
  });

  it("another refusal reads as before", async () => {
    await request({ ok: false, status: "invalid", message: "だめです" }, 400);
    expect(document.querySelector('p[data-kind="err"]')?.textContent).toBe("❌ だめです");
  });
});

describe("#1108: today's answers", () => {
  it("a plain run is shown as before, and its failure ends the wait with the log link", async () => {
    await follow(plainRun({ status: "in_progress", stage: "check" }));
    expect(step()).toBe("commit");
    expect(notice().textContent).toBe("");
    expect(notice().className).toBe("sr-only");
    expect(panelText()).toContain(PROGRESS_ETA_TEXT);
    await next(plainRun({ status: "completed", conclusion: "failure" }));
    expect(screen.getByRole("alert").textContent).toContain("処理ログを開く →");
  });

  it("an unknown notice changes nothing but the stage", async () => {
    await follow(waiting("generate", "from_the_future"));
    expect(step()).toBe("generate");
    expect(notice().textContent).toBe("");
  });
});

it("#1108: the new sentences are plain, and name neither a route nor a reason", () => {
  expect(REBUILDING_MESSAGE).toBe(
    "作り直しています。通常より 10 分ほど長くかかります。このままお待ちください。",
  );
  expect(PUBLISH_STOPPED_MESSAGE).toBe(
    "家系図はできましたが、サイトに出す準備で止まっています。運営者が確認します。もう一度依頼する必要はありません。",
  );
  expect(SAME_THEME_MESSAGE).toBe("同じ内容のテーマが公開されています。");
  expect(NOT_PUBLIC_MESSAGE).toBe("このテーマは現在公開していません。");
  for (const text of [
    REBUILDING_MESSAGE,
    PUBLISH_STOPPED_MESSAGE,
    STOPPED_MESSAGE,
    SAME_THEME_MESSAGE,
    NOT_PUBLIC_MESSAGE,
  ]) {
    expect(text).not.toMatch(INTERNAL_TERMS_RE);
    expect(text).not.toMatch(/cloudflare|github|\u2014/i);
  }
});
