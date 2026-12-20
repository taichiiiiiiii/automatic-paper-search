/**
 * Stage 3 contracts (design 57 §6 / §6.1, #784): the Publisher gate ids
 * G1..G10 and where each row of today's data-only validate table (PUB-70,
 * {@link validateDataOnlyCommandsFor}) goes. The Container gate
 * (`gate/gate.ts`, PR5) runs the table's commands by this mapping. The mapping is data so a contract test can check that it
 * covers every row the table returns today (a new row fails the test until
 * it is mapped here and in docs/migration/safety-contracts.md).
 */

import { VITEST_REPORT_NAME } from "./dataMove/rehearse.js";
import {
  AUDIT_LINEAGE_QUALITY_COMMAND,
  AUDIT_THEME_SEEDS_COMMAND,
  type Command,
  dataOnlyCheckCommand,
  isDataOnlyTestCommand,
  noSkipGateCommand,
  SEARCH_INDEX_CHECK_COMMAND,
  sameCommand,
  VALIDATE_BUNDLE_COMMAND,
  WEB_BUILD_COMMAND,
} from "./promoteHooks.js";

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

/**
 * #782 review: rows are recognised by their exact argv (the builders the
 * table itself uses, `promoteHooks.ts`), never by substrings, so a new
 * command that merely mentions a known CLI or the word `vitest` is not
 * silently absorbed by an existing row (the coverage test then fails).
 */
const BASE_ARG_INDEX = 5; // pnpm exec tsx <cli> --base <base> --staged

/** Design 57 §6.1: today's data-only table rows → Publisher gates. */
export const DATA_ONLY_ROW_MAPPING: readonly DataOnlyRowMapping[] = [
  {
    row: 1,
    label: "pnpm --filter @paperpilot/web build",
    destination: PAGES_PREDEPLOY,
    matches: (c) => sameCommand(c, WEB_BUILD_COMMAND),
  },
  {
    row: 2,
    label: "dataOnlyCheckCli --base <base> --staged",
    destination: ["G1", "G2", "G3"],
    matches: (c) => sameCommand(c, dataOnlyCheckCommand(c[BASE_ARG_INDEX] ?? "")),
  },
  {
    row: 3,
    label: "selected vitest (selectDataOnlyTests)",
    destination: ["G8"],
    matches: (c) => isDataOnlyTestCommand(c),
  },
  {
    row: 4,
    label: "cli.ts no-skip-gate",
    destination: ["G9"],
    matches: (c) => sameCommand(c, noSkipGateCommand(noSkipGatePackages(c))),
  },
  {
    row: 5,
    label: "auditThemeSeedsCli",
    destination: ["G6"],
    matches: (c) => sameCommand(c, AUDIT_THEME_SEEDS_COMMAND),
  },
  {
    row: 6,
    label: "auditLineageQualityCli",
    destination: ["G6", "G4"],
    matches: (c) => sameCommand(c, AUDIT_LINEAGE_QUALITY_COMMAND),
  },
  {
    row: 7,
    label: "searchIndexCli --check",
    destination: ["G6"],
    matches: (c) => sameCommand(c, SEARCH_INDEX_CHECK_COMMAND),
  },
  {
    row: 8,
    label: "cli.ts validate bundle apps/web/out",
    destination: PAGES_PREDEPLOY,
    matches: (c) => sameCommand(c, VALIDATE_BUNDLE_COMMAND),
  },
];

/** The packages a no-skip-gate command reads reports of (`<pkg>/<report>` → `<pkg>`). */
function noSkipGatePackages(c: Command): string[] {
  const suffix = `/${VITEST_REPORT_NAME}`;
  return c.slice(5).map((a) => (a.endsWith(suffix) ? a.slice(0, -suffix.length) : `\0${a}`));
}

/** The mapping row of one data-only table command (undefined = unmapped). */
export function mappingRowOf(cmd: Command): DataOnlyRowMapping | undefined {
  return DATA_ONLY_ROW_MAPPING.find((m) => m.matches(cmd));
}
