// #1204: what the themes page says instead of the request form. Its own file, so
// that the page does not load the form's code (lib/themes-request.ts) for it.

/** #1204: shown in the themes page's panel while the Worker says it accepts
 * no requests, and instead of the generic 503 text when a request sent from an
 * already open form is answered `status: "paused"`. */
export const PAUSED_MESSAGE_JA =
  "新しいテーマの受付は、いま止めています。自分だけの家系図を作れるアカウント機能を準備しています。公開中のテーマは、これまでどおり見られます。";

/** #1204: the switch could not be read, so nothing is said about why. */
export const REQUEST_STATE_UNKNOWN_JA =
  "新しいテーマの受付の状態を確かめられませんでした。時間をおいて、もう一度お試しください。";
