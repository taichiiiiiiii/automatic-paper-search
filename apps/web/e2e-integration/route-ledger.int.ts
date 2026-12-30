/**
 * #1108: the route ledger on workerd's own SQLite storage. The rules are tested
 * in apps/api/test/lib/route-ledger.test.ts over a fake; this proves that the
 * same class runs on the real `transaction()`, `list()` and alarm API, and that
 * a visitor's request for the same theme follows the open row.
 */

import { randomUUID } from "node:crypto";
import { themeSlug } from "@paperpilot/core/slug";
import { expect, test } from "@playwright/test";
import { readHealth, resetWorld, routeOp, uniqueTheme } from "./support/harness";

const CLOUDFLARE = { v: 1, mode: "cloudflare" };

test("a request through the ledger, a stuck row and the breaker", async () => {
  await resetWorld();
  expect(await readHealth()).toMatchObject({
    accepting: true,
    theme_route: "github",
    theme_route_key: "missing",
  });

  const theme = uniqueTheme("Ledger Probe");
  const slug = themeSlug(theme);
  const request_id = `theme-${randomUUID()}`;
  const mine = { request_id, epoch: 1 };
  const take = (over: Record<string, unknown> = {}) =>
    routeOp("take", { slug, theme, request_id, setting: CLOUDFLARE, ...over });

  // Two at once: one row.
  const both = await Promise.all([take(), take({ request_id: `theme-${randomUUID()}` })]);
  expect(both.map((a) => a.body.claimed).sort()).toEqual([false, true]);
  const owner = both[0].body.claimed ? request_id : (both[0].body.request_id as string);
  mine.request_id = owner;

  expect(
    (await routeOp("move", { ...mine, from: "accepted", to: "committed", by: "other" })).body,
  ).toMatchObject({ changed: true });
  expect((await routeOp("heartbeat", { ...mine, epoch: 2, state: "committed" })).status).toBe(409);
  expect(
    (await routeOp("stuck", { ...mine, state: "committed", reason: "not_visible" })).body,
  ).toMatchObject({ breaker_opened: true });

  const state = (await routeOp("state")).body;
  expect(state).toMatchObject({ alert_due: true, breaker: { state: "open" } });
  expect(state.rows).toMatchObject([{ slug, request_id: owner, state: "committed" }]);
  expect(
    (await routeOp("close_row", { ...mine, state: "committed", reason: "integration" })).body,
  ).toMatchObject({ closed_from: "committed" });
  const { seq } = state.breaker as { seq: number };
  expect((await routeOp("breaker_alerted", { seq })).body).toMatchObject({
    changed: true,
    alert_due: false,
  });
  expect((await routeOp("breaker_close", { seq, reason: "integration" })).status).toBe(200);
  expect((await routeOp("breaker")).body).toMatchObject({ breaker: "closed", alert_due: false });
});
