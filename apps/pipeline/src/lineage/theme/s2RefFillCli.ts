/**
 * #1161: one night of filling the store of S2 reference lists
 * (`s2RefFill.ts`), run by s2-store-fill.yml only.
 *
 *   tsx s2RefFillCli.ts --min-citations 500 --limit 20000 --max-minutes 330
 *   tsx s2RefFillCli.ts --purge      # delete every stored list
 *
 * Exit 0: the night ended normally (also when S2 kept refusing: the next
 * night goes on). Exit 1: nothing could run, or the store / key is broken.
 */
import { parseArgs } from "node:util";
import { installOpenAlexGate } from "../../collect/http/openalexGate.js";
import type { FetchLike } from "../../collect/http/requestWithRetry.js";
import { isMain } from "../../shared/cli/isMain.js";
import { pacerLaneFromEnv, processPacerGate } from "../shared/pacerClient.js";
import { S2CitationSource } from "./s2Citations.js";
import { fillStore, HttpStoreAdmin, listHighlyCited, windowEnd } from "./s2RefFill.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const httpFetch: FetchLike = (url, init) =>
  fetch(url, {
    method: init.method,
    headers: init.headers,
    body: init.body,
    signal: AbortSignal.timeout(init.timeoutMs),
  });

function whole(name: string, value: string | undefined, max: number): number {
  const n = /^[1-9][0-9]{0,6}$/.test(value ?? "") ? Number(value) : Number.NaN;
  if (!(n <= max)) throw new Error(`--${name} must be a whole number from 1 to ${max}`);
  return n;
}

export async function main(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      "min-citations": { type: "string", default: "500" },
      limit: { type: "string", default: "20000" },
      "max-minutes": { type: "string", default: "330" },
      purge: { type: "boolean", default: false },
    },
  });
  const need = (name: string): string => {
    const v = (env[name] ?? "").trim();
    if (v === "") throw new Error(`${name} is not set`);
    return v;
  };
  const admin = new HttpStoreAdmin(need("PIPELINE_URL"), need("PIPELINE_TOKEN"));
  if (values.purge) {
    process.stdout.write(`s2 store purge: deleted=${await admin.purge()}\n`);
    return 0;
  }
  const minCitations = whole("min-citations", values["min-citations"], 1_000_000);
  const limit = whole("limit", values.limit, 100_000);
  const maxMinutes = whole("max-minutes", values["max-minutes"], 345);
  const started = new Date();
  const closes = windowEnd(started);
  if (closes === null) throw new Error("outside the night window (14:00-20:00 UTC)");
  const apiKey = need("PAPERPILOT_S2_API_KEY");
  // The shared Pacer is a must here: without it this run could take a
  // visitor's S2 slots.
  const pacer = processPacerGate();
  if (pacer === null) throw new Error("the global Pacer is not configured");
  if (pacerLaneFromEnv(env) !== "background") throw new Error("the Pacer lane must be background");
  // A closed store ends the run before any request to OpenAlex or S2.
  await admin.busy();

  const warn = (msg: string) => void process.stderr.write(`${msg}\n`);
  const { fetchImpl } = installOpenAlexGate(httpFetch, { env });
  const list = await listHighlyCited(minCitations, { fetchImpl, sleep });
  if (!list.complete) warn("::warning::s2 store: the OpenAlex list ended early");
  if (list.papers.length === 0) throw new Error("OpenAlex returned no paper");
  const source = new S2CitationSource(null, {
    fetchImpl: httpFetch,
    sleep,
    apiKey,
    globalPacer: pacer,
    logger: { warn },
  });
  const deadline = new Date(Math.min(closes.getTime(), started.getTime() + maxMinutes * 60_000));
  const result = await fillStore(
    list.papers,
    { deadline, limit },
    {
      source,
      admin,
      now: () => new Date(),
      sleep,
      paced: () => pacer.modeOf("s2") !== "own",
      logger: { warn },
    },
  );
  const { requests, rateLimited } = source.stats;
  process.stdout.write(
    `s2 store fill: ${JSON.stringify({ papers: list.papers.length, ...result, requests, rateLimited })}\n`,
  );
  return result.stop === "s2_forbidden" || result.stop === "store_failing" ? 1 : 0;
}

if (isMain(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`::error::${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
