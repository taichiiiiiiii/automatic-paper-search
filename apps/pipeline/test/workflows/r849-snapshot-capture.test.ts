/**
 * #849 (design 56 stage 2 acceptance (1)): snapshot-capture.yml freezes the
 * four audited themes and proves the replay — and can never publish.
 */
import { describe, expect, it } from "vitest";
import { jobsOf, readWorkflow, readWorkflowRawText, type YamlDoc } from "./helpers.js";

const FILE = "snapshot-capture.yml";
const CAPTURE = "Capture the offline snapshot (networked, global Pacer)";
const REPLAY = "Replay the archive on the runner (no network)";
const PROBE = "Prove the replay namespace has no network";
const COMPARE = "Compare the replay with the capture (byte parity required)";
const UPLOAD = "Upload the snapshot to the pipeline Worker (R2 snapshots/)";
const ARTIFACT = "Upload the lineages and reports (not the snapshot)";
const FEATURE_ENVS = [
  "PAPERPILOT_ARXIV_HTML",
  "PAPERPILOT_ARXIV_HTML_MAX_FETCHES",
  "PAPERPILOT_CROSSREF_REFERENCES",
  "PAPERPILOT_DBLP_VENUES",
  "PAPERPILOT_S2_DESCENDANT_SEARCH",
];

/** The theme CLI arguments of a run script, from `--theme` up to the
 * per-machine paths (`--output` / `--result-json`). */
function themeArgs(run: string): string {
  const flat = run.replace(/\\\n\s*/g, " ");
  const start = flat.indexOf("--theme");
  const end = flat.indexOf("--output", start);
  return flat.slice(start, end).replace(/\s+/g, " ").trim();
}

describe("#849 snapshot-capture.yml", () => {
  const doc = readWorkflow(FILE);
  const raw = readWorkflowRawText(FILE);
  const jobs = jobsOf(doc);
  const job = jobs[0]?.[1] as YamlDoc;
  const steps = (job?.steps ?? []) as YamlDoc[];
  const step = (name: string) => {
    const s = steps.find((x) => x.name === name);
    if (!s) throw new Error(`step ${name} missing`);
    return s;
  };
  const index = (name: string) => steps.findIndex((x) => x.name === name);

  it("is dispatch-only, one read-only job, the four audited themes one at a time", () => {
    expect(Object.keys(doc.on)).toEqual(["workflow_dispatch"]);
    expect(doc.permissions).toEqual({});
    expect(jobs.map(([id]) => id)).toEqual(["capture"]);
    expect(job.permissions).toEqual({ contents: "read" });
    // #851: the token-bearing job runs only from develop.
    expect(job.if).toBe("github.ref == 'refs/heads/develop'");
    expect(job.strategy["max-parallel"]).toBe(1);
    expect(job.strategy.matrix.theme).toEqual([
      "flash-attention",
      "graph-neural-network",
      "mixture-of-experts",
      "vision-transformer",
    ]);
    expect(doc.concurrency).toEqual({ group: "snapshot-capture", "cancel-in-progress": false });
    const inputs = doc.on.workflow_dispatch.inputs;
    expect(inputs.snapshot_id.required).toBe(true);
    expect(inputs.now.required).toBe(true);
    expect(inputs.upload.type).toBe("boolean");
  });

  it("never publishes, pushes or saves a cache", () => {
    for (const forbidden of [
      "release/cli.ts promote",
      "pages-release.yml",
      "git push",
      "actions/cache/save",
      "contents: write",
      "--match-published",
      "--allow-reaudit",
    ])
      expect(raw, forbidden).not.toContain(forbidden);
    for (const s of steps)
      if (typeof s.uses === "string")
        expect(s.uses.startsWith("actions/cache@"), String(s.name)).toBe(false);
  });

  it("captures with the Container's inputs, a pinned clock and only the five Container features", () => {
    expect(index("Match a pipeline Container's inputs")).toBeLessThan(index(CAPTURE));
    const cap = step(CAPTURE);
    expect(cap.run).toContain('PAPERPILOT_OFFLINE_CAPTURE="$snap"');
    expect(cap.run).toContain('--now "$NOW"');
    const flags = Object.keys(cap.env).filter(
      (k) =>
        k.startsWith("PAPERPILOT_") &&
        !/(KEY|TOKEN|EMAIL)$/.test(k) &&
        !k.startsWith("PAPERPILOT_PACER_") &&
        k !== "PAPERPILOT_GROQ_RPM",
    );
    expect(flags.sort()).toEqual([...FEATURE_ENVS].sort());
    expect(cap.env).not.toHaveProperty("PAPERPILOT_LINEAGE_LLM");
    // and the step after it refuses any other recorded flag
    expect(step("Check the snapshot is replayable in the Container").run).toContain(
      "cannot be set in the Container",
    );
  });

  it("replays the packed archive with the SAME arguments, in a namespace without network, with no secret", () => {
    const cap = step(CAPTURE);
    const rep = step(REPLAY);
    expect(themeArgs(rep.run)).toBe(themeArgs(cap.run));
    expect(themeArgs(cap.run)).toContain('--now "$NOW"');
    expect(rep.run).toContain("sudo unshare --net --");
    expect(rep.run).toContain("env -i");
    expect(rep.run).toContain("apps/pipeline/src/lineage/theme/snapshotReplayCli.ts");
    expect(rep.run).toContain('--archive "$RUNNER_TEMP/snapshot.tar.gz" --sha256 "$SHA256"');
    for (const v of Object.values(rep.env ?? {})) expect(String(v)).not.toMatch(/secrets\./);
    expect(index(PROBE)).toBeLessThan(index(REPLAY));
    expect(step(PROBE).run).toContain("sudo unshare --net -- curl");
    expect(step(COMPARE).run).toContain("--require-identical");
    expect(index(REPLAY)).toBeLessThan(index(COMPARE));
  });

  it("the run.json start body uses the same arguments", () => {
    const run = step("Write run.json (what the Container replay must be started with)")
      .run as string;
    expect(run).toContain(
      'const args = ["--theme", env.THEME_NAME, "--depth", "1", "--seeds", "5", "--width", "8",',
    );
    expect(run).toContain(
      '"--since-year", "2018", "--llm-strict", "ambiguous", "--primary-source", "openalex", "--now", env.NOW];',
    );
    expect(themeArgs(step(CAPTURE).run)).toBe(
      '--theme "$THEME_NAME" --depth 1 --seeds 5 --width 8 --since-year 2018 --llm-strict ambiguous --primary-source openalex --now "$NOW"',
    );
  });

  it("uploads through the pipeline Worker only, token via a header file, never as an artifact", () => {
    const up = step(UPLOAD);
    expect(up.if).toBe("inputs.upload");
    expect(up.env.PIPELINE_TOKEN).toBe("${{ secrets.PAPERPILOT_PIPELINE_TOKEN }}");
    expect(up.run).toContain('-H @"$auth"');
    // The token only reaches the chmod-600 header file, never a command line.
    const tokenLines = (up.run as string)
      .split("\n")
      .filter((l) => l.includes("$PIPELINE_TOKEN"))
      .map((l) => l.trim());
    expect(tokenLines).toHaveLength(2);
    expect(tokenLines[0]).toBe('[ -n "$PIPELINE_TOKEN" ] || {');
    expect(
      tokenLines[1]?.startsWith(
        'printf \'Authorization: Bearer %s\\n\' "$PIPELINE_TOKEN" > "$auth"',
      ),
    ).toBe(true);
    expect(up.run).toContain("umask 077");
    expect(up.run).toContain('"$PIPELINE_URL/api/pipeline/snapshot"');
    expect(job.env.PIPELINE_URL).toBe("https://paperpilot-pipeline.puuptdbkh082.workers.dev");
    // The token is in this one step only.
    expect(
      steps.filter((s) => JSON.stringify(s.env ?? {}).includes("PIPELINE_TOKEN")),
    ).toHaveLength(1);
    // The archive (raw API answers) lives outside the artifact directory.
    expect(step(ARTIFACT).with.path).toBe("${{ runner.temp }}/out");
    expect(raw).toContain('--out "$RUNNER_TEMP/snapshot.tar.gz"');
    expect(raw).not.toMatch(/\$RUNNER_TEMP\/out\/snapshot/);
  });
  it("#860: the runner replay's embedding drift lands in run.json and the step summary (report only)", () => {
    const write = steps.find((x) => String(x.name ?? "").startsWith("Write run.json")) as YamlDoc;
    const run = write.run as string;
    expect(run).toContain("replay-report.json");
    expect(run).toContain(".embedding_drift");
    expect(run).toMatch(/runner_replay: \{[^}]*embedding_drift: drift, batch_sensitivity: sens \}/);
    expect(run).toContain("embedding drift |");
    // #864: the batch sensitivity rides along (report only).
    expect(run).toContain(".batch_sensitivity");
    expect(run).toContain("batch sensitivity |");
    // #864: the capture names its CPU (the frozen vectors depend on it).
    expect(run).toMatch(/cpu: \(require\("os"\)\.cpus\(\)\[0\] \|\| \{\}\)\.model \|\| null/);
    // The replay step itself is unchanged: the drift never fails the job.
    const replay = step(REPLAY).run as string;
    expect(replay).not.toContain("embedding_drift");
    expect(replay).toContain("snapshotReplayCli.ts");
  });
});
