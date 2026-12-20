// A fake private R2 bucket + Publisher pointer for the Pages Function tests (#800).
import { createHash } from "node:crypto";
import { SERVED_EXACT_PATHS } from "@paperpilot/core/served-paths";
import { type PointerView, ThemeDataServer } from "../../src/pages-function/serve.js";

export const sha = (s: string) => createHash("sha256").update(s).digest("hex");
export const ORIGIN = "https://cf-shadow.paperpilot.pages.dev";

export class FakeRelease {
  now = Date.UTC(2026, 11, 21, 0, 0, 0);
  objects = new Map<string, string>();
  manifests = new Map<string, string>();
  pointer: PointerView | null = null;
  pointerFails = false;
  assetsCalls: string[] = [];
  private seq = 0;

  /** Publish a version: files = URL path (no leading slash) → body. Aggregates are added. */
  publish(files: Record<string, string>, channel = "shadow"): PointerView {
    this.seq += 1;
    const version_id = `v-20261221T0000${String(this.seq).padStart(2, "0")}Z-abcdef`;
    const all: Record<string, string> = {};
    for (const p of SERVED_EXACT_PATHS) all[p] = `{"aggregate":"${p}","v":${this.seq}}`;
    for (const [url, body] of Object.entries(files)) all[`data/published/${url}`] = body;
    const entries: Record<string, { sha256: string; size: number }> = {};
    for (const [p, body] of Object.entries(all)) {
      this.objects.set(sha(body), body);
      entries[p] = { sha256: sha(body), size: body.length };
    }
    const key = `releases/${channel}/20261221T0000${String(this.seq).padStart(2, "0")}Z-${version_id}.json`;
    this.manifests.set(
      key,
      JSON.stringify({ schema: "paperpilot-release-v1", channel, version_id, files: entries }),
    );
    this.pointer = { version_id, manifest_key: key };
    return this.pointer;
  }

  server(): ThemeDataServer {
    return new ThemeDataServer({
      channel: "shadow",
      now: () => this.now,
      pointer: async () => {
        if (this.pointerFails) throw new Error("DO down");
        return this.pointer;
      },
      manifest: async (k) => this.manifests.get(k) ?? null,
      object: async (h) => this.objects.get(h) ?? null,
      assets: async (r) => {
        this.assetsCalls.push(new URL(r.url).pathname);
        return new Response("static", { status: 200, headers: { "x-from": "assets" } });
      },
    });
  }
}
