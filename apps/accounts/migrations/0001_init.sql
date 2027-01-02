-- 設計 58 §5.7「最初の表」。一度どこかの D1 に当てたら直さず、次の番号で直す（§5.8）。
-- 時刻は全部 UTC の秒。ID は 128 bit の乱数（文字）
CREATE TABLE users (
  id               TEXT PRIMARY KEY,
  account_no       TEXT NOT NULL UNIQUE,            -- 問い合わせ用。ログインには使えない
  display_name     TEXT NOT NULL DEFAULT '利用者' CHECK (length(display_name) BETWEEN 1 AND 20),
  role             TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user','admin')),
  notice_version   INTEGER NOT NULL,                -- 同意した説明文の版
  created_at       INTEGER NOT NULL,
  last_login_month TEXT NOT NULL                    -- '2027-02'
) STRICT, WITHOUT ROWID;                            -- 行の番号を指した REPLACE で、最後の管理者を消されないように

CREATE TABLE hash_keys (                            -- 鍵そのものは置かない
  key_version INTEGER PRIMARY KEY,
  check_value TEXT NOT NULL,                        -- 決まった文を鍵でハッシュした値
  created_at  INTEGER NOT NULL
) STRICT;

CREATE TABLE identities (                           -- ログインの方法。後から足せる
  provider     TEXT NOT NULL,                       -- 'google'
  subject_hash TEXT NOT NULL,                       -- HMAC-SHA256。元の番号は置かない
  key_version  INTEGER NOT NULL REFERENCES hash_keys(key_version),
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (provider, subject_hash)
) STRICT, WITHOUT ROWID;                            -- 行の番号を指した REPLACE で消されないように
CREATE INDEX identities_user ON identities(user_id);

CREATE TABLE sessions (
  token_hash    TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at    INTEGER NOT NULL,
  last_seen_day TEXT NOT NULL,
  expires_at    INTEGER NOT NULL
) STRICT;
CREATE INDEX sessions_user ON sessions(user_id);
CREATE INDEX sessions_expiry ON sessions(expires_at);

CREATE TABLE auth_flows (                           -- 確かめの途中。1 回で使い切る
  flow_hash     TEXT PRIMARY KEY,                   -- cookie の番号のハッシュ
  purpose       TEXT NOT NULL CHECK (purpose IN
    ('login','signup','delete','relink','admin_enter','admin_step_up','admin_enroll')),
  session_hash  TEXT REFERENCES sessions(token_hash) ON DELETE CASCADE,
  operation     TEXT,                               -- 確かめ直しが効く、ただ 1 つの操作と相手
  state_hash    TEXT,
  nonce         TEXT,
  pkce_verifier TEXT,
  challenge     TEXT,                               -- パスキー用
  provider      TEXT,                               -- 確かめ終えた人（signup で使う）
  subject_hash  TEXT,
  key_version   INTEGER,
  expires_at    INTEGER NOT NULL,
  used_at       INTEGER,
  CHECK (purpose IN ('login','signup') OR session_hash IS NOT NULL),
  CHECK (purpose <> 'admin_step_up' OR operation IS NOT NULL)
) STRICT;
CREATE INDEX auth_flows_expiry ON auth_flows(expires_at);

CREATE TABLE results (                              -- できた家系図の 1 つの版。だれの物かは書かない
  id            TEXT PRIMARY KEY,
  theme_key     TEXT NOT NULL,
  theme         TEXT NOT NULL,                      -- 正規の題名。本人の入力は書かない
  stage         TEXT NOT NULL CHECK (stage IN ('first','quick','expanded')),
  rules_version TEXT NOT NULL,
  manifest_key  TEXT NOT NULL,                      -- R2 の目録。画面には渡さない
  manifest_sha  TEXT NOT NULL,
  papers        INTEGER NOT NULL,
  state         TEXT NOT NULL CHECK (state IN ('ready','stopped')),
  built_at      INTEGER NOT NULL,
  blocks_seen   INTEGER NOT NULL,                   -- 作る時に見た item_blocks の最後の番号
  unowned_since INTEGER DEFAULT (unixepoch())       -- 持ち主が付くまでは「いない」
) STRICT;
CREATE UNIQUE INDEX results_manifest ON results(manifest_key);  -- 2 つの結果が同じファイルを指さない
CREATE INDEX results_reuse ON results(theme_key, rules_version, built_at);
CREATE INDEX results_unowned ON results(unowned_since);

CREATE TABLE result_items (                         -- 削除の依頼から結果を探す
  result_id TEXT NOT NULL REFERENCES results(id) ON DELETE CASCADE,
  item_key  TEXT NOT NULL,                          -- 'paper:…' か 'author:…'
  PRIMARY KEY (result_id, item_key)
) STRICT;
CREATE INDEX result_items_key ON result_items(item_key);

CREATE TABLE item_blocks (                          -- 論文・著者ごとの止める一覧
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  item_key   TEXT NOT NULL,
  scope      TEXT NOT NULL CHECK (scope IN ('all','quote')),  -- 全部か、引用文だけ
  ref        TEXT NOT NULL,                         -- 受付の番号
  created_at INTEGER NOT NULL,
  lifted_at  INTEGER
) STRICT;
CREATE INDEX item_blocks_key ON item_blocks(item_key);

CREATE TABLE lineages (                             -- 持ち主と結果を結ぶ、ただ 1 つの表
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  result_id  TEXT NOT NULL REFERENCES results(id) ON DELETE RESTRICT,
  title      TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (user_id, result_id)
) STRICT, WITHOUT ROWID;                            -- 行の番号を指した REPLACE で、他人の行を消されないように
CREATE INDEX lineages_result ON lineages(result_id);

CREATE TABLE requests (
  id         TEXT PRIMARY KEY,                      -- charges と台帳の番号。画面には渡さない
  lineage_id TEXT NOT NULL UNIQUE,                  -- 画面の URL の番号。できた家系図の id になる
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  build_id   TEXT,                                  -- 同じ生成を 2 人で待てる
  theme_key  TEXT NOT NULL,
  title      TEXT NOT NULL,
  state      TEXT NOT NULL CHECK (state IN ('waiting','building','failed','cancelled')),
  reason     TEXT,                                  -- 符号だけ
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (lineage_id <> id),                         -- 件数の記録から家系図をたどれないように
  CHECK (build_id IS NULL OR instr(build_id, substr(id, 9)) = 0)  -- 生成の番号からも。9 文字目から = private- の後
) STRICT, WITHOUT ROWID;                            -- lineages と同じ
CREATE UNIQUE INDEX requests_one_open ON requests(user_id) WHERE state IN ('waiting','building');
CREATE INDEX requests_build ON requests(build_id);
CREATE INDEX requests_queue ON requests(state, created_at);

CREATE TABLE charges (                              -- 1 件 1 行。退会しても翌月末まで残す
  id           TEXT PRIMARY KEY,                    -- 依頼の番号
  provider     TEXT NOT NULL,
  subject_hash TEXT NOT NULL,
  key_version  INTEGER NOT NULL,
  month        TEXT NOT NULL,                       -- 数えた月。戻す時もこの月
  kind         TEXT NOT NULL CHECK (kind IN ('build','reuse')),
  state        TEXT NOT NULL CHECK (state IN ('held','spent','refunded','released')),
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
) STRICT, WITHOUT ROWID;                            -- 行の順番から、結果との結びつきが分からないように
CREATE INDEX charges_month ON charges(provider, subject_hash, month, kind, state);

CREATE TABLE blocks (                               -- 停止と 1 人の上限は、ここが正。退会しても残す
  provider     TEXT NOT NULL,
  subject_hash TEXT NOT NULL,
  key_version  INTEGER NOT NULL,
  suspended_at INTEGER,
  month_limit  INTEGER CHECK (month_limit >= 0),    -- NULL = 全体の既定。天井はコード
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (provider, subject_hash)
) STRICT, WITHOUT ROWID;                            -- 行の番号を指した REPLACE で、停止を消されないように

CREATE TABLE settings (
  only_row           INTEGER PRIMARY KEY CHECK (only_row = 1),
  accepting          INTEGER NOT NULL DEFAULT 0 CHECK (accepting IN (0,1)),
  month_cap          INTEGER NOT NULL DEFAULT 10 CHECK (month_cap >= 0),      -- 天井はコード
  default_user_limit INTEGER NOT NULL DEFAULT 3 CHECK (default_user_limit >= 0)
) STRICT;
INSERT INTO settings (only_row) VALUES (1);         -- 初めは受付を閉じておく

CREATE TABLE deletions (                            -- 復元の後に当て直すための控え（§5.9）
  seq       INTEGER PRIMARY KEY AUTOINCREMENT,
  kind      TEXT NOT NULL CHECK (kind IN
    ('user','lineage','role_removed','block_set','result_state','item_block')),
  target_id TEXT NOT NULL,
  value     TEXT,                                   -- 変えた後の値。解除も残る
  at        INTEGER NOT NULL,
  copied_at INTEGER                                 -- R2 に写した時刻
) STRICT;

-- 持ち主がいなくなった結果に印を付け、戻ったら外す
CREATE TRIGGER lineage_gone AFTER DELETE ON lineages
WHEN NOT EXISTS (SELECT 1 FROM lineages WHERE result_id = OLD.result_id)
BEGIN UPDATE results SET unowned_since = unixepoch() WHERE id = OLD.result_id; END;
CREATE TRIGGER lineage_added AFTER INSERT ON lineages
BEGIN UPDATE results SET unowned_since = NULL WHERE id = NEW.result_id; END;

CREATE TRIGGER lineage_moved AFTER UPDATE OF result_id ON lineages WHEN NEW.result_id <> OLD.result_id
BEGIN
  UPDATE results SET unowned_since = NULL WHERE id = NEW.result_id;
  UPDATE results SET unowned_since = unixepoch() WHERE id = OLD.result_id
    AND NOT EXISTS (SELECT 1 FROM lineages WHERE result_id = OLD.result_id);
END;

-- 家系図を、別のアカウントへ移さない
CREATE TRIGGER lineage_owner_fixed BEFORE UPDATE OF id, user_id ON lineages
WHEN NEW.id <> OLD.id OR NEW.user_id <> OLD.user_id
BEGIN SELECT RAISE(ABORT, 'lineage_owner_is_fixed'); END;
CREATE TRIGGER lineage_no_take BEFORE INSERT ON lineages
WHEN EXISTS (SELECT 1 FROM lineages WHERE id = NEW.id AND user_id <> NEW.user_id)
BEGIN SELECT RAISE(ABORT, 'lineage_owner_is_fixed'); END;
-- 同じテーマの依頼が開いている人に、別の番号の家系図を足さない。待つ画面の番号が使えなくなる
CREATE TRIGGER lineage_not_beside_request BEFORE INSERT ON lineages WHEN EXISTS (
  SELECT 1 FROM requests w JOIN results r ON r.id = NEW.result_id
  WHERE w.user_id = NEW.user_id AND w.theme_key = r.theme_key
    AND w.state IN ('waiting','building') AND w.lineage_id <> NEW.id)
BEGIN SELECT RAISE(ABORT, 'request_is_open'); END;

-- 復元の控えは、コードではなく表の決まりで書く。書き忘れが起きない
CREATE TRIGGER log_user_gone AFTER DELETE ON users
BEGIN INSERT INTO deletions(kind, target_id, at) VALUES ('user', OLD.id, unixepoch()); END;
CREATE TRIGGER log_lineage_gone AFTER DELETE ON lineages
BEGIN INSERT INTO deletions(kind, target_id, at) VALUES ('lineage', OLD.id, unixepoch()); END;
CREATE TRIGGER log_role_removed AFTER UPDATE OF role ON users WHEN OLD.role = 'admin' AND NEW.role <> 'admin'
BEGIN INSERT INTO deletions(kind, target_id, at) VALUES ('role_removed', OLD.id, unixepoch()); END;
CREATE TRIGGER log_result_state AFTER UPDATE OF state ON results WHEN NEW.state <> OLD.state
BEGIN INSERT INTO deletions(kind, target_id, value, at) VALUES ('result_state', NEW.id, NEW.state, unixepoch()); END;
CREATE TRIGGER log_block_new AFTER INSERT ON blocks
BEGIN INSERT INTO deletions(kind, target_id, value, at) VALUES ('block_set',
  NEW.provider || ':' || NEW.key_version || ':' || NEW.subject_hash,
  json_object('suspended_at', NEW.suspended_at, 'month_limit', NEW.month_limit), unixepoch()); END;
CREATE TRIGGER log_block_change AFTER UPDATE OF suspended_at, month_limit ON blocks
BEGIN INSERT INTO deletions(kind, target_id, value, at) VALUES ('block_set',
  NEW.provider || ':' || NEW.key_version || ':' || NEW.subject_hash,
  json_object('suspended_at', NEW.suspended_at, 'month_limit', NEW.month_limit), unixepoch()); END;
CREATE TRIGGER log_item_block_new AFTER INSERT ON item_blocks
BEGIN INSERT INTO deletions(kind, target_id, value, at) VALUES ('item_block', NEW.item_key,
  json_object('scope', NEW.scope, 'ref', NEW.ref, 'lifted_at', NEW.lifted_at), unixepoch()); END;
CREATE TRIGGER log_item_block_lift AFTER UPDATE OF lifted_at ON item_blocks
BEGIN INSERT INTO deletions(kind, target_id, value, at) VALUES ('item_block', NEW.item_key,
  json_object('scope', NEW.scope, 'ref', NEW.ref, 'lifted_at', NEW.lifted_at), unixepoch()); END;

-- 退会した日から 12 か月を数え直す。秒を残すと、同じ時に持ち主を失った結果と結びつく
CREATE TRIGGER block_keep AFTER DELETE ON identities
BEGIN UPDATE blocks SET updated_at = unixepoch('now', 'start of day')
  WHERE provider = OLD.provider AND subject_hash = OLD.subject_hash; END;

-- 管理者は、先に役を外さないと消せない。最後の 1 人の役は外せない
CREATE TRIGGER admin_no_delete BEFORE DELETE ON users WHEN OLD.role = 'admin'
BEGIN SELECT RAISE(ABORT, 'admin_cannot_be_deleted'); END;
CREATE TRIGGER admin_keep_one BEFORE UPDATE OF role ON users
WHEN OLD.role = 'admin' AND NEW.role <> 'admin'
 AND (SELECT count(*) FROM users WHERE role = 'admin') <= 1
BEGIN SELECT RAISE(ABORT, 'last_admin'); END;
CREATE TRIGGER admin_no_replace BEFORE INSERT ON users
WHEN EXISTS (SELECT 1 FROM users WHERE role = 'admin' AND (id = NEW.id OR account_no = NEW.account_no))
BEGIN SELECT RAISE(ABORT, 'admin_cannot_be_deleted'); END;
CREATE TRIGGER user_ids_fixed BEFORE UPDATE OF id, account_no ON users
WHEN NEW.id <> OLD.id OR NEW.account_no <> OLD.account_no
BEGIN SELECT RAISE(ABORT, 'user_ids_are_fixed'); END;
-- ログインの方法を、別のアカウントへ付け替えない
CREATE TRIGGER identity_owner_fixed BEFORE UPDATE OF user_id ON identities WHEN NEW.user_id <> OLD.user_id
BEGIN SELECT RAISE(ABORT, 'identity_owner_is_fixed'); END;
-- REPLACE は前の行を黙って消す（recursive_triggers が切れていると DELETE の trigger も動かない）。
-- だから、消される前に動く BEFORE INSERT / BEFORE UPDATE で断る
CREATE TRIGGER identity_no_take BEFORE INSERT ON identities WHEN EXISTS (
  SELECT 1 FROM identities WHERE provider = NEW.provider AND subject_hash = NEW.subject_hash
    AND user_id <> NEW.user_id)
BEGIN SELECT RAISE(ABORT, 'identity_owner_is_fixed'); END;
CREATE TRIGGER identity_no_take_update BEFORE UPDATE OF provider, subject_hash ON identities WHEN EXISTS (
  SELECT 1 FROM identities WHERE provider = NEW.provider AND subject_hash = NEW.subject_hash
    AND user_id <> OLD.user_id)
BEGIN SELECT RAISE(ABORT, 'identity_owner_is_fixed'); END;

-- 管理者は停止できない。停止中の人は管理者にできない
CREATE TRIGGER admin_no_block_new BEFORE INSERT ON blocks WHEN NEW.suspended_at IS NOT NULL AND EXISTS (
  SELECT 1 FROM identities i JOIN users u ON u.id = i.user_id
  WHERE u.role = 'admin' AND i.provider = NEW.provider AND i.subject_hash = NEW.subject_hash)
BEGIN SELECT RAISE(ABORT, 'admin_cannot_be_suspended'); END;
CREATE TRIGGER admin_no_block_change BEFORE UPDATE OF suspended_at ON blocks WHEN NEW.suspended_at IS NOT NULL AND EXISTS (
  SELECT 1 FROM identities i JOIN users u ON u.id = i.user_id
  WHERE u.role = 'admin' AND i.provider = NEW.provider AND i.subject_hash = NEW.subject_hash)
BEGIN SELECT RAISE(ABORT, 'admin_cannot_be_suspended'); END;
CREATE TRIGGER admin_not_from_suspended BEFORE UPDATE OF role ON users WHEN NEW.role = 'admin' AND EXISTS (
  SELECT 1 FROM identities i JOIN blocks b ON b.provider = i.provider AND b.subject_hash = i.subject_hash
  WHERE i.user_id = NEW.id AND b.suspended_at IS NOT NULL)
BEGIN SELECT RAISE(ABORT, 'suspended_cannot_be_admin'); END;
