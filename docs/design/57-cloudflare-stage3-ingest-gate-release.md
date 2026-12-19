# 57. 段階 3: 取り込み・ゲート・版の形式（design 56 の段階 3、#718）

- 状態: **設計の案（Opus のレビュー待ち）**。design 56 §4.1 は「段階 3 は最初に design 57 を書き、Opus のレビューを通してから実装する」と決めている。本書はその design 57。コード・本番・Cloudflare/GitHub の設定は何も変えていない。
- 依頼: オーナー（2026-12-13 の承認、その後「許可を取らなくて、順番に推奨で」）。段階 0〜6 を順に、推奨（★）で進める。本書の決めること（§13 の D-57-*）は ★ を採用した形で書き、レビューで直す。ただし **D-57-11 は公開の基準を変えうるので ★ を自分で採らず、オーナーに聞く**。
- いまの段階: 段階 0 は一部（arXiv・OpenAlex は測定済み、S2 の腕はオーナーの `S2_API_KEY` 待ち）。段階 1 は完了（全体 Pacer は有効、design 56 §4.1）。段階 2 は支払いの要らない部分だけマージ済み（#760 オフライン再生、#762 Container の雛形、#763 手直し、#764・#765 egress）。残り（Workflow・R2・測定）は**オーナーの Workers Paid の切り替え待ち**（#758）。
- 前提の文書: design 56（全体の計画。§1 構成、§2.2 監査の記録、§2.3 版とキャッシュ、§2.4 不変条件と要件 I1〜I12、§2.5 ロールバック、§4.1 段階 3 の行、§6.1 秘密と権限）、design 54（data-only の高速公開、PUB-70〜72）、design 41（公開の方針、強い関係は強い言い回しだけ D-R2-40、監査済み 4 テーマ）、`docs/migration/safety-contracts.md`（PUB-*）。
- #718 のレビューの追加の要件（design 56 の PR #719 の Opus レビュー、2026-12-13）をすべて扱う: I9 の数値化と `pages.yml` の paths の制約、`tests.yml` の cancel-in-progress、I1/I3 の「終わる」だけでなく「進む」、I2(2) の `cursor` の条件、段階 3 の commit は `cf/shadow` へ（push の workflow は動かない）、`data-audit` の対象（会議の `lineage.json` も含む）。
- 記号: **【段階 2 待ち】** = Workers Paid の後の段階 2 の測定（Container の起動・R2・Git Data API の時間など）が無いと決められない数値。今は見込みで書き、測ったら直す。

---

## 0. 結論（先に）

1. **取り込みは「差分を R2 の版に当てる」のではなく、「develop の先端 T のバイトから毎回作り直す」**（D-57-1 ★）。commit-then-flip なので、develop の先端は切り替えたすべての版を含む（design 56 §2.4 の不変条件 1）。だから「T の配るパスのバイト ＋ この仕事の候補 ＋ 集計 3 ファイルの作り直し」が、そのまま次の版になる。差分の当て方・順序・衝突の大半の問題がこれで消える。
2. **1 本の列（Publisher DO）で 1 件ずつ**: 公開（新しい分野）・取り込み（GitHub の書き手の commit）・ロールバック・自動修復を同じ列に入れる。取り込みは「先端まで取り込め」の 1 件にまとめ（何回呼ばれても 1 件）、公開の仕事は先端から作るので取り込みを兼ねる。
3. **`as_of` = max（その仕事の出来事の時刻, T の品質表の `as_of`, 版の全テーマの `generated_at`）**（D-57-2 ★）。どれも Publisher の commit で変わらない入力なので、同じ入力からは同じバイトになり、`as_of` ≥ すべての `generated_at` が作りで成り立つ（I2(3)(4)）。今の GitHub の経路には、run が重なると後から promote した run の `as_of` が他のテーマの `generated_at` より古くなり、そのテーマの `timestamp_not_future` が落ちて **blocked（非表示）になりうる**穴がある（§2.4）。この規則はそれも塞ぐ。
4. **ゲートは今と同じコードを同じ順で**（data-only 表＝PUB-70 の中身）Container で流す。監査済み 4 テーマは「新しい分野の公開ではバイトを変えない」を Publisher の側でも機械的に確かめる。強い関係の規則（D-R2-40）は今のゲートのまま。**新しい検査を足して公開の基準を変えることはしない**（足すかは D-57-11、オーナー）。
5. **段階 3 は影**: GitHub の経路が今どおり公開する。Publisher は GitHub の promote の commit P ごとに、同じ候補（P の親との差分）を Container のゲートに通して作り直し、R2 の `shadow` の版にし、`cf/shadow` に commit する（親は `cf/shadow` の先端と P の 2 つ）。`cf/shadow` への push で起動する workflow は無い（§2.3）。バイトが GitHub と 10 回続けて一致することが受け入れ。
6. **D-56-15 の b の期間（段階 3〜5）**: Publisher が commit してよいのは配るパスの集合 P（§3.1）だけ。`data/state/**` は **GitHub の書き手がただ 1 つの書き手**のまま（Publisher は書かない）。状態ファイルの引き渡しは段階 5 で仕事ごとに行い、手順だけを §8 で決める。
7. **Pages の列（I9）**: (i) `pages-release.yml` の鮮度の確認を validate・build の**前**の小さなジョブに移す（古い run は約 1 分で抜ける）、(ii) `pages.yml` に自分の concurrency（待ちは 1 本だけ）を付けて push の起動をまとめる。目標は「`pages-rollback.yml` は依頼から 15 分以内に始まる・`pages-release` の待ちは 5 本以下」（D-57-5 ★）。あわせて `tests.yml` の develop への push を commit ごとの group にして取り消し合いを無くし、配るパスだけの push では動かさない（D-57-6 ★）。
8. **段階 4 の前に GitHub 側で直すこと**: `regen-themes.yml` は promote の許可パスに `data/published/themes` を丸ごと渡すので、regen の最中に Publisher が 1 件でも新しい分野を公開すると、regen の promote が毎回「生成の後に develop が変わった」で落ちる（§2.4）。作り直したテーマのディレクトリだけに絞る（D-57-13 ★）。
9. 段階 3 は 9〜13 PR 日（design 56）。うち**支払いの要らない PR**（PUB-CF の行、版の形式、Publisher DO とその模擬、ゲートの CLI、GitHub 側の workflow の手直し、集計の再現性の測定）を先に進め、**Workers Paid・R2・GitHub App が要る PR**（Workflow の配線と影の実走、Function）は待つ（§12）。

---

## 1. 範囲

### 1.1 段階 3 でやること

- PUB-CF-1〜6 の行と契約テスト（design 56 §2.1）。
- R2 の版の形式（§3）、Publisher DO（§4）、1 件の仕事の手順（§5）、Container のゲート（§6）、ロールバック（§7）。
- 影の運用（§5.6）: GitHub が公開し、Publisher は `shadow` の版と `cf/shadow` の commit を作って比べる。
- 段階 4・5（書き手が 2 つ）で使う取り込みの手順を、段階 3 のうちに**模擬のテスト**で固める（design 56 §4.1 の (a)〜(g)）。
- GitHub 側の前提の手直し（I9 の workflow、`tests.yml`、regen の許可パス）。

### 1.2 段階 3 でやらないこと

- 新しい分野の依頼を Cloudflare に回すこと（段階 4）。本番のテーマのデータを Function から配ること（段階 4）。
- 定期の仕事の移動と `data/state` の引き渡し（段階 5）。手順は §8 で決めておく。
- データ用の別リポジトリと写し（D-56-15 c、段階 6）。

---

## 2. 今の公開の経路（コードで確かめた事実、2026-12-20 の develop）

### 2.1 promote（`apps/pipeline/src/release/promote.ts`）

- 候補のディレクトリを、許可パスの一覧（`allowedPaths`）の中だけかを確かめてから、**新しく取った develop の先端**の worktree に上書きする。
- **CAS**: 生成の基点 `PROMOTE_BASE_SHA` が先端の祖先で、基点から先端までに許可パスが変わっていないこと（`git diff --quiet base tip -- allowedPaths`）。変わっていれば「作り直せ」で失敗（再試行しない）。push が fast-forward でなければ取り直して最大 3 回。
- 集計（`refreshCommandsFor`、`promoteHooks.ts`）: テーマなら `generateThemesManifestCli`・`computeThemeQualityCli`・`buildLineageQualityCli --as-of <as_of>`。会議なら identity-lite・索引・品質表など。**品質表 `lineage-quality-v1.json` はテーマと会議の両方の行を持ち、どちらの種類の promote でも作り直される**。
- **`as_of`**: `PROMOTE_AS_OF` があればそれ、無ければ promote の時刻（303 行目）。design 56 §2.4 は後者を「今の決まり方」と書いたが、**promote を呼ぶ 5 つの workflow（theme-on-demand・regen-themes・collect-weekly・conference-lineage-regen・conference-on-demand）はすべて `PROMOTE_AS_OF` に generate のジョブの出力（候補を凍結した時刻、`date -u`）を渡す**。promote の時刻は使われていない（落ちる先だけ）。
- 検証: 検証の前後で木のハッシュが同じであること、許可の外の変更・追跡外のファイルが無いこと。data-only なら data-only 表（PUB-70）、そうでなければ全表。
- `as_of` は品質表の各行の `freshness`（テーマは 90 日、会議は 30 日）と `timestamp_not_future`（`generated_at` ≤ `as_of`、秒で比べる）に使われる。`timestamp_not_future` が落ちた行は `publicationTier` で **blocked**（`contract/v1.ts`）。画面は `as_of` を品質表の検証と、`freshness` を入口のページ（`landing-lineage.ts`）で読む。

### 2.2 GitHub の書き手と、書くパス

| 書き手 | 書き方 | 配るパス（P）に触るもの | ほかに触るもの |
|---|---|---|---|
| `theme-on-demand.yml` | promote themes（許可パス = そのテーマのディレクトリ 1 つ、CAS あり） | テーマのファイル、集計 3 つ | — |
| `regen-themes.yml` | promote themes（許可パス = **`data/published/themes` 全体**＋`lineage-cache` の数ファイル） | 作り直したテーマ、集計 3 つ | `data/state/lineage-cache/*`（`regen-pending.json` ほか） |
| `regen-retry.yml` | regen-themes を呼ぶ | 同上 | 同上 |
| `theme-feeds.yml` | `commit-push`（rebase して push、CAS なし） | 各テーマの `new-papers.json`・`feed.xml`・`code-links.json`、**`themes-manifest.json`**（先に取った checkout から作り直したもの） | `data/state/hf-papers/papers.json` |
| `collect-weekly.yml` | promote conference | **品質表**（会議の行が変わる） | 会議のデータ、`data/state/seen_ids.json`・`run_history.jsonl`・`lineage-cache` |
| `collect-daily-watch.yml` | commit | — | `data/inputs/daily`、`data/state/seen_ids.daily.json` ほか |
| `conference-watch.yml` | commit | — | `data/state/conference-watch/` |
| `conference-lineage-regen.yml`・`conference-on-demand.yml` | promote conference | **品質表** | 会議の `lineage.json` など、`data/config/conference-copy/` |
| コードの PR のマージ | 人 | まれに（監査の fixture を変えて品質表を作り直す PR など） | `data/config/**`、コード |

- どの書き手も `github.token` で push するので、今は push の workflow（`pages.yml`・`tests`・`data-audit`）を起こさず、自分の run の中で `pages-release.yml` を呼ぶ。

### 2.3 push で起きること

- `pages.yml`: develop への push で、`data/published/**` などの paths。先頭のコメントのとおり「paths は `pages-release.yml` の鮮度の確認の差分の集合の上位集合」で、workflow のテストが固定している。
- `pages-release.yml`・`pages-rollback.yml`: 同じ concurrency `paperpilot-pages-production`・`cancel-in-progress: false`・`queue: max`（FIFO、最大 100、まとめない）。鮮度の確認（「Reject stale release before deployment」）は fast-publish と publish のジョブの中、**validate と build の後**。
- `tests.yml`: PR と develop・main への push。concurrency `tests-${{ github.ref }}`・`cancel-in-progress: true`。だから develop への push が続くと、先の develop の `tests` が取り消される。
- `data-audit.yml`: develop・main への push と PR。paths は `data/published/themes/*/lineage.json`・`themes-manifest.json`・**`data/published/*/lineage.json`（会議の家系図）**と監査のコード。
- **`cf/shadow` への push で起動する workflow は無い**: `on.push` を持つのは `data-audit`（develop・main）、`e2e`（develop）、`lighthouse`（develop）、`pages`（develop）、`tests`（develop・main）だけ（2026-12-20 に確かめた）。段階 3 の PR で「`cf/**` への push で起動する workflow が無い」を workflow のテストに足す。

### 2.4 読んで見つけたこと（段階 3・4 に効く）

1. **`as_of` の取り違えで別のテーマが blocked になりうる（今の GitHub の経路）**: run A が 10:00 に凍結、run B が 10:02 に生成・10:03 に凍結・10:05 に promote、A が 10:06 に promote すると、A の品質表は `as_of` 10:00 で作り直され、B のテーマの `generated_at` 10:02 > 10:00 で `timestamp_not_future` が落ちる。blocked の行は表示されない（または promote の監査で止まる。どちらになるかは §12 の PR2 のテストで確かめる）。D-57-2 の規則で塞ぐ。GitHub の経路にも同じ規則を入れる（§12 の PR2）。
2. **regen の許可パスが広すぎて、段階 4 で regen が進まない**: regen-themes の promote は許可パスに `data/published/themes` 全体を渡すので、CAS は「基点から先端までにどのテーマも変わっていない」を求める。段階 4 で Publisher が regen の生成中（最大 120 分）に新しい分野を 1 件でも公開すると、regen の promote は毎回落ちる。作り直したテーマのディレクトリだけに絞る（D-57-13）。
3. **theme-feeds の manifest は古い checkout から作る**: theme-feeds は始めに取った checkout で `themes-manifest.json` を作り直し、rebase して push する。その間に新しいテーマが入ると、rebase がぶつかって push に失敗するか、混ざった manifest が入る。Publisher は集計を毎回 T から作り直すので、取り込みで直る（そのときは Publisher の commit が 1 つ増える）。
4. **配るパスの slug の規則が 3 か所で違う**: `dataOnly.ts` は 64 文字まで、`copy-data.ts` の feed は 80 文字まで、theme-on-demand の `PRIMARY_PATH_RE` は 64 文字。Function・Publisher は `dataOnly.ts` の `isDataOnlyPath`（狭い方）を唯一の定義として使い、テストで他と比べる（§3.1）。
5. **`tests.yml` の取り消し**: 段階 4 で Publisher の commit（App のトークン、push の workflow を起こす）が develop に入るたびに、その前のコードのマージの develop の `tests` が取り消されうる。Container の image を作る・使う判断は develop の `tests` の結果に頼らない（§9.3）。

---

## 3. 版の形式（R2）

### 3.1 配るパスの集合 P（ただ 1 つの定義）

- P = `isDataOnlyPath`（`apps/pipeline/src/release/dataOnly.ts`）が真になるパス: `data/published/themes/<slug>/*.json`・`data/published/themes/<slug>/feed.xml`・`themes-manifest.json`・`_quality.json`・`lineage-quality-v1.json`。git の mode は 100644 だけ、1 ファイル 20 MiB 以下。
- URL は repo のパスから `data/published/` を外したもの（`copy-data.ts` と同じ）。
- Function の `_routes.json` の `include`、Publisher の commit の許可リスト、版の目録の `files` は、すべてこの関数から作る。三者が同じ集合であることを 1 つのテストで固定する（`served-path-set.test.ts`）。
- 会議のデータ、検索の索引、`paper-details-v1` などは P に入らない（今どおり Pages の配備で届く）。取り込みもしない（I8）。ただし**品質表は会議の行を含む**ので、会議の `lineage.json` は**ゲートの入力**として読む（§3.4、§5.2）。

### 3.2 R2 のキー（非公開バケット 1 つ）

| キー | 中身 | 書き方 |
|---|---|---|
| `objects/sha256/<64 hex>` | P のファイルの中身 | 同じ名前は同じ中身なので上書きしても同じ。書くときに R2 の `sha256` の検査を付け、書いた後に読み戻さない（R2 が検査する、**要確認**） |
| `git/blobs/<40 hex>` | ゲートの入力に要る develop のファイル（P、会議の `lineage.json`、`data/config/**` の一部）を git の blob の SHA で | Workflow が GitHub から取る。変わった blob だけ取る |
| `git/trees/<commit>.json` | その commit の `data/published/**`・`data/config/**` のパス → (mode, blob SHA) | Workflow が Git Data API の tree（recursive）から作る |
| `releases/<channel>/<UTC 時刻>-<version id>.json` | 版の目録（§3.3） | **追記だけ**。上書き・削除しない |
| `gates/<version id>/*.log` | ゲートのログ（秘密を含まない） | 30 日で消す（lifecycle） |

- `channel` は `prod`（段階 4 から）と `shadow`（段階 3）。段階 3 は `shadow` だけを書く。
- Container は `git/trees/<T>.json` と `git/blobs/*` から T の `data/published`・`data/config` を復元し、候補を重ねる。**git の checkout はしない**（design 56 §1.3）。

### 3.3 版の目録（`paperpilot-release-v1`）

```json
{
  "schema": "paperpilot-release-v1",
  "channel": "shadow",
  "version_id": "v-20261221T010203Z-3f9a1c",
  "parent_version_id": "v-…",
  "kind": "publish | ingest | rollback | repair | rebuild",
  "queue_item_id": "q-…",
  "request_id": "…",
  "base_tip": "<T: 作り直しに使った develop の commit>",
  "data_commit": "<この版のバイトを持つ commit。Publisher が commit しなかったときは T>",
  "publisher_commit": "<Publisher の commit の SHA、無ければ null>",
  "image": { "code_sha": "<image の commit>", "digest": "sha256:…" },
  "inputs": { "data/config/lineage-quality-policy-v1.json": "<blob SHA>", "…": "…" },
  "as_of": "2026-12-21T01:02:03Z",
  "as_of_inputs": { "event_time": "…", "tip_as_of": "…", "max_generated_at": "…" },
  "files": { "data/published/themes/foo/lineage.json": { "sha256": "…", "size": 123, "git_blob": "…", "content_type": "application/json" } },
  "removed": ["data/published/themes/bar/code-links.json"],
  "gates": [{ "id": "PUB-CF-1/schema", "result": "passed", "ms": 812 }],
  "held_themes": []
}
```

- `files` は**その版の P の全部**（差分ではない）。Function は `files` だけを見て答え、無いパスは 404。
- `removed` は親の版にあってこの版に無いパス（監査のための記録。I8）。
- `created_at` などの時刻は目録に書いてよい（配るバイトには入らない）。
- `data_commit` の P のバイトは `files` と一致する（design 56 の不変条件 3）。毎日の突き合わせで確かめる（§10、I12）。

### 3.4 `as_of` の決め方（I2(3)(4)、D-57-2 ★）

```
event_time   = 公開: 候補を凍結した時刻（今の PROMOTE_AS_OF と同じ）
               取り込み・修復・ロールバック: T の lineage-quality-v1.json の as_of
tip_as_of    = T の lineage-quality-v1.json の as_of
max_gen      = 作る版の品質表の全行（テーマと会議）の generated_at の最大
as_of        = max(event_time, tip_as_of, max_gen)        （秒で切り捨てて比べる）
```

- **Publisher の commit で変わらない入力だけ**: Publisher が commit X を作ると、次の取り込みは X を T として読み、`tip_as_of` = X の `as_of` になる。同じ入力から作り直すと同じ `as_of` になり、集計のバイトも同じなので差分は空（I2(1)）。committer の時刻は使わない。
- **`as_of` ≥ すべての `generated_at`** が作りで成り立つ。それでも Publisher は作った品質表で `timestamp_not_future` が全行 passed であることを確かめ、外れたら公開しない（I2(4)、§6 の G7）。
- 単調: `as_of` は T の値より小さくならない。
- `freshness` への効き方: `as_of` は壁時計ではなく「最後の出来事の時刻」になる。出来事（公開・regen・collect）は毎日〜毎週あるので、90 日・30 日の判定への影響は 1 週間以内のずれ。壁時計に合わせた `freshness` が要るなら、毎日の Cron の「修復」の仕事で `event_time` = その日の 00:00 UTC にして作り直す（D-57-2 の副案、採らない: 毎日 1 commit 増える）。
- 段階 3 の比較（GitHub とバイト一致）は、GitHub の promote と同じ「`event_time` だけ」の規則（比較用の形）でも作り、その形で一致を数える。★ の規則で違いが出た回は「説明できる差」として記録する（§5.6）。

### 3.5 指し先

- Publisher DO の SQLite の `pointer(channel, version_id, epoch)`。切り替えは「今の値がこれなら」の比較つき。同じ版への切り替えは何度やっても同じ。
- Function は DO（Pages Functions から別の Worker の DO への binding）から指し先を取り、10 s キャッシュする（design 56 §2.3）。無いパスでの取り直しの歯止めも design 56 §2.3 のとおり。

---

## 4. Publisher DO（列と台帳）

### 4.1 SQLite の表

| 表 | 列 | 使い道 |
|---|---|---|
| `queue` | item_id, kind（publish / ingest / rollback / repair / rebuild）, priority, payload, state（pending / leased / done / failed）, attempts, lease_id, lease_until, enqueued_at, request_id | 1 本の列 |
| `versions` | version_id, channel, state（built / committing / committed / flipped / superseded / abandoned）, base_tip, data_commit, publisher_commit, manifest_key, created_at, flipped_at | 版の状態 |
| `pointer` | channel, version_id, epoch | いまの版 |
| `cursor` | channel, sha | 取り込み済みの develop の commit（§5.4） |
| `ledger` | commit_sha, parent_shas, version_id, ref, state（created / on_ref）, created_at | Publisher の commit の台帳（I11） |
| `holds` | slug, reason, version_id, created_at | Publisher の版を勝たせているテーマ（I4・I5）と、ロールバック中の止め（§7） |
| `requeue` | slug, utc_day, count | テーマごとの入れ直しの回数（1 日 1 回、I4） |
| `timings` | request_id, accepted_at, flipped_at | 依頼→公開の時間（design 56 §4.3） |

### 4.2 列の規則

- **一度に 1 件**: `lease` を持つ仕事は 1 つだけ。Workflow は `claim` で `{item, lease_id, epoch}` を受け取り、以後の DO への呼び出し（`prepare_commit`・`committed`・`flip`・`done`）にすべて `lease_id` を付ける。DO は今の lease と違う呼び出しを 409 で拒む（遅れて生き返った古い Workflow が書けない。fencing）。
- **lease の期限**: 15 分（【段階 2 待ち】Container の起動・復元・ゲートの時間を測って決める。見込みは 1〜3 分）。Workflow は step の境で延ばす。期限が切れたら DO の alarm が仕事を `pending` に戻し `attempts` を 1 増やす。**3 回**で `failed` にして watchdog で知らせ、R2 は前の版のまま（I1）。
- **優先順**: rollback ＞ repair ＞ publish（quick）＞ rebuild（裏の rebuild・入れ直し）＞ ingest。publish 同士は先着順。
- **取り込みはまとめる**: `ingest` の仕事は列に高々 1 件（「先端まで取り込め」）。GitHub の書き手の呼び出し（D-56-16 ★a）も 10 分ごとの確認も、既にあれば何もしない。publish の仕事は先端から作るので、終わった時点で取り込みも済む（`cursor` が進み、残った `ingest` は空で終わる）。
- **取り込みが飢えない**: publish が続いても、`ingest` が 30 分以上待っていたら次に 1 回だけ publish より先に回す（取り込みは publish が兼ねるので、普通はこの規則は働かない。publish が全部失敗し続ける場合の保険）。

### 4.3 版の状態

```
built ──(prepare_commit: commit object X を作った)──▶ committing
committing ──(ref が X を含む)──▶ committed ──(flip)──▶ flipped
built ──(差分なし: data_commit = T)──────────────────▶ （commit なしで）flip ▶ flipped
任意 ──(後の版に追い越された)──▶ superseded ／ (失敗)──▶ abandoned
```

- **commit object を作った時点で台帳に入れる**（`ledger.state = created`）。ref の更新の前なので、Workflow が ref の更新の直後に止まっても、X は台帳にあり、次の仕事が develop の先端に X を見つけて `committed` にする（I11）。台帳に無い App の commit は「GitHub の書き手」とみなし、毎日の検査で知らせる。
- 「commit は成功、切り替えは失敗」の自動修復は design 56 §2.4 のとおり（5 分ごとの Cron。PUB-CF-3）。

---

## 5. 1 件の仕事の手順

### 5.1 全体（公開・取り込み・修復・rebuild に共通）

| # | 誰が | すること |
|---|---|---|
| 1 | Workflow | `claim`（lease を受け取る） |
| 2 | Workflow | develop の先端 T を読む（`GET /git/ref/heads/develop`）。`git/trees/<T>.json` と足りない blob を R2 に用意する |
| 3 | Workflow | **コードのずれの確認**（I7、§5.5）。image の commit と T の間で、ゲートと集計のコードのパスが違えば待つ |
| 4 | Container | T の `data/published`・`data/config` を復元し、候補（publish・rebuild のとき）を重ね、`holds` のテーマは Publisher の版のバイトに戻す |
| 5 | Container | 集計 3 つを作り直す（今の CLI、`as_of` は §3.4） |
| 6 | Container | ゲート（§6）。結果と、P の全ファイルの sha256・削除の一覧を R2 に書く |
| 7 | Workflow | 作った P のバイトを T の P と比べる。**同じなら commit しない**（`data_commit` = T）。今の版とも同じなら切り替えもしない（`cursor` だけ T に進める、I2(1)） |
| 8 | Workflow | 違えば commit（§5.3）。ref の更新が fast-forward でなければ §5.4 |
| 9 | Workflow | 版の目録を R2 に書き、`flip`（比較つき）。`cursor` を進める（§5.4） |
| 10 | Workflow | `done`。公開後の仕事（付属ファイル・裏の rebuild・ビルド時のページの再ビルドの依頼）を別の Workflow で起こす |

### 5.2 作り直しの中身

- 入力: T の P（テーマのファイルと集計）、T の会議の `lineage.json`（品質表の会議の行）、T の `data/config`（ゲートの設定、I7）、候補。
- テーマのファイル: T のバイト。publish・rebuild の仕事は、候補のテーマのディレクトリを**ディレクトリごと置き換える**（候補に無いファイルは消す。今の promote の `git add -A -- <テーマのディレクトリ>` と同じ）。
- 集計 3 つ: 毎回作り直す（T の値は使わない）。
- 取り込み（ingest）の仕事は候補が無いので、「T の P を集計だけ作り直したもの」になる。GitHub の書き手の集計が正しければ T と同じバイトで、commit なしで `data_commit` = T の版になる。

### 5.3 commit の作り方（Git Data API、GitHub App の installation token）

1. 変わった P のファイルだけを tree の項目にする（`base_tree` = T の tree、中身は `content` で直接、消すファイルは `sha: null`）。1 ファイルが大きいときは先に blob を作る（tree の `content` の大きさの上限は**未確認**、§15）。
2. commit を作る。親は、**段階 3（影）では `[cf/shadow の先端, T]`**、**段階 4・5 では `[T]`**。作者は App の bot。メッセージは `data(publisher): <kind> <slug or 'ingest'> (<version id>)`。
3. 台帳に X を `created` で入れる（`prepare_commit`）。
4. ref を更新する（`force: false`）。段階 3 は `refs/heads/cf/shadow`、段階 4・5 は `refs/heads/develop`。
5. 成功したら `committed`。

- 要求の数: tree・commit・ref の 3 つ（大きな blob があれば ＋1 個ずつ）。GitHub の内容を作る要求の上限（1 時間 500）の内（design 56 §2.2）。
- Publisher の許可リスト: tree の項目がすべて P の中で、mode が 100644 で、`..` などを含まないこと。外れたら commit しない（コードの中の検査。D-56-15 b の残るリスクは design 56 §6.1）。

### 5.4 先端が動いたとき（I3）と `cursor`（I2(2)）

- ref の更新が fast-forward でない（先端が T から T' に動いた）とき、`T..T'` の変更のうち**この仕事の作り直しに効くもの**を調べる: P、会議の `lineage.json`、ゲートの設定（`data/config` の表、§5.5）、ゲートと集計のコード。
  - **効くものが無い**（コードの別のパス、会議の他のデータ、`data/state` だけ）: 同じ tree の変更を T' の上に作り直して ref を更新する（ゲートはやり直さない）。最大 **5 回**（D-57-8）。
  - **効くものがある**（P を 1 つでも変えた。集計のファイルだけでも）: 手順 2 からやり直す（作り直しとゲート）。最大 **3 回**（D-57-8）。使い切ったら仕事をやめて知らせ、R2 は前の版のまま（I1）。publish の仕事は列の先頭に戻し（受付の順を保つ）、次の試しで成功すればよい。
- **`cursor` を Publisher の commit X に進めてよいのは、X の親（段階 3 は 2 つ目の親）が、この仕事で作り直しに使った先端（T、または「効くものが無い」で乗せ直した T'）であるときだけ**（#718 の I2(2) の条件）。その先端の P はすべてこの版に入っているので、`cursor` より前に取り込み漏れは無い。
- commit しなかった（差分なし）ときは `cursor` = T。
- 取り込みの判定: develop の先端が `cursor` と違い、`cursor..先端` に**台帳に無い** commit が P か品質表の入力を変えていれば「未取り込み」（I12）。台帳の commit だけなら `cursor` を先端に進めるだけ。

**進むことの論証（I1・I3、#718 の「終わるだけでなく進む」）**: 1 回の試しの窓は「作り直し＋ゲート」（見込み 30〜90 s、【段階 2 待ち】）。その間に P か入力を変える GitHub の commit は、§2.2 の書き手のうち theme-on-demand（段階 4 では予備だけ）・regen（1 日 1 回）・theme-feeds（1 日 1 回）・collect（週 1 回）・会議（まれ）・data を変える PR のマージ（まれ）で、多く見ても 1 時間に数件。1 時間に k 件がでたらめに来るとき、窓 w 秒の間に 1 件も来ない確率は exp(−k·w/3600)。k = 10・w = 90 s で 0.78、3 回続けて邪魔される確率は (1 − 0.78)³ ≈ 1 %。そのうえ GitHub の書き手は自分の run の中で何十分も生成してから push するので、同じ窓に固まって来ることは少ない。失敗しても仕事は列の先頭に戻り、次の試しは新しい先端から作るので、**邪魔が有限回で止まれば必ず終わる**。数値は段階 4 で測る（1 件あたりの試しの回数の分布を `timings` に足す）。

### 5.5 どの設定・コードでゲートを作るか（I7、D-57-4 ★）

- **設定は T の `data/config`**。公開と取り込みで同じ規則。だれがいつ作り直しても、同じ T・同じ候補・同じ image からは同じバイトになる。
- **コードは image**（配備済みの commit、design 56 §1.3）。今の promote は「先端のコード」で集計とゲートを流す（`promoteHooks.ts` の方針）ので、同じにするために、**T と image の commit の間でゲートと集計のコードのパスが違えば待つ**: `apps/pipeline/**`・`packages/**`・`schemas/**`・`pnpm-lock.yaml`・`package.json`。
  - 待つのは image が T のコードを含むまで（コードのマージから image の build・配備まで。【段階 2 待ち】見込み 10〜20 分）。最大 **30 分**、超えたら仕事をやめて知らせる。
  - その間、publish は列で待つ（失敗にはしない）。依頼の画面は「生成中」のまま。段階 4 の 5 分の受け入れの測定では、コードのマージの直後の窓を別に数える。
  - image が T より新しい（image のコードが develop の先にある）ことは起きない（image は develop の commit から作る）。
- 副案（採らない）: ずれを無視して image のコードで作る。速いが、develop のテストと Publisher の作るバイトが食い違い、Publisher の commit が増える。

### 5.6 段階 3 の影の運用

- 起動: GitHub の theme-on-demand の promote の commit P が develop に入った後、その run の最後の step が Publisher の取り込み端点（D-56-16 ★a、認証つき）を呼ぶ（`{ promoted: P }`）。呼び忘れは 10 分ごとの確認が develop の履歴から拾う。
- 候補: P の親 P^ から P までの、テーマのディレクトリの差分（新しいファイル・変わったファイル・消えたファイル）。集計 3 つは候補に入れない（Publisher が作り直す）。だから GitHub の候補の artifact は要らない（App に `actions: read` を付けない）。
- 作り直しの基点は T = P^（GitHub と同じ基点）。Publisher の作った P のバイトを P のバイトと比べる。
- `as_of`: 比較用の形（`event_time` = P の品質表の `as_of`、GitHub の promote と同じ値）で一致を数え、★ の規則（§3.4）の形でも作って違いを記録する。
- ゲートの判定の比較: 本物の P は GitHub のゲートを通ったものだけなので、落ちる側は**固定の候補の組**（縮む・blocked・監査済みテーマの変更・スキーマ違反・許可の外のパス）を、GitHub の promote（Actions の中で `cli.ts promote` を手元の bare repo に向けて）と Container の両方に通して比べる。
- commit: 一致しても違っても、`cf/shadow` に commit する（親 `[cf/shadow の先端, P]`、tree = P の tree に Publisher の P のバイトを当てたもの）。commit の経路と毎日の検査を実際に動かすため（D-57-9 ★）。`shadow` の版の `data_commit` はこの commit。
- `cf/shadow` が無ければ、最初の 1 回は develop の先端から作る（App が ref を作る）。`cf/shadow` は develop の branch ruleset の外なので、App は force-push もできる（D-56-15 b の残るリスクと同じ種類。毎日の検査で、`cf/shadow` の先端が前日の先端を含むことも確かめる）。
- 見る場所: Pages の preview の配備（ブランチ `cf-shadow`、`cf-shadow.paperpilot.pages.dev`）で、Function のフラグを on・channel を `shadow` にする（D-57-10 ★）。本番の Pages の配備は Function のフラグを off のまま。

---

## 6. ゲート（Container、PUB-CF-1・2）

今の data-only 表（PUB-70、`validateDataOnlyCommandsFor`・`dataOnlyCheckCli`）を同じ順で流す。新しい公開の基準は足さない。

| # | ゲート | 中身（今のコード） | 落ちたとき |
|---|---|---|---|
| G1 | 候補の形 | P の中だけ、mode 100644、20 MiB 以下、テーマのディレクトリは `*.json` と `feed.xml` だけ（`isDataOnlyPath`・`gitDataOnlyVerdict`） | テーマに帰せる（I5） |
| G2 | スキーマとテーマの契約 | 変わったテーマのファイルの検証（`dataOnlyCheckCli`） | テーマに帰せる |
| G3 | publish guard | T の公開中のテーマと比べて、blocked にならない・ノードが半分未満に縮まない・監査済みテーマを守る（`publishGuard.ts` の `regressionRefusal`、今と同じ引数。regen の仕事だけ今の regen と同じ `allowShrink`・`allowReaudit` の扱い） | テーマに帰せる |
| G4 | 監査済み 4 テーマ | flash-attention・graph-neural-network・mixture-of-experts・vision-transformer。(a) **publish・ingest の仕事ではこの 4 つのディレクトリのバイトを T から変えない**（Publisher の側の機械的な検査、新設だが基準は今と同じ: 今の新しい分野の依頼はこの 4 つを変えない）。(b) 品質表で 4 つが `audited` のままで、golden fixture が passed（`auditLineageQuality`） | (a) は仕事の誤り、(b) はテーマに帰せる（そのテーマ） |
| G5 | 集計の作り直し | manifest・`_quality.json`・品質表（`as_of` は §3.4） | テーマに帰せない（I6） |
| G6 | 監査 | テーマ seed 監査・品質監査・索引の検査（今の 3 つ） | 行が特定できればテーマに帰せる、できなければ帰せない |
| G7 | `as_of` | 品質表の全行で `timestamp_not_future` が passed、`as_of` ≥ 全 `generated_at` | テーマに帰せない |
| G8 | データのテスト | 公開データを読むテスト（`selectDataOnlyTests`）を、作った木に向けて。**D-56-13 ★a**: JSON の写しを読むテストはここ、HTML・sitemap・build 出力を読むテスト（`@reads-built-site`）は `pages.yml` の配備の前（PUB-CF-2）。分け方は今の `dataOnly.test.ts` の走査と同じやり方で機械的に決め、漏れはテストで落とす | テーマに帰せない（テスト名からテーマが分かる場合も、まずは帰せない扱い） |
| G9 | no-skip | G8 のレポートに skip が 0 | テーマに帰せない |
| G10 | 木の同一 | ゲートの前後で作った木のハッシュが同じ（今の promote と同じ） | テーマに帰せない |

- **強い関係（D-R2-40）**: 強い関係の判定は生成の中で決まり、ゲートは今どおり「品質表の強い関係の数え方（policy の `strong_relations`）」「`s2_signal` は表示だけで関係・強い辺の数・公開の検査を変えない」を検査する（G2・G6 の中、今のテスト）。**影の間だけ**、公開された強い辺の根拠の文を今の関係の規則で読み直し（`replay_strong_edges` と同じ考え方）、違う辺をログに出す（観察だけ、公開を止めない）。これを公開の関門にするのは公開の基準を変えるので、**オーナーの判断（D-57-11）**。
- **帰せる・帰せないの区別**: ゲートの出力に「どのテーマのどの検査が落ちたか」を構造で出す（`{slug|null, gate, detail}`）。`slug` が null の落ちは帰せない。
- **D-56-14 ★a**: 公開後の全検査（lint・typecheck・web build・全テスト）は公開後に Container で流し、落ちたら警告だけ（PUB-CF-4）。段階 3 は GitHub の経路が公開するので、Publisher は公開後の全検査を流さない（`pages-release` の `full-validation` が今どおり流れる）。

---

## 7. ロールバック（D-57-12 ★）

design 56 §2.5 の「指し先を前の版に戻し、revert を commit する」を、書き手が 2 つある期間でも壊れない形にする。

1. **すぐ戻す**: 運用者のコマンド（Workflow）で、列の先頭に `rollback(to = Vp)` を入れる。DO は lease を待たずに指し先を Vp にする（Vp の `data_commit` は develop にあるので、不変条件 1 は保たれる）。`pointer` の `epoch` が変わるので、そのとき動いている仕事の `flip`（比較つき）は必ず失敗し、その仕事は列に戻る。同時に `holds` に「ロールバック中」を立て、**下の 2 の仕事のほかは列を止める**（取り込みも公開も。どちらも develop の先端から作るので、止めないと先端の悪いバイトを入れ直す）。読者に届くのは数秒＋指し先の寿命（10 s）。
2. **前向きの版で直す**: 同じ列で、悪い版 Vb と Vp の間で変わった P のパスだけを Vp のバイトに戻した木を T の上に作り（他のテーマへの GitHub の変更は残す）、集計を作り直し、ゲートを通して commit（revert）し、その版 Vr に切り替える。`holds` を外し、取り込みを再開する。
3. 2 が落ちたら Vp のまま、`holds` を残して知らせる（取り込みは止まったまま。運用者が見る）。

- テーマ 1 つだけを戻す（`rollback(slug, to = Vp)`）も同じ手順で、戻すパスをそのテーマのディレクトリに限る。
- 段階 3 は `shadow` の channel だけで練習する（受け入れ: 指し先の巻き戻し ≤ 1 分、Vr の commit が `cf/shadow` に入る）。
- Pages のロールバック（`pages-rollback.yml`）はコードとビルド時のページ用で、テーマのデータには効かなくなる（段階 4 から、テーマのデータは Function が R2 から配る）。

---

## 8. D-56-15 の b の期間（段階 3〜5）と `data/state`（I10）

- Publisher が commit してよいのは P だけ（§3.1）。`data/state/**` は、段階 5 の終わりに GitHub の書き手のフラグが 1 つも on でなくなるまで、**Publisher は書かない**（design 56 §2.2）。だから段階 3〜5 の `data/state` の書き手は GitHub の各 workflow だけで、今と同じ。
- Container のキャッシュ（`lineage-cache` の中身）は R2 に別に持つ（段階 2 の PR5）。段階 3 の Publisher はキャッシュを使わない（ゲートは取りに行かない）。
- **状態ファイルの引き渡し（段階 5 で仕事ごと）の手順**（ここで決め、段階 3 は模擬のテストだけ）:
  1. その仕事の GitHub の workflow のフラグを off（dispatch を止める）。動いている run が 0 件になるのを待つ（`gh run list`、Pacer の再有効化と同じ確かめ方）。
  2. develop の先端のその仕事の状態ファイル（例 `seen_ids.json`）のバイトを、blob SHA つきで R2 の `state/<仕事>/` に写す。
  3. Cloudflare の仕事のフラグを on。以後の書き手は Cloudflare だけ。
  - 戻すとき: Cloudflare の仕事を off → 動いているものが 0 件 → R2 のバイトを Publisher が develop に commit（この 1 回だけ、そのファイルだけを許可リストに足す）→ GitHub の workflow を on。
  - どの時点でも 1 つの状態ファイルの書き手は 1 つ（フラグの off と「0 件」の確認が先、on が後）。
- `lineage-cache/` は design 56 §2.4 I10(1) のとおりキャッシュなので、段階 5 の終わりに R2 に無いキーを足すだけ。

---

## 9. Pages の列と `tests.yml`（I9、#718 の追加の要件）

### 9.1 何が問題か

段階 4・5 の Publisher の commit は App のトークンなので、develop への push として `pages.yml` → `pages-release.yml` を起こす。`pages-release.yml` と `pages-rollback.yml` は同じ FIFO の列（`queue: max`、まとめない）で、古い run も validate と build を走らせてから鮮度の確認で配備をやめる。commit が続くと列が伸び、ロールバックが待たされる。段階 3 は `cf/shadow` への commit なので起きない（§2.3）。

### 9.2 対策（D-57-5 ★: (i)＋(ii)）

- **(i) 早く抜ける**: `pages-release.yml` の最初に小さなジョブ `admit`（checkout なし、`git ls-remote` と GitHub の compare API で「`source_sha` から develop の先端までに鮮度の確認のパスが変わったか」を見る）を置き、古ければ validate・build・publish を飛ばす。今の鮮度の確認（配備の直前）は残す（その間に先端が動く場合のため）。古い run の所要は runner の起動を含めて約 30〜60 s。
- **(ii) まとめる**: `pages.yml`（呼び出し側）に concurrency `pages-push-develop`・`cancel-in-progress: false` を付ける（既定の待ちは 1 本だけなので、push が続くと待っている古い方が取り消され、先端の 1 本だけが残る）。`theme-on-demand` などが直接呼ぶ `pages-release`（attested の公開）はこの group に入らないので、取り消されない。
- **制約（#718）**: `pages.yml` の `paths` は鮮度の確認の差分の集合の上位集合のまま。今の workflow のテストに、(i) の `admit` が使う集合も同じであることを足す。
- **副案（採らない）**: (iii) ロールバックを別の concurrency にし、release の配備の step が「ロールバック中」の印を見て配備をやめる。最も速いが、印の消し忘れで配備が止まる新しい故障の型ができる。テーマのデータのロールバックは段階 4 から R2 の指し先で数秒なので、Pages のロールバックはコードの不具合のときだけになり、そこまでの速さは要らない。

### 9.3 数値の目標と根拠

- 列に入る `pages-release` の run は、(ii) で push から高々 2 本（動いている 1 本＋待ちの 1 本）、直接呼ぶもの（regen・theme-feeds・collect・会議・予備の theme-on-demand）が各 workflow の concurrency で高々 1 本ずつ。合わせて **5 本以下**を目標にする（100 には遠い）。
- `pages-rollback.yml` が始まるまで = 動いている release の残り（通常の release は数分、design 56 §3.1 の 101 s〜全経路で約 8 分）＋古い run の早抜け（各 1 分以下）× 待ちの本数。**15 分以内**（最悪）、通常 5 分以内を目標にする。
- 測り方: 段階 3 は workflow のテストで形を固定し、計算で示す。実測は段階 4 の始め（Publisher の commit を 10 分に 5 本入れた後に、いまの known-good へのロールバックを 1 回流し、始まるまでの時間と列の長さを記録。本番に触るので段階 4 の切り替えの承認に含める）。

### 9.4 `tests.yml`（D-57-6 ★）

- develop への push の concurrency を commit ごと（`tests-push-${{ github.sha }}`）にし、取り消さない。PR は今どおり取り消す。
- push の `paths-ignore` に P だけを入れる（P だけを変える push では `tests` を走らせない）。今の GitHub の書き手の data の commit は `github.token` なので `tests` を起こしておらず、同じ扱いになる。データの検査は Container のゲートと `data-audit`（App の push で起動、会議の `lineage.json` も対象）が受け持つ。必須のチェック（`tests / test`）は PR だけに効くので、push の `paths-ignore` は影響しない（§15 で確かめる）。
- Container の image の build・配備は `container-image.yml`（コードの paths）の結果だけで判断し、develop の `tests` の結果に頼らない（取り消されうるため）。

---

## 10. 失敗の型と扱い

| 失敗 | 見つけ方 | 扱い | R2・develop |
|---|---|---|---|
| Container が途中で止まる（ホストの再起動） | step の失敗・lease の期限 | step の再試行、lease の期限で列に戻す（3 回まで） | 前の版のまま |
| ゲートの落ち（テーマに帰せる、I5） | ゲートの出力の `slug` | publish: そのテーマは公開しない（依頼は「失敗」）。ingest: そのテーマを外し（T の前の版のバイトに戻して `holds` に入れ）、残りを通す。外したテーマは rebuild を 1 日 1 回まで入れ直し、超えたら知らせる | 残りは進む |
| ゲートの落ち（テーマに帰せない、I6） | `slug` が null | `cursor` を進めない。取り込みを止めて知らせる。**新しい分野の公開も止める**（D-57-3 ★、§13） | 前の版のまま |
| コードのずれ（I7） | §5.5 | 30 分まで待つ。超えたら知らせて仕事をやめる | 前の版のまま |
| 先端が動いた（I3） | ref の更新が fast-forward でない | §5.4（乗せ直し 5 回、作り直し 3 回） | 使い切れば前の版のまま |
| 同じテーマの衝突（I4） | §5.4 で `T..T'` が同じテーマ S を変えた、または取り込みで `holds` の S を GitHub が変えた | Publisher の版が勝つ（S を Publisher の版のバイトにして commit）。GitHub の変更は S の rebuild として列に入れ直す（S ごとに 1 日 1 回）。超えたら入れ直さず知らせる。ほかのパスは止めない | 進む |
| GitHub の API の障害・上限 | 5xx・403 の secondary rate limit | Workflow の再試行（1・2・4・8 分）、使い切れば列に戻す | 前の版のまま（fail closed） |
| commit 済みで切り替えに失敗 | `committed` のまま 5 分 | 自動修復（PUB-CF-3、design 56 §2.4） | develop が先、R2 が後で揃う |
| `data_commit` が develop に無い | 毎日の突き合わせ | 公開を止めて知らせる（develop の ruleset が force-push を禁じるので起きないはず） | 止める |
| `data_commit` が同じなのにバイトが違う | 毎日の突き合わせ | 公開を止め、その commit から版を作り直して切り替え、知らせる | 直す |
| 台帳に無い App の commit・P の外のパス | 毎日の検査 | 知らせる（D-56-15 b の事後の検出） | — |
| Pages の列が伸びる（I9） | 列の本数・ロールバックの待ち | §9 の (i)(ii) | — |

---

## 11. 要件 I1〜I12 の満たし方とテスト

テストの多くは **Publisher の模擬**（DO の規則を純粋な関数にし、偽の GitHub（Git Data API と ref を持つ小さな模型）・偽の R2・偽の Container（ゲートの結果を台本で返す）を 1 つの仮想の時計で動かす。段階 1 の `pacerSimulation766.test.ts` と同じやり方）で書く。支払いは要らない。

| # | どう満たすか | テスト |
|---|---|---|
| I1 止まらない | 列は 1 本・lease は 1 つ（待ち合いが無い）。再試行はすべて上限つき（§4.2・§5.4・§5.5）。取り込みは GitHub の書き手を待たない（呼ばれたら列に 1 件入れるだけ）。使い切れば前の版のまま知らせる | 模擬: GitHub の書き手の commit を 1 時間に 0〜30 件でたらめに入れ、publish 200 件・ingest を流す。全部の仕事が `done` か `failed`（知らせつき）で終わる。lease の期限切れ・二重の Workflow（古い lease の書き込みが 409）。`failed` の後も R2 は前の版 |
| I2 commit が終わらなくならない | (1) §5.1 の 7。(2) §5.4 の `cursor` の条件。(3)(4) §3.4 | 模擬: 同じ T で ingest を 2 回 → 2 回目は commit 0・切り替え 0。Publisher の commit X の後の ingest → 差分なし。性質のテスト: `as_of` の関数は入力が同じなら同じ、≥ 全 `generated_at`、≥ `tip_as_of`。§2.4 の 1 の再現（重なった 2 つの run）で、今の規則では落ち、★ では落ちない |
| I3 先端と集計が揃う | 毎回 T から作り直す。`T..T'` が P か入力を変えたら作り直し（§5.4） | 模擬 (a): Publisher の公開と GitHub の書き手の commit をあらゆる順で入れ、最後に develop の先端の P のバイト = R2 のいまの版、集計を何度作っても同じ。集計のファイルだけを変える GitHub の commit でも作り直しになる |
| I4 同じテーマの衝突が終わる | Publisher の版が勝つ、1 日 1 回の入れ直し、ほかのパスは止めない | 模擬 (c): 同じ S を GitHub と Publisher が交互に変える。S の入れ直しは 1 日 1 回、超えたら知らせ。ほかのテーマの取り込みは止まらない。仕事の数が有限 |
| I5 テーマのゲートの落ち | 落ちたテーマだけ外す（§10） | 模擬: 3 テーマの取り込みのうち 1 つが落ちる → 2 つは公開、1 つは `holds`、`cursor` は進む |
| I6 帰せない落ち | `cursor` を進めず知らせる。公開も止める（D-57-3 ★） | 模擬 (d): 集計のゲートが落ちる → `cursor` そのまま、知らせ 1 回、publish は待ち、直った commit が来たら再開 |
| I7 どの設定 | 設定は T、コードは image、ずれは待つ（§5.5） | 模擬: 設定だけ変わった T で、公開と取り込みが同じ集計のバイト。コードのずれで待ち、30 分で知らせ。性質: 同じ (T, 候補, image) → 同じバイト（Container のゲートの CLI を 2 回流して比べる、実物） |
| I8 削除と rename | 候補はテーマのディレクトリごと置き換え、`removed` に記録。rename は削除＋追加。P の外は取り込まない | 模擬 (e): ファイルの削除・テーマの rename・テーマのディレクトリの削除が R2 の版の `files`・`removed` と Function の 404 に出る。会議のファイルの変更では版が変わらない |
| I9 Pages の列 | §9 | workflow のテスト: `admit` が validate・build より前、`pages.yml` の concurrency、paths ⊇ 鮮度の確認の集合 ＝ `admit` の集合。段階 4 の始めに実測（§9.3） |
| I10 `data/state` | 段階 3〜5 は Publisher が書かない。引き渡しの手順（§8） | Publisher の許可リストのテスト（`data/state` を含む tree を拒む）。模擬 (f): 引き渡しと戻しで、どの時点でも書き手が 1 つ、バイトが失われない |
| I11 Publisher の commit の見分け | 台帳の SHA（commit object を作った時点で記録） | 模擬: ref の更新の直後に Workflow が止まる → 次の仕事が台帳で X を見つけて `committed`。台帳に無い bot の commit は GitHub の書き手として扱い、毎日の検査で知らせる |
| I12 ずれの判定 | 10 分ごとの確認と毎日の突き合わせが design 56 §2.4 の表の 5 つの状態を出す | 模擬: 5 つの状態をそれぞれ作り、判定が合う。毎日の検査が `cf/shadow` に人工的に作った `apps/**` を触る App の commit を見つける（段階 3 の受け入れ） |

design 56 §4.1 の段階 3 の受け入れの (a)〜(g) との対応: (a) = I3、(b) = I2、(c) = I4、(d) = I6、(e) = I8、(f) = I10、(g) = I9。

---

## 12. 段階 3 の PR とテスト・受け入れ

| PR | 中身 | テスト・受け入れ | 支払い・外の準備 |
|---|---|---|---|
| PR0 | 本書（design 57） | Opus のレビューで PASS | 不要 |
| PR1 | safety-contracts に PUB-CF-1〜6 の行と、今の PUB 行の対応表。契約テストの骨組み（行 ID の存在、§3.1 の P がただ 1 つの定義） | 行の検査のテスト、`served-path-set.test.ts` | 不要 |
| PR2 | 版の形式のライブラリ（目録の型と検証、P、§3.4 の `as_of`、§5.2 の作り直し、`removed`）。GitHub の promote にも同じ `as_of` の規則を入れる（§2.4 の 1 を塞ぐ。品質表のバイトは重ならない run では変わらない） | 性質のテスト（I2・I8）、§2.4 の 1 の再現テスト、監査済み 4 テーマの品質表の行が変わらない | 不要 |
| PR3 | 集計の再現性の測定（develop の直近 50 の data の commit で、集計 3 つを作り直して元のバイトと比べる。design 56 §9 の「一致の割合」）と、GitHub の側の手直し: regen の許可パス（D-57-13）・`pages-release` の `admit`・`pages.yml` の concurrency（D-57-5）・`tests.yml`（D-57-6）・`cf/**` で起動する workflow が無いこと | workflow のテスト、測定の結果を本書に追記 | 不要（本番の workflow を変えるので Opus のレビュー） |
| PR4 | Publisher DO（§4）を純粋な規則＋DO の殻で。フラグ `PUBLISHER_ENABLED` が無ければ 404。Publisher の模擬（§11） | §11 の模擬のテストすべて | 不要（DO の追加は Worker の migration。マージで deploy されるが無効のまま） |
| PR5 | Container のゲートの CLI（T と候補のディレクトリを受け取り、§6 の順で流し、判定の JSON と P の sha256 を出す）。今の promote（data-only 表）と同じ入力で同じ判定・同じバイトになることを、手元の bare repo で両方を流して比べる | 固定の候補の組（通る・縮む・blocked・監査済みの変更・スキーマ違反・許可の外）で GitHub の promote と判定が一致、通る組でバイト一致 | 不要（Node で流す。image では PR7 で） |
| PR6 | GitHub App の commit の client（§5.3、偽の GitHub で）と、毎日の検査（App の commit のパス、`cf/shadow` が前日の先端を含む） | 偽の GitHub でのテスト | 不要（App の作成と秘密の登録はオーナー、PR8 の前） |
| PR7 | Pages Function（`_routes.json` は P から作る、ヘッダーの付け直し、指し先の 10 s、無いパスの歯止め） | PUB-CF-6: 今の本番の静的な JSON の応答のヘッダーを curl で取り、Function の応答と比べるテスト（§15 の「ヘッダーの一覧」をここで測る） | 本番は無効のまま。preview で動かすのは PR8 |
| PR8 | Workflow の配線（`theme-build` の影の形）、R2、Container でゲート、`cf/shadow` への commit、preview の配備で `shadow` を見る | **段階 3 の受け入れ**（design 56 §4.1）: 10 回続けて判定と木のバイトが GitHub と一致（比較用の `as_of`）。「commit 成功・切り替え失敗」を人工的に起こして自動修復。毎日の検査が人工的な `apps/**` の commit を見つける。ロールバックの練習（§7）。Function のヘッダーの一致 | **要: Workers Paid・R2（オーナー）、GitHub App の作成と秘密（オーナー）、取り込み端点のトークン（オーナー）**。【段階 2 待ち】段階 2 の PR4〜6 の後 |

- PR1〜PR7 は今すぐ進められる。PR8 は段階 2 の残り（Workflow・R2・測定）の後。
- 各 PR: Issue（`lineage-loop`、Refs #718）、ブランチ、CI 緑、Opus のレビュー（PR3・PR4・PR8 は反例を作らせる形で）。

---

## 13. 決めること（D-57-*）

推奨（★）で進める（オーナーの指示）。レビューで変われば本書を直す。D-57-11 だけはオーナーに聞く。

| ID | 決めること | 選択肢 | 推奨 | 理由 |
|---|---|---|---|---|
| D-57-1 | 取り込みの作り方 | ★ a. develop の先端 T から毎回作り直す / b. R2 の版に `cursor..T` の差分を当てる | ★ a | 不変条件 1 で T ⊇ 切り替えた版。差分の順序・集計の食い違い・取りこぼしの問題が消える。費用は T の blob を R2 に写すことだけ（変わった分だけ） |
| D-57-2 | `as_of` | ★ a. max(出来事の時刻, T の `as_of`, 全 `generated_at`) / b. 今どおり凍結の時刻だけ / c. 毎日 00:00 UTC の修復で壁時計に合わせる（a に足す） | ★ a（c はしない） | Publisher の commit で変わらない入力だけ、≥ `generated_at` が作りで成り立つ、§2.4 の 1 も塞ぐ。c は毎日 commit が増える |
| D-57-3 | テーマに帰せないゲートの落ち（I6）の間の新しい分野の公開 | ★ a. 止める（列で待つ。30 分で依頼を失敗にして知らせる。運用者は `PIPELINE_BACKEND=github` に戻せる） / b. 最後に取り込んだ `data/config` で続ける | ★ a | b は develop の先端の設定と食い違う集計を develop に commit することになり、develop のテストと Publisher のバイトがずれる。帰せない落ちの主な原因はコードのずれ（§5.5）で、数分〜数十分で直る |
| D-57-4 | ゲートのコードと設定（I7） | ★ a. 設定は T、コードは image、ゲートのコードがずれていれば最大 30 分待つ / b. ずれを無視 | ★ a | 今の promote は先端のコードで流す。同じにする。待ちはコードのマージの直後だけ |
| D-57-5 | Pages の列（I9） | ★ a. (i) 早抜けの `admit` ＋ (ii) `pages.yml` の concurrency でまとめる / b. (i) だけ / c. (iii) ロールバックの別の列と印 | ★ a | 列は 5 本以下、ロールバックの待ちは最悪 15 分。c は新しい故障の型を作る |
| D-57-6 | `tests.yml` | ★ a. develop の push は commit ごとの group で取り消さない＋push の `paths-ignore` に P / b. 今のまま | ★ a | コードのマージの `tests` が data の commit で取り消されない。data だけの push で走らないのは今の GitHub の書き手と同じ |
| D-57-7 | sitemap・JS なしのページが、commit 済みでまだ切り替えていないテーマを載せること（design 56 §2.4 の注） | ★ a. 許す（自動修復で 5 分＋10 s 以内に揃う） / b. ビルドを R2 の版の `data_commit` に合わせる | ★ a | ずれは数分で、読者がたどっても JSON は 404 から数分で見える。b は `pages.yml` の build を R2 の状態に依存させる |
| D-57-8 | 回数と間隔 | ★ 乗せ直し 5 回、作り直し 3 回、仕事の試し 3 回、lease 15 分（【段階 2 待ち】で直す）、定期の確認 10 分、自動修復 5 分、テーマの入れ直し 1 日 1 回、取り込みの飢えの保険 30 分、コードのずれの待ち 30 分 | ★ | §5.4 の見積もりで 3 回の邪魔は 1 % 程度。段階 4 で試しの回数を測って直す |
| D-57-9 | 段階 3 の `cf/shadow` への commit | ★ a. 毎回 commit（親 2 つ） / b. 違ったときだけ | ★ a | commit の経路・台帳・毎日の検査を実際に動かす。push の workflow は起きない |
| D-57-10 | 影を見る場所 | ★ a. Pages の preview の配備（ブランチ `cf-shadow`）で Function を on / b. Worker の別の route | ★ a | 本番と同じ Function・同じヘッダーを試せる（PUB-CF-6） |
| D-57-11 | 強い辺の根拠の読み直し（D-R2-40 の規則）を公開の関門にするか | a. 影の間は観察だけ、関門にはしない / b. 関門にする（規則が変わった後の古い辺で公開が止まりうる） | **オーナー判断**（推奨は a。ただし公開の基準に触るので自分では決めない） | b は公開中のテーマを隠しうる |
| D-57-12 | ロールバックの形 | ★ a. すぐ前の版へ＋取り込みを止め、前向きの revert の版で直す / b. 指し先を戻すだけ | ★ a | b は書き手が 2 つの間、次の取り込みが悪いバイトを入れ直す |
| D-57-13 | regen の許可パス | ★ a. 作り直したテーマのディレクトリだけに絞る（段階 3 の PR3） / b. 今のまま | ★ a | b では段階 4 で Publisher が公開するたびに regen の promote が落ちる（§2.4 の 2） |

---

## 14. 段階 2 の測定待ち（Workers Paid の後）のもの

| 項目 | 本書のどこに効くか | 今の見込み |
|---|---|---|
| Container の起動（約 1.5 GB の image）と R2 からの T の復元の時間 | lease の期限（§4.2）、§5.4 の窓 w、段階 4 の 5 分 | 起動 10〜40 s、復元は未測 |
| Container でのゲート（§6）の時間 | 窓 w、5 分の予算（design 56 §3.2 のゲート 30〜60 s） | 手元の Mac で data-only 表 約 23 s、runner で約 2 倍（design 54 §4.3） |
| Git Data API の commit の時間と tree の `content` の大きさの上限 | §5.3、公開の時間 | 3〜10 s、上限は未確認 |
| image の build と配備の時間（コードのマージから） | §5.5 の待ち（D-57-4） | 10〜20 分 |
| R2 の書き込み・読み込みの時間、Function の指し先の取得 | 公開の時間、§3.5 | 数十 ms〜数百 ms |
| Pages Functions から別の Worker の DO を呼ぶ構成の確認 | §3.5 | 公式の機能（要確認） |

---

## 15. 確かめていないこと

- Git Data API の tree の `content` に入れられる大きさの上限（大きいテーマの `lineage.json` は blob を先に作る）。
- R2 の `put` の `sha256` の検査の動き（§3.2）。
- `pages.yml`（呼び出し側）の concurrency と、呼ばれる `pages-release.yml` の concurrency を重ねたときの GitHub の動き（呼び出し側の待ちの取り消しが、呼ばれる側の列に入る前に効くか）。PR3 で小さな試験の workflow で確かめる。
- push の `paths-ignore` を足しても、PR の必須のチェック `tests / test` が欠けないこと（push と PR は別の起動なので欠けない見込み）。
- §2.4 の 1 で、重なった run の後の promote が「blocked で公開」になるか「監査で promote が止まる」か。
- 集計 3 つを作り直したバイトが GitHub の書き手の作ったバイトと一致する割合（PR3 で測る）。一致しないと段階 4 で Publisher の commit が増える。
- 今の静的な JSON の応答が持つヘッダーの一覧（PR7 で測る）。
