"use client";

/**
 * 「この図の読み方」 — the one place on the theme page that explains the
 * terms (本流・土台・発展・根拠), the line colours per relation type and
 * the small badges on the cards (UX audit, design 53 §系譜ページ). It
 * replaced the old 横軸 coach-mark and the scattered one-line
 * explanations, so each term is defined once.
 *
 * A native <details>: keyboard and screen-reader support come for free,
 * and it renders no inline style (CSP).
 */
import { CITATION_TIER_MEASURED_AT } from "@paperpilot/core/citation-function/tiers";
import {
  citationFunctionDisplay,
  citationReliabilityJa,
} from "../../lib/lineage/citation-function";
import {
  CITATION_LOOKS,
  type CitationLegendKind,
  FOUNDATIONAL_DASH,
} from "../../lib/lineage/edge-style";
import {
  FOUNDATIONAL_CITE_LABEL_JA,
  FOUNDATIONAL_CITE_LEGEND_JA,
} from "../../lib/lineage/foundational";
import { ALL_RELATIONS } from "../../lib/themes-tree";
import { RELATION_DOT_CLASS } from "../lineage/graph/relation-colors";
import { useRelationAudited } from "../lineage/relation-audit";
import { relationLabelJa } from "./EdgeEvidence";
import styles from "./LineageTree.module.css";

/** What each relation means, in reader terms (newer paper → older one). */
export const RELATION_MEANING_JA: Record<(typeof ALL_RELATIONS)[number], string> = {
  supersedes: "新しい論文が古い手法を置き換えた",
  successor: "同じ系列の後継（次の版）",
  extends: "古い論文の手法を広げた・改良した",
  ablation: "古い論文の手法を分析・検証した",
  baseline_only: "背景・関連研究として引用した（強い関係ではない）",
  contrasts: "古い論文と異なる立場・設計をとる",
};

/** R2-79: what each named citation function means and how its line looks
 * (the swatch's accessible name says colour AND pattern). */
export const CITATION_MEANING_JA: Record<CitationLegendKind, string> = {
  surveyed: "新しい論文（サーベイ・概説）が古い論文を取り上げて紹介している",
  builds_on: "新しい論文が古い論文の手法を発展させた（「拡張」の線と同じ）",
  contrasts: "新しい論文が古い論文との違い・限界を指摘している（「対比」の線と同じ）",
  compares:
    "新しい論文が古い論文と結果や手法を比べているらしい。精度が中くらいなので推定として描きます",
};

export const CITATION_SWATCH_JA: Record<CitationLegendKind, string> = {
  surveyed: "青緑の点々の線",
  builds_on: "緑の実線",
  contrasts: "赤の実線",
  compares: "紫の長い破線",
};

const CITATION_SWATCH_CLASS: Record<CitationLegendKind, string> = {
  surveyed: "stroke-[var(--rel-surveyed)]",
  builds_on: "stroke-[var(--rel-extends)]",
  contrasts: "stroke-[var(--rel-contrasts)]",
  compares: "stroke-[var(--rel-compares)]",
};

function CitationLegend({ kinds }: { kinds: readonly CitationLegendKind[] }) {
  return (
    <div className="mt-2" data-citation-legend>
      <p className="font-semibold text-ink">引用の働き</p>
      <p className="mt-1">
        引用文から自動で推定した、新しい論文が古い論文をどう使っているかです。手で確かめて（
        {CITATION_TIER_MEASURED_AT}{" "}
        測定）よく当たっていたものだけを描き分け、当たり方が中くらいのものは「推定」と書いて破線にします。
      </p>
      <ul className="mt-1 space-y-1">
        {kinds.map((fn) => {
          // The same gate as the tree: a kind the display table hides is not listed.
          const shown = citationFunctionDisplay({ function: fn });
          if (shown === null) return null;
          const label = shown.label;
          const dash = fn === "surveyed" || fn === "compares" ? CITATION_LOOKS[fn].dash : undefined;
          const reliability = citationReliabilityJa(shown);
          return (
            <li key={fn} className="flex items-baseline gap-2" data-citation-kind={fn}>
              <svg
                role="img"
                aria-label={`${CITATION_SWATCH_JA[fn]}: ${label}`}
                width={24}
                height={8}
                viewBox="0 0 24 8"
                className="shrink-0 translate-y-[-1px]"
              >
                <line
                  x1={2}
                  y1={4}
                  x2={22}
                  y2={4}
                  className={CITATION_SWATCH_CLASS[fn]}
                  strokeWidth={2.5}
                  strokeLinecap="round"
                  strokeDasharray={dash}
                />
              </svg>
              <span>
                <span className="font-semibold text-ink">{label}</span>：{CITATION_MEANING_JA[fn]}
                {reliability ? `（手で確かめると${reliability}）` : ""}
              </span>
            </li>
          );
        })}
      </ul>
      <p className="mt-1">
        ほかの働き（背景として言及・データや手法の利用・設定の踏襲など）は、手で確かめると当たり方が低いか、まだ確かめた数が少ないため描き分けず、灰色の「引用」の線のままです。関係の種類や強い関係の数は変わりません。上向き・横向きの線では、働きの模様と点線の短い線が交互になります。
      </p>
    </div>
  );
}

export function ReadingGuide({
  open,
  onToggle,
  mainPathCount,
  hasCodeLinks,
  hasAdjacent = false,
  citationKinds = [],
  hasFoundational = false,
}: {
  open: boolean;
  onToggle: (open: boolean) => void;
  mainPathCount: number;
  hasCodeLinks: boolean;
  /** #594: the theme has hand-curated adjacent-field marks. */
  hasAdjacent?: boolean;
  /** R2-79: the named citation functions present in the theme (legend rows). */
  citationKinds?: readonly CitationLegendKind[];
  /** #715: the theme has foundational reference-list cites (legend row). */
  hasFoundational?: boolean;
}) {
  const audited = useRelationAudited();
  return (
    <details
      id="theme-reading-guide"
      className="mt-3 rounded-md border border-rule bg-surface px-3 py-2 text-xs text-ink-muted"
      open={open}
      onToggle={(e) => {
        const next = (e.currentTarget as HTMLDetailsElement).open;
        if (next !== open) onToggle(next);
      }}
      data-reading-guide
    >
      <summary className="cursor-pointer py-1 text-sm font-semibold text-ink">
        この図の読み方
      </summary>
      <div className="mt-2 grid gap-4 sm:grid-cols-3">
        <section aria-labelledby="guide-terms">
          <h3 id="guide-terms" className="font-semibold text-ink">
            ことば
          </h3>
          <dl className="mt-1 space-y-1">
            <div>
              <dt className="inline font-semibold text-ink">本流</dt>
              <dd className="inline">
                ：引用の流れがいちばん多く通る経路（強い関係を重く数える）。太い線と「本流」の印で示します
                {mainPathCount > 0 ? `（${mainPathCount} 本の線）` : ""}。
                <a href="/how-it-works/#main-path" className="ml-1 text-accent-strong underline">
                  計算のしかた
                </a>
              </dd>
            </div>
            <div>
              <dt className="inline font-semibold text-ink">土台</dt>
              <dd className="inline">：選んだ論文が基にした、古い論文。</dd>
            </div>
            <div>
              <dt className="inline font-semibold text-ink">発展</dt>
              <dd className="inline">：選んだ論文を基にした、新しい論文。</dd>
            </div>
            <div>
              <dt className="inline font-semibold text-ink">根拠</dt>
              <dd className="inline">
                ：関係をそう判定した理由と、引用元の 1 文。線や「根拠」ボタンで表示します。
              </dd>
            </div>
          </dl>
        </section>
        <section aria-labelledby="guide-lines">
          <h3 id="guide-lines" className="font-semibold text-ink">
            線の色（古い論文 → 新しい論文）
          </h3>
          <ul className="mt-1 space-y-1" data-relation-legend>
            {ALL_RELATIONS.map((r) => (
              <li key={r} className="flex items-baseline gap-2">
                <span
                  aria-hidden="true"
                  className={`inline-block h-1 w-5 shrink-0 translate-y-[-2px] rounded-full ${RELATION_DOT_CLASS[r]}`}
                />
                <span>
                  <span className="font-semibold text-ink">{relationLabelJa(r, audited)}</span>：
                  {RELATION_MEANING_JA[r]}
                </span>
              </li>
            ))}
          </ul>
          <p className="mt-1">線が太いほど、判定の確信度が高い関係です。</p>
          <p className="mt-1" data-not-downward-legend>
            点線は、引用する側の論文が、引用される側と同じ段か上の段にあるものです（同じ年の論文どうし、または論文誌の年と
            arXiv の年がずれている場合）。
          </p>
          <p className="mt-1" data-s2-influential-legend>
            「引用」の線でも、Semantic Scholar
            が影響の大きい方法論の引用と判定したものは、やや太く濃く描きます（関係の種類や強い関係の数は変わりません）。
          </p>
          {hasFoundational && (
            <p className="mt-1 flex items-baseline gap-2" data-foundational-legend>
              <svg
                role="img"
                aria-label={`緑の短い破線: ${FOUNDATIONAL_CITE_LABEL_JA}`}
                width={24}
                height={8}
                viewBox="0 0 24 8"
                className="shrink-0 translate-y-[-1px]"
              >
                <line
                  x1={2}
                  y1={4}
                  x2={22}
                  y2={4}
                  className="stroke-[var(--rel-extends)]"
                  strokeWidth={2}
                  strokeLinecap="round"
                  strokeDasharray={FOUNDATIONAL_DASH}
                />
              </svg>
              <span>
                <span className="font-semibold text-ink">{FOUNDATIONAL_CITE_LABEL_JA}</span>：
                {FOUNDATIONAL_CITE_LEGEND_JA}
              </span>
            </p>
          )}
          {citationKinds.length > 0 && <CitationLegend kinds={citationKinds} />}
        </section>
        <section aria-labelledby="guide-badges">
          <h3 id="guide-badges" className="font-semibold text-ink">
            カードの印
          </h3>
          <ul className="mt-1 space-y-1">
            <li>
              <span className={`${styles.badge} ${styles.badgeMain}`}>本流</span> 本流の上にある論文
            </li>
            <li>
              <span className={`${styles.badge} ${styles.badgeHub}`}>HUB</span>{" "}
              ほかの論文との関係が特に多い論文
            </li>
            <li>
              <span className={`${styles.badge} ${styles.badgeTrend}`}>TREND</span>{" "}
              最近、引用が伸びている論文
            </li>
            <li>
              <span className={`${styles.badge} ${styles.badgeOrphan}`}>孤立</span> 関係の線が 1
              本もない論文（初期状態では非表示）
            </li>
            {hasAdjacent && (
              <li data-adjacent-legend>
                <span className={`${styles.badge} ${styles.badgeAdjacent}`}>隣接</span>{" "}
                人が読んで、このテーマの手法そのものではなく隣の分野（指示チューニング・文脈内学習など）と判定した論文。家系図からは外していません
              </li>
            )}
            {hasCodeLinks && (
              <li>
                <span className="rounded bg-surface-2 px-1 text-[0.6rem] font-semibold">
                  コード
                </span>{" "}
                <span className="rounded bg-surface-2 px-1 text-[0.6rem] font-semibold">HF</span>{" "}
                公開コード・Hugging Face のページがある論文
              </li>
            )}
            <li>📖 被引用数（データの日付の値）</li>
          </ul>
          <p className="mt-1">
            「監査済み」は人が内容を確認した系譜、「未監査（自動生成）」は自動検査だけに合格した系譜です。
          </p>
        </section>
      </div>
    </details>
  );
}
