/**
 * #766: a cancelled / timed-out Actions step sends SIGINT / SIGTERM, which
 * skips the "exit" handlers by default — the stage 1 measurement's two
 * cancelled runs lost their `global pacer stats:` line. The process gate
 * now writes it on those signals too and exits with the usual code.
 * Runs a real child process (tsx); no network (nothing is acquired).
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const CLIENT = fileURLToPath(
  new URL("../../../src/lineage/shared/pacerClient.ts", import.meta.url),
);
const PIPELINE = fileURLToPath(new URL("../../../", import.meta.url));

function runWith(signal: "SIGTERM" | "SIGINT"): { status: number | null; stderr: string } {
  const dir = mkdtempSync(join(tmpdir(), "pacer-signal-"));
  try {
    const script = join(dir, "child.mts");
    writeFileSync(
      script,
      `import { processPacerGate } from ${JSON.stringify(CLIENT)};\n` +
        "const gate = processPacerGate();\n" +
        "if (gate === null) process.exit(9);\n" +
        `process.kill(process.pid, ${JSON.stringify(signal)});\n` +
        "setTimeout(() => process.exit(0), 10_000);\n",
    );
    const r = spawnSync(process.execPath, ["--import", "tsx", script], {
      cwd: PIPELINE,
      env: {
        PATH: process.env.PATH ?? "",
        PAPERPILOT_PACER_URL: "https://pacer.invalid",
        PAPERPILOT_PACER_TOKEN: "signal-test-token",
        PAPERPILOT_PACER_LANE: "background",
      },
      encoding: "utf8",
      timeout: 60_000,
    });
    return { status: r.status, stderr: r.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("#766: the stats line survives a cancel", () => {
  for (const [signal, code] of [
    ["SIGTERM", 143],
    ["SIGINT", 130],
  ] as const) {
    it(`${signal}: one stats line, exit ${code}, never the token`, () => {
      const r = runWith(signal);
      expect(r.status).toBe(code);
      const lines = r.stderr.split("\n").filter((l) => l.startsWith("global pacer stats:"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("lane=background");
      expect(r.stderr).not.toContain("signal-test-token");
    }, 60_000);
  }
});
