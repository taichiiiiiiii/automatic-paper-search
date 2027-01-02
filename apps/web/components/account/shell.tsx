"use client";

import type { ReactNode } from "react";
import styles from "./account.module.css";
import { AccountBar } from "./account-bar";
import { AccountProvider, useFlash } from "./context";

function Notice() {
  const text = useFlash();
  return (
    // Always in the page and filled afterwards, so that it is announced.
    <p className={text ? styles.flash : "visually-hidden"} role="status">
      {text}
    </p>
  );
}

export function AccountShell({ children }: { children: ReactNode }) {
  return (
    <main id="main-content" className={styles.main} data-account-screens>
      <p className={styles.sampleNote}>見本の画面です。データは本物ではありません。</p>
      <AccountProvider>
        <AccountBar />
        <Notice />
        {children}
      </AccountProvider>
    </main>
  );
}
