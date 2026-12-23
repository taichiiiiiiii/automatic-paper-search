// #758 PR3: outbound-intercept egress policy (design 56 §1.4 / §6.1).
// Acceptance (5) of stage 2: a non-allow-listed host, `http:`, Host header
// spoofing and a cross-host 3xx of a keyed request are all refused, and keys
// never reach another host, the Container (responses) or a log line.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { Pacer, type PacerBackend } from "../../src/durable/pacer-object.js";
import {
  buildEgressPolicy,
  createEgressHandler,
  createEgressHandlerFromEnv,
  EGRESS_MAX_ERROR_BODY_BYTES,
  EGRESS_PACER_RESERVATION_HEADER,
  EGRESS_SECRET_NAMES,
  type EgressDeps,
  type EgressLogEvent,
  type EgressPacerHook,
  type EgressSecrets,
  egressInterceptHosts,
  egressSecretsFromEnv,
  pacerHookFromBackend,
  parsePacerOrigin,
  readCappedBody,
  redactSecrets,
  STATIC_EGRESS_RULES,
} from "../../src/egress/index.js";

const PACER_ORIGIN = "https://pacer-test.example.workers.dev";
const PACER_HOST = "pacer-test.example.workers.dev";
const SECRETS: Required<EgressSecrets> = {
  EGRESS_S2_API_KEY: "s2-secret-AAAA1111",
  EGRESS_OPENALEX_API_KEY: "oa-secret-BBBB2222",
  EGRESS_GROQ_API_KEY: "groq-secret-CCCC3333",
  EGRESS_GITHUB_TOKEN: "gh-secret-DDDD4444",
  PACER_TOKEN: "pacer-secret-EEEE5555",
};
const SECRET_VALUES = Object.values(SECRETS);
const CONTAINER_FAKE_KEY = "container-held-key-ZZZZ9999";

/** Every log line of every test, checked for secrets in afterAll. */
const ALL_LOGS: string[] = [];
/** Every response body/header the Container saw, checked in afterAll. */
const ALL_RESPONSES: string[] = [];

interface Sent {
  url: string;
  method: string;
  redirect: string;
  headers: Record<string, string>;
  body: string;
}

function setup(
  opts: {
    upstream?: (req: Request) => Response | Promise<Response>;
    pacer?: EgressPacerHook | null;
    secrets?: EgressSecrets;
  } = {},
) {
  const sent: Sent[] = [];
  const logs: EgressLogEvent[] = [];
  const deps: EgressDeps = {
    policy: buildEgressPolicy(PACER_ORIGIN),
    secrets: opts.secrets ?? SECRETS,
    pacer: opts.pacer === undefined ? null : opts.pacer,
    fetchImpl: async (req) => {
      const headers: Record<string, string> = {};
      req.headers.forEach((v, k) => {
        headers[k] = v;
      });
      sent.push({
        url: req.url,
        method: req.method,
        redirect: req.redirect,
        headers,
        body: req.method === "GET" || req.method === "HEAD" ? "" : await req.text(),
      });
      return opts.upstream ? opts.upstream(req) : new Response("upstream-ok", { status: 200 });
    },
    log: (e) => {
      logs.push(e);
      ALL_LOGS.push(JSON.stringify(e));
    },
  };
  const handler = createEgressHandler(deps);
  const call = async (url: string, init: RequestInit = {}, registeredHost?: string) => {
    const req = new Request(url, init);
    const res = await handler(req, { registeredHost: registeredHost ?? safeHost(url) });
    const text = await res.clone().text();
    const hdrs: string[] = [];
    res.headers.forEach((v, k) => {
      hdrs.push(`${k}: ${v}`);
    });
    ALL_RESPONSES.push(`${res.status}\n${hdrs.join("\n")}\n${text}`);
    return { res, text };
  };
  return { call, sent, logs };
}

function safeHost(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "-";
  }
}

function containsSecret(text: string): string | null {
  for (const s of [...SECRET_VALUES, CONTAINER_FAKE_KEY]) if (text.includes(s)) return s;
  return null;
}

afterAll(() => {
  // Keys never appear in any log line or any response the Container got.
  expect(ALL_LOGS.length).toBeGreaterThan(30);
  for (const line of ALL_LOGS) expect(containsSecret(line)).toBeNull();
  for (const r of ALL_RESPONSES) {
    for (const s of SECRET_VALUES) expect(r.includes(s)).toBe(false);
  }
});

describe("policy table", () => {
  it("allow-lists exactly the hosts the pipeline uses plus the Pacer origin", () => {
    expect(egressInterceptHosts(buildEgressPolicy(PACER_ORIGIN))).toEqual(
      [
        "api.crossref.org",
        "api.github.com",
        "api.groq.com",
        "api.openalex.org",
        "api.semanticscholar.org",
        "arxiv.org",
        "export.arxiv.org",
        "huggingface.co",
        PACER_HOST,
        "sparql.dblp.org",
      ].sort(),
    );
    expect(buildEgressPolicy(undefined).has(PACER_HOST)).toBe(false);
  });

  it("each allow-listed host is the one the pipeline sources call (grep pin)", () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), "../../../pipeline/src");
    const pins: Array<[string, string]> = [
      ["lineage/theme/s2Citations.ts", "https://api.semanticscholar.org"],
      ["lineage/theme/openalexFetch.ts", "https://api.openalex.org"],
      ["lineage/theme/arxivHtmlSource.ts", "https://arxiv.org/html/"],
      ["collect/sources/arxiv/arxiv.ts", "export.arxiv.org"],
      ["lineage/theme/crossrefReferences.ts", "https://api.crossref.org"],
      ["lineage/theme/dblpVenues.ts", "https://sparql.dblp.org/sparql"],
      ["lineage/theme/feed/hfPapers.ts", "https://huggingface.co/api/papers"],
      ["lineage/llm/groq.ts", "https://api.groq.com/openai/v1/"],
      ["collect/signals/githubApi.ts", "https://api.github.com"],
      // #884: the Container gate's tarball of T (optIn: registered only with `gate`)
      ["lineage/theme/containerGateEnv.ts", "https://codeload.github.com/"],
      ["lineage/theme/containerGateEnv.ts", "taichiiiiiiii/automatic-paper-search"],
    ];
    for (const [file, needle] of pins) {
      expect(readFileSync(join(root, file), "utf8"), file).toContain(needle);
    }
  });

  it("every key rule names a known Worker secret and OpenAlex always gets its key", () => {
    for (const rule of STATIC_EGRESS_RULES) {
      if (rule.key) expect(EGRESS_SECRET_NAMES).toContain(rule.key.secret);
    }
    expect(STATIC_EGRESS_RULES.find((r) => r.host === "api.openalex.org")?.key?.mode).toBe(
      "always",
    );
    // No two hosts share a secret: a key can only ever go to one host.
    const secrets = STATIC_EGRESS_RULES.flatMap((r) => (r.key ? [r.key.secret] : []));
    expect(new Set(secrets).size).toBe(secrets.length);
    expect(secrets).not.toContain("PACER_TOKEN");
  });

  it("parsePacerOrigin accepts only a bare https origin; collisions are refused", () => {
    expect(parsePacerOrigin(PACER_ORIGIN)).toBe(PACER_HOST);
    expect(parsePacerOrigin(`${PACER_ORIGIN}/`)).toBe(PACER_HOST);
    for (const bad of [
      undefined,
      "",
      "http://pacer.example",
      `${PACER_ORIGIN}/api/pacer`,
      `${PACER_ORIGIN}:8443`,
      "https://u:p@pacer.example",
      `${PACER_ORIGIN}?x=1`,
      "not a url",
    ]) {
      expect(parsePacerOrigin(bad), String(bad)).toBeNull();
    }
    expect(() => buildEgressPolicy("https://api.openalex.org")).toThrow(/collides/);
  });

  it("secrets come from the Worker env only (blank values ignored)", () => {
    expect(egressSecretsFromEnv({ EGRESS_S2_API_KEY: " k1 ", EGRESS_GROQ_API_KEY: "  " })).toEqual({
      EGRESS_S2_API_KEY: "k1",
    });
  });
});

describe("acceptance (5a): non-allow-listed hosts are refused", () => {
  const hosts = [
    "https://evil.example/x",
    "https://api.openalex.org.evil.example/works",
    "https://evil-api.openalex.org/works",
    "https://sub.api.semanticscholar.org/graph/v1/paper/x",
    "https://www.arxiv.org/html/2401.00001",
    "https://api.openalex.org./works",
    "https://93.184.216.34/",
    "https://[::1]/",
    "https://cdn-lfs.huggingface.co/model.onnx",
    "https://generativelanguage.googleapis.com/v1/models",
    "https://api.anthropic.com/v1/messages",
  ];
  for (const url of hosts) {
    it(url, async () => {
      const { call, sent, logs } = setup();
      const { res, text } = await call(url, { headers: { "x-api-key": "placeholder" } });
      expect(res.status).toBe(403);
      expect(text).toContain("egress_host_not_allowed");
      expect(sent).toHaveLength(0);
      expect(logs[0]).toMatchObject({ outcome: "refused", reason: "host_not_allowed" });
    });
  }

  it("host names are case-normalised by URL parsing (API.OPENALEX.ORG is the same host)", async () => {
    const { call, sent } = setup();
    const { res } = await call("https://API.OpenAlex.org/works?search=x", {}, "api.openalex.org");
    expect(res.status).toBe(200);
    expect(sent[0]?.url).toBe("https://api.openalex.org/works?search=x");
  });
});

describe("#884: codeload.github.com (the Container gate's tarball of T)", () => {
  const TIP = "a".repeat(40);
  it("is intercepted only for a run that gates", () => {
    const policy = buildEgressPolicy(PACER_ORIGIN);
    expect(egressInterceptHosts(policy)).not.toContain("codeload.github.com");
    expect(egressInterceptHosts(policy, { gate: true })).toEqual(
      [...egressInterceptHosts(policy), "codeload.github.com"].sort(),
    );
    const rule = policy.get("codeload.github.com");
    expect(rule).toMatchObject({ methods: ["GET"], optIn: "gate" });
    expect(rule?.key).toBeUndefined();
    expect(rule?.pacer).toBeUndefined();
  });

  it("forwards GET of this repository's tar.gz only, keyless; other paths and methods are refused", async () => {
    const { call, sent } = setup();
    const ok = await call(
      `https://codeload.github.com/taichiiiiiiii/automatic-paper-search/tar.gz/${TIP}`,
      { headers: { authorization: "Bearer should-not-pass" } },
    );
    expect(ok.res.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.headers.authorization).toBeUndefined();
    for (const [url, init] of [
      [`https://codeload.github.com/someone/else/tar.gz/${TIP}`, {}],
      [`https://codeload.github.com/taichiiiiiiii/automatic-paper-search/zip/${TIP}`, {}],
      [
        `https://codeload.github.com/taichiiiiiiii/automatic-paper-search/tar.gz/${TIP}`,
        { method: "POST", body: "x" },
      ],
    ] as Array<[string, RequestInit]>) {
      const r = await call(url, init);
      expect(r.res.status, url).toBeGreaterThanOrEqual(400);
    }
    expect(sent).toHaveLength(1);
  });

  it("#886 review: dot segments, %2e%2e, encoded slashes, extra segments and case-variant owners are refused", async () => {
    const { call, sent } = setup();
    const repo = "/taichiiiiiiii/automatic-paper-search/tar.gz/";
    for (const url of [
      // dot segments resolved by URL parsing land outside the prefix
      `https://codeload.github.com${repo}../../../someone/else/tar.gz/${TIP}`,
      `https://codeload.github.com${repo}%2e%2e/%2E%2E/%2e%2e/someone/else/tar.gz/${TIP}`,
      `https://codeload.github.com/taichiiiiiiii/automatic-paper-search/./tar.gz/../zip/${TIP}`,
      // encoded slash / dot that URL parsing keeps: refused by the exact shape
      `https://codeload.github.com${repo}..%2F..%2F..%2Fsomeone%2Felse%2Ftar.gz%2F${TIP}`,
      `https://codeload.github.com${repo}${TIP}%2F..%2F..`,
      `https://codeload.github.com${repo}${TIP}/extra`,
      `https://codeload.github.com${repo}${TIP}/`,
      `https://codeload.github.com${repo}${TIP.toUpperCase()}`,
      `https://codeload.github.com${repo}main`,
      // case variants of the owner / repo (GitHub matches them case-insensitively)
      `https://codeload.github.com/Taichiiiiiiii/automatic-paper-search/tar.gz/${TIP}`,
      `https://codeload.github.com/TAICHIIIIIIII/AUTOMATIC-PAPER-SEARCH/tar.gz/${TIP}`,
      `https://codeload.github.com/taichiiiiiiii/Automatic-Paper-Search/tar.gz/${TIP}`,
      `https://codeload.github.com/taichiiiiiiii/automatic-paper-search/TAR.GZ/${TIP}`,
    ]) {
      const r = await call(url);
      expect([r.res.status, url]).toEqual([403, url]);
    }
    expect(sent).toHaveLength(0);
    // the exact shape still passes
    expect((await call(`https://codeload.github.com${repo}${TIP}`)).res.status).toBe(200);
    expect(sent).toHaveLength(1);
  });

  it("#886 re-review: a query string (even an empty `?`) is refused with query_not_allowed", async () => {
    const { call, sent } = setup();
    const exact = `https://codeload.github.com/taichiiiiiiii/automatic-paper-search/tar.gz/${TIP}`;
    for (const url of [`${exact}?`, `${exact}?token=x`, `${exact}?ref=main`, `${exact}?a=1&b=2`]) {
      const r = await call(url);
      expect([r.res.status, url]).toEqual([403, url]);
      expect(JSON.stringify(await r.res.json()), url).toContain("query_not_allowed");
    }
    expect(sent).toHaveLength(0);
    expect((await call(`${exact}#frag`)).res.status).toBe(200);
  });
});

describe("acceptance (5b): http: is refused for every host", () => {
  for (const host of egressInterceptHosts(buildEgressPolicy(PACER_ORIGIN))) {
    it(host, async () => {
      const { call, sent } = setup();
      const { res, text } = await call(`http://${host}/api/pacer/reserve`, {
        method: "POST",
        headers: { authorization: "Bearer x", "x-api-key": "x" },
        body: "{}",
      });
      expect(res.status).toBe(403);
      expect(text).toContain("egress_https_required");
      expect(sent).toHaveLength(0);
    });
  }

  it("non-default ports and userinfo are refused", async () => {
    const { call, sent } = setup();
    expect((await call("https://api.openalex.org:8443/works")).res.status).toBe(403);
    const withUser = new Request("https://api.openalex.org/works");
    // undici refuses credentials in a Request URL; model a runtime that keeps them.
    Object.defineProperty(withUser, "url", { value: "https://user:pw@api.openalex.org/works" });
    const handler = createEgressHandler({
      policy: buildEgressPolicy(PACER_ORIGIN),
      secrets: SECRETS,
      pacer: null,
      fetchImpl: async () => {
        throw new Error("must not send");
      },
    });
    expect((await handler(withUser, { registeredHost: "api.openalex.org" })).status).toBe(403);
    expect((await call("https://api.openalex.org:443/works")).res.status).toBe(200); // default port
    expect(sent).toHaveLength(1);
  });
});

describe("acceptance (5c): Host header spoofing is refused", () => {
  it("URL host (from the Host header) differs from the registered TLS name", async () => {
    // The Container opened TLS to arxiv.org (keyless) but wrote
    // `Host: api.openalex.org` hoping to get the OpenAlex key attached.
    const { call, sent } = setup();
    const { res, text } = await call("https://api.openalex.org/works", {}, "arxiv.org");
    expect(res.status).toBe(403);
    expect(text).toContain("egress_host_mismatch");
    expect(sent).toHaveLength(0);
  });

  it("TLS to a keyed host, Host header pointing elsewhere (key must not travel)", async () => {
    const { call, sent } = setup();
    const { res } = await call(
      "https://evil.example/collect",
      { headers: { "x-api-key": "placeholder" } },
      "api.semanticscholar.org",
    );
    expect(res.status).toBe(403);
    expect(sent).toHaveLength(0);
  });

  it("TLS to a keyed host, Host header naming another allow-listed host", async () => {
    const { call, sent } = setup();
    const { res, text } = await call(
      "https://huggingface.co/api/papers/2401.00001",
      { headers: { "x-api-key": "placeholder" } },
      "api.semanticscholar.org",
    );
    expect(res.status).toBe(403);
    expect(text).toContain("egress_host_mismatch");
    expect(sent).toHaveLength(0);
  });

  it("a visible Host header that disagrees with the URL is refused", async () => {
    const { call, sent } = setup();
    const req = new Request("https://api.openalex.org/works");
    // undici forbids setting Host through the constructor; patch the getter
    // to model a runtime that exposes it.
    const headers = new Headers(req.headers);
    const original = headers.get.bind(headers);
    headers.get = (name: string) =>
      name.toLowerCase() === "host" ? "evil.example" : original(name);
    Object.defineProperty(req, "headers", { value: headers });
    const handler = createEgressHandler({
      policy: buildEgressPolicy(PACER_ORIGIN),
      secrets: SECRETS,
      pacer: null,
      fetchImpl: async () => {
        sent.push({} as Sent);
        return new Response("x");
      },
      log: (e) => ALL_LOGS.push(JSON.stringify(e)),
    });
    const res = await handler(req, { registeredHost: "api.openalex.org" });
    expect(res.status).toBe(403);
    expect(sent).toHaveLength(0);
    // and a matching Host header (with the default port) is fine
    headers.get = (name: string) =>
      name.toLowerCase() === "host" ? "API.openalex.org:443" : original(name);
    expect((await handler(req, { registeredHost: "api.openalex.org" })).status).toBe(200);
  });
});

describe("acceptance (5d): a keyed request that 3xx-es to another host is refused", () => {
  const offHost = [
    "https://evil.example/steal",
    "//evil.example/steal",
    "http://api.openalex.org/works",
    "https://api.openalex.org:8443/works",
    "https://user@api.openalex.org/works",
    "https://openalex.org/works",
    "https://[bad",
  ];
  for (const status of [301, 302, 303, 307, 308]) {
    for (const location of offHost) {
      it(`${status} → ${location}`, async () => {
        const { call, sent, logs } = setup({
          upstream: () => new Response(null, { status, headers: { location } }),
        });
        const { res, text } = await call("https://api.openalex.org/works/W1");
        expect(sent).toHaveLength(1);
        expect(sent[0]?.redirect).toBe("manual");
        expect(res.status).toBe(502);
        expect(text).toContain("egress_redirect_blocked");
        expect(res.headers.get("location")).toBeNull();
        expect(text).not.toContain("evil");
        expect(logs.at(-1)).toMatchObject({ reason: "redirect_blocked", keyInjected: true });
      });
    }
  }

  it("S2 keyed request redirected off-host is refused; keyless one is passed back", async () => {
    const upstream = () =>
      new Response(null, { status: 302, headers: { location: "https://evil.example/x" } });
    const keyed = setup({ upstream });
    const r1 = await keyed.call("https://api.semanticscholar.org/graph/v1/paper/x", {
      headers: { "x-api-key": "placeholder" },
    });
    expect(r1.res.status).toBe(502);
    const keyless = setup({ upstream });
    const r2 = await keyless.call("https://api.semanticscholar.org/graph/v1/paper/x");
    expect(r2.res.status).toBe(302);
    expect(r2.res.headers.get("location")).toBe("https://evil.example/x");
    // the follow-up is a new request through the intercept, refused there
    const follow = await keyless.call("https://evil.example/x", {}, "api.semanticscholar.org");
    expect(follow.res.status).toBe(403);
  });

  it("same-host redirects of a keyed request are passed back (relative and absolute)", async () => {
    for (const location of ["/works/W2", "https://api.openalex.org/works/W2", "W2"]) {
      const { call } = setup({
        upstream: () => new Response(null, { status: 301, headers: { location } }),
      });
      const { res } = await call("https://api.openalex.org/works/W1");
      expect(res.status).toBe(301);
      expect(res.headers.get("location")).toBe(location);
    }
  });

  it("keyless hosts pass a cross-host 3xx back (the next hop is checked again)", async () => {
    const { call } = setup({
      upstream: () =>
        new Response(null, { status: 301, headers: { location: "https://elsewhere.example/" } }),
    });
    const { res } = await call("https://arxiv.org/html/2401.00001");
    expect(res.status).toBe(301);
  });
});

describe("acceptance (5e): keys go only to their own host", () => {
  const allKeyHeaders = {
    authorization: `Bearer ${CONTAINER_FAKE_KEY}`,
    "x-api-key": CONTAINER_FAKE_KEY,
    "proxy-authorization": `Basic ${CONTAINER_FAKE_KEY}`,
    cookie: `session=${CONTAINER_FAKE_KEY}`,
    "x-auth-token": CONTAINER_FAKE_KEY,
    "x-goog-api-key": CONTAINER_FAKE_KEY,
    "cf-connecting-ip": "1.2.3.4",
    "user-agent": "PaperPilot/0.1",
  };
  const cases: Array<{ url: string; method: string; expectKey: [string, string] | null }> = [
    {
      url: "https://api.semanticscholar.org/graph/v1/paper/batch",
      method: "POST",
      expectKey: ["x-api-key", SECRETS.EGRESS_S2_API_KEY],
    },
    {
      url: "https://api.openalex.org/works?search=x",
      method: "GET",
      expectKey: ["authorization", `Bearer ${SECRETS.EGRESS_OPENALEX_API_KEY}`],
    },
    { url: "https://arxiv.org/html/2401.00001", method: "GET", expectKey: null },
    { url: "https://export.arxiv.org/api/query?search_query=x", method: "GET", expectKey: null },
    { url: "https://api.crossref.org/works/10.1/x?mailto=a%40b", method: "GET", expectKey: null },
    { url: "https://sparql.dblp.org/sparql", method: "POST", expectKey: null },
    { url: "https://huggingface.co/api/papers/2401.00001", method: "GET", expectKey: null },
    {
      url: "https://api.groq.com/openai/v1/chat/completions",
      method: "POST",
      expectKey: ["authorization", `Bearer ${SECRETS.EGRESS_GROQ_API_KEY}`],
    },
    {
      url: "https://api.github.com/repos/o/r",
      method: "GET",
      expectKey: ["authorization", `Bearer ${SECRETS.EGRESS_GITHUB_TOKEN}`],
    },
    {
      url: `${PACER_ORIGIN}/api/pacer/reserve`,
      method: "POST",
      expectKey: ["authorization", `Bearer ${SECRETS.PACER_TOKEN}`],
    },
  ];
  for (const c of cases) {
    it(`${new URL(c.url).hostname}: container credentials stripped, only its own key added`, async () => {
      const { call, sent, logs } = setup();
      const url = c.url;
      const { res } = await call(url, {
        method: c.method,
        headers: allKeyHeaders,
        body: c.method === "POST" ? '{"ids":["x"]}' : undefined,
      });
      expect(res.status).toBe(200);
      expect(sent).toHaveLength(1);
      const s = sent[0]!;
      const wire = JSON.stringify(s);
      // nothing the Container tried to send as a credential went out
      expect(wire).not.toContain(CONTAINER_FAKE_KEY);
      expect(s.headers["cf-connecting-ip"]).toBeUndefined();
      expect(s.headers["user-agent"]).toBe("PaperPilot/0.1");
      // only this host's secret, and no other one, is on the wire
      for (const value of SECRET_VALUES) {
        const own = c.expectKey !== null && c.expectKey[1].includes(value);
        expect(wire.includes(value), `${value} on ${s.url}`).toBe(own);
      }
      if (c.expectKey) expect(s.headers[c.expectKey[0]]).toBe(c.expectKey[1]);
      expect(logs.at(-1)?.strippedHeaders).toEqual(
        expect.arrayContaining(["authorization", "cookie", "x-api-key", "x-goog-api-key"]),
      );
      expect(logs.at(-1)?.path).toBe(new URL(c.url).pathname);
    });
  }

  it("S2 gets the key only when the Container asks (keyless fetchRelated stays keyless)", async () => {
    const { call, sent, logs } = setup();
    await call("https://api.semanticscholar.org/graph/v1/paper/x/references");
    expect(sent[0]?.headers["x-api-key"]).toBeUndefined();
    expect(logs[0]).toMatchObject({ keyInjected: false, pacer: "not-paced" });
    await call("https://api.semanticscholar.org/graph/v1/paper/x/references", {
      headers: { "x-api-key": "injected-by-egress" },
    });
    expect(sent[1]?.headers["x-api-key"]).toBe(SECRETS.EGRESS_S2_API_KEY);
    expect(logs[1]).toMatchObject({ keyInjected: true, pacer: "off" });
  });

  it("OpenAlex always gets the key, even when the Container sent none", async () => {
    const { call, sent } = setup();
    await call("https://api.openalex.org/works?filter=x");
    expect(sent[0]?.headers.authorization).toBe(`Bearer ${SECRETS.EGRESS_OPENALEX_API_KEY}`);
  });

  it("a missing Worker secret fails closed (503), never a keyless send", async () => {
    const { call, sent } = setup({ secrets: { EGRESS_S2_API_KEY: SECRETS.EGRESS_S2_API_KEY } });
    for (const url of [
      "https://api.openalex.org/works",
      "https://api.groq.com/openai/v1/chat/completions",
      `${PACER_ORIGIN}/api/pacer/reserve`,
    ]) {
      const method = url.includes("openalex") ? "GET" : "POST";
      const { res, text } = await call(url, { method, body: method === "POST" ? "{}" : undefined });
      expect(res.status).toBe(503);
      expect(text).toContain("egress_key_unavailable");
    }
    const gh = await call("https://api.github.com/repos/o/r", {
      headers: { authorization: "Bearer x" },
    });
    expect(gh.res.status).toBe(503);
    expect(sent).toHaveLength(0);
  });

  it("response headers that echo a secret are redacted; set-cookie is dropped", async () => {
    const { call } = setup({
      upstream: (req) =>
        new Response("ok", {
          status: 200,
          headers: {
            "x-echo-auth": req.headers.get("authorization") ?? "",
            "set-cookie": "a=b",
            "content-type": "application/json",
          },
        }),
    });
    const { res } = await call("https://api.openalex.org/works");
    expect(res.headers.get("x-echo-auth")).toBe("[redacted]");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("content-type")).toBe("application/json");
  });

  it("an upstream failure answers 502 without the error text", async () => {
    const { call } = setup({
      upstream: () => {
        throw new Error(`connect failed with key ${SECRETS.EGRESS_OPENALEX_API_KEY}`);
      },
    });
    const { res, text } = await call("https://api.openalex.org/works");
    expect(res.status).toBe(502);
    expect(text).toBe('{"ok":false,"error":"egress_upstream_error"}');
  });

  it("log events never carry query strings, header values or secrets", async () => {
    const seen: string[] = [];
    const handler = createEgressHandler({
      policy: buildEgressPolicy(PACER_ORIGIN),
      secrets: SECRETS,
      pacer: null,
      fetchImpl: async () => new Response("ok"),
      // a hostile path carrying a secret value is redacted from the log too
      log: (e) => seen.push(JSON.stringify(e)),
    });
    await handler(
      new Request(
        `https://api.openalex.org/works/${SECRETS.EGRESS_S2_API_KEY}?api_key=${CONTAINER_FAKE_KEY}`,
      ),
      { registeredHost: "api.openalex.org" },
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toContain(SECRETS.EGRESS_S2_API_KEY);
    expect(seen[0]).not.toContain(CONTAINER_FAKE_KEY);
    expect(seen[0]).toContain("[redacted]");
    ALL_LOGS.push(...seen);
  });

  it("redactSecrets replaces every occurrence", () => {
    expect(redactSecrets(`a ${SECRETS.PACER_TOKEN} b ${SECRETS.PACER_TOKEN}`, SECRETS)).toBe(
      "a [redacted] b [redacted]",
    );
  });
});

describe("method, path and body rules", () => {
  it("refuses methods outside the host's rule", async () => {
    const { call, sent } = setup();
    const a = await call("https://api.openalex.org/works", { method: "POST", body: "x" });
    expect(a.res.status).toBe(405);
    expect(a.res.headers.get("allow")).toBe("GET");
    expect((await call("https://arxiv.org/html/1", { method: "DELETE" })).res.status).toBe(405);
    expect((await call("https://api.groq.com/openai/v1/models")).res.status).toBe(405);
    expect(sent).toHaveLength(0);
  });

  it("refuses paths outside the prefix (HF Papers API, Groq, Pacer)", async () => {
    const { call, sent } = setup();
    for (const [url, method] of [
      ["https://huggingface.co/Xenova/bge-small-en-v1.5/resolve/main/onnx/model.onnx", "GET"],
      ["https://api.groq.com/other", "POST"],
      [`${PACER_ORIGIN}/api/themes`, "POST"],
    ] as const) {
      const { res } = await call(url, { method, body: method === "POST" ? "{}" : undefined });
      expect(res.status, url).toBe(403);
    }
    expect(sent).toHaveLength(0);
  });

  it("forwards POST bodies byte for byte and refuses bodies over 1 MiB", async () => {
    const { call, sent } = setup();
    await call("https://sparql.dblp.org/sparql", { method: "POST", body: "query=SELECT%20*" });
    expect(sent[0]?.body).toBe("query=SELECT%20*");
    const big = await call("https://sparql.dblp.org/sparql", {
      method: "POST",
      body: "x".repeat(1024 * 1024 + 1),
    });
    expect(big.res.status).toBe(413);
    expect(sent).toHaveLength(1);
  });

  it("HEAD answers carry no body", async () => {
    const { call } = setup();
    const { res, text } = await call("https://arxiv.org/html/2401.00001", { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(text).toBe("");
  });

  it("an unparsable URL is refused", async () => {
    const handler = createEgressHandler({
      policy: buildEgressPolicy(PACER_ORIGIN),
      secrets: SECRETS,
      pacer: null,
      fetchImpl: async () => new Response("x"),
    });
    const req = new Request("https://api.openalex.org/works");
    Object.defineProperty(req, "url", { value: "::not a url::" });
    expect((await handler(req, { registeredHost: "api.openalex.org" })).status).toBe(400);
  });
});

describe("#823 (design 56 §5.6): the Container cannot ask the Pacer for a consume", () => {
  const RID = "s2_00000000-0000-4000-8000-000000000000";
  const CONSUME_ERROR = "egress_consume_not_allowed_from_container";
  const json = (body: unknown) => ({
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

  for (const pacer of [null, "hook"] as const) {
    const label = pacer === null ? "hook off" : "hook on";
    const hook: EgressPacerHook = { admit: async () => "admitted" };
    const make = () => setup({ pacer: pacer === null ? null : hook });

    it(`${label}: a commit with consume in the body is refused (403)`, async () => {
      const { call, sent } = make();
      const bodies: unknown[] = [
        { reservationId: RID, consume: true },
        { reservationId: RID, consume: "true" },
        { reservationId: RID, consume: 1 },
        { reservationId: RID, consume: "1" },
        { reservationId: RID, CONSUME: true },
        { reservationId: RID, nested: { consume: true } },
        { reservationId: RID, list: [{ Consume: true }] },
        // JSON escapes: the raw text has no "consume", the parsed key does
        `{"reservationId":"${RID}","\\u0063onsume":true}`,
        // a duplicate key: JSON.parse keeps the last one
        `{"reservationId":"${RID}","consume":false,"consume":true}`,
      ];
      for (const b of bodies) {
        for (const op of ["commit", "reserve", "cancel"]) {
          const { res, text } = await call(`${PACER_ORIGIN}/api/pacer/${op}`, json(b));
          expect(res.status, `${op} ${JSON.stringify(b)}`).toBe(403);
          expect(text).toContain(CONSUME_ERROR);
          // the refusal names no reservation id and no secret
          expect(text).not.toContain(RID);
          expect(text).not.toContain(SECRETS.PACER_TOKEN);
        }
      }
      // a body with another content type is checked the same way
      const plain = await call(`${PACER_ORIGIN}/api/pacer/commit`, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: JSON.stringify({ reservationId: RID, consume: true }),
      });
      expect(plain.res.status).toBe(403);
      expect(sent).toHaveLength(0);
    });

    it(`${label}: a query string on the Pacer origin is refused (consume → 403)`, async () => {
      const { call, sent } = make();
      for (const q of ["?consume=true", "?Consume=1", "?x=1&consume", "?x=%63onsume"]) {
        const { res, text } = await call(
          `${PACER_ORIGIN}/api/pacer/commit${q}`,
          json({ reservationId: RID }),
        );
        expect(res.status, q).toBe(403);
        expect(text, q).toContain(CONSUME_ERROR);
      }
      for (const q of ["?x=1", "?"]) {
        const { res, text } = await call(
          `${PACER_ORIGIN}/api/pacer/commit${q}`,
          json({ reservationId: RID }),
        );
        expect(res.status, q).toBe(403);
        expect(text, q).toContain("egress_query_not_allowed");
      }
      expect(sent).toHaveLength(0);
    });

    it(`${label}: only the three ops the pipeline client calls are allowed (exact paths)`, async () => {
      const { call, sent } = make();
      for (const path of [
        "/api/pacer/stats",
        "/api/pacer/commit/",
        "//api/pacer/commit",
        "/api/pacer//commit",
        "/api/pacer/COMMIT",
        "/API/pacer/commit",
        "/api/pacer/commit%2F",
        "/api/pacer%2Fcommit",
        "/api/pacer/consume",
        "/api/pacer/",
        "/api/pacer",
      ]) {
        const { res } = await call(`${PACER_ORIGIN}${path}`, json({ reservationId: RID }));
        expect(res.status, path).toBe(403);
      }
      for (const method of ["GET", "HEAD"]) {
        const { res } = await call(`${PACER_ORIGIN}/api/pacer/commit`, { method });
        expect(res.status, method).toBe(405);
      }
      expect(sent).toHaveLength(0);
    });

    it(`${label}: a body that is not a JSON object is refused (400)`, async () => {
      const { call, sent } = make();
      for (const b of ["", "not json", "[1]", "null", '"x"']) {
        const { res, text } = await call(`${PACER_ORIGIN}/api/pacer/commit`, json(b));
        expect(res.status, JSON.stringify(b)).toBe(400);
        expect(text).toContain("egress_pacer_body_invalid");
      }
      // invalid UTF-8 (`cons\xffume` as a key) is refused like the Pacer route does
      const bad = new Uint8Array([
        ...new TextEncoder().encode('{"cons'),
        0xff,
        ...new TextEncoder().encode('ume":true}'),
      ]);
      const r = await call(`${PACER_ORIGIN}/api/pacer/commit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: bad,
      });
      expect(r.res.status).toBe(400);
      expect(r.text).toContain("egress_pacer_body_invalid");
      expect(sent).toHaveLength(0);
    });

    it(`${label}: reserve, cancel and commit without consume go through unchanged`, async () => {
      const { call, sent } = make();
      const cases: Array<[string, unknown]> = [
        ["reserve", { resource: "s2", lane: "x", runId: "r", span: 1, v: 3 }],
        ["cancel", { reservationId: RID, v: 3 }],
        ["commit", { reservationId: RID, v: 3 }],
        // dot segments resolve to the same path before the check
        ["./commit", { reservationId: RID }],
        // a value that merely contains the word (an operator-chosen runId)
        ["reserve", { resource: "s2", lane: "x", runId: "cf-consume-test", v: 3 }],
        // a UTF-8 BOM is stripped by the decoder, as in the Pacer route
        ["commit", `\ufeff{"reservationId":"${RID}"}`],
      ];
      for (const [op, b] of cases) {
        const { res } = await call(`${PACER_ORIGIN}/api/pacer/${op}`, json(b));
        expect(res.status, op).toBe(200);
      }
      expect(sent.map((s) => new URL(s.url).pathname)).toEqual([
        "/api/pacer/reserve",
        "/api/pacer/cancel",
        "/api/pacer/commit",
        "/api/pacer/commit",
        "/api/pacer/reserve",
        "/api/pacer/commit",
      ]);
      expect(JSON.parse(sent[1]!.body)).toEqual({ reservationId: RID, v: 3 });
      for (const s of sent) expect(s.headers.authorization).toBe(`Bearer ${SECRETS.PACER_TOKEN}`);
    });
  }

  it("the intercept's own consume (DO called directly) still admits a paced send", async () => {
    const seen: unknown[] = [];
    const backend: PacerBackend = async (op, body) => {
      seen.push([op, body]);
      return Response.json({ ok: true, firstClaim: true, sendWithinMs: 500 });
    };
    const { call, sent } = setup({ pacer: pacerHookFromBackend(backend) });
    const { res } = await call("https://api.semanticscholar.org/graph/v1/paper/x", {
      headers: { "x-api-key": "injected-by-egress", [EGRESS_PACER_RESERVATION_HEADER]: RID },
    });
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(seen).toEqual([["commit", { reservationId: RID, consume: true }]]);
    // while the Container's own consume to the Pacer origin is refused
    const refused = await call(`${PACER_ORIGIN}/api/pacer/commit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reservationId: RID, consume: true }),
    });
    expect(refused.res.status).toBe(403);
    expect(sent).toHaveLength(1);
    expect(seen).toHaveLength(1);
  });
});

describe("#758 must-fix: credential-looking query parameters are refused, not dropped", () => {
  for (const [url, param] of [
    [`https://api.openalex.org/works?api_key=${CONTAINER_FAKE_KEY}`, "api_key"],
    [`https://api.openalex.org/works?filter=x&ApiKey=${CONTAINER_FAKE_KEY}`, "ApiKey"],
    [`https://api.crossref.org/works?token=${CONTAINER_FAKE_KEY}`, "token"],
    [`https://arxiv.org/html/1?access_token=${CONTAINER_FAKE_KEY}`, "access_token"],
    [`https://api.github.com/repos/o/r?auth=${CONTAINER_FAKE_KEY}`, "auth"],
    [`https://api.github.com/repos/o/r?client_secret=${CONTAINER_FAKE_KEY}`, "client_secret"],
    [`https://arxiv.org/html/1?X-Amz-Signature=${CONTAINER_FAKE_KEY}`, "X-Amz-Signature"],
    [`https://api.crossref.org/works?refresh-token=${CONTAINER_FAKE_KEY}`, "refresh-token"],
    // the exemption is path-exact: other S2 paths still refuse `token`
    [`https://api.semanticscholar.org/graph/v1/paper/search?token=${CONTAINER_FAKE_KEY}`, "token"],
    [
      `https://api.semanticscholar.org/graph/v1/paper/search/bulk/x?token=${CONTAINER_FAKE_KEY}`,
      "token",
    ],
    // and name-exact: `key` on the bulk path is still a credential
    [`https://api.semanticscholar.org/graph/v1/paper/search/bulk?key=${CONTAINER_FAKE_KEY}`, "key"],
  ] as const) {
    it(`${new URL(url).pathname} ?${param}= → 400 naming only the parameter`, async () => {
      const { call, sent, logs } = setup();
      const { res, text } = await call(url);
      expect(res.status).toBe(400);
      expect(JSON.parse(text)).toEqual({
        ok: false,
        error: "egress_credential_param",
        param,
      });
      expect(text).not.toContain(CONTAINER_FAKE_KEY);
      expect(sent).toHaveLength(0);
      expect(logs.at(-1)).toMatchObject({
        outcome: "refused",
        reason: "credential_param",
        refusedParam: param,
      });
      expect(JSON.stringify(logs)).not.toContain(CONTAINER_FAKE_KEY);
    });
  }

  it("S2 bulk search keeps its `token` page cursor (exempt, forwarded unchanged)", async () => {
    const { call, sent } = setup();
    const url =
      "https://api.semanticscholar.org/graph/v1/paper/search/bulk?query=x&fields=title&token=PAGE2CURSOR";
    const { res } = await call(url);
    expect(res.status).toBe(200);
    expect(new URL(sent[0]!.url).searchParams.get("token")).toBe("PAGE2CURSOR");
    expect(sent[0]!.url).toBe(url);
  });

  it("the exempt path is the one the pipeline pages through (grep pin)", () => {
    const src = readFileSync(
      join(
        dirname(fileURLToPath(import.meta.url)),
        "../../../pipeline/src/catalog/resolveAbstractReplacementsCli.ts",
      ),
      "utf-8",
    );
    expect(src).toContain('const S2_API = "https://api.semanticscholar.org/graph/v1";');
    expect(src).toContain("/paper/search/bulk?");
    expect(src).toContain('params.set("token", token)');
    const s2 = STATIC_EGRESS_RULES.find((r) => r.host === "api.semanticscholar.org");
    expect(s2?.queryParamExemptions).toEqual([
      { path: "/graph/v1/paper/search/bulk", param: "token" },
    ]);
    for (const r of STATIC_EGRESS_RULES) {
      if (r.host !== "api.semanticscholar.org") expect(r.queryParamExemptions).toBeUndefined();
    }
  });

  it("ordinary pipeline parameters (mailto, cursor, fields, …) are forwarded", async () => {
    const { call, sent } = setup();
    for (const url of [
      "https://api.crossref.org/works/10.1/x?mailto=a%40b.example",
      "https://api.openalex.org/works?filter=x&cursor=*&per-page=200&select=id",
      "https://api.semanticscholar.org/graph/v1/paper/x/citations?fields=title&offset=0&limit=100",
      "https://export.arxiv.org/api/query?search_query=all:x&id_list=&start=0&max_results=10",
    ]) {
      expect((await call(url)).res.status, url).toBe(200);
    }
    expect(sent).toHaveLength(4);
  });

  it("an unprintable parameter name is not echoed", async () => {
    const { call } = setup();
    const { res, text } = await call(
      `https://api.openalex.org/works?${encodeURIComponent("<b>")}x=1&api_key=1`,
    );
    expect(res.status).toBe(400);
    expect(JSON.parse(text).param).toBe("api_key");
    const odd = await call(`https://api.openalex.org/works?${"k".repeat(70)}_token=1`);
    expect(odd.res.status).toBe(400);
    expect(JSON.parse(odd.text).param).toBe("(unprintable)");
  });
});

describe("#758: credential header deny-list (x-goog-*, x-amz-*, private-token, x-access-token)", () => {
  it("strips them for every host and logs the names only", async () => {
    const { call, sent, logs } = setup();
    await call("https://api.crossref.org/works", {
      headers: {
        "x-goog-user-project": CONTAINER_FAKE_KEY,
        "x-goog-api-key": CONTAINER_FAKE_KEY,
        "x-amz-security-token": CONTAINER_FAKE_KEY,
        "X-Amz-Date": "20261220T000000Z",
        "private-token": CONTAINER_FAKE_KEY,
        "x-access-token": CONTAINER_FAKE_KEY,
        accept: "application/json",
      },
    });
    expect(JSON.stringify(sent[0])).not.toContain(CONTAINER_FAKE_KEY);
    expect(sent[0]?.headers["x-amz-date"]).toBeUndefined();
    expect(sent[0]?.headers.accept).toBe("application/json");
    expect(logs[0]?.strippedHeaders).toEqual([
      "private-token",
      "x-access-token",
      "x-amz-date",
      "x-amz-security-token",
      "x-goog-api-key",
      "x-goog-user-project",
    ]);
  });
});

describe("#758 must-fix: request body cap (Content-Length first, then a capped stream)", () => {
  const LIMIT = 1024 * 1024;

  function streamOf(total: number, chunk = 64 * 1024) {
    let pulled = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled >= total) {
          controller.close();
          return;
        }
        const n = Math.min(chunk, total - pulled);
        pulled += n;
        controller.enqueue(new Uint8Array(n).fill(120));
      },
      cancel() {
        cancelled = true;
      },
    });
    return { stream, pulled: () => pulled, cancelled: () => cancelled };
  }

  it("a declared Content-Length over 1 MiB is refused before any byte is read", async () => {
    const src = streamOf(8 * LIMIT);
    const req = new Request("https://sparql.dblp.org/sparql", {
      method: "POST",
      body: src.stream,
      headers: { "content-length": String(8 * LIMIT) },
      duplex: "half",
    } as RequestInit);
    const r = await readCappedBody(req, LIMIT);
    expect(r).toEqual({ ok: false, reason: "body_too_large", status: 413 });
    expect(src.pulled()).toBeLessThanOrEqual(64 * 1024);
  });

  it("a stream without (or lying about) Content-Length is cut at the cap", async () => {
    for (const declared of [undefined, "10"]) {
      const src = streamOf(64 * LIMIT);
      const req = new Request("https://sparql.dblp.org/sparql", {
        method: "POST",
        body: src.stream,
        ...(declared ? { headers: { "content-length": declared } } : {}),
        duplex: "half",
      } as RequestInit);
      const r = await readCappedBody(req, LIMIT);
      expect(r).toEqual({ ok: false, reason: "body_too_large", status: 413 });
      // stopped right after the cap (one chunk of slack), never 64 MiB
      expect(src.pulled()).toBeLessThanOrEqual(LIMIT + 2 * 64 * 1024);
      expect(src.cancelled()).toBe(true);
    }
  });

  it("exactly 1 MiB passes; a malformed Content-Length is a 400", async () => {
    const ok = await readCappedBody(
      new Request("https://sparql.dblp.org/sparql", { method: "POST", body: "x".repeat(LIMIT) }),
      LIMIT,
    );
    expect(ok.ok && ok.body.byteLength).toBe(LIMIT);
    const bad = await readCappedBody(
      new Request("https://sparql.dblp.org/sparql", {
        method: "POST",
        body: "x",
        headers: { "content-length": "1e9" },
      }),
      LIMIT,
    );
    expect(bad).toEqual({ ok: false, reason: "invalid_content_length", status: 400 });
  });

  it("the handler answers 413 for an over-cap stream and sends nothing", async () => {
    const { call, sent, logs } = setup();
    const src = streamOf(4 * LIMIT);
    const { res, text } = await call("https://sparql.dblp.org/sparql", {
      method: "POST",
      body: src.stream,
      duplex: "half",
    } as RequestInit);
    expect(res.status).toBe(413);
    expect(text).toContain("egress_body_too_large");
    expect(sent).toHaveLength(0);
    expect(logs.at(-1)).toMatchObject({ reason: "body_too_large" });
    const declared = await call("https://sparql.dblp.org/sparql", {
      method: "POST",
      body: "x",
      headers: { "content-length": String(LIMIT + 1) },
    });
    expect(declared.res.status).toBe(413);
    expect(sent).toHaveLength(0);
  });
});

describe("#758: error bodies of keyed requests are redacted", () => {
  it("a 4xx/5xx text body echoing the injected key is redacted", async () => {
    for (const status of [400, 403, 429, 500, 503]) {
      const { call } = setup({
        upstream: (req) =>
          new Response(`bad request; you sent x-api-key: ${req.headers.get("x-api-key")}`, {
            status,
            headers: { "content-type": "text/plain", "content-length": "999" },
          }),
      });
      const { res, text } = await call("https://api.semanticscholar.org/graph/v1/paper/x", {
        headers: { "x-api-key": "injected-by-egress" },
      });
      expect(res.status).toBe(status);
      expect(text).toBe("bad request; you sent x-api-key: [redacted]");
      expect(res.headers.get("content-length")).toBeNull();
    }
  });

  it("JSON error bodies are redacted; clean ones are passed unchanged", async () => {
    const { call } = setup({
      upstream: (req) =>
        new Response(JSON.stringify({ error: "denied", echo: req.headers.get("authorization") }), {
          status: 401,
          headers: { "content-type": "application/json" },
        }),
    });
    const { text } = await call("https://api.openalex.org/works");
    expect(JSON.parse(text)).toEqual({ error: "denied", echo: "Bearer [redacted]" });
    const clean = setup({
      upstream: () =>
        new Response('{"error":"rate limited"}', {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "3" },
        }),
    });
    const r = await clean.call("https://api.openalex.org/works");
    expect(r.res.status).toBe(429);
    expect(r.text).toBe('{"error":"rate limited"}');
    expect(r.res.headers.get("retry-after")).toBe("3");
  });

  it("an error body over 64 KiB, or a binary one holding a key, is replaced", async () => {
    const big = setup({
      upstream: () =>
        new Response("y".repeat(EGRESS_MAX_ERROR_BODY_BYTES + 1), {
          status: 500,
          headers: { "content-type": "text/html" },
        }),
    });
    const r = await big.call("https://api.openalex.org/works");
    expect(r.res.status).toBe(500);
    expect(JSON.parse(r.text)).toEqual({
      ok: false,
      error: "egress_upstream_error_body_redacted",
    });
    expect(r.res.headers.get("content-type")).toBe("application/json; charset=utf-8");
    const bin = setup({
      upstream: (req) =>
        new Response(
          new Uint8Array([0, 1, 2, ...new TextEncoder().encode(req.headers.get("authorization")!)]),
          { status: 502, headers: { "content-type": "application/octet-stream" } },
        ),
    });
    const b = await bin.call("https://api.openalex.org/works");
    expect(b.res.status).toBe(502);
    expect(b.text).toContain("egress_upstream_error_body_redacted");
  });

  it("success bodies and keyless error bodies are streamed untouched", async () => {
    const { call } = setup({
      upstream: () => new Response("plain 404 page", { status: 404 }),
    });
    // keyless S2 request: no key was injected, nothing to redact
    const { res, text } = await call("https://api.semanticscholar.org/graph/v1/paper/x");
    expect(res.status).toBe(404);
    expect(text).toBe("plain 404 page");
  });
});

describe("global Pacer hook (S2 keyed, arXiv)", () => {
  const T0 = 1_800_000_000_000;
  function realPacer(clock: { now: number }) {
    const data = new Map<string, unknown>();
    const state = {
      storage: {
        get: async (key: string) => structuredClone(data.get(key)),
        put: async (key: string, value: unknown) => {
          data.set(key, structuredClone(value));
        },
      },
      blockConcurrencyWhile: <T>(fn: () => Promise<T>) => fn(),
    } as unknown as DurableObjectState;
    const pacer = new Pacer(state, {}, () => clock.now);
    const backend: PacerBackend = (op, body) =>
      pacer.fetch(
        new Request(`https://pacer.internal/${op}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
    const reserve = async (resource: "s2" | "arxiv", lane: "quick" | "background" = "quick") =>
      (await (await backend("reserve", { resource, lane, runId: "run-1", v: 2 })).json()) as {
        reservationId: string;
        waitMs: number;
      };
    return { backend, reserve };
  }

  it("admits a due reservation, claims it, and never forwards the header", async () => {
    const clock = { now: T0 };
    const p = realPacer(clock);
    const { call, sent, logs } = setup({ pacer: pacerHookFromBackend(p.backend) });
    const r = await p.reserve("arxiv");
    expect(r.waitMs).toBe(0);
    const { res } = await call("https://arxiv.org/html/2401.00001", {
      headers: { [EGRESS_PACER_RESERVATION_HEADER]: r.reservationId },
    });
    expect(res.status).toBe(200);
    expect(sent[0]?.headers[EGRESS_PACER_RESERVATION_HEADER]).toBeUndefined();
    expect(logs[0]).toMatchObject({ pacer: "admitted" });
  });

  it("a request before its reservation's time gets 429 retry (too_early)", async () => {
    const clock = { now: T0 };
    const p = realPacer(clock);
    const { call, sent } = setup({ pacer: pacerHookFromBackend(p.backend) });
    const first = await p.reserve("arxiv");
    await call("https://arxiv.org/html/1", {
      headers: { [EGRESS_PACER_RESERVATION_HEADER]: first.reservationId },
    });
    const second = await p.reserve("arxiv");
    expect(second.waitMs).toBeGreaterThan(15_000);
    const { res } = await call("https://arxiv.org/html/2", {
      headers: { [EGRESS_PACER_RESERVATION_HEADER]: second.reservationId },
    });
    expect(res.status).toBe(429);
    expect(res.headers.get("x-paperpilot-pacer")).toBe("retry");
    expect(res.headers.get("x-paperpilot-pacer-reason")).toBe("too_early");
    expect(sent).toHaveLength(1);
    clock.now += second.waitMs;
    const ok = await call("https://arxiv.org/html/2", {
      headers: { [EGRESS_PACER_RESERVATION_HEADER]: second.reservationId },
    });
    expect(ok.res.status).toBe(200);
  });

  it("preempted / unknown reservations get 429 retry", async () => {
    const clock = { now: T0 };
    const p = realPacer(clock);
    const { call, sent } = setup({ pacer: pacerHookFromBackend(p.backend) });
    const unknown = await call("https://arxiv.org/html/1", {
      headers: { [EGRESS_PACER_RESERVATION_HEADER]: "arxiv_00000000-0000-4000-8000-000000000000" },
    });
    expect(unknown.res.status).toBe(429);
    expect(unknown.res.headers.get("x-paperpilot-pacer-reason")).toBe("expired");
    // background takes the first slot, reserves the next one, quick preempts it
    const b0 = await p.reserve("arxiv", "background");
    await call("https://arxiv.org/html/0", {
      headers: { [EGRESS_PACER_RESERVATION_HEADER]: b0.reservationId },
    });
    const bg = await p.reserve("arxiv", "background");
    expect(bg.waitMs).toBeGreaterThan(0);
    await p.reserve("arxiv", "quick");
    clock.now += 20_000;
    const pre = await call("https://arxiv.org/html/2", {
      headers: { [EGRESS_PACER_RESERVATION_HEADER]: bg.reservationId },
    });
    expect(pre.res.status).toBe(429);
    expect(pre.res.headers.get("x-paperpilot-pacer-reason")).toBe("preempted");
    expect(sent).toHaveLength(1);
  });

  it("keyed S2 needs a reservation; keyless S2 is not paced", async () => {
    const clock = { now: T0 };
    const p = realPacer(clock);
    const { call, sent } = setup({ pacer: pacerHookFromBackend(p.backend) });
    const missing = await call("https://api.semanticscholar.org/graph/v1/paper/x", {
      headers: { "x-api-key": "injected-by-egress" },
    });
    expect(missing.res.status).toBe(428);
    const wrongResource = await p.reserve("arxiv");
    const wrong = await call("https://api.semanticscholar.org/graph/v1/paper/x", {
      headers: { "x-api-key": "p", [EGRESS_PACER_RESERVATION_HEADER]: wrongResource.reservationId },
    });
    expect(wrong.res.status).toBe(400);
    const garbage = await call("https://api.semanticscholar.org/graph/v1/paper/x", {
      headers: { "x-api-key": "p", [EGRESS_PACER_RESERVATION_HEADER]: "s2_../../etc" },
    });
    expect(garbage.res.status).toBe(400);
    expect(sent).toHaveLength(0);
    const r = await p.reserve("s2");
    const ok = await call("https://api.semanticscholar.org/graph/v1/paper/x", {
      headers: { "x-api-key": "p", [EGRESS_PACER_RESERVATION_HEADER]: r.reservationId },
    });
    expect(ok.res.status).toBe(200);
    expect(sent[0]?.headers["x-api-key"]).toBe(SECRETS.EGRESS_S2_API_KEY);
    const keyless = await call("https://api.semanticscholar.org/graph/v1/paper/y");
    expect(keyless.res.status).toBe(200);
  });

  it("a failing Pacer fails closed (503) and nothing is sent", async () => {
    const throwing: PacerBackend = async () => {
      throw new Error("down");
    };
    const broken: PacerBackend = async () => new Response("<html>", { status: 500 });
    for (const backend of [throwing, broken]) {
      const { call, sent } = setup({ pacer: pacerHookFromBackend(backend) });
      const { res } = await call("https://arxiv.org/html/1", {
        headers: {
          [EGRESS_PACER_RESERVATION_HEADER]: "arxiv_00000000-0000-4000-8000-000000000000",
        },
      });
      expect(res.status).toBe(503);
      expect(sent).toHaveLength(0);
    }
    const hook: EgressPacerHook = {
      admit: async () => {
        throw new Error("x");
      },
    };
    const { call } = setup({ pacer: hook });
    const { res } = await call("https://arxiv.org/html/1", {
      headers: { [EGRESS_PACER_RESERVATION_HEADER]: "arxiv_00000000-0000-4000-8000-000000000000" },
    });
    expect(res.status).toBe(503);
  });

  it("createEgressHandlerFromEnv wires secrets, the Pacer origin and the hook", async () => {
    const clock = { now: T0 };
    const p = realPacer(clock);
    const sent: string[] = [];
    const handler = createEgressHandlerFromEnv(
      {
        EGRESS_OPENALEX_API_KEY: SECRETS.EGRESS_OPENALEX_API_KEY,
        PACER_TOKEN: SECRETS.PACER_TOKEN,
        EGRESS_PACER_ORIGIN: PACER_ORIGIN,
      },
      async (req) => {
        sent.push(req.headers.get("authorization") ?? "");
        return new Response("ok");
      },
      p.backend,
      (e) => ALL_LOGS.push(JSON.stringify(e)),
    );
    const res = await handler(
      new Request(`${PACER_ORIGIN}/api/pacer/reserve`, { method: "POST", body: "{}" }),
      {
        registeredHost: PACER_HOST,
      },
    );
    expect(res.status).toBe(200);
    expect(sent).toEqual([`Bearer ${SECRETS.PACER_TOKEN}`]);
    const noRes = await handler(new Request("https://arxiv.org/html/1"), {
      registeredHost: "arxiv.org",
    });
    expect(noRes.status).toBe(428);
  });
});

describe("#758 must-fix: a reservation lets exactly one request out", () => {
  const T0 = 1_800_000_000_000;
  function realPacer(clock: { now: number }) {
    const data = new Map<string, unknown>();
    const state = {
      storage: {
        get: async (key: string) => structuredClone(data.get(key)),
        put: async (key: string, value: unknown) => {
          data.set(key, structuredClone(value));
        },
      },
      blockConcurrencyWhile: <T>(fn: () => Promise<T>) => fn(),
    } as unknown as DurableObjectState;
    const pacer = new Pacer(state, {}, () => clock.now);
    const backend: PacerBackend = (op, body) =>
      pacer.fetch(
        new Request(`https://pacer.internal/${op}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
    const json = async (op: "reserve" | "commit", body: unknown) => {
      const r = await backend(op, body);
      return { status: r.status, body: (await r.json()) as Record<string, unknown> };
    };
    return { backend, json };
  }

  it("the second request on one reservation gets 429 retry (already_used)", async () => {
    for (const [resource, url, headers] of [
      ["arxiv", "https://arxiv.org/html/1", {}],
      [
        "s2",
        "https://api.semanticscholar.org/graph/v1/paper/x",
        { "x-api-key": "injected-by-egress" },
      ],
    ] as const) {
      const clock = { now: T0 };
      const p = realPacer(clock);
      const { call, sent, logs } = setup({ pacer: pacerHookFromBackend(p.backend) });
      const r = await p.json("reserve", { resource, lane: "quick", runId: "run-1", v: 2 });
      const id = r.body.reservationId as string;
      const h = { ...headers, [EGRESS_PACER_RESERVATION_HEADER]: id };
      expect((await call(url, { headers: h })).res.status).toBe(200);
      for (let i = 0; i < 3; i += 1) {
        clock.now += 10;
        const again = await call(url, { headers: h });
        expect(again.res.status).toBe(429);
        expect(again.res.headers.get("x-paperpilot-pacer")).toBe("retry");
        expect(again.res.headers.get("x-paperpilot-pacer-reason")).toBe("already_used");
      }
      expect(sent).toHaveLength(1);
      expect(logs.map((l) => l.pacer)).toEqual([
        "admitted",
        "already_used",
        "already_used",
        "already_used",
      ]);
    }
  });

  it("a background client that committed itself is still admitted once", async () => {
    const clock = { now: T0 };
    const p = realPacer(clock);
    const { call, sent } = setup({ pacer: pacerHookFromBackend(p.backend) });
    const first = await p.json("reserve", {
      resource: "arxiv",
      lane: "background",
      runId: "r",
      v: 2,
    });
    const id = first.body.reservationId as string;
    // the stage 1 client's own claim (plain commit) stays idempotent
    expect((await p.json("commit", { reservationId: id })).body).toMatchObject({
      ok: true,
      firstClaim: true,
    });
    expect((await p.json("commit", { reservationId: id })).body).toMatchObject({
      ok: true,
      firstClaim: false,
    });
    const h = { [EGRESS_PACER_RESERVATION_HEADER]: id };
    expect((await call("https://arxiv.org/html/1", { headers: h })).res.status).toBe(200);
    expect((await call("https://arxiv.org/html/1", { headers: h })).res.status).toBe(429);
    // and the client's commit still answers 200 after the egress used it
    expect((await p.json("commit", { reservationId: id })).status).toBe(200);
    expect(sent).toHaveLength(1);
  });

  it("a Pacer without the single-use field fails closed (503), never admits", async () => {
    const legacy: PacerBackend = async () => Response.json({ ok: true }, { status: 200 });
    const { call, sent, logs } = setup({ pacer: pacerHookFromBackend(legacy) });
    const { res } = await call("https://arxiv.org/html/1", {
      headers: { [EGRESS_PACER_RESERVATION_HEADER]: "arxiv_00000000-0000-4000-8000-000000000000" },
    });
    expect(res.status).toBe(503);
    expect(sent).toHaveLength(0);
    expect(logs[0]).toMatchObject({ pacer: "unavailable" });
  });

  it("the hook asks the DO for a consume (single-use) claim", async () => {
    const seen: unknown[] = [];
    const spy: PacerBackend = async (op, body) => {
      seen.push([op, body]);
      return Response.json({ ok: true, firstClaim: true });
    };
    const hook = pacerHookFromBackend(spy);
    expect(await hook.admit("s2", "s2_00000000-0000-4000-8000-000000000000")).toBe("admitted");
    expect(seen).toEqual([
      ["commit", { reservationId: "s2_00000000-0000-4000-8000-000000000000", consume: true }],
    ]);
  });
});
