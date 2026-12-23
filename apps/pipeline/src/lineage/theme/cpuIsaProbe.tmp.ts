// TEMPORARY (#902, branch-only probe; removed before merge). Records this
// runner's CPU ISA flags, runs a MatMulInteger saturation probe with the
// pinned onnxruntime-node, and embeds a public corpus (published nodes and
// tracked lineage-cache papers) one text per batch. Output: numbers and
// text sha256 only (no text).
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import {
  createTransformersEmbedder,
  paperEmbeddingText,
  TOPIC_EMBEDDING_MODEL,
} from "./topicEmbedding.js";

const [modelDir, outPath, satModel, repoRoot] = process.argv.slice(2) as [
  string,
  string,
  string,
  string,
];
const sha = (s: string): string => createHash("sha256").update(s).digest("hex");
const cpuinfo = readFileSync("/proc/cpuinfo", "utf8");
const cpuModel = /model name\s*:\s*(.*)/.exec(cpuinfo)?.[1] ?? null;
const flagSet = new Set((/flags\s*:\s*(.*)/.exec(cpuinfo)?.[1] ?? "").split(/\s+/));
const flags = Object.fromEntries(
  ["avx2", "avx512f", "avx512bw", "avx512_vnni", "avx_vnni", "amx_int8", "amx_tile"].map((f) => [
    f,
    flagSet.has(f),
  ]),
);

const req = createRequire(import.meta.url);
const tfPath = req.resolve("@huggingface/transformers");
const ort = createRequire(tfPath)("onnxruntime-node");
const sess = await ort.InferenceSession.create(satModel);
const M = 4;
const K = 64;
const a = new ort.Tensor("uint8", new Uint8Array(M * K).fill(255), [M, K]);
const r = await sess.run({ A: a });
const y = Array.from((Object.values(r)[0] as { data: Int32Array }).data).slice(0, 4);
const saturation = { exact: K * 255 * 127, pair_saturated: (K / 2) * 32767, got: y };

const texts = new Map<string, { text: string; slugs: Set<string> }>();
const add = (text: string, slug: string | null): void => {
  const k = sha(text);
  const e = texts.get(k) ?? { text, slugs: new Set<string>() };
  if (slug) e.slugs.add(slug);
  texts.set(k, e);
};
const queries: { slug: string; sha: string; text: string }[] = [];
const themesDir = join(repoRoot, "data/published/themes");
for (const slug of readdirSync(themesDir).sort()) {
  let d: {
    nodes: { title?: string; short_abstract?: string }[];
    meta: { keywords?: string[]; theme?: string };
  };
  try {
    d = JSON.parse(readFileSync(join(themesDir, slug, "lineage.json"), "utf8"));
  } catch {
    continue;
  }
  const terms = d.meta.keywords?.length ? d.meta.keywords : [d.meta.theme ?? slug];
  const q = `${TOPIC_EMBEDDING_MODEL.queryPrefix}${terms.join("; ")}`;
  queries.push({ slug, sha: sha(q), text: q });
  for (const n of d.nodes)
    add(paperEmbeddingText({ title: n.title, abstract: n.short_abstract }), slug);
}
const cacheDir = join(repoRoot, "data/state/lineage-cache");
const walk = (v: unknown): void => {
  if (Array.isArray(v)) v.forEach(walk);
  else if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (typeof o.title === "string" && o.title.length > 10)
      add(paperEmbeddingText({ title: o.title, abstract: o.abstract }), null);
    for (const x of Object.values(o)) if (x && typeof x === "object") walk(x);
  }
};
for (const f of readdirSync(cacheDir).sort()) {
  if (!/^(citations|references|search)_.*\.json$/.test(f)) continue;
  try {
    walk(JSON.parse(readFileSync(join(cacheDir, f), "utf8")));
  } catch {}
}
const keys = [...texts.keys()].sort().slice(0, 4000);
for (const k of [...texts.keys()]) if (texts.get(k)?.slugs.size && !keys.includes(k)) keys.push(k);
const emb = createTransformersEmbedder({ modelCacheDir: modelDir, allowRemoteModels: false });
const t0 = Date.now();
const qv = await emb.embed(queries.map((q) => q.text));
const tv = await emb.embed(keys.map((k) => texts.get(k)?.text ?? ""));
const ms = Date.now() - t0;
const keep = (v: number[]): number[] => v.map((x) => Number(x.toFixed(7)));
writeFileSync(
  outPath,
  JSON.stringify({
    cpu: cpuModel,
    flags,
    saturation,
    embed_ms: ms,
    queries: queries.map((q, i) => ({ slug: q.slug, sha: q.sha, v: keep(qv[i] as number[]) })),
    texts: keys.map((k, i) => ({
      sha: k,
      slugs: [...(texts.get(k)?.slugs ?? [])],
      v: keep(tv[i] as number[]),
    })),
  }),
);
process.stdout.write(
  `${JSON.stringify({ cpu: cpuModel, flags, saturation, n: keys.length, q: queries.length, ms })}\n`,
);
process.exit(0);
