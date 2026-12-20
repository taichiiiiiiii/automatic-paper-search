/**
 * #816 (stage 2 PR4, design 56 §1.4/§1.5): inside the Container, paced
 * requests carry the id of the global Pacer slot they were sent on, so the
 * outbound intercept can claim it. GitHub runs (no PAPERPILOT_EGRESS_PACER_HEADER)
 * must not change by a byte. Fake HTTP and a virtual clock only.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  EGRESS_PACED_HOSTS,
  EGRESS_PACER_HEADER_ENV,
  EGRESS_PACER_RESERVATION_HEADER,
  EGRESS_TICKET_MAX_AGE_MS,
  egressPacedResource,
  installEgressReservationHeader,
  withEgressReservationHeader,
} from "../../../src/lineage/shared/egressReservation.js";
import { behaviourFlags } from "../../../src/lineage/shared/offlineReplay.js";
import {
  PacerClient,
  type PacerFetch,
  type PacerHttpResponse,
  type PacerLane,
  pacerClientFromEnv,
  pacerRunIdFromEnv,
  processPacerGate,
  resetProcessPacerGateForTests,
} from "../../../src/lineage/shared/pacerClient.js";

function answer(status: number, body: unknown): PacerHttpResponse {
  return { status, headers: { get: () => null }, json: async () => body };
}

/** A Pacer that grants every reserve at once (waitMs 0) with ids r1, r2, …
 * of the asked resource. */
function grantingClient(lane: PacerLane, egressTickets: boolean, clock = { t: 1_000 }) {
  let n = 0;
  const fetchImpl: PacerFetch = async (url, init) => {
    const body = JSON.parse(init.body) as Record<string, unknown>;
    if (url.endsWith("/reserve")) {
      n += 1;
      return answer(200, {
        ok: true,
        reservationId: `${body.resource === "arxiv" ? "arxiv_" : "s2_"}r${n}`,
        waitMs: 0,
        notBefore: clock.t,
        intervalMs: body.resource === "arxiv" ? 16_500 : 1_600,
      });
    }
    return answer(200, { ok: true, firstClaim: true, sendWithinMs: 300 });
  };
  const client = new PacerClient({
    url: "https://pacer.example.workers.dev",
    token: "t",
    lane,
    runId: "cf-test",
    fetchImpl,
    sleep: async (ms) => {
      clock.t += ms;
    },
    clock: () => clock.t,
    egressTickets,
  });
  return { client, clock };
}

describe("egressPacedResource (mirrors the intercept's pacer rules)", () => {
  it("paces arxiv.org always and S2 only with the key header", () => {
    expect(egressPacedResource("https://arxiv.org/html/2401.00001")).toBe("arxiv");
    expect(
      egressPacedResource("https://api.semanticscholar.org/graph/v1/paper/x", {
        headers: { "x-api-key": "injected-by-egress" },
      }),
    ).toBe("s2");
    // keyless S2 (fetchRelated) stays outside the Pacer
    expect(egressPacedResource("https://api.semanticscholar.org/graph/v1/paper/x")).toBeNull();
    expect(egressPacedResource("https://export.arxiv.org/api/query")).toBeNull();
    expect(egressPacedResource("https://api.openalex.org/works")).toBeNull();
    expect(egressPacedResource("not a url")).toBeNull();
    expect(Object.keys(EGRESS_PACED_HOSTS).sort()).toEqual([
      "api.semanticscholar.org",
      "arxiv.org",
    ]);
  });

  it("reads the key header from a Request too", () => {
    const req = new Request("https://api.semanticscholar.org/graph/v1/paper/x", {
      headers: { "x-api-key": "k" },
    });
    expect(egressPacedResource(req)).toBe("s2");
  });
});

describe("PacerClient egress tickets", () => {
  it("queues the id of each granted slot once, oldest first, only when enabled", async () => {
    const { client } = grantingClient("quick", true);
    await client.acquire("s2");
    await client.acquire("s2");
    await client.acquire("arxiv");
    expect(client.takeEgressTicket("s2")).toBe("s2_r1");
    expect(client.takeEgressTicket("arxiv")).toBe("arxiv_r3");
    expect(client.takeEgressTicket("s2")).toBe("s2_r2");
    expect(client.takeEgressTicket("s2")).toBeNull(); // single use

    const off = grantingClient("quick", false).client;
    await off.acquire("s2");
    expect(off.takeEgressTicket("s2")).toBeNull();
  });

  it("covers background (committed) slots too", async () => {
    const clock = { t: 1_000 };
    let n = 0;
    const fetchImpl: PacerFetch = async (url) => {
      if (url.endsWith("/reserve")) {
        n += 1;
        return answer(200, {
          ok: true,
          reservationId: `s2_b${n}`,
          waitMs: 50, // > 0 → the background lane commits
          notBefore: clock.t + 50,
          intervalMs: 1_600,
        });
      }
      return answer(200, { ok: true, firstClaim: true, sendWithinMs: 300 });
    };
    const client = new PacerClient({
      url: "https://pacer.example.workers.dev",
      token: "t",
      lane: "background",
      runId: "cf-test",
      fetchImpl,
      sleep: async (ms) => {
        clock.t += ms;
      },
      clock: () => clock.t,
      egressTickets: true,
    });
    await client.acquire("s2");
    expect(client.stats.commits).toBe(1);
    expect(client.takeEgressTicket("s2")).toBe("s2_b1");
  });

  it("drops a granted id that was never sent within the max age", async () => {
    const { client, clock } = grantingClient("quick", true);
    await client.acquire("s2");
    clock.t += EGRESS_TICKET_MAX_AGE_MS + 1;
    await client.acquire("s2");
    expect(client.takeEgressTicket("s2")).toBe("s2_r2");
    expect(client.takeEgressTicket("s2")).toBeNull();
  });
});

describe("withEgressReservationHeader", () => {
  it("adds the header to paced requests only, and never to the Pacer itself", async () => {
    const seen: Array<{ url: string; header: string | null }> = [];
    const base = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      seen.push({ url, header: new Headers(init?.headers).get(EGRESS_PACER_RESERVATION_HEADER) });
      return new Response("ok");
    }) as typeof fetch;
    const ids = ["s2_r1"];
    const f = withEgressReservationHeader(base, {
      takeEgressTicket: (r) => (r === "s2" ? (ids.shift() ?? null) : null),
    });
    await f("https://api.semanticscholar.org/graph/v1/paper/x", {
      headers: { "x-api-key": "injected-by-egress", accept: "application/json" },
    });
    await f("https://api.semanticscholar.org/graph/v1/paper/y"); // keyless
    await f("https://pacer.example.workers.dev/api/pacer/reserve", { method: "POST", body: "{}" });
    await f("https://arxiv.org/html/1"); // no ticket → goes out without (intercept answers 428)
    expect(seen).toEqual([
      { url: "https://api.semanticscholar.org/graph/v1/paper/x", header: "s2_r1" },
      { url: "https://api.semanticscholar.org/graph/v1/paper/y", header: null },
      { url: "https://pacer.example.workers.dev/api/pacer/reserve", header: null },
      { url: "https://arxiv.org/html/1", header: null },
    ]);
  });

  it("keeps the caller's other headers", async () => {
    let got: Headers | null = null;
    const base = (async (_i: RequestInfo | URL, init?: RequestInit) => {
      got = new Headers(init?.headers);
      return new Response("ok");
    }) as typeof fetch;
    const f = withEgressReservationHeader(base, { takeEgressTicket: () => "arxiv_r9" });
    await f("https://arxiv.org/html/1", { headers: [["user-agent", "paperpilot"]] });
    expect(got).not.toBeNull();
    const h = got as unknown as Headers;
    expect(h.get("user-agent")).toBe("paperpilot");
    expect(h.get(EGRESS_PACER_RESERVATION_HEADER)).toBe("arxiv_r9");
  });
});

describe("GitHub runs are unchanged (no PAPERPILOT_EGRESS_PACER_HEADER)", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
    resetProcessPacerGateForTests();
  });

  it("installs nothing without the flag, or without a Pacer client", () => {
    const { client } = grantingClient("quick", true);
    expect(installEgressReservationHeader(client, {})).toBe(false);
    expect(installEgressReservationHeader(client, { [EGRESS_PACER_HEADER_ENV]: "0" })).toBe(false);
    expect(installEgressReservationHeader(null, { [EGRESS_PACER_HEADER_ENV]: "1" })).toBe(false);
    expect(globalThis.fetch).toBe(realFetch);
    expect(installEgressReservationHeader(client, { [EGRESS_PACER_HEADER_ENV]: "1" })).toBe(true);
    expect(globalThis.fetch).not.toBe(realFetch);
  });

  it("pacerClientFromEnv enables tickets only with the flag", async () => {
    const env = {
      PAPERPILOT_PACER_URL: "https://pacer.example.workers.dev",
      PAPERPILOT_PACER_TOKEN: "t",
    };
    const fetchImpl: PacerFetch = async () =>
      answer(200, { ok: true, reservationId: "s2_x", waitMs: 0, intervalMs: 1_600 });
    const plain = pacerClientFromEnv(env, { fetchImpl, onFatal: () => {}, trace: () => {} });
    const container = pacerClientFromEnv(
      { ...env, [EGRESS_PACER_HEADER_ENV]: "1" },
      { fetchImpl, onFatal: () => {}, trace: () => {} },
    );
    await plain?.acquire("s2");
    await container?.acquire("s2");
    expect(plain?.takeEgressTicket("s2")).toBeNull();
    expect(container?.takeEgressTicket("s2")).toBe("s2_x");
  });

  it("processPacerGate leaves globalThis.fetch alone when the Pacer env is unset", () => {
    const saved = { ...process.env };
    try {
      delete process.env.PAPERPILOT_PACER_URL;
      delete process.env.PAPERPILOT_PACER_TOKEN;
      process.env[EGRESS_PACER_HEADER_ENV] = "1";
      expect(processPacerGate()).toBeNull();
      expect(globalThis.fetch).toBe(realFetch);
    } finally {
      process.env = saved;
    }
  });
});

describe("pacerRunIdFromEnv (#816)", () => {
  it("prefers a valid PAPERPILOT_PACER_RUN_ID (Containers share small pids)", () => {
    expect(pacerRunIdFromEnv({ PAPERPILOT_PACER_RUN_ID: "cf-shadow-1" })).toBe("cf-shadow-1");
    expect(
      pacerRunIdFromEnv({
        PAPERPILOT_PACER_RUN_ID: "cf-1",
        GITHUB_RUN_ID: "123",
        GITHUB_RUN_ATTEMPT: "2",
      }),
    ).toBe("cf-1");
    // invalid → the old rules
    expect(
      pacerRunIdFromEnv({
        PAPERPILOT_PACER_RUN_ID: "bad id!",
        GITHUB_RUN_ID: "123",
        GITHUB_RUN_ATTEMPT: "2",
      }),
    ).toBe("123-2");
    expect(pacerRunIdFromEnv({ GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "2" })).toBe("123-2");
  });
});

describe("offline replay flags (#816)", () => {
  it("the Container's egress / Pacer wiring env is not a behaviour flag", () => {
    expect(
      behaviourFlags({
        PAPERPILOT_EGRESS_PACER_HEADER: "1",
        PAPERPILOT_PACER_RUN_ID: "cf-shadow-1",
        PAPERPILOT_PACER_LANE: "background",
      }),
    ).toEqual({});
  });
});
