// #1150 (#570 PR 2): a verify run sends its release objects 6 at a time, so the
// slot's Durable Object gets overlapping uploads. Every edit of the run record
// is a read and a write of the whole record; here the storage gives other work
// a turn at each call (no input gate), the worst case for a lost entry.
import { describe, expect, it, vi } from "vitest";
import type { PipelineRunRecord } from "../../src/pipeline/container-run.js";
import { sha256Hex } from "../../src/pipeline/run-output.js";

vi.mock("cloudflare:workers", () => {
  class DurableObject {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  }
  class WorkerEntrypoint {}
  return { DurableObject, WorkerEntrypoint };
});

const RUN = "v-uploads-1150";
const turn = () => new Promise<void>((done) => setTimeout(done, 0));

async function slot(r2Put: (key: string) => Promise<unknown>, failPut = 0) {
  let puts = 0;
  const { PipelineContainer } = await import("../../src/pipeline/worker.js");
  const record: PipelineRunRecord = {
    runId: RUN,
    lane: "background",
    startedAt: Date.parse("2026-12-31T10:00:00Z"),
    slot: "shadow-1",
    gate: { tip: "a1".repeat(20), tree: "b2".repeat(20) },
  };
  const stored = new Map<string, unknown>([["run", record]]);
  const ctx = {
    container: { running: false },
    id: { toString: () => "shadow-1" },
    storage: {
      get: async (k: string) => {
        const v = structuredClone(stored.get(k));
        await turn();
        return v;
      },
      put: async (k: string, v: unknown) => {
        await turn();
        puts += 1;
        if (puts === failPut) throw new Error("storage down");
        stored.set(k, structuredClone(v));
      },
    },
  };
  const env = { SHADOW_R2: { put: (key: string) => r2Put(key) } };
  return {
    object: new PipelineContainer(ctx as never, env as never),
    entries: () => (stored.get("run") as PipelineRunRecord).release?.objects ?? [],
  };
}

const files = async (n: number) =>
  Promise.all(
    Array.from({ length: n }, async (_, i) => {
      const bytes = new TextEncoder().encode(`file ${i}\n`);
      return { ok: true as const, kind: "object" as const, sha256: await sha256Hex(bytes), bytes };
    }),
  );

describe("#1150: overlapping release uploads", () => {
  it("keeps every entry of the run record, each marked stored", async () => {
    const { object, entries } = await slot(async () => {
      await turn();
      return {};
    });
    const uploads = await files(24);
    const answers = await Promise.all(uploads.map((u) => object.storeRelease(RUN, u)));
    expect(answers.every((a) => a.ok)).toBe(true);
    expect(
      entries()
        .map((o) => o.sha256)
        .sort(),
    ).toEqual(uploads.map((u) => u.sha256).sort());
    expect(entries().every((o) => o.stored)).toBe(true);
  });

  it("a failed R2 write removes its own entry only", async () => {
    const uploads = await files(6);
    const bad = uploads[2]!.sha256;
    const { object, entries } = await slot(async (key) => {
      await turn();
      if (key.endsWith(bad)) throw new Error("r2 down");
      return {};
    });
    const answers = await Promise.all(uploads.map((u) => object.storeRelease(RUN, u)));
    expect(answers.map((a) => a.ok)).toEqual([true, true, false, true, true, true]);
    expect(
      entries()
        .map((o) => o.sha256)
        .sort(),
    ).toEqual(
      uploads
        .map((u) => u.sha256)
        .filter((s) => s !== bad)
        .sort(),
    );
    expect(entries().every((o) => o.stored)).toBe(true);
  });

  it("a storage error fails its own upload and blocks none after it", async () => {
    const uploads = await files(4);
    const { object, entries } = await slot(async () => ({}), 1);
    const answers = await Promise.allSettled(uploads.map((u) => object.storeRelease(RUN, u)));
    expect(answers.filter((a) => a.status === "rejected")).toHaveLength(1);
    expect(entries()).toHaveLength(3);
  });

  it("the R2 writes themselves overlap", async () => {
    let open = 0;
    let most = 0;
    const { object } = await slot(async () => {
      open += 1;
      most = Math.max(most, open);
      await new Promise((done) => setTimeout(done, 50));
      open -= 1;
      return {};
    });
    await Promise.all((await files(6)).map((u) => object.storeRelease(RUN, u)));
    expect(most).toBeGreaterThan(1);
  });
});
