// An in-memory DurableObjectState for the QuotaCounter tests: values are
// copied in and out like the real storage, `transaction` undoes every write
// when its closure throws and runs alone (the real one blocks other events),
// and `log` lists the writes in order.

export class FakeDoState {
  readonly map = new Map<string, unknown>();
  readonly log: string[] = [];
  alarmAt: number | null = null;
  /** Makes the n-th write from now throw (1 = the next one). */
  failWrite = 0;
  private queue: Promise<unknown> = Promise.resolve();

  private write(entry: string, apply: () => void): void {
    if (this.failWrite > 0) {
      this.failWrite -= 1;
      if (this.failWrite === 0) throw new Error("storage write failed");
    }
    this.log.push(entry);
    apply();
  }

  readonly storage = {
    get: async (key: string) => structuredClone(this.map.get(key)),
    put: async (key: string, value: unknown) =>
      this.write(`put ${key}`, () => this.map.set(key, structuredClone(value))),
    delete: async (key: string) => {
      const had = this.map.has(key);
      this.write(`delete ${key}`, () => this.map.delete(key));
      return had;
    },
    list: async ({ prefix }: { prefix: string }) =>
      new Map(
        [...this.map]
          .filter(([key]) => key.startsWith(prefix))
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([key, value]) => [key, structuredClone(value)]),
      ),
    transaction: <T>(fn: (txn: unknown) => Promise<T>): Promise<T> => {
      const run = this.queue.then(async () => {
        const before = new Map(this.map);
        try {
          return await fn(this.storage);
        } catch (error) {
          this.map.clear();
          for (const [key, value] of before) this.map.set(key, value);
          throw error;
        }
      });
      this.queue = run.catch(() => undefined);
      return run;
    },
    getAlarm: async () => this.alarmAt,
    setAlarm: async (at: number) => {
      this.alarmAt = at;
    },
  };

  /** Everything stored, key order fixed. */
  dump(): Record<string, unknown> {
    return Object.fromEntries([...this.map].sort(([a], [b]) => (a < b ? -1 : 1)));
  }

  asState(): DurableObjectState {
    return this as unknown as DurableObjectState;
  }
}

/** A namespace whose single object is `object`, like idFromName("quota"). */
export function namespaceOf(object: {
  fetch(request: Request): Promise<Response>;
}): DurableObjectNamespace {
  return {
    idFromName: (name: string) => name,
    get: () => ({
      fetch: (input: string | Request, init?: RequestInit) =>
        object.fetch(input instanceof Request ? input : new Request(input, init)),
    }),
  } as unknown as DurableObjectNamespace;
}
