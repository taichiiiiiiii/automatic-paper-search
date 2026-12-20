// PUB-CF-6 (design 56 §6.1, design 57 §12 PR7, #800): the Function's
// response headers equal today's production static responses (recorded with
// curl from https://paperpilot.pages.dev into fixtures/prod-static-headers.json)
// and the `/*` rule of `_headers` that apps/web/scripts/csp-hash.ts writes.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SITE_SECURITY_HEADERS } from "../../src/pages-function/headers.js";
import { FakeRelease, ORIGIN } from "./fake-release.js";

interface Recorded {
  status: number;
  headers: Record<string, string>;
  volatile_present: string[];
}
const fixture = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("./fixtures/prod-static-headers.json", import.meta.url)),
    "utf-8",
  ),
) as {
  source: string;
  responses: Record<string, Recorded>;
  conditional: Recorded & { path: string };
};

/** Headers Cloudflare's edge adds to every response (Function or static), or that vary per response. */
const EDGE_OR_VOLATILE = new Set([
  "date",
  "cf-ray",
  "report-to",
  "nel",
  "alt-svc",
  "server",
  "content-encoding",
  "content-length",
  "etag",
  "vary",
]);

const comparable = (h: Headers) => {
  const out: [string, string][] = [];
  h.forEach((v, k) => {
    if (!EDGE_OR_VOLATILE.has(k)) out.push([k, v]);
  });
  return Object.fromEntries(out.sort());
};

function world() {
  const w = new FakeRelease();
  const files: Record<string, string> = {};
  for (const [path, r] of Object.entries(fixture.responses)) {
    if (r.status !== 200) continue;
    const url = path.slice(1);
    if (url.startsWith("themes/") && url.split("/").length === 3) {
      files[url] = url.endsWith(".xml") ? "<feed/>" : "{}";
    }
  }
  w.publish(files);
  return w;
}

describe("PUB-CF-6: Function headers = production static headers", () => {
  it("the fixture covers theme JSON, a feed, all three aggregates, a missing theme and a 304", () => {
    expect(fixture.source).toBe("https://paperpilot.pages.dev");
    const paths = Object.keys(fixture.responses);
    expect(paths).toEqual(
      expect.arrayContaining([
        "/themes/themes-manifest.json",
        "/themes/_quality.json",
        "/lineage-quality-v1.json",
        "/themes/flash-attention/lineage.json",
        "/themes/flash-attention/feed.xml",
      ]),
    );
    expect(Object.values(fixture.responses).some((r) => r.status === 404)).toBe(true);
    expect(fixture.conditional.status).toBe(304);
  });

  for (const [path, recorded] of Object.entries(fixture.responses)) {
    it(`${recorded.status} ${path}`, async () => {
      const s = world().server();
      const res = await s.handle(new Request(`${ORIGIN}${path}`));
      expect(res.status).toBe(recorded.status);
      expect(comparable(res.headers)).toEqual(recorded.headers);
      // An ETag where production has one (the value differs: sha256 vs Pages' hash).
      expect(res.headers.has("etag")).toBe(recorded.volatile_present.includes("etag"));
    });
  }

  it("304: every header production sends is there with the same value", async () => {
    const s = world().server();
    const first = await s.handle(new Request(`${ORIGIN}${fixture.conditional.path}`));
    const res = await s.handle(
      new Request(`${ORIGIN}${fixture.conditional.path}`, {
        headers: { "if-none-match": first.headers.get("etag")! },
      }),
    );
    expect(res.status).toBe(304);
    const got = comparable(res.headers);
    for (const [k, v] of Object.entries(fixture.conditional.headers)) expect(got[k], k).toBe(v);
  });

  it("the security headers are exactly the `/*` rule of _headers (csp-hash.ts)", () => {
    const src = readFileSync(
      fileURLToPath(new URL("../../../web/scripts/csp-hash.ts", import.meta.url)),
      "utf-8",
    );
    const block = /const HEADERS_FILE = \[([\s\S]*?)\]\.join/.exec(src)?.[1];
    expect(block).toBeDefined();
    const lines = [...block!.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!);
    const rules = new Map<string, Record<string, string>>();
    let current: Record<string, string> | null = null;
    for (const line of lines) {
      if (line === "") continue;
      if (!line.startsWith(" ")) {
        current = {};
        rules.set(line, current);
      } else {
        const i = line.indexOf(":");
        current![line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
      }
    }
    expect(rules.get("/*")).toEqual({ ...SITE_SECURITY_HEADERS });
    // No other _headers rule matches a served path today (only /_next/static/*).
    expect([...rules.keys()].sort()).toEqual(["/*", "/_next/static/*"]);
  });
});
