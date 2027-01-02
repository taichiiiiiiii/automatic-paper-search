"use client";

/**
 * Port of docs/assets/theme.js's init(): loads the manifest + quality
 * rollup + shared lineage-quality read model, resolves `?theme=`
 * against the STRICT quality-eligible subset only (SCR-31/32), and
 * renders the gallery / request form / chronological tree.
 *
 * `?theme=` is read client-side via `useSearchParams` -- per the P2
 * brief, this page does no per-theme static generation; every slug is
 * resolved and gated at runtime in the browser, exactly like the
 * original docs/themes/index.html.
 */
import { useSearchParams } from "next/navigation";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { API_BASE, BASE_PATH } from "../../lib/config";
import {
  fetchLineageQualityManifest,
  fetchThemeApiState,
  fetchThemeArtifact,
  fetchThemeQualityRollup,
  fetchThemesManifest,
  type ThemeApiState,
  themeFallbackReason,
  themeQualityRowMissing,
} from "../../lib/data-themes";
import { countStrongRelations } from "../../lib/lineage/foundational";
import {
  fetchThemeCodeLinks,
  fetchThemeNewPapers,
  sideFilesFromManifest,
  type ThemeCodeLinks,
  type ThemeNewPapers,
} from "../../lib/themes-feed";
import { dataDateOf } from "../../lib/themes-format";
import {
  FRESH_RETRY_MS,
  type FreshTheme,
  fetchFreshTheme,
  lookUpFreshTheme,
  recheckFreshTheme,
} from "../../lib/themes-fresh";
import type { ThemeManifestEntry, ThemeQualityRollup } from "../../lib/themes-gallery";
import { eligibleThemeManifest, pickDefaultSlug, safeDisplayCount } from "../../lib/themes-gallery";
import { PAUSED_MESSAGE_JA, REQUEST_STATE_UNKNOWN_JA } from "../../lib/themes-paused";
import type { LineageArtifact } from "../../lib/themes-quality";
import { SLUG_RE } from "../../lib/themes-slug";
import { PublicationNotice } from "../lineage/publication-badge";
import { RelationAuditProvider } from "../lineage/relation-audit";
import { LineageFamilies } from "./LineageFamilies";
import { LineageTree } from "./LineageTree";
import { ThemeCodeLinksSection, ThemeNewPapersSection } from "./ThemeFeedSections";
import { ThemeGallery } from "./ThemeGallery";

// The request form (~550 lines with its polling logic) is only needed
// once the reader opens 「新しいテーマを依頼」 or no theme is published, so
// it is split out of the theme page's first-load chunk.
const ThemeRequestForm = lazy(() =>
  import("./ThemeRequestForm").then((m) => ({ default: m.ThemeRequestForm })),
);

type ViewState =
  | { phase: "loading" }
  // LOW fix: `themes-manifest.json` itself failing to fetch (network
  // error, non-2xx) used to collapse into the same "not-ready" state
  // as "zero themes have passed quality audit yet" -- both rendered
  // the identical 系譜は品質監査中です copy, so an operator-visible
  // outage looked indistinguishable from the ordinary pre-launch
  // state. Per CLAUDE.md's "always render a distinct error state,
  // never empty-as-error", a fetch failure gets its own phase.
  | { phase: "error" }
  // No theme has a published (audited/unaudited) quality row at all, OR the
  // slug this render landed on failed its own gate at fetch time (a row
  // can go stale between audit publication and artifact fetch) --
  // either way, the whole interactive surface stays closed (SCR-22).
  | { phase: "not-ready" }
  | {
      phase: "ready";
      manifest: ThemeManifestEntry[];
      qualityRollup: ThemeQualityRollup;
      currentSlug: string;
      artifact: LineageArtifact;
      slugFallback: {
        requested: string;
        fallbackTheme: string;
        reason: "unknown" | "blocked";
      } | null;
      /** #1163: read from the Worker; the site does not have this theme yet. */
      fresh: boolean;
    };

/** #1163: a tab that shows such a theme asks again when the reader comes back
 * to it, at most this often (the theme may have been taken down). */
const FRESH_RECHECK_MS = 60_000;

function entryTheme(manifest: ThemeManifestEntry[], slug: string): string {
  return manifest.find((e) => e.slug === slug)?.theme || slug;
}

// M4 fix: a relative `?theme=...` resolved against whatever the
// browser's current URL happened to be -- after a next/link client-side
// nav elsewhere and back, or any path that isn't exactly `/themes/`,
// that landed on the wrong page (e.g. `/?theme=...`) instead of the
// theme lineage view. Always target the absolute `/themes/` path.
function redirectToTheme(slug: string): void {
  window.location.href = `${BASE_PATH}/themes/?theme=${encodeURIComponent(slug)}`;
}

/** #1204: the request button while requests are not (known to be) accepted. */
const REQUEST_INFO_LABEL = "新しいテーマの受付について";

/**
 * The Worker's switches: read once with the page (the request button's label
 * depends on them), and again each time the panel is opened while requests are
 * not accepted. Once they are, nothing is asked again, so an open form is never
 * taken away from the reader: the POST route checks the same switch.
 * null = no answer yet.
 */
function useThemeApiState(panelOpen: boolean): ThemeApiState | null {
  const [api, setApi] = useState<ThemeApiState | null>(null);
  const answered = useRef(false);
  const again = panelOpen && !api?.accepting;
  useEffect(() => {
    if (!again && answered.current) return;
    let cancelled = false;
    fetchThemeApiState(API_BASE).then((now) => {
      if (cancelled) return;
      answered.current = true;
      // No usable answer this time: keep what the Worker said before.
      setApi((before) => (before === null || now.accepting || now.paused ? now : before));
    });
    return () => {
      cancelled = true;
    };
  }, [again]);
  return api;
}

/**
 * The theme request form, shown only while the Worker reports
 * `accepting: true` on /api/health (design doc 41 D1: requested themes
 * are published as unaudited right away, so the form no longer waits for
 * an eligible lineage). Fail closed: everything else is one short text. Only
 * the Worker's own "not accepting" says why (#1204); without an answer the
 * text claims nothing. One element, so that a late answer is announced.
 */
function ThemeRequestGate({
  api,
  initialTheme,
}: {
  api: ThemeApiState | null;
  initialTheme?: string;
}) {
  if (!api?.accepting) {
    return (
      <p
        role="status"
        className="text-sm text-ink-muted"
        data-theme-request={api === null ? "checking" : api.paused ? "paused" : "unknown"}
      >
        {api === null
          ? "新しいテーマの受付の状態を確かめています…"
          : api.paused
            ? PAUSED_MESSAGE_JA
            : REQUEST_STATE_UNKNOWN_JA}
      </p>
    );
  }
  return (
    <Suspense
      fallback={
        <p role="status" className="mt-4 text-sm text-ink-subtle">
          依頼フォームを読み込み中…
        </p>
      }
    >
      <ThemeRequestForm
        onReady={redirectToTheme}
        initialTheme={initialTheme}
        freshOn={api.freshOn}
      />
    </Suspense>
  );
}

/** #1163: always in the page and filled afterwards, so that the text is
 * announced when it comes. Empty (and invisible) for every other theme. */
function FreshNote({ fresh }: { fresh: boolean }) {
  const [shown, setShown] = useState(false);
  useEffect(() => setShown(fresh), [fresh]);
  return (
    <p
      role="status"
      className={shown ? "mt-2 text-sm text-ink-muted" : "sr-only"}
      data-theme-fresh={shown ? "" : undefined}
    >
      {shown &&
        "公開されたばかりのテーマです。ほかの画面の一覧や検索には、数分後に載る見込みです。"}
    </p>
  );
}

export function ThemesClient() {
  const searchParams = useSearchParams();
  const requestedRaw = searchParams.get("theme");
  const requested = requestedRaw && SLUG_RE.test(requestedRaw) ? requestedRaw : null;

  const [state, setState] = useState<ViewState>({ phase: "loading" });
  const [aboutOpen, setAboutOpen] = useState(false);
  const api = useThemeApiState(aboutOpen);
  const accepting = api?.accepting === true;
  // #521 U10: WebKit/Safari does not focus a clicked button, so without
  // explicit moves the reader's focus fell on <body> after opening or
  // closing the request panel. Opening focuses the panel (Tab then reaches
  // the form); closing (toggle or Esc) returns focus to the toggle.
  const aboutToggleRef = useRef<HTMLButtonElement>(null);
  const aboutPanelRef = useRef<HTMLElement>(null);
  const aboutFocusRef = useRef<"panel" | "toggle" | null>(null);
  function toggleAbout() {
    aboutFocusRef.current = aboutOpen ? "toggle" : "panel";
    setAboutOpen(!aboutOpen);
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: aboutOpen is not read in the body -- the effect runs after each open/close commit, once the panel is (un)mounted.
  useEffect(() => {
    const target = aboutFocusRef.current;
    if (!target) return;
    aboutFocusRef.current = null;
    if (target === "panel") aboutPanelRef.current?.focus({ preventScroll: true });
    else aboutToggleRef.current?.focus({ preventScroll: true });
  }, [aboutOpen]);
  useEffect(() => {
    if (!aboutOpen) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      // Only while the reader is in the panel (or on its toggle): Esc in the
      // lineage tree, its dialogs or the search box keeps its own meaning.
      const target = event.target as Node | null;
      const inPanel =
        target instanceof Node &&
        (aboutPanelRef.current?.contains(target) || aboutToggleRef.current?.contains(target));
      if (!inPanel) return;
      // Esc in a field that already holds text must not unmount the form
      // and throw the reader's draft away.
      if (
        (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) &&
        target.value !== ""
      ) {
        return;
      }
      event.preventDefault();
      aboutFocusRef.current = "toggle";
      setAboutOpen(false);
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [aboutOpen]);
  const [dismissedFallback, setDismissedFallback] = useState(false);
  // #521 U17: the fallback notice's 「このテーマを依頼」 opens the request
  // panel with the requested slug's words filled in (never submitted).
  const [requestPrefill, setRequestPrefill] = useState<string | null>(null);
  function requestMissingTheme(slug: string) {
    // Already open: keep the mounted form (a changed key would remount it
    // and drop the reader's draft or a request still being followed).
    if (aboutOpen) {
      aboutPanelRef.current?.focus({ preventScroll: true });
      return;
    }
    setRequestPrefill(slug.replace(/-/g, " "));
    aboutFocusRef.current = "panel";
    setAboutOpen(true);
  }
  // R4-3: optional side files of the shown theme (never block the page).
  const [extras, setExtras] = useState<{
    slug: string;
    newPapers: ThemeNewPapers | null;
    codeLinks: ThemeCodeLinks | null;
  } | null>(null);
  const readySlug = state.phase === "ready" ? state.currentSlug : null;
  // Only the manifest decides which side files exist: requesting a file that
  // is not there logs a console 404 even when the fetch error is caught.
  const readyEntry =
    state.phase === "ready" ? state.manifest.find((e) => e.slug === state.currentSlug) : undefined;
  const { newPapers: wantNewPapers, codeLinks: wantCodeLinks } = sideFilesFromManifest(readyEntry);

  useEffect(() => {
    if (!readySlug) return;
    let cancelled = false;
    (async () => {
      const [newPapers, codeLinks] = await Promise.all([
        wantNewPapers ? fetchThemeNewPapers(readySlug) : null,
        wantCodeLinks ? fetchThemeCodeLinks(readySlug) : null,
      ]);
      if (!cancelled) setExtras({ slug: readySlug, newPapers, codeLinks });
    })();
    return () => {
      cancelled = true;
    };
  }, [readySlug, wantNewPapers, wantCodeLinks]);

  // #1163: bumped when a theme shown from the Worker turns out to be gone.
  const [reload, setReload] = useState(0);
  const freshSlug = state.phase === "ready" && state.fresh ? state.currentSlug : null;
  useEffect(() => {
    if (!freshSlug) return;
    let cancelled = false;
    let checkedAt = Date.now();
    async function recheck(slug: string) {
      if (document.visibilityState !== "visible") return;
      if (Date.now() - checkedAt < FRESH_RECHECK_MS) return;
      checkedAt = Date.now();
      const now = await recheckFreshTheme(API_BASE, slug);
      if (cancelled) return;
      if (now === "gone") setReload((n) => n + 1);
      // Only the note goes; what the reader has open stays as it is.
      if (now === "on_site") setState((s) => (s.phase === "ready" ? { ...s, fresh: false } : s));
    }
    const onReturn = () => void recheck(freshSlug);
    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("pageshow", onReturn);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("pageshow", onReturn);
    };
  }, [freshSlug]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reload is not read in the body -- a new value only asks for a fresh load.
  useEffect(() => {
    let cancelled = false;
    setState({ phase: "loading" });
    (async () => {
      const [manifestResult, qualityRollup, lineageQuality] = await Promise.all([
        fetchThemesManifest(),
        fetchThemeQualityRollup(),
        fetchLineageQualityManifest(),
      ]);
      if (cancelled) return;
      if (manifestResult.status === "error") {
        setState({ phase: "error" });
        return;
      }
      const rawManifest = manifestResult.data;
      // Only strict quality-manifest rows with a published tier may
      // enter the picker/gallery or become a default selection -- the
      // legacy manifest and _quality.json rollup are discovery/
      // telemetry inputs, never publication gates (SCR-32).
      const eligible = eligibleThemeManifest(rawManifest, lineageQuality);
      if (eligible.length === 0) {
        setState({ phase: "not-ready" });
        return;
      }
      const known = new Set(eligible.map((e) => e.slug));
      const currentSlug =
        requested && known.has(requested) ? requested : pickDefaultSlug(eligible, qualityRollup);
      if (!currentSlug) {
        setState({ phase: "not-ready" });
        return;
      }
      // #1163: the site has no trace of the requested theme, so ask the
      // Worker whether it was published just now. This runs beside the
      // substitute theme's load: "not there" (also the answer while the
      // feature is off) or no answer never delays the notice below.
      let freshFound = false;
      let freshShown = false;
      const missing =
        requested !== null &&
        !rawManifest.some((e) => e.slug === requested) &&
        themeQualityRowMissing(lineageQuality, requested)
          ? requested
          : null;
      const showFresh = (slug: string, theme: FreshTheme) => {
        freshShown = true;
        setDismissedFallback(false);
        setState({
          phase: "ready",
          manifest: [...eligible, theme.entry],
          qualityRollup: { ...qualityRollup, ...theme.rollup },
          currentSlug: slug,
          artifact: theme.artifact,
          slugFallback: null,
          fresh: true,
        });
      };
      const freshDone = missing
        ? (async () => {
            let found = await lookUpFreshTheme(API_BASE, missing);
            if (found.kind === "unknown") {
              // No usable answer (never "not there"): once more, because the
              // waiting page may just have sent the reader here.
              await new Promise((resolve) => setTimeout(resolve, FRESH_RETRY_MS));
              if (cancelled) return;
              found = await lookUpFreshTheme(API_BASE, missing);
            }
            if (cancelled || found.kind !== "fresh" || !API_BASE) return;
            freshFound = true;
            const theme = await fetchFreshTheme(API_BASE, missing, found.files);
            if (!cancelled && theme) showFresh(missing, theme);
          })()
        : null;
      const artifact = await fetchThemeArtifact(currentSlug, lineageQuality);
      // Its files are on the way: do not say "not there" in between.
      if (freshFound) await freshDone;
      if (cancelled || freshShown) return;
      if (!artifact) {
        setState({ phase: "not-ready" });
        return;
      }
      setDismissedFallback(false);
      setState({
        phase: "ready",
        manifest: eligible,
        qualityRollup,
        currentSlug,
        artifact,
        slugFallback:
          requested && !known.has(requested)
            ? {
                requested,
                fallbackTheme: entryTheme(eligible, currentSlug),
                reason: themeFallbackReason(lineageQuality, requested),
              }
            : null,
        fresh: false,
      });
    })();
    return () => {
      cancelled = true;
    };
  }, [requested, reload]);

  useEffect(() => {
    if (state.phase !== "ready") return;
    const theme =
      typeof state.artifact.meta.theme === "string" ? state.artifact.meta.theme : "Theme";
    const want = `${theme} — テーマ別の系譜 | PaperPilot`;
    const apply = () => {
      if (document.title !== want) document.title = want;
    };
    apply();
    // Next re-commits the page's static <title> (metadata) after hydration.
    // When the lineage loads first -- warm cache, slow main thread -- that
    // late commit overwrote the theme title with the generic one (seen in
    // WebKit E2E), so keep re-applying it while this theme is shown.
    const observer = new MutationObserver(apply);
    observer.observe(document.head, { subtree: true, childList: true, characterData: true });
    return () => {
      observer.disconnect();
      document.title = "テーマ別の系譜 | PaperPilot";
    };
  }, [state]);

  if (state.phase === "loading") {
    return (
      // min-h reserves roughly the header + toolbar + tree height, so the
      // footer does not jump when the lineage arrives (CLS).
      <section
        role="status"
        aria-live="polite"
        className="min-h-[80vh] px-4 py-16 text-center sm:px-6"
      >
        <div
          className="mx-auto h-8 w-8 animate-spin rounded-full border-2 border-rule border-t-accent"
          aria-hidden="true"
        />
        <p className="mt-3 text-sm text-ink-subtle">家系図を描画中…</p>
      </section>
    );
  }

  if (state.phase === "error") {
    return (
      <section
        role="alert"
        aria-live="polite"
        className="mx-auto max-w-2xl px-4 py-16 text-center sm:px-6"
      >
        <h2 className="font-serif text-xl font-semibold text-ink">
          テーマ一覧を取得できませんでした
        </h2>
        <p className="mt-2 text-sm text-ink-muted">
          通信エラー、または一時的な不調の可能性があります。時間をおいて再度お試しください。
        </p>
        <p className="mt-4 text-sm">
          <a href="/" className="text-accent-strong underline">
            論文カタログへ戻る
          </a>
        </p>
      </section>
    );
  }

  if (state.phase === "not-ready") {
    return (
      <section
        role="status"
        aria-live="polite"
        className="mx-auto max-w-2xl px-4 py-16 text-center sm:px-6"
      >
        <h2 className="font-serif text-xl font-semibold text-ink">系譜は品質監査中です</h2>
        <p className="mt-2 text-sm text-ink-muted">
          公開基準を満たしたコレクションはまだありません。自動検査に合格するまでテーマ名・件数・グラフ・操作は公開しません。
        </p>
        <div className="mx-auto mt-4 max-w-md text-left">
          <ThemeRequestGate api={api} />
        </div>
        <p className="mt-4 text-sm">
          <a href="/" className="text-accent-strong underline">
            論文カタログへ戻る
          </a>
        </p>
      </section>
    );
  }

  const { manifest, qualityRollup, currentSlug, artifact, slugFallback, fresh } = state;
  const shownExtras = extras && extras.slug === currentSlug ? extras : null;
  const entry = manifest.find((e) => e.slug === currentSlug);
  const yearRange = entry?.year_range ? `${entry.year_range[0]}–${entry.year_range[1]}` : "—";
  const count = safeDisplayCount(entry?.paper_count ?? artifact.nodes.length);
  const dataDate = dataDateOf(artifact.meta.generated_at);
  const keywords = Array.isArray(artifact.meta.keywords)
    ? (artifact.meta.keywords as unknown[])
    : [];

  const themeName = entry?.theme || entryTheme(manifest, currentSlug);
  // The keywords themselves (they used to show only as「キーワード 1 件」).
  const keywordList = keywords.filter((k): k is string => typeof k === "string" && k.length > 0);
  const keywordText =
    keywordList.slice(0, 5).join(", ") +
    (keywordList.length > 5 ? ` ほか ${keywordList.length - 5} 件` : "");
  const stats = [yearRange, `${count} 論文`, `${safeDisplayCount(artifact.edges.length)} 関係`];

  return (
    <div className="px-4 py-6 sm:px-6 sm:py-10">
      {/* UX audit (design 53 §系譜ページ): the theme name is the page's
          h1 (it used to be only on a gallery card under a generic title),
          followed by the tier and a one-line summary; the theme picker
          comes next, then the graph. */}
      {/* #521 U17: the notice comes before the h1 -- below it, readers took
          the substitute theme for the result of their own request. Its
          action opens this page's request panel; the GitHub Issue link is
          only for degraded mode (no API_BASE). ?theme= is left as is. */}
      {slugFallback && !dismissedFallback && (
        <div
          role="status"
          data-theme-fallback
          className="mb-4 flex flex-wrap items-center gap-2 rounded-md border border-rule bg-surface-2 px-3 py-2 text-sm"
        >
          <span aria-hidden="true">⚠️</span>
          <span className="min-w-0 flex-1">
            {slugFallback.reason === "blocked" ? (
              <>
                テーマ "{slugFallback.requested}"
                は生成されましたが、自動検査に合格しなかったため非公開です。下の系譜は代わりに表示中の
                "{slugFallback.fallbackTheme}" です。
              </>
            ) : (
              <>
                テーマ "{slugFallback.requested}"
                は存在しません。下の系譜は依頼の結果ではなく、代わりに表示中の "
                {slugFallback.fallbackTheme}" です。
              </>
            )}
          </span>
          {/* #1204: only while requests are accepted, like the form itself. */}
          {slugFallback.reason !== "blocked" &&
            (accepting || !API_BASE) &&
            (API_BASE ? (
              <button
                type="button"
                onClick={() => requestMissingTheme(slugFallback.requested)}
                className="inline-flex min-h-9 items-center whitespace-nowrap rounded-md border border-accent px-3 py-1 text-xs font-medium text-accent-strong hover:bg-accent/10 sm:text-sm"
              >
                このテーマを依頼
              </button>
            ) : (
              <a
                href={`https://github.com/taichiiiiiiii/automatic-paper-search/issues/new?labels=theme-request&title=${encodeURIComponent(`[theme request] ${slugFallback.requested}`)}`}
                target="_blank"
                rel="noopener"
                className="whitespace-nowrap text-accent-strong underline"
              >
                ✨ Issue でリクエスト
              </a>
            ))}
          <button
            type="button"
            aria-label="閉じる"
            onClick={() => setDismissedFallback(true)}
            className="inline-flex h-9 w-9 shrink-0 items-center justify-center text-ink-subtle"
          >
            ✕
          </button>
        </div>
      )}

      <header className="mb-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <nav
            aria-label="パンくずリスト"
            className="flex flex-wrap items-center gap-2 text-sm text-ink-subtle"
          >
            <a href="/">PaperPilot</a>
            <span aria-hidden="true">/</span>
            <span>テーマ別の系譜</span>
          </nav>
          {/* R2 UX P2-10: the request form used to hide behind a small
              "ⓘ について / ✨ 新規テーマ" toggle; it stays a visible action
              but is secondary to reading the lineage. */}
          <button
            type="button"
            aria-expanded={aboutOpen}
            aria-controls="hero-details"
            ref={aboutToggleRef}
            onClick={toggleAbout}
            className="inline-flex min-h-9 items-center rounded-md border border-accent px-3 py-1 text-xs font-medium text-accent-strong hover:bg-accent/10 sm:text-sm"
          >
            {/* #1204: until the Worker says it accepts requests, the label
                invites nobody. The hidden copy of the longest label keeps the
                button's size the same in every state (no layout shift). */}
            <span className="grid">
              <span aria-hidden="true" className="invisible col-start-1 row-start-1">
                {REQUEST_INFO_LABEL}
              </span>
              <span className="col-start-1 row-start-1">
                {aboutOpen ? "✕ 閉じる" : accepting ? "＋ 新しいテーマを依頼" : REQUEST_INFO_LABEL}
              </span>
            </span>
          </button>
        </div>
        <h1 className="mt-2 font-serif text-2xl font-bold text-ink" data-theme-title>
          {themeName} <span className="text-lg font-semibold text-ink-muted">の系譜</span>
          <span className="sr-only">（時系列の家系図）</span>
        </h1>
        {entry?.publication_tier && (
          <div className="mt-2">
            <PublicationNotice
              tier={entry.publication_tier}
              strongRelationCount={countStrongRelations(
                artifact.edges,
                entry.publication_tier === "audited",
              )}
            />
          </div>
        )}
        <FreshNote fresh={fresh} />
        <p className="mt-2 text-sm text-ink-muted" data-theme-stats>
          {stats.join("・")}
          <span
            className="ml-2 text-ink-subtle"
            data-data-date={dataDate ?? ""}
            title="この系譜を生成した日（引用数などはこの日の値）"
          >
            （データの日付 {dataDate ?? "不明"}
            {keywordText ? `・検索キーワード: ${keywordText}` : ""}）
          </span>
        </p>
        <p className="mt-1 text-xs text-ink-subtle" data-node-selection>
          論文は、テーマの代表的な論文から引用をたどって集め、テーマから外れるものは除いています。
          <a href="/how-it-works/" className="ml-1 text-accent-strong underline">
            仕組み
          </a>
        </p>
        {aboutOpen && (
          <section
            id="hero-details"
            ref={aboutPanelRef}
            aria-label={accepting ? "新しいテーマの依頼" : REQUEST_INFO_LABEL}
            tabIndex={-1}
            className="mt-3 rounded-md border border-rule bg-surface p-4"
          >
            {accepting && (
              <>
                <p className="text-sm text-ink-muted">
                  系譜データは、構造・識別子・関係根拠を検査する自動検査に合格したものだけ公開します。
                </p>
                <p className="mt-1 text-sm text-ink-subtle">
                  人が内容を確認した系譜は「監査済み」、まだ確認していない系譜は「未監査（自動生成）」と表示します。依頼したテーマは、自動検査に合格するとまず未監査として公開されます。
                </p>
              </>
            )}
            <ThemeRequestGate
              api={api}
              key={requestPrefill ?? ""}
              initialTheme={requestPrefill ?? undefined}
            />
          </section>
        )}
      </header>

      <h2 className="text-xs font-semibold text-ink-subtle" id="theme-gallery-heading">
        テーマを切り替える（全 {manifest.length} 件）
        {manifest.length > 1 && (
          <span className="ml-2 font-normal sm:hidden">横にスクロールできます →</span>
        )}
      </h2>
      <ThemeGallery manifest={manifest} qualityRollup={qualityRollup} currentSlug={currentSlug} />

      {artifact.nodes.length === 0 ? (
        <p className="mt-8 text-sm text-ink-muted">
          このテーマにはノードがありません（検索結果が空だった可能性あり）。
        </p>
      ) : (
        // key={currentSlug}: remount (not update) when the theme changes so
        // LineageTree's filter/export/onboarding/minimap state always
        // starts fresh for the newly-selected theme instead of carrying
        // over the previous theme's search query / year range / etc.
        <RelationAuditProvider value={entry?.publication_tier === "audited"}>
          <LineageFamilies key={currentSlug} artifact={artifact}>
            {(shown, familyKey, notices) => (
              <LineageTree
                key={`${currentSlug}:${familyKey}`}
                artifact={shown}
                slug={currentSlug}
                themeName={themeName}
                codeLinks={shownExtras?.codeLinks ?? null}
                notices={notices}
              />
            )}
          </LineageFamilies>
        </RelationAuditProvider>
      )}

      {/* Secondary material folds into disclosures under the graph. */}
      <div className="mt-8 space-y-3" data-theme-extras>
        <ThemeNewPapersSection
          slug={currentSlug}
          data={shownExtras?.newPapers ?? null}
          nodes={artifact.nodes}
        />
        <ThemeCodeLinksSection links={shownExtras?.codeLinks ?? null} nodes={artifact.nodes} />
      </div>

      <footer className="mt-10 text-xs text-ink-subtle">
        自動検査に合格した系譜のみ公開します（人が確認したものは「監査済み」、未確認のものは「未監査（自動生成）」）
      </footer>
    </div>
  );
}
