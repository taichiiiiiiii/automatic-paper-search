// #1108 PR 6: a visitor's POST while `theme_route` says something other than
// `github` (design 57 §19.9.2, §19.9.4). The real app over the real QuotaCounter;
// today1108.test.ts has the values that mean `github`.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/app.js";
import {
  productionInflightBackend,
  productionQuotaBackend,
  productionRehearsalBackend,
  productionThemeRouteBackend,
  QuotaCounter,
} from "../../src/durable/quota-object.js";
import type { ThemeRouteBackend } from "../../src/lib/route-ledger.js";
import { clearRunStatusCache } from "../../src/lib/run-status.js";
import type { VisitorRow } from "../../src/routes/themes.js";
import type { Env } from "../../src/types.js";
import { FakeDoState, namespaceOf } from "../helpers/fakeDoState.js";

const ORIGIN = "https://site.test";
const ID = (n: number) => `theme-${String(n).repeat(8)}-1111-4111-8111-111111111111`;
const CLOUDFLARE = '{"v":1,"mode":"cloudflare"}';

function world(
  key: string | null,
  over: { mode?: string; ledger?: ThemeRouteBackend; keyHangs?: true } = {},
) {
  const state = new FakeDoState();
  const ns = namespaceOf(new QuotaCounter(state.asState(), {}));
  const ledger = productionThemeRouteBackend(ns);
  const w = {
    dispatches: [] as unknown[],
    dispatchStatus: 204,
    created: [] as VisitorRow[],
    handed: [] as VisitorRow[],
    logs: [] as string[],
    keyReads: 0,
    createFails: false,
    handOverFails: false,
    inflightDown: false,
  };
  let n = 0;
  const app = createApp({
    fetch: (async (url: string, init?: RequestInit) => {
      if (url.startsWith("https://raw.githubusercontent.com")) return new Response("[]");
      if (url.includes("/runs?")) return Response.json({ workflow_runs: [] });
      w.dispatches.push(JSON.parse(String(init?.body)).inputs);
      return new Response(null, { status: w.dispatchStatus });
    }) as unknown as typeof fetch,
    quota: () => productionQuotaBackend(ns),
    inflight: () => {
      if (w.inflightDown) return { peek: down, claim: down, release: down };
      return productionInflightBackend(ns);
    },
    themeRoute: () => over.ledger ?? ledger,
    visitorRoute: () => ({
      create: async (own) => {
        w.created.push(own);
        if (w.createFails) throw new Error("secret message");
      },
      handOver: async (own) => {
        w.handed.push(own);
        if (w.handOverFails) throw new Error("secret message");
      },
    }),
    randomUUID: () => ID(++n).slice("theme-".length),
    log: (m) => w.logs.push(m),
  });
  const down = () => Promise.reject(new Error("DO down"));
  const env = {
    GH_OWNER: "o",
    GH_REPO: "r",
    GH_WORKFLOW_FILE: "theme-on-demand.yml",
    GH_REF: over.mode === "dry-run" ? "preview" : "develop",
    GH_DISPATCH_PAT: "pat",
    DISPATCH_MODE: over.mode ?? "live",
    CONFIG_KV: {
      get: async (name: string) => {
        if (name === "theme_route") w.keyReads += 1;
        if (name === "theme_route" && over.keyHangs) return new Promise<never>(() => {});
        return (
          { origin_allowlist: JSON.stringify([ORIGIN]), accepting: "true", theme_route: key }[
            name
          ] ?? null
        );
      },
    },
  } as unknown as Env;
  const post = async (theme: string) => {
    const response = await app.fetch(
      new Request("https://w.test/api/themes", {
        method: "POST",
        headers: {
          origin: ORIGIN,
          "content-type": "application/json",
          "cf-connecting-ip": `203.0.113.${n}`,
        },
        body: JSON.stringify({ theme }),
      }),
      env,
    );
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const row = async (id = ID(1)) =>
    (await ledger("lookup", { request_id: id })).body.row as Record<string, unknown> | undefined;
  return Object.assign(w, { post, ledger, row, state, rehearsal: productionRehearsalBackend(ns) });
}
const queued = (slug: string, n = 1) => ({
  status: 200,
  body: { ok: true, status: "queued", slug, request_id: ID(n) },
});
const NEW_ONLY = (theme: string, n = 1) => ({ theme, request_id: ID(n), new_only: "true" });

beforeEach(() => {
  clearRunStatusCache();
  vi.restoreAllMocks();
});

describe("a visitor's POST with the route open", () => {
  it("cloudflare: one row, one instance, no GitHub build; the key is read once", async () => {
    const w = world(CLOUDFLARE);
    expect(await w.post("Alpha Net")).toEqual(queued("alpha-net"));
    expect(w.created).toEqual([
      { request_id: ID(1), theme: "Alpha Net", slug: "alpha-net", epoch: 1 },
    ]);
    expect(await w.row()).toMatchObject({ state: "accepted", hold: false });
    expect(w.dispatches).toEqual([]);
    expect(w.keyReads).toBe(1);
    // The same theme again follows it.
    expect((await w.post("alpha  net")).body).toMatchObject({
      request_id: ID(1),
      deduplicated: true,
    });
    expect(w.created).toHaveLength(1);
  });

  it("another theme meanwhile goes to GitHub with new_only", async () => {
    const w = world(CLOUDFLARE);
    await w.post("Alpha Net");
    expect(await w.post("Beta Net")).toEqual(queued("beta-net", 2));
    expect(w.dispatches).toEqual([NEW_ONLY("Beta Net", 2)]);
    expect(w.created).toHaveLength(1);
  });

  it("canary: only a listed theme, held by default", async () => {
    const w = world('{"v":1,"mode":"canary","slugs":["alpha-net"]}');
    await w.post("Beta Net");
    expect(w.dispatches).toEqual([NEW_ONLY("Beta Net")]);
    await w.post("Alpha Net");
    expect(w.created).toHaveLength(1);
    expect(await w.row(ID(2))).toMatchObject({ hold: true });
  });

  it("a rehearsal in progress sends a visitor straight to GitHub", async () => {
    const w = world(CLOUDFLARE);
    const taken = await w.rehearsal("take", {
      request_id: "rehearsal-99999999-9999-4999-8999-999999999999",
      theme: "Gamma Net",
      slug: "gamma-net",
      setting: { v: 1, mode: "cloudflare" },
    });
    expect(taken.body).toMatchObject({ claimed: true, route: "cloudflare" });
    // The rehearsed theme itself too: a rehearsal's row is no visitor's.
    expect(await w.post("Gamma Net")).toEqual(queued("gamma-net"));
    expect(await w.post("Alpha Net")).toEqual(queued("alpha-net", 2));
    expect(w.dispatches).toEqual([NEW_ONLY("Gamma Net"), NEW_ONLY("Alpha Net", 2)]);
    expect(w.created).toEqual([]);
  });

  it("the breaker: GitHub from the very next request on", async () => {
    const w = world(CLOUDFLARE);
    await w.ledger("breaker_open", { reason: "x" });
    await w.post("Alpha Net");
    expect(w.dispatches).toEqual([NEW_ONLY("Alpha Net")]);
    expect(w.created).toEqual([]);
  });

  it("a refused GitHub start frees the theme", async () => {
    const w = world('{"v":1,"mode":"canary","slugs":["x"]}');
    w.dispatchStatus = 500;
    expect((await w.post("Alpha Net")).status).toBe(502);
    w.dispatchStatus = 204;
    expect((await w.post("Alpha Net")).body).not.toHaveProperty("deduplicated");
  });

  it("a dry run takes no row", async () => {
    const w = world(CLOUDFLARE, { mode: "dry-run" });
    expect((await w.post("Alpha Net")).body).toMatchObject({ status: "dry_run" });
    expect(w.created).toEqual([]);
    expect(await w.row()).toBeUndefined();
    expect(w.keyReads).toBe(0);
  });
});

describe("what fails on the way", () => {
  it.each([
    ["throws", () => Promise.reject(new Error("DO down"))],
    ["refuses", async () => ({ status: 409, body: { ok: false } })],
    ["does not answer", () => new Promise<never>(() => {})],
  ] as Array<[string, ThemeRouteBackend]>)(
    "the ledger %s: GitHub with new_only, no instance",
    async (_name, ledger) => {
      const w = world(CLOUDFLARE, { ledger });
      expect(await w.post("Alpha Net")).toEqual(queued("alpha-net"));
      expect(w.dispatches).toEqual([NEW_ONLY("Alpha Net")]);
      expect(w.created).toEqual([]);
    },
  );

  it("its answer is lost: the row stays for the patrol beside the GitHub build", async () => {
    let inner: ThemeRouteBackend | null = null;
    const w = world(CLOUDFLARE, {
      ledger: async (op, body) => {
        await inner?.(op, body);
        throw new Error("lost");
      },
    });
    inner = w.ledger;
    await w.post("Alpha Net");
    expect(w.dispatches).toEqual([NEW_ONLY("Alpha Net")]);
    expect(await w.row()).toMatchObject({ state: "accepted" });
  });

  it("no Workflow: handed over by the one function, and queued either way", async () => {
    for (const handOverFails of [false, true]) {
      const w = world(CLOUDFLARE);
      Object.assign(w, { createFails: true, handOverFails });
      expect(await w.post("Alpha Net")).toEqual(queued("alpha-net"));
      expect(w.handed).toEqual(w.created);
      // The reception itself starts nothing: that is the one function's.
      expect(w.dispatches).toEqual([]);
      expect(w.logs.join()).not.toContain("secret");
      expect(w.logs).toHaveLength(handOverFails ? 2 : 1);
    }
  });

  it("the key does not answer: after 2 seconds, exactly today's GitHub start", async () => {
    const w = world(CLOUDFLARE, { keyHangs: true });
    expect(await w.post("Alpha Net")).toEqual(queued("alpha-net"));
    expect(w.dispatches).toEqual([{ theme: "Alpha Net", request_id: ID(1) }]);
    expect(w.created).toEqual([]);
  });

  it("the key says github but the in-flight ledger does not answer: new_only", async () => {
    for (const key of [null, '{"v":1,"mode":"github"}']) {
      const w = world(key);
      await w.post("Beta Net");
      expect(w.dispatches).toEqual([{ theme: "Beta Net", request_id: ID(1) }]);
      w.inflightDown = true;
      expect(await w.post("Alpha Net")).toEqual(queued("alpha-net", 2));
      expect(w.dispatches[1]).toEqual(NEW_ONLY("Alpha Net", 2));
      expect(w.created).toEqual([]);
    }
  });
});
