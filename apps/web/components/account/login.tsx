"use client";

import { useState } from "react";
import { EXPIRED_TEXT, LOGIN_NETWORK_TEXT } from "../../lib/account/text";
import type { LoginOutcome } from "../../lib/account/types";
import styles from "./account.module.css";
import { flash, useAccount } from "./context";
import { PrivacyText } from "./privacy";
import { href } from "./ui";

const FAILURE: Partial<Record<LoginOutcome | "network", string>> = {
  cancelled: "ログインをやめました。",
  failed: "ログインを確かめられませんでした。もう一度お試しください。",
  cookie_blocked:
    "ログインには cookie（ブラウザに保存する小さな記録）が必要です。ブラウザの設定で許可してから、もう一度お試しください。",
  network: LOGIN_NETWORK_TEXT,
};

export function LoginScreen() {
  const { client, navigate, session } = useAccount();
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const data = session.phase === "ready" ? session.data : null;

  async function login() {
    setBusy(true);
    setFailure(null);
    let outcome: LoginOutcome | "network";
    try {
      outcome = await client.login();
    } catch {
      outcome = "network";
    }
    setBusy(false);
    if (outcome === "welcome") navigate("/welcome/");
    else if (outcome === "signed_in") {
      flash("signed_in");
      navigate("/my/");
    } else setFailure(FAILURE[outcome] ?? null);
  }

  return (
    <div className={styles.narrow}>
      <h1 className={styles.title}>ログイン・アカウント作成</h1>
      <p>自分だけの家系図を作って、残しておけます。</p>
      {data?.state === "signed_out" && data.expired && <p role="alert">{EXPIRED_TEXT}</p>}
      {failure && (
        <p className={styles.error} role="alert">
          {failure}
        </p>
      )}
      {data?.state === "signed_in" ? (
        <div className={styles.actions}>
          <p className={styles.full}>ログインしています。</p>
          <a className={styles.primary} href={href("/my/")}>
            自分の家系図へ
          </a>
        </div>
      ) : (
        <>
          <button type="button" className={styles.google} onClick={login} disabled={busy}>
            <svg aria-hidden="true" viewBox="0 0 48 48" width="20" height="20">
              <path
                fill="#EA4335"
                d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
              />
              <path
                fill="#4285F4"
                d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
              />
              <path
                fill="#FBBC05"
                d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
              />
              <path
                fill="#34A853"
                d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
              />
            </svg>
            Google で続ける
          </button>
          <p>はじめての方は、この後にアカウントを作ります。パスワードは要りません。</p>
        </>
      )}
      <p className={styles.muted}>
        Google のアカウントが無い方は、今は家系図を作れません。
        <a href={href("/themes/")}>公開中の 22 テーマ</a>は、ログインなしで見られます。
      </p>
      <PrivacyText />
    </div>
  );
}
