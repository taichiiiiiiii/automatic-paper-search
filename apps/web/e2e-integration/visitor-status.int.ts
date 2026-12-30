/**
 * #1108 (design 57 §19.9.9): the built page -> the real Worker -> the ledger on
 * workerd's own storage. A visitor asks for a theme whose request is already in
 * the ledger, and reads its state in the page, also at phone width.
 *
 * The file name keeps it after route-ledger.int.ts, which lists every row.
 */

import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { themeSlug } from "@paperpilot/core/slug";
import type { Page } from "@playwright/test";
import { expect, test } from "../e2e/support/fixtures";
import { publishedThemes } from "../e2e/support/site";
import { mockGithub, resetWorld, routeOp, uniqueTheme } from "./support/harness";

// The mock GitHub has no run list: the plain lookup of the last test is a 503.
test.use({ allowedProblems: /console: Failed to load resource.*(status of|workers\.dev)/ });

test.beforeEach(async () => {
  await resetWorld();
});

type Step = [string, Record<string, unknown>];

async function ledgerRow(steps: Step[]) {
  const theme = uniqueTheme("Status Probe");
  const request_id = `theme-${randomUUID()}`;
  const setting = { v: 1, mode: "cloudflare" };
  for (const [op, body] of [
    ["take", { slug: themeSlug(theme), theme, setting }] as Step,
    ...steps,
  ]) {
    const answer = await routeOp(op, { request_id, epoch: 1, ...body });
    expect(answer.body, op).toMatchObject({ ok: true });
  }
  return { theme, request_id };
}

async function ask(page: Page, theme: string) {
  await page.goto("/themes/");
  await page.getByRole("button", { name: "＋ 新しいテーマを依頼" }).click();
  await page.getByRole("textbox", { name: /テーマを依頼する/ }).fill(theme);
  await page.getByRole("button", { name: "依頼する" }).click();
}

/** Fits a phone, and axe finds nothing serious in the panel. */
async function checkPanel(page: Page) {
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    const overflow = await page
      .locator(".theme-progress")
      .evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(overflow, `${width}px`).toBeLessThanOrEqual(0);
  }
  const { violations } = await new AxeBuilder({ page })
    .include(".theme-progress")
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(violations.filter((v) => v.impact === "serious" || v.impact === "critical")).toEqual([]);
}

test("another name of a published theme: the page points to it", async ({ page }) => {
  const published = publishedThemes()[0];
  test.skip(!published, "no published theme in this build");
  const { theme } = await ledgerRow([
    ["move", { from: "accepted", to: "alias", alias_of: published!.slug }],
  ]);
  await ask(page, theme);
  const alert = page.locator(".theme-progress").getByRole("alert");
  await expect(alert).toContainText("同じ内容のテーマが公開されています。", { timeout: 20_000 });
  await checkPanel(page);
  await alert.getByRole("link", { name: "表示する →" }).click();
  await expect(page).toHaveURL(new RegExp(`theme=${published!.slug}`));
  expect((await mockGithub.calls()).dispatches).toEqual([]);
});

test("a theme that is not public: the neutral sentence and the contact", async ({ page }) => {
  const { theme } = await ledgerRow([["move", { from: "accepted", to: "suppressed" }]]);
  await ask(page, theme);
  const alert = page.locator(".theme-progress").getByRole("alert");
  await expect(alert).toContainText("このテーマは現在公開していません。", { timeout: 20_000 });
  await expect(alert.getByRole("link", { name: "運営者への問い合わせ →" })).toBeVisible();
  await checkPanel(page);
});

test("handed over: the page says that the theme is being made again", async ({ page }) => {
  const { theme } = await ledgerRow([
    // Something was being built: only then is it built "again".
    ["move", { from: "accepted", to: "building", t: "a".repeat(40), tree: "b".repeat(40) }],
    ["move", { from: "building", to: "github:pending", reason: "code_drift" }],
  ]);
  await ask(page, theme);
  await expect(page.getByText("作り直しています。通常より 10 分ほど長くかかります。")).toBeVisible({
    timeout: 20_000,
  });
  await expect(page.locator('li[data-step="generate"]')).toHaveClass(/font-medium/);
  await expect(page.locator(".theme-progress")).not.toContainText("目安");
  await checkPanel(page);
});

test("stopped before publication: no bar and no retry", async ({ page }) => {
  const { theme, request_id } = await ledgerRow([
    ["move", { from: "accepted", to: "committed", by: "other" }],
    ["stuck", { state: "committed", reason: "not_visible" }],
  ]);
  try {
    await ask(page, theme);
    await expect(
      page.getByText("家系図はできましたが、サイトに出す準備で止まっています。"),
    ).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole("progressbar")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "再試行" })).toHaveCount(0);
    await checkPanel(page);
  } finally {
    // The next row needs the free slot and a closed breaker.
    await routeOp("close_row", {
      request_id,
      epoch: 1,
      state: "committed",
      reason: "integration",
    });
    const { seq } = (await routeOp("state")).body.breaker as { seq: number };
    await routeOp("breaker_close", { seq, reason: "integration" });
  }
});

test("a request of today: no new wording in the page", async ({ page }) => {
  const theme = uniqueTheme("Status Probe");
  await ask(page, theme);
  const answered = await page.waitForResponse((r) => r.url().includes("/api/themes/status"), {
    timeout: 20_000,
  });
  expect(answered.status()).toBe(503);
  await expect(page.getByText(`「${theme}」を生成中…`)).toBeVisible();
  await expect(page.getByTestId("progress-notice")).toHaveText("");
  expect((await mockGithub.calls()).dispatches).toHaveLength(1);
});
