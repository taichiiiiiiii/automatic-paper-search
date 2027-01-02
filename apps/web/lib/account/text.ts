/** Wording and formatting of design 58 §3 and §7.2. */
import type { BuildStage, FailureReason, Rejection } from "./types";

export const THEME_RE = /^[A-Za-z0-9 _-]{2,80}$/;
export const NAME_MAX = 20;
export const DEFAULT_NAME = "利用者";

const JST = 9 * 3_600_000;
const jst = (iso: string) => new Date(new Date(iso).getTime() + JST);

/** 2027/2/3 */
export function dateJa(iso: string): string {
  const d = jst(iso);
  return `${d.getUTCFullYear()}/${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
}

/** 2027年2月 */
export function monthJa(iso: string): string {
  const d = jst(iso);
  return `${d.getUTCFullYear()}年${d.getUTCMonth() + 1}月`;
}

const clock = (d: Date) => {
  const h = d.getUTCHours();
  return `${h < 12 ? "午前" : "午後"}${h % 12}時`;
};

/** 3月1日 午前9時 */
export function resetJa(iso: string): string {
  const d = jst(iso);
  return `${d.getUTCMonth() + 1}月${d.getUTCDate()}日 ${clock(d)}`;
}

/** 明日の午前9時, or 今日の午前9時 before 9 a.m. in Japan. */
export function dailyResetJa(iso: string, now: Date = new Date()): string {
  const d = jst(iso);
  const today = new Date(now.getTime() + JST);
  return `${d.getUTCDate() === today.getUTCDate() ? "今日" : "明日"}の${clock(d)}`;
}

export function rejectionText(
  reason: Rejection,
  resetsAt: string | undefined,
  limit: number,
  now?: Date,
): string {
  const at = resetsAt ? resetJa(resetsAt) : "";
  switch (reason) {
    case "user_limit":
      return `今月の ${limit} 件を使い切りました。${at}（日本時間）からまた作れます。作った家系図は、これまでどおり見られます。`;
    case "global_limit":
    case "cost_limit":
      return `今月は、全員分の受付がいっぱいになりました。${at}（日本時間）に再開します。あなたの件数は減っていません。作った家系図は、これまでどおり見られます。`;
    case "daily_limit":
      return `今日の受付はいっぱいになりました。${resetsAt ? dailyResetJa(resetsAt, now) : ""}（日本時間）に再開します。あなたの件数は減っていません。`;
    case "unverifiable":
      return "今は受付を確かめられません。時間をおいてお試しください。あなたの件数は減っていません。";
    case "paused":
      return "今は新しい家系図の受付を止めています。作った家系図は見られます。";
    case "broken":
      return "今は新しい家系図を作れません。直しています。作った家系図は、これまでどおり見られます。あなたの件数は減っていません。";
    case "suspended":
      return "このアカウントでは、新しい家系図を作れません。作ったものを見ることと、アカウントを消すことはできます。";
    case "open_request":
      return "今、1 件作っています。できあがってから、次を作れます。";
    case "invalid_theme":
      return "テーマ名は、英字・数字・空白・_・- で、2〜80 文字にしてください。";
  }
}

export const STAGES: readonly BuildStage[] = ["accepted", "queued", "generate", "check", "prepare"];

export const STAGE_LABEL: Record<BuildStage, string> = {
  accepted: "受付",
  queued: "処理の順番待ち",
  generate: "論文収集と関係の判定",
  check: "自動検査",
  prepare: "表示の準備",
};

export const STAGE_ROW: Record<BuildStage, string> = {
  accepted: "作成中（受け付けました）",
  queued: "順番待ちです",
  generate: "作成中（論文を集めています）",
  check: "作成中（検査しています）",
  prepare: "作成中（表示の準備をしています）",
};

export const QUEUE_TEXT = "ほかの家系図を作っています。終わりしだい始めます。";
export const KEEPS_GOING_TEXT = "このページを閉じても、作成は続きます。";

export const FAILURE_REASON: Record<FailureReason, string> = {
  too_few_papers: "論文が十分に見つかりませんでした。もう少し広いテーマ名でお試しください。",
  busy: "混み合っている",
  check_failed: "検査に通らなかった",
};

export const failureText = (counted: boolean) =>
  `家系図を作れませんでした。${counted ? "今月の件数に数えました。" : "今月の件数には数えていません。"}`;

export const NETWORK_TEXT =
  "読み込めませんでした。時間をおいてお試しください。家系図は消えていません。";
/** An action whose answer never came: it may or may not have happened. */
export const ACTION_TEXT =
  "完了したか確かめられませんでした。画面を読み込み直して、結果を確かめてください。";
export const LOGIN_NETWORK_TEXT =
  "通信できませんでした。電波の状態を確かめて、もう一度お試しください。";
export const CONTACT_LABEL = "問い合わせ（GitHub のアカウントが必要です）";
/** The per-person limit, above the open form: 作る stays usable (§7.2). */
export const limitOpenText = (resetsAt: string, limit: number) =>
  `今月の ${limit} 件を使い切りました。新しく作れるのは ${resetJa(resetsAt)}（日本時間）からです。公開中のテーマや、すぐに見られる結果があるテーマは、今も［作る］から開けます。件数は減りません。`;
/** The answer when the theme would need a new build. */
export const limitAnswerText = (resetsAt: string, limit: number) =>
  `このテーマは、今は作れません。今月の ${limit} 件を使い切っています。${resetJa(resetsAt)}（日本時間）からまた作れます。作った家系図は、これまでどおり見られます。`;
/** A failed read while the page retries by itself. */
export const POLL_NETWORK_TEXT = "最新の状態を読み込めませんでした。自動でもう一度試します。";
export const USUAL_TIME_TEXT = "ふつうは 4〜6 分ほどでできあがります。";
export const EXPIRED_TEXT = "ログインの期限が切れました。もう一度ログインしてください。";
export const NOT_FOUND_TEXT =
  "この家系図は見つかりません。すでに消したか、リンクが正しくない可能性があります。";
export const LOADING_TEXT = "読み込んでいます…";

const USUAL_MAX_MINUTES = 6;

/** A rough time left, counted down from the top of the usual range. Never
 * negative, never more than the range, and null when the start is unknown. */
export function estimateText(startedAt: string, now: number = Date.now()): string | null {
  const started = Date.parse(startedAt);
  if (Number.isNaN(started)) return null;
  const left = USUAL_MAX_MINUTES - Math.max(0, now - started) / 60_000;
  return left > 0 ? `あと約 ${Math.ceil(left)} 分（目安）` : "もう少しかかっています。";
}
