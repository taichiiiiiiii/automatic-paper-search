"use client";

/** 自分の家系図: the list, the request form and what to show without one. */
import { useEffect, useRef, useState } from "react";
import {
  CONTACT_LABEL,
  dateJa,
  FAILURE_REASON,
  failureText,
  rejectionText,
  STAGE_ROW,
} from "../../lib/account/text";
import type { Account, LineageSummary, Overview } from "../../lib/account/types";
import { PRIVATE_REPORT_URL } from "../../lib/site-links";
import styles from "./account.module.css";
import { ConfirmRemoval, type Removal } from "./confirm";
import { NOTICE_TEXT, saveDraft, takeDraft, useAccount, useLoad } from "./context";
import { RequestForm } from "./request-form";
import { href, LoadError, Loading, SignedIn, SignInNeeded, StaleLine } from "./ui";

export const MY_POLL_MS = 5_000;

export function MyScreen() {
  return <SignedIn>{(account) => <MyList account={account} />}</SignedIn>;
}

function MyList({ account }: { account: Account }) {
  const { client } = useAccount();
  const { state, settled, refresh, retry } = useLoad(() => client.overview(), client);
  const building =
    state.phase === "ready" && state.data.lineages.some((l) => l.status.kind === "building");
  const ended = state.phase === "ready" && state.stale === "session_expired";
  // The next read is timed from the end of the last one, so a slow answer is
  // never thrown away by the following poll.
  // biome-ignore lint/correctness/useExhaustiveDependencies: settled restarts the timer.
  useEffect(() => {
    if (!building || ended) return;
    const timer = window.setTimeout(refresh, MY_POLL_MS);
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
  return (
    <>
      <StaleLine kind={state.stale} />
      <Loaded account={account} data={state.data} refresh={refresh} expired={ended} />
    </>
  );
}

function Loaded({
  account,
  data,
  refresh,
  expired,
}: {
  account: Account;
  data: Overview;
  refresh: () => void;
  expired: boolean;
}) {
  const { quota, block, lineages } = data;
  const [formOpen, setFormOpen] = useState(false);
  const [removal, setRemoval] = useState<Removal | null>(null);
  const [message, setMessage] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  // After a removal the row (and its button) is gone: once the dialog has
  // closed, go to the heading.
  const removed = useRef(false);
  useEffect(() => {
    if (removal || !removed.current) return;
    removed.current = false;
    heading.current?.focus();
  }, [removal]);
  // A theme kept over a sign-in or a retry opens the form again.
  useEffect(() => {
    const draft = takeDraft(account.accountNumber);
    if (draft) {
      saveDraft(draft, account.accountNumber);
      setFormOpen(true);
    }
  }, [account.accountNumber]);
  const full = quota.held >= quota.holdLimit;
  const usedUp = quota.remaining === 0;
  const create = (
    <button
      ref={opener}
      type="button"
      className={styles.primary}
      disabled={full}
      onClick={() => setFormOpen(true)}
    >
      新しく作る
    </button>
  );

  const closeForm = () => {
    setFormOpen(false);
    window.setTimeout(() => opener.current?.focus(), 0);
  };

  return (
    <>
      <div className={styles.pageHead}>
        <h1 className={styles.title} ref={heading} tabIndex={-1}>
          自分の家系図
        </h1>
        {!block && !formOpen && !usedUp && (
          <p className={styles.muted}>今月はあと {quota.remaining} 件作れます</p>
        )}
      </div>
      {full && (
        <p className={styles.warn}>
          持てる家系図は {quota.holdLimit} 件までです。新しく作るには、不要なものを消してください。
        </p>
      )}
      {block ? (
        <div className={styles.warn} data-block={block}>
          <p>{rejectionText(block, undefined, quota.limit)}</p>
          {block === "suspended" && (
            <a className={styles.secondary} href={PRIVATE_REPORT_URL} rel="noopener">
              {CONTACT_LABEL}
            </a>
          )}
        </div>
      ) : formOpen ? (
        <RequestForm
          account={account}
          quota={quota}
          expired={expired}
          onChanged={refresh}
          onClose={closeForm}
        />
      ) : (
        <>
          {usedUp && (
            <p className={styles.warn}>
              {rejectionText("user_limit", quota.resetsAt, quota.limit)}
            </p>
          )}
          {lineages.length > 0 && <div className={styles.actions}>{create}</div>}
        </>
      )}
      <p className={message ? styles.flash : "visually-hidden"} role="status">
        {message}
      </p>

      <div id="my-list">
        {lineages.length === 0 ? (
          <div className={styles.card} data-empty>
            <p>
              まだ家系図はありません。気になる研究テーマを入れて、最初の 1
              つを作りましょう。以前作ったものが見えないときは、別の Google
              アカウントでログインしているかもしれません。
            </p>
            <div className={styles.actions}>
              {!block && !formOpen && create}
              <a className={styles.secondary} href={href("/themes/")}>
                見本を見る
              </a>
            </div>
          </div>
        ) : (
          // Roles are spelled out: the phone layout turns the rows into cards
          // with CSS, which would otherwise drop the table semantics.
          // biome-ignore lint/a11y/noRedundantRoles: see above.
          <table className={styles.table} role="table">
            <caption className="visually-hidden">自分の家系図の一覧</caption>
            <thead>
              <tr>
                <th scope="col">テーマ</th>
                <th scope="col">作った日</th>
                <th scope="col">論文の数</th>
                <th scope="col">状態</th>
                <th scope="col">操作</th>
              </tr>
            </thead>
            <tbody>
              {lineages.map((lineage) => (
                <Row key={lineage.id} lineage={lineage} onAsk={setRemoval} />
              ))}
            </tbody>
          </table>
        )}
      </div>

      {removal && (
        <ConfirmRemoval
          removal={removal}
          onClose={() => setRemoval(null)}
          onFailed={refresh}
          onDone={() => {
            setMessage(
              NOTICE_TEXT[removal.kind === "delete" ? "lineage_deleted" : "request_cancelled"],
            );
            removed.current = true;
            setRemoval(null);
            refresh();
          }}
        />
      )}
    </>
  );
}

function statusText({ status }: LineageSummary): string {
  switch (status.kind) {
    case "ready":
      return "できました";
    case "building":
      return STAGE_ROW[status.stage];
    case "failed":
      return "作れませんでした";
    case "blocked":
      return "表示を止めています";
  }
}

function Row({ lineage, onAsk }: { lineage: LineageSummary; onAsk: (r: Removal) => void }) {
  const { status, theme } = lineage;
  const view = href(`/my/lineage/?id=${encodeURIComponent(lineage.id)}`);
  const building = status.kind === "building";
  const remove = (
    <button
      type="button"
      className={styles.secondary}
      aria-label={`「${theme}」を${building ? "取り消す" : "消す"}`}
      onClick={(e) => {
        e.currentTarget.closest("details")?.removeAttribute("open");
        onAsk({ kind: building ? "cancel" : "delete", lineage });
      }}
    >
      {building ? "取り消す" : "消す"}
    </button>
  );
  return (
    <tr data-lineage={lineage.id} data-status={status.kind}>
      <th scope="row" className={styles.theme}>
        {theme}
      </th>
      <td data-label="作った日">{dateJa(lineage.createdAt)} 作成</td>
      <td data-label="論文の数" data-none={status.kind !== "ready" || undefined}>
        {status.kind === "ready" ? `${status.paperCount} 論文` : "—"}
      </td>
      <td data-label="状態">
        {statusText(lineage)}
        {status.kind === "failed" && (
          <span className={styles.rowDetail}>
            {failureText(status.counted)}理由: {FAILURE_REASON[status.reason]}
          </span>
        )}
      </td>
      <td className={styles.rowActions}>
        <a
          className={styles.primary}
          href={view}
          aria-label={`「${theme}」を${status.kind === "ready" ? "見る" : "開く"}`}
        >
          {status.kind === "ready" ? "見る" : "開く"}
        </a>
        <span className={styles.wide}>{remove}</span>
        <details
          className={styles.more}
          onKeyDown={(e) => {
            if (e.key !== "Escape") return;
            e.currentTarget.removeAttribute("open");
            e.currentTarget.querySelector("summary")?.focus();
          }}
        >
          <summary aria-label={`「${theme}」の操作`}>…</summary>
          {remove}
        </details>
      </td>
    </tr>
  );
}
