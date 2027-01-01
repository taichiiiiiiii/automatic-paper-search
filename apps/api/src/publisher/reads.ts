// #1151 (design 57 §19.9.18): reads side by side, for the prod publish job and
// the theme route's preflight. What they answer is what one read after the other
// answered: results by position, and of several failures the first by position,
// never the first by time.

import type { GitHubReader } from "./commit-client.js";

/** A Worker may wait for the headers of six connections at once; a seventh only queues. */
export const READS_AT_ONCE = 6;

/**
 * `work` for every item, at most `limit` at a time. After a failure nothing new
 * starts; what runs is waited for, then the failure is thrown. Items start in
 * order, so the lowest one that fails has always been started: which error comes
 * out does not depend on timing.
 */
export async function inParallel<T, R>(
  items: readonly T[],
  work: (item: T) => Promise<R>,
  limit = READS_AT_ONCE,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const failures: Array<{ at: number; error: unknown }> = [];
  let next = 0;
  const lane = async () => {
    while (failures.length === 0 && next < items.length) {
      const at = next;
      next += 1;
      try {
        results[at] = await work(items[at] as T);
      } catch (error) {
        failures.push({ at, error });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  if (failures.length > 0) throw failures.reduce((a, b) => (b.at < a.at ? b : a)).error;
  return results;
}

/** A few different reads side by side, under the same rules. */
export async function together<T extends unknown[]>(
  ...tasks: { [K in keyof T]: () => Promise<T[K]> }
): Promise<T> {
  return (await inParallel(tasks as Array<() => Promise<unknown>>, (task) => task())) as T;
}

/** A git object by its full id: its bytes can not change. */
const OBJECT_RE = /^\/git\/(?:commits|trees|blobs)\/[0-9a-f]{40}(?:\?recursive=1)?$/;

/**
 * The same client, reading each git object once while it lives (one job, one
 * token). Refs and compares always go to GitHub: develop's tip is never
 * remembered. A failed read is not remembered either.
 */
export function readObjectsOnce<C extends GitHubReader>(client: C): C {
  const get = client.get.bind(client);
  const seen = new Map<string, ReturnType<GitHubReader["get"]>>();
  client.get = (path, allow = []) => {
    if (allow.length > 0 || !OBJECT_RE.test(path)) return get(path, allow);
    const known = seen.get(path);
    if (known !== undefined) return known;
    const read = get(path);
    seen.set(path, read);
    read.catch(() => seen.delete(path));
    return read;
  };
  return client;
}
