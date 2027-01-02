"use client";

/** 「ログイン」, or the reader's menu. It sits under the site header instead of
 * inside it: the header is shared with the published pages. */
import { useEffect, useRef, useState } from "react";
import styles from "./account.module.css";
import { errorKind, flash, useAccount } from "./context";
import { href } from "./ui";

export function AccountBar() {
  const { client, navigate, session, endSession } = useAccount();
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      toggle.current?.focus();
    };
    const onDown = (e: Event) => {
      const target = e.target as HTMLElement;
      if (!root.current?.contains(target) || target.classList.contains(styles.backdrop ?? "")) {
        setOpen(false);
      }
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onDown);
    };
  }, [open]);

  async function logout() {
    setOpen(false);
    try {
      await client.logout();
    } catch (e) {
      // An ended session is already signed out.
      if (errorKind(e) !== "session_expired") {
        setFailed(true);
        return;
      }
    }
    endSession();
    flash("signed_out");
    navigate("/login/");
  }

  if (session.phase !== "ready") return <div className={styles.bar} />;
  const account = session.data.state === "signed_in" ? session.data.account : null;
  return (
    <div className={styles.bar} ref={root}>
      {failed && <span role="alert">ログアウトできませんでした。時間をおいてお試しください。</span>}
      {account ? (
        <nav aria-label="アカウント" className={styles.menuRoot}>
          <button
            ref={toggle}
            type="button"
            className={styles.menuButton}
            aria-expanded={open}
            aria-controls="account-menu"
            onClick={() => setOpen((v) => !v)}
          >
            <svg aria-hidden="true" viewBox="0 0 24 24" width="22" height="22" fill="currentColor">
              <circle cx="12" cy="8" r="4" />
              <path d="M4 21c0-4.4 3.6-7 8-7s8 2.6 8 7z" />
            </svg>
            <span className={styles.menuName}>{account.displayName}</span>
          </button>
          {open && <div className={styles.backdrop} aria-hidden="true" />}
          {open && (
            <ul id="account-menu" className={styles.menu}>
              <li>
                <a href={href("/my/")}>自分の家系図</a>
              </li>
              <li>
                <a href={href("/account/")}>アカウント</a>
              </li>
              <li>
                <button type="button" onClick={logout}>
                  ログアウト
                </button>
              </li>
            </ul>
          )}
        </nav>
      ) : /\/(login|welcome)\/$/.test(window.location.pathname) ? null : (
        <a className={styles.barLink} href={href("/login/")}>
          ログイン
        </a>
      )}
    </div>
  );
}
