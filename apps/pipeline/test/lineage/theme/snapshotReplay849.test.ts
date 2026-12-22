/**
 * #849: the Container wrapper's snapshot-replay mode, `--now`, the wrapper's
 * own env never reaching the CLI's behaviour flags, and the comparator's
 * byte-parity mode.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  behaviourFlags,
  OFFLINE_REPLAY_ENV,
  SNAPSHOT_SCHEMA,
} from "../../../src/lineage/shared/offlineReplay.js";
import { packSnapshot } from "../../../src/lineage/shared/snapshotArchive.js";
import {
  normalizeThemeArgv,
  parseArgs,
  parseNowArg,
  runThemeCli,
} from "../../../src/lineage/theme/cli.js";
import {
  buildRunSummary,
  childEnv,
  RUN_RESULT_URL_ENV,
  RUN_SNAPSHOT_PATH,
  RUN_SNAPSHOT_SHA_ENV,
  restoreSnapshot,
  snapshotSha,
} from "../../../src/lineage/theme/containerRunCli.js";
import { splitArgv } from "../../../src/lineage/theme/snapshotReplayCli.js";
import type { ShadowParityReport } from "../../../src/parity/shadowParity.js";
import { exitCodeFor } from "../../../src/parity/shadowParityCli.js";

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "pp-849-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const RESULT_URL = "http://run-result.paperpilot.internal/v1/summary";

describe("#849: the wrapper's own env never reaches the CLI", () => {
  it("strips PAPERPILOT_RUN_* / PAPERPILOT_OFFLINE_*, adds the replay dir", () => {
    const env = {
      PATH: "/bin",
      PAPERPILOT_ARXIV_HTML: "on",
      [RUN_RESULT_URL_ENV]: RESULT_URL,
      [RUN_SNAPSHOT_SHA_ENV]: "a".repeat(64),
      PAPERPILOT_OFFLINE_CAPTURE: "/tmp/should-not-pass",
    };
    expect(childEnv(env, null)).toEqual({ PATH: "/bin", PAPERPILOT_ARXIV_HTML: "on" });
    expect(childEnv(env, "/tmp/snap")).toEqual({
      PATH: "/bin",
      PAPERPILOT_ARXIV_HTML: "on",
      [OFFLINE_REPLAY_ENV]: "/tmp/snap",
    });
  });

  it("PAPERPILOT_RUN_* is not a behaviour flag (a runner capture replays in the Container)", () => {
    // Before #849 PAPERPILOT_RUN_RESULT_URL counted as a flag: a replay in
    // the Container would have been refused (exit 2) against a runner capture.
    expect(
      behaviourFlags({
        PAPERPILOT_ARXIV_HTML: "on",
        [RUN_RESULT_URL_ENV]: RESULT_URL,
        [RUN_SNAPSHOT_SHA_ENV]: "a".repeat(64),
      }),
    ).toEqual({ PAPERPILOT_ARXIV_HTML: "on" });
  });

  it("snapshotSha: only 64 lowercase hex", () => {
    expect(snapshotSha({ [RUN_SNAPSHOT_SHA_ENV]: "a".repeat(64) })).toBe("a".repeat(64));
    for (const v of [undefined, "", "A".repeat(64), "a".repeat(63)])
      expect(snapshotSha({ [RUN_SNAPSHOT_SHA_ENV]: v })).toBeNull();
  });
});

function snapshotArchive() {
  const root = join(tmp(), "snap");
  mkdirSync(join(root, "http", "bodies"), { recursive: true });
  writeFileSync(
    join(root, "manifest.json"),
    `${JSON.stringify({ schema: SNAPSHOT_SCHEMA, clock: "2026-12-24T00:00:00.000Z", credentials: {}, complete: true })}\n`,
  );
  writeFileSync(join(root, "http", "index.jsonl"), "");
  return packSnapshot(root);
}

describe("#849: restoreSnapshot (GET /v1/snapshot → sha256 → unpack)", () => {
  it("fetches from the run-result host, verifies and unpacks; reports the time", async () => {
    const packed = snapshotArchive();
    const seen: string[] = [];
    let t = 1_000;
    const fake = (async (url: string | URL | Request) => {
      seen.push(String(url));
      t += 640;
      return new Response(new Uint8Array(packed.bytes), { status: 200 });
    }) as typeof fetch;
    const parent = tmp();
    const r = await restoreSnapshot(RESULT_URL, packed.sha256, parent, fake, () => t);
    expect(seen).toEqual([`http://run-result.paperpilot.internal${RUN_SNAPSHOT_PATH}`]);
    expect(r).toMatchObject({ dir: join(parent, "snapshot"), ms: 640, files: 2 });
  });

  it("fails on a non-200 answer or a different archive", async () => {
    const packed = snapshotArchive();
    const notFound = (async () => new Response("{}", { status: 409 })) as unknown as typeof fetch;
    await expect(restoreSnapshot(RESULT_URL, packed.sha256, tmp(), notFound)).rejects.toThrow(
      /answered 409/,
    );
    const other = (async () =>
      new Response(new Uint8Array(packed.bytes), { status: 200 })) as unknown as typeof fetch;
    await expect(restoreSnapshot(RESULT_URL, "0".repeat(64), tmp(), other)).rejects.toThrow(
      /does not match/,
    );
  });

  it("#851: streams the body and stops reading at the cap (no content-length)", async () => {
    const packed = snapshotArchive();
    const cap = 256 * 1024;
    const chunk = 64 * 1024;
    let pulled = 0;
    const endless = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(ctrl) {
            if (pulled >= 4 * 1024 * 1024) {
              ctrl.close();
              return;
            }
            pulled += chunk;
            ctrl.enqueue(new Uint8Array(chunk));
          },
        }),
        { status: 200 },
      )) as unknown as typeof fetch;
    await expect(
      restoreSnapshot(RESULT_URL, packed.sha256, tmp(), endless, Date.now, cap),
    ).rejects.toThrow(/larger than the cap/);
    // Abandoned right after the cap, not read to the end (4 MiB).
    expect(pulled).toBeLessThanOrEqual(cap + 3 * chunk);
  });

  it("#851: a body shorter than its content-length is refused", async () => {
    const packed = snapshotArchive();
    const short = (async () =>
      new Response(new Uint8Array(packed.bytes), {
        status: 200,
        headers: { "content-length": String(packed.bytes.length + 10) },
      })) as unknown as typeof fetch;
    await expect(restoreSnapshot(RESULT_URL, packed.sha256, tmp(), short)).rejects.toThrow();
  });

  it("the summary carries `restore` only for a replay", () => {
    const base = { exitCode: 0, durationMs: 10, result: null };
    expect(buildRunSummary(base)).not.toHaveProperty("restore");
    expect(buildRunSummary({ ...base, restoreMs: 812.4 }).restore).toBe(812);
    expect(buildRunSummary({ ...base, exitCode: 2, restoreMs: null }).restore).toBeNull();
  });
});

describe("#849: --now (pinned clock of a capture / replay)", () => {
  it("parses only ISO UTC instants", () => {
    expect(parseNowArg("2026-12-24T00:00:00Z").toISOString()).toBe("2026-12-24T00:00:00.000Z");
    expect(parseNowArg("2026-12-24T00:00:00.000Z").getTime()).toBe(Date.UTC(2026, 11, 24));
    for (const bad of [
      "2026-12-24",
      "2026-12-24T00:00:00+09:00",
      "yesterday",
      "2026-13-40T00:00:00Z",
    ])
      expect(() => parseNowArg(bad)).toThrow(/--now/);
    expect(parseArgs(["--theme", "X", "--now", "2026-12-24T00:00:00Z"]).now).toBe(
      "2026-12-24T00:00:00Z",
    );
  });

  it("normalised argv: `now` only when given (older snapshots still match)", () => {
    expect(normalizeThemeArgv(["--theme", "X"])).not.toHaveProperty("now");
    expect(normalizeThemeArgv(["--theme", "X", "--now", "2026-12-24T00:00:00Z"])).toMatchObject({
      now: "2026-12-24T00:00:00Z",
      output: null,
      resultJson: null,
    });
  });

  it("is refused outside an offline capture / replay (exit 2, nothing built)", async () => {
    const saved = {
      c: process.env.PAPERPILOT_OFFLINE_CAPTURE,
      r: process.env.PAPERPILOT_OFFLINE_REPLAY,
    };
    delete process.env.PAPERPILOT_OFFLINE_CAPTURE;
    delete process.env.PAPERPILOT_OFFLINE_REPLAY;
    try {
      expect(await runThemeCli(["--theme", "X", "--now", "2026-12-24T00:00:00Z"])).toBe(2);
      expect(await runThemeCli(["--theme", "X", "--now", "tomorrow"])).toBe(2);
    } finally {
      if (saved.c !== undefined) process.env.PAPERPILOT_OFFLINE_CAPTURE = saved.c;
      if (saved.r !== undefined) process.env.PAPERPILOT_OFFLINE_REPLAY = saved.r;
    }
  });
});

describe("#849: snapshotReplayCli argv", () => {
  it("needs `--` before the theme args", () => {
    expect(splitArgv(["--archive", "a", "--", "--theme", "X"])).toEqual({
      own: ["--archive", "a"],
      theme: ["--theme", "X"],
    });
    expect(() => splitArgv(["--archive", "a"])).toThrow(/--/);
  });
});

describe("#849: shadowParityCli --require-identical", () => {
  const report = (verdict: ShadowParityReport["verdict"]) =>
    ({ verdict, manifest: null }) as unknown as ShadowParityReport;
  it("only `identical` passes byte parity", () => {
    expect(exitCodeFor(report("identical"), true)).toBe(0);
    expect(exitCodeFor(report("equal_except_generated_at"), true)).toBe(1);
    expect(exitCodeFor(report("differs"), true)).toBe(1);
    // Default behaviour unchanged.
    expect(exitCodeFor(report("equal_except_generated_at"))).toBe(0);
  });
});
