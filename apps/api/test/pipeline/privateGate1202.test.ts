// #1202 (design 58 §8.2): the private form of the Container gate, seen from the
// Workers.
//  - no start body names it: `gate` refuses every spelling, and a word beside it
//    never reaches the run;
//  - what a private run leaves is refused by everything that could turn it into a
//    published version: the release upload and the Publisher's manifest check. Each
//    refusal has a control: the public shape of the same files is taken.

import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SERVED_EXACT_PATHS, SERVED_REPO_PREFIX } from "@paperpilot/core/served-paths";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  type PipelineEnv,
  parseRunSpec,
  pipelineContainerEnv,
} from "../../src/pipeline/container-env.js";
import { parseReleaseDraft, parseReleaseRequest } from "../../src/pipeline/run-release.js";
import { checkVersionManifest } from "../../src/publisher/manifest-check.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
/** pipeline containerGate.ts PRIVATE_RESULT_SCHEMA (pinned below). */
const PRIVATE_SCHEMA = "paperpilot-private-result-v1";

const ENV: PipelineEnv = {
  EGRESS_S2_API_KEY: "s2-secret-AAAA1111",
  PACER_TOKEN: "pacer-secret-EEEE5555",
  EGRESS_PACER_ORIGIN: "https://paperpilot-themes.example.workers.dev",
};
const TIP = "a1".repeat(20);
const TREE = "b2".repeat(20);
const AS_OF = "2026-12-20T01:10:00Z";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const BODY = { runId: "v-1202", args: [] };
const VERIFY = {
  mode: "verify",
  tip: TIP,
  tree: TREE,
  code: "image",
  verify_run: "a-1202",
  verify_slot: "shadow-0",
  verify_source: "candidate",
  prefetch: true,
};

describe("#1202: no request names the private form", () => {
  it("the verify form is taken; with any word for private it is invalid_gate", () => {
    expect(parseRunSpec({ ...BODY, gate: VERIFY }).ok).toBe(true);
    for (const more of [
      { private: true },
      { private: false },
      { privateForm: true },
      { private_form: true },
      { besideSpawn: true },
      { mode: "private" },
      { code: "private" },
      { verify_source: "private" },
    ])
      expect(parseRunSpec({ ...BODY, gate: { ...VERIFY, ...more } }), JSON.stringify(more)).toEqual(
        { ok: false, error: "invalid_gate" },
      );
  });

  it("a word beside `gate` changes nothing of the run; a feature of that name is refused", () => {
    const envOf = (body: object) => {
      const r = parseRunSpec(body);
      if (!r.ok) throw new Error(r.error);
      return pipelineContainerEnv(ENV, r.spec);
    };
    const plain = { ...BODY, gate: VERIFY };
    expect(envOf({ ...plain, private: true, privateForm: true })).toEqual(envOf(plain));
    expect(JSON.stringify(envOf(plain)).toLowerCase()).not.toContain("private");
    expect(parseRunSpec({ ...plain, features: { private: true } })).toEqual({
      ok: false,
      error: "invalid_features",
    });
  });
});

const THEME = `${SERVED_REPO_PREFIX}themes/private-theme/lineage.json`;
const PRIVATE = {
  schema: PRIVATE_SCHEMA,
  image_commit: TIP,
  files: { [THEME]: sha("lineage") },
  as_of: AS_OF,
  gates: [{ id: "G1", status: "passed" }],
};
const FILES = Object.fromEntries([THEME, ...SERVED_EXACT_PATHS].map((p) => [p, sha(p)]));
const DRAFT = {
  schema: "pipeline-release-draft-v1",
  tip: TIP,
  tree: TREE,
  files_sha256: sha("files"),
  files: FILES,
  inputs: {},
  as_of: AS_OF,
  as_of_inputs: { event_time: AS_OF, tip_as_of: null },
  removed: [],
};

describe("#1202: a private result never becomes a version", () => {
  let wrapperSchema: string;
  beforeAll(async () => {
    const gate = pathToFileURL(join(repoRoot, "apps/pipeline/src/lineage/theme/containerGate.ts"));
    wrapperSchema = (await import(/* @vite-ignore */ gate.href)).PRIVATE_RESULT_SCHEMA;
  });

  it("the schema tested here is the wrapper's", () => {
    expect(wrapperSchema).toBe(PRIVATE_SCHEMA);
  });

  it("the release upload refuses it, also when it calls itself a release", async () => {
    expect(parseReleaseDraft(DRAFT)).not.toBeNull();
    expect(parseReleaseDraft(PRIVATE)).toBeNull();
    expect(parseReleaseDraft({ ...PRIVATE, schema: DRAFT.schema })).toBeNull();
    // Each difference alone is enough: the schema, and the missing aggregates.
    expect(parseReleaseDraft({ ...DRAFT, schema: PRIVATE_SCHEMA })).toBeNull();
    expect(parseReleaseDraft({ ...DRAFT, files: PRIVATE.files })).toBeNull();
    const upload = (value: unknown) => {
      const url = "http://run-result.paperpilot.internal/v1/release/draft";
      const body = JSON.stringify(value);
      return parseReleaseRequest(
        new Request(url, {
          method: "PUT",
          body,
          headers: {
            "content-type": "application/octet-stream",
            "x-paperpilot-sha256": sha(body),
          },
        }),
        new URL(url),
        [],
      );
    };
    expect(await upload(DRAFT)).toMatchObject({ ok: true, kind: "draft" });
    expect(await upload(PRIVATE)).toMatchObject({ ok: false });
  });

  it.each(["shadow", "prod"] as const)("the Publisher refuses it (%s)", async (channel) => {
    const version_id = "v-20261220T011000Z-abcdef";
    const row: Parameters<typeof checkVersionManifest>[0] = {
      version_id,
      channel,
      kind: "publish",
      data_commit: TIP,
      build_epoch: 0,
      manifest_key: `releases/${channel}/20261220T011000Z-${version_id}.json`,
    };
    const reasonsFor = async (m: unknown): Promise<string> => {
      const reader = { getText: async () => JSON.stringify(m), exists: async () => true };
      const r = await checkVersionManifest(row, reader as never);
      return r.ok ? "" : r.reasons.join("\n");
    };
    const refused = await reasonsFor(PRIVATE);
    expect(refused).toContain("schema is not paperpilot-release-v1");
    for (const agg of SERVED_EXACT_PATHS) expect(refused).toContain(`files lacks ${agg}`);
    // control: a release's own shape meets neither refusal
    const control = await reasonsFor({
      schema: "paperpilot-release-v1",
      version_id,
      channel,
      data_commit: TIP,
      build_epoch: 0,
      int8_kernel: "x64-vnni",
      files: Object.fromEntries(Object.entries(FILES).map(([p, s]) => [p, { sha256: s }])),
    });
    expect(control).not.toMatch(/manifest|schema is not|files lacks/);
  });
});
