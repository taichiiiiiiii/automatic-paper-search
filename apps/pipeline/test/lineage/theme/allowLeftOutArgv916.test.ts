/**
 * #916 review: `--allow-left-out` must not leak into the snapshot manifest's
 * normalised argv when it is not given. offlineReplay compares argv with
 * JSON.stringify, so an always-present `allowLeftOut: false` refused every
 * snapshot captured before #916 ("argv differs", exit 2) — the same rule
 * #849 set for `now`.
 */
import { describe, expect, it } from "vitest";
import { compareRunRecords } from "../../../src/lineage/shared/offlineReplay.js";
import { normalizeThemeArgv } from "../../../src/lineage/theme/cli.js";

/** `run` of the R2 snapshot `snapshots/flash-attention/acc6-20261223/`
 * (snapshot-capture run 51249650097, captured before #916), verbatim. */
const PRE_916_RUN = {
  argv: {
    theme: "Flash Attention",
    depth: 1,
    seedsCount: 5,
    width: 8,
    sinceYear: 2018,
    output: null,
    useOpenalexFallback: true,
    llmStrict: "ambiguous",
    primarySource: "openalex",
    allowIncomplete: false,
    autoExpand: false,
    deferSparseExpansion: false,
    topicGate: true,
    topicMinSupport: 0,
    topicEmbedding: true,
    minClassifiedRate: null,
    resultJson: null,
    lineageLlm: null,
    matchPublished: false,
    allowShrink: false,
    allowReaudit: false,
    now: "2026-12-22T00:00:00Z",
  },
  flags: {
    PAPERPILOT_ARXIV_HTML: "on",
    PAPERPILOT_ARXIV_HTML_MAX_FETCHES: "40",
    PAPERPILOT_CROSSREF_REFERENCES: "on",
    PAPERPILOT_DBLP_VENUES: "on",
    PAPERPILOT_S2_DESCENDANT_SEARCH: "off",
  },
  git_sha: null,
};

/** The `start_body.args` of that capture's run.json. */
const PRE_916_ARGS = [
  "--theme",
  "Flash Attention",
  "--depth",
  "1",
  "--seeds",
  "5",
  "--width",
  "8",
  "--since-year",
  "2018",
  "--llm-strict",
  "ambiguous",
  "--primary-source",
  "openalex",
  "--now",
  "2026-12-22T00:00:00Z",
];

describe("#916 normalised argv: allowLeftOut only when given", () => {
  it("no --allow-left-out → no key", () => {
    expect(normalizeThemeArgv(["--theme", "X"])).not.toHaveProperty("allowLeftOut");
  });

  it("--allow-left-out → allowLeftOut: true", () => {
    expect(normalizeThemeArgv(["--theme", "X", "--allow-left-out"])).toMatchObject({
      allowLeftOut: true,
      output: null,
      resultJson: null,
    });
  });

  it("a pre-#916 snapshot's manifest argv still compares equal (byte-for-byte)", () => {
    const now = normalizeThemeArgv([
      ...PRE_916_ARGS,
      "--output",
      "/tmp/x/lineage.json",
      "--result-json",
      "/tmp/x/result.json",
    ]);
    expect(JSON.stringify(now)).toBe(JSON.stringify(PRE_916_RUN.argv));
    const diff = compareRunRecords(PRE_916_RUN, { ...PRE_916_RUN, argv: now });
    expect(diff.refuse).toEqual([]);
  });

  it("the same replay with --allow-left-out is refused (it is a different build)", () => {
    const now = normalizeThemeArgv([...PRE_916_ARGS, "--allow-left-out"]);
    const diff = compareRunRecords(PRE_916_RUN, { ...PRE_916_RUN, argv: now });
    expect(diff.refuse.join(" ")).toMatch(/argv differs/);
  });
});
