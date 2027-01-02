"use client";

/** /my/lineage/?id=… : waiting, failed, not found, or the lineage itself. */
import { useEffect, useRef, useState } from "react";
import {
  CONTACT_LABEL,
  dateJa,
  estimateText,
  FAILURE_REASON,
  failureText,
  KEEPS_GOING_TEXT,
  NOT_FOUND_TEXT,
  QUEUE_TEXT,
  STAGE_LABEL,
  STAGES,
  USUAL_TIME_TEXT,
} from "../../lib/account/text";
import type { Account, LineageDetail, LineageSummary } from "../../lib/account/types";
import { PRIVATE_REPORT_URL } from "../../lib/site-links";
import styles from "./account.module.css";
import { ConfirmRemoval, type Removal } from "./confirm";
import { flash, saveDraft, useAccount, useLoad } from "./context";
import { href, LoadError, Loading, SignedIn, SignInNeeded, StaleLine } from "./ui";
import { PrivateViewer } from "./viewer";

export const WAIT_POLL_MS = 5_000;

export function LineageScreen() {
  return <SignedIn>{(account) => <Lineage account={account} />}</SignedIn>;
}

function Lineage({ account }: { account: Account }) {
  const { client } = useAccount();
  const [id] = useState(() => new URLSearchParams(window.location.search).get("id") ?? "");
  const { state, settled, refresh, retry } = useLoad<LineageDetail>(() => client.lineage(id), id);
  const building = state.phase === "ready" && state.data.status.kind === "building";
  // Say 「完成しました」 only when the reader watched it finish.
  const watched = useRef(false);
  if (building) watched.current = true;
  const ended = state.phase === "ready" && state.stale === "session_expired";
  // biome-ignore lint/correctness/useExhaustiveDependencies: settled restarts the timer.
  useEffect(() => {
    if (!building || ended) return;
    const timer = window.setTimeout(refresh, WAIT_POLL_MS);
    return () => window.clearTimeout(timer);
  }, [building, ended, settled, refresh]);

  if (state.phase === "loading") return <Loading />;
  if (state.phase === "error") {
    return state.kind === "session_expired" ? (
      <SignInNeeded expired />
    ) : (
      <LoadError onRetry={retry} />
    );
  }
  const data = state.data;
  if (!("id" in data)) {
    return (
      <div className={styles.card} data-state="not_found">
        <h1 className={styles.title}>{NOT_FOUND_TEXT}</h1>
        <Back primary />
      </div>
    );
  }
  return (
    <>
      <StaleLine kind={state.stale} />
      <Detail account={account} data={data} finished={watched.current} refresh={refresh} />
    </>
  );
}

function Back({ primary = false }: { primary?: boolean }) {
  return (
    <div className={styles.actions}>
      <a className={primary ? styles.primary : styles.secondary} href={href("/my/")}>
        自分の家系図へ
      </a>
    </div>
  );
}

function Detail({
  account,
  data,
  finished,
  refresh,
}: {
  account: Account;
  data: Extract<LineageDetail, LineageSummary>;
  finished: boolean;
  refresh: () => void;
}) {
  const { navigate } = useAccount();
  const [removal, setRemoval] = useState<Removal | null>(null);
  const { status, theme } = data;
  const ask = (kind: Removal["kind"]) => setRemoval({ kind, lineage: data });
  return (
    <div data-state={status.kind}>
      <p className={styles.crumb}>
        <a href={href("/my/")}>← 自分の家系図</a>
      </p>
      <h1 className={styles.title}>{theme}</h1>
      <p className={styles.badge}>あなただけに表示しています</p>
      {/* Always there and filled later, so that it is read out. */}
      <p role="status" data-finished>
        {status.kind === "ready" && finished ? "完成しました" : ""}
      </p>
      {status.kind === "building" && (
        <div className={styles.card}>
          <ol className={styles.steps} aria-label="作成の進み具合">
            {STAGES.map((stage, i) => {
              const now = STAGES.indexOf(status.stage);
              return (
                <li
                  key={stage}
                  aria-current={i === now ? "step" : undefined}
                  data-done={i < now || undefined}
                >
                  {STAGE_LABEL[stage]}
                  <span className="visually-hidden">
                    {i < now ? "（済み）" : i === now ? "（今ここ）" : "（これから）"}
                  </span>
                </li>
              );
            })}
          </ol>
          <progress
            className={styles.progress}
            value={STAGES.indexOf(status.stage) + 1}
            max={STAGES.length + 1}
            aria-label="作成の進捗"
          />
          <p role="status">
            {status.stage === "queued" ? QUEUE_TEXT : `現在の工程: ${STAGE_LABEL[status.stage]}`}
          </p>
          {status.stage !== "queued" && (
            <p data-estimate>{estimateText(status.startedAt ?? data.createdAt)}</p>
          )}
          <p>{USUAL_TIME_TEXT}</p>
          <p>{KEEPS_GOING_TEXT}</p>
          <div className={styles.actions}>
            <button type="button" className={styles.secondary} onClick={() => ask("cancel")}>
              取り消す
            </button>
          </div>
        </div>
      )}
      {status.kind === "failed" && (
        <div className={styles.card} role="alert">
          <p>{failureText(status.counted)}</p>
          <p>理由: {FAILURE_REASON[status.reason]}</p>
          <div className={styles.actions}>
            <button
              type="button"
              className={styles.primary}
              onClick={() => {
                // The theme travels in this tab's storage, never in the URL.
                saveDraft(theme, account.accountNumber);
                navigate("/my/");
              }}
            >
              もう一度作る
            </button>
            <button type="button" className={styles.secondary} onClick={() => ask("delete")}>
              消す
            </button>
          </div>
        </div>
      )}
      {status.kind === "blocked" && (
        <div className={styles.card}>
          <p>権利者からの依頼により、表示を止めています。</p>
          <div className={styles.actions}>
            <a className={styles.primary} href={PRIVATE_REPORT_URL} rel="noopener">
              {CONTACT_LABEL}
            </a>
            <button type="button" className={styles.secondary} onClick={() => ask("delete")}>
              消す
            </button>
          </div>
        </div>
      )}
      {status.kind === "ready" && (
        <>
          <p className={styles.muted}>
            {dateJa(data.createdAt)} 作成・{status.paperCount} 論文。出典: 引用の情報と文は Semantic
            Scholar、書誌は OpenAlex・arXiv などから。
          </p>
          {data.artifact && <PrivateViewer artifact={data.artifact} />}
          <div className={styles.actions}>
            <button type="button" className={styles.secondary} onClick={() => ask("delete")}>
              この家系図を消す
            </button>
          </div>
        </>
      )}
      {removal && (
        <ConfirmRemoval
          removal={removal}
          onClose={() => setRemoval(null)}
          onFailed={refresh}
          onDone={() => {
            flash(removal.kind === "delete" ? "lineage_deleted" : "request_cancelled");
            navigate("/my/");
          }}
        />
      )}
    </div>
  );
}
