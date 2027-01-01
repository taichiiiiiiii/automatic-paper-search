// #1163 (design 57 §19.10): a theme that is published but not on the site yet
// is shown from the Worker. The Worker is answered locally and the site's own
// files are served without that theme, so nothing leaves this machine.
import { ThemePage } from "./pages";
import { API_ORIGIN, expect, test } from "./support/fixtures";
import { answerJson, freshThemeOff, freshThemeOn } from "./support/fresh";
import { IS_REMOTE, publishedThemes, themeEdgeCount } from "./support/site";

test.skip(IS_REMOTE, "mocks the Worker and the site's data");

const themes = IS_REMOTE ? [] : publishedThemes();
/** The smallest unaudited theme stands in for the new one. */
const fresh = themes
  .filter((t) => t.tier === "unaudited")
  .sort((a, b) => themeEdgeCount(a.slug) - themeEdgeCount(b.slug))[0];

test("a theme the site does not have yet is shown, left and reopened", async ({ page }) => {
  test.skip(!fresh, "no unaudited theme is published");
  const asked = await freshThemeOn(page, fresh!.slug);
  const requested: string[] = [];
  page.on("request", (req) => requested.push(new URL(req.url()).pathname));
  const theme = new ThemePage(page);
  await theme.skipOnboarding();
  await theme.goto(fresh!.slug);
  await expect(theme.heading).toContainText(`${fresh!.theme} の系譜`);
  await expect(page).toHaveTitle(new RegExp(fresh!.theme));
  await expect(page.locator("[data-theme-fresh]")).toBeVisible();
  await expect(page.locator("[data-publication-notice]")).toContainText("未監査（自動生成）");
  await expect(theme.fallbackNotice).toHaveCount(0);
  await expect(theme.nodeCards.first()).toBeVisible();
  expect(asked).toHaveLength(5);
  // Nothing of this theme is asked from the site, where it is not there yet.
  expect(requested.filter((path) => path.startsWith(`/themes/${fresh!.slug}/`))).toEqual([]);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);

  const other = themes.find((t) => t.slug !== fresh!.slug);
  test.skip(!other, "only one theme is published");
  await theme.galleryLink(other!.theme).click();
  await expect(theme.heading).toContainText(`${other!.theme} の系譜`);
  await expect(page.locator("[data-theme-fresh]")).toHaveCount(0);
  await expect(theme.galleryLink(fresh!.theme)).toHaveCount(0);
  await page.goBack();
  await expect(theme.heading).toContainText(`${fresh!.theme} の系譜`);
  await expect(page.locator("[data-theme-fresh]")).toBeVisible();
});

test("with the Worker's switch off the pages are as before", async ({ page }) => {
  const asked = await freshThemeOff(page);
  const theme = new ThemePage(page);
  await theme.skipOnboarding();
  await theme.goto(themes[0]!.slug);
  await expect(theme.heading).toContainText(`${themes[0]!.theme} の系譜`);
  expect(asked).toEqual([]);
  await theme.goto("no-such-theme-e2e");
  await expect(theme.fallbackNotice).toContainText('"no-such-theme-e2e"');
  await expect(page.locator("[data-theme-fresh]")).toHaveCount(0);
  expect(asked).toEqual([`${API_ORIGIN}/api/themes/fresh?slug=no-such-theme-e2e`]);
});

test("the waiting page moves to the lineage before the site has it", async ({ page }) => {
  test.skip(!fresh, "no unaudited theme is published");
  await freshThemeOn(page, fresh!.slug);
  await page.route(`${API_ORIGIN}/api/health`, (route) =>
    answerJson(route, { accepting: true, theme_fresh: "on" }),
  );
  await page.route(`${API_ORIGIN}/api/themes`, (route) =>
    answerJson(route, {
      ok: true,
      status: "queued",
      slug: fresh!.slug,
      request_id: "theme-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    }),
  );
  await page.route(`${API_ORIGIN}/api/themes/status**`, (route) =>
    answerJson(route, {
      ok: true,
      status: "run",
      run: {
        status: "in_progress",
        conclusion: null,
        stage: "publish",
        notice: null,
        fresh: true,
      },
    }),
  );
  const theme = new ThemePage(page);
  await theme.skipOnboarding();
  await page.goto("/themes/");
  await theme.waitForTree();
  await theme.requestToggle.click();
  await theme.requestThemeInput.fill("Theme For The Waiting Page");
  await theme.requestPanel.getByRole("button", { name: "依頼する" }).click();
  await expect(page.getByRole("progressbar")).toBeVisible();
  await page.waitForURL(`**/themes/?theme=${fresh!.slug}`, { timeout: 30_000 });
  await theme.waitForTree();
  await expect(theme.heading).toContainText(`${fresh!.theme} の系譜`);
  await expect(page.locator("[data-theme-fresh]")).toBeVisible();
});
