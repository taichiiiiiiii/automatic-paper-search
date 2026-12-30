// #1108 (design 57 §19.9.2): the `theme_route` key. Anything that is not
// exactly one of the three forms reads as `github`.

import { describe, expect, it, vi } from "vitest";
import type { RouteReply, ThemeRouteBackend } from "../../src/lib/route-ledger.js";
import { parseThemeRoute, readThemeRoute, takeThemeRoute } from "../../src/lib/theme-route.js";

const kv = (raw: string | null) => ({
  reads: [] as string[],
  async get(key: string) {
    this.reads.push(key);
    return raw;
  },
});
const GITHUB = { v: 1, mode: "github" };

describe("readThemeRoute", () => {
  it.each([
    ['{"v":1,"mode":"github"}', GITHUB],
    ['{"v":1,"mode":"cloudflare"}', { v: 1, mode: "cloudflare" }],
    [
      '{"v":1,"mode":"canary","slugs":["a-b"]}',
      { v: 1, mode: "canary", slugs: ["a-b"], hold: true },
    ],
    [
      '{"v":1,"mode":"canary","slugs":["a","b"],"hold":true}',
      { v: 1, mode: "canary", slugs: ["a", "b"], hold: true },
    ],
    [
      '{"v":1,"mode":"canary","slugs":["a"],"hold":false}',
      { v: 1, mode: "canary", slugs: ["a"], hold: false },
    ],
  ])("reads %s", async (raw, setting) => {
    expect(await readThemeRoute(kv(raw))).toEqual({ setting, key: "valid" });
  });

  it("a missing key and a KV exception are github, and told apart", async () => {
    const missing = kv(null);
    expect(await readThemeRoute(missing)).toEqual({ setting: GITHUB, key: "missing" });
    expect(missing.reads).toEqual(["theme_route"]);
    const down = {
      async get(): Promise<string | null> {
        throw new Error("KV down");
      },
    };
    expect(await readThemeRoute(down)).toEqual({ setting: GITHUB, key: "unreadable" });
  });

  it("a KV that never answers is github after 2 seconds", async () => {
    vi.useFakeTimers();
    try {
      const answer = vi.fn();
      readThemeRoute({ get: () => new Promise<never>(() => {}) }).then(answer);
      await vi.advanceTimersByTimeAsync(1_999);
      expect(answer).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(answer).toHaveBeenCalledWith({ setting: GITHUB, key: "unreadable" });
    } finally {
      vi.useRealTimers();
    }
  });

  const eleven = JSON.stringify(Array.from({ length: 11 }, (_, i) => `s${i}`));
  it.each([
    ["empty text", ""],
    ["not JSON", "cloudflare"],
    ["cut JSON", '{"v":1,"mode":"cloudflare"'],
    ["null", "null"],
    ["a string", '"cloudflare"'],
    ["an array", '[{"v":1,"mode":"cloudflare"}]'],
    ["no v", '{"mode":"cloudflare"}'],
    ["another v", '{"v":2,"mode":"cloudflare"}'],
    ["v as text", '{"v":"1","mode":"cloudflare"}'],
    ["no mode", '{"v":1}'],
    ["an unknown mode", '{"v":1,"mode":"Cloudflare"}'],
    ["an extra field", '{"v":1,"mode":"cloudflare","note":"x"}'],
    ["__proto__ as an extra field", '{"v":1,"mode":"cloudflare","__proto__":{}}'],
    ["hold outside canary", '{"v":1,"mode":"cloudflare","hold":true}'],
    ["slugs outside canary", '{"v":1,"mode":"cloudflare","slugs":["a"]}'],
    ["canary without slugs", '{"v":1,"mode":"canary"}'],
    ["canary with no slug", '{"v":1,"mode":"canary","slugs":[]}'],
    ["canary with 11 slugs", `{"v":1,"mode":"canary","slugs":${eleven}}`],
    ["slugs as text", '{"v":1,"mode":"canary","slugs":"a"}'],
    ["a theme name for a slug", '{"v":1,"mode":"canary","slugs":["Graph Neural Network"]}'],
    ["one bad slug among good ones", '{"v":1,"mode":"canary","slugs":["a",1]}'],
    ["a slug too long", `{"v":1,"mode":"canary","slugs":["${"a".repeat(65)}"]}`],
    ["hold as text", '{"v":1,"mode":"canary","slugs":["a"],"hold":"false"}'],
    ["hold as null", '{"v":1,"mode":"canary","slugs":["a"],"hold":null}'],
    ["canary with an extra field", '{"v":1,"mode":"canary","slugs":["a"],"percent":10}'],
  ])("%s is github", async (_name, raw) => {
    expect(await readThemeRoute(kv(raw))).toEqual({ setting: GITHUB, key: "invalid" });
  });

  it("parses what it returned (the ledger parses the setting again)", () => {
    const setting = parseThemeRoute({ v: 1, mode: "canary", slugs: ["a"] });
    expect(parseThemeRoute(JSON.parse(JSON.stringify(setting)))).toEqual(setting);
  });
});

describe("takeThemeRoute", () => {
  const request = {
    slug: "a-b",
    theme: "A B",
    request_id: "theme-11111111-1111-4111-8111-111111111111",
  };
  const answering = (reply: RouteReply | (() => Promise<RouteReply>)) => {
    const calls: unknown[] = [];
    const backend: ThemeRouteBackend = async (op, body) => {
      calls.push([op, body]);
      return typeof reply === "function" ? reply() : reply;
    };
    return { calls, backend };
  };
  const UNANSWERED = { answered: false, route: "github", new_only: true };

  const CLOUDFLARE = { v: 1, mode: "cloudflare" } as const;

  it("makes one ledger call, with the setting it was given", async () => {
    const { calls, backend } = answering({
      status: 200,
      body: { ok: true, claimed: true, route: "cloudflare", epoch: 1, hold: false },
    });
    expect(await takeThemeRoute(CLOUDFLARE, backend, request)).toEqual({
      answered: true,
      claimed: true,
      route: "cloudflare",
      epoch: 1,
      hold: false,
    });
    expect(calls).toEqual([["take", { ...request, setting: { v: 1, mode: "cloudflare" } }]]);
  });

  it.each([
    ["a refusal", { status: 409, body: { ok: false } }],
    ["another shape", { status: 200, body: { hello: "world" } }],
    ["an unknown route", { status: 200, body: { ok: true, claimed: true, route: "x" } }],
    [
      "an exception",
      async () => {
        throw new Error("DO down");
      },
    ],
    ["no answer", () => new Promise<RouteReply>(() => undefined)],
  ] as Array<[string, RouteReply | (() => Promise<RouteReply>)]>)(
    "%s from the ledger is GitHub with new_only",
    async (_name, reply) => {
      const { backend } = answering(reply);
      expect(await takeThemeRoute(CLOUDFLARE, backend, request, 20)).toEqual(UNANSWERED);
    },
  );

  it("a backend that cannot be built is GitHub too", async () => {
    const broken: ThemeRouteBackend = () => {
      throw new TypeError("no binding");
    };
    expect(await takeThemeRoute(CLOUDFLARE, broken, request)).toEqual(UNANSWERED);
  });
});
