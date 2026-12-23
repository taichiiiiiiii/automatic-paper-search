/**
 * #884 (design 57 §12 PR8c): the text whose sha256 binds a gate verdict to
 * a release manifest's `files`. The gate (node:crypto) and the Publisher DO
 * (crypto.subtle) hash the same text, so the format is pinned here.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { servedFilesDigestText } from "../../src/served-paths/index.js";

const A = "a".repeat(64);
const B = "b".repeat(64);

describe("servedFilesDigestText", () => {
  it("one `<sha256> <path>` line per path, sorted by path, newline-terminated", () => {
    expect(
      servedFilesDigestText({
        "data/published/themes/z/lineage.json": A,
        "data/published/lineage-quality-v1.json": B,
      }),
    ).toBe(
      `${B} data/published/lineage-quality-v1.json\n${A} data/published/themes/z/lineage.json\n`,
    );
    expect(servedFilesDigestText({})).toBe("");
  });

  it("does not depend on insertion order; any byte change changes the digest", () => {
    const h = (files: Record<string, string>) =>
      createHash("sha256").update(servedFilesDigestText(files)).digest("hex");
    const one = { "data/published/themes/a/feed.xml": A, "data/published/themes/b/feed.xml": B };
    const two = { "data/published/themes/b/feed.xml": B, "data/published/themes/a/feed.xml": A };
    expect(h(one)).toBe(h(two));
    expect(h(one)).not.toBe(h({ ...one, "data/published/themes/a/feed.xml": B }));
    expect(h(one)).not.toBe(h({ "data/published/themes/a/feed.xml": A }));
  });

  it("agrees with WebCrypto (the Worker's hash) on the same text", async () => {
    const text = servedFilesDigestText({ "data/published/themes/a/lineage.json": A });
    const web = Buffer.from(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
    ).toString("hex");
    expect(web).toBe(createHash("sha256").update(text).digest("hex"));
  });
});
