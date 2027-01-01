import { readFile } from "node:fs/promises";
import type { Download, Page } from "@playwright/test";
import { FIT_ZOOM_FLOOR_NARROW, FIT_ZOOM_FLOOR_WIDE } from "../lib/themes-tree";
import { ThemePage } from "./pages";
import { prepareClipboard, readClipboard } from "./support/clipboard";
import { API_ORIGIN, expect, PROD, test } from "./support/fixtures";
import { freshThemeOff } from "./support/fresh";
import {
  IS_REMOTE,
  interactionThemes,
  publishedThemes,
  themeHasCodeLinks,
  themeHasFeed,
} from "./support/site";

const ISSUES_NEW = "https://github.com/taichiiiiiiii/automatic-paper-search/issues/new";

async function downloadBytes(
  page: Page,
  click: () => Promise<void>,
): Promise<{
  name: string;
  bytes: Buffer;
}> {
  const [download] = await Promise.all([page.waitForEvent("download"), click()]);
  return { name: (download as Download).suggestedFilename(), bytes: await readDownload(download) };
}

async function readDownload(download: Download): Promise<Buffer> {
  const path = await download.path();
  return readFile(path);
}

const themes = publishedThemes();
// #466: the interaction suite runs on a sample (see interactionThemes); the
// render smoke below still covers every published theme.
const interactive = new Set(interactionThemes(themes).map((t) => t.slug));

/** Production smoke covers one theme (the first published) end to end. */
const prodTag = (slug: string) => (slug === themes[0]?.slug ? PROD : {});

test("at least one theme is published", PROD, () => {
  expect(themes.length).toBeGreaterThan(0);
});

test("/themes/ without a theme shows the gallery and a default tree", PROD, async ({ page }) => {
  const theme = new ThemePage(page);
  await theme.skipOnboarding();
  await page.goto("/themes/");
  await theme.waitForTree();
  await expect(theme.gallery.getByRole("link")).toHaveCount(themes.length);
});

// #521 U9: on a desktop a large theme (NeRF: 1868px of tree in a 1208px
// box at 1280px) starts fitted to the width from its first paint: the svg
// is never at 100% on the way, nothing shifts, and the tree is not cut off.
test("a wide theme starts fitted to the width on a desktop (#521 U9)", async ({ page }) => {
  const slug = "neural-radiance-fields";
  test.skip(!themes.some((t) => t.slug === slug), `${slug} is not published`);
  test.skip((page.viewportSize()?.width ?? 0) < 640, "desktop widths only");
  await page.addInitScript(() => {
    const w = window as unknown as { __zooms: string[]; __cls: number };
    w.__zooms = [];
    w.__cls = 0;
    new MutationObserver((records) => {
      for (const r of records) {
        if (r.type === "attributes" && r.oldValue !== null) w.__zooms.push(r.oldValue);
        for (const n of Array.from(r.addedNodes)) {
          if (!(n instanceof Element)) continue;
          for (const svg of [n, ...Array.from(n.querySelectorAll("svg[data-zoom]"))]) {
            const z = svg.getAttribute("data-zoom");
            if (z !== null) w.__zooms.push(z);
          }
        }
      }
    }).observe(document, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["data-zoom"],
      attributeOldValue: true,
    });
    // Layout-shift entries exist in Chromium only.
    if (!PerformanceObserver.supportedEntryTypes?.includes("layout-shift")) return;
    new PerformanceObserver((list) => {
      for (const e of list.getEntries() as unknown as Array<{
        value: number;
        hadRecentInput: boolean;
      }>) {
        if (!e.hadRecentInput) w.__cls += e.value;
      }
    }).observe({ type: "layout-shift", buffered: true });
  });
  const theme = new ThemePage(page);
  await theme.skipOnboarding();
  await theme.goto(slug);
  await theme.waitForTree();
  const fit = await theme.tree.evaluate((svg) => {
    const box = svg.parentElement as HTMLElement;
    return { svgW: svg.getBoundingClientRect().width, boxW: box.clientWidth };
  });
  expect(fit.svgW).toBeLessThanOrEqual(fit.boxW + 1);
  const z = await theme.zoom();
  expect(z).toBeLessThan(1);
  expect(z).toBeGreaterThanOrEqual(FIT_ZOOM_FLOOR_WIDE);
  const seen = await page.evaluate(() => (window as unknown as { __zooms: string[] }).__zooms);
  expect(seen.length).toBeGreaterThan(0);
  expect(seen.map(Number).filter((v) => v >= 1)).toEqual([]);
  const cls = await page.evaluate(() => (window as unknown as { __cls: number }).__cls);
  expect(cls).toBeLessThan(0.1);
});

// #521 U10: opening the request panel moves focus into it (not <body>,
// which is where WebKit left it), Tab reaches the form, and closing with the
// toggle or Esc returns focus to the toggle. /api/health is answered locally
// so the form renders without calling the real Worker.
test("request panel: focus moves in on open and back to the toggle on close", async ({ page }) => {
  test.skip(IS_REMOTE, "mocks the Worker's /api/health");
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
  await theme.goto(themes[0]!.slug);
  const toggle = theme.requestToggle;
  await toggle.click();
  await expect(theme.requestPanel).toBeFocused();
  await expect(theme.requestThemeInput).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(theme.requestThemeInput).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(theme.requestPanel).toHaveCount(0);
  await expect(toggle).toBeFocused();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect(theme.requestPanel).toBeFocused();
  await toggle.click();
  await expect(theme.requestPanel).toHaveCount(0);
  await expect(toggle).toBeFocused();
});

// #521 U17: an unknown ?theme= shows the notice ABOVE the h1 (it used to sit
// under the substitute theme's title), and its button opens this page's
// request panel with the slug's words filled in -- no GitHub Issues hop, no
// request sent, ?theme= unchanged. /api/health is answered locally.
test("unknown theme slug: notice above the h1 opens the request panel pre-filled", async ({
  page,
}) => {
  test.skip(IS_REMOTE, "mocks the Worker's /api/health");
  await page.route(`${API_ORIGIN}/api/health`, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "access-control-allow-origin": "*" },
      body: JSON.stringify({ accepting: true, dispatch_mode: "dry-run" }),
    }),
  );
  await freshThemeOff(page);
  const theme = new ThemePage(page);
  await theme.skipOnboarding();
  await theme.goto("no-such-theme-e2e");
  await expect(theme.fallbackNotice).toContainText('"no-such-theme-e2e"');
  const noticeBox = await theme.fallbackNotice.boundingBox();
  const headingBox = await theme.heading.boundingBox();
  expect(noticeBox && headingBox && noticeBox.y < headingBox.y).toBe(true);
  await expect(theme.fallbackNotice.getByRole("link", { name: /Issue/ })).toHaveCount(0);
  await theme.requestMissingThemeButton.click();
  await expect(theme.requestPanel).toBeVisible();
  await expect(theme.requestThemeInput).toHaveValue("no such theme e2e");
  expect(new URL(page.url()).searchParams.get("theme")).toBe("no-such-theme-e2e");
});

for (const t of themes) {
  test.describe(`theme ${t.slug}`, () => {
    let theme: ThemePage;
    test.beforeEach(async ({ page }) => {
      theme = new ThemePage(page);
      await theme.skipOnboarding();
    });

    test("tree renders with the theme's papers", prodTag(t.slug), async ({ page }) => {
      await theme.goto(t.slug);
      await expect(page).toHaveTitle(new RegExp(t.theme));
      await expect(theme.heading).toContainText(`${t.theme} の系譜`);
      await expect(theme.nodeCards.first()).toBeVisible();
      const nodes = await theme.nodeCards.count();
      expect(nodes).toBeGreaterThan(0);
      expect(nodes).toBeLessThanOrEqual(t.paper_count);
      expect(await theme.edgeButtons.count()).toBeGreaterThan(0);
      await expect(theme.galleryLink(t.theme)).toBeVisible();
      await expect(theme.galleryLink(t.theme)).toHaveAttribute("aria-current", "page");
    });

    // Everything below is the interaction suite: a sample of themes only (#466).
    test.describe("interactions", () => {
      test.skip(!interactive.has(t.slug), "interaction suite runs on a sample of themes (#466)");

      test("selecting a card shows the selection bar and ?focus= without leaving the site", async ({
        page,
      }) => {
        await theme.goto(t.slug);
        const card = theme.nodeCards.first();
        await card.click();
        await expect(page).toHaveURL(/\/themes\/\?/);
        await expect(card).toHaveAttribute("aria-pressed", "true");
        await expect(theme.selectedPaperBar).toBeVisible();
        await expect(theme.selectedPaperBar).toContainText(/土台 \d+ 本・発展 \d+ 本/);
        await expect.poll(() => theme.searchParam("focus")).toBeTruthy();
        await expect(theme.paperSelect).toHaveValue(theme.searchParam("focus")!);
        // Clicking it again deselects.
        await card.click();
        await expect(theme.selectedPaperBar).toBeHidden();
        await expect.poll(() => theme.searchParam("focus")).toBeNull();
      });

      // #521 U6: at 1280x800 the bar sat below the fold (y≈1110-1170), so a
      // click on a card visible at the initial scroll showed nothing on screen.
      test("U6: on wide screens a card click shows the selection bar on screen without scrolling", async ({
        page,
      }) => {
        const vp = page.viewportSize();
        test.skip(!vp || vp.width < 640, "wide screens only (phones keep the in-flow bar)");
        await theme.goto(t.slug);
        await expect(theme.nodeCards.first()).toBeVisible();
        const ih = vp!.height;
        // A card with >= 60px visible at the current scroll; scroll once if none is.
        let target = await theme.firstCardVisibleInViewport();
        if (!target) {
          await page.evaluate(() => window.scrollTo(0, 400));
          target = await theme.firstCardVisibleInViewport();
        }
        expect(target, "a card is visible in the viewport").toBeTruthy();
        const scrollBefore = await page.evaluate(() => window.scrollY);
        // A mouse click on the visible part (locator.click would scroll it into view first).
        await page.mouse.click(target!.x, target!.y);
        await expect(theme.selectedPaperBar).toBeVisible();
        await expect(theme.selectedPaperBar).toContainText(/土台 \d+ 本・発展 \d+ 本/);
        const bar = await theme.selectedPaperBar.boundingBox();
        expect(bar!.y).toBeGreaterThanOrEqual(0);
        expect(bar!.y + bar!.height).toBeLessThanOrEqual(ih);
        // The page did not scroll and the clicked card is still on screen.
        expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
        const card = await page
          .locator(`g[data-node-id="${target!.id}"] [data-node-card]`)
          .boundingBox();
        expect(Math.min(card!.y + card!.height, ih) - Math.max(card!.y, 0)).toBeGreaterThanOrEqual(
          40,
        );
      });

      // #545 follow-up: pinned to the viewport bottom, the bar covered 34px of
      // the card straddling the bottom edge (the row people click right after
      // opening the page), and the click re-centred the tree box. From sm up
      // the bar now sits at the top of the tree box.
      test("U6: at 1280x800 the bar does not cover a card cut by the viewport bottom, nothing scrolls", async ({
        page,
      }) => {
        test.skip((page.viewportSize()?.width ?? 0) < 640, "wide screens only");
        await page.setViewportSize({ width: 1280, height: 800 });
        await theme.goto(t.slug);
        await expect(theme.nodeCards.first()).toBeVisible();
        let target = await theme.cardStraddlingViewportBottom();
        for (let y = 40; !target && y <= 400; y += 40) {
          await page.evaluate((top) => window.scrollTo(0, top), y);
          target = await theme.cardStraddlingViewportBottom();
        }
        expect(target, "a card straddles the viewport bottom").toBeTruthy();
        const before = await theme.scrollState();
        await page.mouse.click(target!.x, target!.y);
        await expect(theme.selectedPaperBar).toBeVisible();
        await expect(theme.nodeCardById(target!.id)).toHaveAttribute("aria-pressed", "true");
        await expect.poll(() => theme.searchParam("focus")).toBeTruthy();
        expect(await theme.barOverlapWithCard(target!.id)).toBe(0);
        expect(await theme.scrollState()).toEqual(before);
      });

      test("U6: on phones the selection bar stays in the page flow below the tree", async ({
        page,
      }) => {
        const vp = page.viewportSize();
        test.skip(!vp || vp.width >= 640, "phones only");
        await theme.goto(t.slug);
        const card = theme.nodeCards.first();
        await card.click();
        await expect(theme.selectedPaperBar).toBeVisible();
        expect(await theme.selectedPaperBar.evaluate((el) => getComputedStyle(el).position)).toBe(
          "static",
        );
        const tree = await theme.treeScrollBox.boundingBox();
        const bar = await theme.selectedPaperBar.boundingBox();
        expect(bar!.y).toBeGreaterThanOrEqual(tree!.y + tree!.height);
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
          ),
        ).toBe(0);
      });

      test(
        "evidence panel opens on an edge, has a report link, closes with Esc",
        prodTag(t.slug),
        async ({ page }) => {
          await theme.goto(t.slug);
          const edge = theme.edgeButtons.first();
          await edge.focus();
          await page.keyboard.press("Enter");
          await expect(theme.evidencePanel).toBeVisible();
          await expect(edge).toHaveAttribute("aria-pressed", "true");
          await expect(theme.evidenceHeading).toBeFocused();

          const href = await theme.reportErrorLink.getAttribute("href");
          expect(href).toBeTruthy();
          const url = new URL(href!);
          expect(`${url.origin}${url.pathname}`).toBe(ISSUES_NEW);
          expect(url.searchParams.get("template")).toBe("lineage-feedback.yml");
          expect(url.searchParams.get("labels")).toBe("lineage-feedback");
          expect(url.searchParams.get("title")).toContain(t.theme);
          expect(url.searchParams.get("theme")).toContain(t.slug);
          expect(url.searchParams.get("page") ?? "").toContain(`theme=${t.slug}`);

          await page.keyboard.press("Escape");
          await expect(theme.evidencePanel).toBeHidden();
          await expect(edge).toHaveAttribute("aria-pressed", "false");

          // The close button works too.
          await edge.focus();
          await page.keyboard.press("Enter");
          await expect(theme.evidencePanel).toBeVisible();
          await theme.evidenceCloseButton.click();
          await expect(theme.evidencePanel).toBeHidden();
        },
      );

      test("closing the evidence panel returns focus to the opening edge", async ({ page }) => {
        await theme.goto(t.slug);
        const edge = theme.edgeButtons.first();
        await edge.focus();
        await page.keyboard.press("Enter");
        await expect(theme.evidenceHeading).toBeFocused();
        await page.keyboard.press("Escape");
        await expect(theme.evidencePanel).toBeHidden();
        await expect(edge).toBeFocused();

        // Same for the close button.
        await page.keyboard.press("Enter");
        await expect(theme.evidenceHeading).toBeFocused();
        await theme.evidenceCloseButton.click();
        await expect(theme.evidencePanel).toBeHidden();
        await expect(edge).toBeFocused();
      });

      test("main-path toggle is reflected in the URL and restored from it", async () => {
        await theme.goto(t.slug);
        await expect(theme.mainPathGroup).toBeVisible();
        await expect(theme.mainPathButton("強調")).toHaveAttribute("aria-pressed", "true");

        await theme.mainPathButton("本流だけ").click();
        await expect(theme.mainPathButton("本流だけ")).toHaveAttribute("aria-pressed", "true");
        await expect.poll(() => theme.searchParam("main")).toBe("only");

        await theme.mainPathButton("オフ").click();
        await expect(theme.mainPathButton("オフ")).toHaveAttribute("aria-pressed", "true");
        await expect.poll(() => theme.searchParam("main")).toBe("off");

        await theme.mainPathButton("強調").click();
        await expect.poll(() => theme.searchParam("main")).toBeNull();

        await theme.goto(t.slug, "main=only");
        await expect(theme.mainPathButton("本流だけ")).toHaveAttribute("aria-pressed", "true");
      });

      test("view toggle switches tree/timeline, selects a node, keeps state in the URL", async ({
        page,
      }) => {
        await theme.goto(t.slug);
        await expect(theme.viewButton("家系図")).toHaveAttribute("aria-pressed", "true");
        await theme.viewButton("年×被引用").click();
        await expect(theme.timeline).toBeVisible();
        await expect(theme.tree).toBeHidden();
        await expect.poll(() => theme.searchParam("view")).toBe("timeline");

        // Selecting a paper (node) in the timeline selects it everywhere.
        const point = theme.timelinePoints.first();
        await point.focus();
        await page.keyboard.press("Enter");
        await expect(point).toHaveAttribute("aria-pressed", "true");
        await expect.poll(() => theme.searchParam("focus")).toBeTruthy();
        await expect(theme.paperSelect).toHaveValue(theme.searchParam("focus")!);

        await theme.viewButton("家系図").click();
        await expect(theme.tree).toBeVisible();
        await expect.poll(() => theme.searchParam("view")).not.toBe("timeline");

        await theme.goto(t.slug, "view=timeline");
        await expect(theme.timeline).toBeVisible();
        await expect(theme.viewButton("年×被引用")).toHaveAttribute("aria-pressed", "true");
      });

      test("並べ方 select changes the layout order", async () => {
        await theme.goto(t.slug);
        const options = await theme.orderSelect
          .locator("option")
          .evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value));
        expect(options.length).toBeGreaterThan(1);
        const initial = await theme.orderSelect.inputValue();
        const other = options.find((o) => o !== initial)!;
        await theme.orderSelect.selectOption(other);
        await expect(theme.orderSelect).toHaveValue(other);
        await expect(theme.nodeCards.first()).toBeVisible();
      });

      test("zoom buttons scale the tree and 全体 fits it", async () => {
        await theme.goto(t.slug);
        const z0 = await theme.zoom();
        expect(z0).toBeGreaterThan(0);
        // Phones start zoomed out from the tree's very first paint (no
        // 100% frame that a later effect shrinks).
        const narrow = await theme.tree.evaluate(() => window.innerWidth < 640);
        if (narrow) expect(z0).toBeLessThan(1);
        await theme.zoomButton("拡大").click();
        await expect.poll(() => theme.zoom()).toBeGreaterThan(z0);
        const z1 = await theme.zoom();
        await theme.zoomButton("縮小").click();
        await expect.poll(() => theme.zoom()).toBeLessThan(z1);
        await theme.zoomButton("縮小").click();
        await theme.zoomButton("全体").click();
        // "Fit" makes the SVG no wider than its scroll box.
        await expect
          .poll(() =>
            theme.tree.evaluate((svg) => {
              const box = svg.parentElement as HTMLElement;
              return svg.getBoundingClientRect().width <= box.clientWidth + 1;
            }),
          )
          .toBe(true);
        // R4-5: crowded years wrap, so 全体 never shrinks the cards below a
        // readable floor (LoRA: 30 papers in 2024 used to fit at ~4% / 14%).
        const floor = narrow ? FIT_ZOOM_FLOOR_NARROW : FIT_ZOOM_FLOOR_WIDE;
        expect(await theme.zoom()).toBeGreaterThanOrEqual(floor);
      });

      test("phone: cards fit their content and a swipe on a card hands over to the page (#521 U7)", async ({
        page,
        browserName,
        isMobile,
      }) => {
        // CDP touch input is Chromium only; the layout under test is the phone one.
        test.skip(browserName !== "chromium" || !isMobile, "Chromium phone project only");
        await theme.goto(t.slug);
        await expect(theme.nodeCards.first()).toBeVisible();
        // Card height vs its content (last line's bottom + bottom padding/border).
        const gaps = await theme.nodeCards.evaluateAll((cards) =>
          cards.slice(0, 20).map((c) => {
            const r = c.getBoundingClientRect();
            const last = (c.lastElementChild as HTMLElement).getBoundingClientRect();
            const cs = getComputedStyle(c);
            const scale = r.width / (c as HTMLElement).offsetWidth;
            const pad = (parseFloat(cs.paddingBottom) + parseFloat(cs.borderBottomWidth)) * scale;
            // Cards with every line (venue, title, tldr, authors, citations).
            return { gap: r.height - (last.bottom - r.top + pad), full: c.children.length === 5 };
          }),
        );
        expect(gaps.length).toBeGreaterThan(0);
        for (const { gap, full } of gaps) {
          expect(gap).toBeGreaterThanOrEqual(-1); // nothing clipped
          if (full) expect(gap).toBeLessThanOrEqual(24);
        }

        const cdp = await page.context().newCDPSession(page);
        async function swipe(x: number, y: number, dx: number, dy: number) {
          await cdp.send("Input.dispatchTouchEvent", {
            type: "touchStart",
            touchPoints: [{ x, y }],
          });
          for (let i = 1; i <= 10; i++) {
            await cdp.send("Input.dispatchTouchEvent", {
              type: "touchMove",
              touchPoints: [{ x: x + (dx * i) / 10, y: y + (dy * i) / 10 }],
            });
          }
          await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        }
        // The tree's scroll box at its vertical end, a card under the finger.
        const start = await theme.tree.evaluate((svg) => {
          const box = svg.parentElement as HTMLElement;
          box.scrollIntoView({ block: "start" });
          window.scrollBy(0, -40);
          box.scrollTop = box.scrollHeight;
          const r = box.getBoundingClientRect();
          const top = Math.max(r.top, 0);
          const bottom = Math.min(r.bottom, window.innerHeight);
          // The centre of a card that is fully inside the visible part of the box.
          const card = [...box.querySelectorAll("[data-node-card]")]
            .map((c) => c.getBoundingClientRect())
            .find((c) => c.top >= top && c.bottom <= bottom && c.height > 0);
          const x = card ? card.left + card.width / 2 : -1;
          const y = card ? card.top + card.height / 2 : -1;
          const el = card ? document.elementFromPoint(x, y) : null;
          return {
            x,
            y,
            onCard: !!el?.closest("[data-node-card]"),
            scrollY: window.scrollY,
            room: document.documentElement.scrollHeight - window.innerHeight - window.scrollY,
          };
        });
        expect(start.onCard).toBe(true);
        expect(start.room).toBeGreaterThan(50);
        await swipe(start.x, start.y, 0, -240);
        await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(start.scrollY);
        // Horizontal pan inside the box still works once zoomed in.
        await theme.zoomButton("拡大").click();
        await theme.zoomButton("拡大").click();
        const h = await theme.tree.evaluate((svg) => {
          const box = svg.parentElement as HTMLElement;
          box.scrollIntoView({ block: "center" });
          box.scrollLeft = 0;
          const r = box.getBoundingClientRect();
          return {
            x: r.left + r.width * 0.75,
            y: r.top + r.height / 2,
            room: box.scrollWidth - box.clientWidth,
          };
        });
        expect(h.room).toBeGreaterThan(0);
        await swipe(h.x, h.y, -150, 0);
        await expect
          .poll(() => theme.tree.evaluate((svg) => (svg.parentElement as HTMLElement).scrollLeft))
          .toBeGreaterThan(0);
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        expect(overflow).toBe(0);
      });

      test("crowded years wrap row-major inside one year band", async ({ page }) => {
        await theme.goto(t.slug);
        const perLine = await theme.perLine();
        expect(perLine).toBeGreaterThan(0);
        const bands = await theme.yearBands.evaluateAll((gs) =>
          gs.map((g) => ({
            label: g.getAttribute("data-year-band") ?? "",
            lines: Number(g.getAttribute("data-lines")),
          })),
        );
        expect(bands.length).toBeGreaterThan(0);
        // Cards in DOM (= Tab) order, grouped by consecutive year: within a
        // year, lines go top to bottom and cards left to right (row-major),
        // never more than perLine per line, and the line count matches the band.
        const cards = await theme.cardLayout();
        const years = await page.evaluate(
          (ids) =>
            ids.map((id) => {
              const g = document.querySelector(`g[data-node-id="${CSS.escape(id)}"]`);
              const label = g?.querySelector("button")?.getAttribute("aria-label") ?? "";
              return /（(\d{4}|年不明)）/.exec(label)?.[1] ?? "";
            }),
          cards.map((c) => c.id),
        );
        let i = 0;
        for (const band of bands) {
          const inBand: typeof cards = [];
          while (
            i < cards.length &&
            (years[i] === band.label || (band.label === "Unknown" && years[i] === "年不明"))
          ) {
            inBand.push(cards[i]!);
            i++;
          }
          expect(inBand.length, `year ${band.label}`).toBeGreaterThan(0);
          const lineYs = [...new Set(inBand.map((c) => c.y))];
          expect(lineYs.length, `year ${band.label}`).toBe(band.lines);
          for (let k = 1; k < inBand.length; k++) {
            const prev = inBand[k - 1]!;
            const cur = inBand[k]!;
            expect(cur.y > prev.y || (cur.y === prev.y && cur.x > prev.x)).toBe(true);
          }
          for (const y of lineYs) {
            expect(inBand.filter((c) => c.y === y).length).toBeLessThanOrEqual(perLine);
          }
        }
        expect(i).toBe(cards.length);
      });

      test("?node= scrolls a card on a wrapped line into view", async () => {
        await theme.goto(t.slug);
        const cards = await theme.cardLayout();
        // The last card in DOM order sits on the last line of the last year.
        const target = cards[cards.length - 1]!;
        await theme.goto(t.slug, `node=${encodeURIComponent(target.id)}`);
        const card = theme.cardGroup(target.id).locator("button");
        await expect(card).toHaveClass(/ring-2/);
        await expect
          .poll(() =>
            card.evaluate((el) => {
              const box = el.closest("svg")?.parentElement as HTMLElement;
              const a = el.getBoundingClientRect();
              const b = box.getBoundingClientRect();
              const cx = (a.left + a.right) / 2;
              const cy = (a.top + a.bottom) / 2;
              return cx >= b.left && cx <= b.right && cy >= b.top && cy <= b.bottom;
            }),
          )
          .toBe(true);
      });

      test("reading guide starts closed, opens from the hint, and stays closed once closed", async ({
        page,
      }) => {
        // Fresh storage: no skipOnboarding for this page.
        const fresh = await page.context().newPage();
        const first = new ThemePage(fresh);
        await first.goto(t.slug);
        // #463: closed on a first visit too; the hint above the tree opens it.
        await expect(first.readingGuide).not.toHaveAttribute("open", "");
        await first.openGuideHint.click();
        await expect(first.readingGuide).toHaveAttribute("open", "");
        await expect(first.readingGuide.getByRole("heading", { name: "ことば" })).toBeVisible();
        await first.readingGuide.locator("summary").click();
        await expect(first.readingGuide).not.toHaveAttribute("open", "");
        // The dismissal is stored from the (async) `toggle` event.
        await expect
          .poll(() => fresh.evaluate(() => localStorage.getItem("pp.theme.onboarded")))
          .toBe("1");
        await first.goto(t.slug);
        await expect(first.readingGuide).not.toHaveAttribute("open", "");
        await fresh.close();
        // The page with the skip flag starts collapsed and can be opened.
        await theme.goto(t.slug);
        await expect(theme.readingGuide).not.toHaveAttribute("open", "");
        await theme.readingGuide.locator("summary").click();
        await expect(theme.readingGuide).toHaveAttribute("open", "");
        await expect(page.locator("[data-reading-guide] h3").first()).toBeVisible();
      });

      test("Prior/Derivative panel and the two-paper path (?focus= / ?to=)", async () => {
        await theme.goto(t.slug);
        await expect(theme.neighborsPanel).toBeVisible();
        const values = await theme.paperSelect
          .locator("option")
          .evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value).filter(Boolean));
        expect(values.length).toBeGreaterThan(1);
        const from = values[0]!;
        const to = values[values.length - 1]!;

        await theme.paperSelect.selectOption(from);
        await expect.poll(() => theme.searchParam("focus")).toBe(from);
        await expect(theme.neighborHeading("土台")).toBeVisible();
        await expect(theme.neighborHeading("発展")).toBeVisible();

        await theme.pathToSelect.selectOption(to);
        await expect.poll(() => theme.searchParam("to")).toBe(to);
        await expect(theme.pathResult).toBeVisible();

        // Deep link restores both selections.
        await theme.goto(t.slug, `focus=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
        await expect(theme.paperSelect).toHaveValue(from);
        await expect(theme.pathToSelect).toHaveValue(to);
        await expect(theme.pathResult).toBeVisible();
      });

      test("export menu downloads non-empty BibTeX / CSV / SVG / PNG files", async ({ page }) => {
        await theme.goto(t.slug);
        await expect(theme.exportButton("bibtex")).toBeHidden();
        await theme.openExportMenu();

        const bib = await downloadBytes(page, () => theme.exportButton("bibtex").click());
        expect(bib.name).toMatch(/\.bib$/);
        expect(bib.bytes.toString("utf8")).toMatch(/^@\w+\{/m);

        await theme.openExportMenu();
        const papers = await downloadBytes(page, () => theme.exportButton("nodes-csv").click());
        expect(papers.name).toMatch(/\.csv$/);
        expect(papers.bytes.toString("utf8").trim().split("\n").length).toBeGreaterThan(1);

        await theme.openExportMenu();
        const rels = await downloadBytes(page, () => theme.exportButton("edges-csv").click());
        expect(rels.name).toMatch(/\.csv$/);
        expect(rels.bytes.toString("utf8").trim().split("\n").length).toBeGreaterThan(1);

        await theme.openExportMenu();
        const svg = await downloadBytes(page, () => theme.exportButton("画像（SVG）").click());
        expect(svg.name).toMatch(/\.svg$/);
        expect(svg.bytes.toString("utf8")).toContain("<svg");
        // The export is the on-screen (wrapped) layout at its natural size,
        // with the year bands.
        const svgText = svg.bytes.toString("utf8");
        const viewBox = await theme.tree.getAttribute("viewBox");
        expect(svgText).toContain(`viewBox="${viewBox}"`);
        expect(svgText).toContain(`width="${viewBox!.split(" ")[2]}"`);
        expect(svgText).toContain("data-year-band");

        await theme.openExportMenu();
        const png = await downloadBytes(page, () => theme.exportButton("画像（PNG）").click());
        expect(png.name).toMatch(/\.png$/);
        expect(png.bytes.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
        expect(png.bytes.length).toBeGreaterThan(1000);
      });

      test("URL copy puts the current URL on the clipboard", async ({
        page,
        context,
        baseURL,
        browserName,
      }) => {
        await prepareClipboard(context, browserName, baseURL);
        await theme.goto(t.slug, "main=only");
        await theme.openExportMenu();
        await theme.copyUrlButton.click();
        await expect(theme.shareStatus).toHaveText(/コピーしました/);
        const copied = await readClipboard(page);
        expect(copied).toBe(page.url());
        expect(new URL(copied).searchParams.get("theme")).toBe(t.slug);
      });

      test("keyboard help dialog traps focus and returns it on close", async ({ page }) => {
        await theme.goto(t.slug);
        // The ⌨ button is shown from `sm` up; the "?" key works everywhere.
        const buttonShown = await theme.keyboardHelpButton.isVisible();
        const opener = buttonShown ? theme.keyboardHelpButton : theme.nodeCards.first();
        if (buttonShown) {
          await opener.click();
        } else {
          await opener.focus();
          await page.keyboard.press("?");
        }
        const dialog = theme.keyboardHelpDialog;
        await expect(dialog).toBeVisible();
        await expect(dialog).toHaveAttribute("aria-modal", "true");
        const close = dialog.getByRole("button", { name: "閉じる" });
        await expect(close).toBeFocused();
        // Tab / Shift+Tab stay inside the dialog.
        await page.keyboard.press("Tab");
        await expect(close).toBeFocused();
        await page.keyboard.press("Shift+Tab");
        await expect(close).toBeFocused();
        await page.keyboard.press("Escape");
        await expect(dialog).toBeHidden();
        await expect(opener).toBeFocused();

        // "?" opens it from the keyboard; the close button closes it.
        await page.keyboard.press("?");
        await expect(dialog).toBeVisible();
        await close.click();
        await expect(dialog).toBeHidden();
        await expect(opener).toBeFocused();
      });

      test(
        "new-papers section (collapsed) links a valid Atom feed",
        prodTag(t.slug),
        async ({ page, request }) => {
          test.skip(!themeHasFeed(t.slug), "no feed.xml published for this theme");
          await theme.goto(t.slug);
          await expect(theme.newPapersSection).toBeVisible();
          await expect(theme.feedLink).toBeHidden();
          await theme.expand(theme.newPapersSection);
          await expect(theme.feedLink).toBeVisible();
          const href = await theme.feedLink.getAttribute("href");
          expect(href).toBe(`/themes/${t.slug}/feed.xml`);
          const res = await request.get(href!);
          expect(res.status()).toBe(200);
          expect(res.headers()["content-type"]).toMatch(/xml/);
          const xml = await res.text();
          const parsed = await page.evaluate((text) => {
            const doc = new DOMParser().parseFromString(text, "application/xml");
            const root = doc.documentElement;
            const atom = "http://www.w3.org/2005/Atom";
            const child = (name: string) => root.getElementsByTagNameNS(atom, name)[0]?.textContent;
            return {
              error: doc.getElementsByTagName("parsererror").length > 0,
              root: root.localName,
              ns: root.namespaceURI,
              title: child("title"),
              id: child("id"),
              updated: child("updated"),
              entries: root.getElementsByTagNameNS(atom, "entry").length,
            };
          }, xml);
          expect(parsed.error).toBe(false);
          expect(parsed.root).toBe("feed");
          expect(parsed.ns).toBe("http://www.w3.org/2005/Atom");
          expect(parsed.title).toBeTruthy();
          expect(parsed.id).toBeTruthy();
          expect(Number.isNaN(Date.parse(parsed.updated ?? ""))).toBe(false);
        },
      );

      test("コードとモデル section is collapsed and lists badges when opened", async () => {
        test.skip(!themeHasCodeLinks(t.slug), "no code links for this theme");
        await theme.goto(t.slug);
        const section = theme.codeLinksSection;
        await expect(section).toBeVisible();
        const list = section.locator("ul").first();
        await expect(list).toBeHidden();
        await theme.expand(section);
        await expect(list).toBeVisible();
        expect(await section.locator("a[href^='http']").count()).toBeGreaterThan(0);
      });
    });
  });
}

test("back/forward restores the theme and its view state", async ({ page }) => {
  test.skip(themes.length < 2, "needs two published themes");
  const [a, b] = themes as [(typeof themes)[0], (typeof themes)[0]];
  const theme = new ThemePage(page);
  await theme.skipOnboarding();
  await theme.goto(a.slug);
  await theme.viewButton("年×被引用").click();
  await expect.poll(() => theme.searchParam("view")).toBe("timeline");

  await theme.galleryLink(b.theme).click();
  await expect.poll(() => theme.searchParam("theme")).toBe(b.slug);
  await expect(page).toHaveTitle(new RegExp(b.theme));

  await page.goBack();
  await expect.poll(() => theme.searchParam("theme")).toBe(a.slug);
  await expect(page).toHaveTitle(new RegExp(a.theme));
  await expect(theme.timeline).toBeVisible();
  await expect(theme.viewButton("年×被引用")).toHaveAttribute("aria-pressed", "true");

  await page.goForward();
  await expect.poll(() => theme.searchParam("theme")).toBe(b.slug);
  await expect(page).toHaveTitle(new RegExp(b.theme));
});
