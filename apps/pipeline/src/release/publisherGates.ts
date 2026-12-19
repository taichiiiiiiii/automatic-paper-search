/**
 * Stage 3 contracts (design 57 §6 / §6.1, #784): the Publisher gate ids
 * G1..G10 and where each row of today's data-only validate table (PUB-70,
 * {@link validateDataOnlyCommandsFor}) goes. Nothing runs these yet: the
 * gate CLI is PR5. The mapping is data so a contract test can check that it
 * covers every row the table returns today (a new row fails the test until
 * it is mapped here and in docs/migration/safety-contracts.md).
 */

import type { Command } from "./promoteHooks.js";

/** The Publisher gates, in run order (design 57 §6). */
export const PUBLISHER_GATES = [
  { id: "G1", name: "候補の形" },
  { id: "G2", name: "スキーマとテーマの契約" },
  { id: "G3", name: "publish guard" },
  { id: "G4", name: "監査済み 4 テーマ" },
  { id: "G5", name: "集計の作り直し" },
  { id: "G6", name: "監査" },
  { id: "G7", name: "as_of" },
  { id: "G8", name: "データのテスト" },
  { id: "G9", name: "no-skip" },
  { id: "G10", name: "木の同一" },
] as const;

export type PublisherGateId = (typeof PUBLISHER_GATES)[number]["id"];

/** Off the R2 gate and before the `pages.yml` deploy instead (D-56-13 ★a, PUB-CF-2). */
export const PAGES_PREDEPLOY = "pages-predeploy" as const;

export interface DataOnlyRowMapping {
  /** 1-based row number of the design 57 §6.1 table (= safety-contracts.md mapping table). */
  row: number;
  /** Short label of today's command. */
  label: string;
  /** Where the row goes in stage 3+. */
  destination: readonly PublisherGateId[] | typeof PAGES_PREDEPLOY;
  /** True when `cmd` (one command of the data-only table) belongs to this row. */
  matches: (cmd: Command) => boolean;
}

const has = (cmd: Command, token: string): boolean => cmd.includes(token);

/** Design 57 §6.1: today's data-only table rows → Publisher gates. */
export const DATA_ONLY_ROW_MAPPING: readonly DataOnlyRowMapping[] = [
  {
    row: 1,
    label: "pnpm --filter @paperpilot/web build",
    destination: PAGES_PREDEPLOY,
    matches: (c) => has(c, "--filter") && has(c, "@paperpilot/web") && has(c, "build"),
  },
  {
    row: 2,
    label: "dataOnlyCheckCli --base <base> --staged",
    destination: ["G1", "G2", "G3"],
    matches: (c) => has(c, "apps/pipeline/src/release/dataOnlyCheckCli.ts"),
  },
  {
    row: 3,
    label: "selected vitest (selectDataOnlyTests)",
    destination: ["G8"],
    matches: (c) => has(c, "vitest"),
  },
  {
    row: 4,
    label: "cli.ts no-skip-gate",
    destination: ["G9"],
    matches: (c) => has(c, "apps/pipeline/src/release/cli.ts") && has(c, "no-skip-gate"),
  },
  {
    row: 5,
    label: "auditThemeSeedsCli",
    destination: ["G6"],
    matches: (c) => has(c, "apps/pipeline/src/lineage/theme/auditThemeSeedsCli.ts"),
  },
  {
    row: 6,
    label: "auditLineageQualityCli",
    destination: ["G6", "G4"],
    matches: (c) => has(c, "apps/pipeline/src/lineage/quality/auditLineageQualityCli.ts"),
  },
  {
    row: 7,
    label: "searchIndexCli --check",
    destination: ["G6"],
    matches: (c) =>
      has(c, "apps/pipeline/src/release/derived/searchIndexCli.ts") && has(c, "--check"),
  },
  {
    row: 8,
    label: "cli.ts validate bundle apps/web/out",
    destination: PAGES_PREDEPLOY,
    matches: (c) =>
      has(c, "apps/pipeline/src/release/cli.ts") && has(c, "validate") && has(c, "bundle"),
  },
];
