// #845: the Container wrapper's output tree (collected after the theme CLI
// ends, PUT through the run-result host): allow-listed regular files only,
// capped, in a fixed order, each with its sha256.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  collectOutputs,
  outputUrl,
  RUN_OUTPUT_LINE_PREFIX,
  RUN_OUTPUT_MAX_FILE_BYTES,
  RUN_OUTPUT_SHA_HEADER,
  uploadOutputs,
} from "../../../src/lineage/theme/containerRunCli.js";

function tree() {
  const root = mkdtempSync(join(tmpdir(), "pp845-"));
  const themeDir = join(root, "data/published/themes/flash-attention");
  mkdirSync(themeDir, { recursive: true });
  const resultPath = join(root, "run", "result.json");
  mkdirSync(join(root, "run"));
  writeFileSync(resultPath, '{"status":"ok"}\n');
  writeFileSync(join(themeDir, "lineage.json"), '{"nodes":[]}\n');
  writeFileSync(join(themeDir, "feed.xml"), "<rss/>\n");
  writeFileSync(join(themeDir, "notes.txt"), "not allow-listed\n");
  writeFileSync(join(themeDir, ".env"), "PAPERPILOT_S2_API_KEY=x\n");
  return { root, themeDir, resultPath };
}
const ok = (path: string) => ({ theme: "Flash Attention", status: "ok", message: `wrote ${path}` });

describe("#845 collectOutputs", () => {
  it("result.json, the written lineage as lineage.json, then allow-listed side files only", () => {
    const { themeDir, resultPath } = tree();
    const files = collectOutputs(resultPath, ok(join(themeDir, "lineage.json")));
    expect(files.map((f) => f.name)).toEqual(["result.json", "lineage.json", "feed.xml"]);
    expect(files[1]?.bytes.toString()).toBe('{"nodes":[]}\n');
  });

  it("a lineage written under another name is still uploaded as lineage.json", () => {
    const { root, resultPath } = tree();
    const out = join(root, "out");
    mkdirSync(out);
    writeFileSync(join(out, "fa.json"), "{}\n");
    const files = collectOutputs(resultPath, ok(join(out, "fa.json")));
    expect(files.map((f) => f.name)).toEqual(["result.json", "lineage.json"]);
  });

  it("a failed run uploads only result.json; no result file → nothing", () => {
    const { themeDir, resultPath } = tree();
    const failed = {
      theme: "x",
      status: "zero_edges",
      message: `wrote ${join(themeDir, "lineage.json")}`,
    };
    expect(collectOutputs(resultPath, failed).map((f) => f.name)).toEqual(["result.json"]);
    expect(collectOutputs(join(themeDir, "missing.json"), null)).toEqual([]);
  });

  it("never follows a symlink and skips a file over the cap", () => {
    const { root, themeDir, resultPath } = tree();
    const secret = join(root, "secret.json");
    writeFileSync(secret, '{"key":"x"}');
    symlinkSync(secret, join(themeDir, "new-papers.json"));
    writeFileSync(join(themeDir, "code-links.json"), Buffer.alloc(RUN_OUTPUT_MAX_FILE_BYTES + 1));
    const names = collectOutputs(resultPath, ok(join(themeDir, "lineage.json"))).map((f) => f.name);
    expect(names).toEqual(["result.json", "lineage.json", "feed.xml"]);
  });
});

describe("#845 uploadOutputs", () => {
  it("PUTs each file to /v1/output/<name> with its sha256, one stdout line each", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(null, { status: 201 });
    }) as unknown as typeof fetch;
    const lines: string[] = [];
    const bytes = Buffer.from('{"nodes":[]}\n');
    const sha = createHash("sha256").update(bytes).digest("hex");
    const report = await uploadOutputs(
      "http://run-result.paperpilot.internal/v1/summary",
      [{ name: "lineage.json", bytes }],
      fakeFetch,
      (l) => lines.push(l),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("http://run-result.paperpilot.internal/v1/output/lineage.json");
    expect(calls[0]?.init.method).toBe("PUT");
    expect(calls[0]?.init.redirect).toBe("manual");
    expect(calls[0]?.init.headers).toEqual({
      "content-type": "application/octet-stream",
      [RUN_OUTPUT_SHA_HEADER]: sha,
    });
    expect(report).toEqual([
      { name: "lineage.json", status: 201, sha256: sha, bytes: bytes.length, attempts: 1 },
    ]);
    expect(lines).toEqual([`${RUN_OUTPUT_LINE_PREFIX}${JSON.stringify(report[0])}\n`]);
  });

  it("a network failure is status null and never throws", async () => {
    const failing = (async () => {
      throw new Error("down");
    }) as unknown as typeof fetch;
    const r = await uploadOutputs(
      "http://run-result.paperpilot.internal/v1/summary",
      [{ name: "result.json", bytes: Buffer.from("{}") }],
      failing,
      () => {},
      { pauseMs: 0, log: () => {} },
    );
    expect(r[0]?.status).toBeNull();
  });

  it("outputUrl keeps the result URL's origin", () => {
    expect(outputUrl("http://run-result.paperpilot.internal/v1/summary", "feed.xml")).toBe(
      "http://run-result.paperpilot.internal/v1/output/feed.xml",
    );
  });
});
