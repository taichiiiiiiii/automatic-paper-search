/**
 * Design 57 §12 PR1 (#784): the stage-3 safety-contract rows exist, every
 * current PUB row has a stage-3 destination, and the design 57 §6.1 mapping
 * covers every row of today's data-only validate table (PUB-70). A new row
 * in that table fails here until it is mapped in `publisherGates.ts` and in
 * docs/migration/safety-contracts.md.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getRepoRoot } from "@paperpilot/core";
import { describe, expect, it } from "vitest";
import { validateDataOnlyCommandsFor } from "../../src/release/promoteHooks.js";
import {
  DATA_ONLY_ROW_MAPPING,
  PAGES_PREDEPLOY,
  PUBLISHER_GATES,
} from "../../src/release/publisherGates.js";

const ROOT = getRepoRoot();
const DOC = readFileSync(join(ROOT, "docs/migration/safety-contracts.md"), "utf-8");
const DESIGN57 = readFileSync(
  join(ROOT, "docs/design/57-cloudflare-stage3-ingest-gate-release.md"),
  "utf-8",
);

/** Text from the heading line `heading` up to the next heading of the same or a higher level. */
function section(text: string, heading: string): string {
  const lines = text.split("\n");
  const start = lines.indexOf(heading);
  expect(start, heading).toBeGreaterThanOrEqual(0);
  const level = (heading.match(/^#+/)?.[0] ?? "").length;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    const m = lines[i]?.match(/^(#+) /);
    if (m && (m[1]?.length ?? 0) <= level) {
      end = i;
      break;
    }
  }
  return lines.slice(start + 1, end).join("\n");
}

/** Cells of every markdown table row whose first cell matches `first`. */
function rows(text: string, first: RegExp): string[][] {
  return text
    .split("\n")
    .filter((l) => l.startsWith("| "))
    .map((l) =>
      l
        .slice(1, -1)
        .split(" | ")
        .map((c) => c.trim()),
    )
    .filter((cells) => first.test(cells[0] ?? ""));
}

const PUB_SECTION = section(DOC, "## 公開・promotion（promoter / 検証スクリプト / workflow）");
const STAGE3 = section(
  PUB_SECTION,
  "### 段階 3 以降（Cloudflare の公開、PUB-CF。design 56 §2.1・design 57、#784）",
);
const CURRENT_TABLE = PUB_SECTION.slice(0, PUB_SECTION.indexOf("\n### "));

describe("PUB-CF rows (design 56 §2.1, design 57)", () => {
  it("PUB-CF-1..6 exist exactly once each, and no other PUB-CF id is used", () => {
    const ids = rows(section(STAGE3, "#### PUB-CF の行"), /^PUB-CF-\d+$/).map((c) => c[0]);
    expect(ids).toEqual(["PUB-CF-1", "PUB-CF-2", "PUB-CF-3", "PUB-CF-4", "PUB-CF-5", "PUB-CF-6"]);
    const everywhere = new Set(DOC.match(/PUB-CF-\d+/g));
    expect([...everywhere].sort()).toEqual(ids);
    for (const id of DESIGN57.match(/PUB-CF-\d+/g) ?? []) expect(ids).toContain(id);
  });

  it("every PUB-CF row fills every column", () => {
    for (const cells of rows(section(STAGE3, "#### PUB-CF の行"), /^PUB-CF-\d+$/)) {
      expect(cells, cells[0]).toHaveLength(5);
      for (const c of cells) expect(c.length, cells[0]).toBeGreaterThan(0);
    }
  });

  it("PUB-CF-3 carries the #782 review obligations S1-S4 and S6", () => {
    const row = rows(section(STAGE3, "#### PUB-CF の行"), /^PUB-CF-3$/)[0]?.join(" ") ?? "";
    for (const s of ["S1", "S2", "S3", "S4", "S6"]) expect(row, s).toContain(`（${s}）`);
  });
});

describe("current PUB rows → stage 3+ (design 56 §2.1)", () => {
  it("every PUB row of the current table has exactly one destination row", () => {
    const current = rows(CURRENT_TABLE, /^PUB-\d+$/).map((c) => c[0]);
    expect(current.length).toBeGreaterThanOrEqual(72);
    expect(new Set(current).size).toBe(current.length);
    const mapped = rows(section(STAGE3, "#### 今の PUB 行の行き先（段階 3 以降）"), /^PUB-\d+$/);
    expect(mapped.map((c) => c[0])).toEqual(current);
    for (const cells of mapped) {
      expect(cells, cells[0]).toHaveLength(3);
      expect(cells[1]?.length, cells[0]).toBeGreaterThan(0);
      expect(cells[2]?.length, cells[0]).toBeGreaterThan(0);
    }
  });

  it("no destination is left undecided (#782: PUB-07 / PUB-19 were decided in PR5, #796)", () => {
    const mapped = rows(section(STAGE3, "#### 今の PUB 行の行き先（段階 3 以降）"), /^PUB-\d+$/);
    for (const cells of mapped) {
      expect(cells[2], cells[0]).not.toMatch(
        /PR5\s*で決め|PR5（ゲートの CLI）で決め|で決めて本表に書く/,
      );
    }
    const byId = new Map(mapped.map((c) => [c[0], c[2] ?? ""]));
    expect(byId.get("PUB-07")).toContain("G1");
    expect(byId.get("PUB-19")).toContain("changed: false");
  });

  it("destinations only cite PUB-CF rows that exist", () => {
    const mappedText = section(STAGE3, "#### 今の PUB 行の行き先（段階 3 以降）");
    for (const id of mappedText.match(/PUB-CF-\d+/g) ?? []) {
      expect(Number(id.slice("PUB-CF-".length)), id).toBeLessThanOrEqual(6);
    }
    const pub70 = rows(mappedText, /^PUB-70$/)[0]?.[2] ?? "";
    expect(pub70).toContain("PUB-CF-1");
    expect(pub70).toContain("PUB-CF-2");
  });
});

describe("design 57 §6.1: the data-only table (PUB-70) → gates", () => {
  const gateIds = PUBLISHER_GATES.map((g) => g.id);
  const table = validateDataOnlyCommandsFor(ROOT, "a".repeat(40));

  it("gate ids are G1..G10 in order, the same set design 57 §6 defines", () => {
    expect(gateIds).toEqual(Array.from({ length: 10 }, (_, i) => `G${i + 1}`));
    const designGates = rows(section(DESIGN57, "## 6. ゲート（Container、PUB-CF-1・2）"), /^G\d+$/);
    expect(designGates.map((c) => c[0])).toEqual(gateIds);
  });

  it("every command of today's table matches exactly one mapping row", () => {
    expect(table.length).toBeGreaterThanOrEqual(8);
    for (const cmd of table) {
      const hits = DATA_ONLY_ROW_MAPPING.filter((m) => m.matches(cmd)).map((m) => m.row);
      expect(hits, cmd.join(" ")).toHaveLength(1);
    }
  });

  it("every mapping row covers at least one command, in the table's order", () => {
    const order = table.map((cmd) => DATA_ONLY_ROW_MAPPING.find((m) => m.matches(cmd))?.row);
    for (const m of DATA_ONLY_ROW_MAPPING) expect(order, m.label).toContain(m.row);
    const firstSeen = order.filter((r, i) => order.indexOf(r) === i);
    expect(firstSeen).toEqual(DATA_ONLY_ROW_MAPPING.map((m) => m.row));
    expect(DATA_ONLY_ROW_MAPPING.map((m) => m.row)).toEqual(
      DATA_ONLY_ROW_MAPPING.map((_, i) => i + 1),
    );
  });

  it("rows are matched by exact command shape, never by substrings (#782)", () => {
    const near: string[][] = [
      ["pnpm", "exec", "vitest", "run", "x.test.ts"],
      ["pnpm", "--dir", "apps/other", "exec", "vitest", "run", "x.test.ts", "--reporter=default"],
      [
        "pnpm",
        "exec",
        "tsx",
        "apps/pipeline/src/release/dataOnlyCheckCli.ts",
        "--base",
        "a",
        "--staged",
        "--x",
      ],
      [
        "pnpm",
        "exec",
        "tsx",
        "apps/pipeline/src/release/cli.ts",
        "no-skip-gate",
        "apps/web/other.json",
      ],
      ["pnpm", "exec", "tsx", "apps/pipeline/src/lineage/theme/auditThemeSeedsCli.ts", "--extra"],
      ["pnpm", "--filter", "@paperpilot/web", "build", "--profile"],
      ["echo", "apps/pipeline/src/release/cli.ts", "validate", "bundle"],
    ];
    for (const cmd of near) {
      expect(
        DATA_ONLY_ROW_MAPPING.filter((m) => m.matches(cmd)).map((m) => m.row),
        cmd.join(" "),
      ).toEqual([]);
    }
  });

  it("destinations are gates or the pages.yml pre-deploy (PUB-CF-2)", () => {
    for (const m of DATA_ONLY_ROW_MAPPING) {
      if (m.destination === PAGES_PREDEPLOY) continue;
      expect(m.destination.length, m.label).toBeGreaterThan(0);
      for (const g of m.destination) expect(gateIds, m.label).toContain(g);
    }
    // D-56-13 ★a: the web build and the bundle validation leave the R2 gate.
    const predeploy = DATA_ONLY_ROW_MAPPING.filter((m) => m.destination === PAGES_PREDEPLOY);
    expect(predeploy.map((m) => m.row)).toEqual([1, 8]);
  });

  it("safety-contracts.md lists the same rows and destinations as the code", () => {
    const doc = rows(
      section(STAGE3, "#### data-only 表（PUB-70）の行 → ゲート（design 57 §6.1）"),
      /^\d+$/,
    );
    expect(doc.map((c) => ({ row: Number(c[0]), destination: c[2] }))).toEqual(
      DATA_ONLY_ROW_MAPPING.map((m) => ({
        row: m.row,
        destination: m.destination === PAGES_PREDEPLOY ? PAGES_PREDEPLOY : m.destination.join(", "),
      })),
    );
  });

  it("design 57 §6.1 has one row per mapping row", () => {
    const design = rows(
      section(DESIGN57, "### 6.1 今の data-only 表（PUB-70）との対応（B4）"),
      /^\d+\. /,
    );
    expect(design.map((c) => Number.parseInt(c[0] ?? "", 10))).toEqual(
      DATA_ONLY_ROW_MAPPING.map((m) => m.row),
    );
  });
});
