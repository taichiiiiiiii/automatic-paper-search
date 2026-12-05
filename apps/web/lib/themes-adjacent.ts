/**
 * #594 (owner decision D9:A, option (c)): the hand-curated 隣接分野 mark.
 *
 * `data/config/theme_adjacent_nodes.json` lists, per theme, the published
 * nodes a person read and judged to belong to an adjacent field (e.g.
 * instruction tuning or in-context-learning prompt design in the Prompt
 * Tuning lineage). The site merges it into the parsed artifact at load time
 * as the optional node field `field_note: "adjacent"` (schema
 * `lineage-artifact-v1`). It never adds or removes nodes or edges, and it
 * runs after the byte hash check, so the published `lineage.json` bytes,
 * their audit hash and every publication check stay as they were.
 *
 * An entry applies only when the id AND the title match the published node:
 * unknown ids, or a node whose title changed in a rebuild, are ignored.
 */
import curated from "../../../data/config/theme_adjacent_nodes.json";
import type { LineageArtifact, LineageNode } from "./themes-quality";

export type AdjacentKind = "instruction_tuning" | "icl_prompt_design" | "other";

export interface AdjacentEntry {
  id: string;
  title: string;
  kind: AdjacentKind;
}

const KINDS: ReadonlySet<string> = new Set(["instruction_tuning", "icl_prompt_design", "other"]);

/** Japanese label of each kind, used in the badge's accessible name / tooltip. */
export const ADJACENT_KIND_JA: Record<AdjacentKind, string> = {
  instruction_tuning: "指示チューニング",
  icl_prompt_design: "文脈内学習・プロンプト設計",
  other: "その他",
};

/** Reads the curated file; malformed themes / entries are skipped, never thrown. */
export function parseAdjacentConfig(raw: unknown): Map<string, Map<string, AdjacentEntry>> {
  const out = new Map<string, Map<string, AdjacentEntry>>();
  if (typeof raw !== "object" || raw === null) return out;
  const themes = (raw as { themes?: unknown }).themes;
  if (typeof themes !== "object" || themes === null) return out;
  for (const [slug, theme] of Object.entries(themes as Record<string, unknown>)) {
    const nodes = (theme as { nodes?: unknown } | null)?.nodes;
    if (!Array.isArray(nodes)) continue;
    const byId = new Map<string, AdjacentEntry>();
    for (const n of nodes) {
      if (typeof n !== "object" || n === null) continue;
      const { id, title, kind } = n as Record<string, unknown>;
      if (typeof id !== "string" || typeof title !== "string" || typeof kind !== "string") continue;
      if (!KINDS.has(kind) || byId.has(id)) continue;
      byId.set(id, { id, title, kind: kind as AdjacentKind });
    }
    if (byId.size > 0) out.set(slug, byId);
  }
  return out;
}

const CURATED = parseAdjacentConfig(curated);

/** Kind of the curated mark on `node` in theme `slug`, or null. */
export function adjacentKindOf(
  node: Pick<LineageNode, "id" | "field_note">,
  slug: string,
  config: Map<string, Map<string, AdjacentEntry>> = CURATED,
): AdjacentKind | null {
  if (node.field_note !== "adjacent") return null;
  return config.get(slug)?.get(node.id)?.kind ?? "other";
}

/**
 * Returns `artifact` with `field_note: "adjacent"` on the curated nodes of
 * `slug`. The input is never mutated; with nothing to mark the same object
 * is returned.
 */
export function applyAdjacentMarks(
  slug: string,
  artifact: LineageArtifact,
  config: Map<string, Map<string, AdjacentEntry>> = CURATED,
): LineageArtifact {
  const entries = config.get(slug);
  if (entries === undefined) return artifact;
  let marked = 0;
  const nodes = artifact.nodes.map((node) => {
    const e = entries.get(node.id);
    if (e === undefined || node.title !== e.title || node.field_note === "adjacent") return node;
    marked += 1;
    return { ...node, field_note: "adjacent" as const };
  });
  return marked === 0 ? artifact : { ...artifact, nodes };
}
