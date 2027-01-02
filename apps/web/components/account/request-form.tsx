"use client";

import { type FormEvent, useEffect, useRef, useState } from "react";
import {
  limitAnswerText,
  limitOpenText,
  rejectionText,
  resetJa,
  THEME_RE,
} from "../../lib/account/text";
import type { Account, AccountError, Quota, RequestResult } from "../../lib/account/types";
import styles from "./account.module.css";
import { errorKind, saveDraft, takeDraft, useAccount } from "./context";
import { ActionError, href } from "./ui";

type Answer = RequestResult | { kind: AccountError["kind"] };

export function RequestForm({
  account,
  quota,
  expired,
  onChanged,
  onClose,
}: {
  account: Account;
  quota: Quota;
  /** A poll found the session ended while the form is open. */
  expired: boolean;
  onChanged: () => void;
  onClose: () => void;
}) {
  const { client, navigate } = useAccount();
  const [theme, setTheme] = useState("");
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [busy, setBusy] = useState(false);
  /** The server's last answer was the per-person limit. */
  const [limitHit, setLimitHit] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const draft = takeDraft(account.accountNumber);
    if (draft) setTheme(draft);
    input.current?.focus();
    // A theme brought back is selected, ready to be replaced by a broader one.
    if (draft) window.setTimeout(() => input.current?.select(), 0);
  }, [account.accountNumber]);
  useEffect(() => {
    if (expired && theme) saveDraft(theme, account.accountNumber);
  }, [expired, theme, account.accountNumber]);
  // The per-person limit never closes the form: a public, owned or reused
  // theme still opens, and the server decides.
  const usedUp = quota.remaining === 0;
  const closed = quota.held >= quota.holdLimit;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (closed || busy) return;
    const value = theme.trim();
    if (!THEME_RE.test(value)) {
      // Not a server answer: at the limit the line above comes back.
      if (usedUp) setLimitHit(false);
      setAnswer({ kind: "rejected", reason: "invalid_theme" });
      input.current?.focus();
      return;
    }
    setBusy(true);
    setAnswer(null);
    try {
      const result = await client.requestLineage(value);
      setLimitHit(result.kind === "rejected" && result.reason === "user_limit");
      if (result.kind === "created") {
        navigate(`/my/lineage/?id=${encodeURIComponent(result.id)}`);
        return;
      }
      setAnswer(result);
      if (result.kind === "reused" || result.kind === "rejected") onChanged();
    } catch (e) {
      const kind = errorKind(e);
      if (kind === "session_expired") saveDraft(value, account.accountNumber);
      // The request may have arrived all the same.
      else onChanged();
      setAnswer({ kind });
    } finally {
      setBusy(false);
    }
  }

  const invalid = answer?.kind === "rejected" && answer.reason === "invalid_theme";
  return (
    <section className={styles.card} aria-labelledby="request-title">
      <h2 id="request-title" className={styles.subTitle}>
        新しく作る
      </h2>
      {limitHit ? null : usedUp ? (
        <p className={styles.warn}>{limitOpenText(quota.resetsAt, quota.limit)}</p>
      ) : (
        <p data-quota>
          今月はあと {quota.remaining} 件作れます（1 人 {quota.limit} 件まで）。次に増えるのは{" "}
          {resetJa(quota.resetsAt)}です。
        </p>
      )}
      <form onSubmit={submit} noValidate>
        <div className={styles.field}>
          <label htmlFor="request-theme">テーマ名</label>
          <input
            ref={input}
            id="request-theme"
            value={theme}
            maxLength={80}
            autoComplete="off"
            spellCheck={false}
            aria-invalid={invalid}
            aria-describedby="request-hint request-note"
            onChange={(e) => setTheme(e.target.value)}
          />
          <p id="request-hint" className={styles.hint}>
            英語で入れてください（例: Neural Architecture Search）
          </p>
        </div>
        <p id="request-note">
          あなただけが見られます。できるまで 4〜6
          分ほどかかります。ほかの方の作成や拡張を待つ時間は含みません。個人名などは入力しないでください。
        </p>
        <div className={styles.actions}>
          <button type="submit" className={styles.primary} disabled={busy || closed}>
            作る
          </button>
          <button type="button" className={styles.secondary} onClick={onClose}>
            閉じる
          </button>
        </div>
      </form>
      <div role="status" data-answer={answer?.kind ?? ""}>
        {answer && <AnswerBody answer={answer} quota={quota} />}
      </div>
    </section>
  );
}

function AnswerBody({ answer, quota }: { answer: Answer; quota: Quota }) {
  const samples = (
    <a className={styles.secondary} href={href("/themes/")}>
      見本を見る
    </a>
  );
  const view = (id: string) => (
    <a className={styles.primary} href={href(`/my/lineage/?id=${encodeURIComponent(id)}`)}>
      見る
    </a>
  );
  switch (answer.kind) {
    case "public_sample":
      return (
        <>
          <p>このテーマは公開中です。</p>
          <div className={styles.actions}>
            <a
              className={styles.primary}
              href={href(`/themes/?theme=${encodeURIComponent(answer.slug)}`)}
            >
              見本を見る
            </a>
          </div>
        </>
      );
    case "already_owned":
      return (
        <>
          <p>すでに作っています。</p>
          <div className={styles.actions}>{view(answer.id)}</div>
        </>
      );
    case "reused":
      return (
        <>
          <p>すぐに見られる結果がありました。今月の件数は減っていません。</p>
          <div className={styles.actions}>{view(answer.id)}</div>
        </>
      );
    case "rejected":
      return (
        <>
          <p className={styles.error}>
            {answer.reason === "user_limit"
              ? limitAnswerText(answer.resetsAt ?? quota.resetsAt, quota.limit)
              : rejectionText(answer.reason, answer.resetsAt, quota.limit)}
          </p>
          {answer.reason !== "invalid_theme" && (
            <div className={styles.actions}>
              {samples}
              <a className={styles.secondary} href="#my-list">
                自分の家系図へ
              </a>
            </div>
          )}
        </>
      );
    case "session_expired":
    case "network":
      return <ActionError kind={answer.kind} />;
    default:
      return null;
  }
}
