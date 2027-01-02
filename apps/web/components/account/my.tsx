"use client";

/** 自分の家系図: the list, the request form and what to show without one. */
import { useEffect, useRef, useState } from "react";
import {
  dateJa,
  FAILURE_REASON,
  failureText,
  rejectionText,
  STAGE_ROW,
} from "../../lib/account/text";
import type { LineageSummary, Overview } from "../../lib/account/types";
import { PRIVATE_REPORT_URL } from "../../lib/site-links";
import styles from "./account.module.css";
import { ConfirmRemoval, type Removal } from "./confirm";
import { NOTICE_TEXT, saveDraft, takeDraft, useAccount, useLoad } from "./context";
import { RequestForm } from "./request-form";
import { href, LoadError, Loading, SignedIn, SignInNeeded } from "./ui";

export const MY_POLL_MS = 5_000;

export function MyScreen() {
  return <SignedIn>{() => <MyList />}</SignedIn>;
}

function MyList() {
  const { client } = useAccount();
  const { state, refresh, retry } = useLoad(() => client.overview(), client);
  const building =
    state.phase === "ready" && state.data.lineages.some((l) => l.status.kind === "building");
  useEffect(() => {
    if (!building) return;
    const timer = window.setInterval(refresh, MY_POLL_MS);
    return () => window.clearInterval(timer);
  }, [building, refresh]);

  if (state.phase === "loading") return <Loading />;
  if (state.phase === "error") {
    return state.kind === "session_expired" ? (
      <SignInNeeded expired />
    ) : (
      <LoadError onRetry={retry} />
    );
  }
  return <Loaded data={state.data} refresh={refresh} />;
}

function Loaded({ data, refresh }: { data: Overview; refresh: () => void }) {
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
    const draft = takeDraft();
    if (draft) {
      saveDraft(draft);
      setFormOpen(true);
    }
  }, []);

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
        {!block && <p className={styles.muted}>今月はあと {quota.remaining} 件作れます</p>}
      </div>
      {block ? (
        <div className={styles.warn} data-block={block}>
          <p>{rejectionText(block, undefined, quota.limit)}</p>
          {block === "suspended" && (
            <a className={styles.secondary} href={PRIVATE_REPORT_URL} rel="noopener">
              問い合わせ
            </a>
          )}
        </div>
      ) : formOpen ? (
        <RequestForm quota={quota} onChanged={refresh} onClose={closeForm} />
      ) : (
        <>
          {quota.remaining === 0 && (
            <p className={styles.warn}>
              {rejectionText("user_limit", quota.resetsAt, quota.limit)}
            </p>
          )}
          {lineages.length > 0 && (
            <div className={styles.actions}>
              <button
                ref={opener}
                type="button"
                className={styles.primary}
                onClick={() => setFormOpen(true)}
              >
                新しく作る
              </button>
            </div>
          )}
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
              {!block && !formOpen && (
                <button
                  ref={opener}
                  type="button"
                  className={styles.primary}
                  onClick={() => setFormOpen(true)}
                >
                  新しく作る
                </button>
              )}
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
      {quota.held >= quota.holdLimit && (
        <p className={styles.warn}>
          持てる家系図は {quota.holdLimit} 件までです。新しく作るには、不要なものを消してください。
        </p>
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
      <td data-label="論文の数">{status.kind === "ready" ? `${status.paperCount} 論文` : "—"}</td>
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
