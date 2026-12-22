// #845: the shadow parity comparator (Container R2 tree vs a GitHub build).
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { compareShadowBuild } from "../../src/parity/shadowParity.js";
import { main } from "../../src/parity/shadowParityCli.js";
import {
  faText,
  GUARD_AUDIT_FIXTURES,
  GUARD_POLICY,
} from "../lineage/theme/publishGuardFixtures.js";

// The test copy of the audited Flash Attention lineage (never the published
// data: this test must not join the data-only test set).
const FA = Buffer.from(faText());
const NOW = () => new Date("2026-10-12T12:00:00Z");

type Lineage = {
  meta: Record<string, unknown>;
  nodes: Array<Record<string, unknown>>;
  edges: Array<Record<string, unknown>>;
};
const parsed = () => JSON.parse(FA.toString("utf-8")) as Lineage;
const write = (dir: string, name: string, data: string | Buffer) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), data);
};
const ser = (d: unknown) => `${JSON.stringify(d, null, 2)}\n`;

function pair(mutate?: (d: Lineage) => void) {
  const root = mkdtempSync(join(tmpdir(), "pp845p-"));
  const github = join(root, "github");
  const container = join(root, "container");
  write(github, "lineage.json", FA);
  const d = parsed();
  if (mutate) mutate(d);
  write(container, "lineage.json", mutate ? ser(d) : FA);
  return { root, github, container };
}
const opts = { policyPath: null, fixturesPath: null };

describe("#845 compareShadowBuild", () => {
  it("identical bytes → identical", () => {
    const p = pair();
    const r = compareShadowBuild({ ...opts, github: p.github, container: p.container });
    expect(r.verdict).toBe("identical");
    expect(r.lineage.byteEqual).toBe(true);
    expect(r.lineage.nodes.onlyGithub).toEqual([]);
    expect(r.lineage.strongEdges.github).toBe(r.lineage.strongEdges.container);
  });

  it("only meta.generated_at differs → equal_except_generated_at (exit 0)", () => {
    const p = pair((d) => {
      d.meta.generated_at = "2099-01-01T00:00:00Z";
    });
    const r = compareShadowBuild({ ...opts, github: p.github, container: p.container });
    expect(r.verdict).toBe("equal_except_generated_at");
    expect(r.lineage.byteEqual).toBe(false);
    expect(r.lineage.metaKeysDiffering).toEqual([]);
  });

  it("reports node, edge, relation and strong-edge differences", () => {
    const base = parsed();
    const plain = base.edges.findIndex(
      (e) => !["contrasts", "supersedes", "extends", "successor"].includes(String(e.relation)),
    );
    const e = base.edges[plain] as Record<string, unknown>;
    const dropped = String(base.nodes[base.nodes.length - 1]?.id);
    const p = pair((d) => {
      (d.edges[plain] as Record<string, unknown>).relation = "extends";
      d.nodes.pop();
      d.meta.depth = 9;
    });
    const r = compareShadowBuild({ ...opts, github: p.github, container: p.container });
    expect(r.verdict).toBe("differs");
    expect(r.lineage.nodes.onlyGithub).toEqual([dropped]);
    const pairKey = `${String(e.src)}->${String(e.dst)}`;
    expect(r.lineage.edges.onlyContainer).toEqual([`${pairKey}:extends`]);
    expect(r.lineage.relationChanged).toEqual([`${pairKey}: ${String(e.relation)} → extends`]);
    expect(r.lineage.strongEdges.onlyContainer).toEqual([`${pairKey}:extends`]);
    expect(r.lineage.strongEdges.onlyGithub).toEqual([]);
    expect(r.lineage.metaKeysDiffering).toEqual(["depth"]);
  });

  it("checks downloaded files against the manifest's sha256", () => {
    const p = pair();
    const sha = createHash("sha256").update(FA).digest("hex");
    write(
      p.container,
      "manifest.json",
      ser({
        files: [
          { name: "lineage.json", sha256: sha },
          { name: "result.json", sha256: "0" },
        ],
      }),
    );
    let r = compareShadowBuild({ ...opts, github: p.github, container: p.container });
    expect(r.manifest).toMatchObject({ checked: 1, mismatched: [], missing: ["result.json"] });
    write(
      p.container,
      "manifest.json",
      ser({ files: [{ name: "lineage.json", sha256: "0".repeat(64) }] }),
    );
    r = compareShadowBuild({ ...opts, github: p.github, container: p.container });
    expect(r.manifest?.mismatched).toEqual(["lineage.json"]);
  });

  it("compares side files present on both sides and result.json's status", () => {
    const p = pair();
    write(p.github, "feed.xml", "<rss>a</rss>");
    write(p.container, "feed.xml", "<rss>b</rss>");
    write(p.github, "new-papers.json", "{}");
    write(p.github, "result.json", '{"status":"ok","message":"wrote /home/runner/x"}');
    write(p.container, "result.json", '{"status":"ok","message":"wrote /app/data/x"}');
    const r = compareShadowBuild({ ...opts, github: p.github, container: p.container });
    expect(r.sideFiles).toEqual([
      { name: "new-papers.json", equal: null, note: "github only" },
      { name: "feed.xml", equal: false },
    ]);
    expect(r.resultStatus).toEqual({ github: "ok", container: "ok" });
    expect(r.verdict).toBe("differs");
  });
});

describe("#845 shadowParityCli", () => {
  const io = () => {
    const out: string[] = [];
    const err: string[] = [];
    return { out, err, io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) } };
  };

  it("exit 0 / 1 / 2 / 3 and the JSON report", () => {
    const same = pair();
    const a = io();
    const report = join(same.root, "r.json");
    expect(
      main(
        [
          "--github",
          same.github,
          "--container",
          same.container,
          "--report",
          report,
          "--no-fixtures",
        ],
        a.io,
      ),
    ).toBe(0);
    expect(a.out.join("")).toContain("shadow parity: identical");
    expect(JSON.parse(readFileSync(report, "utf-8")).schema).toBe("shadow-parity-report-v1");

    const diff = pair((d) => {
      d.nodes.pop();
    });
    expect(main(["--github", diff.github, "--container", diff.container], io().io)).toBe(1);

    const bad = io();
    expect(main(["--github", "/nonexistent-845", "--container", same.container], bad.io)).toBe(2);
    expect(bad.err.join("")).toContain("does not exist");
    expect(main(["--github", same.github], io().io)).toBe(2);

    write(
      same.container,
      "manifest.json",
      ser({ files: [{ name: "lineage.json", sha256: "0".repeat(64) }] }),
    );
    expect(main(["--github", same.github, "--container", same.container], io().io)).toBe(3);
  });

  it("--policy / --fixtures: an audited theme's gate tier is shown for both sides", () => {
    const p = pair((d) => {
      d.meta.generated_at = "2099-01-01T00:00:00Z";
    });
    const r = compareShadowBuild({
      github: p.github,
      container: p.container,
      policyPath: GUARD_POLICY,
      fixturesPath: GUARD_AUDIT_FIXTURES,
      now: NOW,
    });
    // the audited bytes stay audited; any other bytes need a re-audit
    expect(r.lineage.gate).toMatchObject({
      github: { tier: "audited", nodes: 14, edges: 46 },
      container: { tier: "blocked" },
      same: false,
    });
    const a = io();
    main(
      [
        "--github",
        p.github,
        "--container",
        p.container,
        "--policy",
        GUARD_POLICY,
        "--fixtures",
        GUARD_AUDIT_FIXTURES,
      ],
      a.io,
    );
    expect(a.out.join("")).toMatch(/gate: github \w+ .* container blocked/);
  });
});
