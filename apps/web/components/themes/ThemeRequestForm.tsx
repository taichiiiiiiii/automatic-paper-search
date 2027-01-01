"use client";

/**
 * Theme-request form + generation-progress panel. Port of
 * docs/assets/theme.js's submitTheme() / bindThemeRequest() /
 * startProgress() / pollForCompletion() / showProgressFailure(), split
 * so the pure decision logic (lib/themes-request.ts's
 * `interpretThemesPostResponse`, `failureFromRun`, `safeRunUrl`, ...)
 * is unit-tested directly and this component only wires it to the DOM.
 *
 * Safety behaviours preserved from the original (docs/migration/
 * safety-contracts.md):
 *   - SCR-33: the follow-up link for an "exists" response is built from
 *     the SERVER's slug, never the raw free-text input.
 *   - SCR-34: 403/413/415/502/503 map to localised Japanese text that
 *     never leaks the Worker's raw English message; §4.2-7's "paused"
 *     gets the design doc's fixed copy. "invalid"/"rate_limited" map
 *     the Worker's English text to fixed Japanese copy (an
 *     already-Japanese message is kept; React escapes it -- no
 *     innerHTML sink exists in this port).
 *   - SCR-35: a `queued` response without a usable slug/request_id
 *     never starts (fake) progress.
 *   - SCR-37/38: status polling only ever happens with a validated
 *     request_id, and only a completed failure/cancelled/timed_out run
 *     is ever shown as a failure.
 *   - SCR-39/40: redirect-on-ready re-checks the quality gate (never
 *     redirects into a page that will render nothing for an
 *     audit-failed theme) and the whole loop gives up after 15 minutes.
 *   - #1108: a request the Worker follows in its own record can also be
 *     rebuilding, stopped, covered by a published theme, or not public.
 *     Without such a record the page behaves exactly as before.
 *   - #1163: when the Worker says the theme can already be read from it, the
 *     same check as the page's own is done first; only then does the wait end
 *     as if the theme were on the site. Anything else: the wait goes on.
 *   - SCR-41/42 (run-link href): `safeRunUrl` gates the only external
 *     href this component ever renders from server-controlled data.
 */
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { API_BASE } from "../../lib/config";
import {
  fetchThemeRunStatus,
  fetchThemesManifest,
  pollThemeQualityOutcome,
} from "../../lib/data-themes";
import { PRIVACY_PATH, PRIVATE_REPORT_URL } from "../../lib/site-links";
import { loadFreshTheme } from "../../lib/themes-fresh";
import {
  FRESH_MAX_TRIES,
  failureFromRun,
  interpretThemesPostResponse,
  isOwnRecord,
  issueUrlFor,
  NOT_PUBLIC_MESSAGE,
  POLL_FAILURE_THRESHOLD,
  POLL_INTERVAL_MS,
  POLL_TIMEOUT_FAILURE,
  POLL_TIMEOUT_MS,
  PROGRESS_CHECK_NOTE,
  PROGRESS_ETA_TEXT,
  PROGRESS_SLOW_AFTER_MS,
  PROGRESS_SLOW_TEXT,
  PROGRESS_STEP_LABELS,
  PROGRESS_STEPS,
  type ProgressStep,
  progressPercentAt,
  QUALITY_FAILED_FAILURE,
  type RequestEnd,
  requestEndFromRun,
  SAME_THEME_MESSAGE,
  STATUS_CHECK_INTERVAL_POLLS,
  safeRunUrl,
  stepForStage,
  THEME_QUEUED_MESSAGE,
  THEME_REQUEST_HINT,
  THEME_REQUEST_PUBLIC_NOTICE,
  themeInputProblem,
  type WaitNotice,
  waitNoticeFromRun,
} from "../../lib/themes-request";
import { THEME_INPUT_PATTERN } from "../../lib/themes-slug";

interface ProgressFailure {
  title: string;
  message: string;
  runUrl?: string;
}

interface ProgressState {
  slug: string;
  themeLabel: string;
  requestId: string | null;
  step: ProgressStep;
  /** When the current step was entered (the bar moves with the time in it). */
  stepSince: number;
  startedAt: number;
  networkWarning: boolean;
  failure: ProgressFailure | null;
  /** #1108: said while the wait goes on (rebuilding, stopped). */
  notice: WaitNotice | null;
  /** #1108: ended, but not as a failure to retry. */
  end: RequestEnd | null;
}

/** The neutral way to the maintainer; it gives no reason. */
function ContactLink() {
  return (
    <a href={PRIVATE_REPORT_URL} target="_blank" rel="noopener" className="underline">
      運営者への問い合わせ →
    </a>
  );
}

type FormStatus =
  | { kind: "idle" }
  | { kind: "pending" }
  | { kind: "ok"; node: React.ReactNode }
  | { kind: "err"; node: React.ReactNode };

/** `props.onReady` is called once a submitted theme's quality row turns
 * eligible -- the caller (ThemesClient) performs the actual navigation
 * (a full `location.href` assignment, matching the original's
 * reload-on-ready behaviour, so every bit of page state re-derives
 * from the new `?theme=`). */
export function ThemeRequestForm({
  onReady,
  initialTheme = "",
  freshOn = false,
}: {
  onReady: (slug: string) => void;
  /** Pre-fills the input (#521 U17); validated only on submit, never sent by itself. */
  initialTheme?: string;
  /** #1163: the Worker may say that the theme can be read from it, so ask for
   * the status every round in the publish step. Otherwise every second one. */
  freshOn?: boolean;
}) {
  const [rawInput, setRawInput] = useState(initialTheme);
  const [status, setStatus] = useState<FormStatus>({ kind: "idle" });
  const [progress, setProgress] = useState<ProgressState | null>(null);
  // M4 fix: a single shared "cancelled" boolean let a brand-new run's
  // startProgress() (which reset it to false) silently un-cancel a
  // STALE run's still-in-flight poll loop/timers -- cancel A, start B,
  // and A's loop would resume (shared ref) and could fire onReady/
  // onFailure for the wrong slug. Each run now gets its own
  // incrementing token; every callback a run's closures touch checks
  // `runTokenRef.current === token` before acting, so only the
  // current run (never a cancelled/superseded/unmounted one) can
  // mutate state.
  const runTokenRef = useRef(0);
  const timeoutIdsRef = useRef<Array<ReturnType<typeof setTimeout>>>([]);
  const [, setElapsedTick] = useState(0);

  const clearScheduledTimeouts = useCallback(() => {
    for (const id of timeoutIdsRef.current) clearTimeout(id);
    timeoutIdsRef.current = [];
  }, []);

  // Invalidate whatever run is currently in flight (if any) -- used by
  // cancel, retry, and unmount alike so none of them can leave a timer
  // or poll loop from a previous run alive in the background.
  const invalidateCurrentRun = useCallback(() => {
    runTokenRef.current += 1;
    clearScheduledTimeouts();
  }, [clearScheduledTimeouts]);

  // No-unmount-cancel fix: ThemeRequestForm is only mounted while the
  // "about / new theme" panel is open (ThemesClient.tsx), so closing
  // it unmounts this component -- without this, a run's setTimeout
  // chain and poll loop kept running and calling setState after
  // unmount.
  useEffect(() => {
    return () => {
      invalidateCurrentRun();
    };
  }, [invalidateCurrentRun]);

  // 1s elapsed-time ticker, running only while a progress panel is open.
  useEffect(() => {
    if (!progress || progress.failure || progress.end) return;
    const id = setInterval(() => setElapsedTick((n) => n + 1), 1_000);
    return () => clearInterval(id);
  }, [progress]);

  const setFailure = useCallback((token: number, failure: ProgressFailure) => {
    if (runTokenRef.current !== token) return;
    setProgress((prev) => (prev ? { ...prev, failure } : prev));
  }, []);

  const advanceStep = useCallback((token: number, step: ProgressStep) => {
    if (runTokenRef.current !== token) return;
    setProgress((prev) =>
      prev && !prev.failure && prev.step !== step ? { ...prev, step, stepSince: Date.now() } : prev,
    );
  }, []);

  const advanceStepForward = useCallback((token: number, step: ProgressStep) => {
    if (runTokenRef.current !== token) return;
    setProgress((prev) =>
      prev &&
      !prev.failure &&
      PROGRESS_STEPS.indexOf(step) > PROGRESS_STEPS.indexOf(prev.step) &&
      prev.step !== "ready"
        ? { ...prev, step, stepSince: Date.now() }
        : prev,
    );
  }, []);

  const setNotice = useCallback((token: number, notice: WaitNotice | null) => {
    if (runTokenRef.current !== token) return;
    setProgress((prev) =>
      prev && prev.notice?.message !== notice?.message ? { ...prev, notice } : prev,
    );
  }, []);

  const setEnd = useCallback((token: number, end: RequestEnd) => {
    if (runTokenRef.current !== token) return;
    setProgress((prev) => (prev ? { ...prev, end } : prev));
  }, []);

  const pollForCompletion = useCallback(
    async (token: number, slug: string, requestId: string) => {
      const startedAt = Date.now();
      let consecutiveFailures = 0;
      let pollIter = 0;
      let ownRecord = false;
      let rebuilding = false;
      let stopped = false;
      let freshTries = 0;
      let publishing = false;
      const openTheme = async () => {
        advanceStep(token, "ready");
        await new Promise((resolve) => setTimeout(resolve, 800));
        if (runTokenRef.current === token) onReady(slug);
      };
      while (runTokenRef.current === token) {
        if (Date.now() - startedAt > POLL_TIMEOUT_MS) {
          // Stopped: the panel already says what happens next, not "retry".
          if (stopped) return;
          setFailure(token, { ...POLL_TIMEOUT_FAILURE });
          return;
        }
        // The site lists the theme: its page then asks the site only (#1163).
        let listed = false;
        try {
          const manifestResult = await fetchThemesManifest({ cache: "no-store" });
          if (runTokenRef.current !== token) return;
          if (manifestResult.status === "ok") {
            consecutiveFailures = 0;
            if (manifestResult.data.some((e) => e.slug === slug)) {
              listed = true;
              const outcome = await pollThemeQualityOutcome(slug);
              if (runTokenRef.current !== token) return;
              if (outcome === "ready") {
                await openTheme();
                return;
              }
              if (outcome === "failed") {
                setFailure(token, { ...QUALITY_FAILED_FAILURE });
                return;
              }
              // "pending" -- quality row not published yet; keep polling.
            }
          } else {
            consecutiveFailures++;
          }
        } catch {
          consecutiveFailures++;
        }
        if (runTokenRef.current !== token) return;
        setProgress((prev) =>
          prev ? { ...prev, networkWarning: consecutiveFailures >= POLL_FAILURE_THRESHOLD } : prev,
        );
        pollIter++;
        const everyRound = freshOn && publishing && freshTries < FRESH_MAX_TRIES;
        if (everyRound || pollIter % STATUS_CHECK_INTERVAL_POLLS === 0) {
          const answer = await fetchThemeRunStatus(API_BASE, requestId);
          if (runTokenRef.current !== token) return;
          const own = isOwnRecord(answer);
          ownRecord ||= own;
          const run = own || !ownRecord ? answer : null;
          if (own) {
            const end = requestEndFromRun(run);
            if (end) {
              setEnd(token, end);
              return;
            }
            const notice = waitNoticeFromRun(run);
            stopped = notice?.stopped === true;
            setNotice(token, notice);
            if (run?.notice === "rebuilding" && !rebuilding) {
              // The one step back: the lineage is made again from the start.
              rebuilding = true;
              advanceStep(token, "generate");
            }
          }
          // #457: the real stage of the run drives the bar (never backwards).
          const real = stepForStage(run?.stage);
          if (real !== null) publishing = real === "publish";
          if (real !== null) advanceStepForward(token, real);
          const fail = failureFromRun(run);
          if (fail) {
            setFailure(token, { title: fail.title, message: fail.message, runUrl: fail.runUrl });
            return;
          }
          if (run?.fresh === true && !listed && freshTries < FRESH_MAX_TRIES) {
            freshTries++;
            const shown = await loadFreshTheme(API_BASE, slug);
            if (runTokenRef.current !== token) return;
            if (shown) {
              await openTheme();
              return;
            }
          }
        }
        await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
      }
    },
    [advanceStep, advanceStepForward, freshOn, onReady, setEnd, setFailure, setNotice],
  );

  const startProgress = useCallback(
    (slug: string, themeLabel: string, requestId: string) => {
      invalidateCurrentRun();
      const token = runTokenRef.current;
      setStatus({ kind: "idle" });
      setProgress({
        slug,
        themeLabel,
        requestId,
        step: "dispatch",
        stepSince: Date.now(),
        startedAt: Date.now(),
        networkWarning: false,
        failure: null,
        notice: null,
        end: null,
      });
      timeoutIdsRef.current = [
        // The first status answer (about 10 s) moves the bar to the real stage;
        // until then only the accepted -> waiting step is shown.
        setTimeout(() => advanceStep(token, "queue"), 5_000),
      ];
      void pollForCompletion(token, slug, requestId);
    },
    [advanceStep, invalidateCurrentRun, pollForCompletion],
  );

  const cancelProgress = useCallback(() => {
    invalidateCurrentRun();
    setProgress(null);
  }, [invalidateCurrentRun]);

  const retryWithSlug = useCallback(
    (slug: string) => {
      invalidateCurrentRun();
      setProgress(null);
      setRawInput(slug.replace(/-/g, " ").replace(/\b[a-z]/g, (c) => c.toUpperCase()));
    },
    [invalidateCurrentRun],
  );

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    // M5 fix: a double-click (or double Enter) before the first
    // submit's fetch resolves used to fire two POSTs -- re-entrancy
    // guard, mirrored by disabling the input/button below while pending.
    if (status.kind === "pending") return;
    const raw = rawInput.trim();
    const problem = themeInputProblem(raw, THEME_INPUT_PATTERN);
    if (problem) {
      setStatus({ kind: "err", node: `⚠️ ${problem}` });
      return;
    }
    if (!API_BASE) {
      window.open(issueUrlFor(raw), "_blank", "noopener");
      setStatus({
        kind: "ok",
        node: "📝 GitHub Issue 作成画面を新規タブで開きました。送信してください。",
      });
      return;
    }
    setStatus({ kind: "pending" });
    // LOW fix: everything from here on used to have no catch-all, so
    // any unexpected exception (a future edit to interpretThemesPostResponse,
    // a thrown getter, etc.) left the form stuck on "送信中…" forever
    // with no way for the user to recover short of a reload. The two
    // inner try/catches below already turn the EXPECTED failure modes
    // (network error, non-JSON body) into a specific message and
    // `return`; this outer one is the backstop for everything else.
    try {
      let resp: Response;
      try {
        resp = await fetch(`${API_BASE}/api/themes`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ theme: raw }),
          credentials: "omit",
        });
      } catch (err) {
        setStatus({
          kind: "err",
          node: (
            <>
              ❌ サーバに届きませんでした。{" "}
              <a href={issueUrlFor(raw)} target="_blank" rel="noopener">
                GitHub Issue で送信 →
              </a>
            </>
          ),
        });
        console.error("[theme-request] fetch failed:", err);
        return;
      }
      let body: unknown;
      try {
        body = await resp.json();
      } catch {
        setStatus({ kind: "err", node: `❌ サーバから不正な応答 (HTTP ${resp.status})` });
        return;
      }
      const outcome = interpretThemesPostResponse(resp.status, body);
      switch (outcome.kind) {
        case "exists":
          setStatus({
            kind: "ok",
            node: outcome.slug ? (
              <>
                ✅ そのテーマは既に生成済です。{" "}
                <Link href={{ pathname: "/themes/", query: { theme: outcome.slug } }}>
                  表示する →
                </Link>
              </>
            ) : (
              "✅ そのテーマは既に生成済です。テーマ一覧から確認してください。"
            ),
          });
          return;
        case "queued":
          startProgress(outcome.slug, raw, outcome.requestId);
          setRawInput("");
          return;
        case "queued_unusable":
          setStatus({
            kind: "ok",
            node: THEME_QUEUED_MESSAGE,
          });
          setRawInput("");
          return;
        case "dry_run":
          // §4.5: preview-only, the workflow was never actually
          // dispatched -- there is nothing to poll for, so this never
          // starts the progress panel (it would hang until the
          // 12-minute timeout since themes-manifest.json will never
          // gain the slug).
          setStatus({
            kind: "ok",
            node: "✅ (プレビュー環境) dry-run 送信に成功しました。実際の生成は行われません。",
          });
          return;
        case "rate_limited":
          setStatus({ kind: "err", node: `⏳ ${outcome.message}` });
          return;
        case "invalid":
          setStatus({
            kind: "err",
            node:
              outcome.message === NOT_PUBLIC_MESSAGE ? (
                <>
                  {outcome.message} <ContactLink />
                </>
              ) : (
                `❌ ${outcome.message}`
              ),
          });
          return;
        case "paused": {
          setStatus({
            kind: "err",
            node: (
              <>
                ❌ {outcome.message}{" "}
                <a href={issueUrlFor(raw)} target="_blank" rel="noopener">
                  GitHub Issue で送信 →
                </a>
              </>
            ),
          });
          return;
        }
        case "error": {
          setStatus({
            kind: "err",
            node: outcome.showIssueLink ? (
              <>
                ❌ {outcome.message}{" "}
                <a href={issueUrlFor(raw)} target="_blank" rel="noopener">
                  GitHub Issue で送信 →
                </a>
              </>
            ) : (
              `❌ ${outcome.message}`
            ),
          });
          return;
        }
      }
    } catch (err) {
      setStatus({
        kind: "err",
        node: "❌ 予期しないエラーが発生しました。もう一度お試しください。",
      });
      console.error("[theme-request] unexpected error:", err);
    }
  }

  if (progress?.end) {
    const { end } = progress;
    return (
      <div className="theme-progress mt-4 rounded-md border border-rule bg-surface p-4">
        <strong className="text-sm text-ink">「{progress.themeLabel}」の依頼は終わりました</strong>
        <div role="alert" className="mt-2 text-sm text-ink-muted">
          {end.kind === "same_theme" ? (
            <p>
              {SAME_THEME_MESSAGE}{" "}
              {end.slug ? (
                <Link
                  href={{ pathname: "/themes/", query: { theme: end.slug } }}
                  className="underline"
                >
                  表示する →
                </Link>
              ) : (
                "テーマ一覧から確認してください。"
              )}
            </p>
          ) : (
            <p>
              {NOT_PUBLIC_MESSAGE} <ContactLink />
            </p>
          )}
        </div>
        <button
          type="button"
          onClick={cancelProgress}
          className="mt-3 rounded-md border border-rule px-3 py-1 text-xs hover:bg-surface-2"
        >
          閉じて既存テーマを見る
        </button>
      </div>
    );
  }

  if (progress) {
    const stopped = progress.notice?.stopped === true;
    const elapsedMs = Date.now() - progress.startedAt;
    const minutes = Math.floor(elapsedMs / 60_000);
    const seconds = Math.floor((elapsedMs % 60_000) / 1_000);
    const safeUrl = safeRunUrl(progress.failure?.runUrl);
    return (
      // a11y (#665): the container is not a live region, so the 1-second
      // elapsed timer is never read out; only the title/step status below
      // and the one-time "slower than usual" note are announced (politely),
      // and a failure uses role="alert".
      <div className="theme-progress mt-4 rounded-md border border-rule bg-surface p-4">
        <div className="flex items-center gap-2">
          <strong className="text-sm text-ink">
            {progress.failure
              ? progress.failure.title
              : stopped
                ? `「${progress.themeLabel}」の処理が止まっています`
                : `「${progress.themeLabel}」を生成中…${progress.networkWarning ? "（状況の確認を再試行中）" : ""}`}
          </strong>
          {!progress.failure && !stopped && (
            <span className="text-xs text-ink-subtle">
              <span aria-hidden="true" data-testid="progress-elapsed">
                経過 {minutes}:{String(seconds).padStart(2, "0")}
                {!progress.notice && "・"}
              </span>
              {/* #1108: the estimate is for one build; a notice says how much longer. */}
              {!progress.notice && PROGRESS_ETA_TEXT}
            </span>
          )}
        </div>
        {!progress.failure && (
          <>
            {/* Always in the page, so that its text is announced when it comes (#1108). */}
            <p
              role="status"
              className={progress.notice ? "mt-2 text-sm text-ink-muted" : "sr-only"}
              data-testid="progress-notice"
            >
              {progress.notice?.message}
            </p>
            {!stopped && (
              <progress
                className="mt-2 h-2 w-full"
                value={progressPercentAt(progress.step, Date.now() - progress.stepSince)}
                max={100}
                aria-label="生成の進捗"
              />
            )}
            <p role="status" className="sr-only" data-testid="progress-step-status">
              {`現在の工程: ${PROGRESS_STEP_LABELS[progress.step]}${progress.networkWarning ? "（状況の確認を再試行中）" : ""}`}
            </p>
            {elapsedMs >= PROGRESS_SLOW_AFTER_MS && !progress.notice && (
              <p role="status" className="mt-2 text-xs text-ink-muted" data-testid="progress-slow">
                {PROGRESS_SLOW_TEXT}
              </p>
            )}
            {!stopped && (
              <>
                <ul className="mt-3 flex flex-col gap-1 text-sm">
                  {PROGRESS_STEPS.map((step) => {
                    const idx = PROGRESS_STEPS.indexOf(step);
                    const curIdx = PROGRESS_STEPS.indexOf(progress.step);
                    return (
                      <li
                        key={step}
                        data-step={step}
                        className={
                          idx < curIdx
                            ? "text-ink-subtle"
                            : idx === curIdx
                              ? "font-medium text-ink"
                              : "text-ink-subtle/60"
                        }
                      >
                        {PROGRESS_STEP_LABELS[step]}
                      </li>
                    );
                  })}
                </ul>
                <p className="mt-2 text-xs text-ink-subtle">{PROGRESS_CHECK_NOTE}</p>
              </>
            )}
            <button
              type="button"
              onClick={cancelProgress}
              className="mt-3 text-xs text-ink-muted underline hover:text-accent"
            >
              {stopped ? "閉じて既存テーマを見る" : "キャンセルして既存テーマを見る"}
            </button>
          </>
        )}
        {progress.failure && (
          <div role="alert" className="mt-2 flex flex-col gap-2 text-sm">
            <p className="text-ink-muted">
              {progress.failure.message}
              {safeUrl && (
                <>
                  {" "}
                  <a href={safeUrl} target="_blank" rel="noopener noreferrer">
                    処理ログを開く →
                  </a>
                </>
              )}
            </p>
            <div className="flex gap-3">
              <button
                type="button"
                onClick={() => retryWithSlug(progress.slug)}
                className="rounded-md border border-rule px-3 py-1 text-xs hover:bg-surface-2"
              >
                再試行
              </button>
              <button
                type="button"
                onClick={cancelProgress}
                className="rounded-md border border-rule px-3 py-1 text-xs hover:bg-surface-2"
              >
                閉じて既存テーマを見る
              </button>
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <form
      className="mt-4 flex flex-col gap-2"
      autoComplete="off"
      noValidate
      onSubmit={handleSubmit}
    >
      <label className="text-sm font-medium text-ink" htmlFor="theme-request-input">
        <span aria-hidden="true">✨</span> テーマを依頼する:
      </label>
      <div className="flex flex-wrap gap-2">
        <input
          id="theme-request-input"
          className="min-w-0 flex-1 rounded-md border border-rule px-3 py-2 text-sm"
          type="text"
          name="theme"
          minLength={2}
          maxLength={80}
          pattern="[A-Za-z0-9 _\-]+"
          lang="en"
          placeholder="例: Vision Transformer / Speculative Decoding / Mamba"
          aria-describedby="theme-request-hint theme-request-public-notice"
          aria-invalid={status.kind === "err" ? true : undefined}
          autoComplete="off"
          value={rawInput}
          disabled={status.kind === "pending"}
          onChange={(e) => {
            setRawInput(e.target.value);
            setStatus({ kind: "idle" });
            // Custom (not the browser's generic) validity message, so any
            // native bubble also says "use English" (R2 UX P2-10).
            const problem = e.target.value.trim()
              ? themeInputProblem(e.target.value, THEME_INPUT_PATTERN)
              : null;
            e.target.setCustomValidity(problem ?? "");
          }}
        />
        <button
          type="submit"
          disabled={status.kind === "pending"}
          className="rounded-md bg-ink px-4 py-2 text-sm font-medium text-paper hover:bg-ink-muted disabled:cursor-not-allowed disabled:opacity-60"
        >
          依頼する
        </button>
      </div>
      <span id="theme-request-hint" className="text-xs text-ink-subtle">
        {THEME_REQUEST_HINT}
      </span>
      <span id="theme-request-public-notice" className="text-xs text-ink-subtle">
        {THEME_REQUEST_PUBLIC_NOTICE}{" "}
        {/* Plain <a>, not next/link: a Link here schedules a prefetch timer on
            every re-render, which the M4 "no stale timer" contract forbids. */}
        {/* #521: underlined -- red-on-grey alone fails link-in-text-block. */}
        <a href={PRIVACY_PATH} className="underline">
          プライバシー
        </a>
      </span>
      {status.kind === "pending" && (
        <p role="status" className="text-sm text-ink-subtle">
          ⏳ 送信中…
        </p>
      )}
      {status.kind === "ok" && (
        <p role="status" data-kind="ok" className="text-sm text-ink-muted">
          {status.node}
        </p>
      )}
      {status.kind === "err" && (
        <p role="status" data-kind="err" className="text-sm text-accent-strong">
          {status.node}
        </p>
      )}
    </form>
  );
}
