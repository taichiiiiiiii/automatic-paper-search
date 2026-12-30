// #1108 (design 57 §19.9.10): POST /api/themes and the block list. The empty
// (bundled) list changes nothing; a listed theme is refused before any charge
// or dispatch, and its name is in no log line.
import { createHash } from "node:crypto";
import { relLayout } from "@paperpilot/core/layout";
import { describe, expect, it } from "vitest";
import { createThemesPostHandler, THEME_BLOCKED_MESSAGE } from "../../src/routes/themes.js";
import type { Env } from "../../src/types.js";

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const list = (...slugs: string[]) => ({
  schema: "paperpilot-theme-suppressions-v1",
  suppressions: slugs.map((s) => ({ slug_sha256: sha(s), date: "2026-12-30" })),
});
const ORIGIN = "https://site.test";
const env = {
  GH_OWNER: "o",
  GH_REPO: "r",
  GH_WORKFLOW_FILE: "theme-on-demand.yml",
  GH_REF: "develop",
  GH_DISPATCH_PAT: "pat",
  DISPATCH_MODE: "live",
  CONFIG_KV: {
    get: async (k: string) =>
      k === "origin_allowlist" ? JSON.stringify([ORIGIN]) : k === "accepting" ? "true" : null,
  },
} as unknown as Env;

async function post(theme: string, blockList?: { suppressions: unknown; aliases: unknown }) {
  const logs: string[] = [];
  const sent: Array<{ url: string; body: unknown }> = [];
  let charged = 0;
  const handler = createThemesPostHandler({
    fetch: (async (url: string, init?: RequestInit) => {
      sent.push({ url: String(url), body: init?.body ?? null });
      return String(url).startsWith("https://raw.githubusercontent.com")
        ? new Response('[{"slug":"published"}]')
        : new Response(null, { status: 204 });
    }) as unknown as typeof fetch,
    quota: () => ({
      consume: async () => {
        charged += 1;
        return { allowed: true };
      },
      refund: async () => {},
    }),
    randomUUID: () => "00000000-0000-4000-8000-000000000000",
    log: (m) => logs.push(m),
    ...(blockList ? { blockList } : {}),
  });
  const res = await handler(
    new Request("https://w.test/api/themes", {
      method: "POST",
      headers: {
        origin: ORIGIN,
        "content-type": "application/json",
        "cf-connecting-ip": "203.0.113.1",
      },
      body: JSON.stringify({ theme }),
    }),
    env,
  );
  return { status: res.status, text: await res.text(), logs, sent, charged };
}

describe("#1108: the block list of POST /api/themes", () => {
  it("empty: the same requests, body and answer whatever the alias file says", async () => {
    const got = await post("Alpha Beta", { suppressions: list(), aliases: null });
    expect(got).toEqual({
      status: 200,
      text: '{"ok":true,"status":"queued","slug":"alpha-beta","request_id":"theme-00000000-0000-4000-8000-000000000000"}',
      logs: [],
      charged: 1,
      sent: [
        {
          url: `https://raw.githubusercontent.com/o/r/develop/${relLayout().published}/themes/themes-manifest.json`,
          body: null,
        },
        {
          url: "https://api.github.com/repos/o/r/actions/workflows/theme-on-demand.yml/dispatches",
          body: '{"ref":"develop","inputs":{"theme":"Alpha Beta","request_id":"theme-00000000-0000-4000-8000-000000000000"}}',
        },
      ],
    });
  });

  it("the bundled list is what production uses, and it is readable", async () => {
    expect((await post("Alpha Beta")).status).toBe(200);
  });

  it("listed, or another name of a listed theme: refused, no charge, no dispatch, no name", async () => {
    const block = { suppressions: list("alpha-beta"), aliases: { "alpha beta": ["Zeta Eta"] } };
    for (const theme of ["Alpha Beta", "alpha_betas", "Zeta Eta", "AlphaBeta"]) {
      const got = await post(theme, block);
      expect(got.status, theme).toBe(400);
      expect(JSON.parse(got.text)).toEqual({
        ok: false,
        status: "invalid",
        message: THEME_BLOCKED_MESSAGE,
      });
      expect(got.charged).toBe(0);
      expect(got.sent).toHaveLength(1); // the manifest read
      expect(got.logs).toEqual([]);
    }
    expect((await post("Gamma", block)).status).toBe(200);
  });

  it("a theme the site has still answers exists", async () => {
    const got = await post("published", { suppressions: list("published"), aliases: {} });
    expect(JSON.parse(got.text)).toEqual({ ok: true, status: "exists", slug: "published" });
  });

  it("an unreadable list, or aliases when something is listed: 503, nothing dispatched", async () => {
    for (const block of [
      { suppressions: {}, aliases: {} },
      { suppressions: list("other"), aliases: [] },
    ]) {
      const got = await post("Alpha Beta", block);
      expect(got.status).toBe(503);
      expect(got.charged).toBe(0);
      expect(got.sent).toHaveLength(1);
      expect(got.logs.join()).not.toMatch(/alpha/i);
    }
  });
});
