"use client";

import { type FormEvent, useState } from "react";
import { DEFAULT_NAME, LOGIN_NETWORK_TEXT, NAME_MAX } from "../../lib/account/text";
import styles from "./account.module.css";
import { errorKind, flash, useAccount } from "./context";
import { PrivacyText } from "./privacy";
import { href, LoadError, Loading } from "./ui";

export function WelcomeScreen() {
  const { client, navigate, session, reload, endSession } = useAccount();
  const [name, setName] = useState(DEFAULT_NAME);
  const [consent, setConsent] = useState(false);
  const [error, setError] = useState<"consent" | "network" | null>(null);
  const [expired, setExpired] = useState(false);
  const [busy, setBusy] = useState(false);

  if (session.phase === "loading") return <Loading />;
  if (session.phase === "error") return <LoadError onRetry={reload} />;
  if (session.data.state === "signed_in") {
    return (
      <div className={styles.narrow}>
        <h1 className={styles.title}>アカウントはもうあります</h1>
        <div className={styles.actions}>
          <a className={styles.primary} href={href("/my/")}>
            自分の家系図へ
          </a>
        </div>
      </div>
    );
  }
  if (expired || session.data.state === "signed_out") {
    return (
      <div className={styles.narrow}>
        <h1 className={styles.title}>アカウントを作れませんでした</h1>
        <p role="alert">ログインを確かめられませんでした。もう一度お試しください。</p>
        <div className={styles.actions}>
          <a className={styles.primary} href={href("/login/")}>
            もう一度
          </a>
        </div>
      </div>
    );
  }

  async function create(event: FormEvent) {
    event.preventDefault();
    if (!consent) {
      setError("consent");
      document.getElementById("welcome-consent")?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const outcome = await client.createAccount({
        displayName: name.trim() || DEFAULT_NAME,
        consent: true,
      });
      if (outcome === "expired") {
        setExpired(true);
        return;
      }
      flash("signed_in");
      navigate("/my/");
    } catch (e) {
      if (errorKind(e) === "session_expired") setExpired(true);
      else setError("network");
    } finally {
      setBusy(false);
    }
  }

  async function cancel() {
    await client.cancelWelcome().catch(() => {});
    endSession();
    navigate("/login/");
  }

  return (
    <form className={styles.narrow} onSubmit={create} noValidate>
      <h1 className={styles.title}>アカウントを作ります</h1>
      <div className={styles.field}>
        <label htmlFor="welcome-name">表示名</label>
        <input
          id="welcome-name"
          value={name}
          maxLength={NAME_MAX}
          autoComplete="off"
          aria-describedby="welcome-name-hint"
          onChange={(e) => setName(e.target.value)}
        />
        <p id="welcome-name-hint" className={styles.hint}>
          あなたの画面にだけ出ます。本名でなくてかまいません。{NAME_MAX} 文字まで。
        </p>
      </div>
      <ul>
        <li>あなたが作った家系図は、ほかの利用者には見えません。</li>
        <li>
          保存するもの:
          <ul>
            <li>Google から受け取る利用者の番号（元に戻せない形に変えます）</li>
            <li>画面に出す表示名</li>
            <li>あなたが作った家系図</li>
            <li>何件作ったかの記録</li>
            <li>このアカウントの利用を止めることになった場合は、その記録</li>
          </ul>
        </li>
        <li>保存しないもの: メールアドレス、Google に登録した名前と写真、パスワード</li>
      </ul>
      <PrivacyText />
      <label className={styles.check}>
        <input
          id="welcome-consent"
          type="checkbox"
          checked={consent}
          aria-invalid={error === "consent"}
          aria-describedby={error === "consent" ? "welcome-error" : undefined}
          onChange={(e) => setConsent(e.target.checked)}
        />
        <span>プライバシーの説明を読み、同意します</span>
      </label>
      {error && (
        <p id="welcome-error" className={styles.error} role="alert">
          {error === "consent" ? "同意の欄に印を付けてください。" : LOGIN_NETWORK_TEXT}
        </p>
      )}
      <div className={styles.actions}>
        <button type="submit" className={styles.primary} disabled={busy}>
          アカウントを作る
        </button>
        <button type="button" className={styles.secondary} onClick={cancel}>
          やめる
        </button>
      </div>
    </form>
  );
}
