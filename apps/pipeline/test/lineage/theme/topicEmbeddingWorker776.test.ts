/**
 * #776: the topic-gate embedding must not stop the event loop while a
 * reserved global Pacer slot is waiting to be used.
 *
 * Run 50531986921: the quick run reserved its first arXiv slot (seed
 * prefetch), then embedded the topic-gate pool on the main thread;
 * onnxruntime-node runs synchronously, the loop stood still ~7.5 s, the
 * slot's timer fired past the 1 s grace and the slot was lost twice
 * (first page after 36,991 ms for a granted wait of 16,053 ms).
 *
 * Reproduced with a fake Pacer (real timers: a blocked thread cannot be
 * simulated on a virtual clock) and a fake model that blocks its thread
 * like onnxruntime-node. Acceptance: the first arXiv send is within the
 * Pacer's wait + 1.5 s.
 */
import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import {
  PacerClient,
  type PacerFetch,
  type PacerHttpResponse,
} from "../../../src/lineage/shared/pacerClient.js";
import { ArxivPacer, PRIORITY_PREFETCH } from "../../../src/lineage/theme/arxivPacer.js";
import {
  createTransformersEmbedder,
  type TopicEmbedder,
} from "../../../src/lineage/theme/topicEmbedding.js";

const FAKE_MODEL = new URL("./fixtures/blockingTransformers776.mjs", import.meta.url).href;
/** The Pacer's granted wait for the first arXiv slot (scaled down). */
const WAIT_MS = 400;
/** How long one embedding batch blocks its thread (run: ~7.5 s). */
const BLOCK_MS = 2_500;
const ACCEPT_MS = WAIT_MS + 1_500;

function answer(status: number, body: unknown): PacerHttpResponse {
  return { status, headers: { get: () => null }, json: async () => body };
}

function fakePacer(): { fetchImpl: PacerFetch; reserves: () => number } {
  let n = 0;
  const fetchImpl: PacerFetch = async (url) => {
    await new Promise((r) => setTimeout(r, 20)); // round trip
    if (url.endsWith("/reserve")) {
      n += 1;
      return answer(200, {
        ok: true,
        reservationId: `arxiv_${n}`,
        notBefore: Date.now() + WAIT_MS,
        waitMs: WAIT_MS,
        intervalMs: 16_500,
        expiresAt: Date.now() + WAIT_MS + 5_000,
      });
    }
    return answer(200, { ok: true });
  };
  return { fetchImpl, reserves: () => n };
}

/** The quick run's order: queue the seed-page prefetch, then embed the
 * topic-gate pool. Returns when the first arXiv request started. */
async function firstArxivSend(embedder: TopicEmbedder) {
  const pacer = fakePacer();
  const clock = () => performance.now();
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const gate = new PacerClient({
    url: "https://pacer.example.workers.dev",
    token: "test-pacer-token-776",
    lane: "quick",
    runId: "776-1",
    fetchImpl: pacer.fetchImpl,
    clock,
    sleep,
    logger: { warn: () => {} },
  });
  const arxiv = new ArxivPacer({ sleep, clock, delayMs: 15_000, gate });
  const t0 = clock();
  let sentAfter = Number.NaN;
  const ticket = arxiv.schedule(async () => {
    sentAfter = clock() - t0;
    return "page";
  }, PRIORITY_PREFETCH);
  const vectors = await embedder.embed([`block:${BLOCK_MS}`, "graph", "neural network"]);
  expect(await ticket.promise).toBe("page");
  return { sentAfter, vectors, stats: gate.stats, reserves: pacer.reserves() };
}

describe("#776: embedding vs a reserved arXiv slot", () => {
  it("on the main thread (before #776) the blocked loop loses the slot", async () => {
    const r = await firstArxivSend(
      createTransformersEmbedder({ importModule: () => import(FAKE_MODEL), worker: false }),
    );
    expect(r.stats.graceRetries).toBeGreaterThanOrEqual(1);
    expect(r.reserves).toBeGreaterThanOrEqual(2);
    expect(r.sentAfter).toBeGreaterThan(ACCEPT_MS);
  }, 20_000);

  it("in the worker thread the first arXiv send is within the Pacer wait + 1.5 s", async () => {
    const r = await firstArxivSend(
      createTransformersEmbedder({ workerImportSpecifier: FAKE_MODEL }),
    );
    expect(r.stats.graceRetries).toBe(0);
    expect(r.reserves).toBe(1);
    expect(r.stats.sends).toBe(1);
    expect(r.sentAfter).toBeLessThanOrEqual(ACCEPT_MS);
  }, 20_000);

  it("the worker returns the main thread's numbers, batch by batch", async () => {
    const texts = Array.from({ length: 37 }, (_, i) => `paper ${"x".repeat(i)}`);
    const main = await createTransformersEmbedder({
      importModule: () => import(FAKE_MODEL),
      worker: false,
    }).embed(texts);
    const worker = await createTransformersEmbedder({ workerImportSpecifier: FAKE_MODEL }).embed(
      texts,
    );
    expect(worker).toEqual(main);
    expect(worker).toHaveLength(37);
  }, 20_000);

  it("a failing worker hands the batch (and the rest) to the main thread", async () => {
    const warns: string[] = [];
    let imports = 0;
    const embedder = createTransformersEmbedder({
      worker: true,
      workerImportSpecifier: new URL("./fixtures/no-such-model-776.mjs", import.meta.url).href,
      importModule: () => {
        imports += 1;
        return import(FAKE_MODEL);
      },
      logger: { warn: (m) => warns.push(m) },
    });
    expect(await embedder.embed(["ab"])).toEqual([[2 / Math.hypot(2, 1), 1 / Math.hypot(2, 1)]]);
    expect(await embedder.embed(["abc"])).toHaveLength(1);
    expect(imports).toBe(1);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("embedding worker failed");
  }, 20_000);

  it("follow-up: two embed() calls in flight when the worker fails both reach the main thread", async () => {
    // Both batches are pending in the worker when it fails; before the fix
    // the second catch called close() on the null the first one left
    // (TypeError instead of the main-thread fallback).
    const warns: string[] = [];
    let imports = 0;
    const embedder = createTransformersEmbedder({
      worker: true,
      workerImportSpecifier: new URL("./fixtures/no-such-model-776.mjs", import.meta.url).href,
      importModule: () => {
        imports += 1;
        return import(FAKE_MODEL);
      },
      logger: { warn: (m) => warns.push(m) },
    });
    const [a, b] = await Promise.all([embedder.embed(["ab"]), embedder.embed(["abc", "d"])]);
    expect(a).toEqual([[2 / Math.hypot(2, 1), 1 / Math.hypot(2, 1)]]);
    expect(b).toEqual([
      [3 / Math.hypot(3, 1), 1 / Math.hypot(3, 1)],
      [1 / Math.hypot(1, 1), 1 / Math.hypot(1, 1)],
    ]);
    expect(imports).toBe(1);
    expect(warns).toHaveLength(1);
  }, 20_000);

  it("a model that cannot load still fails (the caller falls back to the term rule)", async () => {
    const embedder = createTransformersEmbedder({
      worker: true,
      workerImportSpecifier: new URL("./fixtures/no-such-model-776.mjs", import.meta.url).href,
      importModule: () =>
        Promise.reject(new Error("Cannot find package '@huggingface/transformers'")),
    });
    await expect(embedder.embed(["a"])).rejects.toThrow(/Cannot find package/);
  }, 20_000);
});
