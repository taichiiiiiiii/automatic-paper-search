// #1151 (design 57 §19.9.18): reads side by side answer what one after the other did.

import { describe, expect, it } from "vitest";
import type { GitHubReader } from "../../src/publisher/commit-client.js";
import { inParallel, READS_AT_ONCE, readObjectsOnce, together } from "../../src/publisher/reads.js";

const after = <T>(ms: number, value: T) =>
  new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

describe("inParallel", () => {
  it("never more than six at once, and the answers in the items' order", async () => {
    let now = 0;
    let most = 0;
    const items = Array.from({ length: 40 }, (_, i) => i);
    const out = await inParallel(items, async (i) => {
      now += 1;
      most = Math.max(most, now);
      await after((i * 7) % 5, null);
      now -= 1;
      return i * 2;
    });
    expect(out).toEqual(items.map((i) => i * 2));
    expect(most).toBe(READS_AT_ONCE);
    expect(READS_AT_ONCE).toBeLessThanOrEqual(6);
  });
  it("of several failures the first by position, though a later one came sooner", async () => {
    const work = async (i: number) => {
      if (i === 1) await after(15, null);
      if (i === 1 || i === 3) throw new Error(`item ${i}`);
      return i;
    };
    await expect(inParallel([0, 1, 2, 3, 4], work)).rejects.toThrow("item 1");
  });
  it("a failure starts nothing new, and what runs is waited for", async () => {
    const started: number[] = [];
    const ended: number[] = [];
    const run = inParallel(
      Array.from({ length: 20 }, (_, i) => i),
      async (i) => {
        started.push(i);
        if (i === 0) throw new Error("no");
        await after(10, null);
        ended.push(i);
      },
    );
    await expect(run).rejects.toThrow("no");
    expect(started).toEqual([0, 1, 2, 3, 4, 5]);
    expect(ended).toEqual([1, 2, 3, 4, 5]);
  });
  it("nothing to do", async () => {
    expect(await inParallel([], async () => 1)).toEqual([]);
  });
});

it("together: each answer in its own place", async () => {
  const [a, b] = await together(
    () => after(5, "a"),
    async () => 2,
  );
  expect([a, b]).toEqual(["a", 2]);
});

describe("readObjectsOnce", () => {
  const A = "a".repeat(40);
  const client = () => {
    const asked: string[] = [];
    let fail = 0;
    const reader = {
      get: async (path: string) => {
        asked.push(path);
        if (fail > 0) {
          fail -= 1;
          throw new Error("502");
        }
        return { status: 200, body: { n: asked.length } };
      },
    } as unknown as GitHubReader;
    return { asked, reader: readObjectsOnce(reader), failNext: () => (fail = 1) };
  };
  it.each([
    `/git/commits/${A}`,
    `/git/trees/${A}`,
    `/git/trees/${A}?recursive=1`,
    `/git/blobs/${A}`,
  ])("once: %s", async (path) => {
    const { asked, reader } = client();
    const [one, two] = await Promise.all([reader.get(path), reader.get(path)]);
    expect(await reader.get(path)).toEqual(one);
    expect(two).toEqual(one);
    expect(asked).toEqual([path]);
  });
  it("a listing and the recursive one are two objects", async () => {
    const { asked, reader } = client();
    await reader.get(`/git/trees/${A}`);
    await reader.get(`/git/trees/${A}?recursive=1`);
    expect(asked).toHaveLength(2);
  });
  it.each([
    "/git/ref/heads/develop",
    `/compare/${A}...${A}`,
    "/git/trees/develop",
    `/commits/${A}`,
  ])("every time: %s", async (path) => {
    const { asked, reader } = client();
    await reader.get(path);
    await reader.get(path);
    expect(asked).toEqual([path, path]);
  });
  it("a failed read is thrown, and made again the next time", async () => {
    const { asked, reader, failNext } = client();
    failNext();
    await expect(reader.get(`/git/blobs/${A}`)).rejects.toThrow("502");
    expect(await reader.get(`/git/blobs/${A}`)).toMatchObject({ status: 200 });
    expect(asked).toHaveLength(2);
  });
});
