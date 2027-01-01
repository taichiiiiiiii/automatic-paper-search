"use client";

/**
 * Evidence UI for theme lineage edges (R2 UX review P0-2, design doc 41
 * D6): a pinned panel opened by clicking / tapping / pressing Enter on an
 * edge, and a "関係の一覧" list under the graph. Both show the full
 * rationale, the quoted citation sentence as a blockquote (one sentence,
 * ≤ ~300 chars, with its source label "Semantic Scholar"), the
 * classification method in Japanese, the confidence, and links to both
 * papers and to Semantic Scholar.
 *
 * Rendered as ordinary HTML outside the SVG so it reflows on a 375 px
 * screen (the old hover tooltip was a fixed 260x110 box inside the SVG).
 * All text goes through React's escaping; no inline styles (CSP).
 */
import { forwardRef, useState } from "react";
import { BASE_PATH } from "../../lib/config";
import {
  citationFunctionDisplay,
  citationReliabilityJa,
} from "../../lib/lineage/citation-function";
import {
  ABSTRACT_SOURCE_LABEL,
  ARXIV_HTML_SOURCE_LABEL,
  arxivHtmlSourceOf,
  edgeMethodLabelJa,
  paperLink,
  parseEdgeEvidence,
  QUOTE_SOURCE_LABEL,
  quoteAuthorCredit,
  semanticScholarUrl,
} from "../../lib/lineage/evidence";
import { lineageFeedbackIssueUrl } from "../../lib/lineage/feedback";
import {
  edgeRelationLabelJa,
  FOUNDATIONAL_CITE_LABEL_JA,
  FOUNDATIONAL_CITE_NOTE_JA,
  foundationalRationaleOverride,
  isFoundationalCite,
} from "../../lib/lineage/foundational";
import {
  AUDITED_RELATION_NOTE,
  CANDIDATE_EVIDENCE_HEADING,
  CANDIDATE_NOTE,
  isCandidateRelation,
  relationLabelFor,
} from "../../lib/lineage/relations";
import { isS2Influential, S2_INFLUENTIAL_LABEL_JA } from "../../lib/lineage/s2-signal";
import { semanticScholarPageUrl } from "../../lib/semantic-scholar";
import type { LineageEdge, LineageNode } from "../../lib/themes-quality";
import { useRelationAudited } from "../lineage/relation-audit";

/** Theme identity for the "誤りを報告" link (design doc 48 P0-2). */
export interface FeedbackTheme {
  name: string;
  slug: string;
}

function themePageUrl(slug: string, nodeId: string): string | null {
  if (typeof window === "undefined") return null;
  const params = new URLSearchParams({ theme: slug, node: nodeId });
  return `${window.location.origin}${BASE_PATH}/themes/?${params.toString()}`;
}

/** Opens a prefilled GitHub issue for this one relation. */
export function ReportEdgeLink({
  edge,
  nodeById,
  theme,
}: {
  edge: LineageEdge;
  nodeById: ReadonlyMap<string, LineageNode>;
  theme: FeedbackTheme;
}) {
  const src = nodeById.get(edge.src);
  const dst = nodeById.get(edge.dst);
  const audited = useRelationAudited();
  const href = lineageFeedbackIssueUrl({
    theme,
    edge,
    older: { id: edge.src, title: src?.title, year: src?.year },
    newer: { id: edge.dst, title: dst?.title, year: dst?.year },
    pageUrl: themePageUrl(theme.slug, edge.dst),
    audited,
  });
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      data-report-edge
      title="GitHub の Issue を開きます（GitHub のアカウントが必要です）"
      className="text-accent-strong underline"
    >
      誤りを報告
    </a>
  );
}

/** Relation label; a strong relation reads "拡張（候補）" unless `audited`
 * (D-R2-40). Defaults to the candidate wording. */
export function relationLabelJa(relation: string, audited = false): string {
  return relationLabelFor(relation, audited);
}

export function edgeKey(e: LineageEdge): string {
  return `${e.src}\u0000${e.dst}\u0000${e.relation}`;
}

function titleOf(node: LineageNode | undefined, fallbackId: string): string {
  return (node?.title as string | undefined) || fallbackId;
}

function PaperLinks({ node, id }: { node: LineageNode | undefined; id: string }) {
  const ref = node ?? { id };
  const primary = paperLink(ref);
  const s2 = semanticScholarUrl(ref);
  return (
    // min-h-6: 24px tap targets (WCAG 2.5.8 target-size; the two links
    // sit 8px apart on one 16px text line otherwise).
    <span className="ml-1 inline-flex flex-wrap gap-2 text-xs">
      <a
        href={primary.url}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex min-h-6 items-center text-accent-strong underline"
      >
        {primary.label}
      </a>
      {primary.label !== "Semantic Scholar" && (
        <a
          href={s2}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex min-h-6 items-center text-accent-strong underline"
        >
          Semantic Scholar
        </a>
      )}
    </span>
  );
}

function EvidenceBody({
  edge,
  nodeById,
}: {
  edge: LineageEdge;
  nodeById: ReadonlyMap<string, LineageNode>;
}) {
  const { summary, quote, quoteSource } = parseEdgeEvidence(edge.rationale);
  const src = nodeById.get(edge.src);
  const dst = nodeById.get(edge.dst);
  const method = edge.provenance?.classification?.method;
  // R2-26: the quoted sentence is the citing (newer) paper's text; name its
  // authors next to its title (Japanese copyright act art. 48(2)).
  const credit = quoteAuthorCredit(dst);
  // R2-79: name the citation function only when its display tier allows it
  // (`citationFunctionDisplay` is the single gate); a hedged one says how
  // often it is right in words, a shown one carries no number.
  const citationShown = citationFunctionDisplay(edge.citation);
  const citationReliability = citationReliabilityJa(citationShown);
  const creditPrefix = credit ? `${credit}「` : "「";
  // #715: an UNAUDITED foundational cite shows plain reference-list wording
  // instead of the rule's over-claiming rationale («…拡張関係で残している»).
  const audited = useRelationAudited();
  const shownSummary =
    foundationalRationaleOverride(edge, audited, titleOf(dst, edge.dst), titleOf(src, edge.src)) ??
    summary;
  return (
    <>
      {quote && (
        <figure className="mt-2">
          <blockquote
            lang="en"
            className="break-words border-l-4 border-accent bg-surface-2 px-3 py-2 text-base font-medium italic text-ink"
          >
            “{quote}”
          </blockquote>
          {quoteSource === "abstract" ? (
            <figcaption
              className="mt-1 text-xs text-ink-subtle"
              data-quote-source="abstract"
              data-quote-credit={credit}
            >
              出典: {ABSTRACT_SOURCE_LABEL}（{creditPrefix}
              <a
                href={dst ? paperLink(dst).url : semanticScholarPageUrl()}
                target="_blank"
                rel="noopener noreferrer"
                className="text-accent-strong underline"
              >
                {titleOf(dst, edge.dst)}
              </a>
              」の要旨より 1 文を引用）
            </figcaption>
          ) : quoteSource === "arxiv-html" ? (
            <figcaption className="mt-1 text-xs text-ink-subtle" data-quote-source="arxiv-html">
              出典: {ARXIV_HTML_SOURCE_LABEL}（
              <a
                href={`https://arxiv.org/html/${arxivHtmlSourceOf(edge.rationale)?.id ?? ""}${arxivHtmlSourceOf(edge.rationale)?.version ?? ""}`}
                target="_blank"
                rel="noopener noreferrer"
                className="text-accent-strong underline"
              >
                {titleOf(dst, edge.dst)}
              </a>
              の本文より 1 文を引用）
            </figcaption>
          ) : (
            <figcaption className="mt-1 text-xs text-ink-subtle" data-quote-credit={credit}>
              出典: {QUOTE_SOURCE_LABEL}（引用文脈、{creditPrefix}
              <a
                href={dst ? semanticScholarUrl(dst) : semanticScholarPageUrl()}
                target="_blank"
                rel="noopener noreferrer"
                className="text-accent-strong underline"
              >
                {titleOf(dst, edge.dst)}
              </a>
              」より 1 文を引用）
            </figcaption>
          )}
        </figure>
      )}
      <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-2 gap-y-1 text-xs">
        <dt className="text-ink-subtle">古い論文</dt>
        <dd className="min-w-0 break-words text-ink">
          {titleOf(src, edge.src)}
          {typeof src?.year === "number" ? ` (${src.year})` : ""}
          <PaperLinks node={src} id={edge.src} />
        </dd>
        <dt className="text-ink-subtle">新しい論文</dt>
        <dd className="min-w-0 break-words text-ink">
          {titleOf(dst, edge.dst)}
          {typeof dst?.year === "number" ? ` (${dst.year})` : ""}
          <PaperLinks node={dst} id={edge.dst} />
        </dd>
        <dt className="text-ink-subtle">判定方法</dt>
        <dd className="text-ink-muted" data-evidence-method={method ?? ""}>
          {edgeMethodLabelJa(method, edge.rationale)}
        </dd>
        <dt className="text-ink-subtle">確信度</dt>
        <dd className="font-mono text-ink-muted">{edge.confidence.toFixed(2)}</dd>
        {citationShown && (
          <>
            <dt className="text-ink-subtle">引用の働き</dt>
            <dd
              className="text-ink-muted"
              data-evidence-citation-function={citationShown.function}
              data-citation-tier={citationShown.tier}
            >
              {citationShown.label}
              {citationReliability
                ? `（引用文からの自動推定。手で確かめると${citationReliability}）`
                : "（引用文からの自動推定）"}
            </dd>
          </>
        )}
        {isS2Influential(edge) && (
          <>
            <dt className="text-ink-subtle">S2 の印</dt>
            <dd className="text-ink-muted" data-evidence-s2-influential="1">
              {S2_INFLUENTIAL_LABEL_JA}
            </dd>
          </>
        )}
      </dl>
      <p className="mt-2 break-words text-sm text-ink-muted">{shownSummary}</p>
    </>
  );
}

/** Pinned evidence panel for one selected edge. `ref` targets the
 * heading so the caller can move focus there when the panel opens. */
export const EdgeEvidencePanel = forwardRef<
  HTMLHeadingElement,
  {
    edge: LineageEdge;
    nodeById: ReadonlyMap<string, LineageNode>;
    onClose: () => void;
    theme?: FeedbackTheme | null;
    onMainPath?: boolean;
  }
>(function EdgeEvidencePanel({ edge, nodeById, onClose, theme, onMainPath }, ref) {
  const audited = useRelationAudited();
  // #715: an UNAUDITED foundational reference-list cite is hedged. An audited
  // collection keeps the pre-#715 display (plain 拡張, 人が確認済み note): a
  // human already judged every strong edge correct (buildLineageQuality fails
  // on any wrong strong edge). The 判定方法 field still shows 基礎文献リスト.
  const foundational = isFoundationalCite(edge) && !audited;
  const candidate = !foundational && isCandidateRelation(edge.relation, audited);
  return (
    // On a phone the panel is a bottom sheet over the tree (the reader
    // keeps the graph in view and closes it with ✕ / Esc); from `sm` up it
    // sits inline right under the graph. Non-modal, so no focus trap: focus
    // moves to the heading on open and back to the opener on close.
    <section
      aria-labelledby="edge-evidence-title"
      data-testid="edge-evidence-panel"
      className="fixed inset-x-0 bottom-0 z-40 max-h-[65vh] overflow-y-auto rounded-t-lg border-t-2 border-accent bg-surface-elevated p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] shadow-[0_-8px_24px_rgba(20,15,10,0.18)] sm:static sm:z-auto sm:mt-3 sm:max-h-none sm:overflow-visible sm:rounded-md sm:border-2 sm:pb-3 sm:shadow-none"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="flex items-start justify-between gap-2">
        <h2
          id="edge-evidence-title"
          ref={ref}
          tabIndex={-1}
          className="font-serif text-base font-semibold text-ink"
        >
          {foundational
            ? `関係の根拠: ${FOUNDATIONAL_CITE_LABEL_JA}`
            : candidate
              ? `${CANDIDATE_EVIDENCE_HEADING}: ${relationLabelFor(edge.relation, true)}`
              : `関係の根拠: ${relationLabelFor(edge.relation, true)}`}
        </h2>
        <button
          type="button"
          onClick={onClose}
          aria-label="根拠パネルを閉じる"
          className="inline-flex min-h-9 shrink-0 items-center rounded-md border border-rule px-3 py-1 text-xs text-ink-muted hover:border-rule-strong"
        >
          閉じて図へ戻る ✕
        </button>
      </div>
      <p
        className="mt-1 text-xs text-ink-subtle"
        data-relation-note={foundational ? "foundational" : candidate ? "candidate" : "audited"}
      >
        {foundational
          ? FOUNDATIONAL_CITE_NOTE_JA
          : candidate
            ? CANDIDATE_NOTE
            : AUDITED_RELATION_NOTE}
      </p>
      {onMainPath && (
        <p className="mt-1 text-xs text-ink-subtle" data-main-path-edge>
          この関係は本流（主経路）に入っています。
        </p>
      )}
      <EvidenceBody edge={edge} nodeById={nodeById} />
      {theme && (
        <p className="mt-2 text-xs text-ink-subtle">
          関係や根拠が誤っていたら <ReportEdgeLink edge={edge} nodeById={nodeById} theme={theme} />
          してください。
        </p>
      )}
    </section>
  );
});

/** Above this many relations "関係の一覧" starts closed. */
export const RELATION_LIST_OPEN_MAX = 30;

/** "関係の一覧": every currently visible edge, oldest paper first.
 *
 * #515: the rows are rendered only while the list is open. A closed
 * <details> used to carry every row anyway (an <li> with an evidence button
 * and a prefilled report link per edge: 6,488 of 9,466 elements on the
 * 588-relation NeRF theme), and WebKit spent ~3 s per action serialising
 * that hidden subtree for a Playwright trace. The open state follows the
 * user's toggles, and still re-opens / re-closes when a filter moves the
 * count across RELATION_LIST_OPEN_MAX (what the old `open` prop did). */
export function EdgeRelationList({
  edges,
  nodeById,
  selectedKey,
  onSelect,
  theme,
  mainPathKeys,
}: {
  edges: readonly LineageEdge[];
  nodeById: ReadonlyMap<string, LineageNode>;
  selectedKey: string | null;
  onSelect: (key: string, opener?: Element) => void;
  theme?: FeedbackTheme | null;
  mainPathKeys?: ReadonlySet<string>;
}) {
  const audited = useRelationAudited();
  const defaultOpen = edges.length <= RELATION_LIST_OPEN_MAX;
  const [open, setOpen] = useState(defaultOpen);
  // Adjust during render (no extra committed frame) when a filter moves the
  // count across the threshold.
  const [lastDefaultOpen, setLastDefaultOpen] = useState(defaultOpen);
  if (lastDefaultOpen !== defaultOpen) {
    setLastDefaultOpen(defaultOpen);
    setOpen(defaultOpen);
  }
  const yearOf = (id: string) => {
    const y = nodeById.get(id)?.year;
    return typeof y === "number" ? y : Number.POSITIVE_INFINITY;
  };
  const sorted = open
    ? [...edges].sort((a, b) => yearOf(a.dst) - yearOf(b.dst) || b.confidence - a.confidence)
    : [];
  return (
    <details className="mt-6" open={open} onToggle={(ev) => setOpen(ev.currentTarget.open)}>
      <summary className="cursor-pointer font-serif text-lg font-semibold text-ink">
        関係の一覧（{edges.length} 件）
      </summary>
      {!open ? null : sorted.length === 0 ? (
        <p className="mt-2 text-sm text-ink-subtle">現在の条件で表示できる関係はありません。</p>
      ) : (
        <ul className="mt-2 flex flex-col divide-y divide-rule" data-testid="edge-relation-list">
          {sorted.map((e) => {
            const key = edgeKey(e);
            const { summary, quote } = parseEdgeEvidence(e.rationale);
            const shownSummary =
              foundationalRationaleOverride(
                e,
                audited,
                titleOf(nodeById.get(e.dst), e.dst),
                titleOf(nodeById.get(e.src), e.src),
              ) ?? summary;
            return (
              <li key={key} className="flex flex-col gap-1 py-3">
                <div className="flex flex-wrap items-baseline gap-2 text-sm">
                  <span className="min-w-0 break-words font-medium text-ink">
                    {titleOf(nodeById.get(e.src), e.src)}
                  </span>
                  <span className="rounded bg-surface-2 px-1.5 py-0.5 text-xs font-semibold text-ink">
                    → {edgeRelationLabelJa(e, audited)} →
                  </span>
                  <span className="min-w-0 break-words font-medium text-ink">
                    {titleOf(nodeById.get(e.dst), e.dst)}
                  </span>
                  {mainPathKeys?.has(key) && (
                    <span
                      className="rounded bg-accent/10 px-1.5 py-0.5 text-xs font-semibold text-accent-strong"
                      data-main-path-edge
                    >
                      本流
                    </span>
                  )}
                </div>
                <p className="break-words text-xs text-ink-muted">
                  {shownSummary}
                  {quote ? "（引用文あり）" : ""}
                </p>
                <div className="flex flex-wrap items-center gap-3 text-xs text-ink-subtle">
                  <span>
                    判定方法: {edgeMethodLabelJa(e.provenance?.classification?.method, e.rationale)}
                  </span>
                  <span>確信度 {e.confidence.toFixed(2)}</span>
                  <button
                    type="button"
                    aria-pressed={selectedKey === key}
                    onClick={(ev) => onSelect(key, ev.currentTarget)}
                    className="-my-1 py-1 text-accent-strong underline"
                  >
                    根拠を表示
                  </button>
                  {theme && <ReportEdgeLink edge={e} nodeById={nodeById} theme={theme} />}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </details>
  );
}
