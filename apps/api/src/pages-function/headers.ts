/**
 * PUB-CF-6 (design 56 §6.1, design 57 §12 PR7, #800): the headers the
 * Pages Function puts on the served-path responses. Pages' `_headers` does
 * NOT apply to Function responses, so the Function re-sets the same values
 * the static responses carry today.
 *
 * Measured from production (https://paperpilot.pages.dev, 2026-12-20,
 * test/pages-function/fixtures/prod-static-headers.json):
 * - 200: `content-type` by extension (`application/json`, `application/xml`
 *   for `feed.xml`), `access-control-allow-origin: *`, `cache-control:
 *   public, max-age=0, must-revalidate`, an ETag, plus the site-wide
 *   security headers of the `/*` rule `apps/web/scripts/csp-hash.ts`
 *   writes to `_headers`;
 * - 304 (If-None-Match): CORS, nosniff and the security headers;
 * - 404: `text/html; charset=utf-8`, `cache-control: no-store`, CORS and
 *   the security headers.
 * The test pins these against the recorded fixture AND against the
 * `_headers` source, so a change on either side fails it.
 */

/** The `/*` rule of `_headers` (apps/web/scripts/csp-hash.ts `HEADERS_FILE`). */
export const SITE_SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "content-security-policy": "frame-ancestors 'self'",
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
});

/** Pages' defaults for a static data file (not in `_headers`). */
export const STATIC_DATA_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "access-control-allow-origin": "*",
  "cache-control": "public, max-age=0, must-revalidate",
});

/** Content type Pages derives from the extension of a served file. */
export function contentTypeForServedUrl(path: string): string {
  return path.endsWith(".xml") ? "application/xml" : "application/json";
}

function build(...parts: Record<string, string>[]): Headers {
  const h = new Headers();
  for (const part of parts) for (const [k, v] of Object.entries(part)) h.set(k, v);
  return h;
}

export function okHeaders(urlPath: string, etag: string): Headers {
  return build(
    { "content-type": contentTypeForServedUrl(urlPath) },
    STATIC_DATA_HEADERS,
    SITE_SECURITY_HEADERS,
    { etag },
  );
}

export function notModifiedHeaders(etag: string): Headers {
  return build({ "access-control-allow-origin": "*" }, SITE_SECURITY_HEADERS, {
    etag,
    "cache-control": STATIC_DATA_HEADERS["cache-control"]!,
  });
}

export function notFoundHeaders(): Headers {
  return build(
    { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    { "access-control-allow-origin": "*" },
    SITE_SECURITY_HEADERS,
  );
}

/** The pointer/manifest/object could not be read: never cached. */
export function unavailableHeaders(): Headers {
  return build(
    {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "retry-after": "5",
    },
    { "access-control-allow-origin": "*" },
    SITE_SECURITY_HEADERS,
  );
}
