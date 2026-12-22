// #847: with a manifest, the comparator trusts only files the manifest
// LISTS (the Worker lists completed writes only): the lineage must be
// listed, so must every other downloaded allow-listed file — else exit 3.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { compareShadowBuild } from "../../src/parity/shadowParity.js";
import { main } from "../../src/parity/shadowParityCli.js";
import { faText } from "../lineage/theme/publishGuardFixtures.js";

const FA = Buffer.from(faText());
const RESULT = Buffer.from('{"status":"ok","message":"wrote /app/x"}\n');
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const ser = (d: unknown) => `${JSON.stringify(d, null, 2)}\n`;
const opts = { policyPath: null, fixturesPath: null };
const quiet = { out: () => {}, err: () => {} };

function pair() {
  const root = mkdtempSync(join(tmpdir(), "pp847p-"));
  const github = join(root, "github");
  const container = join(root, "container");
  for (const d of [github, container]) {
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "lineage.json"), FA);
  }
  return { root, github, container };
}
const manifest = (dir: string, files: Array<{ name: string; sha256: string }>) =>
  writeFileSync(join(dir, "manifest.json"), ser({ files }));
const run = (p: { github: string; container: string }) =>
  main(["--github", p.github, "--container", p.container, "--no-fixtures"], quiet);

describe("#847 manifest coverage", () => {
  it("a manifest that does not list lineage.json → unlisted, exit 3", () => {
    const p = pair();
    writeFileSync(join(p.container, "result.json"), RESULT);
    manifest(p.container, [{ name: "result.json", sha256: sha(RESULT) }]);
    const r = compareShadowBuild({ ...opts, github: p.github, container: p.container });
    expect(r.manifest?.unlisted).toEqual(["lineage.json"]);
    expect(r.manifest?.mismatched).toEqual([]);
    expect(run(p)).toBe(3);
  });

  it("a downloaded result.json / side file the manifest does not list → exit 3", () => {
    for (const extra of ["result.json", "feed.xml"]) {
      const p = pair();
      writeFileSync(join(p.container, extra), extra === "feed.xml" ? "<rss/>" : RESULT);
      if (extra === "feed.xml") writeFileSync(join(p.github, extra), "<rss/>");
      manifest(p.container, [{ name: "lineage.json", sha256: sha(FA) }]);
      const r = compareShadowBuild({ ...opts, github: p.github, container: p.container });
      expect(r.manifest?.unlisted).toEqual([extra]);
      expect(run(p)).toBe(3);
    }
  });

  it("everything downloaded is listed and matches → exit 0 (a listed file not downloaded is fine)", () => {
    const p = pair();
    writeFileSync(join(p.container, "result.json"), RESULT);
    manifest(p.container, [
      { name: "lineage.json", sha256: sha(FA) },
      { name: "result.json", sha256: sha(RESULT) },
      { name: "feed.xml", sha256: sha("<rss/>") },
    ]);
    const r = compareShadowBuild({ ...opts, github: p.github, container: p.container });
    expect(r.manifest).toMatchObject({
      checked: 2,
      mismatched: [],
      missing: ["feed.xml"],
      unlisted: [],
    });
    expect(run(p)).toBe(0);
  });

  it("a Container lineage given as a file of another name is checked as the manifest's lineage.json", () => {
    const p = pair();
    const other = join(p.root, "c2");
    mkdirSync(other);
    writeFileSync(join(other, "fa.json"), FA);
    manifest(other, [{ name: "lineage.json", sha256: sha(FA) }]);
    const r = compareShadowBuild({ ...opts, github: p.github, container: join(other, "fa.json") });
    expect(r.manifest).toMatchObject({ checked: 1, mismatched: [], missing: [], unlisted: [] });
    manifest(other, [{ name: "lineage.json", sha256: "0".repeat(64) }]);
    expect(
      main(["--github", p.github, "--container", join(other, "fa.json"), "--no-fixtures"], quiet),
    ).toBe(3);
  });

  it("without a manifest nothing changes (exit 0 on identical bytes)", () => {
    expect(run(pair())).toBe(0);
  });
});
