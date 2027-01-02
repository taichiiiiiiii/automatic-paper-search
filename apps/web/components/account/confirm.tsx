"use client";

/** 「消す」 and 「取り消す」 of one lineage, asked first. */
import { useState } from "react";
import { NETWORK_TEXT } from "../../lib/account/text";
import type { LineageSummary } from "../../lib/account/types";
import styles from "./account.module.css";
import { useAccount } from "./context";
import { Dialog } from "./ui";

export type Removal = { kind: "delete" | "cancel"; lineage: LineageSummary };

export function ConfirmRemoval({
  removal,
  onClose,
  onDone,
}: {
  removal: Removal;
  onClose: () => void;
  onDone: () => void;
}) {
  const { client } = useAccount();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const { kind, lineage } = removal;
  const started =
    lineage.status.kind === "building" &&
    lineage.status.stage !== "accepted" &&
    lineage.status.stage !== "queued";

  async function run() {
    setBusy(true);
    setFailed(false);
    try {
      if (kind === "delete") await client.deleteLineage(lineage.id);
      else await client.cancelRequest(lineage.id);
      onDone();
    } catch {
      setFailed(true);
      setBusy(false);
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
      {failed && (
        <p className={styles.error} role="alert">
          {NETWORK_TEXT}
        </p>
      )}
      <div className={styles.dialogActions}>
        <button type="button" className={styles.secondary} onClick={onClose} data-initial>
          やめる
        </button>
        <button type="button" className={styles.primary} onClick={run} disabled={busy}>
          {kind === "delete" ? "消す" : "取り消す"}
        </button>
      </div>
    </Dialog>
  );
}
