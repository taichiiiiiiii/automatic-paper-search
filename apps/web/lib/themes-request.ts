/**
 * Ported pure logic from docs/assets/theme.js's theme-request /
 * generation-progress flow (SCR-32 through SCR-40, API-14/18/19). Every
 * function here is network-free and DOM-free so it can be unit tested
 * directly — see test/themes/request-progress.test.ts and
 * test/themes/submit-contract.test.ts (ports of
 * paperpilot/tests/viewer/test_theme_request_progress.mjs and
 * test_theme_submit_contract.mjs).
 *
 * The DOM-facing counterparts (submitTheme, showProgressFailure,
 * pollForCompletion, bindThemeRequest) live in
 * components/themes/ThemeRequestForm.tsx and
 * components/themes/ThemeProgress.tsx, built on top of these helpers.
 */
import { SLUG_RE } from "./themes-slug";

// ---- Request-id polling -------------------------------------------------

/** Step list mirrored from the HTML data-step values in the original
 * docs/themes/index.html — kept as a plain ordered array so
 * `progressPercentFor` stays a pure index lookup. */
export const PROGRESS_STEPS = [
  "dispatch",
  "queue",
  "generate",
  "commit",
  "publish",
  "ready",
] as const;
export type ProgressStep = (typeof PROGRESS_STEPS)[number];

/** Single source of truth for the progress panel's step labels, keyed
 * by `PROGRESS_STEPS` order. PR #229 (on the original docs/assets/
 * theme.js) once let the step list drift from its only other copy (an
 * HTML attribute list) for ~5 days unnoticed; keeping the labels here
 * instead of inline JSX literals removes that second copy entirely —
 * the step list has exactly one definition. */
// R2 UX P2-10: user terms only -- no internal stack names (Actions,
// develop, commit, Groq/LLM). The `commit` key is kept for step-order
// stability; it now covers the automatic checks + publication.
export const PROGRESS_STEP_LABELS: Record<ProgressStep, string> = {
  dispatch: "📨 受付",
  queue: "⏳ 処理の順番待ち",
  generate: "🔍 論文収集と関係の判定",
  commit: "🧪 自動検査",
  publish: "🚀 公開の準備",
  ready: "✅ 公開（未監査）→ 自動で表示します",
};

/** Words that must never appear in user-facing progress/failure copy
 * (internal stack names; the Python pipeline no longer exists). */
export const INTERNAL_TERMS_RE =
  /develop|commit|promote|\bPUB\b|Groq|GitHub Actions|Actions|build_theme_lineage|\.py\b|workflow|ワークフロー/i;

// 5 s feels responsive while staying well under the GH API rate limit
// even with several concurrent users.
export const POLL_INTERVAL_MS = 5_000;
// 50 min hard cap, matching the copy ("最大 50 分ほど") and the
// generation job's own timeout (40 min) plus promote/release; a run that times out earlier is caught
// by the periodic status check (failureFromRun "timed_out") first.
export const POLL_TIMEOUT_MINUTES = 50;
export const POLL_TIMEOUT_MS = POLL_TIMEOUT_MINUTES * 60 * 1_000;

/** Copy shared by the request form (hint, success, timeout). */
export const THEME_REQUEST_HINT =
  "英語で 2〜80 文字（英数字・スペース・ハイフン「-」・アンダースコア「_」）。手法名・モデル名など具体的な語が向いています（例: Mamba）。広い語（例: State Space Models）は別分野の論文が混ざることがあります。完了までは多くの場合 10〜15 分です（公開済みの分野はすぐ表示し、ここで生成するのはまだ公開されていない分野だけです。取得先が混み合うと最大 40 分ほどかかることがあります）。";
/** Shown next to the request form (R2-27, design 51 D2): the theme text is
 * passed to the generation job of a public repository and the result is
 * committed there, so anyone can read it. */
export const THEME_REQUEST_PUBLIC_NOTICE =
  "入力したテーマ名は公開されます（GitHub の公開リポジトリに残ります）。個人名などの個人情報は入力しないでください。";
export const THEME_INPUT_INVALID_MESSAGE =
  "テーマ名は英語で、2〜80 文字の英数字・スペース・ハイフン「-」・アンダースコア「_」で、英字か数字から始めて入力してください（例: Vision Transformer）。";
export const THEME_INPUT_JAPANESE_MESSAGE =
  "テーマ名は英語で入力してください（例: 「視覚トランスフォーマー」ではなく Vision Transformer）。";
export const THEME_QUEUED_MESSAGE =
  "🚀 受け付けました。多くの場合 10〜15 分で「未監査（自動生成）」として公開され、進み具合をこの画面に表示します。論文が少ない分野は、公開後に拡張版へ自動で入れ替わります。";
/** Elapsed-time hint next to the progress bar (measured, #665, #1108). The
 * Worker answers "exists" for an already-published slug, so every generation
 * the form starts is a field that is not public yet. Request to live, new
 * fields only: 10:57 and 11:30 on GitHub (runs 47628731415 and 48398184430),
 * 11:47, 13:07 and 14:49 on Cloudflare (2026-12-31, the operator's hold taken
 * out). The visitor is not told which route runs, so one range covers both. */
export const PROGRESS_ETA_TEXT = "目安: 多くの場合 10〜15 分（初めての分野の場合）";
/** After this much elapsed time the panel says, once, that the run is slower
 * than usual: one minute past the estimate above, so a run inside it never
 * reads as slow (the slowest measured one took 14:49). */
export const PROGRESS_SLOW_AFTER_MS = 16 * 60_000;
export const PROGRESS_SLOW_TEXT =
  "通常より時間がかかっています（混み合っている場合は最大 40 分ほど）。";
/** What the 「自動検査」 step really is (#665): the mechanical pre-publication
 * checks; for data-only updates the slower checks run after publication. */
export const PROGRESS_CHECK_NOTE =
  "「自動検査」は公開前の機械的な検査（形式・識別子・関係の根拠・公開の関門）です。データだけの更新では、残りの詳しい検査（型検査・全テスト）は公開後に続けて行います。";
export const POLL_TIMEOUT_FAILURE = {
  title: `生成がタイムアウトしました（${POLL_TIMEOUT_MINUTES} 分経過）`,
  message:
    "論文データの取得先が混み合っているか、一時的な不調の可能性があります。しばらく待ってから再試行するか、公開中のテーマをご覧ください。",
} as const;
export const QUALITY_FAILED_FAILURE = {
  title: "生成されましたが自動検査に合格しませんでした",
  message:
    "系譜は作成されましたが、公開前の自動検査（形式・識別子・関係の根拠・公開の関門）に合格しなかったため公開していません。別のテーマ名で試すか、しばらく時間をおいて再度お試しください。",
} as const;

/** Validation message for a raw theme input, or null when valid. */
export function themeInputProblem(raw: string, pattern: RegExp): string | null {
  const t = raw.trim();
  if (JAPANESE_CHAR_RE.test(t)) return THEME_INPUT_JAPANESE_MESSAGE;
  if (!pattern.test(t)) return THEME_INPUT_INVALID_MESSAGE;
  return null;
}
// 4 failures x 5s ~= 20s of trouble before a soft "retrying" warning.
export const POLL_FAILURE_THRESHOLD = 4;
// 1 status check per 2 manifest polls ~= once every 10s (the Worker caches 15 s).
export const STATUS_CHECK_INTERVAL_POLLS = 2;

/** #1163: how often one wait tries to read the theme from the Worker. After
 * that it waits for the site, as it always did. */
export const FRESH_MAX_TRIES = 3;

export const REQUEST_ID_RE =
  /^theme-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/;

/** Pure step -> percent mapping. Unknown step names fall back to 0 so a
 * typo in a step value can't crash the progress bar. */
export function progressPercentFor(step: string): number {
  const idx = PROGRESS_STEPS.indexOf(step as ProgressStep);
  if (idx < 0) return 0;
  return Math.min(100, (idx / (PROGRESS_STEPS.length - 1)) * 100);
}

/** #457: the stage the status route reports for a running run -> panel step. */
export function stepForStage(stage: unknown): ProgressStep | null {
  switch (stage) {
    case "queued":
      return "queue";
    case "generate":
      return "generate";
    case "check":
      return "commit";
    case "publish":
      return "publish";
    default:
      return null;
  }
}

// Measured durations. The form only starts generations for fields that are not
// published yet (the Worker answers "exists" otherwise), and since 2026-12-31
// those are built on Cloudflare (#1108): about 5 min from the request to the
// publishing commit (generation and its checks; the automatic-check step itself
// is short), then 6-8.5 min until the page is live (pages.yml: checks, build,
// deploy). Knowledge Graph Embedding: 306 s + 496 s. The publish step therefore
// gets the widest range. A request that GitHub takes over moves through the
// same ranges with a longer generate and a shorter publish step. Inside a step
// the bar moves with the time spent in it but never reaches the next step's
// start (it waits for the real stage change instead of pretending).
const STEP_SPAN: Record<ProgressStep, { from: number; to: number; typicalMs: number }> = {
  dispatch: { from: 0, to: 3, typicalMs: 5_000 },
  queue: { from: 3, to: 8, typicalMs: 5_000 },
  generate: { from: 8, to: 42, typicalMs: 4 * 60_000 },
  commit: { from: 42, to: 48, typicalMs: 30_000 },
  publish: { from: 48, to: 98, typicalMs: 5 * 60_000 },
  ready: { from: 100, to: 100, typicalMs: 1 },
};

/** Typical duration of a step in ms (exported for tests). */
export function typicalStepMs(step: string): number | null {
  return STEP_SPAN[step as ProgressStep]?.typicalMs ?? null;
}

/** Percent of the bar for a step entered `msInStep` ago (monotone, < the next step's start). */
export function progressPercentAt(step: string, msInStep: number): number {
  const span = STEP_SPAN[step as ProgressStep];
  if (!span) return 0;
  if (span.from === span.to) return span.from;
  const t = Math.max(0, msInStep) / span.typicalMs;
  const frac = 1 - Math.exp(-t); // saturates: waits for the real stage change
  return Math.min(span.to - 0.5, span.from + (span.to - span.from) * frac);
}

/** Builds the status-poll URL, or `null` when polling must not happen:
 * no API base configured, or `requestId` doesn't match the server's
 * `theme-<uuidv4>` shape (incl. rejecting a line-terminated id). */
export function statusUrlForRequest(
  apiBase: string | null | undefined,
  requestId: string,
): string | null {
  if (typeof apiBase !== "string" || !apiBase || !REQUEST_ID_RE.test(requestId)) {
    return null;
  }
  return `${apiBase.replace(/\/$/, "")}/api/themes/status?request_id=${encodeURIComponent(requestId)}`;
}

export interface GithubActionsRun {
  /** #457: coarse stage of a running run: queued | generate | check | publish. */
  stage?: string | null;
  status?: string;
  conclusion?: string | null;
  html_url?: string;
  /** #1108: present (null = nothing to say) when the Worker answered from the
   * request's own record instead of a run. */
  notice?: string | null;
  /** #1108: the published theme that covers the same subject. */
  theme?: string;
  /** #1163: `true` when the theme can be read from the Worker before the site
   * has it (lib/themes-fresh.ts); absent otherwise. */
  fresh?: boolean;
}

export interface RunFailure {
  title: string;
  message: string;
  runUrl: string;
}

// ---- Notices of a request's own record (#1108, design 57 §19.9.9) --------

export const REBUILDING_MESSAGE =
  "作り直しています。通常より 10 分ほど長くかかります。このままお待ちください。";
export const PUBLISH_STOPPED_MESSAGE =
  "家系図はできましたが、サイトに出す準備で止まっています。運営者が確認します。もう一度依頼する必要はありません。";
/** Stopped before the lineage was finished. */
export const STOPPED_MESSAGE =
  "処理の途中で止まっています。運営者が確認します。もう一度依頼する必要はありません。";
export const SAME_THEME_MESSAGE = "同じ内容のテーマが公開されています。";
/** Also the Worker's own text when it refuses the request (apps/api
 * src/routes/themes.ts THEME_BLOCKED_MESSAGE). No reason is given. */
export const NOT_PUBLIC_MESSAGE = "このテーマは現在公開していません。";

/** What the panel says while it keeps waiting. `stopped`: nothing moves until
 * the maintainer acts, so there is no bar and no estimate. */
export interface WaitNotice {
  message: string;
  stopped: boolean;
}

/** The request ended, and asking again would not help: no retry button. */
export type RequestEnd = { kind: "same_theme"; slug: string | null } | { kind: "not_public" };

/** Whether the answer comes from the request's own record. After one such
 * answer a plain run is only the Worker's fallback, and it must not end the
 * wait: a failed run may stand beside a theme that is already on its way. */
export function isOwnRecord(run: GithubActionsRun | null): boolean {
  return run !== null && run.notice !== undefined;
}

export function waitNoticeFromRun(run: GithubActionsRun | null): WaitNotice | null {
  switch (run?.notice) {
    case "rebuilding":
      return { message: REBUILDING_MESSAGE, stopped: false };
    case "publish_stopped":
      return { message: PUBLISH_STOPPED_MESSAGE, stopped: true };
    case "stopped":
      return { message: STOPPED_MESSAGE, stopped: true };
    default:
      return null;
  }
}

export function requestEndFromRun(run: GithubActionsRun | null): RequestEnd | null {
  if (run?.notice === "not_public") return { kind: "not_public" };
  if (run?.notice !== "same_theme") return null;
  const slug = typeof run.theme === "string" && SLUG_RE.test(run.theme) ? run.theme : null;
  return { kind: "same_theme", slug };
}

/** Translates a GitHub Actions run summary into the failure-UI fields.
 * Returns `null` while the run is still in flight or already
 * succeeded (the manifest poll handles success, not this). */
export function failureFromRun(run: GithubActionsRun | null | undefined): RunFailure | null {
  if (run?.status !== "completed") return null;
  const conclusion = run.conclusion;
  if (conclusion === "success") return null; // shouldn't happen -- manifest poll catches success first
  const url = typeof run.html_url === "string" ? run.html_url : "";
  if (conclusion === "failure") {
    return {
      title: "生成に失敗しました",
      message:
        "系譜の生成処理がエラーで終了しました。論文データの取得先の混雑や一時的な不調の可能性があります。時間をおいて再試行してください。",
      runUrl: url,
    };
  }
  if (conclusion === "cancelled") {
    return {
      title: "生成が中止されました",
      message: "生成処理が途中で中止されました。再試行してください。",
      runUrl: url,
    };
  }
  if (conclusion === "timed_out") {
    return {
      title: "生成がタイムアウトしました",
      message: "生成処理が制限時間内に終わりませんでした。数分待ってから再試行してください。",
      runUrl: url,
    };
  }
  return null;
}

/**
 * Gates the only href showProgressFailure() ever assigns:
 * `run.html_url` is attacker-shaped data in principle (sourced from the
 * Worker's proxy of the GitHub runs API), so this rejects any scheme
 * other than `https:` and any host other than exactly `github.com`
 * before the link reaches the DOM — `javascript:`, `http:`, and
 * lookalike hosts (`evil.test/github.com`, `github.com.evil.test`) all
 * degrade to no link rather than a clickable one.
 */
export function safeRunUrl(url: string | null | undefined): string | null {
  if (typeof url !== "string" || !url) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.hostname !== "github.com") return null;
  return url;
}

// ---- Theme submission ----------------------------------------------------

export const JAPANESE_CHAR_RE = /[぀-ヿ㐀-鿿]/;

/**
 * Maps a Worker failure status to localised UI text, for the cases
 * where the Worker's own message isn't already Japanese (SCR-34).
 * `invalid` and `rate_limited` responses are NOT routed through this
 * map (handled verbatim by the caller) -- those already carry a
 * Worker-authored message meant to be shown as-is.
 *
 * `paused` (§4.2-7 accept-stop switch, apps/api's
 * `src/lib/kv-flags.ts` / `src/routes/themes.ts`) gets the exact
 * Japanese copy the design doc specifies:
 * 「現在受付を一時停止しています」.
 */
export const WORKER_STATUS_MESSAGE_JA: Record<number, string> = {
  403: "このページ以外からの依頼は受け付けていません",
  413: "依頼の形式が正しくありません",
  415: "依頼の形式が正しくありません",
  502: "GitHub への依頼に失敗しました。時間をおいて再度お試しください",
  503: "既存テーマの確認に失敗しました。時間をおいて再度お試しください",
};

/** The §4.2-7 accept-stop switch's message, shown instead of the
 * generic 503 text when the server reports `status: "paused"`. */
export const PAUSED_MESSAGE_JA = "現在受付を一時停止しています";

/** Japanese copy for the Worker's two rate limits (apps/api
 * src/routes/themes.ts): the Worker's English message used to be shown
 * verbatim on this Japanese page. */
export const RATE_LIMITED_IP_MESSAGE_JA =
  "依頼が多すぎます。同じ接続からの依頼は 1 時間に 5 件までです。しばらく待ってから再度お試しください。";
// The numbers mirror apps/api/src/config.ts RATE_LIMIT_GLOBAL_PER_DAY /
// RATE_LIMIT_GLOBAL_PER_HOUR (#522); change both together.
export const RATE_LIMITED_GLOBAL_MESSAGE_JA =
  "本日の生成依頼の上限（サイト全体で 1 日 40 件）に達しました。明日もう一度お試しください。";
export const RATE_LIMITED_GLOBAL_HOUR_MESSAGE_JA =
  "この 1 時間の生成依頼の上限（サイト全体で 10 件）に達しました。1 時間ほどおいてからお試しください。";

export function localizedFailureMessage(status: number, workerMessage: string | null): string {
  if (typeof workerMessage === "string" && JAPANESE_CHAR_RE.test(workerMessage)) {
    return workerMessage;
  }
  return WORKER_STATUS_MESSAGE_JA[status] || workerMessage || `HTTP ${status}`;
}

/** Pre-filled GitHub Issue URL used both in degraded mode (no API_BASE
 * configured) and as the fallback CTA on 502/503/paused Worker
 * failures. Matches `.github/ISSUE_TEMPLATE/theme-request.yml`'s shape
 * so operators can manually dispatch theme-on-demand.yml. */
export function issueUrlFor(theme: string): string {
  const title = encodeURIComponent(`[theme request] ${theme}`);
  const body = encodeURIComponent(`## 希望テーマ\n${theme}\n\n## 理由 / 背景\n(任意)\n`);
  return (
    "https://github.com/taichiiiiiiii/automatic-paper-search/issues/new" +
    `?labels=theme-request&title=${title}&body=${body}`
  );
}

// ---- Theme-generation quality-poll outcome -------------------------------

/** The three outcomes `pollForCompletion()` can observe once a manifest
 * poll finds the slug:
 *   - "ready"   row exists and is eligible: safe to redirect.
 *   - "failed"  row exists but isn't eligible: stop polling, show failure.
 *   - "pending" quality file unreadable / no row yet: keep polling. */
export type QualityPollOutcome = "ready" | "failed" | "pending";

// ---- POST /api/themes response interpretation ----------------------------
//
// submitTheme()'s pure decision logic, split out from its DOM effects
// (SCR-32..40, extended for §4.2-7's "paused" and §4.5's "dry_run"
// statuses added by apps/api — see apps/api/src/lib/response.ts's
// `JsonStatus` and apps/api/src/routes/themes.ts). The component layer
// (ThemeRequestForm.tsx) calls this with the parsed HTTP status + JSON
// body and renders whatever it returns; this function itself never
// touches the DOM or network, so it's covered directly by
// test/themes/submit-contract.test.ts.

export type ThemeSubmitOutcome =
  | { kind: "exists"; slug: string | null }
  | { kind: "queued"; slug: string; requestId: string }
  // Worker accepted the request (ok:true, status:"queued") but didn't
  // return a slug/request_id we can safely poll on -- SCR-35: never
  // fabricate progress for data we can't validate.
  | { kind: "queued_unusable" }
  // §4.5: dry-run mode (preview origin/ref only) -- the workflow was
  // never actually dispatched, so there is nothing to poll for.
  | { kind: "dry_run"; slug: string | null }
  | { kind: "rate_limited"; message: string }
  | { kind: "invalid"; message: string }
  // §4.2-7 accept-stop switch.
  | { kind: "paused"; message: string }
  | { kind: "error"; message: string; showIssueLink: boolean };

interface ThemesPostBody {
  ok?: unknown;
  status?: unknown;
  slug?: unknown;
  request_id?: unknown;
  message?: unknown;
}

/** Interprets a parsed `POST /api/themes` JSON response. Pure: never
 * throws, never touches the DOM/network. `httpStatus` is the HTTP
 * status code; `body` is the already-`JSON.parse`d response body
 * (pass `null` if parsing failed before calling this -- the caller
 * handles that case itself, see SCR-35). */
export function interpretThemesPostResponse(httpStatus: number, body: unknown): ThemeSubmitOutcome {
  const data = (body ?? null) as ThemesPostBody | null;
  const workerMessage = data && typeof data.message === "string" ? data.message : null;

  if (data?.ok === true && data.status === "exists") {
    // The server's dedup slug, not the raw free-text input, drives the
    // follow-up link -- only when it's itself a valid slug (SCR-33).
    const slug = typeof data.slug === "string" && SLUG_RE.test(data.slug) ? data.slug : null;
    return { kind: "exists", slug };
  }
  if (data?.ok === true && data.status === "queued") {
    const slug = typeof data.slug === "string" && SLUG_RE.test(data.slug) ? data.slug : null;
    const requestId =
      typeof data.request_id === "string" && REQUEST_ID_RE.test(data.request_id)
        ? data.request_id
        : null;
    if (slug && requestId) return { kind: "queued", slug, requestId };
    return { kind: "queued_unusable" };
  }
  if (data?.ok === true && data.status === "dry_run") {
    const slug = typeof data.slug === "string" && SLUG_RE.test(data.slug) ? data.slug : null;
    return { kind: "dry_run", slug };
  }
  if (data?.status === "paused") {
    return { kind: "paused", message: PAUSED_MESSAGE_JA };
  }
  // "invalid" / "rate_limited": an already-Japanese Worker message is
  // shown as-is; the Worker's English messages map to fixed Japanese copy
  // (found by the request-flow integration test: the page used to show
  // "more than 5 new themes/hour from this IP" verbatim).
  if (data?.status === "invalid") {
    const message =
      workerMessage && JAPANESE_CHAR_RE.test(workerMessage)
        ? workerMessage
        : THEME_INPUT_INVALID_MESSAGE;
    return { kind: "invalid", message };
  }
  if (data?.status === "rate_limited") {
    const message =
      workerMessage && JAPANESE_CHAR_RE.test(workerMessage)
        ? workerMessage
        : workerMessage && /daily/i.test(workerMessage)
          ? RATE_LIMITED_GLOBAL_MESSAGE_JA
          : workerMessage && /hourly/i.test(workerMessage)
            ? RATE_LIMITED_GLOBAL_HOUR_MESSAGE_JA
            : RATE_LIMITED_IP_MESSAGE_JA;
    return { kind: "rate_limited", message };
  }
  // Every other failure (origin/content-type/body-size/manifest/dispatch
  // gates, all status "error") maps its HTTP status to localised text.
  const message = localizedFailureMessage(httpStatus, workerMessage);
  const showIssueLink = httpStatus === 502 || httpStatus === 503;
  return { kind: "error", message, showIssueLink };
}
