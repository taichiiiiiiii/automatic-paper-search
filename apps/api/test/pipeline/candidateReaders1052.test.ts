// #1052 (design 57 §19.7.4, D-57-36): an UNGATED candidate can never be read
// as a passed release. The candidate is written by the DO's own code
// (run-candidate.ts) and then handed to EVERY reader of a release that exists
// today: shadow-build, ingest-verdict, replay-verdict, rollback (and so
// repair: the same key check + manifest check), the Publisher's manifest check,
// the pointer route and the Pages Function / preview (serve.ts). Each refuses
// it — by key (candidates/… is under no reader's `releases/…` pattern) and,
// when the candidate's bytes are put under a release-shaped key on purpose, by
// kind (`paperpilot-candidate-v1` is no reader's schema).
//
// This file imports only reader modules and run-candidate.ts, so CI runs it
// once more with the readers checked out from develop (the readers the
// deployed production Worker runs): they need no change to refuse it.

import { SERVED_REPO_PREFIX } from "@paperpilot/core/served-paths";
import { describe, expect, it, vi } from "vitest";
import { manifestKeyMatches, parseManifestFiles } from "../../src/pages-function/serve.js";
import {
  CANDIDATE_MANIFEST_PREFIX,
  CANDIDATE_OBJECT_PREFIX,
  type CandidateRunRecord,
  finalizeCandidate,
  recordCandidateDraft,
  recordCandidateObject,
} from "../../src/pipeline/run-candidate.js";
import { InflightOutputs, sha256Hex } from "../../src/pipeline/run-output.js";
import { loadIngestRunRelease } from "../../src/publisher/ingest-verdict.js";
import { checkVersionManifest } from "../../src/publisher/manifest-check.js";
import { loadReplayRun, parseReplayInput } from "../../src/publisher/replay-verdict.js";
import { parseRollbackRunInput } from "../../src/publisher/rollback-run.js";
import { validManifestKey } from "../../src/publisher/rules.js";
import { loadShadowRunRelease, parseShadowBuildInput } from "../../src/publisher/shadow-build.js";
import { createPublisherPointerHandler } from "../../src/routes/publisher-pointer.js";

const PUB = SERVED_REPO_PREFIX;

vi.mock("cloudflare:workers", () => {
  class WorkerEntrypoint {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  }
  class DurableObject extends WorkerEntrypoint {}
  return { DurableObject, WorkerEntrypoint };
});

const TIP = "a1".repeat(20);
const TREE = "b2".repeat(20);
const RUN = "theme-a-1052";
const STARTED = Date.parse("2026-12-20T01:00:00Z");
const enc = (s: string) => new TextEncoder().encode(s);
const DIR = `${PUB}themes/speculative-decoding`;
const BYTES: Record<string, Uint8Array> = {
  [`${DIR}/lineage.json`]: enc('{"nodes":[1],"edges":[]}\n'),
  [`${DIR}/feed.xml`]: enc("<feed/>\n"),
};

function fakeBucket() {
  const objects = new Map<string, { bytes: Uint8Array; meta?: Record<string, string> }>();
  return {
    objects,
    text: (k: string) => {
      const o = objects.get(k);
      return o === undefined ? null : new TextDecoder().decode(o.bytes);
    },
    async put(
      key: string,
      value: Uint8Array | string,
      options?: { onlyIf?: Headers; customMetadata?: Record<string, string> },
    ) {
      if (options?.onlyIf instanceof Headers && objects.has(key)) return null;
      objects.set(key, {
        bytes: typeof value === "string" ? enc(value) : value,
        ...(options?.customMetadata ? { meta: options.customMetadata } : {}),
      });
      return {};
    },
    async get(key: string) {
      const o = objects.get(key);
      if (o === undefined) return null;
      return {
        size: o.bytes.byteLength,
        body: new Response(new Uint8Array(o.bytes)).body!,
        customMetadata: o.meta,
        text: async () => new TextDecoder().decode(o.bytes),
        arrayBuffer: async () => o.bytes.slice().buffer,
      };
    },
    async head(key: string) {
      const o = objects.get(key);
      return o === undefined ? null : { size: o.bytes.byteLength, customMetadata: o.meta };
    },
    list: async ({ prefix }: { prefix: string }) => ({
      objects: [...objects.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })),
    }),
  };
}

/** The DO's own code: objects, draft, summary (exit 0, no verdict), candidate. */
async function writeCandidate() {
  const bucket = fakeBucket();
  let rec: CandidateRunRecord | null = {
    runId: RUN,
    slot: "shadow-0",
    lane: "quick",
    startedAt: STARTED,
    gate: { tip: TIP, tree: TREE, mode: "candidate" },
    int8Kernel: "x64-vnni",
  };
  const store = {
    get: async () => rec,
    put: async (r: CandidateRunRecord) => {
      rec = structuredClone(r);
    },
  };
  const files: Record<string, string> = {};
  for (const [p, b] of Object.entries(BYTES)) {
    const sha = await sha256Hex(b);
    files[p] = sha;
    expect((await recordCandidateObject({ store, bucket }, RUN, sha, b)).ok).toBe(true);
  }
  const draft = {
    schema: "pipeline-candidate-draft-v1" as const,
    tip: TIP,
    slug: "speculative-decoding",
    event_time: "2026-12-20T01:10:00Z",
    files,
  };
  expect(await recordCandidateDraft(store, RUN, draft, () => STARTED + 11 * 60_000)).toEqual({
    ok: true,
  });
  rec = {
    ...rec!,
    summary: {
      schema: "pipeline-run-summary-v1",
      exitCode: 0,
      status: null,
      nodes: null,
      edges: null,
      gate: null,
      duration: 600_000,
    } as never,
  };
  const out = await finalizeCandidate(
    { store, bucket, inflight: new InflightOutputs(), now: () => STARTED + 12 * 60_000 },
    RUN,
  );
  expect(out).toMatchObject({ state: "written" });
  return { bucket, key: out!.key!, text: bucket.text(out!.key!)! };
}

/** A release-shaped key (what every reader's pattern accepts) for planting the bytes. */
const RELEASE_SHAPED = "releases/shadow/20261220T010000Z-v-20261220T010000Z-abc123.json";

describe("#1052: every release reader refuses an ungated candidate", () => {
  it("the DO writes it only under candidates/ (manifest and objects), never under releases/ or objects/", async () => {
    const { bucket, key } = await writeCandidate();
    expect(key.startsWith(CANDIDATE_MANIFEST_PREFIX)).toBe(true);
    for (const k of bucket.objects.keys()) {
      expect(k.startsWith("candidates/")).toBe(true);
      expect(k.startsWith("releases/")).toBe(false);
      expect(k.startsWith("objects/")).toBe(false);
    }
    expect(
      [...bucket.objects.keys()].filter((k) => k.startsWith(CANDIDATE_OBJECT_PREFIX)),
    ).toHaveLength(2);
    // nothing in it names a version or a verdict
    const m = JSON.parse(bucket.text(key)!);
    expect(m.schema).toBe("paperpilot-candidate-v1");
    expect(m.gated).toBe(false);
    for (const k of ["version_id", "gates", "kind_of_release", "verify", "replay"])
      expect(Object.hasOwn(m, k)).toBe(false);
    expect(m.kind).toBe("ungated_candidate");
  });

  it("shadow-build / ingest-verdict / rollback: the body parser refuses the key; the loaders refuse the bytes", async () => {
    const { bucket, key, text } = await writeCandidate();
    const body = { slot: "shadow-0", run_id: RUN, manifest_key: key };
    expect(() => parseShadowBuildInput(body)).toThrow(
      expect.objectContaining({ code: "bad_manifest_key" }),
    );
    expect(() =>
      parseRollbackRunInput({ channel: "shadow", rollback_id: "rb-1", ...body }),
    ).toThrow();
    // planted under a release-shaped key: refused by kind
    await bucket.put(RELEASE_SHAPED, text);
    const planted = { slot: "shadow-0", run_id: RUN, manifest_key: RELEASE_SHAPED };
    await expect(loadShadowRunRelease(bucket as never, planted)).rejects.toMatchObject({
      code: "manifest_invalid",
    });
    await expect(loadIngestRunRelease(bucket as never, planted)).rejects.toMatchObject({
      code: "manifest_invalid",
    });
    // and under its own key, without the parser: still refused
    await expect(
      loadShadowRunRelease(bucket as never, { ...planted, manifest_key: key }),
    ).rejects.toBeTruthy();
    await expect(
      loadIngestRunRelease(bucket as never, { ...planted, manifest_key: key }),
    ).rejects.toBeTruthy();
  });

  it("replay-verdict: the key is refused; a candidate run has no gate.json (the loader finds no verdict)", async () => {
    const { bucket, key } = await writeCandidate();
    expect(() =>
      parseReplayInput({ slot: "shadow-0", run_id: RUN, promoted: TIP, manifest_key: key }),
    ).toThrow(expect.objectContaining({ code: "bad_manifest_key" }));
    await expect(
      loadReplayRun(
        bucket as never,
        {
          slot: "shadow-0",
          run_id: RUN,
          promoted: TIP,
          manifest_key: null,
        } as never,
      ),
    ).rejects.toMatchObject({ code: "verdict_missing" });
  });

  it("the Publisher's manifest check (register / repair): the key, and the bytes under a release key", async () => {
    const { bucket, key, text } = await writeCandidate();
    const row = {
      channel: "shadow",
      version_id: "v-20261220T010000Z-abc123",
      manifest_key: key,
      data_commit: TIP,
      build_epoch: 0,
      kind: "publish",
    };
    expect(validManifestKey(key, row as never)).toBe(false);
    const reader = {
      getText: async (k: string) => bucket.text(k),
      hasObject: async () => true,
    };
    expect((await checkVersionManifest(row as never, reader as never)).ok).toBe(false);
    await bucket.put(RELEASE_SHAPED, text);
    const planted = { ...row, manifest_key: RELEASE_SHAPED };
    expect(validManifestKey(RELEASE_SHAPED, planted as never)).toBe(true);
    expect((await checkVersionManifest(planted as never, reader as never)).ok).toBe(false);
  });

  it("the pointer route and the Pages Function / preview: the key never matches, the bytes never parse", async () => {
    const { key, text } = await writeCandidate();
    const expectV = { channel: "shadow" as const, version_id: "v-20261220T010000Z-abc123" };
    expect(manifestKeyMatches(key, expectV)).toBe(false);
    expect(parseManifestFiles(text, expectV)).toBeNull();
    const handler = createPublisherPointerHandler({
      publisher: () => async () =>
        new Response(JSON.stringify({ version_id: expectV.version_id, manifest_key: key }), {
          status: 200,
        }),
    } as never);
    const res = await handler(new Request("https://publisher/pointer?channel=shadow"), {
      PUBLISHER_ENABLED: "1",
      PUBLISHER_TOKEN: "t".repeat(40),
    } as never);
    expect(res.status).toBe(503);
  });
});
