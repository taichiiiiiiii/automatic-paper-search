"use client";

import { type FormEvent, type ReactNode, useRef, useState } from "react";
import { DEFAULT_NAME, monthJa, NAME_MAX, resetJa } from "../../lib/account/text";
import type { Account, AccountError, Overview } from "../../lib/account/types";
import styles from "./account.module.css";
import { errorKind, flash, useAccount, useLoad } from "./context";
import { ActionError, Dialog, LoadError, Loading, SignedIn, SignInNeeded, saveFile } from "./ui";

export function AccountScreen() {
  return <SignedIn>{(account) => <AccountPage initial={account} />}</SignedIn>;
}

function AccountPage({ initial }: { initial: Account }) {
  const { client } = useAccount();
  const { state, retry } = useLoad(() => client.overview(), client);
  if (state.phase === "loading") return <Loading />;
  if (state.phase === "error") {
    return state.kind === "session_expired" ? (
      <SignInNeeded expired />
    ) : (
      <LoadError onRetry={retry} />
    );
  }
  return <Loaded initial={initial} overview={state.data} />;
}

function Loaded({ initial, overview }: { initial: Account; overview: Overview }) {
  const { client, navigate, endSession } = useAccount();
  const [account, setAccount] = useState(initial);
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(initial.displayName);
  const [message, setMessage] = useState("");
  const [error, setError] = useState<ReactNode>(null);
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const [step, setStep] = useState<null | "ask" | "final">(null);
  const { quota, lineages } = overview;

  const say = (text: string) =>
    setError(
      <p className={styles.error} role="alert">
        {text}
      </p>,
    );
  /** One action at a time; a failure is said, never swallowed. */
  async function run(
    action: () => Promise<void>,
    onError: (kind: AccountError["kind"]) => void = (kind) => setError(<ActionError kind={kind} />),
  ) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(null);
    setMessage("");
    try {
      await action();
    } catch (e) {
      onError(errorKind(e));
    } finally {
      running.current = false;
      setBusy(false);
    }
  }
  const signedOut = (notice: "signed_out" | "account_deleted") => {
    endSession();
    flash(notice);
    navigate("/login/");
  };

  const rename = (event: FormEvent) => {
    event.preventDefault();
    run(async () => {
      const next = await client.rename(name);
      setAccount(next);
      setName(next.displayName);
      setEditing(false);
      setMessage("表示名を変えました。");
    });
  };
  const logoutAll = () =>
    run(
      async () => {
        await client.logoutAll();
        signedOut("signed_out");
      },
      (kind) => {
        // An ended session is already signed out.
        if (kind === "session_expired") signedOut("signed_out");
        else setError(<ActionError kind={kind} />);
      },
    );
  const exportData = () =>
    run(async () => {
      const file = await client.exportData();
      saveFile(file.filename, file.json);
      setMessage("データを書き出しました。");
    });
  const confirm = () =>
    run(async () => {
      const result = await client.reauthenticate();
      if (result === "ok") setStep("final");
      else {
        setStep(null);
        say(
          result === "cancelled"
            ? "ログインをやめました。"
            : "ログインを確かめられませんでした。もう一度お試しください。",
        );
      }
    });
  const destroy = () =>
    run(async () => {
      if ((await client.deleteAccount()) === "deleted") signedOut("account_deleted");
      else {
        setStep(null);
        say("管理者のアカウントは、ここからは消せません。");
      }
    });
  const close = () => {
    setStep(null);
    setError(null);
    setMessage("");
  };

  return (
    <>
      <h1 className={styles.title}>アカウント</h1>
      <p className={message && !step ? styles.flash : "visually-hidden"} role="status">
        {step ? "" : message}
      </p>
      {step === null && error}
      <section className={styles.section} aria-labelledby="account-name">
        <h2 id="account-name">表示名</h2>
        <div>
          {editing ? (
            <form onSubmit={rename}>
              <div className={styles.field}>
                <label htmlFor="account-display-name">表示名（{NAME_MAX} 文字まで）</label>
                <input
                  id="account-display-name"
                  value={name}
                  maxLength={NAME_MAX}
                  autoComplete="off"
                  // biome-ignore lint/a11y/noAutofocus: the reader just pressed 変更.
                  autoFocus
                  onChange={(e) => setName(e.target.value)}
                />
                <p className={styles.hint}>
                  あなたの画面にだけ出ます。空にすると「{DEFAULT_NAME}」になります。
                </p>
              </div>
              <div className={styles.actions}>
                <button type="submit" className={styles.primary}>
                  保存
                </button>
                <button
                  type="button"
                  className={styles.secondary}
                  onClick={() => {
                    setName(account.displayName);
                    setEditing(false);
                  }}
                >
                  やめる
                </button>
              </div>
            </form>
          ) : (
            <p className={styles.inline}>
              <span data-display-name>{account.displayName}</span>
              <button type="button" className={styles.secondary} onClick={() => setEditing(true)}>
                変更
              </button>
            </p>
          )}
        </div>
      </section>
      <section className={styles.section} aria-labelledby="account-method">
        <h2 id="account-method">ログインの方法</h2>
        <div>
          <p>Google（{monthJa(account.linkedSince)}から）</p>
          <p className={styles.hint}>メールアドレスは保存していないため、表示できません。</p>
          <p className={styles.hint}>
            ログインの方法を後から足したり、付け替えたりすることは、まだできません。Google
            のアカウントを失うと、家系図に戻れません。
          </p>
        </div>
      </section>
      <section className={styles.section} aria-labelledby="account-usage">
        <h2 id="account-usage">今月の利用</h2>
        <div>
          <p>
            新しく作った家系図 {quota.used} / {quota.limit} 件
          </p>
          <p>次に増える日 {resetJa(quota.resetsAt)}</p>
        </div>
      </section>
      <section className={styles.section} aria-labelledby="account-held">
        <h2 id="account-held">持っている家系図</h2>
        <p>
          {quota.held} / {quota.holdLimit} 件
        </p>
      </section>
      <section className={styles.section} aria-labelledby="account-number">
        <h2 id="account-number">アカウント番号</h2>
        <p>
          <code>{account.accountNumber}</code>（問い合わせのときに使います）
        </p>
      </section>
      <div className={styles.actions}>
        <button type="button" className={styles.secondary} onClick={logoutAll} disabled={busy}>
          この端末も含めて、全部の端末でログアウト
        </button>
        <button type="button" className={styles.secondary} onClick={exportData} disabled={busy}>
          自分のデータを書き出す
        </button>
      </div>
      <section className={styles.danger} aria-labelledby="account-delete">
        <h2 id="account-delete">アカウントを消す</h2>
        {account.role === "admin" ? (
          <p>管理者のアカウントは、ここからは消せません。</p>
        ) : (
          <button type="button" className={styles.secondary} onClick={() => setStep("ask")}>
            アカウントを消す…
          </button>
        )}
      </section>

      {step === "ask" && (
        <Dialog title="アカウントを消しますか？" onClose={close}>
          <p>
            家系図 {lineages.length} 件と、アカウントが消えます。
            <strong>元に戻せません。</strong>作成中のものは取り消されます。
          </p>
          <p>
            復元用の記録からも、およそ 31
            日で消えます。作成件数の記録は翌月末に消し、復元用の記録にはさらに最長 30 日残ります。
          </p>
          <p>
            同じテーマをほかの方も使っている場合、だれの物かという結びつきだけを消し、家系図そのものは残ります。
          </p>
          {error}
          {/* The page behind a modal is inert: say it in here. */}
          <p role="status">{message}</p>
          <div className={styles.dialogActions}>
            <button type="button" className={styles.secondary} onClick={close} data-initial>
              やめる
            </button>
            <button type="button" className={styles.secondary} onClick={exportData} disabled={busy}>
              先にデータを書き出す
            </button>
            <button type="button" className={styles.primary} onClick={confirm} disabled={busy}>
              Google で確かめて進む
            </button>
          </div>
        </Dialog>
      )}
      {step === "final" && (
        <Dialog key="final" title="Google で確かめました" onClose={close}>
          <p>
            次のボタンを押すと、アカウントが消えます。<strong>元に戻せません。</strong>
          </p>
          {error}
          <div className={styles.dialogActions}>
            <button type="button" className={styles.secondary} onClick={close} data-initial>
              やめる
            </button>
            <button type="button" className={styles.primary} onClick={destroy} disabled={busy}>
              アカウントを消す
            </button>
          </div>
        </Dialog>
      )}
    </>
  );
}
