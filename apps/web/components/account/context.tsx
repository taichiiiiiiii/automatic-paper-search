"use client";

/** The client, navigation and session shared by the account screens. */
import { createContext, type ReactNode, useCallback, useContext, useEffect, useState } from "react";
import { browserFakeClient } from "../../lib/account/fake";
import { type AccountClient, AccountError, type Session } from "../../lib/account/types";
import { BASE_PATH } from "../../lib/config";

export type Navigate = (path: string) => void;

interface Ctx {
  client: AccountClient;
  navigate: Navigate;
  session: Loaded<Session>;
  reload: () => void;
}

export type Loaded<T> =
  | { phase: "loading" }
  | { phase: "error"; kind: AccountError["kind"] }
  | { phase: "ready"; data: T };

const AccountContext = createContext<Ctx | null>(null);

export function useAccount(): Ctx {
  const ctx = useContext(AccountContext);
  if (!ctx) throw new Error("AccountProvider is missing");
  return ctx;
}

const assign: Navigate = (path) => window.location.assign(`${BASE_PATH}${path}`);

const errorKind = (e: unknown): AccountError["kind"] =>
  e instanceof AccountError ? e.kind : "network";

/** Loads once per `key` change; `refresh` asks again without blanking. */
export function useLoad<T>(load: () => Promise<T>, key: unknown) {
  const [state, setState] = useState<Loaded<T>>({ phase: "loading" });
  const [round, setRound] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: load is rebuilt on every render; key and round say when to ask again.
  useEffect(() => {
    let cancelled = false;
    load().then(
      (data) => !cancelled && setState({ phase: "ready", data }),
      (e) => !cancelled && setState({ phase: "error", kind: errorKind(e) }),
    );
    return () => {
      cancelled = true;
    };
  }, [key, round]);
  const refresh = useCallback(() => setRound((n) => n + 1), []);
  const retry = useCallback(() => {
    setState({ phase: "loading" });
    setRound((n) => n + 1);
  }, []);
  return { state, refresh, retry };
}

function Provided({
  client,
  navigate,
  children,
}: {
  client: AccountClient;
  navigate: Navigate;
  children: ReactNode;
}) {
  const { state: session, retry } = useLoad(() => client.session(), client);
  // A page restored from the back/forward cache still shows what was on it
  // before a sign-out: blank it and check the session again (design 58 §5.5).
  const [restored, setRestored] = useState(0);
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => {
      if (!e.persisted) return;
      setRestored((n) => n + 1);
      retry();
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, [retry]);
  return (
    <AccountContext.Provider value={{ client, navigate, session, reload: retry }}>
      <div key={restored}>{children}</div>
    </AccountContext.Provider>
  );
}

export function AccountProvider({
  client,
  navigate = assign,
  children,
}: {
  /** Tests pass one; the browser builds the sample client after mounting. */
  client?: AccountClient;
  navigate?: Navigate;
  children: ReactNode;
}) {
  const [own, setOwn] = useState<AccountClient | null>(client ?? null);
  useEffect(() => {
    setOwn((now) => client ?? now ?? browserFakeClient());
  }, [client]);
  if (!own) return null;
  return (
    <Provided client={own} navigate={navigate}>
      {children}
    </Provided>
  );
}

// ---- one-line message carried over a page change --------------------------

export type NoticeCode =
  | "signed_in"
  | "signed_out"
  | "account_deleted"
  | "lineage_deleted"
  | "request_cancelled";

export const NOTICE_TEXT: Record<NoticeCode, string> = {
  signed_in: "ログインしました",
  signed_out:
    "ログアウトしました。Google からはログアウトしていません。共用の端末では、Google からもログアウトしてください。",
  account_deleted: "アカウントを消しました。ご利用ありがとうございました。",
  lineage_deleted: "家系図を消しました。",
  request_cancelled: "作成を取り消しました。",
};

const NOTICE_KEY = "pp-account-notice";
/** A theme name typed before a sign-in or a retry: never put in a URL. */
const DRAFT_KEY = "pp-account-draft";

function put(key: string, value: string) {
  try {
    window.sessionStorage.setItem(key, value);
  } catch {
    /* storage off: only the convenience is lost */
  }
}

function take(key: string): string | null {
  try {
    const value = window.sessionStorage.getItem(key);
    window.sessionStorage.removeItem(key);
    return value;
  } catch {
    return null;
  }
}

export const flash = (code: NoticeCode) => put(NOTICE_KEY, code);
export const saveDraft = (theme: string) => put(DRAFT_KEY, theme);
export const takeDraft = () => take(DRAFT_KEY);

export function useFlash(): string {
  const [text, setText] = useState("");
  useEffect(() => {
    const code = take(NOTICE_KEY);
    if (code && code in NOTICE_TEXT) setText(NOTICE_TEXT[code as NoticeCode]);
  }, []);
  return text;
}
