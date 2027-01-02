"use client";

/** 「消す」 and 「取り消す」 of one lineage, asked first. */
import { useEffect, useRef, useState } from "react";
import type { AccountError, LineageSummary } from "../../lib/account/types";
import styles from "./account.module.css";
import { errorKind, useAccount } from "./context";
import { ActionError, Dialog } from "./ui";

export type Removal = { kind: "delete" | "cancel"; lineage: LineageSummary };

export function ConfirmRemoval({
  removal,
  onClose,
  onDone,
  onFailed,
}: {
  removal: Removal;
  onClose: () => void;
  onDone: () => void;
  /** It may have happened all the same: read the state again. */
  onFailed: () => void;
}) {
  const { client } = useAccount();
  const [failed, setFailed] = useState<AccountError["kind"] | null>(null);
  const [busy, setBusy] = useState(false);
  const { kind, lineage } = removal;
  // An ended session cannot remove anything: only ログイン and やめる are left.
  const expired = failed === "session_expired";
  const back = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (expired) back.current?.focus();
  }, [expired]);
  const started =
    lineage.status.kind === "building" &&
    lineage.status.stage !== "accepted" &&
    lineage.status.stage !== "queued";

  async function run() {
    setBusy(true);
    setFailed(null);
    try {
      if (kind === "delete") await client.deleteLineage(lineage.id);
      else await client.cancelRequest(lineage.id);
      onDone();
    } catch (e) {
      setFailed(errorKind(e));
      setBusy(false);
      onFailed();
    }
  }

  return (
    <Dialog
      title={
        kind === "delete"
          ? `「${lineage.theme}」を消しますか？`
          : `「${lineage.theme}」の作成を取り消しますか？`
      }
      onClose={onClose}
    >
      <p>
        {kind === "delete"
          ? "元に戻せません。今月の件数は戻りません。"
          : started
            ? "作成は始まっているので、今月の件数は戻りません。"
            : "まだ始まっていないので、今月の件数は戻ります。"}
      </p>
      {failed && <ActionError kind={failed} />}
      <div className={styles.dialogActions}>
        <button
          ref={back}
          type="button"
          className={styles.secondary}
          onClick={onClose}
          data-initial
        >
          やめる
        </button>
        {!expired && (
          <button type="button" className={styles.primary} onClick={run} disabled={busy}>
            {kind === "delete" ? "消す" : "取り消す"}
          </button>
        )}
      </div>
    </Dialog>
  );
}
