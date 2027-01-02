"use client";

/** Small parts shared by the account screens. */
import { type ReactNode, useEffect, useRef, useSyncExternalStore } from "react";
import {
  ACTION_TEXT,
  EXPIRED_TEXT,
  LOADING_TEXT,
  NETWORK_TEXT,
  POLL_NETWORK_TEXT,
} from "../../lib/account/text";
import type { Account, AccountError } from "../../lib/account/types";
import { BASE_PATH } from "../../lib/config";
import styles from "./account.module.css";
import { useAccount } from "./context";

export const href = (path: string) => `${BASE_PATH}${path}`;

export function Loading() {
  return (
    <div className={styles.center} role="status">
      <span className={styles.spinner} aria-hidden="true" />
      <p>{LOADING_TEXT}</p>
    </div>
  );
}

/** A failed read is never shown as an empty list (design 58 §3.5). */
export function LoadError({ onRetry }: { onRetry: () => void }) {
  return (
    <div className={styles.card} role="alert">
      <h1 className={styles.title}>表示できません</h1>
      <p>{NETWORK_TEXT}</p>
      <div className={styles.actions}>
        <button type="button" className={styles.primary} onClick={onRetry}>
          もう一度
        </button>
      </div>
    </div>
  );
}

function Failure({ kind, text }: { kind: AccountError["kind"]; text: string }) {
  return (
    <div className={styles.error} role="alert">
      <p>{kind === "session_expired" ? EXPIRED_TEXT : text}</p>
      {kind === "session_expired" && (
        <a className={styles.secondary} href={href("/login/")}>
          ログイン
        </a>
      )}
    </div>
  );
}

/** How many action errors are on screen: the failed-read line steps back. */
let actionErrors = 0;
const watchers = new Set<() => void>();
const countActionError = (by: number) => {
  actionErrors += by;
  for (const watcher of watchers) watcher();
};
const watchActionErrors = (watcher: () => void) => {
  watchers.add(watcher);
  return () => {
    watchers.delete(watcher);
  };
};

/** A failed action (delete, cancel, rename, export, request …). */
export function ActionError({ kind }: { kind: AccountError["kind"] }) {
  useEffect(() => {
    countActionError(1);
    return () => countActionError(-1);
  }, []);
  return <Failure kind={kind} text={ACTION_TEXT} />;
}

/** A later read failed: the line above what is still on screen. While the page
 * retries by itself it says so; otherwise it offers to try again. */
export function StaleLine({
  kind,
  polling,
  onRetry,
}: {
  kind?: AccountError["kind"];
  polling: boolean;
  onRetry: () => void;
}) {
  const hidden = useSyncExternalStore(
    watchActionErrors,
    () => actionErrors > 0,
    () => false,
  );
  if (!kind || hidden) return null;
  return (
    <>
      <Failure kind={kind} text={polling ? POLL_NETWORK_TEXT : NETWORK_TEXT} />
      {kind === "network" && !polling && (
        <button type="button" className={styles.secondary} onClick={onRetry}>
          もう一度
        </button>
      )}
    </>
  );
}

export function SignInNeeded({ expired }: { expired: boolean }) {
  return (
    <div className={styles.card} role={expired ? "alert" : undefined}>
      <h1 className={styles.title}>ログインしてください</h1>
      <p>{expired ? EXPIRED_TEXT : "この画面を見るには、ログインが必要です。"}</p>
      <div className={styles.actions}>
        <a className={styles.primary} href={href("/login/")}>
          ログイン
        </a>
        <a className={styles.secondary} href={href("/themes/")}>
          見本を見る
        </a>
      </div>
    </div>
  );
}

/** Renders `children` only for a signed-in reader. */
export function SignedIn({ children }: { children: (account: Account) => ReactNode }) {
  const { session, reload } = useAccount();
  if (session.phase === "loading") return <Loading />;
  if (session.phase === "error") {
    return session.kind === "session_expired" ? (
      <SignInNeeded expired />
    ) : (
      <LoadError onRetry={reload} />
    );
  }
  if (session.data.state === "signed_out") return <SignInNeeded expired={session.data.expired} />;
  if (session.data.state === "pending") {
    return (
      <div className={styles.card}>
        <h1 className={styles.title}>アカウントはまだありません</h1>
        <div className={styles.actions}>
          <a className={styles.primary} href={href("/welcome/")}>
            アカウントの作成へ
          </a>
        </div>
      </div>
    );
  }
  return <>{children(session.data.account)}</>;
}

/** Modal dialog; a bottom sheet on a phone. The safe choice comes first in
 * the DOM, is focused on open, and Esc chooses it. */
export function Dialog({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const opener = document.activeElement as HTMLElement | null;
    if (typeof node.showModal === "function") node.showModal();
    else node.setAttribute("open", "");
    node.querySelector<HTMLElement>("[data-initial]")?.focus();
    return () => {
      if (typeof node.close === "function") node.close();
      if (opener?.isConnected) opener.focus();
    };
  }, []);
  return (
    <dialog
      ref={ref}
      className={styles.dialog}
      aria-labelledby="account-dialog-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <h2 id="account-dialog-title" className={styles.dialogTitle}>
        {title}
      </h2>
      {children}
    </dialog>
  );
}

export function saveFile(filename: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
