// #1203: the private ledger over the two real slots (slot-world.ts). The real class
// PrivateLedger with its alarm; the test file mocks `cloudflare:workers`, opens the
// switch and gives privatePair the run form that design 58 row 5c will add.

import { vi } from "vitest";
import type { PrivatePair, PrivateStart } from "../../src/pipeline/private-ledger.js";
import { PrivateLedger } from "../../src/pipeline/private-object.js";
import type { PrivateSlotBackend } from "../../src/pipeline/private-pair.js";
import { routedSpecs } from "../../src/pipeline/routed-runs.js";
import { world } from "./slot-world.js";

export const THEME = "Secret Theme";
export const SHA = { tip: "1a".repeat(20), tree: "2b".repeat(20) };
export const privateId = (n: number) =>
  `private-00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** Row 5c's part, for tests: the same containers, marked private. */
export function withRunForm(
  pair: PrivatePair,
  slot: (name: "shadow-0" | "shadow-1") => PrivateSlotBackend,
): PrivatePair {
  const go = async (which: "a" | "v", build: string, theme: string, at: typeof SHA) => {
    const spec = routedSpecs({ request_id: build, theme, ...at })[which];
    spec.routed = { request_id: build, private: true };
    const stub = slot(which === "a" ? "shadow-0" : "shadow-1") as unknown as {
      start(s: unknown): Promise<{ body: { ok: boolean; error?: string } }>;
    };
    const { body } = await stub.start(spec);
    const answer: PrivateStart = body.ok
      ? { ok: true }
      : {
          ok: false,
          error: body.error ?? "",
          again: ["busy", "cost_permit_unavailable"].includes(body.error ?? ""),
        };
    return answer;
  };
  return {
    ...pair,
    start: ({ build_id, theme, ...at }) => go("a", build_id, theme, at),
    verify: ({ build_id, ...at }) => go("v", build_id, "unused", at),
  };
}

export function privateWorld(mode: string | undefined = "enforce") {
  const w = world(mode);
  const store = new Map<string, unknown>();
  const box = { alarm: null as number | null, writes: 0 };
  const storage = {
    kv: {
      get: (k: string) => structuredClone(store.get(k)),
      put: (k: string, v: unknown) => {
        box.writes += 1;
        store.set(k, structuredClone(v));
      },
      delete: (k: string) => store.delete(k),
      list: ({ prefix }: { prefix: string }) =>
        [...store].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1)),
    },
    transactionSync: <T>(fn: () => T): T => {
      const before = new Map(store);
      try {
        return fn();
      } catch (error) {
        store.clear();
        for (const [k, v] of before) store.set(k, v);
        throw error;
      }
    },
    setAlarm: async (at: number) => {
      box.alarm = at;
    },
    deleteAlarm: async () => {
      box.alarm = null;
    },
  };
  const make = () => new PrivateLedger({ storage } as never, w.env as never);
  const p = Object.assign(w, {
    store,
    box,
    ledger: make(),
    /** A new instance over the same storage. */
    evict() {
      p.ledger = make();
    },
    row: (n: number) => store.get(`row:${privateId(n)}`) as Record<string, unknown> | undefined,
    build: (n: number) => String(p.row(n)?.build_id),
    accept: (n: number, month_cap = 15) => p.ledger.accept({ request_id: privateId(n), month_cap }),
    turn: (n: number) => p.ledger.turn({ request_id: privateId(n) }),
    start: (n: number) => p.ledger.start({ request_id: privateId(n), theme: THEME, ...SHA }),
    verify: (n: number) => p.ledger.verify({ request_id: privateId(n), ...SHA }),
    finish: (n: number) => p.ledger.finish({ request_id: privateId(n) }),
    cancel: (n: number) => p.ledger.cancel({ request_id: privateId(n) }),
    fail: (n: number, reason: string) => p.ledger.fail({ request_id: privateId(n), reason }),
    /** Request `n` up to its first run. */
    async building(n: number) {
      await p.accept(n);
      await p.turn(n);
      return p.start(n);
    },
    /** Time passes; the alarm runs when it is due, as the runtime would. */
    async pass(ms: number) {
      const end = Date.now() + ms;
      while (box.alarm !== null && box.alarm <= end) {
        vi.setSystemTime(Math.max(box.alarm, Date.now()));
        box.alarm = null;
        await p.ledger.alarm();
      }
      vi.setSystemTime(end);
    },
    used: async () => (await p.ledger.state()).used,
    holds: () => [w.s0, w.s1].map((s) => s.storage.has("private-hold")),
    usd: async () => {
      const [month] = await w.s0.object.costState();
      if (month === undefined || "error" in month) throw new Error("unreadable");
      return month.counted_usd;
    },
    /** The next call of this method of a slot throws, after it acted or before. */
    lose(slot: "s0" | "s1", method: string, acted: boolean) {
      const object = w[slot].object as unknown as Record<string, (...a: never[]) => unknown>;
      const real = object[method]!.bind(object);
      vi.spyOn(object, method).mockImplementationOnce(async (...args: never[]) => {
        if (acted) await real(...args);
        throw new Error(`connection lost, ${THEME}`);
      });
    },
  });
  return p;
}
export type PrivateWorld = ReturnType<typeof privateWorld>;
