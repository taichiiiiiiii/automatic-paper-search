import { hex, imageRef, type Measured } from "./helpers.js";

export const tagAt = (i: number): string =>
  `wrangler-${(1_780_000_000_000 + i * 3_600_000).toString(36)}`;

export interface WorldSpec {
  /** tag index i (older = smaller) -> digest letter (a-f) */
  tags: Record<number, string>;
  /** Worker version number -> digest letter, or null = a version without containers */
  versions: Record<number, string | null>;
  live: number;
  instances?: string[];
}

/** A synthetic account in the same shapes as the measured one. */
export function world(spec: WorldSpec): Measured {
  const idx = Object.keys(spec.tags)
    .map(Number)
    .sort((a, b) => a - b);
  const tags = idx.map(tagAt);
  const nums = Object.keys(spec.versions)
    .map(Number)
    .sort((a, b) => a - b);
  const idOf = (n: number): string => `ver-${n}`;
  const views: Record<string, unknown> = {};
  for (const n of nums) {
    const l = spec.versions[n] ?? null;
    views[idOf(n)] = {
      resources: {
        script_runtime:
          l === null
            ? {}
            : { containers: [{ class_name: "X", images: { base: imageRef(hex(l)) } }] },
      },
    };
  }
  return {
    images: [{ name: "paperpilot-pipeline-pipelinecontainer-base", tags: [...tags].reverse() }],
    versions: nums.map((n) => ({ id: idOf(n), number: n })).reverse(),
    deployment: { versions: [{ version_id: idOf(spec.live), percentage: 100 }] },
    views,
    apps: [{ id: "app1", name: "paperpilot-pipeline-pipelinecontainer" }],
    instances: (spec.instances ?? ["inactive", "inactive"]).map((state, i) => ({
      name: `shadow-${i}`,
      state,
    })),
    tagDigests: Object.fromEntries(idx.map((i) => [tagAt(i), hex(spec.tags[i] as string)])),
  };
}

/** 12 tags 0..11, each its own digest; versions 1..10 point at the digests of tags 2..11 (v n -> tag n+1). */
export function standard(over: Partial<WorldSpec> = {}): Measured {
  const letters = "abcdefghijkl";
  const tags: Record<number, string> = {};
  for (let i = 0; i < 12; i++) tags[i] = letters[i] as string;
  const versions: Record<number, string | null> = {};
  for (let n = 1; n <= 10; n++) versions[n] = letters[n + 1] as string;
  return world({ tags, versions, live: 10, ...over });
}
