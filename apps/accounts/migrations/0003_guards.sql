-- 設計 58 §5.7「REPLACE の守り」。trigger だけで、表と行は変えない。
-- REPLACE は、番号が同じほかの行を黙って消す（recursive_triggers が切れていると DELETE の trigger も
-- 動かない）。消される前に動く BEFORE INSERT / BEFORE UPDATE で断る。
-- NEW.rowid は、番号を書かない INSERT では -1 になり、どの行とも重ならない

-- アカウントを番号で消さない（管理者だけは、0001 の admin_no_replace も断っている）
CREATE TRIGGER user_no_replace BEFORE INSERT ON users
WHEN EXISTS (SELECT 1 FROM users WHERE id = NEW.id OR account_no = NEW.account_no)
BEGIN SELECT RAISE(ABORT, 'row_exists'); END;

-- 依頼を、別のアカウントから取らない・移さない
CREATE TRIGGER request_no_take BEFORE INSERT ON requests WHEN EXISTS (
  SELECT 1 FROM requests WHERE (id = NEW.id OR lineage_id = NEW.lineage_id) AND user_id <> NEW.user_id)
BEGIN SELECT RAISE(ABORT, 'request_owner_is_fixed'); END;
CREATE TRIGGER request_owner_fixed BEFORE UPDATE OF id, lineage_id, user_id ON requests
WHEN NEW.id <> OLD.id OR NEW.lineage_id <> OLD.lineage_id OR NEW.user_id <> OLD.user_id
BEGIN SELECT RAISE(ABORT, 'request_owner_is_fixed'); END;

-- 復元の控えと、止める一覧。seq は rowid・_rowid_・oid の名前でも書けて、その時 UPDATE OF seq は動かない。
-- だから全部の UPDATE で見る
CREATE TRIGGER deletions_no_replace BEFORE INSERT ON deletions
WHEN EXISTS (SELECT 1 FROM deletions WHERE seq = NEW.seq)
BEGIN SELECT RAISE(ABORT, 'row_exists'); END;
CREATE TRIGGER deletions_seq_fixed BEFORE UPDATE ON deletions WHEN NEW.seq <> OLD.seq
BEGIN SELECT RAISE(ABORT, 'row_key_is_fixed'); END;
CREATE TRIGGER item_block_no_replace BEFORE INSERT ON item_blocks
WHEN EXISTS (SELECT 1 FROM item_blocks WHERE seq = NEW.seq)
BEGIN SELECT RAISE(ABORT, 'row_exists'); END;
-- 控えには行の番号が無い。同じ論文・範囲・受付の番号で効いている止めは 1 つだけにし、その間は行を足さず、
-- 解いた行は変えない。控えの最後の値が、いつも今の状態になる。もう一度止める時は新しい行を足す
CREATE TRIGGER item_block_one_active BEFORE INSERT ON item_blocks WHEN EXISTS (
  SELECT 1 FROM item_blocks WHERE item_key = NEW.item_key AND scope = NEW.scope AND ref = NEW.ref
    AND lifted_at IS NULL)
BEGIN SELECT RAISE(ABORT, 'row_exists'); END;
CREATE TRIGGER item_block_key_fixed BEFORE UPDATE ON item_blocks
WHEN NEW.seq <> OLD.seq OR NEW.item_key <> OLD.item_key OR NEW.scope <> OLD.scope OR NEW.ref <> OLD.ref
  OR (OLD.lifted_at IS NOT NULL AND NEW.lifted_at IS NOT OLD.lifted_at)
BEGIN SELECT RAISE(ABORT, 'row_key_is_fixed'); END;

-- 自分の家系図でも、REPLACE では控えが残らず、前の結果に「持ち主がいない」印も付かない（掃除されない）
CREATE TRIGGER lineage_no_replace BEFORE INSERT ON lineages WHEN EXISTS (
  SELECT 1 FROM lineages WHERE user_id = NEW.user_id AND (id = NEW.id OR result_id = NEW.result_id))
BEGIN SELECT RAISE(ABORT, 'row_exists'); END;
CREATE TRIGGER lineage_no_replace_update BEFORE UPDATE OF result_id ON lineages WHEN EXISTS (
  SELECT 1 FROM lineages WHERE user_id = NEW.user_id AND result_id = NEW.result_id AND id <> OLD.id)
BEGIN SELECT RAISE(ABORT, 'row_exists'); END;

CREATE TRIGGER charge_no_replace BEFORE INSERT ON charges
WHEN EXISTS (SELECT 1 FROM charges WHERE id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'row_exists'); END;
-- 件数は、だれの・どの月の・何の分かを変えない。人のハッシュだけは、鍵の版を
-- 登録済みの新しい版へ上げる時に、一緒に変わる
CREATE TRIGGER charge_key_fixed BEFORE UPDATE OF id, provider, subject_hash, key_version, month, kind ON charges
WHEN NEW.id <> OLD.id OR NEW.provider <> OLD.provider OR NEW.month <> OLD.month OR NEW.kind <> OLD.kind
  OR ((NEW.subject_hash <> OLD.subject_hash OR NEW.key_version <> OLD.key_version)
    AND (NEW.key_version <= OLD.key_version
      OR NOT EXISTS (SELECT 1 FROM hash_keys WHERE key_version = NEW.key_version)))
BEGIN SELECT RAISE(ABORT, 'row_key_is_fixed'); END;
-- 戻した件数は、もう使わない。spent から released へは動ける（何も始まらずに終わったと台帳が答えた時、#1203）
CREATE TRIGGER charge_stays_released BEFORE UPDATE OF state ON charges
WHEN OLD.state = 'released' AND NEW.state <> 'released'
BEGIN SELECT RAISE(ABORT, 'charge_is_released'); END;

-- blocks の INSERT は断れない: 停止と上限は ON CONFLICT DO UPDATE で書き、trigger からは REPLACE と
-- 見分けられない。どちらの形でも控え（deletions）には残る
CREATE TRIGGER block_key_fixed BEFORE UPDATE OF provider, subject_hash ON blocks
WHEN NEW.provider <> OLD.provider OR NEW.subject_hash <> OLD.subject_hash
BEGIN SELECT RAISE(ABORT, 'row_key_is_fixed'); END;

-- ここから下は、行の番号（rowid）を持つ表。UPDATE OF に rowid は書けないので、全部の UPDATE で見る
CREATE TRIGGER session_no_replace BEFORE INSERT ON sessions
WHEN EXISTS (SELECT 1 FROM sessions WHERE rowid = NEW.rowid OR token_hash = NEW.token_hash)
BEGIN SELECT RAISE(ABORT, 'row_exists'); END;
CREATE TRIGGER session_key_fixed BEFORE UPDATE ON sessions
WHEN NEW.rowid <> OLD.rowid OR NEW.token_hash <> OLD.token_hash
BEGIN SELECT RAISE(ABORT, 'row_key_is_fixed'); END;
CREATE TRIGGER auth_flow_no_replace BEFORE INSERT ON auth_flows
WHEN EXISTS (SELECT 1 FROM auth_flows WHERE rowid = NEW.rowid OR flow_hash = NEW.flow_hash)
BEGIN SELECT RAISE(ABORT, 'row_exists'); END;
CREATE TRIGGER auth_flow_key_fixed BEFORE UPDATE ON auth_flows
WHEN NEW.rowid <> OLD.rowid OR NEW.flow_hash <> OLD.flow_hash
BEGIN SELECT RAISE(ABORT, 'row_key_is_fixed'); END;
CREATE TRIGGER result_no_replace BEFORE INSERT ON results
WHEN EXISTS (SELECT 1 FROM results WHERE rowid = NEW.rowid OR id = NEW.id OR manifest_key = NEW.manifest_key)
BEGIN SELECT RAISE(ABORT, 'row_exists'); END;
CREATE TRIGGER result_key_fixed BEFORE UPDATE ON results
WHEN NEW.rowid <> OLD.rowid OR NEW.id <> OLD.id OR NEW.manifest_key <> OLD.manifest_key
BEGIN SELECT RAISE(ABORT, 'row_key_is_fixed'); END;
-- result_id と item_key が同じ INSERT は断らない: 完成の知らせが 2 回来た時の ON CONFLICT DO NOTHING で、
-- 消える行と入る行は同じ中身
CREATE TRIGGER result_item_no_replace BEFORE INSERT ON result_items
WHEN EXISTS (SELECT 1 FROM result_items WHERE rowid = NEW.rowid)
BEGIN SELECT RAISE(ABORT, 'row_exists'); END;
CREATE TRIGGER result_item_key_fixed BEFORE UPDATE ON result_items
WHEN NEW.rowid <> OLD.rowid OR NEW.result_id <> OLD.result_id OR NEW.item_key <> OLD.item_key
BEGIN SELECT RAISE(ABORT, 'row_key_is_fixed'); END;
CREATE TRIGGER passkey_no_replace BEFORE INSERT ON admin_passkeys
WHEN EXISTS (SELECT 1 FROM admin_passkeys WHERE rowid = NEW.rowid OR credential_id = NEW.credential_id)
BEGIN SELECT RAISE(ABORT, 'row_exists'); END;
CREATE TRIGGER passkey_key_fixed BEFORE UPDATE ON admin_passkeys
WHEN NEW.rowid <> OLD.rowid OR NEW.credential_id <> OLD.credential_id
BEGIN SELECT RAISE(ABORT, 'row_key_is_fixed'); END;
CREATE TRIGGER enroll_code_no_replace BEFORE INSERT ON admin_enroll_codes
WHEN EXISTS (SELECT 1 FROM admin_enroll_codes WHERE rowid = NEW.rowid OR code_hash = NEW.code_hash)
BEGIN SELECT RAISE(ABORT, 'row_exists'); END;
CREATE TRIGGER enroll_code_key_fixed BEFORE UPDATE ON admin_enroll_codes
WHEN NEW.rowid <> OLD.rowid OR NEW.code_hash <> OLD.code_hash
BEGIN SELECT RAISE(ABORT, 'row_key_is_fixed'); END;
CREATE TRIGGER admin_session_no_replace BEFORE INSERT ON admin_sessions
WHEN EXISTS (SELECT 1 FROM admin_sessions WHERE rowid = NEW.rowid OR token_hash = NEW.token_hash)
BEGIN SELECT RAISE(ABORT, 'row_exists'); END;
CREATE TRIGGER admin_session_key_fixed BEFORE UPDATE ON admin_sessions
WHEN NEW.rowid <> OLD.rowid OR NEW.token_hash <> OLD.token_hash
BEGIN SELECT RAISE(ABORT, 'row_key_is_fixed'); END;
CREATE TRIGGER report_no_replace BEFORE INSERT ON reports
WHEN EXISTS (SELECT 1 FROM reports WHERE rowid = NEW.rowid OR id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'row_exists'); END;
CREATE TRIGGER report_key_fixed BEFORE UPDATE ON reports
WHEN NEW.rowid <> OLD.rowid OR NEW.id <> OLD.id
BEGIN SELECT RAISE(ABORT, 'row_key_is_fixed'); END;
CREATE TRIGGER admin_view_no_replace BEFORE INSERT ON admin_views
WHEN EXISTS (SELECT 1 FROM admin_views WHERE rowid = NEW.rowid OR id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'row_exists'); END;
CREATE TRIGGER admin_view_key_fixed BEFORE UPDATE ON admin_views
WHEN NEW.rowid <> OLD.rowid OR NEW.id <> OLD.id
BEGIN SELECT RAISE(ABORT, 'row_key_is_fixed'); END;
