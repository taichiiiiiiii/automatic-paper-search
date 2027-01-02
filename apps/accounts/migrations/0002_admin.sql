-- 設計 58 §5.7「管理の表」。使う口は PR 9a まで無い。
CREATE TABLE admin_passkeys (
  credential_id TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  public_key    TEXT NOT NULL,
  sign_count    INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL
) STRICT;
CREATE TABLE admin_enroll_codes (                   -- 画面の外で出す 1 回きりの登録コード
  code_hash  TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  used_at    INTEGER
) STRICT;
CREATE TABLE admin_sessions (                       -- ふつうのセッションが消えると一緒に消える
  token_hash   TEXT PRIMARY KEY,
  session_hash TEXT NOT NULL REFERENCES sessions(token_hash) ON DELETE CASCADE,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  last_used_at INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL
) STRICT;
CREATE TABLE reports (                              -- 本人からの不具合の報告
  id         TEXT PRIMARY KEY,
  lineage_id TEXT NOT NULL REFERENCES lineages(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  closed_at  INTEGER
) STRICT;
CREATE TABLE admin_views (                          -- 中身を開く許し（1 件・30 分）
  id         TEXT PRIMARY KEY,
  admin_id   TEXT NOT NULL,
  result_id  TEXT NOT NULL REFERENCES results(id) ON DELETE CASCADE,
  lineage_id TEXT REFERENCES lineages(id) ON DELETE CASCADE,  -- 不具合の報告の時だけ
  reason     TEXT NOT NULL CHECK (reason IN ('takedown','report')),
  ref        TEXT NOT NULL,
  opened_at  INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  CHECK (reason <> 'report' OR lineage_id IS NOT NULL)
) STRICT;
CREATE TABLE admin_audit (                          -- 外部キーは付けない（相手が消えても残す）
  seq    INTEGER PRIMARY KEY AUTOINCREMENT,
  at     INTEGER NOT NULL,
  actor  TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT,
  reason TEXT,
  before TEXT,
  after  TEXT,
  result TEXT NOT NULL CHECK (result IN ('started','ok','refused','failed'))
) STRICT;
CREATE TRIGGER audit_no_update BEFORE UPDATE ON admin_audit
BEGIN SELECT RAISE(ABORT, 'audit_is_append_only'); END;
CREATE TRIGGER audit_keep_year BEFORE DELETE ON admin_audit
WHEN OLD.at > unixepoch() - 366 * 86400
BEGIN SELECT RAISE(ABORT, 'audit_is_append_only'); END;
CREATE TRIGGER audit_no_replace BEFORE INSERT ON admin_audit
WHEN EXISTS (SELECT 1 FROM admin_audit WHERE seq = NEW.seq)
BEGIN SELECT RAISE(ABORT, 'audit_is_append_only'); END;
