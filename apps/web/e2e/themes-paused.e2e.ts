/**
 * #1204: the themes page while the Worker accepts no requests. The button and
 * the panel do not invite one, nothing moves when the Worker's answer comes,
 * and the panel works with the keyboard, at 360 and 1280 px.
 */
import type { Page } from "@playwright/test";
import { PAUSED_MESSAGE_JA, REQUEST_STATE_UNKNOWN_JA } from "../lib/themes-paused";
import { ThemePage } from "./pages";
import { API_ORIGIN, expect, test } from "./support/fixtures";
import { freshThemeOff } from "./support/fresh";
import { IS_REMOTE, publishedThemes } from "./support/site";

const INFO = "新しいテーマの受付について";

/** Answers /api/health only once `release` is called. */
async function heldHealth(page: Page, accepting: boolean): Promise<() => void> {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`${API_ORIGIN}/api/health`, async (route) => {
    await held;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "access-control-allow-origin": "*" },
      body: JSON.stringify({ accepting, dispatch_mode: "live" }),
    });
  });
  return () => release();
}

for (const width of [360, 1280]) {
  test.describe(`${width} px`, () => {
    test.skip(IS_REMOTE, "mocks the Worker's /api/health");
    test.use({ viewport: { width, height: 800 } });

    for (const accepting of [false, true]) {
      test(`the answer (accepting: ${accepting}) moves nothing`, async ({ page }) => {
        const release = await heldHealth(page, accepting);
        const theme = new ThemePage(page);
        await theme.skipOnboarding();
        await theme.goto(publishedThemes()[0]!.slug);
        await expect(page.getByRole("button", { name: INFO })).toBeVisible();
        const boxes = async () => [
          await theme.requestToggle.boundingBox(),
          await theme.heading.boundingBox(),
        ];
        const before = await boxes();
        const answer = page.waitForResponse(`${API_ORIGIN}/api/health`);
        release();
        await answer;
        await expect(
          page.getByRole("button", { name: accepting ? "＋ 新しいテーマを依頼" : INFO }),
        ).toBeVisible();
        expect(await boxes()).toEqual(before);
      });
    }

    test("paused: the panel by keyboard, and no sideways scrolling", async ({ page }) => {
      (await heldHealth(page, false))();
      const theme = new ThemePage(page);
      await theme.skipOnboarding();
      await theme.goto(publishedThemes()[0]!.slug);
      await theme.requestToggle.focus();
      await page.keyboard.press("Enter");
      await expect(theme.requestPanel).toBeFocused();
      await expect(theme.requestPanel).toHaveText(PAUSED_MESSAGE_JA);
      await expect(theme.requestPanel).toHaveAccessibleName(INFO);
      await expect(theme.requestThemeInput).toHaveCount(0);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);
      await page.keyboard.press("Escape");
      await expect(theme.requestPanel).toHaveCount(0);
      await expect(theme.requestToggle).toBeFocused();
    });

    test("paused: a link to a missing theme offers no request", async ({ page }) => {
      (await heldHealth(page, false))();
      await freshThemeOff(page);
      const theme = new ThemePage(page);
      await theme.skipOnboarding();
      await theme.goto("no-such-theme-e2e");
      await expect(theme.fallbackNotice).toContainText('"no-such-theme-e2e"');
      await expect(theme.requestMissingThemeButton).toHaveCount(0);
      await expect(theme.fallbackNotice.getByRole("link")).toHaveCount(0);
    });
  });
}

test.describe("no answer from the Worker", () => {
  test.skip(IS_REMOTE, "mocks the Worker's /api/health");
  test.use({ allowedProblems: /console: .*(Failed to load resource|CORS|blocked)/ });

  test("the text claims nothing", async ({ page }) => {
    await page.route(`${API_ORIGIN}/api/health`, (route) => route.abort());
    const theme = new ThemePage(page);
    await theme.skipOnboarding();
    await theme.goto(publishedThemes()[0]!.slug);
    await theme.requestToggle.click();
    await expect(theme.requestPanel).toHaveText(REQUEST_STATE_UNKNOWN_JA);
  });
});
