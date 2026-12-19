/**
 * design 57 §3.4 (B1, #785): `computeThemeQualityCli --now <as_of>` pins
 * `_quality.json`'s `generated_at`, so the same input gives the same bytes
 * whatever the wall clock. Without `--now` the old wall-clock behaviour stays.
 */
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  parseArgs,
  runCli,
  runComputeThemeQualityCli,
} from "../../../src/lineage/theme/computeThemeQualityCli.js";
import { CliUsageError } from "../../../src/shared/cli/argparse.js";

// Generous for loaded CI runners (the default 5 s timed out a sibling test).
vi.setConfig({ testTimeout: 30_000 });

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..");
const THEMES = [
  "flash-attention",
  "graph-neural-network",
  "mixture-of-experts",
  "vision-transformer",
];
const AS_OF = "2026-12-21T10:03:00Z";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "theme-quality-now-"));
  for (const slug of THEMES) {
    mkdirSync(join(dir, slug));
    copyFileSync(
      join(REPO, "data/published/themes", slug, "lineage.json"),
      join(dir, slug, "lineage.json"),
    );
  }
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const out = () => readFileSync(join(dir, "_quality.json"));

describe("computeThemeQualityCli --now", () => {
  it("same input, same --now → byte-identical _quality.json even when the clock moves", () => {
    vi.setSystemTime(new Date("2026-12-21T10:04:00.123Z"));
    expect(runComputeThemeQualityCli(dir, parseArgs(["--now", AS_OF]))).toBe(0);
    const first = out();
    vi.setSystemTime(new Date("2027-01-05T23:59:59.999Z"));
    expect(runComputeThemeQualityCli(dir, parseArgs(["--now", AS_OF]))).toBe(0);
    expect(out().equals(first)).toBe(true);
    expect(JSON.parse(first.toString("utf8")).generated_at).toBe("2026-12-21T10:03:00+00:00");
  });

  it("without --now generated_at is the wall clock (pre-#785 behaviour, kept)", () => {
    vi.setSystemTime(new Date("2026-12-21T10:04:00.123Z"));
    runComputeThemeQualityCli(dir, parseArgs([]));
    const a = out();
    vi.setSystemTime(new Date("2026-12-21T11:00:00Z"));
    runComputeThemeQualityCli(dir, parseArgs([]));
    expect(out().equals(a)).toBe(false);
    expect(JSON.parse(a.toString("utf8")).generated_at).toBe("2026-12-21T10:04:00.123000+00:00");
  });

  it("only the timestamp differs between --now and the wall clock", () => {
    vi.setSystemTime(new Date("2026-12-21T10:04:00Z"));
    runComputeThemeQualityCli(dir, parseArgs(["--now", AS_OF]));
    const pinned = JSON.parse(out().toString("utf8"));
    runComputeThemeQualityCli(dir, parseArgs([]));
    const wall = JSON.parse(out().toString("utf8"));
    expect({ ...pinned, generated_at: null }).toEqual({ ...wall, generated_at: null });
  });

  it("rejects a malformed or timezone-less --now (exit 2) and unknown flags", () => {
    expect(() => parseArgs(["--now", "2026-12-21T10:03:00"])).toThrow(CliUsageError);
    expect(() => parseArgs(["--now", "yesterday"])).toThrow(CliUsageError);
    expect(() => parseArgs(["--when", AS_OF])).toThrow(CliUsageError);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(runCli(["--now", "nope"])).toBe(2);
    expect(parseArgs(["--now", "2026-12-21T10:03:00+00:00"]).now?.toISOString()).toBe(
      "2026-12-21T10:03:00.000Z",
    );
  });
});
