/**
 * #776 test double for `@huggingface/transformers`: like onnxruntime-node,
 * the extractor runs synchronously on its thread. A text `block:<ms>`
 * keeps the thread busy for that long; every text maps to a fixed 2-d
 * unit vector, so the main thread and the worker give the same numbers.
 */

export const env = { cacheDir: null, allowRemoteModels: true };

export const calls = [];

export async function pipeline(task, model, opts) {
  calls.push({ task, model, opts });
  return async (texts) => {
    let ms = 0;
    for (const t of texts) {
      const m = /^block:(\d+)$/.exec(t);
      if (m) ms += Number(m[1]);
    }
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // busy: the thread does nothing else meanwhile
    }
    const vectors = texts.map((t) => {
      const a = t.length;
      const n = Math.hypot(a, 1);
      return [a / n, 1 / n];
    });
    return { tolist: () => vectors };
  };
}
