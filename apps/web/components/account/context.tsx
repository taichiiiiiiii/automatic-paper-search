"use client";

/** The client, navigation and session shared by the account screens. */
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { browserFakeClient } from "../../lib/account/fake";
import { type AccountClient, AccountError, type Session } from "../../lib/account/types";
import { BASE_PATH } from "../../lib/config";

export type Navigate = (path: string) => void;

interface Ctx {
  client: AccountClient;
  navigate: Navigate;
  session: Loaded<Session>;
  reload: () => void;
  /** After a sign-out or a deleted account: forget what this reader typed and
   * tell the other open tabs. */
  endSession: () => void;
}

export type Loaded<T> =
  | { phase: "loading" }
  | { phase: "error"; kind: AccountError["kind"] }
  /** `stale`: a later read failed; `data` is from the last one that worked. */
  | { phase: "ready"; data: T; stale?: AccountError["kind"] };

const AccountContext = createContext<Ctx | null>(null);

export function useAccount(): Ctx {
  const ctx = useContext(AccountContext);
  if (!ctx) throw new Error("AccountProvider is missing");
  return ctx;
}

const assign: Navigate = (path) => window.location.assign(`${BASE_PATH}${path}`);

export const errorKind = (e: unknown): AccountError["kind"] =>
  e instanceof AccountError ? e.kind : "network";

/** Loads once per `key` change; `refresh` asks again without blanking, and a
 * failed refresh keeps what is on screen. `settled` counts finished reads, so
 * that a poll can wait for one before it starts the next. */
export function useLoad<T>(load: () => Promise<T>, key: unknown) {
  const [state, setState] = useState<Loaded<T>>({ phase: "loading" });
  const [round, setRound] = useState(0);
  const [settled, setSettled] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: load is rebuilt on every render; key and round say when to ask again.
  useEffect(() => {
    let cancelled = false;
    const done = (next: (now: Loaded<T>) => Loaded<T>) => {
      if (cancelled) return;
      setState(next);
      setSettled((n) => n + 1);
    };
    load().then(
      (data) => done(() => ({ phase: "ready", data })),
      (e) =>
        done((now) =>
          now.phase === "ready"
            ? { ...now, stale: errorKind(e) }
            : { phase: "error", kind: errorKind(e) },
        ),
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
  return { state, settled, refresh, retry };
}

/** Reads again `ms` after the last read ended. Nothing is timed while the tab
 * is hidden; it reads at once when the tab is shown again. */
export function usePoll(active: boolean, settled: number, refresh: () => void, ms: number) {
  // biome-ignore lint/correctness/useExhaustiveDependencies: settled restarts the timer.
  useEffect(() => {
    if (!active) return;
    let timer: number | undefined;
    const wait = () => {
      if (!document.hidden) timer = window.setTimeout(refresh, ms);
    };
    const onVisibility = () => {
      window.clearTimeout(timer);
      if (!document.hidden) refresh();
    };
    wait();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [active, settled, refresh, ms]);
}

const CHANNEL = "pp-account";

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
  // A page kept in the back/forward cache still shows what was on it before a
  // sign-out: hide it on the way out; on the way back a new, blank subtree
  // replaces the hidden one and the session is checked again (design 58 §5.5).
  const [restored, setRestored] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onHide = (e: PageTransitionEvent) => {
      if (e.persisted && root.current) root.current.style.visibility = "hidden";
    };
    const onShow = (e: PageTransitionEvent) => {
      if (!e.persisted) return;
      setRestored((n) => n + 1);
      retry();
    };
    window.addEventListener("pagehide", onHide);
    window.addEventListener("pageshow", onShow);
    return () => {
      window.removeEventListener("pagehide", onHide);
      window.removeEventListener("pageshow", onShow);
    };
  }, [retry]);
  const channel = useRef<BroadcastChannel | null>(null);
  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    const opened = new BroadcastChannel(CHANNEL);
    opened.onmessage = () => {
      clearDraft();
      retry();
    };
    channel.current = opened;
    return () => {
      opened.close();
      channel.current = null;
    };
  }, [retry]);
  const endSession = useCallback(() => {
    clearDraft();
    channel.current?.postMessage("signed_out");
  }, []);
  return (
    <AccountContext.Provider value={{ client, navigate, session, reload: retry, endSession }}>
      <div key={restored} ref={root}>
        {children}
      </div>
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
/** The draft belongs to one account: another reader of this tab never gets it. */
export const saveDraft = (theme: string, accountNumber: string) =>
  put(DRAFT_KEY, JSON.stringify({ accountNumber, theme }));
export const clearDraft = () => {
  take(DRAFT_KEY);
};
export function takeDraft(accountNumber: string): string | null {
  const raw = take(DRAFT_KEY);
  if (!raw) return null;
  try {
    const draft = JSON.parse(raw) as { accountNumber?: string; theme?: string };
    return draft.accountNumber === accountNumber && draft.theme ? draft.theme : null;
  } catch {
    return null;
  }
}

export function useFlash(): string {
  const [text, setText] = useState("");
  useEffect(() => {
    const code = take(NOTICE_KEY);
    if (code && code in NOTICE_TEXT) setText(NOTICE_TEXT[code as NoticeCode]);
  }, []);
  return text;
}
