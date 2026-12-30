// Parses apps/api's two wrangler configs (p5-plan.md §2 A6) and pins the
// plan's invariants structurally. The production KV id and GH_* vars used
// to be compared against the root wrangler.jsonc of the old worker/; that
// file was deleted in Tier C (p5-plan.md §6.3), so its last values are
// pinned below as literals instead (the §6.1 production namespace id).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PATROL_CRON } from "../src/theme-route/patrol.js";
import { DAILY_CRON } from "../src/watchdog/cron.js";
import { parseJsonc } from "./helpers/jsonc.js";

const here = fileURLToPath(new URL(".", import.meta.url));

function readJsonc(relativePath: string): Record<string, unknown> {
  const text = readFileSync(new URL(relativePath, `file://${here}`), "utf8");
  return parseJsonc(text) as Record<string, unknown>;
}

const production = readJsonc("../wrangler.jsonc");
const preview = readJsonc("../wrangler.preview.jsonc");

function kvId(config: Record<string, unknown>, binding: string): string | undefined {
  const list = config.kv_namespaces as Array<{ binding: string; id: string }> | undefined;
  return list?.find((entry) => entry.binding === binding)?.id;
}

// Last values of the deleted root wrangler.jsonc (legacy worker/), which
// the production Worker took over unchanged.
const PRODUCTION_KV_ID = "3e11d3e73dae42a8b94f06a9fa9de19f";
const LEGACY_VARS = {
  GH_OWNER: "taichiiiiiiii",
  GH_REPO: "automatic-paper-search",
  GH_WORKFLOW_FILE: "theme-on-demand.yml",
} as const;

describe("pinned legacy values (sanity on the literals this test depends on)", () => {
  it("is a 32-hex-character KV id", () => {
    expect(PRODUCTION_KV_ID).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe("apps/api/wrangler.jsonc (production, p5-plan.md §2 A6)", () => {
  it("is named paperpilot-themes with the Hono entry point", () => {
    expect(production.name).toBe("paperpilot-themes");
    expect(production.main).toBe("src/index.ts");
  });

  it("sets DISPATCH_MODE=live and GH_REF=develop", () => {
    const vars = production.vars as Record<string, string>;
    expect(vars.DISPATCH_MODE).toBe("live");
    expect(vars.GH_REF).toBe("develop");
  });

  it("keeps the legacy Worker's GH_OWNER/GH_REPO/GH_WORKFLOW_FILE vars", () => {
    const vars = production.vars as Record<string, string>;
    expect(vars.GH_OWNER).toBe(LEGACY_VARS.GH_OWNER);
    expect(vars.GH_REPO).toBe(LEGACY_VARS.GH_REPO);
    expect(vars.GH_WORKFLOW_FILE).toBe(LEGACY_VARS.GH_WORKFLOW_FILE);
  });

  it("binds CONFIG_KV to the exact id the legacy RATE_LIMIT_KV used", () => {
    // §6.1: binding names are per-Worker, so CONFIG_KV -> the same
    // namespace id RATE_LIMIT_KV already binds is intentional, not a typo.
    expect(kvId(production, "CONFIG_KV")).toBe(PRODUCTION_KV_ID);
  });

  it("has the QUOTA, PACER and PUBLISHER Durable Object bindings with append-only sqlite migrations", () => {
    const bindings = (production.durable_objects as { bindings: Array<Record<string, string>> })
      .bindings;
    expect(bindings).toEqual([
      { name: "QUOTA", class_name: "QuotaCounter" },
      { name: "PACER", class_name: "Pacer" },
      { name: "PUBLISHER", class_name: "Publisher" },
    ]);
    // v1 and v2 are already applied to the deployed Worker and must never
    // change; #742 added the Pacer as v2, #790 adds the Publisher as v3
    // (new_sqlite_classes = Free plan OK; no rename/delete/transfer step).
    expect(production.migrations).toEqual([
      { tag: "v1", new_sqlite_classes: ["QuotaCounter"] },
      { tag: "v2", new_sqlite_classes: ["Pacer"] },
      { tag: "v3", new_sqlite_classes: ["Publisher"] },
    ]);
  });

  it("migrations are additive only: new sqlite classes, never rename/delete/new_classes (#790)", () => {
    for (const config of [production, preview]) {
      const migrations = config.migrations as Array<Record<string, unknown>>;
      const tags = migrations.map((m) => m.tag);
      expect(new Set(tags).size).toBe(tags.length);
      for (const m of migrations) {
        expect(Object.keys(m).sort()).toEqual(["new_sqlite_classes", "tag"]);
      }
      const declared = migrations.flatMap((m) => m.new_sqlite_classes as string[]);
      const bound = (
        config.durable_objects as { bindings: Array<{ class_name: string }> }
      ).bindings.map((b) => b.class_name);
      expect(declared.sort()).toEqual([...new Set(bound)].sort());
    }
  });

  it("leaves the Publisher disabled (#790); binds only the private release bucket (#961)", () => {
    const vars = production.vars as Record<string, string>;
    expect(vars.PUBLISHER_ENABLED).toBeUndefined();
    expect(vars.PUBLISHER_TOKEN).toBeUndefined();
    // #961: the DO's manifest reader + the shadow-build job; stage 3 = the shadow bucket.
    expect(production.r2_buckets).toEqual([
      { binding: "RELEASES_BUCKET", bucket_name: "paperpilot-pipeline-shadow" },
      // #963 4: the prod channel's own private bucket (never in the pipeline config).
      { binding: "PROD_RELEASES_BUCKET", bucket_name: "paperpilot-releases-prod" },
    ]);
    expect(preview.r2_buckets).toBeUndefined();
  });

  it("carries the GitHub App's public ids as vars (#961: dashboard vars are wiped by Workers Builds)", () => {
    const vars = production.vars as Record<string, string>;
    expect(vars.GITHUB_APP_ID).toBe("6393265");
    expect(vars.GITHUB_APP_INSTALLATION_ID).toBe("197390234");
  });

  it("never carries the GitHub App private key as a var (#951: Worker secret only)", () => {
    for (const config of [production, preview]) {
      const vars = (config.vars ?? {}) as Record<string, string>;
      expect(vars.GITHUB_APP_PRIVATE_KEY).toBeUndefined();
    }
  });

  it("leaves the Pacer disabled: no PACER_ENABLED / PACER_TOKEN in vars (#742)", () => {
    const vars = production.vars as Record<string, string>;
    expect(vars.PACER_ENABLED).toBeUndefined();
    expect(vars.PACER_TOKEN).toBeUndefined();
  });

  it("has no D1 binding", () => {
    expect(production.d1_databases).toBeUndefined();
  });

  it("has the daily Cron Trigger (R1-6) and the patrol's (#1108), and no third", () => {
    const crons = (production.triggers as { crons?: string[] } | undefined)?.crons;
    // index.ts compares `controller.cron` with this exact text.
    expect(crons).toEqual([DAILY_CRON, PATROL_CRON]);
    expect(DAILY_CRON).toBe("30 0 * * *");
    expect(PATROL_CRON).toBe("*/5 * * * *");
  });

  it("binds the theme-route Workflow and RoutedRuns, here only (#1108)", () => {
    expect(production.workflows).toEqual([
      {
        name: "paperpilot-theme-route",
        binding: "THEME_ROUTE_WORKFLOW",
        class_name: "ThemeRouteWorkflow",
      },
    ]);
    const service = { binding: "ROUTED_RUNS", service: "paperpilot-pipeline" };
    expect(production.services).toEqual([{ ...service, entrypoint: "RoutedRuns" }]);
    const pipeline = readJsonc("../wrangler.pipeline.jsonc");
    expect(pipeline.name).toBe(service.service);
    for (const config of [preview, pipeline]) {
      expect(config.workflows).toBeUndefined();
      expect(config.services).toBeUndefined();
    }
  });
});

describe("apps/api/wrangler.preview.jsonc has no Cron Trigger (R1-6)", () => {
  it("never schedules the watchdog from the preview Worker", () => {
    expect(preview.triggers).toBeUndefined();
  });
});

describe("apps/api/wrangler.preview.jsonc (unchanged preview config, now its own file)", () => {
  it("keeps a different name and dry-run mode", () => {
    expect(preview.name).not.toBe("paperpilot-themes");
    const vars = preview.vars as Record<string, string>;
    expect(vars.DISPATCH_MODE).toBe("dry-run");
  });

  it("does not use the production KV id", () => {
    const id = kvId(preview, "CONFIG_KV");
    expect(id).not.toBe(kvId(production, "CONFIG_KV"));
    expect(id).not.toBe(PRODUCTION_KV_ID);
  });

  it("still has no D1 binding", () => {
    expect(preview.d1_databases).toBeUndefined();
  });
});

describe("apps/api/test/integration/wrangler.integration.jsonc (local-only test Worker)", () => {
  const integration = readJsonc("./integration/wrangler.integration.jsonc");

  it("is a different Worker on the test-only entry, never production", () => {
    expect(integration.name).not.toBe(production.name);
    expect(integration.name).not.toBe(preview.name);
    expect(integration.main).toBe("worker-entry.ts");
    expect(integration.triggers).toBeUndefined();
  });

  it("uses a fake KV id and a fake PAT, and sends GitHub calls to the local mock", () => {
    const id = kvId(integration, "CONFIG_KV");
    expect(id).toMatch(/^0+$/);
    expect(id).not.toBe(PRODUCTION_KV_ID);
    const vars = integration.vars as Record<string, string>;
    expect(vars.GH_DISPATCH_PAT).toBe("integration-test-fake-pat");
    expect(vars.MOCK_GITHUB_ORIGIN).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  });

  it("is not referenced by the production or preview config", () => {
    for (const file of ["../wrangler.jsonc", "../wrangler.preview.jsonc"]) {
      const text = readFileSync(new URL(file, `file://${here}`), "utf8");
      expect(text).not.toContain("worker-entry");
      expect(text).not.toContain("integration");
    }
  });
});
