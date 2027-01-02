import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { CatalogPage, LandingPage, PaperLinksPage, ThemePage } from "./pages";
import { API_ORIGIN, expect, PROD, test } from "./support/fixtures";
import { freshThemeOff, freshThemeOn } from "./support/fresh";
import { publishedThemes, themeHasCodeLinks, themeHasFeed } from "./support/site";

/**
 * axe-core audit of every page family. Any serious/critical violation of a
 * WCAG 2.x A/AA rule fails the test (no allow-list); minor/moderate ones
 * are only attached to the report.
 */
async function blockingViolations(page: Page, label: string): Promise<string[]> {
  // Let entrance animations (e.g. the catalog's staggered row fade-in)
  // finish: axe would otherwise measure contrast on half-transparent text.
  await page.waitForFunction(
    () =>
      document
        .getAnimations()
        .every(
          (a) => a.playState !== "running" || a.effect?.getComputedTiming().iterations === Infinity,
        ),
    undefined,
    { timeout: 10_000 },
  );
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  await test.info().attach(`axe-${label}.json`, {
    body: JSON.stringify(results.violations, null, 2),
    contentType: "application/json",
  });
  const out: string[] = [];
  for (const v of results.violations) {
    if (v.impact !== "serious" && v.impact !== "critical") continue;
    const sample = v.nodes
      .slice(0, 3)
      .map((n) => n.target.join(" "))
      .join(" | ");
    const why = (v.nodes[0]?.failureSummary ?? "").replace(/\s+/g, " ").slice(0, 300);
    out.push(`${v.impact} ${v.id}: ${v.help} (${v.nodes.length}x, e.g. ${sample}) -- ${why}`);
  }
  return out;
}

/** Page families also audited in the production smoke (@prod). */
const PROD_A11Y = new Set(["landing", "theme", "catalog-search"]);

const PAGES: Record<string, (page: Page) => Promise<void>> = {
  landing: async (page) => {
    const landing = new LandingPage(page);
    await landing.goto();
    await landing.revealThemeShelf();
    await expect(landing.themeLinks.first()).toBeVisible();
    // Also audit the open search listbox.
    await landing.searchBox.fill("diffusion");
    await expect(landing.searchResults.getByRole("option").first()).toBeVisible({
      timeout: 15_000,
    });
  },
  theme: async (page) => {
    const theme = new ThemePage(page);
    await theme.goto(publishedThemes()[0]!.slug);
    await expect(theme.nodeCards.first()).toBeVisible();
    // Open everything that is collapsed by default, and the evidence panel.
    // #463: the reading guide starts closed; the hint above the tree opens it.
    await theme.openGuideHint.click();
    await expect(theme.readingGuide).toHaveAttribute("open", "");
    const slug = publishedThemes()[0]!.slug;
    if (themeHasFeed(slug)) await theme.expand(theme.newPapersSection);
    if (themeHasCodeLinks(slug)) await theme.expand(theme.codeLinksSection);
    // The export dropdown overlaps the zoom buttons while open (#463 moved the
    // guide, which used to sit between them, under the tree); axe counts the
    // covered buttons as too small, so the menu is scanned open and then closed.
    await theme.openExportMenu();
    await expect(theme.exportButton("bibtex")).toBeVisible();
    await theme.exportMenu.locator("summary").click();
    await expect(theme.exportMenu).not.toHaveAttribute("open", "");
    await theme.edgeButtons.first().focus();
    await page.keyboard.press("Enter");
    await expect(theme.evidencePanel).toBeVisible();
  },
  // #521 U10: the request panel open, with the form rendered.
  "theme-request-panel": async (page) => {
    await page.route(`${API_ORIGIN}/api/health`, (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: { "access-control-allow-origin": "*" },
        body: JSON.stringify({ accepting: true, dispatch_mode: "dry-run" }),
      }),
    );
    const theme = new ThemePage(page);
    await theme.skipOnboarding();
    await theme.goto(publishedThemes()[0]!.slug);
    await theme.requestToggle.click();
    await expect(theme.requestThemeInput).toBeVisible();
  },
  // #1204: the same panel while requests are paused.
  "theme-request-paused": async (page) => {
    await page.route(`${API_ORIGIN}/api/health`, (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: { "access-control-allow-origin": "*" },
        body: JSON.stringify({ accepting: false, dispatch_mode: "dry-run" }),
      }),
    );
    const theme = new ThemePage(page);
    await theme.skipOnboarding();
    await theme.goto(publishedThemes()[0]!.slug);
    await theme.requestToggle.click();
    await expect(page.locator('[data-theme-request="paused"]')).toBeVisible();
  },
  "theme-timeline": async (page) => {
    const theme = new ThemePage(page);
    await theme.skipOnboarding();
    await theme.goto(publishedThemes()[0]!.slug, "view=timeline");
    await expect(theme.timeline).toBeVisible();
  },
  catalog: async (page) => {
    const catalog = new CatalogPage(page, "iclr-2025");
    await catalog.goto();
    await expect(catalog.results.first()).toBeVisible({ timeout: 20_000 });
    await catalog.conferenceSwitcher.locator("summary").click();
    await catalog.openDetailButton(0).click();
    await expect(catalog.selectedCard).toHaveCount(1);
  },
  "catalog-search": async (page) => {
    const catalog = new CatalogPage(page, "neurips-2025");
    await catalog.goto("q=diffusion");
    await expect(catalog.results.first()).toBeVisible({ timeout: 20_000 });
  },
  // #521 U3: the cross-search detail dialog with its embedded catalog
  // page (axe also audits the same-origin iframe).
  "search-detail": async (page) => {
    const landing = new LandingPage(page);
    await landing.gotoFullResults("diffusion");
    await landing.fullResultLinks.first().click();
    await expect(landing.detailDialog).toBeVisible();
    await expect(landing.detailFrame.locator("[data-paper-id]")).toHaveCount(1, {
      timeout: 20_000,
    });
  },
  "how-it-works": async (page) => {
    await page.goto("/how-it-works/");
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  },
  // #521 U17: the substitute-theme notice, then the request panel it opens.
  "theme-missing": async (page) => {
    await page.route(`${API_ORIGIN}/api/health`, (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: { "access-control-allow-origin": "*" },
        body: JSON.stringify({ accepting: true, dispatch_mode: "dry-run" }),
      }),
    );
    const theme = new ThemePage(page);
    await theme.skipOnboarding();
    await freshThemeOff(page);
    await theme.goto("no-such-theme-e2e");
    await expect(theme.fallbackNotice).toBeVisible();
    await theme.requestMissingThemeButton.click();
    await expect(theme.requestThemeInput).toBeVisible();
  },
  // #1163: a theme the site does not have yet, read from the Worker.
  "theme-fresh": async (page) => {
    await freshThemeOn(page, publishedThemes()[0]!.slug);
    const theme = new ThemePage(page);
    await theme.skipOnboarding();
    await theme.goto(publishedThemes()[0]!.slug);
    await expect(page.locator("[data-theme-fresh]")).toBeVisible();
  },
  "404": async (page) => {
    await page.goto("/no-such-page-e2e/");
    await expect(page.getByRole("heading", { level: 1 })).toContainText("404");
  },
  "paper-links": async (page) => {
    const links = new PaperLinksPage(page);
    await links.goto("neurips-2025");
    await expect(links.heading).toBeVisible();
  },
};

test.describe("accessibility (axe)", () => {
  test.use({
    allowedProblems:
      /^(http: 404 .*\/no-such-page-e2e\/$|console: Failed to load resource: .*404.*no-such-page-e2e)/,
  });
  for (const [label, open] of Object.entries(PAGES)) {
    test(
      `${label}: no serious/critical violations`,
      PROD_A11Y.has(label) ? PROD : {},
      async ({ page }) => {
        await open(page);
        const found = await blockingViolations(page, label);
        expect(found, `serious/critical axe violations on ${label}`).toEqual([]);
      },
    );
  }
});
