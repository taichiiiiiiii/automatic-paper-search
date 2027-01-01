/**
 * #1163: answers the Worker's "show first" reads locally (never the real
 * Worker), from the files of the built site.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page, Route } from "@playwright/test";
import { API_ORIGIN } from "./fixtures";
import { OUT_DIR } from "./site";

const MANIFEST = "themes/themes-manifest.json";
const ROLLUP = "themes/_quality.json";
const QUALITY = "lineage-quality-v1.json";

const bytes = (rel: string) => readFileSync(join(OUT_DIR, rel));
const json = (rel: string) => JSON.parse(bytes(rel).toString("utf8"));

function answer(route: Route, body: string | Buffer): Promise<void> {
  return route.fulfill({
    status: 200,
    contentType: "application/json",
    headers: {
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "content-type",
      "cache-control": "no-store",
    },
    body,
  });
}
export const answerJson = (route: Route, body: unknown) => answer(route, JSON.stringify(body));

/** Every "show first" read answers "not there" (what an off switch says).
 * Returns the URLs asked so far. */
export async function freshThemeOff(page: Page): Promise<string[]> {
  const asked: string[] = [];
  await page.route(`${API_ORIGIN}/api/themes/fresh**`, (route) => {
    asked.push(route.request().url());
    return answerJson(route, { ok: true, fresh: null });
  });
  return asked;
}

/** `slug` is taken out of what the site serves and is served by the Worker
 * instead, with the bytes of the built site. Returns the URLs asked so far. */
export async function freshThemeOn(page: Page, slug: string): Promise<string[]> {
  const files: Record<string, Buffer> = {
    manifest: bytes(MANIFEST),
    rollup: bytes(ROLLUP),
    quality: bytes(QUALITY),
    lineage: bytes(`themes/${slug}/lineage.json`),
  };
  const manifest = json(MANIFEST).filter((e: { slug: string }) => e.slug !== slug);
  const rollup = json(ROLLUP);
  delete rollup.themes[slug];
  const quality = json(QUALITY);
  quality.collections = quality.collections.filter(
    (c: { kind: string; slug: string }) => c.kind !== "theme" || c.slug !== slug,
  );
  await page.route(`**/${MANIFEST}`, (route) => answerJson(route, manifest));
  await page.route(`**/${ROLLUP}`, (route) => answerJson(route, rollup));
  await page.route(`**/${QUALITY}`, (route) => answerJson(route, quality));
  const asked: string[] = [];
  await page.route(`${API_ORIGIN}/api/themes/fresh**`, (route) => {
    const url = new URL(route.request().url());
    asked.push(url.toString());
    if (url.searchParams.get("slug") !== slug) return answerJson(route, { ok: true, fresh: null });
    const name = url.searchParams.get("name");
    if (name !== null) return answer(route, files[name] ?? "");
    return answerJson(route, {
      ok: true,
      fresh: {
        slug,
        commit: "c".repeat(40),
        expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
        files: Object.fromEntries(
          Object.entries(files).map(([key, body]) => [
            key,
            { sha256: createHash("sha256").update(body).digest("hex"), size: body.length },
          ]),
        ),
      },
    });
  });
  return asked;
}
