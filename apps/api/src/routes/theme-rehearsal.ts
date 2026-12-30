// /api/theme-route/rehearsal/:op — the operator's rehearsals of the Cloudflare
// route (#1108, design 57 §19.9.14 PR 5, §19.9.15). Nothing here publishes or
// starts a GitHub workflow: `publish: false` is a literal in
// `start` below, and a body that names any other field than these is refused.
//
//   POST start      {theme}                              one rehearsal
//   GET  status     ?request_id=                         row, instance and pair
//   POST stop       {request_id}                         stops its Containers (a drill)
//   POST mark_stuck {request_id, epoch, state, reason}   as /api/theme-route/mark_stuck
//   POST close_row  {request_id, epoch, state, reason}   as /api/theme-route/close_row
//
// The same gates as /api/theme-route/:op: plain 404 without PUBLISHER_TOKEN, 401
// for a wrong one, a bounded JSON body. Real Containers run: at most one open
// request at a time and RoutedRuns' own 10 pairs per day.

import { contentTypeAllowed, readBoundedBody } from "../lib/bounded-body.js";
import { isRehearsalId, type RehearsalBackend } from "../lib/rehearsal-ledger.js";
import { createRequestId } from "../lib/request-id.js";
import { themeSlug } from "../lib/slug.js";
import { validatePostInput } from "../lib/validate-input.js";
import type { RouteParams } from "../theme-route/drive.js";
import { type RoutedRunsService, stopPair } from "../theme-route/pair.js";
import type { InstanceBinding } from "../theme-route/patrol.js";
import type { Env } from "../types.js";
import { tokenMatches } from "./pacer.js";
import { bearer, reply } from "./publisher.js";

const MAX_BODY_BYTES = 4 * 1024;

/** The fields each op takes: all of them, and no other. */
const FIELDS = {
  start: ["theme"],
  status: ["request_id"],
  stop: ["request_id"],
  mark_stuck: ["epoch", "reason", "request_id", "state"],
  close_row: ["epoch", "reason", "request_id", "state"],
} as const;
type Op = keyof typeof FIELDS;

export interface RehearsalBindings {
  ledger: RehearsalBackend;
  runs: RoutedRunsService;
  workflow: InstanceBinding & {
    create(options: { id: string; params: RouteParams }): Promise<unknown>;
  };
}
export interface RehearsalRouteDeps {
  rehearsal?: (env: Env) => RehearsalBindings;
  randomUUID?: () => string;
}

export function createRehearsalHandler(
  deps: RehearsalRouteDeps,
): (request: Request, env: Env, op: string) => Promise<Response> {
  return async function handleRehearsal(request, env, name) {
    const expected = env.PUBLISHER_TOKEN;
    if (
      !Object.hasOwn(FIELDS, name) ||
      request.method !== (name === "status" ? "GET" : "POST") ||
      typeof expected !== "string" ||
      expected.length === 0
    )
      return new Response("Not Found", { status: 404 });
    const op = name as Op;
    const given = bearer(request);
    if (given === null || !(await tokenMatches(given, expected)))
      return reply({ ok: false, error: "unauthorized" }, 401);

    let raw: unknown;
    if (op === "status") raw = Object.fromEntries(new URL(request.url).searchParams);
    else {
      if (!contentTypeAllowed(request))
        return reply({ ok: false, error: "invalid_content_type" }, 415);
      const read = await readBoundedBody(request, MAX_BODY_BYTES);
      if (!read.ok) return reply({ ok: false, error: "invalid_body" }, read.status);
      try {
        raw = JSON.parse(read.text);
      } catch {
        raw = null;
      }
    }
    if (
      typeof raw !== "object" ||
      raw === null ||
      Object.keys(raw).sort().join() !== FIELDS[op].join() ||
      (op !== "start" && !isRehearsalId((raw as { request_id?: unknown }).request_id))
    )
      return reply({ ok: false, error: "invalid_body" }, 400);
    const body = raw as Record<string, unknown>;

    try {
      if (!deps.rehearsal) throw new TypeError("no rehearsal bindings");
      const at = deps.rehearsal(env);
      if (op === "start") return await start(at, body, deps.randomUUID);
      const id = body.request_id as string;
      if (op === "status") return await status(at, id);
      if (op === "stop") {
        const settled = await stopPair(at.runs, id);
        return reply({ ok: settled, request_id: id, settled }, settled ? 200 : 503);
      }
      const answer = await at.ledger(op, body);
      return reply(answer.body, answer.status);
    } catch {
      return reply({ ok: false, error: "unavailable" }, 503);
    }
  };
}

async function start(
  { ledger, workflow }: RehearsalBindings,
  body: Record<string, unknown>,
  randomUUID?: () => string,
): Promise<Response> {
  const input = validatePostInput(body, themeSlug);
  if (!input.ok) return reply({ ok: false, error: "invalid_theme" }, 400);
  const request_id = createRequestId(randomUUID).replace(/^theme-/, "rehearsal-");
  const { raw: theme, slug } = input;
  const taken = await ledger("take", {
    request_id,
    theme,
    slug,
    // Not the key in KV: a rehearsal must run while that says `github`.
    setting: { v: 1, mode: "cloudflare" },
  });
  const { claimed, route, reason, epoch } = taken.body;
  if (taken.status !== 200) return reply(taken.body, taken.status);
  if (claimed !== true)
    return reply({ ok: false, error: "already_open", request_id: taken.body.request_id }, 409);
  if (route !== "cloudflare" || typeof epoch !== "number")
    return reply({ ok: false, outcome: "would_hand_over", reason, containers_started: false }, 409);

  const params: RouteParams = { request_id, theme, slug, epoch, publish: false };
  try {
    await workflow.create({ id: request_id, params });
  } catch {
    // Created or not, this row decides: once closed, the instance's first look
    // at the ledger ends it. When it can not be closed, the patrol does it.
    const end = await ledger("end", {
      request_id,
      epoch,
      state: "accepted",
      outcome: "would_hand_over",
      reason: "workflow_not_created",
    });
    return reply(
      { ok: false, error: "workflow_not_created", request_id, closed: end.body.ok },
      503,
    );
  }
  return reply({ ok: true, request_id, publish: false }, 202);
}

/** Three reads; one that fails is null and does not hide the others. */
async function status(at: RehearsalBindings, request_id: string): Promise<Response> {
  const quiet = <T>(p: Promise<T>) => p.catch(() => null);
  const [row, instance, pair] = await Promise.all([
    quiet(at.ledger("lookup", { request_id })),
    quiet(
      at.workflow.get(request_id).then(async (i) => {
        // `error` may carry a message: only the state and our own result go out.
        const s = (await i.status()) as { status: string; output?: unknown };
        return { status: s.status, output: s.output ?? null };
      }),
    ),
    quiet(at.runs.status({ request_id })),
  ]);
  return reply({ ok: true, request_id, row: row?.body ?? null, workflow: instance, pair }, 200);
}
