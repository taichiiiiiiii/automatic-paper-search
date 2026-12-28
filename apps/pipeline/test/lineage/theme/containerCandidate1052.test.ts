/**
 * #1052 (design 57 §19.7.4, D-57-36): the wrapper's side of moving the gate
 * from the theme build A to the verify run V.
 *
 *  - the env forms: `candidateGateRequest` (A: the CLI only, no gate) and
 *    `verifyGateRequest(...).source` (V gates A's ungated candidate); no
 *    other parser reads the candidate form;
 *  - `buildCandidateBundle`: exactly the files the publish-form gate would
 *    have taken (lineage.json + the side files next to it), or nothing;
 *  - `uploadCandidate`: objects, then the draft — only on x64-vnni;
 *  - `main` in the candidate form: the CLI runs, T is never prepared, no gate,
 *    no gate.json, no release; the candidate before the summary; the summary
 *    carries no gate verdict. The publish form is unchanged.
 *  - `parseVerifyCandidateSource`: V reads only an ungated candidate of T
 *    (each refusal), never a release; a candidate is never a release source.
 *
 * Published paths are built from strings (this file reads no published data).
 */

import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SERVED_REPO_PREFIX } from "@paperpilot/core/served-paths";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  gateVerdictSummary,
  parseVerifyCandidateSource,
  parseVerifySource,
} from "../../../src/lineage/theme/containerGate.js";
import {
  candidateGateRequest,
  gateRequest,
  ingestGateRequest,
  RUN_CANDIDATE_DRAFT_PATH,
  RUN_CANDIDATE_OBJECT_PREFIX,
  RUN_GATE_CODE_ENV,
  RUN_GATE_MODE_ENV,
  RUN_GATE_TIP_ENV,
  RUN_GATE_TREE_ENV,
  RUN_GATE_VERIFY_SOURCE_ENV,
  replayGateRequest,
  verifyGateRequest,
} from "../../../src/lineage/theme/containerGateEnv.js";
import {
  buildCandidateBundle,
  CANDIDATE_MAX_FILE_BYTES,
  candidateEventTime,
  EXIT_KERNEL_STOP,
  type MainDeps,
  main,
  RUN_RESULT_URL_ENV,
  uploadCandidate,
} from "../../../src/lineage/theme/containerRunCli.js";

const PUB = SERVED_REPO_PREFIX;

vi.setConfig({ testTimeout: 60_000 });

const URL_ = "http://run-result.paperpilot.internal/v1/summary";
const A = "a1".repeat(20);
const B = "b2".repeat(20);
const SLUG = "speculative-decoding";
const DIR = `${PUB}themes/${SLUG}`;
const CAND_ENV = {
  [RUN_GATE_TIP_ENV]: A,
  [RUN_GATE_TREE_ENV]: B,
  [RUN_GATE_MODE_ENV]: "candidate",
};
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

let dir: string;
let order: string[];
let posted: Array<{ path: string; body: Buffer | null }>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cand-1052-"));
  order = [];
  posted = [];
  vi.stubGlobal("fetch", (async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    order.push(path);
    const b = init?.body;
    posted.push({
      path,
      body:
        typeof b === "string" ? Buffer.from(b) : b instanceof Uint8Array ? Buffer.from(b) : null,
    });
    const created = path.startsWith("/v1/output/") || path.startsWith("/v1/candidate/");
    return new Response(created ? "{}" : null, { status: created ? 201 : 204 });
  }) as typeof fetch);
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

/** What the theme CLI leaves: the lineage (+ side files) and result.json. */
function writeTheme(out: string, side: Record<string, string> = { "feed.xml": "<feed/>\n" }) {
  mkdirSync(out, { recursive: true });
  const lineage = join(out, "lineage.json");
  writeFileSync(lineage, '{"nodes":[1],"edges":[]}\n');
  for (const [n, t] of Object.entries(side)) writeFileSync(join(out, n), t);
  return lineage;
}

describe("#1052: the env forms", () => {
  it("candidate: T only; malformed T is invalid; no other parser reads it", () => {
    expect(candidateGateRequest(CAND_ENV)).toEqual({ tip: A, tree: B });
    expect(candidateGateRequest({ ...CAND_ENV, [RUN_GATE_TREE_ENV]: "x" })).toBe("invalid");
    expect(candidateGateRequest({ [RUN_GATE_TIP_ENV]: A, [RUN_GATE_TREE_ENV]: B })).toBeNull();
    expect(ingestGateRequest(CAND_ENV)).toBeNull();
    expect(replayGateRequest(CAND_ENV)).toBeNull();
    expect(verifyGateRequest(CAND_ENV)).toBeNull();
    // gateRequest (T itself) is what candidateGateRequest builds on; main never gates with it
    expect(gateRequest(CAND_ENV)).toEqual({ tip: A, tree: B });
  });

  it("verify: the source only with the exact value", () => {
    const v = {
      [RUN_GATE_TIP_ENV]: A,
      [RUN_GATE_TREE_ENV]: B,
      [RUN_GATE_MODE_ENV]: "verify",
      [RUN_GATE_CODE_ENV]: "image",
    };
    expect(verifyGateRequest(v)).toEqual({ tip: A, tree: B });
    expect(verifyGateRequest({ ...v, [RUN_GATE_VERIFY_SOURCE_ENV]: "candidate" })).toEqual({
      tip: A,
      tree: B,
      source: "candidate",
    });
    expect(verifyGateRequest({ ...v, [RUN_GATE_VERIFY_SOURCE_ENV]: "Candidate" })).toEqual({
      tip: A,
      tree: B,
    });
  });
});

describe("#1052: the candidate bundle and its upload", () => {
  it("the lineage + its side files as theme files; nothing else; null without a lineage", () => {
    const lineage = writeTheme(join(dir, "out"), {
      "feed.xml": "<feed/>\n",
      "code-links.json": "{}\n",
      "_quality.json": "{}\n",
      "other.json": "{}\n",
    });
    const b = buildCandidateBundle(lineage, SLUG, A, "2026-12-20T01:10:00Z", () => {})!;
    expect(Object.keys(b.draft.files)).toEqual([
      `${DIR}/code-links.json`,
      `${DIR}/feed.xml`,
      `${DIR}/lineage.json`,
    ]);
    expect(b.draft).toMatchObject({
      schema: "pipeline-candidate-draft-v1",
      tip: A,
      slug: SLUG,
      event_time: "2026-12-20T01:10:00Z",
    });
    expect(b.draft.files[`${DIR}/lineage.json`]).toBe(sha(readFileSync(lineage)));
    expect(buildCandidateBundle(null, SLUG, A, "2026-12-20T01:10:00Z", () => {})).toBeNull();
    expect(
      buildCandidateBundle(lineage, "Bad Slug", A, "2026-12-20T01:10:00Z", () => {}),
    ).toBeNull();
    // a side file over the cap: no candidate at all (never a partial one)
    const big = writeTheme(join(dir, "big"), {});
    writeFileSync(join(dirname(big), "feed.xml"), Buffer.alloc(CANDIDATE_MAX_FILE_BYTES + 1));
    expect(buildCandidateBundle(big, SLUG, A, "2026-12-20T01:10:00Z", () => {})).toBeNull();
    expect(candidateEventTime(Date.parse("2026-12-20T01:10:00.987Z"))).toBe("2026-12-20T01:10:00Z");
  });

  it("uploads objects then the draft on x64-vnni; nothing on any other kernel", async () => {
    const lineage = writeTheme(join(dir, "out"));
    const b = buildCandidateBundle(lineage, SLUG, A, "2026-12-20T01:10:00Z", () => {})!;
    const lines: string[] = [];
    expect(
      await uploadCandidate(URL_, b, "x64-maddubs", fetch, (l) => lines.push(l)),
    ).toMatchObject({ stored: 0, refused: "int8_kernel_x64-maddubs" });
    expect(order).toEqual([]);
    const r = await uploadCandidate(URL_, b, "x64-vnni", fetch, (l) => lines.push(l));
    expect(r).toMatchObject({ objects: 2, stored: 2, draft: 201 });
    expect(order.slice(0, 2).every((p) => p.startsWith(RUN_CANDIDATE_OBJECT_PREFIX))).toBe(true);
    expect(order[2]).toBe(RUN_CANDIDATE_DRAFT_PATH);
    expect(JSON.parse(posted[2]!.body!.toString())).toEqual(b.draft);
  });
});

describe("#1052: main in the candidate form never gates", () => {
  const run = async (env: Record<string, string>, kernel = "x64-vnni") => {
    const seen: string[] = [];
    const deps: MainDeps = {
      env: { ...env, [RUN_RESULT_URL_ENV]: URL_ },
      kernel: () => ({ kernel, cpu: "test" }),
      gate: async () => {
        seen.push("gate");
        return {
          verdict: null,
          summary: gateVerdictSummary(null, 0, "no_output"),
          release: null,
        } as never;
      },
      prepare: async (g) => {
        seen.push(`prepare ${g === null ? "none" : "T"}`);
        return null;
      },
      child: async (argv) => {
        seen.push("child");
        const resultPath = argv[argv.indexOf("--result-json") + 1]!;
        const lineage = writeTheme(join(dir, "theme-out"));
        writeFileSync(
          resultPath,
          JSON.stringify({
            theme: "speculative decoding",
            status: "ok",
            message: `wrote ${lineage}`,
          }),
        );
        return 0;
      },
    };
    const code = await main([], deps);
    return { code, seen };
  };
  const summary = () => JSON.parse(posted.find((p) => p.path === "/v1/summary")!.body!.toString());

  it("the CLI runs, T is never prepared, no gate / gate.json / release; the candidate before the summary", async () => {
    const { code, seen } = await run(CAND_ENV);
    expect(code).toBe(0);
    expect(seen).toEqual(["child", "prepare none"]);
    expect(
      order.some(
        (p) =>
          p.startsWith("/v1/release/") || p === "/v1/phase/gate" || p === "/v1/output/gate.json",
      ),
    ).toBe(false);
    const firstCand = order.findIndex((p) => p.startsWith("/v1/candidate/"));
    expect(firstCand).toBeGreaterThan(-1);
    expect(order.indexOf(RUN_CANDIDATE_DRAFT_PATH)).toBeLessThan(order.indexOf("/v1/summary"));
    expect(summary()).not.toHaveProperty("gate_verdict");
  });

  it("not x64-vnni: stopped before the CLI (#1015 3), so no candidate upload and no gate", async () => {
    const { code, seen } = await run(CAND_ENV, "x64-maddubs");
    expect(code).toBe(EXIT_KERNEL_STOP);
    expect(seen).toEqual([]);
    expect(order.some((p) => p.startsWith("/v1/candidate/"))).toBe(false);
  });

  it("the publish form is unchanged: T prepared, the gate runs, no candidate upload", async () => {
    const { seen } = await run({ [RUN_GATE_TIP_ENV]: A, [RUN_GATE_TREE_ENV]: B });
    expect(seen).toEqual(["child", "prepare T", "gate"]);
    expect(order.some((p) => p.startsWith("/v1/candidate/"))).toBe(false);
  });
});

describe("#1052: V reads only an ungated candidate of T", () => {
  const files = () => ({
    [`${DIR}/lineage.json`]: { sha256: "1".repeat(64), git_blob: "2".repeat(40), size: 10 },
    [`${DIR}/feed.xml`]: { sha256: "3".repeat(64), git_blob: "4".repeat(40), size: 8 },
  });
  const cand = (over: Record<string, unknown> = {}) =>
    Buffer.from(
      JSON.stringify({
        schema: "paperpilot-candidate-v1",
        kind: "ungated_candidate",
        gated: false,
        channel: "shadow",
        base_tip: A,
        base_tree: B,
        slug: SLUG,
        event_time: "2026-12-20T01:10:00Z",
        files: files(),
        removed: [],
        ...over,
      }),
    );

  it("accepts the DO's candidate shape; every other shape is not_a_candidate", () => {
    expect(parseVerifyCandidateSource(cand(), A, B)).toMatchObject({
      base_tip: A,
      slug: SLUG,
      event_time: "2026-12-20T01:10:00Z",
    });
    const bad: Array<Record<string, unknown>> = [
      { schema: "paperpilot-release-v1" },
      { gated: true },
      { kind: "publish" },
      { channel: "prod" },
      { base_tip: "f0".repeat(20) },
      { base_tree: "f0".repeat(20) },
      { removed: [`${DIR}/code-links.json`] },
      { event_time: "2026-12-20T01:10:00.000Z" },
      { slug: "Bad" },
      { files: { ...files(), [`${PUB}themes/_quality.json`]: files()[`${DIR}/feed.xml`] } },
      {
        files: {
          ...files(),
          [`${PUB}themes/other/lineage.json`]: files()[`${DIR}/feed.xml`],
        },
      },
      { files: { [`${DIR}/feed.xml`]: files()[`${DIR}/feed.xml`] } },
      { files: { ...files(), [`${DIR}/x.json`]: files()[`${DIR}/feed.xml`] } },
    ];
    for (const over of bad)
      expect(() => parseVerifyCandidateSource(cand(over), A, B), JSON.stringify(over)).toThrow(
        expect.objectContaining({ reason: "not_a_candidate" }),
      );
    // a candidate is never a release source either
    expect(() => parseVerifySource(cand(), A)).toThrow(
      expect.objectContaining({ reason: "not_a_candidate" }),
    );
  });
});
