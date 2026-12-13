/**
 * #697 (follow-up to #687 / #688, run 47642802294): theme-on-demand.yml and
 * regen-themes.yml must fail loudly when the theme CLI did not actually write
 * a NEW lineage. The drained-event-loop guard (#688) makes the CLI exit 2, but
 * the workflow's "Freeze candidate metadata" only ran `test -f lineage.json`,
 * so a drained run that left the OLD published file behind still passed and
 * `PAPERPILOT_PACKAGE_INCLUDE_UNCHANGED=1` packaged it as a fresh candidate.
 *
 * Contracts pinned here:
 *  - both on-demand generate steps pass --result-json and stamp their start;
 *  - the freeze step requires the result JSON to say ok (exit_code 0) AND
 *    meta.generated_at to be newer than the generate step start — never a
 *    byte comparison against the published file (a legitimate re-request
 *    whose graph is unchanged still stamps a fresh generated_at and passes);
 *  - regen-themes.yml counts a theme as regenerated only when its result file
 *    says ok (fail closed on a missing/not-ok result despite exit 0);
 *  - the freeze check behaves: ok+fresh passes, error/stale/missing fails.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { jobsOf, readWorkflow, type YamlDoc } from "./helpers.js";

function job(doc: YamlDoc, id: string): YamlDoc {
  const found = jobsOf(doc).find(([j]) => j === id);
  if (!found) throw new Error(`job ${id} not found`);
  return found[1];
}
function step(j: YamlDoc, name: string): YamlDoc {
  const s = (j.steps as YamlDoc[]).find((x) => x.name === name);
  if (!s) throw new Error(`step ${name} not found`);
  return s;
}

const onDemand = readWorkflow("theme-on-demand.yml");
const odGen = job(onDemand, "generate");
const quick = step(odGen, "Generate theme lineage");
const expanded = step(odGen, "Generate expanded theme lineage (upgrade run)");
const freeze = step(odGen, "Freeze candidate metadata");
const freezeRun = freeze.run as string;

const regen = readWorkflow("regen-themes.yml");
const regenRun = step(job(regen, "generate"), "Regenerate requested themes").run as string;

describe("theme-on-demand.yml records the CLI result and stamps the generate start (#697)", () => {
  it("both generate steps pass --result-json to the theme CLI", () => {
    expect(quick.run).toContain('--result-json "$RUNNER_TEMP/theme-result.json"');
    expect(expanded.run).toContain('--result-json "$RUNNER_TEMP/theme-result.json"');
  });

  it("both generate steps stamp started_at (epoch ms) into their outputs", () => {
    expect(quick.id).toBe("generate_quick");
    expect(expanded.id).toBe("generate_expanded");
    for (const s of [quick, expanded]) {
      expect(s.run).toContain('echo "started_at=$(date -u +%s%3N)" >> "$GITHUB_OUTPUT"');
    }
  });

  it("the freeze step reads whichever generate step ran via the started_at outputs", () => {
    expect(freeze.env.GEN_STARTED_AT_MS).toBe(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression (YAML env value), not a JS template literal.
      "${{ steps.generate_quick.outputs.started_at || steps.generate_expanded.outputs.started_at }}",
    );
  });
});

describe("theme-on-demand.yml freeze step requires a real new lineage (#697)", () => {
  it("requires the result JSON file, status ok and exit_code 0", () => {
    expect(freezeRun).toContain('result_json="$RUNNER_TEMP/theme-result.json"');
    expect(freezeRun).toContain('test -f "$result_json"');
    expect(freezeRun).toContain('r.status !== "ok" || r.exit_code !== 0');
  });

  it("requires meta.generated_at newer than the generate step start", () => {
    expect(freezeRun).toContain("Date.parse((lin.meta || {}).generated_at)");
    expect(freezeRun).toContain("gen <= start");
    expect(freezeRun).toContain('"$GEN_STARTED_AT_MS"');
  });

  it("never byte-compares the rebuilt lineage against the published file", () => {
    // A legitimate re-request whose graph is identical still passes: the check
    // is status + generated_at freshness, not `cmp`/`git show`/sha equality.
    expect(freezeRun).not.toMatch(/\bcmp\b/);
    expect(freezeRun).not.toContain("git show");
    expect(freezeRun).not.toMatch(/sha256/);
  });

  it("the freeze script is valid bash", () => {
    const dir = mkdtempSync(join(tmpdir(), "r697-wf-"));
    const file = join(dir, "freeze.sh");
    writeFileSync(file, freezeRun);
    const r = spawnSync("bash", ["-n", file], { encoding: "utf8" });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  });
});

describe("regen-themes.yml counts a theme regenerated only on an ok result (#697)", () => {
  it("the exit-0 branch checks the result file says ok before counting success", () => {
    expect(regenRun).toContain("jq -r '.status // empty' \"$results_dir/$attempted.json\"");
    expect(regenRun).toMatch(/= "ok" \]; then\s*\n\s*echo "regenerated: \$theme"/);
    expect(regenRun).toContain("but wrote no ok result; previous build retained");
  });

  it("the regen script is valid bash", () => {
    const dir = mkdtempSync(join(tmpdir(), "r697-regen-"));
    const file = join(dir, "regen.sh");
    writeFileSync(file, regenRun);
    const r = spawnSync("bash", ["-n", file], { encoding: "utf8" });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// The freeze check's behaviour, run for real against synthetic files.
// ---------------------------------------------------------------------------

/** Extract the `node -e '<check>'` script from the freeze run text. */
function freezeCheckScript(): string {
  const marker = "node -e '";
  const start = freezeRun.indexOf(marker);
  if (start < 0) throw new Error("freeze check node script not found");
  const end = freezeRun.indexOf('\' "$result_json"', start);
  if (end < 0) throw new Error("freeze check script end not found");
  return freezeRun.slice(start + marker.length, end);
}

function runCheck(
  result: unknown,
  generatedAt: string,
  startMs: number,
): { status: number; stdout: string } {
  const dir = mkdtempSync(join(tmpdir(), "r697-check-"));
  const resultPath = join(dir, "result.json");
  const lineagePath = join(dir, "lineage.json");
  writeFileSync(resultPath, JSON.stringify(result));
  writeFileSync(
    lineagePath,
    JSON.stringify({ meta: { generated_at: generatedAt }, nodes: [], edges: [] }),
  );
  // Run with `-e` exactly as the workflow does, so process.argv[1..3] are the
  // three paths/values (a script FILE would shift argv by one).
  const r = spawnSync(
    process.execPath,
    ["-e", freezeCheckScript(), resultPath, lineagePath, String(startMs)],
    { encoding: "utf8" },
  );
  return { status: r.status ?? -1, stdout: r.stdout };
}

const OK = { schema_version: "theme-run-result-v1", theme: "X", status: "ok", exit_code: 0 };
const START = Date.parse("2026-12-06T12:00:00.000Z");

describe("the freeze check behaves (#697)", () => {
  it("ok result + generated_at newer than the step start passes", () => {
    const r = runCheck(OK, "2026-12-06T12:00:05.000Z", START);
    expect(r.status).toBe(0);
  });

  it("a byte-identical graph with a fresh generated_at still passes (legitimate re-request)", () => {
    // Same nodes/edges as published; only generated_at differs (the builder
    // always stamps it). The check must not reject it as "unchanged".
    const r = runCheck(OK, "2026-12-06T12:00:05.000Z", START);
    expect(r.status).toBe(0);
    expect(r.stdout).not.toMatch(/::error::/);
  });

  it("a non-ok result (drained run wrote status=error) fails with ::error::", () => {
    const r = runCheck({ ...OK, status: "error", exit_code: 2 }, "2026-12-06T12:00:05.000Z", START);
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/::error::theme CLI did not succeed/);
  });

  it("a stale generated_at (old file left by a drained CLI) fails with ::error::", () => {
    const r = runCheck(OK, "2026-12-06T11:59:59.000Z", START);
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/::error::lineage\.json generated_at .* is not newer/);
  });

  it("a generated_at equal to the step start fails (must be strictly newer)", () => {
    const r = runCheck(OK, "2026-12-06T12:00:00.000Z", START);
    expect(r.status).toBe(1);
  });
});
