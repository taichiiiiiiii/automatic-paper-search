# 57. 段階 3: 取り込み・ゲート・版の形式（design 56 の段階 3、#718）

- 状態: **設計の案（Opus の 3 回目のレビュー待ち）**。design 56 §4.1 は「段階 3 は最初に design 57 を書き、Opus のレビューを通してから実装する」と決めている。本書はその design 57。コード・本番・Cloudflare/GitHub の設定は何も変えていない。
- 1 回目の Opus のレビュー（PR #783、head `bc5ecdc5`、2026-12-20）は **FAIL**（事実の誤り 8・止める指摘 B1〜B5・提案 14）。それを直した版の再レビュー（head `ceb96ccb`、2026-12-20）も **FAIL**（止める指摘 N1 が 1 つ・提案 9）。本版はその両方を直した（§16・§17 に対応表）。
- 依頼: オーナー（2026-12-13 の承認、その後「許可を取らなくて、順番に推奨で」）。段階 0〜6 を順に、推奨（★）で進める。本書の決めること（§13 の D-57-*）は ★ を採用した形で書き、レビューで直す。ただし **D-57-11 は公開の基準を変えうるので ★ を自分で採らず、オーナーに聞く**（推奨は a、観察だけ）。ほかにオーナーの判断が要るものは無い（1 回目のレビューが挙げた D-57-2 の `max(generated_at)` の項は外し、テーマのファイルの削除は今の規則のまま残すので、どちらも公開の基準を変えない。§3.4・§6.2）。
- いまの段階: 段階 0 は一部（arXiv・OpenAlex は測定済み、S2 の腕はオーナーの `S2_API_KEY` 待ち）。段階 1 は完了（全体 Pacer は有効、design 56 §4.1）。段階 2 は支払いの要らない部分だけマージ済み（#760 オフライン再生、#762 Container の雛形、#763 手直し、#764・#765 egress）。残り（Workflow・R2・測定）は**オーナーの Workers Paid の切り替え待ち**（#758）。
- 前提の文書: design 56（全体の計画。§1 構成、§2.2 監査の記録、§2.3 版とキャッシュ、§2.4 不変条件と要件 I1〜I12、§2.5 ロールバック、§4.1 段階 3 の行、§6.1 秘密と権限）、design 54（data-only の高速公開、PUB-70〜72）、design 41（公開の方針、強い関係は強い言い回しだけ D-R2-40、監査済み 4 テーマ）、`docs/migration/safety-contracts.md`（PUB-*）。
- #718 のレビューの追加の要件（design 56 の PR #719 の Opus レビュー、2026-12-13）をすべて扱う: I9 の数値化と `pages.yml` の paths の制約、`tests.yml` の cancel-in-progress、I1/I3 の「終わる」だけでなく「進む」、I2(2) の `cursor` の条件、段階 3 の commit は `cf/shadow` へ（push の workflow は動かない）、`data-audit` の対象（会議の `lineage.json` も含む）。
- 記号: **【段階 2 待ち】** = Workers Paid の後の段階 2 の測定（Container の起動・R2・Git Data API の時間など）が無いと決められない数値。今は見込みで書き、測ったら直す。

---

## 0. 結論（先に）

1. **取り込みは「差分を R2 の版に当てる」のではなく、「develop の先端 T のバイトから毎回作り直す」**（D-57-1 ★）。commit-then-flip なので、develop の先端は切り替えたすべての版を含む（design 56 §2.4 の不変条件 1）。だから「T の配るパスのバイト ＋ この仕事の候補 ＋ 集計 3 ファイルの作り直し」が、そのまま次の版になる。差分の当て方・順序・衝突の大半の問題がこれで消える。
2. **1 本の列（Publisher DO）で 1 件ずつ**: 公開（新しい分野）・取り込み（GitHub の書き手の commit）・ロールバックを同じ列に入れる（「commit 成功・切り替え失敗」の自動修復だけは列の外で DO が `(version_id, epoch)` の比較つきで行う、§4.3）。取り込みは「先端まで取り込め」の 1 件にまとめ（何回呼ばれても 1 件）、公開の仕事は先端から作るので取り込みを兼ねる。
3. **`as_of` = max（その仕事の出来事の時刻, T の品質表の `as_of`）**（D-57-2 ★）。`generated_at` の最大は**入れない**（入れると `timestamp_not_future` が必ず通り、公開の検査が 1 つ黙って消える）。どちらも Publisher の commit で変わらない入力。`timestamp_not_future` は今どおり厳しく検査し（G7）、落ちた行はその行のテーマに帰す。今の GitHub の経路には、run が重なると後から promote した run の `as_of` が他のテーマの `generated_at` より古くなり、そのテーマの `timestamp_not_future` が落ちて **blocked（非表示）になりうる**穴がある（§2.4）。T の行はどれも T の `as_of` 以下の `generated_at` で通っているので、`tip_as_of` を入れるだけでこの穴も塞がる。
4. **集計を同じ入力から同じバイトにする**: 今の `themes/_quality.json` の `generated_at` は壁時計（`computeThemeQuality.ts`、CLI は `now` を渡さない）なので、作り直すたびにバイトが変わる。**`computeThemeQualityCli` に `--now <as_of>` を足し、GitHub の promote と Publisher の両方で `as_of` を渡す**（PR2）。これが無いと取り込みが毎回 commit し、段階 3 の「10 回続けてバイト一致」も通らない（§3.4）。
5. **ゲートは今と同じ検査**（data-only 表＝PUB-70 の中身）を Container で流す。表の各行がどのゲート（G#）になるか、web build と `validate bundle` をどこへ移すか、publish guard の基点を §6.1 の対応表で決める。テーマのファイルの削除を拒む今の規則はそのまま（I8 の削除・rename はゲートの範囲の外、§6.2）。監査済み 4 テーマは「新しい分野の公開ではバイトを変えない」を Publisher の側でも機械的に確かめる。強い関係の規則（D-R2-40）は今のゲートのまま。**新しい検査を足して公開の基準を変えることはしない**（足すかは D-57-11、オーナー）。
6. **段階 3 は影**: GitHub の経路が今どおり公開する。Publisher は GitHub の theme-on-demand の promote の commit P ごとに、同じ候補（P の親との差分）を Container のゲートに通して作り直し、R2 の `shadow` の版にし、`cf/shadow` に commit する（親は `cf/shadow` の先端と P の 2 つ）。regen・theme-feeds・collect の commit も**取り込みとして**影で流す（段階 4 で最も危ないのは取り込み）。`cf/shadow` への push で起動する workflow は無い（§2.3）。バイトが GitHub と 10 回続けて一致することが受け入れ（`_quality.json` を `as_of` に固定する PR2 の後の commit で数える）。
7. **D-56-15 の b の期間（段階 3〜5）**: Publisher が commit してよいのは配るパスの集合 P（§3.1）だけ。`data/state/**` は **GitHub の書き手がただ 1 つの書き手**のまま（Publisher は書かない）。状態ファイルの引き渡しは段階 5 で仕事ごとに行い、手順だけを §8 で決める。唯一の例外は段階 5 の「戻し」の 1 ファイルの commit で、台帳に残す監査つきの例外として §8 に明記する。
8. **Pages の列（I9）**: (i) `pages-release.yml` の最初のジョブ（`validate`・`fast-publish`）の**最初の step** に鮮度の確認 `admit` を置く（別のジョブにはしない。#602 で admit を publish に入れて runner の起動を減らしたのを戻さないため。古い run は約 1 分で抜ける）、(ii) `pages.yml` に自分の concurrency（待ちは 1 本だけ）を付けて push の起動をまとめる、(iii) `pages-release` を呼ぶ側のジョブ（theme-on-demand・collect-weekly・conference-on-demand には今 concurrency が無い）に呼び出し側ごとの concurrency（`queue: max`）を付け、列に入る本数を数えられるようにする。目標は「ロールバックの前の `pages-release` は動いている 1 本＋待ち 5 本以下・古い待ちの run は `admit` で約 1 分で抜ける」。ロールバックが始まるまでの時間は保証の数ではなく、実測の 1 本あたりの時間（`pages.yml` の成功 40 本で中央値 5.7 分・p95 7.0 分）から見積もる（D-57-5 ★、§9.3）。あわせて `tests.yml` の develop への push を commit ごとの group にして取り消し合いを無くし、配るパスだけの push では動かさない（D-57-6 ★）。
9. **段階 4 の前に GitHub 側で直すこと**: (a) `regen-themes.yml` は promote の許可パスに `data/published/themes` を丸ごと渡し、候補も themes を丸ごと包む（`PAPERPILOT_PACKAGE_INCLUDE_UNCHANGED=1`）ので、regen の最中に theme-on-demand・theme-feeds（今）や Publisher（段階 4）が themes を 1 件でも変えると、regen の promote が「生成の後に develop が変わった」で落ちる（§2.4）。許可パスと包むパスを**両方**、作り直したテーマのディレクトリだけに絞る（D-57-13 ★）。(b) theme-feeds は古い checkout から作った `themes-manifest.json` を rebase して push するので、段階 4 で Publisher が公開するたびにぶつかり、3 回とも失敗して週 1 回の feed が落ちる。rebase のたびに manifest を作り直す（D-57-14 ★）。
10. 段階 3 は 9〜13 PR 日（design 56）。うち**支払いの要らない PR**（PUB-CF の行、版の形式、Publisher DO とその模擬、ゲートの CLI、GitHub 側の workflow の手直し、集計の再現性の測定）を先に進め、**Workers Paid・R2・GitHub App が要る PR**（Workflow の配線と影の実走、Function）は待つ（§12）。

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
- **`as_of`**: `PROMOTE_AS_OF` があればそれ、無ければ promote の時刻（303 行目）。design 56 §2.4 の記述（「`PROMOTE_AS_OF` があればそれ、無ければ promote を動かした時刻」）はこのとおりで正しい。`as_of` は CAS・fast-forward でない push の再試行のループの**前に 1 回だけ**決まり、再試行では取り直さない（§3.4 の PR2 で直す）。補足として、**promote を呼ぶ 5 つの workflow（theme-on-demand・regen-themes・collect-weekly・conference-lineage-regen・conference-on-demand）はすべて `PROMOTE_AS_OF` に generate のジョブの出力（候補を凍結した時刻、`date -u`）を渡す**ので、実際の公開で promote の時刻に落ちることは無い。
- **集計のうち時刻を持つもの**: 品質表は `as_of`（各行の `audit.evaluated_at` も `as_of`）。`themes/_quality.json` の `generated_at` は**壁時計**（`computeThemeQuality.ts` の `options.now ?? new Date()`、`computeThemeQualityCli` は `now` を渡さない。2026-12-20 の develop では `as_of` 04:46:18 に対して `_quality.json` は 04:46:54.669）。`themes-manifest.json` は時刻を持たない。だから**今は集計 3 つを同じ入力から作り直しても `_quality.json` は一致しない**（一致の割合は 0 %）。§3.4 で直す（B1）。`regen-themes.yml` の「Refresh candidate projections」の step（374 行目）も `computeThemeQualityCli` を `--now` なしで呼ぶ（候補の中の `_quality.json`。promote が集計を作り直すので公開のバイトには効かないが、PR2 で揃えて `--now` を渡す。§3.4）。
- 検証: 検証の前後で木のハッシュが同じであること、許可の外の変更・追跡外のファイルが無いこと。data-only なら data-only 表（PUB-70）、そうでなければ全表。
- `as_of` は品質表の各行の `freshness`（テーマは 90 日、会議は 30 日）と `timestamp_not_future`（`generated_at` ≤ `as_of`、秒で比べる）に使われる。`timestamp_not_future` が落ちた行は `publicationTier` で **blocked**（`contract/v1.ts`）。画面は `as_of` を品質表の検証と、`freshness` を入口のページ（`landing-lineage.ts`）で読む。

### 2.2 GitHub の書き手と、書くパス

| 書き手 | 書き方 | 配るパス（P）に触るもの | ほかに触るもの |
|---|---|---|---|
| `theme-on-demand.yml` | promote themes（許可パス = そのテーマのディレクトリ 1 つ、CAS あり） | テーマのファイル、集計 3 つ | — |
| `regen-themes.yml` | promote themes（許可パス = **`data/published/themes` 全体**＋`lineage-cache` の数ファイル） | 作り直したテーマ、集計 3 つ | `data/state/lineage-cache/*`（`regen-pending.json` ほか） |
| `regen-retry.yml` | regen-themes を呼ぶ | 同上 | 同上 |
| `theme-feeds.yml`（週 1 回、月曜。Worker の Cron `scheduled.ts` が dispatch） | `commit-push`（rebase して push、CAS なし） | 各テーマの `new-papers.json`・`feed.xml`・`code-links.json`、**`themes-manifest.json`**（先に取った checkout から作り直したもの） | `data/state/hf-papers/papers.json` |
| `collect-weekly.yml` | promote conference | **品質表**（会議の行が変わる） | 会議のデータ、`data/state/seen_ids.json`・`run_history.jsonl`・`lineage-cache` |
| `collect-daily-watch.yml` | commit | — | `data/inputs/daily`、`data/state/seen_ids.daily.json` ほか |
| `conference-watch.yml` | commit | — | `data/state/conference-watch/` |
| `conference-lineage-regen.yml`・`conference-on-demand.yml` | promote conference | **品質表** | 会議の `lineage.json` など、`data/config/conference-copy/` |
| コードの PR のマージ | 人 | まれに（監査の fixture を変えて品質表を作り直す PR など） | `data/config/**`、コード |

- どの書き手も `github.token` で push するので、今は push の workflow（`pages.yml`・`tests`・`data-audit`）を起こさず、自分の run の中で `pages-release.yml` を呼ぶ。
- concurrency（2026-12-20 に確かめた）: `regen-themes`・`regen-retry`・`conference-lineage-regen` は同じ group `regen-themes`、`theme-feeds` は `theme-feeds`（どちらも `cancel-in-progress: false`）。**`theme-on-demand`・`collect-weekly`・`conference-on-demand` には concurrency が無い**（theme-on-demand は意図して付けていない。先頭のコメントのとおり、同時の依頼は promote の CAS の再試行で扱う）。
- 1 か月の量（`git log origin/develop --since="30 days ago"`、2026-12-20 に測った）: `data/published/**` か `data/config/**` を変えた commit は **44 件**（first-parent で 40）、1 日の最大 7 件、1 時間の最大 3 件。`apps/pipeline/**`・`packages/**`・`schemas/**`・`pnpm-lock.yaml`・`package.json` を変えた first-parent の commit は **96 件**、1 日の最大 24 件（§5.4・§5.5 の見積もりに使う）。

### 2.3 push で起きること

- `pages.yml`: develop への push で、`data/published/**` などの paths。先頭のコメントのとおり「paths は `pages-release.yml` の鮮度の確認の差分の集合の上位集合」で、workflow のテストが固定している。
- `pages-release.yml`・`pages-rollback.yml`: 同じ concurrency `paperpilot-pages-production`・`cancel-in-progress: false`・`queue: max`（FIFO、最大 100、まとめない）。鮮度の確認（「Reject stale release before deployment」）は fast-publish と publish のジョブの中、**validate と build の後**。
- `tests.yml`: PR と develop・main への push。concurrency `tests-${{ github.ref }}`・`cancel-in-progress: true`。だから develop への push が続くと、先の develop の `tests` が取り消される。
- `data-audit.yml`: develop・main への push と PR。paths は `data/published/themes/*/lineage.json`・`themes-manifest.json`・**`data/published/*/lineage.json`（会議の家系図）**と監査のコード。concurrency は無い（1 ジョブ、`timeout-minutes: 5`）。
- `e2e.yml`: develop への push（paths に `data/published/**`）。group `e2e-${{ github.ref }}`、develop は取り消さない（#463）ので、develop では動いている 1 本＋待ちの 1 本まで。1 本は 3 ジョブ（ブラウザごと、最長 40 分）。`lighthouse.yml` の paths は `data/published/**` を含まない。
- `container-image.yml`: **`pull_request` と `workflow_dispatch` だけ**で動き（PR の枝の image もある）、build するが push も配備もしない。paths は `docker/pipeline/**`・lockfile・`packages/core/**`・テーマの CLI など狭い集合。develop への push での build・配備はまだ無い（§5.5）。
- **`cf/shadow` への push で起動する workflow は無い**: `on.push` を持つのは `data-audit`（develop・main）、`e2e`（develop）、`lighthouse`（develop）、`pages`（develop）、`tests`（develop・main）だけ（2026-12-20 に確かめた）。段階 3 の PR で「`cf/**` への push で起動する workflow が無い」を workflow のテストに足す。

### 2.4 読んで見つけたこと（段階 3・4 に効く）

1. **`as_of` の取り違えで別のテーマが blocked になりうる（今の GitHub の経路）**: run A が 10:00 に凍結、run B が 10:02 に生成・10:03 に凍結・10:05 に promote、A が 10:06 に promote すると、A の品質表は `as_of` 10:00 で作り直され、B のテーマの `generated_at` 10:02 > 10:00 で `timestamp_not_future` が落ちる。blocked の行は表示されない（または promote の監査で止まる。どちらになるかは §12 の PR2 のテストで確かめる）。D-57-2 の規則で塞ぐ。GitHub の経路にも同じ規則を入れる（§12 の PR2）。
2. **regen の許可パスが広すぎて、regen が進まないことがある（今も、段階 4 ではもっと）**: regen-themes の promote は許可パスに `data/published/themes` 全体を渡し、候補も themes を丸ごと包む（`PAPERPILOT_PACKAGE_INCLUDE_UNCHANGED=1`）。CAS は「基点から先端までにどのテーマも変わっていない」を求めるので、**今でも** regen の生成中（最大 120 分）に theme-on-demand か theme-feeds が themes の下（manifest・`_quality.json` を含む）を 1 つでも変えると、regen の promote は落ちる。段階 4 では Publisher の公開のたびに起きる。許可パスと包むパスの両方を作り直したテーマのディレクトリだけに絞る（D-57-13）。許可パスだけを絞ると、丸ごとの候補が `assertCandidateAllowlisted` で拒まれ、regen が閉じた側に落ちる。
3. **theme-feeds の manifest は古い checkout から作る**: theme-feeds は始めに取った checkout で `themes-manifest.json` を作り直し（`has_new_papers`・`has_code_links` の旗のため）、`commit-push` で rebase して push する（CAS なし、3 回まで）。その間に新しいテーマが入ると、rebase が manifest でぶつかって push に失敗するか、混ざった manifest が入る。段階 4 では Publisher の公開のたびに manifest が変わるので、3 回とも落ちて週 1 回の feed が失われる。push が入らなかったものは取り込みでは直せない。rebase のたびに manifest を作り直す（D-57-14）。
4. **配るパスの slug の規則が 5 か所以上で違う**: `dataOnly.ts` は `[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?`（64 文字まで、先頭と末尾のハイフンは不可）。`copy-data.ts`・`webArtifact.ts` の feed と `themeFeedsCli.ts` の `SLUG_RE` は 80 文字まで。theme-on-demand の `PRIMARY_PATH_RE` と `slugCli` は `[a-z0-9-]{1,64}`（先頭と末尾のハイフンを許す）。Function・Publisher は `dataOnly.ts` の `isDataOnlyPath`（狭い方）を唯一の定義として使い、テストで他と比べる（§3.1。どれかが広いときは、その経路の slug が Publisher では拒まれる、と明示して数える）。
5. **`tests.yml` の取り消し**: 段階 4 で Publisher の commit（App のトークン、push の workflow を起こす）が develop に入るたびに、その前のコードのマージの develop の `tests` が取り消されうる。Container の image を作る・使う判断は develop の `tests` の結果に頼らない（§9.3）。

---

## 3. 版の形式（R2）

### 3.1 配るパスの集合 P（ただ 1 つの定義）

- P = `isDataOnlyPath`（`apps/pipeline/src/release/dataOnly.ts`）が真になるパス: `data/published/themes/<slug>/*.json`・`data/published/themes/<slug>/feed.xml`・`themes-manifest.json`・`_quality.json`・`lineage-quality-v1.json`。git の mode は 100644 だけ、1 ファイル 20 MiB 以下。定義は `@paperpilot/core/served-paths`（`isServedRepoPath`）のただ 1 つで、`isDataOnlyPath` はその関数そのもの（PR1、#784）。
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
  "kind": "publish | ingest | rollback | rebuild",
  "queue_item_id": "q-…",
  "request_id": "…",
  "base_tip": "<T: 作り直しに使った develop の commit>",
  "data_commit": "<この版のバイトを持つ commit。Publisher が commit しなかったときは T>",
  "publisher_commit": "<Publisher の commit の SHA、無ければ null>",
  "build_epoch": 42,
  "image": { "code_sha": "<image の commit。T の祖先であること（§5.5）>", "digest": "sha256:…" },
  "inputs": { "data/config/lineage-quality-policy-v1.json": "<blob SHA>", "…": "…" },
  "as_of": "2026-12-21T01:02:03Z",
  "as_of_inputs": { "event_time": "…", "tip_as_of": "…" },
  "files": { "data/published/themes/foo/lineage.json": { "sha256": "…", "size": 123, "git_blob": "…", "content_type": "application/json" } },
  "removed": [],
  "gates": [{ "id": "PUB-CF-1/schema", "result": "passed", "ms": 812 }],
  "held_themes": []
}
```

- `files` は**その版の P の全部**（差分ではない）。Function は `files` だけを見て答え、無いパスは 404。
- `removed` は親の版にあってこの版に無いパス（監査のための記録。I8）。Publisher の候補は今の規則どおりファイルを消せない（§6.2）ので、`removed` に入るのは、人の PR（全表の検証を通ったもの）が develop で消したパスを取り込んだときだけ。
- `build_epoch` は仕事を `claim` したときの `pointer` の `epoch`（§3.5・§4.3 の自動修復が使う）。
- **目録は ref の更新の前に書く**（§5.1 の 9、N1）。`data_commit`・`publisher_commit` は commit object X を作った時点で SHA が決まるので、ref に入る前に書ける。ref に入らなかった X の目録は R2 に残る（追記だけ）が、その版は `abandoned` で、指し先がそれを指すことは無い。
- 自動修復（§4.3）は版を切り替える前に、`versions.manifest_key` の目録が R2 にあり検証を通ることを確かめる。目録の無い版に指し先が移ると Function はすべてのパスに 404 を返す（全体の停止）ため。
- `created_at` などの時刻は目録に書いてよい（配るバイトには入らない）。
- `data_commit` の P のバイトは `files` と一致する（design 56 の不変条件 3）。毎日の突き合わせで確かめる（§10、I12）。

### 3.4 `as_of` の決め方と集計のバイトの固定（I2(3)(4)、D-57-2 ★、B1・B3）

```
event_time   = 公開: 候補を凍結した時刻（今の PROMOTE_AS_OF と同じ）
               取り込み・rebuild・ロールバック: T の lineage-quality-v1.json の as_of
tip_as_of    = T の lineage-quality-v1.json の as_of
as_of        = max(event_time, tip_as_of)        （秒で切り捨てて比べる）
拒む         : publish の仕事だけ。event_time（呼び出し側の凍結の時刻）> 今 + 120 s なら受け付けない
知らせる     : tip_as_of > 今 + 120 s なら I6 の経路で知らせる（取り込みは止めない）
```

- **`generated_at` の最大は入れない**（1 回目のレビュー B3）。入れると `as_of` ≥ すべての `generated_at` が作りで成り立ち、`timestamp_not_future`（G7）が必ず通って公開の検査が 1 つ黙って消える。また未来の `generated_at` が 1 つ入ると、`as_of` は単調なのでずっと先に進み、すべての行の `freshness` がずれる。
- **これで §2.4 の 1 は塞がる**: T の行はどれも、T を作ったときに `generated_at` ≤ T の `as_of` で通っている（通らない行は blocked のまま T にある。下）。候補の行の `generated_at` は凍結の時刻 = `event_time` 以下。だから `as_of` = max(event_time, tip_as_of) はそれら全部以上。§2.4 の 1 の例では、A の `as_of` = max(10:00, B の 10:03) = 10:03 ≥ B の 10:02 で落ちない。
- **G7 は厳しいまま**: 作った品質表で `timestamp_not_future` が全行 passed でなければ、落ちた行の `slug` に帰す（`{slug, gate: "G7"}`）。公開の仕事なら候補のテーマは公開しない（依頼は失敗）。取り込みなら I5 の扱い（§10）で、その行のテーマだけを外す。帰せない落ち（I6）にはしないので、オーナーの判断は要らない。今の GitHub の経路の穴で T にすでに落ちた行があるときも同じ（そのテーマだけが外れ、ほかは進む）。
- **Publisher の commit で変わらない入力だけ**: Publisher が commit X を作ると、次の取り込みは X を T として読み、`tip_as_of` = X の `as_of` になる。同じ入力から作り直すと同じ `as_of` になる。committer の時刻・壁時計は使わない。
- **集計 3 つのバイトを `as_of` で固定する（B1）**: `themes/_quality.json` の `generated_at` は今は壁時計（§2.1）。`computeThemeQualityCli` に `--now <as_of>` を足し、**GitHub の promote（`refreshCommandsFor`）と Publisher の両方**で `as_of` を渡す（PR2）。`themes-manifest.json` は時刻を持たず、品質表は `as_of` だけを持つ。これで「同じ T・同じ候補・同じ image → 同じバイト」（§0、I2(1)、I3）と「差分が無ければ commit しない」が成り立つ。PR2 の前の commit は `_quality.json` が壁時計なので、段階 3 のバイトの比較と PR3 の一致の測定は **PR2 のマージの後の commit だけ**で数える（前の commit は `_quality.json` を除いて比べ、別に記録する）。
- 単調: `as_of` は T の値より小さくならない。
- **時計のずれの拒否は publish の仕事だけ**（2 回目のレビューの提案 8）。publish の `event_time` は呼び出し側の時計なので、未来の値を受け付けない。取り込み・ロールバック・rebuild の `event_time` は `tip_as_of` そのもので、すでに develop に入った値なので、拒んでも直らない（拒むと取り込みが永久に止まる）。`tip_as_of` が今＋120 s より先なら、帰せない種類の知らせ（I6 と同じ watchdog の経路）を出して運用者に見せるが、`cursor` は止めず取り込みは進める（`as_of` は単調なのでそのまま `tip_as_of`）。
- `freshness` への効き方: `as_of` は壁時計ではなく「最後の出来事の時刻」になる。出来事（公開・regen・collect・theme-feeds）は毎日〜毎週あるので、90 日・30 日の判定への影響は 1 週間以内のずれ。壁時計に合わせた `freshness` が要るなら、毎日の Cron の rebuild の仕事で `event_time` = その日の 00:00 UTC にして作り直す（D-57-2 の副案、採らない: 毎日 1 commit 増える）。
- GitHub の promote にも同じ規則（max(凍結の時刻, 先端の `as_of`)）と `--now` を入れる（PR2）。**`tip_as_of` は CAS・fast-forward でない push の再試行のたびに、その試しで取った先端から読み直す**（2 回目のレビューの提案 3）。今の `promote.ts` は `as_of` をループの前に 1 回だけ決める（§2.1）ので、そのまま max を入れると、1 回目の試しの後に別の run が先端を進めた場合に古い `tip_as_of` で作り、§2.4 の 1 の穴が再試行の経路に残る。`regen-themes.yml` の候補の `computeThemeQualityCli`（374 行目）にも `--now` を渡す（凍結の時刻を先に決めてそれを渡す。公開のバイトには効かないが揃える）。重ならない run では先端の `as_of` ≤ 凍結の時刻なので、品質表のバイトは今と同じ。変わるのは `_quality.json` の `generated_at`（壁時計 → `as_of`）だけで、これは表示の時刻で公開の基準ではない。
- 段階 3 の比較（GitHub とバイト一致）は、PR2 の後は GitHub と Publisher が同じ規則なので、そのまま一致を数える。

#### 3.4.1 集計の再現性の測定（PR3b、#789、2026-12-20）

- 方法: `apps/pipeline/src/release/version/aggregateReproCli.ts`。develop の first-parent の commit のうち、集計 3 つのどれかを変えた**すべての commit（136 件、2026-10-09 の P5 の切り替え〜2026-12-11）**について、その commit の `data/published`（大きくて集計が読まないファイルを除く）と `data/config` を git から復元し、集計 3 つを promote と同じ順（manifest → `_quality.json` → 品質表）・その commit の品質表の `as_of` で作り直して、元のバイトと比べた。読むだけ（develop にも本番にも書かない）。2 つのコードで測った:
  - **その commit 自身のコード**（`--code own`。data の commit はコードを変えないので、GitHub の書き手が実際に流したコード）= 書き手そのものの再現性。
  - **今の develop のコード**（`--code current`）= 先端の image の Publisher が同じ commit を取り込んだときに、commit なしで済むか。
- PR2（#787）の後の data の commit は**まだ 0 件**（PR2 のマージが develop の先端）。だから「3 つとも比べる」は 0 件で、PR2 の前の 136 件を `_quality.json` を除いて比べ、`_quality.json` は `generated_at` を伏せた比較（PR2 の規則なら作られたバイト）を別に数えた。

| 比べたもの | 自身のコード | 今のコード |
|---|---|---|
| manifest と品質表の両方が一致（design 57 の「`_quality.json` を除く」） | **130 / 136**（bot の data の commit は **106 / 106**） | 75 / 136（**2026-10-20 以降の 75 件はすべて一致**） |
| `themes-manifest.json` | 135 / 136 | 133 / 136 |
| `lineage-quality-v1.json` | 131 / 136 | 75 / 136 |
| `_quality.json`（バイトそのまま） | 0 / 136（壁時計。§2.1 の予想どおり） | 0 / 136 |
| `_quality.json`（`generated_at` を伏せる） | 135 / 136（bot の commit は 105 / 106） | 84 / 136 |

- **書き手（bot、`github-actions[bot]`）の 106 件**: manifest と品質表は**すべて一致**。`_quality.json` も時刻を伏せれば 105 件が一致し、PR2 の `--now` で時刻を `as_of` にしたので、この 105 件は 3 つとも一致する形になった。
- 一致しなかった 7 件の原因（自身のコード）:
  - **人の PR のマージの commit 6 件**（2026-10-10〜10-12）: 品質表の行の `audit.evaluated_at` が `as_of` と違う（3 件、手で合わせた品質表）、根拠の数が違う（2 件、枝のコードで作った品質表をマージ）、manifest の `has_code_links`・`has_new_papers` の旗が無い（1 件、付属ファイルを足した PR が manifest を作り直していない）。どれも PR の側の手作業で、書き手の非決定性ではない。
  - **会議の promote の commit 1 件**（`data(conf)`、2026-10-12）: `_quality.json` の中身（`popularity_sinks`）が木と合わない。**会議の promote は `_quality.json` を作り直さない**（`refreshCommandsFor("conference")` に無い）ので、その前のコードの変更が反映されないまま残った。Publisher は毎回 3 つとも作り直すので、こういう commit の後の取り込みは 1 回 commit する（その 1 回で揃う）。
- **今のコード**での不一致はすべて 2026-10-20 より前で、品質表の行の数（例 28 → 14）・検査の数が違う＝その後のコードの変更（会議の行の扱い、検査の追加）によるずれ。§5.5 の「コードのずれ」に当たり、段階 4 で古い commit を取り込むことは無い（取り込むのは先端から）。10-20 以降の 75 件は今のコードでも全部一致し、**今の develop の集計は今のコードで作り直しても変わらない**。
- 結論: GitHub の書き手の集計は、同じ入力・同じコードで作り直すとバイトが一致する（PR2 の前は `_quality.json` の時刻だけが違い、PR2 で直した）。段階 3 の PR8 の「10 回続けて一致」は、PR2 の後の data の commit が出てから数える（下の §15）。残るずれの源は (1) 人の PR が手で作った集計、(2) 会議の promote が `_quality.json` を作り直さないこと。どちらも Publisher の取り込みで 1 回の commit で揃うので、公開の基準には触れない。(2) を GitHub の側で直すか（会議の promote でも `_quality.json` を作り直す）は、公開のバイトに効くので別に決める（今は記録だけ）。
- 測り直し方: `pnpm exec tsx apps/pipeline/src/release/version/aggregateReproCli.ts --pr2 <PR2 のマージの SHA> --out <file.jsonl> --code own`（続きから再開できる。`--summarize <file.jsonl>` で表）。

#### 3.4.2 promote の検査の持ち越し（#787 のレビュー、PR3b）

- **重なりのときも G7 を厳しく**: `as_of` が先端の `as_of` で凍結の時刻より上がったとき、候補の `lineage.json`（テーマ・会議）の `generated_at` が**凍結の時刻より後で `as_of` 以下**なら、promote を拒む（`assertCandidateNotMaskedByOverlap`。秒で比べる）。重ならなければ今どおり品質表が blocked にし、`as_of` より後なら今どおり品質表で落ちるので、変わるのは「重なりで隠れていた落ち」だけ。試しごとに読み直した `as_of` で確かめる。
- **先端の `as_of` が読めないとき**は `::error::` の注記にした（失敗にはしない。`as_of` は凍結の時刻に戻る、#785 の前の規則）。
- 候補の `_quality.json` の「凍結 → `--now`」の順は PR3a（#788、§9.5）で確かめた（直す所は無い）。

### 3.5 指し先

- Publisher DO の SQLite の `pointer(channel, version_id, epoch)`。`epoch` は指し先が変わるたび（切り替え・ロールバック）に 1 増える。切り替えは「今の `(version_id, epoch)` がこれなら」の比較つき。同じ版への切り替えは何度やっても同じ。
- Function は DO（Pages Functions から別の Worker の DO への binding）から指し先を取り、10 s キャッシュする（design 56 §2.3）。無いパスでの取り直しの歯止めも design 56 §2.3 のとおり。

---

## 4. Publisher DO（列と台帳）

### 4.1 SQLite の表

| 表 | 列 | 使い道 |
|---|---|---|
| `queue` | item_id, kind（publish / ingest / rollback / rebuild。自動修復は列の仕事ではない、§4.3）, priority, payload, state（pending / leased / done / failed）, attempts, lease_id, lease_until, enqueued_at, request_id | 1 本の列 |
| `versions` | version_id, channel, state（built / committing / committed / flipped / superseded / abandoned）, base_tip, data_commit, publisher_commit, build_epoch, queue_item_id, request_id, manifest_key, created_at, flipped_at | 版の状態 |
| `pointer` | channel, version_id, epoch | いまの版 |
| `cursor` | channel, sha | 取り込み済みの develop の commit（§5.4） |
| `ledger` | commit_sha, parent_shas, version_id, ref, kind（publish / ingest / revert / handback）, state（created / on_ref）, created_at | Publisher の commit の台帳（I11）。`handback` は §8 の例外 |
| `holds` | slug, reason, version_id, created_at | Publisher の版を勝たせているテーマ（I4・I5）と、ロールバック中の止め（§7） |
| `requeue` | slug, utc_day, count | テーマごとの入れ直しの回数（1 日 1 回、I4） |
| `requests` | request_id, status（accepted / building / published / failed）, failed_at, published_at, published_version_id | 依頼の状態（§4.4 の突き合わせ） |
| `timings` | request_id, accepted_at, flipped_at, attempts | 依頼→公開の時間と試しの回数（design 56 §4.3、§5.4 の k の実測） |

### 4.2 列の規則

- **一度に 1 件**: `lease` を持つ仕事は 1 つだけ。Workflow は `claim` で `{item, lease_id, epoch}` を受け取り、以後の DO への呼び出し（`prepare_commit`・`committed`・`flip`・`done`）にすべて `lease_id` を付ける。DO は今の lease と違う呼び出しを 409 で拒む（遅れて生き返った古い Workflow が書けない。fencing）。
- **lease の期限**: 15 分（【段階 2 待ち】Container の起動・復元・ゲートの時間を測って決める。見込みは 1〜3 分）。Workflow は step の境で延ばす。期限が切れたら DO の alarm が仕事を `pending` に戻し `attempts` を 1 増やす。**3 回**で `failed` にして watchdog で知らせ、R2 は前の版のまま（I1）。
- **優先順**: rollback ＞ publish（quick）＞ rebuild（裏の rebuild・入れ直し・修復の後の作り直し）＞ ingest。publish 同士は先着順。自動修復の切り替えは列の外（§4.3）。
- **取り込みはまとめる**: `ingest` の仕事は列に高々 1 件（「先端まで取り込め」）。GitHub の書き手の呼び出し（D-56-16 ★a）も 10 分ごとの確認も、既にあれば何もしない。publish の仕事は先端から作るので、終わった時点で取り込みも済む（`cursor` が進み、残った `ingest` は空で終わる）。
- **取り込みが飢えない**: publish が続いても、`ingest` が 30 分以上待っていたら次に 1 回だけ publish より先に回す（取り込みは publish が兼ねるので、普通はこの規則は働かない。publish が全部失敗し続ける場合の保険）。

### 4.3 版の状態

```
built ──(prepare_commit: commit object X を作り、目録を R2 に書いた)──▶ committing
committing ──(ref が X を含む)──▶ committed ──(flip)──▶ flipped
built ──(差分なし: data_commit = T)──────────────────▶ （commit なしで）flip ▶ flipped
任意 ──(後の版に追い越された)──▶ superseded ／ (失敗)──▶ abandoned
```

- **commit object を作った時点で台帳に入れる**（`ledger.state = created`）。ref の更新の前なので、Workflow が ref の更新の直後に止まっても、X は台帳にあり、次の仕事が develop の先端に X を見つけて `committed` にする（I11）。台帳に無い App の commit は「GitHub の書き手」とみなし、毎日の検査で知らせる。
- **「commit は成功、切り替えは失敗」の自動修復（PUB-CF-3、DO の 5 分ごとの alarm。B2）**: design 56 §2.4 の「新しい切り替えていない版があれば切り替える」をそのまま使うと、ロールバック（§7）の後に、動いていた仕事の commit X（commit 済み・未切り替え）や古い commit 済みの版が「新しい切り替えていない版」に見え、悪いデータを公開し直すか、revert の版 Vr を上書きする。そこで修復は、`committed` のまま 5 分たった版 V を、**次の 4 つがすべて成り立つときだけ**切り替える。
  1. `holds` に「ロールバック中」が無く、V が変えたテーマのどれも `holds` に入っていない。
  2. `pointer.epoch` が V の `build_epoch` と同じ（V を作ってから指し先が一度も動いていない。ロールバック・ほかの切り替えがあれば `epoch` が変わる）。
  3. V の `data_commit` が、**そのチャネルの ref（段階 3 は `cf/shadow`、段階 4・5 は `develop`）にある台帳の commit のうち最も新しい**もの（V より後の Publisher の commit がその ref に無い）。
  4. **V の `manifest_key` の目録が R2 にあり、検証を通る**（N1）: `paperpilot-release-v1` のスキーマ、`version_id`・`channel`・`data_commit`・`build_epoch` が DO の `versions` の行と一致、`files` の各 sha256 の object が R2 にある。目録の無い版に指し先が移ると Function は全パスで 404 になる（全体の停止）ので、ここは必須。§5.1 で目録は ref の更新の前に書くので、普通は必ず成り立つ（R2 の障害・手作業の削除・バグへの保険）。
  - どれかが外れたら V を `superseded` にし、`rebuild`（そのチャネルの ref の先端からの作り直し、取り込みを兼ねる。新しい目録を書いてから切り替える）を列に入れる。ロールバック中は `holds` で列が止まっているので、その作り直しは revert の版 Vr の後に、Vr を含む先端から作られる。X が develop に入れた変更は、Vr の revert の対象（悪い版そのものが変えたパス、§7 の 2）でなければそのまま残り、ゲートを通ってから公開される。
  - **修復は DO が直接行う操作で、列の仕事ではない**（列の lease の外。2 回目のレビューの提案 2）。DO の alarm が 1〜4 を確かめ（4 の R2 の読みは DO から行う）、同じトランザクションで `(version_id, epoch)` の比較つきで切り替える。lease を持たないので、その間に動いている仕事があっても待たない。切り替えで `epoch` が 1 増えるので、動いている仕事の `flip` は比較で失敗して列に戻り、新しい先端から作り直す（fencing は lease ではなく `(version_id, epoch)` の比較が受け持つ）。外れたときの `rebuild` だけが列に入る。
  - 揃うまでの時間: 4 つがそろえば `committed` から 5〜10 分（5 分の猶予＋5 分ごとの alarm）＋指し先の寿命 10 s。そろわなければ `rebuild` が列を通るまで（列の待ち＋1 回の作り直し）。

### 4.4 依頼の状態の突き合わせ

- publish の仕事が `failed`（試しを使い切った）で終わっても、その commit X が develop に入っていれば、後の取り込み・修復・rebuild が X を含む版を切り替えることがある。そのとき DO は、切り替えた版の `data_commit` の祖先にある台帳の commit の `request_id` を集め、`requests` が `failed` のものを `published` に直す（`published_version_id` を記録）。依頼の画面は `published` を出し、失敗の知らせには「後で公開された」の続報を 1 回出す。
- 逆に、`published` の依頼のテーマがロールバックで戻ったときは、`requests` は `published` のまま、ロールバックの記録（§7）に依頼 ID を残す。

---

## 5. 1 件の仕事の手順

### 5.1 全体（公開・取り込み・rebuild に共通。自動修復は §4.3 の DO の操作）

| # | 誰が | すること |
|---|---|---|
| 1 | Workflow | `claim`（lease と、その時点の `pointer.epoch` = `build_epoch` を受け取る） |
| 2 | Workflow | develop の先端 T を読む（`GET /git/ref/heads/develop`）。`git/trees/<T>.json` と足りない blob を R2 に用意する |
| 3 | Workflow | **コードのずれの確認**（I7、§5.5）。image の `code_sha` が T の祖先で、`code_sha..T` でずれの集合（ゲートと集計の CLI の import の閉包）が変わっていないこと。外れれば待つ |
| 4 | Container | T の `data/published`・`data/config` を復元し、候補（publish・rebuild のとき）を重ね、`holds` のテーマは Publisher の版のバイトに戻す |
| 5 | Container | 集計 3 つを作り直す（今の CLI、`as_of` は §3.4） |
| 6 | Container | ゲート（§6）。結果と、P の全ファイルの sha256・削除の一覧を R2 に書く |
| 7 | Workflow | 作った P のバイトを T の P と比べる。**同じなら commit しない**（`data_commit` = T）。今の版とも同じなら切り替えもしない（`cursor` だけ T に進める、I2(1)） |
| 8 | Workflow | 違えば commit object X を作り、台帳に `created` で入れる（§5.3 の 1〜3）。X の SHA はここで決まる |
| 9 | Workflow | **版の目録を R2 に書く**（`data_commit` = X、差分なしなら T）。読み戻して検証し、`manifest_key` を DO に記録する（`prepare_commit`）。**ref の更新の前**（N1: 目録の無い版が `committed` になって修復で切り替わることを無くす） |
| 10 | Workflow | ref を更新する（§5.3 の 5）。fast-forward でなければ §5.4（乗せ直しで X' を作ったら、X' の目録を新しい `version_id` で書いてから ref を更新する。X の版は `abandoned`） |
| 11 | Workflow | `flip`（比較つき）。`cursor` を進める（§5.4） |
| 12 | Workflow | `done`。公開後の仕事（付属ファイル・裏の rebuild・ビルド時のページの再ビルドの依頼）を別の Workflow で起こす |

### 5.2 作り直しの中身

- 入力: T の P（テーマのファイルと集計）、T の会議の `lineage.json`（品質表の会議の行）、T の `data/config`（ゲートの設定、I7）、候補。
- テーマのファイル: T のバイト。publish・rebuild の仕事は、候補のテーマのディレクトリを T の上に置く（今の promote の `git add -A -- <テーマのディレクトリ>` と同じ）。候補に無いファイルが T のそのディレクトリにあれば「削除」になり、今の data-only 表と同じく G2 で落ちる（そのテーマに帰す。§6.2）。
- 集計 3 つ: 毎回作り直す（T の値は使わない）。
- 取り込み（ingest）の仕事は候補が無いので、「T の P を集計だけ作り直したもの」になる。GitHub の書き手の集計が正しければ T と同じバイトで、commit なしで `data_commit` = T の版になる。

### 5.3 commit の作り方（Git Data API、GitHub App の installation token）

1. 変わった P のファイルだけを tree の項目にする（`base_tree` = T の tree、中身は `content` で直接、消すファイルは `sha: null`）。1 ファイルが大きいときは先に blob を作る（tree の `content` の大きさの上限は**未確認**、§15）。
2. commit を作る。親は、**段階 3（影）では `[cf/shadow の先端, T]`**、**段階 4・5 では `[T]`**。作者は App の bot。メッセージは `data(publisher): <kind> <slug or 'ingest'> (<version id>)`。
3. 台帳に X を `created` で入れる（`prepare_commit`）。
4. 版の目録（`data_commit` = X）を R2 に書き、検証して `manifest_key` を記録する（§5.1 の 9）。
5. ref を更新する（`force: false`）。段階 3 は `refs/heads/cf/shadow`、段階 4・5 は `refs/heads/develop`。
6. 成功したら `committed`。

- 要求の数: tree・commit・ref の 3 つ（大きな blob があれば ＋1 個ずつ）。GitHub の内容を作る要求の上限（1 時間 500）の内（design 56 §2.2）。
- Publisher の許可リスト: tree の項目がすべて P の中で、mode が 100644 で、`..` などを含まないこと。外れたら commit しない（コードの中の検査。D-56-15 b の残るリスクは design 56 §6.1）。

### 5.4 先端が動いたとき（I3）と `cursor`（I2(2)）

- ref の更新が fast-forward でない（先端が T から T' に動いた）とき、`T..T'` の変更のうち**この仕事の作り直しに効くもの**を調べる。効くもの = **`data/published/**` か `data/config/**` の変更すべて**（G6 の `searchIndexCli --check` は P の外の会議のデータも読むので、P と会議の `lineage.json` だけでは足りない）と、ずれの集合（§5.5）のコード。
  - **効くものが無い**（ずれの集合の外のコード、`data/state`・`data/inputs` だけ）: 同じ tree の変更を T' の上に作り直して ref を更新する（ゲートはやり直さない）。最大 **5 回**（D-57-8）。
  - **効くものがある**（P を 1 つでも変えた。集計のファイルだけでも）: 手順 2 からやり直す（作り直しとゲート、新しい目録）。最大 **3 回**（D-57-8）。使い切ったらその試しをやめ、R2 は前の版のまま（I1）。publish の仕事は列の先頭に戻し（受付の順を保つ）、次の試しで成功すればよい。仕事の試し 3 回（§4.2）を使い切ったら仕事は `failed`（知らせつき）で終わる。
- **`cursor` を Publisher の commit X に進めてよいのは、X の親（段階 3 は 2 つ目の親）が、この仕事で作り直しに使った先端（T、または「効くものが無い」で乗せ直した T'）であるときだけ**（#718 の I2(2) の条件）。その先端の P はすべてこの版に入っているので、`cursor` より前に取り込み漏れは無い。
- commit しなかった（差分なし）ときは `cursor` = T。
- 取り込みの判定: develop の先端が `cursor` と違い、`cursor..先端` に**台帳に無い** commit が P か品質表の入力を変えていれば「未取り込み」（I12）。台帳の commit だけなら `cursor` を先端に進めるだけ。

**進むことの論証（I1・I3、#718 の「終わるだけでなく進む」）**: 1 回の試しの窓は「作り直し＋ゲート」（見込み 30〜90 s、【段階 2 待ち】）。その間に効く変更を develop に入れるのは、§2.2 の書き手（theme-on-demand（段階 4 では予備だけ）・regen（1 日 1 回）・theme-feeds（週 1 回）・collect（週 1 回）・会議（まれ））と、`data/published/**`・`data/config/**` を変える PR のマージ。**git log で測った量**（§2.2、30 日）は 44 件、1 日の最大 7 件、1 時間の最大 3 件。1 時間に k 件がでたらめに来るとき、窓 w 秒の間に 1 件も来ない確率は exp(−k·w/3600)。最も混んだ 1 時間の k = 3・w = 90 s で 0.93、1 回の作り直しが邪魔される確率は 0.07、3 回続けては 4 × 10⁻⁴。平均（k ≈ 0.06）ではさらに 2 桁小さい。ずれの集合のコードのマージ（30 日で最大 96 件、1 日の最大 24 件）は作り直しではなく §5.5 の待ちになる。失敗しても仕事は列の先頭に戻り、次の試しは新しい先端から作る。**邪魔が有限回で止まれば仕事は `done` で終わり、止まらなければ試しを使い切って `failed`（知らせつき、R2 は前の版）で終わる**。どちらでも列は先へ進む。数値は段階 4 で測る（1 件あたりの試しの回数を `timings.attempts` に記録し、k を git log と突き合わせる）。

### 5.5 どの設定・コードでゲートを作るか（I7、D-57-4 ★）

- **設定は T の `data/config`**。公開と取り込みで同じ規則。だれがいつ作り直しても、同じ T・同じ候補・同じ image からは同じバイトになる（§3.4 の `--now` が前提）。
- **コードは image**（配備済みの commit、design 56 §1.3）。今の promote は「先端のコード」で集計とゲートを流す（`promoteHooks.ts` の方針）ので、同じにするために次の 2 つを求める。
  1. **`image.code_sha` が T の祖先**（GitHub の compare API で `code_sha...T` が `ahead` か `identical`）。PR の枝の image や develop より先の image は使わない。
  2. **ずれの集合**が `code_sha..T` で変わっていない。ずれの集合 = **ゲートと集計の CLI（§6.1 の G# の各 CLI、`generateThemesManifestCli`・`computeThemeQualityCli`・`buildLineageQualityCli` など）の import の閉包**と、それらが読む `package.json`・`pnpm-lock.yaml`。閉包はスクリプトで TS の import をたどって作り、**テストで固定する**（閉包が変わったのに一覧を直していなければ落ちる。PR5）。`apps/pipeline/**` 全体にしないのは、ゲートに関係しないコードのマージで公開を止めないため（30 日で 96 件、1 日の最大 24 件。全体で待つと、image の build・配備の遅れ 10〜30 分のたびに公開が止まり、5 分の目標を壊す）。
  - 待つのは image が条件を満たすまで（最大 **30 分**、超えたら仕事をやめて知らせる）。その間、publish は列で待つ（失敗にはしない）。依頼の画面は「生成中」のまま。段階 4 の 5 分の受け入れの測定では、ずれの集合を変えたマージの直後の窓を別に数える。
- **develop への push での image の build・配備（段階 4 の前に要る）**: 今の `container-image.yml` は PR と手動でしか動かず、push も配備もしない（§2.3）。段階 4 の前（段階 2 の残り、または段階 3 の PR8 の一部）に、develop への push（paths = ずれの集合 ∪ `docker/pipeline/**`）で build し、Cloudflare のレジストリに push し、Container を配備する workflow を足す。image には `code_sha` = その develop の commit を焼き込む。段階 3 の影は、この workflow ができるまで手動の image で流し、ずれで説明できる違いは別に記録する。
- 副案（採らない）: ずれを無視して image のコードで作る。速いが、develop のテストと Publisher の作るバイトが食い違い、Publisher の commit が増える。
- **PR5（#796）で作ったもの**: ずれの集合は `apps/pipeline/src/release/gate/driftSet.ts` が TS の import をたどって作り（TypeScript の `preProcessFile`、相対の import・`@paperpilot/*` の exports・`.js` → `.ts`）、`drift-set-v1.json` に固定する。起点はゲートの CLI・`refreshCommandsFor("themes")` の集計の CLI 3 つ・data-only 表のうちゲートが流す行の CLI（`dataOnlyCheckCli`・監査 2 つ・`searchIndexCli`・`cli.ts`（no-skip-gate））・G8 のテストのファイル。閉包に入った各パッケージの `package.json`・`tsconfig.json`・`vitest.config.ts` と、ルートの `package.json`・`pnpm-lock.yaml`・`pnpm-workspace.yaml`・`tsconfig.base.json` も入れる。2026-12-20 の develop で 261 ファイル（`apps/pipeline/**` 全体よりずっと狭い）。閉包が変わったのに固定を直していなければ `driftSet.test.ts` が落ちる（直し方は `tsx apps/pipeline/src/release/gate/driftSetCli.ts --write`）。`schemas/`・`data/config/` のような実行時に読むファイルは import ではないので集合に入れない（T から来る）。

### 5.6 段階 3 の影の運用

- 起動: GitHub の theme-on-demand の promote の commit P が develop に入った後、その run の最後の step が Publisher の取り込み端点（D-56-16 ★a、認証つき）を呼ぶ（`{ promoted: P }`）。呼び忘れは 10 分ごとの確認が develop の履歴から拾う。
- 候補: P の親 P^ から P までの、テーマのディレクトリの差分（新しいファイル・変わったファイル。今の data-only 表は削除を拒むので、本物の P に消えたファイルは無い）。集計 3 つは候補に入れない（Publisher が作り直す）。だから GitHub の候補の artifact は要らない（App に `actions: read` を付けない）。
- 作り直しの基点は T = P^（GitHub と同じ基点）。Publisher の作った P のバイトを P のバイトと比べる。
- `as_of`: PR2 の後は GitHub の promote も §3.4 の規則なので、`event_time` = GitHub の run の凍結の時刻（P の品質表の `as_of` と run のログから取る）で作り、そのまま一致を数える。
- **取り込みの影**: regen-themes・theme-feeds・collect-weekly・会議の promote の commit も、同じく develop の履歴から拾って **ingest の仕事**として流す（候補なし、T = その commit、`cf/shadow` に commit）。I5（テーマを外す）・§2.4 の 2・3 の衝突・会議の行の品質表は、段階 4 で最も壊れやすいところなので、段階 3 のうちに実物で数える。受け入れの 10 回とは別に、取り込みの影の一致（差分なし＝commit なしで `data_commit` = T になる割合）を記録する。
- ゲートの判定の比較: 本物の P は GitHub のゲートを通ったものだけなので、落ちる側は**固定の候補の組**（縮む・blocked・監査済みテーマの変更・スキーマ違反・許可の外のパス・ファイルの削除）を、GitHub の promote（Actions の中で `cli.ts promote` を手元の bare repo に向けて）と Container の両方に通して比べる。
- commit: 一致しても違っても、`cf/shadow` に commit する（親 `[cf/shadow の先端, P]`、tree = P の tree に Publisher の P のバイトを当てたもの）。commit の経路と毎日の検査を実際に動かすため（D-57-9 ★）。`shadow` の版の `data_commit` はこの commit。
- **P の再生（#992、D-57-24 ★a。段階 3 の受け入れ A1 を数える形）**: 上の「候補」「基点」「`as_of`」をそのまま Container で行う。pipeline の start の本文の `gate` を `{mode: "replay", tip: T, tree, promoted: P, promoted_tree}`（T = P^、P ≠ T、木も違う。CLI の引数・`features` は書けない `replay_with_args`）にすると、Container は theme の CLI を動かさず、T と P の tarball を codeload から取り（egress は codeload だけ、ingest と同じ）、両方の木を start の本文と比べ、P^..P の差（`git diff-tree`）のうちテーマのディレクトリの追加・変更のファイルを **P のバイトで**候補にし、P の `lineage-quality-v1.json` の `as_of` を event time にして、T の上で publish の形のゲート（許可のパス = 変わったテーマのディレクトリ）に通す。差に削除・型や mode の変更・テーマの外（コード・会議の data・テーマのディレクトリの配らないファイル）があれば、またはテーマのファイルが 1 つも無ければ `not_a_promote`（判定なし、ゲートのコマンドは動かない）。集計 3 つは候補に入れず、ゲート（G5 の作り直し）が作る。判定と `pass` の版（kind `publish`、`base_tip` = T）は theme build の run と同じく影のバケットに残る。本番 Worker の運用者の仕事 `POST /api/publisher-jobs/replay-verdict`（`PUBLISHER_TOKEN`、`PUBLISHER_ENABLED=1` の間だけ、それ以外は 404）が、判定と版を読み直し（theme build の影と同じ確かめ）、GitHub で P が develop 上・P の親が 1 つでそれが判定の T・T → P がテーマの promote の形であることを確かめ、配るパスすべてで版の git blob と P の blob を比べる（`themes/_quality.json` が `generated_at` だけ違うのは `masked` として別に数える。#970 と同じ。ほかの集計は 1 バイトでも違えば不一致）。変わったテーマの公開の段（`publication_tier`）を P の品質表と版の品質表で、判定の `as_of` を P の品質表の `as_of` と比べる。一致 = 判定 `pass` ∧ 配るバイトが同じ（masked は可）∧ 段が同じ ∧ `as_of` が同じ。結果は P ごとに 1 行（`replay:<P>`。2 回目は `already_applied` で何も数えない）と、数と連続一致（`streak` は masked を含む、`streak_exact` は全バイト一致だけ、`best_*`）を Publisher DO に記録し、`/api/publisher/state` の `replay` に出す（A1 の数）。一致しなければアラート `replay_mismatch`。**再生は `cf/shadow` に commit しない**（上の「commit」の段は theme build と取り込みの影がすでに毎日動かしている。D-57-24）。P を知る経路: theme-on-demand・conference-on-demand・conference-lineage-regen の promote の後に、repo の変数 `PAPERPILOT_REPLAY_SHADOW` が `on` のときだけ動く見るだけの job `ingest-shadow`（取り込みの影と同じ知らせ、source はその workflow の名前。`continue-on-error`、promote・release・公開は待たない）。`/api/publisher/state` の `replay.pending` に、theme-on-demand の知らせのうちまだ再生していない P が出る（会議の P はテーマの promote ではないので再生しない。取り込みの影の行として数える）。
- `cf/shadow` が無ければ、最初の 1 回は develop の先端から作る（App が ref を作る）。`cf/shadow` は develop の branch ruleset の外なので、App は force-push もできる（D-56-15 b の残るリスクと同じ種類。毎日の検査で、`cf/shadow` の先端が前日の先端を含むことも確かめる）。
- 見る場所: Pages の preview の配備（ブランチ `cf-shadow`、`cf-shadow.paperpilot.pages.dev`）で、Function のフラグを on・channel を `shadow` にする（D-57-10 ★）。**本番の Pages の配備には PR8 まで Function を入れない**（`functions/` を本番の build に含めない、または `_routes.json` の `include` を空にする）。フラグが off でも P のパスを Function に通すと、Free の要求の枠・遅れ・ヘッダーの違いが本番に出るため。
- **オーナーの確認（PR8 の前）**: `paperpilot-themes` の Workers Builds の「Enable Preview Builds」（非本番の枝の build）が off のままであること（`cf/shadow` への push で Cloudflare の build が始まらないこと）。ダッシュボードだけの設定なので、PR8 の前にもう一度確かめる。

### 5.7 GitHub App と秘密（段階 3 から）

- **App の権限は 2 つだけ**: `contents: write` と `metadata: read`。`workflows`・`actions`・`administration`・`pull_requests` などは付けない。`workflows` が無いので、`.github/workflows/**` を変える commit は GitHub そのものが拒む。
- **installation token は仕事ごとに権限を絞って作る**（`POST /app/installations/{id}/access_tokens` に `repositories: [本リポジトリ]`・`permissions: {contents: write}`）。有効は 1 時間。毎日の検査は `contents: read` だけの token で行う。
- **App の秘密鍵は Worker の secret にだけ置く**（GitHub の secret・R2・ログには置かない）。R2 のバケットは公開しない（public access・`r2.dev` の URL は off）。取り込み端点のトークン（D-56-16）は 90 日ごとに替え、替える間は新旧 2 本を受け付ける。秘密と期限は PR8 で `docs/migration/p5-runbook.md` の表に足す。
- **段階 3 でも App は develop に push できる**（`contents: write` は枝を選べない）。段階 3 の Publisher のコードは ref を `refs/heads/cf/shadow` の定数にし、`develop` への ref の更新が無いことをテストで固定する。毎日の検査は、台帳に無い App の commit を develop と `cf/shadow` の両方で探して知らせる。

---

## 6. ゲート（Container、PUB-CF-1・2）

今の data-only 表（PUB-70、`validateDataOnlyCommandsFor`）と同じ検査を流す。新しい公開の基準は足さない。今の表の 8 行がどのゲートになるか（どこへ移るか）は §6.1 の対応表で決める。順は下の G1〜G10 で、今の表と同じ順ではない（同じなのは検査の中身）。

| # | ゲート | 中身（今のコード） | 落ちたとき |
|---|---|---|---|
| G1 | 候補の形 | P の中だけ、mode 100644、20 MiB 以下、テーマのディレクトリは `*.json` と `feed.xml` だけ（`isDataOnlyPath`・`gitDataOnlyVerdict`） | テーマに帰せる（I5） |
| G2 | スキーマとテーマの契約 | 変わったテーマのファイルの検証（`dataOnlyCheckCli` の中身: JSON として読める、`validateLineageArtifact`、品質表の `validateLineageQualityManifest`、空でない `feed.xml`、**候補がファイルを消さない**（§6.2）、**同じ論文が 2 ノードに残っていない**（#1081。確かな根拠の組だけ落とし、題名だけの組は警告）） | テーマに帰せる |
| G3 | publish guard | **基点 = 指し先の版の `data_commit`**（読者が今見ているもの。今の「最後の known-good の本番」に当たる、§6.1）のテーマと比べて、blocked にならない・ノードが半分未満に縮まない・監査済みテーマを守る（`publishGuard.ts` の `regressionRefusal`、今と同じ引数 `allowShrink: false`・`allowReaudit: false`。例外は G4 の再監査だけ） | テーマに帰せる |
| G4 | 監査済み 4 テーマ | flash-attention・graph-neural-network・mixture-of-experts・vision-transformer。(a) **publish の仕事ではこの 4 つの `lineage.json` のバイトを T から変えない**。ingest では、`cursor..T` で `data/config/lineage-audit-fixtures-v1.json` のそのテーマの項目も変わり、**かつ T のその項目の `input_sha256` が T のそのテーマの `lineage.json` の sha256 と同じ**とき（人の再監査の PR が T のバイトを結びつけたとき、#881）だけ `lineage.json` が変わってよく、そのときは G3 を `allowReaudit: true` で流す。`cursor` は「基点 ≤ cursor ≤ T」（基点が cursor の祖先か同じ、cursor が T の祖先）でなければ使い方の誤り（Publisher の側の機械的な検査、新設だが基準は今と同じ: 今の新しい分野の依頼はこの 4 つを変えず、再監査は PR の全表で通っている）。**(a) が縛るのは `lineage.json` だけ**（#802）: 監査の fixture が結びつけるのは `lineage.json` だけで（4 テーマとも `input_sha256` = その sha256）、`feed.xml`・`new-papers.json`・`code-links.json` は theme-feeds が毎週 develop に commit している（監査済みテーマも含む）。ディレクトリ全体を縛ると、毎週の theme-feeds の取り込みが G4 で止まる。今の GitHub の promote は (a) をそもそも見ていない（監査済みテーマの `lineage.json` の変更は publish guard＝G3 で落ちる）ので、これで公開の基準は変わらない。判定は `gate.ts` の `auditedChangeFailures`（publish と ingest の 2 つの形、ingest の配線は PR8b #880 の `--mode ingest`）。(b) 品質表で 4 つが `audited` のままで、golden fixture が passed（`auditLineageQuality`）。(b) の判定は `gate.ts` の `auditedTierFailures`（#881）: 作り直した品質表で、fixture に項目がある監査済みテーマの**すべて**が `publication_tier: "audited"` で `golden_fixture` が `passed`（行が無いのも落ち）。**#884 から**: fixture に項目があるのに木が `lineage.json` を配らないテーマも落ち（人の手の正しい削除は、同じ PR で fixture の項目も消す。D-57-15）、fixture に同じ `theme:<slug>` の項目が 2 つ以上あるのも落ち（fixture を読む側はどれも 1 テーマ 1 項目で、後の項目が勝つ）。ゲートの中で表の 6 行目（`auditLineageQualityCli`）より先に見る。落ちは帰せない（`slug: null`）。消したパスは `removed` に出て、消した commit は `removed_by` に出る（I8） | (a) の publish は仕事の誤り。ingest の (a)(b) の落ちは**帰せない扱い**（I6）: 監査済みテーマを前のバイトに戻すと fixture の sha と食い違い、かえって blocked になるため（§10） |
| G5 | 集計の作り直し | manifest・`_quality.json`・品質表（`as_of` は §3.4） | テーマに帰せない（I6） |
| G6 | 監査 | テーマ seed 監査・品質監査・索引の検査（今の 3 つ） | 行が特定できればテーマに帰せる、できなければ帰せない |
| G7 | `as_of` | 品質表の全行で `timestamp_not_future` が passed（§3.4。`as_of` は `generated_at` から作らないので、この検査は意味を保つ） | **落ちた行の `slug` に帰す**（会議の行なら会議の取り込みの誤りとして帰せない扱い） |
| G8 | データのテスト | 公開データを読むテスト（`selectDataOnlyTests`）を、作った木に向けて。**D-56-13 ★a**: JSON の写しを読むテストはここ、HTML・sitemap・build 出力を読むテスト（`@reads-built-site`）は `pages.yml` の配備の前（PUB-CF-2）。分け方は今の `dataOnly.test.ts` の走査と同じやり方で機械的に決め、漏れはテストで落とす | テーマに帰せない（テスト名からテーマが分かる場合も、まずは帰せない扱い） |
| G9 | no-skip | G8 のレポートに skip が 0 | テーマに帰せない |
| G10 | 木の同一 | ゲートの前後で作った木のハッシュが同じ（今の promote と同じ） | テーマに帰せない |

- **強い関係（D-R2-40）**: 強い関係の判定は生成の中で決まり、ゲートは今どおり「品質表の強い関係の数え方（policy の `strong_relations`）」「`s2_signal` は表示だけで関係・強い辺の数・公開の検査を変えない」を検査する（G2・G6 の中、今のテスト）。**影の間だけ**、公開された強い辺の根拠の文を今の関係の規則で読み直し（`replay_strong_edges` と同じ考え方）、違う辺をログに出す（観察だけ、公開を止めない）。これを公開の関門にするのは公開の基準を変えるので、**オーナーの判断（D-57-11）**。
- **帰せる・帰せないの区別**: ゲートの出力に「どのテーマのどの検査が落ちたか」を構造で出す（`{slug|null, gate, detail}`）。`slug` が null の落ちは帰せない。
- **D-56-14 ★a**: 公開後の全検査（lint・typecheck・web build・全テスト）は公開後に Container で流し、落ちたら警告だけ（PUB-CF-4）。段階 3 は GitHub の経路が公開するので、Publisher は公開後の全検査を流さない（`pages-release` の `full-validation` が今どおり流れる）。
- **ゲートの CLI（PR5、#796）**: `apps/pipeline/src/release/gate/gateCli.ts`（`--repo --tip <T> --base <sha> --candidate <dir> --allowed <path>... --event-time <凍結の時刻>`）。判定の JSON（`paperpilot-gate-verdict-v1`: `verdict`・`as_of`・各ゲートの `passed`/`failed`/`not_run`・落ち `{slug|null, gate, detail}`・ゲートが流さず配備の前に回した行・`changed`・木の id・P の各パスの sha256）を出す。終了コードは通る 0・落ちる 1・使い方の誤り 2。木の作り方は今の promote そのもの（T の worktree に候補を上書き、`refreshCommandsFor` で集計を作り直し、許可パスと集計を `git add -A`）。流す順は G1 → G2（候補のバイト。集計を作る前なので落ちをテーマに帰せる）→ G5（集計の作り直しと、許可の外の変更・追跡外のファイルが無いこと）→ G2・G3（基点からの P の差分に data-only 表の 2 行目と同じ関数 `checkServedChanges`）→ G4（(a) 監査済みテーマの `lineage.json` を T から変えない、(b) 表の 6 行目）→ G6（表の 5・7 行目）→ G7（promote の重なりの規則と、作り直した品質表の全行の `timestamp_not_future`）→ G8（`selectGateDataTests`）→ G9 → G10。1 つのゲートが落ちたら後は流さない（`not_run`）。表の行の見分け方は §6.1 の対応（`publisherGates.ts`、コマンドの形で照合）で、表に行が増えると対応が無いとして止まる。
- **今の promote と同じ判定・同じバイト（PR5 の受け入れ）**: `test/system/gateParity.system.test.ts` が、同じ sandbox の repo と手元の bare `origin` に、同じ候補・同じ凍結の時刻で今の promote（data-only 表）とゲートの両方を流す（本物の集計の CLI・data-only の検査・監査の CLI。web build・bundle の検査・選んだ vitest と no-skip は両方で同じく飛ばす: ゲートも流さない行で、sandbox にはテストのディレクトリが無い）。2026-12-20 の結果（13 組すべて期待どおり。PR5b（#802）で、落ちる組ごとに promote が**どこで・何の理由で**落ちたか（エラーの文字列、表 `data-only` か表の前 `-` か、落ちた CLI の出力の理由）も固定した。別の理由で落ちて一致しているように見えることを防ぐため）:

| 候補の組 | 今の promote | ゲート | バイト |
|---|---|---|---|
| 通る: 新しいテーマ | 通る（data-only） | 通る | 同じ（木の id も同じ） |
| 通る: 公開中のテーマの一部のファイルだけ（上書き、§5.6） | 通る（data-only） | 通る | 同じ |
| 通る: T と同じバイト、T の `as_of`（PUB-19） | 通る（全表、commit なし） | 通る（`changed: false`） | 同じ |
| 縮む（半分未満のノード） | 落ちる | G3（そのテーマ） | — |
| blocked になる作り直し | 落ちる | G3（そのテーマ） | — |
| 監査済みテーマの `lineage.json` | 落ちる | G3（そのテーマ） | — |
| スキーマ違反（関係の名前） | 落ちる | G2（そのテーマ） | — |
| 許可の外のパス（別のテーマのファイル） | 落ちる | G1（そのテーマ） | — |
| ファイルの削除（基点の後に人が消した feed） | 落ちる | G2（消えたテーマ） | — |
| 空の候補（PUB-07） | 落ちる | G1（null） | — |
| 未来の凍結の時刻 | 落ちる | 入力で拒む（null） | — |
| 通る: 監査済みテーマの `feed.xml` だけ（fixture が縛らない） | 通る（data-only） | 通る | 同じ |
| 通る: T に theme-feeds 型の commit（監査済みテーマの `feed.xml`・`new-papers.json`）があり、その上の新しいテーマ | 通る（data-only） | 通る | 同じ |

  「意図した違い」は無くなった（#802）: PR5 では G4(a) がディレクトリ全体を縛り、監査済みテーマの `feed.xml` だけの候補をゲートだけが落としていたが、(a) を `lineage.json` に絞ったので両方とも通る。落ちる組で promote が表の前で落ちるのは、許可の外・空の候補・未来の凍結の時刻の 3 つ（入力の検査）で、残りは data-only 表の 2 行目（`dataOnlyCheckCli`）で落ちる。ゲートの方が厳しいのは、候補の実行可能なファイル（promote は全表に落ちる）と候補の集計のファイル（D-57-13 の後の候補は持たない）を G1 で拒むことだけ。

### 6.1 今の data-only 表（PUB-70）との対応（B4）

| 今の表の行（`validateDataOnlyCommandsFor` の順） | 行き先 | 備考 |
|---|---|---|
| 1. `pnpm --filter @paperpilot/web build` | **ゲートから外し `pages.yml` の配備の前へ**（D-56-13 ★a、PUB-CF-2） | テーマの JSON は R2 から Function が配り、テーマのページは画面の側で描くので、テーマの公開に web build は要らない。build 時のページ（sitemap・JS なしのページ）は Publisher の commit の後の `pages.yml` が作る（D-57-7） |
| 2. `dataOnlyCheckCli --base <base> --staged` | **G1（パスと mode・大きさ）＋ G2（中身・削除）＋ G3（publish guard）** | 今の基点は最後の known-good の本番の SHA。Publisher の基点は**指し先の版の `data_commit`**（読者が今見ているバイト。不変条件 1 で T の祖先）。段階 3 の影は、比べるために GitHub の promote が使った `data_only_base` を使う |
| 3. 選んだ vitest（`selectDataOnlyTests`） | **G8** | `@reads-built-site` のテストは `pages.yml` の配備の前へ（D-56-13 ★a） |
| 4. `cli.ts no-skip-gate` | **G9** | |
| 5. `auditThemeSeedsCli` | **G6** | |
| 6. `auditLineageQualityCli` | **G6 ＋ G4(b)** | |
| 7. `searchIndexCli --check` | **G6** | 会議のデータも読むので、§5.4 の「効く変更」は `data/published/**` 全体 |
| 8. `cli.ts validate bundle apps/web/out` | **ゲートから外し `pages.yml` の配備の前へ**（1 と同じ） | R2 の版は web の bundle を持たない |
| （表の外）promote の集計の作り直し・木のハッシュ | G5・G10 | 今の `promote.ts` の中身 |
| （新設、基準は同じ）| G4(a)・G7 の全行 | §6 の表 |

- 契約テスト（PR1・PR5）: 今の表の各行がこの対応のどれかに入っていることを、`validateDataOnlyCommandsFor` の返す列から機械的に確かめる（行が増えたら落ちる）。

### 6.2 テーマのファイルの削除と rename（I8）は今の規則のまま

- 今の data-only の検査（`dataOnlyCheckCli`）は、テーマを消す（`lineage.json` が無い）ことも、テーマの中のファイルを消すことも拒む。Publisher の G2 もこの規則を**そのまま**使う。だから Publisher の候補（publish・rebuild）は削除も rename もできない。公開の基準を変えないための保守的な選択で、オーナーの判断は要らない。
- **候補は上書き（PR5、#796 で確かめて直した）**: 今の promote は候補を T に上書きする（`cpSync`）ので、候補に無いファイルは T のバイトのまま残り、候補で削除を表すことはそもそもできない（生成の側の packager も削除を候補にしない、PUB-18）。Publisher の候補も同じ上書きにする（§5.6 の「新しいファイル・変わったファイル」だけの候補がそのまま通る）。PR2 の `rebuild.ts` は「候補のテーマのディレクトリに T のファイルが無い = 削除」と読んでいて、今の promote が通す一部だけの候補を G2 で落としていた（ゲートと promote の比較で見つけ、PR5 で上書きに直した）。G2 の削除の検査は、data-only の検査と同じく**基点と作った木の P の差分**で行う（基点の後に消えたパスは「消した」として落ちる）。
- **削除と rename はゲートの範囲の外**: 今それができるのは人の PR（全表の検証、`pages.yml` の通常の配備）だけで、段階 3〜5 も同じ。ingest は、T にすでに入っている削除（人の PR のもの）を拒まず、`removed` に記録して版に反映する（G2 の削除の検査は候補にだけ効き、T の中の変更には効かない）。
- ゲートで削除・rename を許すかは、必要になったらオーナーが後で見直せる（新しい公開の基準になるので、そのときは別の決めごとにする）。


---

## 7. ロールバック（D-57-12 ★）

design 56 §2.5 の「指し先を前の版に戻し、revert を commit する」を、書き手が 2 つある期間でも壊れない形にする。

1. **すぐ戻す**: 運用者のコマンド（Workflow）で、列の先頭に `rollback(to = Vp)` を入れる。DO は lease を待たずに指し先を Vp にする（Vp の `data_commit` は develop にあるので、不変条件 1 は保たれる）。`pointer` の `epoch` が変わるので、そのとき動いている仕事の `flip`（比較つき）は必ず失敗し、その仕事は列に戻る。同時に `holds` に「ロールバック中」を立て、**下の 2 の仕事のほかは列を止める**（取り込みも公開も。どちらも develop の先端から作るので、止めないと先端の悪いバイトを入れ直す）。読者に届くのは数秒＋指し先の寿命（10 s）。
2. **前向きの版で直す**: 同じ列で、**悪い版そのものが変えた P のパス**（Vp の後の悪い版 Vb₁…Vbₙ それぞれについて、その版と親の版の `files` で sha256 が違うパスと `removed`。悪い版の `kind` が publish なら候補のテーマのディレクトリ＋集計）だけを Vp のバイトに戻した木を T の上に作り（`Vb..Vp` の差分全体は使わない: その間に取り込んだ GitHub の書き手の他のテーマの変更まで巻き戻してしまうため。2 回目のレビューの提案 7）、集計はいつもどおり作り直し、集計を作り直し、ゲートを通して commit（revert）し、目録を書いてから、その版 Vr に切り替える。`holds` を外し、取り込みを再開する。
3. 2 が落ちたら Vp のまま、`holds` を残して知らせる（取り込みは止まったまま。運用者が見る）。
4. **ロールバックの記録は「進行中」のまま残らない（PR4 の Opus のレビュー L1）**: 2 の仕事が「先端はもう Vp と同じ」（人が GitHub で先に revert した等）と判断したら `done(unchanged)` で終わり、指し先は Vp のまま、記録は完了（Vr なし）、`holds` を外す。コードのずれ（§5.5）で 30 分を超えて待ったら、3 と同じく「止まった（stuck）」にして知らせる。仕事が列から消えた（`pending`・`leased` でない）記録は次の alarm で stuck にして知らせる。運用者は `mark_rollback_stuck`（走っている lease の間は 409）で記録を stuck にでき、`clear_rollback_hold` は仕事が残っている間は拒む。「別のロールバックが進行中」の拒否は、仕事が `pending`・`leased` の記録だけが対象。
5. **stuck の後の hold の外し方（運用の手順、#795）**: hold を外すと、次の取り込みが ref の先端から作り直す。悪い commit が先端に残っていれば、そのまま公開し直される。だから外す前に、**GitHub で悪い commit を戻したか（revert したか）、ref の先端の配るパスが Vp と同じバイトかを確かめる**。`clear_rollback_hold` は `rollback_id`（hold を立てた stuck の記録）と、確かめたことの明示（確かめた先端の SHA `reverted_tip`、または `confirm_ref_reverted: true`）が無ければ 400 で拒み、どちらで確かめたかを知らせ（alert）に残す。仕事がまだ `pending` の記録を `mark_rollback_stuck` で止めるには `force: true` が要る（その仕事はまだ走れるため。仕事が消えた記録には要らない）。hold が立っている間は stuck の記録を保持の期限で消さない。**PR5b（#802）で足したこと**: `*` の hold に立てたロールバックの `rollback_id` を持たせ、外す・やり直すときはそれで持ち主を比べる（#802 の前に保存された hold は `to_version_id` で比べる）。`reverted_tip` が悪い版の commit（Publisher の commit・台帳の commit・悪い版の `data_commit`・held の部分の revert）と同じなら 409 `reverted_tip_is_bad_commit`（その先端はまだ悪いバイトを配る）。`reverted_tip` と `confirm_ref_reverted: false` を一緒に送ると矛盾として 400。`*` の hold が立ち続けると、6 時間ごとに `rollback_hold_standing` で知らせる（取り込みと公開が止まったままであることを見落とさないため）。**#878 で足したこと**: hold を外すには確かめた先端 `reverted_tip` が**いつも**要る（`confirm_ref_reverted: true` だけなら 409 `reverted_tip_required`）。計画まで進まずに stuck で終わったロールバック（`done(failed)`・リースの使い切り・`mark_rollback_stuck`・孤立した記録の突き合わせ）は `held_slugs` が空のままで、前は確認だけで外せ、悪い版が足したファイルを次の取り込みがまた配れた。slug を絞ったロールバックの `done(held)`・`done(stuck)` の `held_slugs` に `slug` 以外のテーマがあれば 409 `held_slug_outside_rollback`。`reverted_tip` を次の取り込みの先端に結びつける（古い先端を拒む・知らせる）のは PR8c（#878 (b)）。

- **悪い版が新しく足したテーマ・ファイル（D-57-16 ★a、PR5 で決め PR5b（#802）で書き直し）**: 2 の revert で戻すパスのうち、Vp に無く先端にある（悪い版が足した）パスを戻すと「消す」ことになる。Publisher は revert でも配るパスを消さない（D-57-15）。そこで revert を 2 つに分ける（`version/rebuild.ts` の `planRevert`）:
  - **戻せる部分は commit する**: 消すことにならないテーマ（悪い版が変えただけのテーマ）のパスを Vp のバイトに戻し、いつもどおりゲートを通して commit する。例: 悪い版が {A を変更, B を追加} なら、A はこの仕事で develop の上で戻る。
  - **消すことになるテーマだけを保留にする**: 足されたファイルが 1 つでもあるテーマ（B）は、テーマごと先端のまま残す（一部だけ戻すと Vp と悪い版のファイルが混ざるため）。仕事は `done` を `outcome: "held"`・`held_slugs: [B]` で返す。DO は記録を `held` にし、その仕事の commit 済みの版（部分の revert）を `superseded` にする（B を配るので、切り替えも自動修復もしない）。指し先は Vp のまま（Vp は B を配らないので、待つ間も読者には見えない）。
  - **`*` の hold は残る**: 先端から作る版はどれも B を配るので、取り込みと公開は止めたまま（B のテーマの hold だけでは足りない: held のテーマは「指し先の版のバイトに戻す」＝消すことになる）。`held` の記録には `clear_rollback_hold` が効かない（409 `rollback_held_use_retry`）。
  - **外し方**: 人の PR（全表の検証）が develop で B のファイルを消す。運用者が `retry_rollback`（`rollback_id`）を呼ぶと、同じ記録のロールバックの仕事が列に入り直す（記録が `*` の hold の持ち主で、別のロールバックが走っていず、指し先が Vp のときだけ）。その仕事は `planRevert` をもう一度流し、悪い版が変えたすべてのパスで先端が Vp と同じなら `done(unchanged)`（先端の P 全体が Vp と同じとき）か、先端から作った commit なしの版への切り替えで終わり、hold が外れる。まだ B が残っていれば、また `held` になる（commit なし）。**PR5 の「PR が入ると次の 2 の仕事が `done(unchanged)` で終わる」は誤り**だった: 記録は stuck で終わっていて、次の仕事は列に無い。`retry_rollback` がその「次の仕事」を入れる。
  - 今の Pages のロールバックはテーマを消す（古い build を配る）が、それは配備の巻き戻しで、develop のデータを消す commit ではない。
- **ロールバックと自動修復**: ロールバックで `epoch` が変わるので、そのとき commit 済み・未切り替えの版（動いていた仕事の X、古い版）は §4.3 の条件 2 で自動修復の対象から外れ、`superseded` になる。ロールバック中は条件 1 でも外れる。だから修復が悪い版を公開し直すことも、Vr を上書きすることも無い。X の変更は 2 の後の作り直しで、ゲートを通ってから入る。

- テーマ 1 つだけを戻す（`rollback(slug, to = Vp)`）も同じ手順で、戻すパスをそのテーマのディレクトリに限る。
- 段階 3 は `shadow` の channel だけで練習する（受け入れ: 指し先の巻き戻し ≤ 1 分、Vr の commit が `cf/shadow` に入る）。仕事は運用者の `rollback-run`（#999、D-57-25: Vr は ingest の形のゲートが見た T の木。Vp の古いバイトを戻す計画は段階 3 では stuck）。
- Pages のロールバック（`pages-rollback.yml`）はコードとビルド時のページ用で、テーマのデータには効かなくなる（段階 4 から、テーマのデータは Function が R2 から配る）。

---

## 8. D-56-15 の b の期間（段階 3〜5）と `data/state`（I10）

- Publisher が commit してよいのは P だけ（§3.1）。`data/state/**` は、段階 5 の終わりに GitHub の書き手のフラグが 1 つも on でなくなるまで、**Publisher は書かない**（design 56 §2.2。例外は下の「戻し」の 1 ファイルの commit だけ）。だから段階 3〜5 の `data/state` の書き手は GitHub の各 workflow だけで、今と同じ。
- Container のキャッシュ（`lineage-cache` の中身）は R2 に別に持つ（段階 2 の PR5）。段階 3 の Publisher はキャッシュを使わない（ゲートは取りに行かない）。
- **状態ファイルの引き渡し（段階 5 で仕事ごと）の手順**（ここで決め、段階 3 は模擬のテストだけ）:
  1. その仕事の GitHub の workflow のフラグを off（dispatch を止める）。動いている run が 0 件になるのを待つ（`gh run list`、Pacer の再有効化と同じ確かめ方）。
  2. develop の先端のその仕事の状態ファイル（例 `seen_ids.json`）のバイトを、blob SHA つきで R2 の `state/<仕事>/` に写す。
  3. Cloudflare の仕事のフラグを on。以後の書き手は Cloudflare だけ。
  - 戻すとき: Cloudflare の仕事を off → 動いているものが 0 件 → R2 のバイトを Publisher が develop に commit → GitHub の workflow を on。
  - **戻しの commit は「Publisher は `data/state` を書かない」の唯一の例外**で、監査つきの 1 ファイルの例外として扱う: 仕事の種類 `handback` だけが行い、運用者のコマンド（仕事の名前と 1 つのパス）でしか列に入らない。パスは仕事ごとの固定の表（例 collect → `data/state/seen_ids.json`）にあるものだけ。tree の項目はそのファイル 1 つ、中身の blob SHA が R2 の `state/<仕事>/` の記録と一致すること。台帳に `kind = handback` で残し、毎日の検査は台帳の `handback` の commit だけを `data/state` を触る App の commit として認め、ほかは知らせる。
  - どの時点でも 1 つの状態ファイルの書き手は 1 つ（フラグの off と「0 件」の確認が先、on が後）。
- `lineage-cache/` は design 56 §2.4 I10(1) のとおりキャッシュなので、段階 5 の終わりに R2 に無いキーを足すだけ。

---

## 9. Pages の列と `tests.yml`（I9、#718 の追加の要件）

### 9.1 何が問題か

段階 4・5 の Publisher の commit は App のトークンなので、develop への push として `pages.yml` → `pages-release.yml` を起こす。`pages-release.yml` と `pages-rollback.yml` は同じ FIFO の列（`queue: max`、まとめない）で、古い run も validate と build を走らせてから鮮度の確認で配備をやめる。commit が続くと列が伸び、ロールバックが待たされる。段階 3 は `cf/shadow` への commit なので起きない（§2.3）。

### 9.2 対策（D-57-5 ★: (i)＋(ii)＋(iii)）

- **(i) 早く抜ける**: `pages-release.yml` で最初に走るジョブ（theme-on-demand の data-only では `fast-publish`、ほかの呼び出しでは `fast-publish` が飛ばされるので `validate`）の**最初の step** に `admit`（`git ls-remote` と GitHub の compare API で「`source_sha` から develop の先端までに鮮度の確認のパスが変わったか」を見る）を置き、古ければ出力 `stale=true` を出して、そのジョブの残りの step と後のジョブ（`fast-publish` で古ければ `validate` も、build・publish・full-validation）を飛ばす。`record` は記録しない（配備していないので）。**別のジョブにはしない**: #602 で admit・deploy・smoke を publish の 1 ジョブにまとめて runner の起動を減らしたので、admit だけの新しいジョブは release ごとに runner の起動を 1 つ増やし、それを戻してしまう。今の鮮度の確認（配備の直前）は残す（その間に先端が動く場合のため）。古い run の所要は runner の起動を含めて約 30〜60 s。
- **(ii) push の起動をまとめる**: `pages.yml`（呼び出し側）に concurrency `pages-push-develop`・`cancel-in-progress: false` を付ける（既定の待ちは 1 本だけなので、push が続くと待っている古い方が取り消され、先端の 1 本だけが残る。残るのは最新の push なので、取り消された push の commit を含む）。
- **(iii) 直接呼ぶ側を数えられるようにする（B5）**: 今 concurrency が無い `theme-on-demand`・`collect-weekly`・`conference-on-demand` の `release` ジョブ（`pages-release.yml` を呼ぶジョブ）に、**ジョブの** concurrency を付ける: group `pages-release-caller-<workflow 名>`・`cancel-in-progress: false`・`queue: max`（FIFO、取り消さない）。theme-on-demand の生成は今どおり並んで走り（workflow には付けない）、`pages-release` を呼ぶところだけが 1 本ずつになる。取り消さないので、どの promote の commit の release も失われない（後の run は (i) で早く抜ける）。ジョブの concurrency の `queue: max` は GitHub の公式の文書（workflow syntax の `concurrency.queue`: 「jobs or workflow runs」が最大 100 本待てる）と changelog（2026-05-07）にあるので使える（2 回目のレビューの提案 6、§15 から外した）。`regen-themes`・`regen-retry`・`conference-lineage-regen`（group `regen-themes`）と `theme-feeds`（group `theme-feeds`）は workflow の concurrency がすでにあるので足さない。
- **制約（#718）**: `pages.yml` の `paths` は鮮度の確認の差分の集合の上位集合のまま。今の workflow のテストに、(i) の `admit` が使う集合も同じであること、(iii) の group が 3 つの workflow にあることを足す。
- **副案（採らない）**: (iv) ロールバックを別の concurrency にし、release の配備の step が「ロールバック中」の印を見て配備をやめる。最も速いが、印の消し忘れで配備が止まる新しい故障の型ができる。テーマのデータのロールバックは段階 4 から R2 の指し先で数秒なので、Pages のロールバックはコードの不具合のときだけになり、そこまでの速さは要らない。

### 9.3 数値の目標と根拠

- **`paperpilot-pages-production` の列に同時に入る `pages-release` の run の上限**: 呼び出し側ごとに「動いているもの」だけが列に入り、待ちは呼び出し側の group で待つ（列の外）。呼び出し側は 6 つ: `pages.yml`（(ii)）、`regen-themes` の group、`theme-feeds`、`theme-on-demand`・`collect-weekly`・`conference-on-demand` の各 (iii) の group。だから列にあるのは**高々 6 本 = 動いている 1 本＋待ち 5 本**。100 には遠い。
- **`pages-rollback.yml` が始まるまで**: ロールバックの workflow は、最初の step で `paperpilot-pages-production` の group で**待っている** `pages-release` を API で取り消す。ただし `pages-release` は再利用の workflow なので、待っているのは呼び出し側の run の中のジョブで、取り消せるのは**呼び出し側の run 全体**になる（2 回目のレビューの提案 4）。そこで取り消すのは `pages.yml`（push の配備だけの run）・`collect-weekly`・`conference-on-demand`・`regen-themes` の group・`theme-feeds` の run に限り、**theme-on-demand の run は取り消さない**（取り消すと依頼の run が `cancelled` になり、promote 済みのテーマの依頼が失敗に見える）。theme-on-demand の待ちの release は古ければ (i) の `admit` で約 1 分で抜ける。取り消した run は `cancelled` で終わり、知らせる（promote の commit は develop に残り、次の配備に含まれる）。後の push・呼び出しは今どおりロールバックの後に並ぶ。
- **時間の見積もり（保証ではなく実測からの見込み）**: `pages.yml` の develop の成功した run 40 本（2026-12-20 に `gh run list` で測った。validate・build・publish・full-validation を含む全経路）は中央値 5.7 分・p95 7.0 分・最大 8.5 分。ロールバックが待つのは、動いている 1 本の残り（典型 6 分以下）＋取り消さない theme-on-demand の待ちのうち、先端を持つ高々 1 本の全経路（典型 6 分）＋古いもの 1 本あたり約 1 分。だから**典型は 6〜12 分**。取り消しが効かない場合（§15）は待ち 5 本のうち先端を持つ高々 1 本が全経路、ほかは約 1 分なので、典型 6 ＋ 6 ＋ 4 × 1 ≈ 16 分。**保証として言えるのは「古い待ちの run は `admit`（最初のジョブの最初の step）で runner の起動を含め約 1 分で抜ける」ことだけ**で、分の上限は runner の空きと 1 本の時間に依る。段階 4 の始めの実測（下）で中央値と p95 を記録し、典型が 15 分を超えるなら (iv) を見直す。
- **runner の数（Free: 同時 20 ジョブ）**: 段階 4 の App の push 1 本が起こすのは `pages.yml`（`pages-release` は同時に最大 2 ジョブ: publish と full-validation）、`e2e`（3 ジョブ。develop は取り消さないので動いている 1 本＋待ち 1 本、同時は 3）、`data-audit`（1 ジョブ、5 分まで。concurrency が無いので、PR3 で `data-audit-${{ github.ref }}`・PR だけ取り消す、を付けて同時 1 にする）。`tests` は P だけの push では動かない（§9.4）。合わせて App の push の分は同時 6 ジョブまで。GitHub の書き手の run（各 group で 1 本ずつ、生成のジョブ 1〜2）と PR の CI（`tests` 2・`e2e` 3・`data-audit` 1）を足しても 20 より少ない見込み。段階 4 の始めに実測する。
- 測り方: 段階 3 は workflow のテストで形を固定し、計算で示す。実測は段階 4 の始め（Publisher の commit を 10 分に 5 本入れた後に、いまの known-good へのロールバックを 1 回流し、始まるまでの時間・列の長さ・同時のジョブ数を記録。本番に触るので段階 4 の切り替えの承認に含める）。

### 9.4 `tests.yml`（D-57-6 ★）

- develop への push の concurrency を commit ごと（`tests-push-${{ github.sha }}`）にし、取り消さない。PR は今どおり取り消す。
- push の `paths-ignore` に P だけを入れる（P だけを変える push では `tests` を走らせない）。今の GitHub の書き手の data の commit は `github.token` なので `tests` を起こしておらず、同じ扱いになる。データの検査は Container のゲートと `data-audit`（App の push で起動、会議の `lineage.json` も対象）が受け持つ。必須のチェック（`tests / test`）は PR だけに効くので、push の `paths-ignore` は影響しない（§15 で確かめる）。
- Container の image の build・配備は §5.5 の develop への push の workflow（ずれの集合の paths）の結果だけで判断し、develop の `tests` の結果に頼らない（取り消されうるため）。


### 9.5 PR3a（#788）で入れたもの（GitHub 側の手直し）

PR3 は大きいので 2 つに分けた: **PR3a（#788）= workflow の手直し**、**PR3b（#789）= 集計の再現性の測定と promote の検査**。ロールバックの待ちの取り消しと #782 の S5 は、下の理由で **PR3c（#791）** に分けた。

| 項目 | 入れたもの | 確かめ方（workflow の契約テスト `d57-stage3-pr3a.test.ts` ほか） |
|---|---|---|
| (i) `admit`（D-57-5） | `pages-release.yml` の `fast-publish` と `validate` の**最初の step**（新しいジョブは作らない、#602）。GitHub の compare API（`source_sha...develop`）で、develop が鮮度の確認のパスを変えていれば `stale=true`。その後の step はすべて `steps.admit.outputs.stale != 'true' && (今の条件)` で飛ぶ。`fast-publish` が stale なら `validate` も、`validate` が stale なら `build`（とその後の `publish`・`full-validation`・`record`）も飛ぶ。**疑わしいときは今どおり進む**（API の失敗、develop が ahead でない、変わったファイルが 300 以上、入力の形が違う）。配備の直前の今の鮮度の確認は残した | ジョブの一覧が変わらない、両ジョブの step 0 が `admit`、ほかの step がすべて守られている、パスの集合が配備の直前の 2 つの確認と同じ。`admit` の bash を偽の `gh`（本物の `jq` で答えを返す）で流す: データのファイル・admit の各パス・rename の元の名前 → stale、`apps/webx/` のような接頭辞だけの一致・admit の外 → stale でない、identical・behind・diverged・API の失敗・300 ファイル・不正な SHA → stale でない |
| (ii) `pages.yml` の concurrency | `pages-push-develop`・取り消さない・既定の待ち（1 本。新しい push が待ちを置き換える。新しい push の先端は古い commit を含む） | group と設定。どの workflow も `paperpilot-pages-production` を自分の group にしない（入れ子で自分を待たない） |
| (iii) 呼び出し側の concurrency | `theme-on-demand`・`collect-weekly`・`conference-on-demand` の `release` ジョブだけに `pages-release-caller-<workflow>`・取り消さない・`queue: max`。workflow と generate・promote には付けない（theme-on-demand の生成・promote は今どおり並んで走る） | 3 つの workflow で `release` だけが group を持つ |
| `data-audit` | `data-audit-${{ github.ref }}`、PR だけ取り消す（push は取り消さない。待ちは既定の 1 本で、最新の木を監査する） | group と設定 |
| `tests.yml`（D-57-6） | push は commit ごとの group（`tests-push-<sha>`）で取り消さない。PR と手動は今どおり ref ごとに取り消す。push の `paths-ignore` に P の 5 つの glob | 追跡中の `data/published` の**全ファイル**で「glob に当たる ⇔ `isServedRepoPath`」。PR の起動には path の条件が無い（必須のチェック `tests / test` は変わらない）。`served-path-set.test.ts` は tests.yml を「GitHub が import できないので写しを置き、テストで固定したもの」として認める |
| `cf/**` | push で起動する workflow はすべて branches を持ち、`cf/shadow` に当たらない（`branches-ignore`・枝の条件の無い push は落ちる） | 全 workflow を走査 |
| D-57-13 regen | 候補を包むパスと promote の許可パスを、**この run で変わったテーマのディレクトリだけ**（`git diff HEAD` と追跡外のファイルから、`data/published/themes/<slug>` の形に限る。作り直したテーマと、付属ファイルを作ったテーマ）＋今と同じ `lineage-cache` のファイルにした。集計 3 つは promote が先端から作り直す（theme-on-demand と同じ）。ディレクトリ名が形に合わなければ止まる | 一時の git の repo で package の step を偽の `pnpm` で流す: 変わった・新しいテーマだけが包まれ、集計のファイルと変わっていないテーマは入らない。何も変わらなければ state だけ。名前が違えば失敗 |
| D-57-14 theme-feeds | `commit-push` に `COMMIT_PUSH_REFRESH_THEMES_MANIFEST`（`commitAndPush` の `refreshAfterRebase`）: manifest は最初の commit に入れず、**rebase が通るたびに**先端の木から作り直して別の commit で上に積む。push が断られたら、その commit を外してから次の rebase をする（manifest で rebase がぶつからない） | 実の git（bare の remote）で: 直さない形では並んだ公開で 3 回とも rebase がぶつかって失敗する（今の不具合の再現）、直した形では push が通り manifest は先端のテーマを含む、push の後に別の公開が入ると 2 回目で作り直す、manifest だけの差分・差分なし、危ないパスを拒む。本物の manifest の生成器で書けること |
| #787 の提案（候補の `_quality.json`） | 確かめた結果、候補で `computeThemeQualityCli` を流すのは `regen-themes.yml` だけで、PR2 で凍結 → `--now` の順になっている。theme-on-demand・collect-weekly・conference の候補は `_quality.json` を持たない（promote が `--now <as_of>` で作る）ので直す所は無い | 全 workflow で、候補の `computeThemeQualityCli` は前の凍結の step の `as_of` を `--now` で受ける（1 か所）、ほかの promote の workflow は `_quality.json` を包まない |

- **ロールバックの待ちの取り消しを分けた理由（PR3c、#791）**: (1) `pages-rollback.yml` は workflow 全体に `paperpilot-pages-production` の concurrency を持つので、「最初の step で待ちを取り消す」は、前に並んだ release が全部終わるまで動かない（§9.3 の前提が今の形では成り立たない）。concurrency の無い前のジョブを足す形の変更が要る。(2) 取り消した run は `cancelled` になり、Worker の watchdog（`WATCHDOG_WORKFLOWS` に `pages.yml`・`regen-themes.yml`・`theme-feeds.yml`）が問題として知らせるので、S5 は Worker の変更になる。(3) §15 の「API で待ちを見分けられるか」は試験の workflow で確かめてから。§9.3 の見積もりのうち「取り消しが効かない場合（約 16 分）」が、PR3c までの見込み。
- 公開の基準・監査済み 4 テーマのバイトは変えていない（workflow の起動と並び、regen と theme-feeds の push の形だけ）。

### 9.6 PR3c（#791）で入れたもの（ロールバックの前の待ちの取り消しと S5）

- **形**: `pages-rollback.yml` から workflow 全体の concurrency を外し、本番を変えるジョブ（`rollback`・`smoke`・`record`）を呼ばれる側の `pages-rollback-apply.yml`（workflow 全体に `paperpilot-pages-production`・取り消さない・`queue: max`）に移した。3 つのジョブは今どおり列の 1 つの枠で続けて動く（`pages-release.yml` と同じ形。ジョブごとの concurrency にすると、間に release が割り込める）。呼ぶ側は `validate_target` → `cancel_pending` と `apply`（並んで動く。`apply` は `cancel_pending` を待たない）。
- **`cancel_pending`**: `validate_target` の後（confirm・target の誤りでは何も取り消さない）、develop だけ、`continue-on-error`、権限は `actions: write` だけ、秘密なし、入力は env だけ。選ぶ規則は `apps/pipeline/src/release/github/rollbackCancel.ts`: workflow は `pages`・`collect-weekly`・`conference-on-demand`・`regen-themes`・`conference-lineage-regen`・`theme-feeds` だけ（ファイル・`name`・event・run 名の形がすべて一致）、theme-on-demand はファイル・名前・run 名のどれかで当たれば取り消さない、develop で 24 時間以内に作られた終わっていない run、`release / …` のジョブが 1 つ以上あって**すべて `pending`**（試験 run 50582400211 で待ちはこの形）、ほかのジョブはすべて `completed`（regen-themes の `prod-e2e` だけは release の後なので未開始を許す）。どれかが合わない・読めないときは取り消さない（ロールバックは今と同じ速さのまま）。1 回で最大 20 本。取り消した run の id は 1 つの notice の注記 `pages-rollback-cancelled run_ids=<id>,…` に出し、job の要約に「ロールバックのために取り消した。promote の commit は develop に残り、次の配備に入る」と書く。
- **S5（watchdog）**: `checks.ts` は、`pages.yml`・`regen-themes.yml`・`theme-feeds.yml`（watchdog が見る workflow のうち取り消しうるもの）の最新の run が `cancelled` のとき、その run の作成の 1 時間前から終わりまでに作られた `pages-rollback.yml` の run（最大 5 本） の `cancel_pending` の注記にその id があるかを確かめ、あれば失敗として知らせない。ただし取り消しの前に失敗していた job（regen の `verdict` など。run の結論からは見えなくなる）があれば知らせる。記録を読めないときは今どおり知らせ、「確かめられなかった」と書き添える。注記を読むのは本リポジトリの check-runs の API だけ（`isRepoCheckRunUrl`）。regen-retry は run の結論を読まず `regen-pending.json` だけを読むので、取り消された regen を失敗と数えない（テストで固定）。
- **残り（ロールバックの実地の訓練で確かめる）**: 実際の呼び出し側（generate・promote の終わった regen など）で release のジョブが `pending` に見えること、`cancel_pending` の注記が check-runs の API で読めること、`apply` が列で待っている間に取り消しが効いて待ちが短くなること。
- 持ち越し（#782 の提案「stale で飛ばしたとき、新しい方の release が N 分以内に成功したかを watchdog で確かめる」）は別の Issue（#925）で追う。

---

## 10. 失敗の型と扱い

| 失敗 | 見つけ方 | 扱い | R2・develop |
|---|---|---|---|
| Container が途中で止まる（ホストの再起動） | step の失敗・lease の期限 | step の再試行、lease の期限で列に戻す（3 回まで） | 前の版のまま |
| ゲートの落ち（テーマに帰せる、I5。G7 の行の落ちを含む） | ゲートの出力の `slug` | publish: そのテーマは公開しない（依頼は「失敗」）。ingest: そのテーマを外し（指し先の版のバイトに戻して `holds` に入れ、その revert を develop に commit）、残りを通す。外したテーマは rebuild を 1 日 1 回まで入れ直し、超えたら知らせる。**regen との関係**: GitHub の `regen-pending.json`（`data/state`、GitHub だけが書く）はそのテーマを済みと記録したままになるので、やり直しは Publisher の `requeue`（rebuild）が受け持ち、regen の再試行には頼らない。外したことは知らせに regen の run ID とともに書く。**監査済みテーマ**: fixture の sha と結びついたテーマ（G4）を戻すと品質表で blocked になるので、外さずに帰せない扱い（下の行）にする | 残りは進む |
| ゲートの落ち（テーマに帰せない、I6） | `slug` が null、または監査済みテーマの ingest の落ち（G4） | `cursor` を進めない。取り込みを止めて知らせる。**新しい分野の公開も止める**（D-57-3 ★、§13） | 前の版のまま |
| コードのずれ（I7） | §5.5 | 30 分まで待つ。超えたら知らせて仕事をやめる | 前の版のまま |
| 先端が動いた（I3） | ref の更新が fast-forward でない | §5.4（乗せ直し 5 回、作り直し 3 回） | 使い切れば前の版のまま |
| 同じテーマの衝突（I4） | §5.4 で `T..T'` が同じテーマ S を変えた、または取り込みで `holds` の S を GitHub が変えた | Publisher の版が勝つ（S を Publisher の版のバイトにして commit）。GitHub の変更は S の rebuild として列に入れ直す（S ごとに 1 日 1 回）。超えたら入れ直さず知らせる。ほかのパスは止めない | 進む |
| GitHub の API の障害・上限 | 5xx・403 の secondary rate limit | Workflow の再試行（1・2・4・8 分）、使い切れば列に戻す | 前の版のまま（fail closed） |
| commit 済みで切り替えに失敗 | `committed` のまま 5 分 | 自動修復（PUB-CF-3）。DO が列の外で行う。§4.3 の 4 つの条件（`holds` が無い・`epoch` が変わっていない・チャネルの ref の最新の台帳の commit・R2 の目録があり検証を通る）がそろうときだけ切り替え、ほかは `superseded` にして rebuild を入れる。依頼の状態は §4.4 で直す | develop が先、R2 が後で揃う |
| `data_commit` が develop に無い | 毎日の突き合わせ | 公開を止めて知らせる（develop の ruleset が force-push を禁じるので起きないはず） | 止める |
| `data_commit` が同じなのにバイトが違う | 毎日の突き合わせ | 公開を止め、その commit から版を作り直して切り替え、知らせる | 直す |
| 台帳に無い App の commit・P の外のパス | 毎日の検査 | 知らせる（D-56-15 b の事後の検出） | — |
| Pages の列が伸びる（I9） | 列の本数・ロールバックの待ち | §9 の (i)(ii)(iii) | — |
| publish の出来事の時刻が未来（`event_time` > 今 ＋ 120 s） | 受け付けのとき | 仕事を受け付けない（依頼は失敗、知らせる）。`as_of` が単調に先へ進んで全行の `freshness` がずれるのを防ぐ | 前の版のまま |
| 先端の `as_of` が未来（`tip_as_of` > 今 ＋ 120 s、GitHub の書き手の時計） | 取り込みのとき | I6 の経路で知らせる。取り込みは止めない（拒んでも develop の値は直らない） | 進む |
| 目録の無い・壊れた `committed` の版 | 自動修復の条件 4 | 切り替えない。`superseded` にして rebuild を列に入れる | 前の版のまま |

---

## 11. 要件 I1〜I12 の満たし方とテスト

テストの多くは **Publisher の模擬**（DO の規則を純粋な関数にし、偽の GitHub（Git Data API と ref を持つ小さな模型）・偽の R2・偽の Container（ゲートの結果を台本で返す）を 1 つの仮想の時計で動かす。段階 1 の `pacerSimulation766.test.ts` と同じやり方）で書く。支払いは要らない。

| # | どう満たすか | テスト |
|---|---|---|
| I1 止まらない | 列は 1 本・lease は 1 つ（待ち合いが無い）。再試行はすべて上限つき（§4.2・§5.4・§5.5）。取り込みは GitHub の書き手を待たない（呼ばれたら列に 1 件入れるだけ）。使い切れば前の版のまま知らせる | 模擬: GitHub の書き手の commit を 1 時間に 0〜30 件でたらめに入れ、publish 200 件・ingest を流す。全部の仕事が `done` か `failed`（知らせつき）で終わる。lease の期限切れ・二重の Workflow（古い lease の書き込みが 409）。`failed` の後も R2 は前の版 |
| I2 commit が終わらなくならない | (1) §5.1 の 7。(2) §5.4 の `cursor` の条件。(3)(4) §3.4（`_quality.json` を `--now <as_of>` で固定） | 模擬: 同じ T で ingest を 2 回 → 2 回目は commit 0・切り替え 0。Publisher の commit X の後の ingest → 差分なし。**実物**: 集計 3 つの CLI を同じ T・同じ `as_of` で 2 回流し、3 ファイルともバイトが同じ（壁時計を 1 時間進めても同じ）。性質のテスト: `as_of` の関数は入力が同じなら同じ、≥ `tip_as_of`、≥ `event_time`、`generated_at` に依らない。未来の `generated_at` の行では G7 がその `slug` で落ちる（`as_of` は動かない）。publish の `event_time` > 今＋120 s は拒み、取り込みの未来の `tip_as_of` は知らせるだけで進む。§2.4 の 1 の再現（重なった 2 つの run）で、今の規則では落ち、★ では落ちない。**再試行の再現（3 つの run）**: A が凍結、A の 1 回目の push が B の promote で fast-forward でなくなり、A の 2 回目の試しの前に C（凍結は A より後）が promote する → A の 2 回目は C の後の先端から `tip_as_of` を読み直し、C のテーマの `timestamp_not_future` が落ちない（ループの前に 1 回だけ決める今の形では落ちる） |
| I3 先端と集計が揃う | 毎回 T から作り直す。`T..T'` が P か入力を変えたら作り直し（§5.4） | 模擬 (a): Publisher の公開と GitHub の書き手の commit をあらゆる順で入れ、最後に develop の先端の P のバイト = R2 のいまの版、集計を何度作っても同じ。集計のファイルだけを変える GitHub の commit でも作り直しになる |
| I4 同じテーマの衝突が終わる | Publisher の版が勝つ、1 日 1 回の入れ直し、ほかのパスは止めない | 模擬 (c): 同じ S を GitHub と Publisher が交互に変える。S の入れ直しは 1 日 1 回、超えたら知らせ。ほかのテーマの取り込みは止まらない。仕事の数が有限 |
| I5 テーマのゲートの落ち | 落ちたテーマだけ外す（§10） | 模擬: 3 テーマの取り込みのうち 1 つが落ちる → 2 つは公開、1 つは `holds`、`cursor` は進む。G7 の行の落ちも同じ。regen の commit のテーマを外すと `requeue` に入る。監査済みテーマの ingest の落ちは外さず I6 になる。fixture の項目を変えた再監査の PR の取り込みは `allowReaudit` で通り、戻されない |
| I6 帰せない落ち | `cursor` を進めず知らせる。公開も止める（D-57-3 ★） | 模擬 (d): 集計のゲートが落ちる → `cursor` そのまま、知らせ 1 回、publish は待ち、直った commit が来たら再開 |
| I7 どの設定 | 設定は T、コードは image、ずれは待つ（§5.5） | 模擬: 設定だけ変わった T で、公開と取り込みが同じ集計のバイト。コードのずれで待ち、30 分で知らせ。性質: 同じ (T, 候補, image) → 同じバイト（Container のゲートの CLI を 2 回流して比べる、実物） |
| I8 削除と rename | 今の規則のまま（§6.2）: 候補は上書きで、削除・rename を表せない。基点の後に消えたパスは G2 で落ちる（data-only の検査と同じ）。人の PR が develop で消したパスは ingest で `removed` に記録し、版から外す。P の外は取り込まない | 模擬 (e): 候補がファイルを消す → G2 でそのテーマに帰して落ちる（今の data-only 表と同じ判定、PR5 で GitHub の promote と比べる）。人の PR のファイルの削除・テーマの rename・テーマのディレクトリの削除を ingest → R2 の版の `files`・`removed` と Function の 404 に出る。会議のファイルの変更では版が変わらない |
| I9 Pages の列 | §9 | workflow のテスト: `admit` が `validate`・`fast-publish` の最初の step（新しいジョブではない）、`pages.yml` の concurrency、(iii) の 3 つの group、`data-audit` の group、paths ⊇ 鮮度の確認の集合 ＝ `admit` の集合。段階 4 の始めに実測（§9.3） |
| I10 `data/state` | 段階 3〜5 は Publisher が書かない。引き渡しの手順（§8） | Publisher の許可リストのテスト（`data/state` を含む tree を拒む）。模擬 (f): 引き渡しと戻しで、どの時点でも書き手が 1 つ、バイトが失われない |
| I11 Publisher の commit の見分け | 台帳の SHA（commit object を作った時点で記録） | 模擬: ref の更新の直後に Workflow が止まる → 次の仕事が台帳で X を見つけて `committed`。台帳に無い bot の commit は GitHub の書き手として扱い、毎日の検査で知らせる |
| 自動修復とロールバック（PUB-CF-3、§4.3・§7） | 修復は DO の列の外の操作で、`holds` が無い・`epoch` が `build_epoch` と同じ・チャネルの ref の最新の台帳の commit・R2 の目録が検証を通る、のときだけ。ロールバックの revert は悪い版そのものが変えたパスだけ | 模擬: (1) 動いている仕事の commit X の直後に rollback(to = Vp) → X は修復で切り替わらず `superseded`、rebuild は Vr の後。(2) 古い commit 済みの版が残っている → 新しい台帳の commit があるので切り替わらない。(3) 何も起きていない「commit 成功・切り替え失敗」→ 5 分で切り替わる。(4) `failed` で終わった publish の commit が後の版で公開 → 依頼は `published` に直る（§4.4）。**(5) 目録の無い版（N1）**: `committed` の版 V の目録を R2 から消す（または壊す）→ 修復は V に切り替えず、`superseded` と rebuild。指し先は目録のある版だけを指し、Function は 404 の全体の停止を出さない。(6) 目録を書いた直後・ref の更新の前に Workflow が止まる → X は ref に無く、V は切り替わらない（`abandoned`）、次の仕事が先端から作り直す。(7) 修復は lease を持つ仕事が動いている間にも走り、その仕事の `flip` は `epoch` の比較で失敗して列に戻る。(8) 段階 3 の条件 3 は `cf/shadow` の台帳の commit で判定する |
| I12 ずれの判定 | 10 分ごとの確認と毎日の突き合わせが design 56 §2.4 の表の 5 つの状態を出す | 模擬: 5 つの状態をそれぞれ作り、判定が合う。毎日の検査が `cf/shadow` に人工的に作った `apps/**` を触る App の commit を見つける（段階 3 の受け入れ） |

design 56 §4.1 の段階 3 の受け入れの (a)〜(g) との対応: (a) = I3、(b) = I2、(c) = I4、(d) = I6、(e) = I8、(f) = I10、(g) = I9。

---

## 12. 段階 3 の PR とテスト・受け入れ

| PR | 中身 | テスト・受け入れ | 支払い・外の準備 |
|---|---|---|---|
| PR0 | 本書（design 57） | Opus のレビューで PASS | 不要 |
| PR1 | safety-contracts に PUB-CF-1〜6 の行と、今の PUB 行の対応表（§6.1 の PUB-70 の各行 → G# を含む）。契約テストの骨組み（行 ID の存在、§3.1 の P がただ 1 つの定義、§6.1 の対応が表の全行を覆う） | 行の検査のテスト、`served-path-set.test.ts` | 不要 |
| PR2 | 版の形式のライブラリ（目録の型と検証、P、§3.4 の `as_of`、§5.2 の作り直し、`removed`）。GitHub の promote にも同じ `as_of` の規則（max(凍結の時刻, 先端の `as_of`)、未来の時刻を拒む）を入れる（§2.4 の 1 を塞ぐ）。**`computeThemeQualityCli --now <as_of>` を足し、`refreshCommandsFor` から渡す（B1）** | 性質のテスト（I2・I8）、§2.4 の 1 の再現テスト、**再試行のたびに `tip_as_of` を読み直すことの 3 つの run の再現テスト**（§11 の I2）、`regen-themes.yml` の候補の `computeThemeQualityCli` に `--now` があることの workflow のテスト、集計 3 つを 2 回作ってバイトが同じ（壁時計を動かしても）。**監査済み 4 テーマの品質表の行は、`as_of` が同じなら古い規則と新しい規則でバイトが同じ**（`audit.evaluated_at` は `as_of` なので、`as_of` が変わる回は比べない） | 不要 |
| PR3 | 集計の再現性の測定（develop の data の commit で、集計 3 つを作り直して元のバイトと比べる。design 56 §9 の「一致の割合」。PR2 の前の commit は `_quality.json` を除いて比べ、PR2 の後の commit は 3 つとも比べる）と、GitHub の側の手直し: regen の許可パスと包むパス（D-57-13）・theme-feeds の rebase ごとの manifest の作り直し（D-57-14）・`pages-release` の `admit` の step・`pages.yml` の concurrency・呼び出し側の concurrency（D-57-5）・ロールバックの待ちの取り消し（theme-on-demand を除く）・`data-audit` の concurrency・`tests.yml`（D-57-6）・`cf/**` で起動する workflow が無いこと | workflow のテスト、regen の候補が作り直したテーマだけを持つテスト、theme-feeds の push の前に manifest が先端から作り直されるテスト、測定の結果を本書に追記 | 不要（本番の workflow を変えるので Opus のレビュー） |
| PR4 | Publisher DO（§4）を純粋な規則＋DO の殻で。フラグ `PUBLISHER_ENABLED` が無ければ 404。Publisher の模擬（§11） | §11 の模擬のテストすべて（**目録の無い版を修復が切り替えない (5)・目録の後 ref の前に止まる (6)・lease の外の修復 (7)** を含む）。§5.1 の順（目録を書いてから ref の更新）を手順の関数のテストで固定 | 不要（DO の追加は Worker の migration。マージで deploy されるが無効のまま） |
| PR5 | Container のゲートの CLI（T と候補のディレクトリを受け取り、§6 の順で流し、判定の JSON と P の sha256 を出す）。今の promote（data-only 表）と同じ入力で同じ判定・同じバイトになることを、手元の bare repo で両方を流して比べる。ずれの集合（ゲートと集計の CLI の import の閉包）を作るスクリプトとそれを固定するテスト（§5.5） | 固定の候補の組（通る・縮む・blocked・監査済みの変更・スキーマ違反・許可の外・ファイルの削除）で GitHub の promote と判定が一致、通る組でバイト一致。閉包のテスト | 不要（Node で流す。image では PR8 で） |
| PR6 | GitHub App の commit の client（§5.3、偽の GitHub で。token は仕事ごとに `contents: write` だけに絞る、§5.7）と、毎日の検査（App の commit のパス、台帳に無い App の commit を develop と `cf/shadow` で探す、`handback` の例外、`cf/shadow` が前日の先端を含む） | 偽の GitHub でのテスト。段階 3 の ref が `cf/shadow` の定数で develop を更新しないこと | 不要（App の作成と秘密の登録はオーナー、PR8 の前） |
| PR7 | Pages Function（`_routes.json` は P から作る、ヘッダーの付け直し、指し先の 10 s、無いパスの歯止め） | PUB-CF-6: 今の本番の静的な JSON の応答のヘッダーを curl で取り、Function の応答と比べるテスト（§15 の「ヘッダーの一覧」をここで測る）。**本番の build に Function が入らない（または `_routes.json` の `include` が空）ことのテスト** | 本番では P のパスを Function に通さない（PR8 まで）。preview で動かすのは PR8 |
| PR8 | Workflow の配線（`theme-build` の影の形と、regen・theme-feeds・collect の取り込みの影）、R2（公開なし）、Container でゲート、`cf/shadow` への commit、preview の配備で `shadow` を見る。develop への push での image の build・配備（§5.5、段階 2 の残りで入っていなければここで） | **段階 3 の受け入れ**（design 56 §4.1）: PR2 の後の commit で 10 回続けて判定と木のバイトが GitHub と一致。取り込みの影の一致の割合を記録。「commit 成功・切り替え失敗」を人工的に起こして自動修復。毎日の検査が人工的な `apps/**` の commit を見つける。ロールバックの練習（§7）。Function のヘッダーの一致 | **要: Workers Paid・R2（オーナー）、GitHub App の作成（権限は §5.7 の 2 つ）と秘密（オーナー）、取り込み端点のトークン（オーナー）、Workers Builds の Preview Builds が off の確認（オーナー、§5.6）**。【段階 2 待ち】段階 2 の PR4〜6 の後 |

- PR1〜PR7 は今すぐ進められる。PR8 は段階 2 の残り（Workflow・R2・測定）の後。
- **PR4 の実装で決めたこと（#790）**: (1) DO は SQLite の DO（`new_sqlite_classes`、migration v3）で、§4.1 の表は「表の行ごとに 1 つのキー」（`queue:<id>`・`version:<id>`・`ledger:<sha>` など）で持つ。1 つの値が上限まで伸びないため。(2) 段階 3 の DO は `shadow` のチャネルだけを受け付ける。(3) `register_version` で commit するかを宣言させ（`will_commit`）、commit する版は「台帳 → 目録 → ref → 切り替え」以外の順を拒む。commit しない版（`data_commit` = T）は「目録 → 切り替え」だけ。(4) 修復の条件 3 は保守的に「ref にあると確かめた台帳の commit、または結果の分からない `committing` の commit のうち最も新しい」で判定する（結果の分からない後の commit があれば修復しない）。(5) ref の結果の分からない commit は、次の仕事が `claim` で受け取り、ref にあるかを調べて返す（`ref_observed`）。ref に無ければ前の lease の版を `abandoned`、ref にあって版が `abandoned` なら切り替えず作り直しを入れる（S6）。(6) ロールバックは別のロールバックが進んでいる間は拒む。指し先が非同期の読みの間に動いたら 409（S4）。(7) DO の目録の検査は条件 4 に要る部分（スキーマ名・DO の行との一致・P の中のパス・集計 3 つ・object の有無）で、完全な検証は Workflow の読み戻し（`version/manifest.ts`）が受け持つ。R2 の binding（PR8）までは読み手が無く、閉じた側に落ちる。(8) 監査済み 4 テーマの一覧は `lineage-audit-fixtures-v1.json` のテーマと一致することをテストで固定。(9) **PR4 の Opus のレビュー（FAIL、head `0b548f15`）への対応**: §7 の 4（ロールバックが進行中のまま残らない）。DO の書き込みは 1 回のトランザクション（SQLite の `transactionSync` と同期の kv。無い環境では `transaction`）で、失敗したら DO のメモリを保存から読み直して 500 を返す（メモリと保存がずれない）。`request_id` は `/^[A-Za-z0-9._-]{1,128}$/`、仕事の payload は JSON で 16 KiB まで、理由・詳細の文字列は 512 文字で切る。各表に保持の期限（終わった依頼・時間・ロールバック・古い版は 30 日、件数の上限つき。指し先の版、holds とロールバックが名指す版、チャネルごとに新しい切り替え済みの 50 版、未解決の版、ref ごとに最新の台帳の行は消さない）。`prepare_commit` はロールバックの hold 中と `build_epoch` ≠ 指し先の `epoch` のとき R2 を読む前に 409。版がまだ `built` の台帳の commit が ref で見つかったら知らせる（目録より先に ref が動いた）。前のロールバックが「悪い版」とした版はロールバックの行き先にできない。保存のたびに全部の行を直列化して差分を取る作りは残す（保持の期限で行数は数千まで）。段階 4 で DO の CPU 時間を測り、要れば変わった行だけを書く形にする。(10) **運用の注意**: Worker の変数 `PUBLISHER_ENABLED` を外すと `/api/publisher` は 404 になるが、**DO の 5 分ごとの alarm（lease の期限切れ・保持の削除・§4.3 の自動修復）は止まらない**。DO が一度でも動いた後に完全に止めるには、alarm を消す操作を足すか、DO の class を外す migration が要る。R2 の読み手（PR8）が無い間は修復は切り替えない（条件 4 が閉じた側に落ちる）。(11) **PR5 で決めること**: 悪い版が新しく足したテーマをロールバックの revert が消すとき、G2 の削除の拒否をどう当てるか（今の Pages のロールバックはそのテーマを消す。公開の基準を変えない形を PR5 で選ぶ）。→ PR5（#796）で決めた: Publisher は消さない。stuck＋人の PR（§7、D-57-16 ★a）。 (12) **PR4 の再レビュー（PASS）の提案への対応（#795、フラグを入れる前）**: `clear_rollback_hold` の `rollback_id` と明示の確認（§7 の 5）、`pending` の仕事への `mark_rollback_stuck` は `force`。`prepare_commit`・`rollback` は R2 を読む（await）前に使った版の `data_commit`・`build_epoch` を規則に渡し、読んだ後の版と違えば 409（`version_changed`・`target_changed`）。SQLite の DO では書き込みの失敗の後の読み直しを `storage.kv.list()` で同期に行う（読み直しの await の間に他の要求が古いメモリを見ない）。`alarm()` は次の alarm を先に入れる（途中で投げても 5 分ごとが途切れない）。保持: hold の間の stuck のロールバックの記録と、残っている published の依頼が指す版は消さない。入力の型: `rollback` の `slug`・`bad_version_ids`・`to_version_id`・`channel`、`exclude_theme` の `version_id`（同じチャネルの既知の版）は 400（500 にならない。不正なチャネルで指し先の行を作らない
- **PR5 の実装で決めたこと（#796）**: (1) ゲートの CLI は promote の木の作り方をそのまま使い、data-only 表の行を §6.1 の対応で流す（§6 の「ゲートの CLI」）。CLI は作った木の中のもの（T のコード）を流し、image のコードと同じであることは §5.5 のずれの集合で保つ。(2) 候補は上書き（§6.2）。PR2 の `rebuild.ts` の削除の読み方を直した。(3) PUB-07・PUB-19: 候補のディレクトリが無い・ファイルが 0 件なら G1 で拒む（今の promote と同じ）。T と同じバイトの候補は拒まず、ゲートは通って `changed: false`（commit しない）。safety-contracts の行き先の表に書いた。(4) G8 は `selectDataOnlyTests` を `dataTestPlace` で 2 つに分けた半分（公開データだけを読むテスト）。build 出力を読む印（`OUT_DIR`・`apps/web/out` など・`@reads-built-site`）が 1 つでもあれば `pages.yml` の配備の前へ。2 つの和が data-only の選択と一致し、重ならないことをテストで固定。(5) `publisherGates.ts` の行の照合は部分文字列をやめ、表が使うコマンドの組み立て（`promoteHooks.ts` の書き出した builder）と完全に一致するかで見る（#782）。(6) served-path の走査を `apps/*`・`packages/*` 全体（`test`・`fixtures`・`e2e`・`node_modules`・build 出力を除く）と `.json` に広げ、ヒューリスティックであることをテストのコメントに書いた（#782）。(7) ロールバックの revert と G2（§7、D-57-16 ★a）。(8) ingest（候補なし、T の中の削除を `removed` に記録する）と基点の選び方（段階 4 は指し先の `data_commit`）は PR8 の Workflow で配線する。PR5 の CLI は publish・rebuild の形（T＋候補）。
- **PR5b（#802、#798・#797 のレビューの指摘）**: (1) G4(a) を監査済みテーマの `lineage.json` だけに絞った（§6 の G4。theme-feeds が毎週 commit する横のファイルは縛らない。今の promote は (a) を見ていないので公開の基準は変わらない）。一致のテストの「意図した違い」は無くなり、theme-feeds 型の commit の上の公開が通る組を足した。(2) D-57-16 を書き直した（§7）: 戻せる部分は commit、足されたファイルのあるテーマだけ `held`、`retry_rollback` で外す。DO に `done` の `held`・`retry_rollback` を足した。(3) 一致のテストで、落ちる組ごとに promote の落ちた場所と理由を固定。(4) `gate.test.ts` の文字列が data-only のテストの選択に拾われていたのを直した（ビルドの出力のパスを書かず、`promoteHooks.ts` の builder で比べる）。(5) #797 のレビュー: `reverted_tip` が悪い版の commit なら拒む、`*` の hold の `rollback_id`、`transactionSync` の失敗の後の `kv.list()` の失敗で poisoned＋`ctx.abort()`（以後は 503、alarm も流さない）、`reverted_tip` と `confirm_ref_reverted: false` の矛盾は 400、`*` の hold が 6 時間立ち続けたら知らせる（§7 の 5）。**残り（PR8 で）**: ingest で監査済みテーマの横のファイルだけがテーマに帰せる落ち（空の feed など）になったとき、今の `exclude_theme` は監査済みテーマを外さず I6 にする（保守的。`lineage.json` は変わらないので外しても fixture の sha とは食い違わない。緩めるかは PR8 で決める）。
- **PR6 の実装で決めたこと（#799）**: (1) `apps/api/src/publisher/github-app.ts`（App の JWT・installation token・REST の呼び出し）、`commit-client.ts`（§5.3 の commit の client）、`daily-check.ts`（毎日の検査）。どこにも配線していない（route・Workflow・secret は PR8、App の作成はオーナー）。(2) token は仕事ごとに `{repositories: [本リポジトリ], permissions: {contents: write|read}}` で作り、返ってきた権限・リポジトリが頼んだものより広ければ（`metadata: read` のほか）その場で取り消して使わない。秘密鍵は引数だけで受け、ログ・エラーの文に出さない。GitHub の鍵の形（PKCS#1）も WebCrypto で読めるように PKCS#8 に包み直す。(3) ref はモジュールの定数 `STAGE3_REF` = `refs/heads/cf/shadow`（PR4 の `CHANNEL_REF.shadow` と同じ値）で、client の引数に ref は無い。書き込みはすべて `assertStage3Write` を通り、ほかの ref のパスを拒む。develop は読むだけ（`DEVELOP_REF` は読みの定数で、ソースに 1 回だけ現れることをテストで固定）。`force: true` は送らない。(4) **`cf/shadow` が無いときの最初の commit**: 親を `[T の最初の親, T]` にして、ref をその commit で作る（§5.6 の「App が ref を作る」）。PR4 の台帳の規則（親は 2 つ、2 つ目が T）をそのまま満たすため。`cf/shadow` の先端が T そのものなら作らない（親が 2 つにならない）。(5) ref の更新の 422 は文言で分ける: fast-forward でない → `not_fast_forward`（§5.4 へ）、最初の commit が競った → `ref_already_exists`、`cf/shadow` が消えた → `ref_missing`。ほかの 422 は再試行しない誤り。5xx・429・速さの制限の 403・通信の失敗は `retryable`（§10 の 1・2・4・8 分は Workflow の側）。(6) 512 KiB 以上のファイルは先に blob を作る（tree の `content` の上限は §15 で未確認なので保守的に）。tree の項目はパスの順に並べる（同じ入力で同じ要求）。(7) 許可リストは P（`isServedRepoPath`）・mode 100644・20 MiB 以下・`..` などの無いパス・重なりなし・空でない。`handback` だけは §8 の表の 1 ファイルで削除なし。許可リストと P が全 tracked ファイルで一致することをテストで確かめる（§3.1 の三者の 1 つ）。(8) 毎日の検査は `contents: read` の token で読むだけ。App の commit の「変えたもの」は、親が 2 つなら 2 つ目の親（T）との差、1 つならその親との差（`cf/shadow` の線との差にすると develop の人の変更まで App のものに見えるため）。mode は commit の木を階層ごとに読む。`cf/shadow` の履歴は develop の履歴を含むので、develop にある commit は develop の側で 1 回だけ数える。知らせ: 許可の外のパス（rename の元も）・100644 でない mode・台帳に無い App の commit・台帳と違う ref・台帳と違う親・親が 0 個か 3 個以上・`handback` の違反（台帳の `handback` の commit が表の 1 ファイルだけを書いていない）・`cf/shadow` が前日の先端を含まない（compare が `ahead`/`identical` でない、前日の先端が消えて 404 も含む）・`cf/shadow` が消えた。各知らせに次の日も同じになる `key`（watchdog と同じ重複の抑え）。前日の先端の保存と知らせの送り先は PR8。
- **PR7 の実装で決めたこと（#800）**: (1) Function のコードは `apps/api/src/pages-function/`（`serve.ts` の `ThemeDataServer`・`headers.ts`・`routes.ts`・`entry.ts`）。Pages が Function を拾うのは deploy の作業ディレクトリの `functions/` だけで、本番の `wrangler pages deploy` はすべて `pnpm --filter @paperpilot/api exec`（作業ディレクトリ `apps/api`）なので、`src/` の下に置けば本番には入らない。PR8 が `cf-shadow` の preview の配備にだけ入れる。**本番に Function が無いことのテスト**（`prod-off.test.ts`）: workflow の全 `wrangler pages deploy` が `apps/api` から走り、そこ・repo の根・`apps/web`・`apps/web/out` に `functions/` が無い、tracked の `functions/`・`_worker.js`・`_routes.json` が無い、web の build の script がそれらを書かない、build 済みの `out` に `_routes.json`・`_worker.js` が無い。入っても、フラグ `PP_THEME_FUNCTION` がちょうど `shadow` で R2 と指し先の binding がそろうときだけ動き、ほかは `next()`（今の静的な応答そのまま）。(2) `_routes.json` は `@paperpilot/core/served-paths` の `servedRouteIncludes()` から作る: `["/themes/*", "/lineage-quality-v1.json"]`（design 56 §6.1 と同じ。Pages の glob は slug の形を書けないので P の上位集合で、Function は `servedRepoPathForUrl` が null のもの（`/themes/` のページ・`/themes/index.txt` など）を静的なファイルに渡す）。`off` の形は `include` が空（PR8 より前に `functions/` を本番に置く必要が出たときの予備。空の `include` を Pages が受け付けるかは未確認）。(3) **PUB-CF-6 のヘッダー（§15 の「ヘッダーの一覧」を測った、2026-12-20、`paperpilot.pages.dev`）**: 200 は `content-type`（拡張子から、`feed.xml` は `application/xml`）・`access-control-allow-origin: *`・`cache-control: public, max-age=0, must-revalidate`・ETag と、`_headers` の `/*` の 5 つ（CSP `frame-ancestors 'self'`・HSTS・`nosniff`・Referrer-Policy・Permissions-Policy）。無いテーマは 404 で `text/html; charset=utf-8`・`no-store`。If-None-Match の 304 は CORS・`nosniff`・セキュリティのヘッダー。curl で 7 つのパスと 304 を記録して fixture にし、Function の応答と比べる（edge が付ける `date`・`cf-ray`・NEL・`alt-svc`・`server`・`content-encoding` と値の違う ETag は名前だけ）。`csp-hash.ts` の `/*` の規則ともテストで一致させる。(4) ETag は中身の sha256（静的な応答の値とは違う。304 は R2 を読まずに答える）。(5) 指し先は isolate ごとに 10 s。版に無いパスは 2 s に 1 回まで指し先を取り直し、取り直しても無いパスは 5 s だけ 404 を覚える（1000 件まで）。P の外のパスは取り直さない（slug の形は P の一部）。版の目録（スキーマ・チャネル・版 ID・P の中のパス・sha256・集計 3 つ）が通らない・指し先が読めない・object が無いときは 503 `no-store`（指し先の読みの失敗中は古い指し先で答える）。静的なコピーには落ちない（§3.3）。(6) 指し先の読み口（`PUBLISHER_POINTER` の `GET /pointer?channel=`）と R2 の binding は PR8 で作る。(7) `copy-data.ts`（と同じ判定の `webArtifact.ts`）の feed の slug は 80 文字まで許していたが、slug を作る側はすべて 64 文字（`packages/core/src/slug/theme.ts`）、今の最長は 42 文字。P の判定（64 文字）に揃え、静的なサイトと Function が 65〜80 文字の slug で食い違わないようにした（コピーされるファイルは 511 件のまま）。feed を書く側（`themeFeedsCli.ts`）の 80 文字は書き手の許しで、配る集合ではないので残した。
- **PR6・PR7 の硬化（#805、#801・#803・#804 のレビューの指摘）**: (1) `assertStage3Write` を完全一致の許可リストにした: `POST <base>/git/blobs`・`/git/trees`・`/git/commits`、`POST <base>/git/refs`（body の `ref` が `STAGE3_REF` のときだけ）、`PATCH <base>/git/refs/heads/cf/shadow` の 5 つだけ。`endsWith` や正規表現は使わない。PR6 の守りを通っていた抜け道（入れ子の refs のパス、クエリ文字列、`PUT /contents`、`POST /merges`）は probe のテストで固定（`apps/api/test/publisher/review-805.test.ts`）。(2) `withInstallationToken(opts, fn)`: 仕事の token を `finally` で必ず取り消す（取り消しの失敗は無視、仕事の結果・誤りが優先）。(3) `POST /git/refs` の 422 も文言で分ける: `Reference already exists` だけが `ref_already_exists`、ほかは再試行しない誤り。(4) 毎日の検査は `since`（書き手が選べる日付）をやめ、各 ref の先端から前回の実行が記録した先端までを compare で遡る（`previous_tips`、develop は必須＝初回は App を入れたときの develop の先端、`cf/shadow` は初回 null で develop の前回の先端から）。返す `tips` を次の回の起点にする（保存は PR8）。`cf/shadow` の first-parent の commit で台帳に無いものは書き手を問わず `unledgered_shadow_commit`（first-parent を develop の履歴に入ったところで止める）。compare が 300 ファイル以上を返した App の commit は `diff_truncated`、前回の先端が見つからない・commit が多すぎて読み切れないときは `walk_incomplete`。`collectDailyCheckInput` は token が `read` でなければ拒む。(5) Function: `/themes/*` に回ってきた要求で、パーセントのデコードと連続する `/` の畳み込みをすると P に当たるが、そのままでは当たらないもの（`/themes/%61lpha/lineage.json` など）は 404（静的なファイルに渡すとデコードされて古い静的なコピーが返るため）。指し先の読みが失敗し続けるとき、古い指し先は読んでから 60 s まで使い、それを超えたら 503。`manifest_key` は `^releases/(shadow|prod)/<stamp>-<版 ID>\.json$` で、チャネルと版 ID が指し先と一致しなければ拒む。(6) **R2 を信じる範囲**: バケットは非公開で書くのは Publisher だけ、object は中身の sha256 の名前（`objects/sha256/<hex>`）で、名指す目録は書いた後に確かめる（§5.1 の 9）。Function は本文の sha256 を計算し直さない（1 回の応答で最大 20 MiB を溜めることになるため）。壊れた object は正しい ETag で違うバイトを返しうるので、R2 の完全性は Publisher の書く側の確認とバケットが非公開であることに頼る。(7) `clear_rollback_hold`: `held_slugs` が空でないロールバック（足されたファイルで保留し、その後 `retry_rollback` から stuck になったもの）は `reverted_tip` が必須（`confirm_ref_reverted` だけでは 409 `reverted_tip_required`）。
- **PR8 の前の硬化（#808、#806 のレビューの提案）**: (1) 毎日の検査: develop の前回の先端から今の先端への compare が `diverged`／`behind`（force-push か巻き戻し）なら `develop_rewritten`（入力に `develop_continuity` を足した）。(2) **anchor の規則**（`CollectOptions` の説明に書き、`collectDailyCheckInput` で強制）: 返す `tips` は、その ref の遡りが前回の先端まで欠けずに届いたときだけ進む。遡りに問題のある ref（`anchor_missing`・`too_many_commits`・`total_commits_missing`）は前回の anchor のままにし、読めなかった範囲を次の回にもう一度遡る（`walk_incomplete` は人が直すまで毎日出る。黙って飛ばさない）。(3) `cf/shadow` が消えたら `tips.shadow` は最後の non-null の先端のまま（一度見た後は null にしない）。`shadow_missing` は毎日出続け、作り直された `cf/shadow` は最後の先端と比べる（含まなければ `shadow_rewritten`）。(4) compare の答えに `total_commits` が無いときは、読み切れたか分からないので `walk_incomplete`（理由 `total_commits_missing`）。(5) Function: 回ってきた要求の path をデコードし、`\` を `/` に、連続する `/` を 1 つにしてから `new URL(decoded, origin).pathname` で正規化（ドットの区切り・`%2e`）し、その形・末尾の `/` を外した形・小文字にした形のどれかが P に当たるのに、元の path がちょうど P でなければ 404（大文字小文字の違い、`%2F` の陰のドットの区切り、`%5C`、末尾の `/`、path に埋めた `?`/`#`）。今 repo にある配るファイル（P のすべて）がそのまま 200 であることをテストで確かめる（`apps/api/test/pages-function/review-808.test.ts`）。URL の解析が先に P に直すもの（`/themes/alpha/./lineage.json`・生の `\`）は P そのものなので R2 から答える。静的な build から P のファイルを外すのは PR8 で（preview の配備の形を決めるとき）。(6) 書き込みの許可リスト: `PATCH <base>/git/refs/heads/cf/shadow` は body の `force` がちょうど `false` のときだけ（無い・`true`・`"false"` は拒む）。`OWNER_REPO_RE` は `.` と `..` だけの名前を拒む。(7) token の取り消しは `AbortSignal.timeout`（5 s）で待ちを切り、失敗（時間切れ・HTTP の誤り）は token を含めずにログに出す（投げない。token は 1 時間で切れる）。
- **PR8 で扱うこと（#804 のレビュー）**: (1) pipeline の `planRevert` と S3（stuck）の止め方を apps/api の `planRollbackRevert` と一つにそろえる（どちらの経路でも同じ条件で `held`／stuck になる）。(2) 再試行したロールバック（`retry_rollback`）の仕事は ingest の形のゲート（G1〜G10 の ingest-mode）を通してから commit する。(3) 部分的な revert（`held` で終わる仕事の commit）が G1〜G10 を通ったことを `done` の前に確かめる（Workflow が判定の JSON を渡し、DO が持つ）。(4) 監査済みのディレクトリに後から足されたファイル（`lineage.json` 以外）を監査の fixture に結びつけるか（今は G4(a) が `lineage.json` だけを見る）を決める。
- **PR8 の分け方（#875）**: PR8 は GitHub App（オーナーのログインが要る）が無くても進められる部分から順にサブ PR に分ける。

| サブ PR | 中身 | App |
|---|---|---|
| PR8a（#876） | 上の「PR8 で扱うこと」(1)〜(4) の純粋な規則（revert の計画を 1 つに、ロールバックの版のゲートの判定を DO で確かめる、監査済みのディレクトリに後から足されたファイルの決め） | 不要 |
| PR8b | ゲートの CLI の ingest の形（候補なし、T の中の削除を `removed` に、G4(a) の ingest の形と再監査） | 不要 |
| PR8c（#884） | Container の影の生成の出力にゲートを流し、判定を run の要約・`/status`・R2 に出す。判定と木・目録の結びつけ、#878 (b)、DO の `gate.mode` の確かめ、#881 の提案 | 不要（pipeline-deploy の dispatch だけ） |
| PR8d（#890） | R2 の版の書き込み（`objects/sha256/*`・`releases/shadow/*` の目録、目録は ref の更新の前）を影のバケットに。指し先の切り替え・公開はしない | 不要 |
| PR8e | `cf/shadow` への commit・台帳・乗せ直し、theme-build の影と取り込みの影の配線、毎日の検査の前回の先端の保存と知らせ | **要** |
| PR8f | `cf-shadow` の Pages preview で Function を on、runbook に App の秘密と期限、Preview Builds が off の確認 | **要**（オーナーの確認も） |

  段階 3 の受け入れ（10 回続けての一致・取り込みの影の一致の割合・自動修復・毎日の検査・ロールバックの練習）は PR8e・PR8f の後で測る。
- **PR8a の実装で決めたこと（#876）**: (1) revert の計画は `@paperpilot/core/rollback-plan` の `planRollbackRevert` ただ 1 つ。apps/api の `plans.ts` は監査済みテーマの既定（`AUDITED_SLUGS`）を足すだけ、pipeline の `planRevert` は版の目録の `files`（`ReleaseFileEntry`）を sha256 の表に直して呼ぶだけ。仕事の終わり方は `revertOutcome`: `refuse` があれば stuck（何も commit しない）、無くて `held_slugs` があれば held（`restore` があれば先に commit）、どちらも無くて `restore` が空なら unchanged、ほかは revert。2000 件の生成した入力で「held のテーマに戻さない・拒んだパスを戻さない・消さない・戻すのは Vp のバイトだけ」を確かめる（`packages/core/test/rollback-plan`）。(2) **S3 の「develop で消えたパス」は Vp にあるパスだけ**: 前の DO の計画は、悪い版が足したパス（Vp に無い）を人の PR が消した場合も止めにしていて、D-57-16 の外し方（人の PR → `retry_rollback`）がいつまでも stuck になっていた。その場合は先端が Vp と同じなので unchanged。(3) DO の `done(stuck)`（ロールバックだけ、`refused: [{path, reason}]` を記録 `stuck_refusals` に残し、`rollback_stuck` で知らせる）。`done(failed)` と違い I6 の `unattributable` を立てない（ロールバックの hold が列を止めていて、立てるとロールバックの後に外す仕事が無い）。この仕事の版が commit 済みなら 409 `stuck_after_commit`。(4) ロールバックの仕事の版は `register_version` の `gate`（ゲートの CLI の判定の JSON の要約: `schema`・`mode`（`publish` = T＋上書き、`ingest` = T そのまま）・`verdict`・`tip`・`tree`・`gates`）が要る。G1〜G10 の 10 個がちょうど passed・`verdict: pass`・`tree` ありで「通った」とみなす。無ければ 400 `gate_required`、通っていない・tip が版の基点と違えば 422、`retry_rollback` が入れた仕事（payload の `retry: true`）で mode が `ingest` でなければ 422 `gate_mode_must_be_ingest`。同じ確認を `ledger_created`・`prepare_commit`・`flip` でもう一度行い（#876 の前に保存された行への保険）、`done(held)` はこの仕事の commit 済みの版（部分的な revert）が判定を持たなければ 409 `partial_revert_ungated`。DO は判定を作り直せないので、判定が本物であることは Workflow（PR8c）を信じる。ほかの種類の仕事は `gate` を任意で記録するだけ（PR8c で必須にするか決める）。(5) 監査済みのディレクトリに後から足された `lineage.json` 以外のファイルは fixture に結びつけない（★）。fixture の各テーマの項目が持つ sha は `input_sha256`（`lineage.json`）と `draft_sha256`（下書きのファイル）だけで、テーマの横のファイルを縛るものは無い。G1（P の中・100644・大きさ）と G2（契約）は今どおり当たる。fixture が別の sha の項目を持つようになったら落ちるテストを置き、そのときは G4(a) の `isAuditBoundPath` と revert の計画の S3 を同じ変更で広げる。PR5b の残り（ingest で監査済みテーマの横のファイルだけの落ちを I6 にする保守的な扱い）は変えない。
- **PR8a のレビューの直し（#877、Opus の FAIL と提案）**: (1) **見つけた誤り**: revert の計画は stuck（S3 の拒み）と held（悪い版が足したファイルを先端がまだ配る）を同時に持ちうる。`done(stuck)` は拒んだパスだけを記録し `held_slugs` を記録しなかったので、`clear_rollback_hold` が `confirm_ref_reverted: true` だけで hold を外せ、次の取り込みが悪い版の足したファイルをまた配っていた（D-57-16・#805 に反する）。`done(stuck)` は `held_slugs`（pipeline の `planRevert().held`、空でもよいが必須）も持ち、`done(held)` と同じ形で確かめて記録の `held_slugs` に足す（前の回の held は消さない）。こうして `reverted_tip` が要る。Workflow が送る `done` の本文は `@paperpilot/core/rollback-plan` の `revertDoneRequest`（pipeline は `revertDoneBody`）で計画から作る。監査済みテーマの `lineage.json` を悪い版が足し（Vp に無い）先端がまだ配るときは、拒みに加えてそのテーマも held にする。(2) ロールバックの仕事が held のテーマを持ったまま `done(unchanged)` で終わるとき（`retry_rollback` の後など）は `rollback_unchanged_after_hold` で知らせる。版が無いので判定を確かめられず、先端が Vp と同じという Workflow の言葉を信じるため、人がその先端に足されたファイルが残っていないかを見る。判定（または DO が計画を作り直すこと）を要るようにするかは PR8c で決める。(3) 性質のテストを強めた: 先端を最後の悪い版から人の手の変更（変更・削除・追加）で作り、1 テーマのロールバックと後の良い版を混ぜ、「悪い版が足して先端がまだ配るパスのテーマは、stuck でも held に入る」を 3000 件で確かめる（`packages/core/test/rollback-plan`）。DO の列の性質（ロールバック → `done(*)` → 解除・再試行 → 取り込みで、先端がまだ持つ悪い版の足したパスを配らない）を 60 本の列で確かめる（`apps/api/test/publisher/review-877.test.ts`）。(4) **判定と木の結びつけは PR8c に回す**: 今の DO は判定の `tip` が版の基点と同じことしか確かめず、判定がどの木に対するものかは見ない。PR8c で Workflow が commit の木（または目録の sha256）を判定と一緒に報告し、DO が `ledger_created` と `prepare_commit` でその `gate.tree` と台帳の commit の木・目録を突き合わせる。
- **PR8b の実装で決めたこと（#880）**: ゲートの CLI に `--mode ingest` を足した（既定は `publish` で今と同じ）。(1) **候補なし**: `--candidate`・`--allowed`・`--event-time` は使い方の誤り（終了 2）。木は T の worktree で集計 3 つだけを作り直したもの（§5.2）。`as_of` は T の品質表の `as_of`（§3.4 の ingest の `event_time` = `tip_as_of`）。T に読める `as_of` が無ければ `input` の落ち（帰せない）。(2) `--cursor <sha>`（既定 = `--base`、T の祖先）: G4(a) は `cursor..T` で変わった監査済みテーマの `lineage.json` を見て、`lineage-audit-fixtures-v1.json` のそのテーマの項目も `cursor..T` で変わっていれば通し（項目が cursor に無ければ変わった扱い）、そのテーマの G3 を `allowReaudit: true` で流す。(3) **削除**: T にすでに入っている削除（人の PR）は G2 で拒まず、判定の `removed`（基点の P にあって作った木に無いパス、並べたもの）に記録する。`checkServedChanges` に `deletions: "record"` と `reaudited` を足した（既定は今のまま `refuse`・空なので、data-only の検査と publish の判定は変わらない）。(4) G1 の ingest の形: 基点から変わった P のパスの index の mode が 100644 で大きさが上限以下（P の外は取り込まないので見ない）。G7 は品質表の全行（重なりの規則は候補にだけ）。G5・G6・G8・G9・G10 は publish と同じ。(5) **ingest では監査済みテーマの落ちを帰さない**（`slug: null`、detail に `audited theme <slug>`）: G4 だけでなく G3 も先に落ちうる（基点..T の publish guard は監査済みテーマの変更を拒む）ので、どのゲートでも監査済みテーマは I6（§10: 前のバイトに戻すと fixture の sha と食い違う）。(6) 判定の JSON に `mode`（DO の `parseGateSummary` が要る、#876）・`cursor`（publish は null）・`removed`（publish は通れば空）を足した。`event_time` は ingest では T の `as_of`。(7) 一致: gateParity の publish の 13 組はそのまま通る（今の promote と同じ判定・同じバイト）。ingest の 5 組を本物の CLI で足した（集計が正しい T → `changed: false` で T と同じバイト、人の PR のテーマの削除 → `removed`、theme-feeds 型 → 通る、regen の blocked → G3（そのテーマ）、監査済みテーマの再監査なしの変更 → G3（null））。
- **PR8b のレビューの直し（#881、Opus の FAIL、head `a7eec30a`）**: (1) **再監査の数え方**: `reauditedSlugs` は、fixture の項目が `cursor..T` で変わり、**かつ** T の項目の `input_sha256` が T の `lineage.json` の sha256 と同じテーマだけを再監査とする。前は項目が変わっただけ（`reviewed_at` だけを上げた、または A で正しく再監査した後に B で人の見ていない変更が入り cursor が A より前のまま）で G3 の `allowReaudit` と G4(a) を通っていた。(2) **G4(b) を本当に入れた**: 前は表の 6 行目（`auditLineageQualityCli`、系譜の中身の監査）を流すだけで、品質表で監査済みテーマが `audited` から落ちても通っていた。今は `auditedTierFailures` が作り直した品質表で、配っている監査済みテーマが `audited`・`golden_fixture` `passed` のままかを見る（publish・ingest とも。publish の 13 組は監査済みテーマを変えないので判定は変わらない）。(3) **cursor の範囲**: 基点 ≤ cursor ≤ T（`merge-base --is-ancestor base cursor` と `cursor T`）。基点より前の cursor は、読者の版がすでに越えた再監査を `cursor..T` に数えうる。(4) 本物の CLI の gateParity に 3 組を足した（ingest は 8 組）: PROBE1（`lineage.json` が変わり fixture は `reviewed_at` だけ、`input_sha256` は古い → 落ちる）、PROBE2（A で正しく再監査、B で見ていない変更、古い cursor → 落ちる。基点 = A で cursor が A より前 → 使い方の誤り）、正しい再監査（通り、テーマは `audited`・`golden_fixture` `passed` のまま）。
- **PR8c の分割 1 の実装（#884 §5、#881 のレビューの提案）**: (1) **G4(b) は fixture の監査済みテーマを全部見る**: 前は「fixture に項目があり、木が `lineage.json` を配る」テーマだけを見ていた。監査済みテーマを消す commit が `cursor..T` の外（例: 基点 < 削除 ≤ cursor = T）にあると G4(a) は何も見ず、G4(b) も配っていないテーマを飛ばすので、fixture がまだ監査済みと言うテーマが消えたまま通っていた。今は配っていないテーマを `unservedAuditedFailures` が落とす（帰せない）。人の手の正しい削除は同じ PR で fixture の項目も消す。(2) **fixture の同じ `theme:<slug>` の重複を落とす**（`duplicateFixtureFailures`、G4、帰せない）: `reauditedSlugs` などの読み手はテーマごとに 1 項目しか持たず後の項目が勝つので、2 つ目の項目は人が読む項目と違うバイトを結びつけうる。`auditedThemeSlugs` は重複を除いて返す。(3) **判定の `removed_by`**: `removed` の各パスについて、`base..T` でそのパスを消した commit（`commit`: git の既定の簡略化で辿る。PR の側の commit。merge 自身で消したときはその merge）と、T の first-parent の列でそれを入れた commit（`landed`: merge か同じ commit）の SHA・作者・作者のメールを残す（見つからなければ null）。名前の変更は古いパスの削除として数える（`--no-renames`）。GitHub App の名前で見分けるのは App のある PR8e。(4) 試験の土台: ゲートの単体の repo と gateParity の sandbox は、配っている監査済みテーマ（flash-attention）だけを fixture に残す（ほかの 3 つの監査済みテーマは写していないため。両方の腕で同じ）。publish の 13 組の判定とバイトは直す前と同じ（表の 13 行が一致）。(5) gateParity の ingest に 3 組を足した（11 組）: 監査済みテーマを消して fixture を残す（cursor = 基点でも T でも落ち、fixture も消せば通り `removed_by` は消した commit）、cursor == T（きれいな T は通り、基点..T の見ていない監査済みの変更は cursor = T でも落ちる）、merge commit（PR の枝で消して `--no-ff` で入れる → 通り、`removed_by` の `commit` は PR の commit、`landed` は merge）。
- **#884 §5 の残りの直し（#897）**: (1) **意図した差: publish の形は promote より厳しいことがある（fail closed）**。T の監査 fixture に項目があるのに T が `lineage.json` を配っていない監査済みテーマがあると、ゲートは publish の形でも G4(b) で落とす（候補がどのテーマでも）。fixture に同じ `theme:<slug>` が 2 つ以上あるときも同じ。今の GitHub の data-only の promote と data-audit はこの状態を見ないので通る（全表の promote は全件のテストで落ちる）。この状態は正しい手順（削除の PR で fixture の項目も消す、D-57-15）では起きず、起きたら fixture を直すまで公開を止めるのが正しいので、promote に合わせて緩めない。publish の 13 組の判定とバイトは変わらない（この状態を含まない）。(2) その状態を develop の CI で先に見つけるため、本物の fixture に重複が無く、全部の監査済みテーマが配られていることの契約テストを `gate.test.ts` に足した（data-only の promote が流すテストには入れない。公開の関門は増えない）。(3) **`removed_by.commit` の帰属**: `landed` が持ち込んだ範囲（`landed^1..landed`）だけで探す。前は `base..T` 全体を辿ったので、消す → 戻す → merge 自身で消す の順のとき、後で戻された古い削除を指した。範囲に無ければ（消えていた間に分かれた枝の「無い」を merge が採った）`landed` と同じ。残る限界: 枝が、後で develop で戻された削除を自分で merge して取り込み、`landed` が手でパスを消したときは、`commit` は枝のその merge を指す（`landed` は正しい）。判定には使わない値のまま。(4) fixture の項目だけを消して監査を外したテーマの記録は未決（#897 の残り）。
- **PR8c で入れること（#881 のレビューの提案）**: (a) DO は publish の仕事に `gate.mode = "publish"`、ingest・`retry_rollback` の仕事に `gate.mode = "ingest"` の判定だけを受け取る（違う形の判定で commit・切り替えをしない）。(b) `removed` に、その削除を入れた commit（`base..T` で消した commit の SHA と作者・GitHub App の名前）も記録することを考える（D-57-15: 削除は人の PR だけ、を後から確かめられるように）。
- **PR8c の実装で決めたこと（#884）**: (1) **判定と出力の結びつけ**: ゲートの判定に `files_sha256`（P の各ファイルの `<sha256> <path>\n` を path 順に並べた文の sha256、`@paperpilot/core/served-paths` の `servedFilesDigestText`。node:crypto のゲートと crypto.subtle の DO が同じバイトを要約する）を足した。DO は `register_version` の `gate` に `tree`・`files_sha256` が無ければ 422 `gate_unbound`、`ledger_created` で Workflow が報告する commit の木 `commit_tree` が `gate.tree` と違えば 409 `gate_tree_mismatch`、`prepare_commit` で目録の `files` の要約が `gate.files_sha256` と違えば 409 `gate_files_mismatch`。DO は判定を作り直せないので、判定が本物であること（ゲートを本当に回したこと）は今も Workflow を信じる。(2) **DO は判定を仕事の形と照らす**: publish・rebuild は `mode: "publish"`、ingest と `retry_rollback` が入れた仕事は `mode: "ingest"`（違えば 422 `gate_mode_must_be_publish`・`gate_mode_must_be_ingest`）。handback 以外の仕事の版は判定がいつも要る（前はロールバックだけ）。(3) **#878 (b)**: `clear_rollback_hold` が受けた `reverted_tip` を、その channel の次の作り直しの先端に結びつける（channel ごとに 1 つ、保存の行 `revtip:<channel>`。後の別のロールバックの clear は上書きする。hold を外すのと同じ規則の中なので、保存は 1 つの transaction）。結びつきがある間、ロールバック以外の版は確かめた先端から作ったものだけが進める: 違う先端からの `register_version`・`ledger_created`・`prepare_commit`・`flip`・自動修復・`done(unchanged)` は 409 `tip_not_reverted_tip`（自動修復は superseded）で拒み、先端ごとに 1 回 `reverted_tip_unbound` で知らせる。`claim` はロールバック以外の仕事に `reverted_tip` を渡す。確かめた先端から作った版が切り替わる（仕事の中でも自動修復でも、`applyFlip` の中で）か、その先端で `unchanged` になると結びつきを使い切る。develop が先に進んだら、オペレーターは今の先端を確かめ直し、同じ `rollback_id` と新しい `reverted_tip` で `clear_rollback_hold` をもう一度呼んで結び直す（`reverted_tip_rebound`）（悪い版の commit なら今までどおり拒む）。(4) **#881 の提案**（G4(b) が fixture のすべての監査済みテーマを見る・重複の項目を落とす・`removed_by`・gateParity の 3 組）は上の分割 1（#885）で入った。この PR は判定に `files_sha256` を足しただけで、それらは変えない。(5) **Container の中のゲート**: 開始の本文の `gate: {tip, tree}`（`tree` = `git rev-parse <tip>^{tree}`、snapshot とは一緒にできない）があると、run の包み（`containerRunCli.ts`）が CLI の後に `containerGate.ts` を回す。T の木は public な repo の source tarball（`codeload.github.com/<repo>/tar.gz/<tip>`、その run にだけ egress を開ける、この repo の `tar.gz/` だけ、GET だけ、鍵なし）を新しい repo に広げ、`git write-tree` が `tree` と同じでなければ判定しない（`tree_mismatch`）。同じなら親の無い commit を 1 つ作り、publish の形（候補 = 書いたテーマのディレクトリ、基点 = 先端 = その commit）でゲートを回し、判定の `tip`・`base` を T として報告する。image に pnpm を走らせない（corepack が download しようとする、#817）ため、ゲートのコマンドを `node --import tsx` と image の vitest に読み替え、image の install を木に link する（workspace のパッケージは木の側を指すので、CLI とテストは T のコードで走る）。それ以外のコマンドは拒む（ゲートは落ちる）。要約（数・決まった値・hex だけ）を run の要約の `gate_verdict` と `/status` に、判定の JSON を R2 の出力の `gate.json` に置く。報告だけで、commit も公開もしない。image に git を足し、image の CI でネット無し・USER node でこの commit の木に本物のゲートを回す。(6) **#886 のレビューの直し（Opus の FAIL、重複の #887 から移した）**: H1: 自動修復はロールバックの版を切り替えない（ロールバックの版は自分の仕事の中だけで切り替わる。stuck の記録の部分の revert が hold を外した後で ref に載ったと分かっても、修復が持っている先端の結びつきの外で切り替え、hold していたテーマをまた配れた）。修復はさらに、結びつきの先端から作っていない版と、仕事の形の通った判定（`tree`・`files_sha256` つき）が無い版（#884 の前に保存した行を含む）を切り替えず、目録の `files` の要約が `gate.files_sha256` と違う版も切り替えない。M1: 悪い版がロールバック以外の ingest・rebuild・handback なら、それを作った先端 T も悪い commit に数える（T のバイトを配ったので。shadow では T は data commit でなく develop の commit）。publish の T は数えない（悪いバイトは候補の側）。L1・L2: 上の (3) のとおり、結びつきは `applyFlip` の中で使い切り、`ledger_created`・`prepare_commit` でも照らす。egress の `codeload.github.com` は正規化した path がちょうど `/<repo>/tar.gz/<40 hex>` の形のときだけ通す（`..`・`%2e%2e`・符号化した `/`・余分な段・大文字小文字の違う owner と repo を拒む）。Container のゲートは広げる前に gunzip の出力を数えて 2 GiB を超えれば `too_large`、広げる・`git add`・`write-tree`・`commit-tree` は合わせて 10 分、ゲートが起こすコマンドは合わせて 30 分で、超えたら殺して `timed_out`（判定なし）。(7) **Container の判定を DO に渡す前に要ること（まだ無い。PR8d 以降の条件）**: 今の Container のゲートは報告だけで、その判定は DO に届かない。届ける前に、(a) T が develop から辿れることを確かめる（tarball はどの commit の SHA でも取れるので、develop に無い枝の commit の木でも `tree` が合えば判定が出る）、(b) 出力をゲートが走らせる T のコードから守る（ゲートは T の CLI とテストを T の木で走らせるので、T のコードは判定の JSON・`files_sha256`・出力の木を書き換えられる。判定を作る側と判定されるコードを別のプロセス・別の権限に分け、判定と出力は T のコードが触れない場所に置く）。この 2 つが無いうちは Container の判定で公開を決めない。 (b) について、#886 の再レビューの直し (3) のプロセスグループごとの kill は**時間の上限**のためで、守りではない: T のコードが `setsid()`（新しい session）や `setpgid()` で別のプロセスグループに移る、二重 fork で監督の外に出ると、`kill(-pid)` は届かず、そのプロセスはゲートの後も Container の中で動き続けて判定の JSON・出力の木を書き換えられる（同じ USER node・同じファイルシステム）。T のコードを確実に閉じ込めるには PID namespace か cgroup（その中のプロセスを全部数えて殺せる仕組み）と、別の uid・読み取り専用の出力の場所が要る。これが入るまで、Container の判定を DO に渡さない。(8) **開いた設計の問い（#887 の M2）**: handback の仕事の版も T のバイトを配るので、ingest の形の判定を要らせるべきか。この PR は今の仕様（handback は決まったファイルを動かすだけで判定は要らない）を変えず、決めるのは handback を実装する PR とする。
- **#886 の再レビューの直し（Opus の FAIL、head `dac11c75`）**: (1) **M-new**: 結びつき（`revtip:<channel>`）が、後から始めて成功したロールバック R2 を越えて残っていた。R2 が悪いと名指した先端（例: Vp 自身の `base_tip`）に次の作り直しを縛り、develop の先端からの作り直しを拒み、R1 の `rollback_id` での結び直しは R1 の悪い commit しか見ないのでその先端を通した。`rollback()` が始まる（R2 の hold が立つ）とき、その channel の結びつきを消して `reverted_tip_dropped` で知らせる。以後は R2 の hold と、その clear（新しい結びつき）またはロールバックの仕事の終わりが次の作り直しの先端を決める。断られたロールバックの要求は結びつきを消さない。(2) **二重の守り**: `clear_rollback_hold` の clear と結び直しは、`reverted_tip` を名指したロールバックの悪い commit だけでなく、その channel で保持しているすべてのロールバックの記録の悪い commit の和と照らす（`reverted_tip_is_bad_commit`。#886 の前に保存した状態でも、R2 の悪い先端を R1 の下で結び直せない）。(3) ゲートが起こすコマンドは、小さな監督のプロセスの下で別のプロセスグループ（detached）として起こし、期限で `kill(-pid)` でグループごと殺す（vitest・tsc の worker が残らない）。コマンドが終わったときもグループを殺す。(4) egress の `codeload.github.com` はクエリ文字列を拒む（空の `?` も、403 `query_not_allowed`）。(5) **オペレーターの戻し方（結びつきが立ったまま）**: `tip_not_reverted_tip` の拒みと `reverted_tip_unbound` の知らせが続くとき（develop が確かめた先端より先に進んだ）、今の develop の先端の配るパスが Vp と同じバイトかを確かめ、結びつきが名指す `rollback_id`（知らせの本文、または `state` の `reverted_tips[<channel>].rollback_id`）と新しい `reverted_tip` で `clear_rollback_hold` をもう一度呼ぶ（`reverted_tip_rebound`）。その channel のどのロールバックの記録が悪いと名指した commit でも 409 で拒む。結びつきの後で新しいロールバック R2 を始めたら、古い結びつきはもう無いので、新しいロールバックの hold の手順に従う。古い `rollback_id`（R1）での結び直しの答えは R2 の段階で変わる: R2 の仕事が動いている間は 409 `rollback_running`（lease 中）か `rollback_pending`、R2 が stuck で hold が立っている間は 409 `hold_of_another_rollback`（本文に `hold_rollback_id` = R2。R1 が held なら `rollback_held_use_retry`）、R2 の hold が無くなった後（R2 の clear・R2 の仕事の成功）でだけ 409 `no_rollback_hold`。どれも何も変えない。(6) **これから作る runner（Workflow）の義務**: `claim` の答えの `reverted_tip` が null でないとき、runner はその先端から作り（develop の先頭ではなく）、別の先端から版を登録しない。作れないとき（先端が develop から辿れない等）は版を登録せずに仕事を `retry` で返し、オペレーターの結び直しを待つ。守らない runner は DO に毎回 409 で拒まれ、何も公開できない（安全側だが進まない）。 (7) **任意の後続（未実装）**: 保存済みの結びつき `revtip:<channel>` の先端が悪い commit になっている状態（#886 の前に保存した状態など）は、今は次の版の登録や結び直しのときに初めて表に出る。alarm の tick で `badCommitsOfChannel` と照らし、悪い先端の結びつきを消して知らせる（`reverted_tip_dropped` と同じ扱い）修復を足してもよい。消すだけで先端は選ばない（次の作り直しは hold の手順か develop の先端に戻る）。
- **ゲートの間の egress の鍵（#895、#896 の後続）**: #896 でゲートのコマンドの env から `PAPERPILOT_*` を落としたが、run の egress は開いたままで、T のコードが自分で Pacer や API の host に出れば本番の Pacer の枠と API の予算を使えた（gate-ss-202612232207 は G8 の間に本番の Pacer の枠を数十使い、S2 への送信は 0）。包み（`containerRunCli.ts`）は T の tarball を取って広げた後、`runGate` の前に run-result の host へ `POST /v1/phase/gate` を送る。Durable Object は run の記録に `gatePhaseAt` を書き（ストレージなのでインスタンスが入れ替わっても残る）、それ以後その run の `Egress` の intercept（Pacer と S2・OpenAlex・arXiv・Crossref・DBLP・GitHub REST・Groq・HF・codeload のすべて）は毎回 Durable Object に聞いて 403 `gate_phase_locked` で拒む。run-result の host（版の object・出力・要約）は別の entrypoint なので通る。codeload は鍵の前に取り終えているので鍵の後は要らない。**閉じる側に倒す**: run に結びついていない intercept（`doId`・`runId` の無い props）は 403、Durable Object に聞けなければ 503、記録が無い・別の run・終わった run は鍵がかかったものとして扱う、包みは 204 が返らなければゲートを回さない（`gate_verdict.reason` `egress_lock_failed`）。Container の env の名前は全部 `PAPERPILOT_` で始まる契約テスト（`pipelineContainerEnv`・`pipelineReplayEnv` の spec・feature・secret の全部の組み合わせ）を足した（#896 の落とし方が漏れないことの前提）。
- **PR8a の後の安全の直し（#878、#877 の再レビューが見つけた前からの穴）**: (a) `clear_rollback_hold` はいつも `reverted_tip` が要る（計画まで進まずに stuck になった記録は `held_slugs` が空で、確認だけで外せた）。(c) slug を絞ったロールバックは `r.slug` 以外の `held_slugs` を拒む。(b) 古い `reverted_tip`（例: Vp 自身の data commit）が通り、次の取り込みの先端に結びついていない — **PR8c で直す**（判定と木の結びつけと一緒に、解除を次の取り込みの先端に結びつけ、違えば拒む・知らせる）。`PUBLISHER_ENABLED` を入れる前に (b) も済んでいること。
- **PR8d の実装で決めたこと（#890、#889 も）**: (1) **書く場所と形**: ゲートのある影の run で、Container のゲートが `pass` のときだけ、影のバケット `paperpilot-pipeline-shadow` に `objects/sha256/<64 hex>`（判定の木の P の各ファイル、中身の sha256 の名前）と `releases/shadow/<UTC 時刻>-<版 ID>.json`（`paperpilot-release-v1` の目録）を書く。指し先・Publisher DO・ref・公開には触れない（pipeline の Worker にその道が無いことをテストで固定）。`fail`・`error`・判定の無い run は書かず、`/status` の `release` に理由（`gate_not_pass` など）を出すだけ。(2) **どれも create-only**（`If-None-Match: *`）。object は R2 の sha256 の検査つきで、すでにあれば同じ中身なので成功（冪等、`existed`）。目録のキーは run から決まる（版 ID = `v-<startedAt の時刻>-<sha256("<slot>/<runId>") の先頭 6 桁>`）ので、同じ run が 2 つの版を作ることは無く、キーがすでにあれば上書きせず `exists`。(3) **順と結びつけ（N1）**: Container は判定の後、復元した repo の object から判定の木の P のバイトを読み戻し（`git ls-tree` の 100644 の blob、sha256 と blob ID を照らす）、object を 1 つずつ送ってから下書き（`tree`・`files_sha256`・path → sha256・`data/config/**` の blob ID・`as_of`・`removed`）を送る。DO は要約が届いてから（以後のアップロードは断る）、書きかけの object を待ち、要約の `gate_verdict` が `pass`、下書きの `tree` が判定の `tree`、下書きの `files` から WebCrypto で作り直した要約（`servedFilesDigestText` の sha256）が下書きと判定の `files_sha256` の両方と同じ、すべてのファイルの object をこの run が保存した、のときだけ目録を書く。`size`・`git_blob` は DO が保存したバイトから計算する。PR8e の ref の更新はこの目録の後にだけ来る（§5.1 の 9）。(4) **目録の値**: `kind` = `publish`（Container のゲートの形）、`data_commit` = `base_tip` = T、`publisher_commit` = null、`build_epoch` = 0（影のバケットに指し先は無い）、`parent_version_id` = null、`gates` = G1〜G10 の `passed`（各段の時間は測っていないので 0。合計は要約の `gate_ms`）、`queue_item_id`・`request_id` = `shadow-run-<runId>`。**`image` は null**: 配備の image は自分の revision も digest も知らない（`pipeline-deploy.yml` は `GIT_SHA` を渡さない）。`validateManifest` は `image: null` を shadow のチャネルだけで許すようにした（prod は今までどおり両方が要る）。目録は pipeline の `validateManifest` と Publisher DO の `checkVersionManifest`（`prepare_commit` の照合）の両方を通り、後者の `files_sha256` が判定のものと同じことをテストで確かめる。(5) **信頼の範囲は §12 PR8c (7) のまま**: 判定と出力は T のコードから守られていない（T の木のコードが同じ Container で走る）ので、この版は観察で、DO に登録しない（PR8e の前に T が develop から辿れることの確認と出力の守りが要る）。(6) **#889**: 要約の `gate_verdict` に `tarball_bytes`・`unpacked_bytes`・`fetch_ms`・`restore_ms`（大きさの確かめ＋広げる＋`git add`・`write-tree`・`commit-tree`）・`gate_ms` を足した。判定（`pass`・`fail`）は 5 つとも数、`error` は届いたところまで（ほかは null）。Worker の解析は厳しいまま（整数・上限つき）で、いちばん大きい `gate_verdict` が 1 KiB 以内、いちばん大きい要約が 2 KiB の上限の内であることをテストで固定。(7) 上限: 1 run の object は 1024 個・合わせて 64 MiB・1 つ 20 MiB（P の上限）、下書きは 256 KiB（P は 2026-12-23 に 67 ファイル・8.7 MB）。(8) 新しいテストは `data/published` の文字を書かない（core の `SERVED_REPO_PREFIX` から作る）。data-only のテストの選択（すべての promote が流す、G8）に入れないため。 (9) **見つけた穴（#886 から）**: image の CI のゲートの smoke は #886 から G8 で `fail` だった（step は `pass|fail` を通していた）。落ちていたのは `containerGate884.test.ts` のプロセスグループの kill のテストで、image の中では node が PID 1（init が無い）なので、殺した孫は回収されずにゾンビになり、`kill(pid, 0)` が成功して「生きている」と数えていた。そのため G8 まで進む gated の Container run（監査していないテーマ）はすべて G8 で落ち、版を書けなかった。テストは Linux で `/proc/<pid>/stat` の状態 `Z` を死んだものと数えるように直し、smoke は `pass` と版の行（`PAPERPILOT_RUN_RELEASE`）を求めるようにした。
- **ゲートの固定コストを CLI と重ねる（#918、段階 4 の 5 分に向けて）**: (1) **重ねる**: T の tarball の取得と復元（大きさの確かめ・展開・`git add`・`write-tree`・`commit-tree`）は T だけで決まり、CLI の出力を使わない。そこでラッパーは CLI を起動したらすぐに取得と復元を始め（`startTipPreparation`）、CLI の後のゲートはその終わりを待つだけにした。検査の中身と順番は前と同じ（候補 → 木が start body の `tree` と一致 → egress の鍵 → runGate）。鍵（#895）は取得と復元が終わってからかけるので、T の木のコードが egress の開いたまま走ることは無い。CLI が lineage を書かなければ取得と復元を止めて `no_output`（前と同じ。段の数は null）。重ねた取得・復元が `fetch_failed` か `timed_out` で失敗したら、CLI の後に 1 回だけ前と同じ順番でやり直す（前より悪くならない）。木の不一致・大きすぎはやり直さない。復元の tar・git は非同期にした（CLI の間もラッパーが止めのシグナルを転送できるように）。(2) **復元を軽く**: 復元の repo は `core.looseCompression 0`（圧縮なしの loose object）と `gc.auto 0`。object の ID は中身の SHA-1 なので木の検査は変わらない。Mac で develop の tarball（105 MB、353 MB、2,703 ファイル）の復元が 5.9 秒 → 4.1 秒。(3) **要約の `ms`**: CLI の後にゲートがかけた時間（重ねたときは待ち＋ゲート）。`fetch_ms`・`restore_ms` は前と同じく各段の実時間なので、`fetch_ms + restore_ms + gate_ms − ms` が重ねて減った秒数。(4) **見込み**: 実測（gate-ss-202612240354: 取得 18〜20 秒、復元 26〜36 秒、CLI 約 400 秒）では取得＋復元の 44〜56 秒が CLI の間に収まるので、ゲートのある run は 1 回あたり約 45〜55 秒短くなる見込み。配備してゲートのある run を 1 回して確かめるまでは見込み。(5) **しないこと（提案だけ）**: テーマだけの変更で G の段を省く・並べて流すのはゲートの意味を変えるので、この設計（§5）の変更として別に決める。並べるなら G8（データのテスト）とほかの段は同じ作業木を読むだけなので候補になるが、段の失敗の順番（`first_failed`）が変わらないことを示す必要がある。
- **重ねる実行の追加（#921、#918 のレビュー対応）**: (1) start body の `gate.overlap: false` で順番の実行に戻せる（比較用・止める手段。既定は重ねる）。(2) 要約の `gate_verdict` に `overlap`・`retried`・`wait_ms`。`ms ≈ wait_ms + (retried なら fetch_ms + restore_ms) + gate_ms` で、重ねて減った時間は（やり直しがなければ）`fetch_ms + restore_ms − wait_ms`。(3) 重ねた取得・復元は CLI の起動から 10 秒後に始め、tar・git を `nice -n 10` で動かす。やり直し（CLI の後）は通常の優先度。
- **PR8e の分け方と PR8e-1 の実装で決めたこと（#951）**: PR8e は大きいので、さらに分ける。**PR8e-1**（#951）= App の設定・仕事ごとの token・`cf/shadow` への commit の手順（台帳と乗せ直し）。**PR8e-2** = 毎日の検査の前回の先端（`tips`）の保存と知らせの送り先、ゲートの `removed_by` で App の commit を名前で見分けること（D-57-15）。**PR8e-3** = 配線（取り込み端点・theme-build の影・regen・theme-feeds・collect の取り込みの影、Workflow から DO と GitHub を呼ぶ）。PR8e-1 で決めたこと: (1) **App の設定**（`apps/api/src/publisher/app-config.ts`）: Worker の secret `GITHUB_APP_PRIVATE_KEY` と `GITHUB_APP_ID`・`GITHUB_APP_INSTALLATION_ID`。`PUBLISHER_ENABLED` がちょうど `1` でなければ読まない（null）。足りない・数字でないときは変数の名前だけの誤り（値は出さない）。(2) **鍵の形**: GitHub の鍵は PKCS#1（ラベル `RSA PRIVATE KEY`）、WebCrypto の `importKey` は PKCS#8 しか読まない。PR6 の `importAppPrivateKey` は PKCS#1 を包み直せるが、本番で通る形を 1 つにするため env では **PKCS#8 だけ**を受け、PKCS#1 は `private_key_not_pkcs8`（`openssl pkcs8 -topk8 -nocrypt` で直す案内つき）で拒む。変換は登録のときに 1 回（runbook の秘密の表）。(3) **仕事ごとの token**: `JOB_TOKEN_SCOPE` = `shadow_commit` → `contents: write`、`daily_check` → `contents: read`。要求はいつも `{repositories: [automatic-paper-search], permissions: {contents: <1 つ>}}`（リポジトリは定数 `PUBLISHER_REPO`）。広すぎる許可は取り消して使わない、仕事の後に取り消す（PR6 の `withInstallationToken`）。(4) **`cf/shadow` への commit の手順**（`shadow-commit.ts` の `commitVersionToShadow`）: 許可リスト → `register_version`（`will_commit: true`、仕事の判定） → commit X → `ledger_created`（X・親・木） → 目録（呼び手が R2 に書いて読み戻す） → `prepare_commit` → ref の更新（`refs/heads/cf/shadow` の定数、`force: false`） → `ref_updated`。切り替え（`flip`）と `done` は呼び手。(5) **段階 3 の乗せ直し**: X の親は `[cf/shadow の先端, T]` なので、fast-forward でない（最初の commit の競りの `ref_already_exists` も）のは `cf/shadow` が動いたときだけで、T と木は同じ。X の版を `abandon` し、新しい版 ID で同じ木を新しい先端の上に作り直す（ゲートはやり直さない、目録は新しい版 ID で ref の前）。最大 5 回（D-57-8）で、使い切ったら `reapply_exhausted`（呼び手が `done(retry)`）。§5.4 の「develop の先端が動いたとき」は段階 4 の形で、段階 3 では develop を更新しないので起きない。(6) **止まり方**: `cf/shadow` が仕事の間に消えた（`ref_missing`）ときは作り直さず止める（毎日の検査の `shadow_missing` を人が見る）。ref の更新の答えが分からない（5xx・通信の失敗）ときは版を `abandon` して `ref_update_unknown`（S6。次の `claim` の `unresolved_commits` を `observeUnresolvedOnShadow` が `cf/shadow` の compare で確かめて `ref_observed` で返す）。`ledger_created`・`prepare_commit` が拒んだら ref に触れずに止める。(7) **App の bot の名前**: `PUBLISHER_APP_BOT_LOGIN` = `paperpilot-publisher-taichiiiiiiii[bot]`（毎日の検査の `app_bot_login` と、PR8e-2 の `removed_by` で使う）。(8) どこにも配線していない（route・Workflow・secret・`wrangler.jsonc` は変えない）。develop の ref を書く要求が 1 つも無いこと・token の要求の本文・PKCS#1 の拒み・乗せ直しと上限・目録が ref の前・答えの分からない更新の扱いを、本物の Publisher DO（メモリの保存）と偽の GitHub で確かめる（`apps/api/test/publisher/shadow-commit.test.ts`・`app-config.test.ts`）。
- **PR8e-2 の実装で決めたこと（#958）**: (1) **前回の先端の保存**: Publisher DO の行 `daily:check`（`tips` = develop・`cf/shadow`、失敗の続いた回数、最後の符号）。読み書きは DO の中だけの操作 `daily_check_input`・`record_daily_check` で、route の `PUBLISHER_OPS` に入れない（Workflow の bearer で先端を進めて、確かめていない範囲を飛ばせないように）。`record_daily_check` は始めた先端との compare-and-set（重なった Cron は 409 `daily_tips_moved`、後の方は何もしない）。先端は daily-check.ts の規則（遡りきれた ref だけ進める、`cf/shadow` は一度見たら null に戻さない）のまま。(2) **最初の回**: 先端が無ければ develop の今の先端から始め、`cf/shadow` は前回の先端なしで develop の先端からの全部を読む（`cf/shadow` の線の App の commit は全部見る）。それより前の develop の App の commit は見ない（runbook に記載）。(3) **知らせの送り先 = watchdog**: Worker の毎日の Cron（`watchdog/scheduled.ts`）が `PUBLISHER_ENABLED` = `1` のときだけ検査を回し、DO が返す開いている知らせを watchdog の問題に足す。`alert.yml` の issue 1 つ、key で重複を抑え、7 日ごとの再通知（新しい送り先・新しい Cron は作らない。Free の Cron の枠も使わない）。(4) **知らせは閉じるまで残る**: commit ごとの知らせは 1 回の実行でしか見えない（次の日は新しい先端から読む）ので、そのままだと watchdog は次の日に「解消」と言う。DO の行 `dfind:<key>` に残し、毎日の問題に出し続け、オペレーターが `ack_daily_findings`（route、bearer）で閉じる。200 件を超えたら古いものから外し `findings_dropped` で知らせる。(5) **うるさくしない**: 検査が回らなかった回（GitHub の誤り・token）は先端を進めず、2 回続いたら `check_failed`。`PUBLISHER_ENABLED` が無ければ DO にも GitHub にも触れない。(6) **D-57-15**: ゲートの `removed_by` の `commit`・`landed` に `app`（author か committer が App の bot、名前か noreply のメール `<id>+<login>@users.noreply.github.com`）、項目に `app`（どちらか）。判定には使わない（記録だけ）。App の名前は `@paperpilot/core/publisher-app` の定数で、毎日の検査とゲートで共有。(7) **#952 のレビューの low**: 1) handback 以外で判定の `tip` が `base_tip` と違えば DO にも GitHub にも書かずに `gate_tip_mismatch`（DO はロールバックの版でしか tip を照らさないため、呼び手の側で）、2) 目録の書き込みが投げたら `manifest_failed` で abandon（再試行可）、3) ref の更新を送った後の GitHub の拒み以外の失敗（2xx の本文が読めない、`object.sha` が送った commit でない、実行時の誤り）は `ref_update_unknown`（abandon、再試行可。次の `claim` が確かめる）、5) `ref_observed` で ref に無いと分かった取りやめた版の台帳の行は `not_on_ref` にして `claim` の `unresolved_commits` から外す（毎回の compare を繰り返さない。後で ref に載れば毎日の検査の `abandoned_commit_on_ref`、`true` が来ればいつでも `on_ref`）、6) `prepare_commit` の拒みで再試行してよいのは `stale_lease`・`rollback_hold`・`epoch_mismatch`・`version_changed`・`tip_not_reverted_tip`・`storage_error` だけ。(8) **drift set**: publisher のテストのうち repo のファイルを読まないもの（`daily-check`・`review-805`・`review-808`・`shadow-commit`・`simulation`）はパスを `SERVED_REPO_PREFIX` から作り、G8 のテストの選び方（`data/published` の文字）から外した。repo の `data/published`・`data/config` を読む `commit-client`・`rules` のテストは残す。
- **PR8e-2 の再レビュー M2・low の直し（#958 / PR #959）**: `reset_daily_anchor` は route（Bearer = Workflow と同じ token）にあるので、何の制限もないと token を持つ者が確かめていない範囲を黙って飛ばせる（上の (1) に反する）。直し: (1) **止まった先端だけ**: 開いている `walk_incomplete` が、先端を動かす ref（develop か `cf/shadow`）にあるか、`fail_streak` が `DAILY_FAIL_ALERT_STREAK` 以上のときだけ。それ以外は 409 `reset_not_needed`。(2) **見える知らせ**: 成功すると固い知らせ `publisher-daily:anchor_reset:<新しい develop>:-`（前と新しい先端の短い sha・理由・「この間の commit は確かめていない」）を残し、watchdog の issue に出る。(3) **すぐ閉じられない**: `ack_daily_findings` は `anchor_reset` と `findings_acked` の知らせを、その `first_seen_at` が `last_run_at` 以上のあいだ（毎日の検査が 1 回も報告していない）409 `not_yet_reported` で拒む。(L1) 200 件を超えて切るとき、ref 全体の知らせ（`sha` が null、`walk_incomplete`・`develop_rewritten`・`shadow_missing`・`shadow_rewritten`・`anchor_reset`・`abandoned_commit_on_ref`）は必ず残し、パス・commit ごとの知らせだけを切る。(L2) `findings_truncated` の文に歩いた範囲（前 → 今の短い sha）を入れる。(L3) `clipPath` は 899 番目が上位サロゲートならそこで切る。(L4) `cf/shadow` の先端が既にあるのに `shadow: null` へ戻す reset は 400。
- **PR8e-3 の分け方と PR8e-3a の実装で決めたこと（#961）**: PR8e-3 は大きいので 2 つに分ける。**PR8e-3a**（#961）= theme-build の影の配線（Container のゲートが `pass` で書いた版 → Publisher DO → `cf/shadow`）。**PR8e-3b** = 取り込み端点（D-56-16 のトークン、替える間は新旧 2 本）と、regen・theme-feeds・collect の GitHub の workflow がその出力を影として端点に送ること（リポジトリの変数で切り替え、既定は off、今の GitHub の公開の経路には触れない）。PR8e-3a で決めたこと: (1) **起動は運用者の 1 回の呼び出し**: `POST /api/publisher-jobs/shadow-build`（`PUBLISHER_ENABLED` がちょうど `1`、Bearer = `PUBLISHER_TOKEN`。off なら 404）に `{slot, run_id, manifest_key}`（pipeline の `/status` の `release.key`）。仕事はその場で走り（GitHub と R2 の数十回の呼び出し、数秒）、答えが結果。Cloudflare Workflows は使わない（新しい種類の binding を本番の設定に足さないため。必要になれば PR8e-3b で決める）。(2) **照らし直し**: 影のバケットの目録（PR8d の形: `publish`・`data_commit` = `base_tip` = T・`publisher_commit` null・request/queue の ID = `shadow-run-<runId>`・版 ID = キーの版 ID・`removed` は空）、同じ run の `gate.json`（publish の形・`pass`・G1〜G10・tip = T・`files_sha256` = 目録の `files` の要約）、object の有無を、キューに入れる前に確かめる。どれか外れれば DO にも GitHub にも何も書かない。(3) **T が develop から辿れること**（§12 PR8c (7)(a)）: token を作った後、GitHub の compare で `T...develop` が `ahead`・`identical` でなければ `tip_not_on_develop` で仕事を `failed` にし、GitHub には何も書かない（tarball はどの SHA でも取れるので、PR の枝の commit の木を流した run を拒む）。(4) **変わったファイルだけ commit**: T の P の blob ID（commit → `data` → `published` → `published/themes` を recursive、`truncated` なら拒む）と目録の `git_blob` を比べ、違うものだけを R2 の object から読み直し（sha256・git の blob ID・大きさ・UTF-8 を照らす）、`commitVersionToShadow` に渡す。T の P にあって目録に無いファイル（削除）は `release_drops_file` で拒む（theme build は削除しない、G2）。X の木が判定の `tree` と同じことは DO の `ledger_created` が照らす（違えば `gate_tree_mismatch`、ref は書かない）。(5) **Publisher の目録**: run の目録に、この版の `version_id`・`data_commit` = `publisher_commit` = X・`build_epoch` = claim の epoch・`parent_version_id` = claim の時の指し先・queue/request の ID を当て、`releases/shadow/<時刻>-<版 ID>.json` に create-only で書いて読み戻す（run の目録は上書きしない。object は run のものを使う）。DO の読み手は Worker の R2 binding `RELEASES_BUCKET`（段階 3 は影のバケット `paperpilot-pipeline-shadow`）から作る。(6) **#952 のレビューの 4**: App の JWT の時刻は token を作るその場で読む（`deps.now()` を `withPublisherJobToken` の呼び出しで読む。テストで JWT の `iat` を確かめる）。乗せ直しを含む最大 6 回の試しの前ごとに `extend` で lease を延ばし（延ばせなければ `extend_lease` で何も書かずに止まる）、乗せ直しの前に full jitter の待ち（`[0, min(8 s, 0.5 s·2^(n−1)))`、5 回で最大 15.5 s）。(7) **終わり方**: 成功は `flip`（claim の epoch で比較）→ `done`。commit の 5xx・lease・状態の拒みは `done(retry)`（列に戻る）、照らし直しの食い違い・develop に無い T・木の食い違いは `done(failed)`（知らせつき、request は `failed`。同じ run ID は使い直さない）。rollback の hold（`*`）が立っていれば GitHub の object を作らずに `defer`。claim した仕事が影の theme build でなければ `defer`（段階 3 にその仕事の担い手はまだ無い）。同じ run をもう一度呼ぶと `already_published`。(8) **`wrangler.jsonc`**: `vars` に `GITHUB_APP_ID` = 6393265・`GITHUB_APP_INSTALLATION_ID` = 197390234（秘密ではない。ダッシュボードの変数は Workers Builds の deploy で消える）、`r2_buckets` に `RELEASES_BUCKET` = 影のバケット。`PUBLISHER_ENABLED`・`PUBLISHER_TOKEN`・秘密鍵は書かない（テストで固定）。pipeline の Worker は今までどおり Publisher にも GitHub にも届かない（release890・release892 のテスト）。(9) **信頼の範囲（D-57-17 ★）**: 判定とバイトは Container から来る（T のコードが同じ Container で走る、PR8c (7)）。**影のチャネルに限り**、(a) T が develop から辿れる（走ったのは develop のレビュー済みのコードで、今の GitHub の promote と同じ信頼）と、(b′) 上の照らし直し（object の sha256・blob ID、要約、木）で受け入れる。**(b′) が防ぐのは R2 の壊れ・取り違え（別の run のもの・書きかけのもの）だけ**で、Container が嘘をつく場合は防げない（目録・`gate.json`・object の 3 つとも Container が書くため。#963 の 2 で書き方を直した）。PR8c (7) の (b) 出力の守り（PID namespace・cgroup・別の uid）は、Container の判定で**本番の版**を決める前（段階 4）に要る、のまま。`cf/shadow` は配られない（preview は PR8f）。(10) **#960 の直し**: `anchor_reset` のキーの最後を時刻（`ctx.now`）にし、`first_seen_at` も毎回その時刻にする（同じ develop で 2 回目の再開をしても新しい知らせになり、検査が報告するまで閉じられない）。片方の ref だけが止まっているときに、もう片方の先端も動かす再開は 409 `reset_moves_healthy_ref`。「止まっている」は最新の検査でもまだ出ている `walk_incomplete`（`last_seen_at` = `last_run_at`）だけ。失敗が続いている（`fail_streak` ≥ 2）ときは今までどおりどちらも動かせる。
- **PR8e-3b の実装で決めたこと（#964、#963 の残りも）**: PR8e-3b をさらに分け、**PR8e-3b**（#964）= 取り込み端点と GitHub の取り込みの影の記録・一致の割合、**PR8e-3c** = 取り込みの本当の仕事（Container の中で ingest の形のゲート `--mode ingest` を回し、差分があれば `cf/shadow` に commit する。Container のゲートは今 publish の形だけ）とする。(1) **端点** `POST /api/publisher-jobs/ingest`（`PUBLISHER_ENABLED` がちょうど `1` のときだけ。off なら 404）。認証は D-56-16 の取り込みトークンだけ: Worker の secret `PUBLISHER_INGEST_TOKEN`、替える間（90 日ごと）は旧い方を `PUBLISHER_INGEST_TOKEN_PREVIOUS` に置き、両方とも毎回比べる（sha256 の後の XOR の比較、最初の一致で止めない）。`PUBLISHER_TOKEN` とは別（取り込みトークンでは列・切り替え・運用の操作に届かない）で、同じ値なら 503 `ingest_token_reuses_publisher_token`。(2) **本文**（`paperpilot-ingest-shadow-v1`、数と hex だけ、4 KiB まで、知らない鍵は 400）: `source`（`regen-themes`・`theme-feeds`・`collect-weekly`）・`run_id`・`run_attempt`・`commit`・`served_blobs_sha256`（その commit の P の `servedFilesDigestText({path: git の blob ID})` の sha256）・`served_files`・`as_of`・`aggregates`（集計 3 つを commit の木から `as_of` で作り直した判定 `match`・`mismatch`・`missing`）・`error`（短い符号だけ）。(3) **Worker の側**: App の `contents: read` の token（仕事の後に取り消す）で、commit が develop から辿れることと、その commit の P の blob の要約を自分で読む（`servedBlobsAt`・`tipOnDevelop` を読み取りの client で使う）。GitHub の誤り・App の設定の不足は「測れなかった」（`publisher.error`、一致は null）として記録する。(4) **記録**: Publisher DO の内部の操作 `record_ingest_shadow`（route の `PUBLISHER_OPS` に入れない。Bearer でも取り込みトークンでも行を直接は書けない）。行 `ishadow:<source>:<run_id>:<attempt>`（300 行まで、古いものから外す）と累計 `istats:all`・`istats:<source>`（received・measured・matched、外しても減らない）。同じ run の 2 回目は `duplicate`（重ねない）、同じ鍵で中身の違う通知は 409。**一致**（§5.6 の「差分なし＝commit なしで `data_commit` = T」）= develop から辿れる ∧ Worker の要約 = 書き手の要約 ∧ 集計 3 つがすべて `match`。一致しないときは `ingest_shadow_mismatch` を知らせる。`GET /api/publisher/state` の `ingest_shadow` に数・一致の割合（source ごと）・新しい 10 行。**今の限界**: 作り直しは GitHub の runner で Publisher と同じコード（`aggregateRepro.ts` の `measureCommit`、code `current`、checkout がその commit）が走らせた書き手の申告で、Worker が自分で確かめるのはバイト（blob の要約）と develop から辿れることだけ。Cloudflare の側で作り直すのは PR8e-3c。(5) **GitHub の workflow**: 3 つの workflow に job `ingest-shadow` を足した（regen-themes・collect-weekly は `promote`、theme-feeds は `feeds` の後）。`if: vars.PAPERPILOT_INGEST_SHADOW == 'on' && needs.<job>.outputs.changed == 'true'`（既定は変数なし＝動かない）、job と step の両方に `continue-on-error`、job 15 分・step 5 分、`permissions: contents: read` だけ、`secrets: inherit` なし、押した commit を `persist-credentials: false` で checkout、`secrets.PAPERPILOT_INGEST_TOKEN` は投稿の step の env にだけ（ファイルの中で 1 回）、script の中に `${{ }}` を書かない、送り先は CLI の固定の URL（`apps/pipeline/src/release/ingestShadowCli.ts`、token は argv にも出力にも出さない）。release や他の job はこの job を待たず、名前も出さない（`i964-ingest-shadow.test.ts` で、変数が無い・off・`ON` のとき `if` が偽、他の job がこの job に（間接にも）依存しないことを固定）。(6) **最初の実測（2026-12-26、develop の `3677df92`、手元で CLI の作り直しを 1 回）**: `themes-manifest.json`・`lineage-quality-v1.json` は `match`、`themes/_quality.json` は `mismatch`（違いは `generated_at` だけ。最後に書いた 12-11 の regen が壁時計の時刻を入れていた。`generated_at` を除けば一致）。次に `_quality.json` を書き直す regen までは、取り込みの影は一致しない（Publisher なら commit する）と数えられる見込み。(7) **#963 の 1・2・5・6・7・8**: 1) `register_version` は、Container の判定を使う仕事（request ID が `shadow-run-`、または payload に `manifest_key`）を影以外のチャネルでは 409 `container_verdict_unprotected` で断る（`rules.ts` の `CONTAINER_OUTPUT_PROTECTED = false`。出力の守りを入れる PR だけがこれを変える。版の行が作られないので切り替え・修復にも届かない）。2) (b′) の書き方（上の PR8e-3a の (9) と D-57-17）。5) 待っていた item の run ID が同じでも slot か `manifest_key` が違えば release を読み直す。6) 影の仕事の答えすべてに `request_id`（claim した item のもの。前の item が先に claim されたときもどの run かわかる。入力が読めないときは null）。7) `MAX_FILES` を 256 に下げ、超える release は `release_too_large` で列に入れる前に断る（1 ファイルで R2 の head・get と GitHub の blob の POST が 1 回ずつ。P は 2026-12-26 に 64 ファイル＝16 テーマで、約 60 テーマまで）。8) runbook（長い `--max-time`、途中で止めない、`cf/shadow` は公開 repo の枝で GitHub 上で読める）。**段階 4 の前に残すこと（#963 の 3・4）**: 3) 「develop から辿れる」は古い祖先（ゲートの直し前のコード）も通すので、段階 4 の前に、指し先の `base_tip` の子孫であること、または develop の先端から N commit・一定時間以内を求める。4) 段階 4 では pipeline の Worker が書けない別の releases バケットを使う（今は本番の Worker も影のバケットに put できる。コードは create-only の put だけ）。
- **PR8e-3c の分け方と PR8e-3c-1 の実装で決めたこと（#968）**: PR8e-3c をさらに分け、**PR8e-3c-1**（#968 の最初の PR）= Container の中の ingest の形のゲート、**PR8e-3c-2** = Worker の側（判定の読み直し・取り込みの影の行への記録・差分があれば `cf/shadow` への commit）とする。PR8e-3c-1 で決めたこと: (1) **開始の本文**: `gate` に ingest の形 `{mode: "ingest", tip, tree, cursor, cursor_tree}`（ちょうどこの 5 つの鍵、40 桁の hex、`cursor` = `tip` なら木も同じ、`overlap` は無し）。CLI の引数と `features` は持てない（`ingest_with_args`）。包みの env は `PAPERPILOT_RUN_GATE_MODE=ingest`・`_CURSOR`・`_CURSOR_TREE`（名前は両側で同じことをテストで固定）。**egress は codeload だけ**（theme の CLI が走らないので Pacer も API の host も登録しない）。(2) **包み**: ingest の run は theme の CLI を流さない。cursor と T の tarball を codeload から順に取り（`cursor` = T なら 1 つ）、1 つの repo に広げ、**両方の木**を開始の本文の木と照らす（#884 の write-tree の確かめ、違えば `tree_mismatch` で判定なし）。(3) **木だけの鎖（D-57-18 ★）**: tarball には履歴が無いので、cursor の木 → T の木を固定の作者・時刻の 2 つの commit の鎖にし、`release/gate` を `--mode ingest`・base = cursor = 鎖の最初・tip = 鎖の最後で流す。ingest の形が履歴から読むのは base・cursor・T の木だけ（`merge-base --is-ancestor` は鎖で真、`base..T`・`cursor..T` の配るパスの差、cursor と T の fixture の項目）で、例外の `removed_by`（だれが消したか。記録だけで判定には使わない）は空にする（`commit`・`landed` は null）。判定は本物の commit（tip = T、base = cursor = cursor）で報告する。gateParity に「鎖の判定 = 本物の履歴の判定（`removed_by` を除く）」の組を本物の CLI で足した（PR で消したテーマ、正しい再監査と古い cursor の見ていない変更、regen の blocked、cursor = T）。**本物の順（base ≤ cursor ≤ T が develop の上で成り立つこと）は Container では確かめられないので、PR8e-3c-2 の Worker が GitHub の compare で確かめてから判定を使う**。(4) **段階 3 の基点は cursor**: 設計の基点は「指し先の版の `data_commit`」だが、影の指し先の commit は `cf/shadow` の上（develop の祖先ではない）で、使うには 3 つ目の tarball と別の順の確かめが要る。影の観察では base = cursor（Publisher が最後に取り込んだ develop の commit）とし、G3 は読者の見ている版ではなく cursor の develop の状態と比べる（違いは影の theme build が `cf/shadow` にだけ commit したテーマのバイト）。指し先の `data_commit` を基点にするのは段階 4。(5) **出力**: 要約の `gate_verdict.mode` が `ingest`（pipeline の Worker は `publish`・`ingest` だけを受け取る）、R2 の `gate.json`、`pass` なら版（`kind: ingest`、`removed` は T の削除、`event_time` = T の `as_of`、pipeline の目録の検証を通る）。要約の形が開始の形と違えば版を書かない（`mode_mismatch`）。終了コードは判定があれば 0、無ければ 2。theme build の影の route（PR8e-3a）は `kind: publish` の版しか受け取らないので、ingest の版をテーマの公開として流せない。(6) **起動（D-57-19 ★）**: 運用者の呼び出し。取り込み端点（PR8e-3b）は今どおり記録だけで、運用者が pipeline の `/api/pipeline/start` で ingest の run を始め、その結果を PR8e-3c-2 の運用者の route に渡す。service binding（本番 Worker → pipeline Worker）は本番の設定に新しい binding を足し、GitHub の通知ごとに Container を起こす（費用と権限が広がる）ので段階 3 では採らない。(7) **image の CI**: `container-image.yml` に ingest の smoke を足した（この commit = T、最初の親 = cursor、ネット無し・USER node、`pass` と `mode: ingest`、版の object、`tip`/`base`/`cursor` を確かめる）。
- **PR8e-3c-2 の実装で決めたこと（#968、#969 の Opus のレビューの必須の項目）**: (1) **運用者の route** `POST /api/publisher-jobs/ingest-verdict`（D-57-19 ★a。`PUBLISHER_ENABLED` がちょうど `1`、Bearer = `PUBLISHER_TOKEN`。off なら 404）に、終わった pipeline の ingest の run の `{slot, run_id, manifest_key}`。仕事はその場で走る（`src/publisher/ingest-verdict.ts`）。(2) **読み直し**: 影のバケットの目録（`kind: ingest`・`data_commit` = `base_tip` = T・`publisher_commit` null・request/queue の ID = `shadow-run-<runId>`・`removed` は P の中のパスで並べ済み）と `gate.json`（ingest の形・`pass`・G1〜G10・tip = T・木あり・`base` = `cursor`・`removed` が目録と同じ・`files_sha256` = 目録の `files` の要約）と object の有無を、キューに入れる前に確かめる（#962 と同じ。外れれば DO にも GitHub にも何も書かない）。(3) **カーソルの結びつけ（必須 1・3）**: cursor は **DO に保存した `cursor[shadow]`** だけを正とする。`claim` の答えの cursor と `gate.json` の cursor（= base）が完全に一致しなければ `cursor_mismatch` で仕事を `failed` にし、GitHub に何も書かない（新しすぎるが正しい cursor・無関係の cursor・`cursor` = T も、DO の cursor と違えば同じく断る。`cursor` = T は DO の cursor が T のときだけ通る）。DO の cursor が無ければ `cursor_unset`（最初の cursor は影の theme build の切り替え、または `done(unchanged)` で入る。手で入れる操作は作らない）。さらに DO の内部の操作 `record_ingest_verdict` が、cursor を動かすその取引の中でもう一度 DO の cursor と照らす（取引はコピーの上で行い、途中で断れば何も残らない）。(4) **順の確かめ（必須 2）**: App の `contents: write` の token で、compare `T...develop` が `ahead`・`identical`（`tip_not_on_develop`）、compare `cursor...T` が `ahead`・`identical`（`cursor_not_ancestor`）。(5) **バイトの確かめ**: ingest の形は T をそのまま流すので、目録の `files` は GitHub で読んだ T の P と同じパスの組で、集計 3 つ以外はすべて T の git の blob と同じでなければならない（`release_not_tip`・`release_adds_file`・`release_drops_file`）。変わった集計は R2 から読み直して照らす（sha256・blob ID・大きさ・UTF-8）。`removed` は GitHub で読んだ P(cursor) − P(T) と完全に一致（`removed_mismatch`）。(b′) より強い: 集計 3 つ以外は Container の言うことを使わない。(6) **removed_by（必須 4、D-57-15）**: 削除したパスごとに `GET /commits?sha=T&path=<p>&per_page=1`（T の履歴でそのパスに触れた最新の commit = 消した commit）で取り直す。20 件まで、それを超えた分・取れなかった分は `commit: null`・`app: null` で `removed_by_known: false`。`app` は App の名前か noreply のメール（author・committer）。分からないときは null で、false にしない（Container の鎖の `removed_by[].app` も null にした）。記録だけで判定には使わない。`landed` は取らない（null）。(7) **cf/shadow との差**: GitHub で cf/shadow の先端の P を読み、この版が配る P（目録の `git_blob`）と比べる。同じなら commit せず `done(unchanged)`（cursor = T）。違えば `commitVersionToShadow`（kind `ingest`、label `ingest`、`gate.mode` = `ingest`、親 `[cf/shadow の先端, T]`）。変わった集計が無ければ T の木をそのまま commit する（`/git/trees` を呼ばない。`allowListProblems` は ingest に限り変更 0 件を許す。木 = 判定の `tree` は DO の `ledger_created` が照らす）。commit した版は `record_ingest_verdict` が切り替え（claim の epoch の CAS、§5.4 の cursor = T）と `done` を同じ取引で行う。どちらかが断れば cursor はそのまま（epoch・hold の拒みは `retry`、ほかは `failed`）。注意: 段階 3 の基点は cursor（PR8e-3c-1 (4)）なので、取り込みの commit は影の theme build が `cf/shadow` にだけ入れたバイトを develop の T のバイトに戻す（配られない影の上の話）。(8) **取り込みの影の行（runner の申告の置き換え）**: 受け入れた判定を `iverdict:<run_id>`（300 件まで）に置き、commit = T の取り込みの影の行すべてに書く: `runner_report`（書き手の `aggregates`・`rebuild_match`・`match` をそのまま残す）と `container_verdict`（run・cursor・`rebuild_match`・変わった集計・commit・版）。行の `rebuild_match` は Container のもの（集計 3 つが T と同じバイト = 変わった集計が 0 件）、`match` も作り直し、累計の `measured`・`matched` も行の変化の分だけ動かす。判定より後に届いた書き手の行も、記録の時に同じ commit の判定を拾う。`GET /api/publisher/state` に `ingest_verdicts`（件数と新しい 10 件）。(9) **同じ run をもう一度**: `enqueue` が `iverdict` にその run を見つけたら `applied` を返し、仕事は `already_applied`（GitHub にも DO にも書かない。同じ run ID で目録の key が違えば `run_id_reused`）。ingest の queue item は payload に run（`{slot, run_id, manifest_key}`、この 3 つの鍵だけ）を持つ。(10) **歯止め**: `container_verdict_unprotected`（影以外のチャネルで Container の判定を断る）は変えていない。ingest の item は payload の `manifest_key` で Container の判定の仕事と見なされる（テストで固定）。(11) **低い直し**: runbook の手順 2 に「T が develop 上か」の確かめ、image の CI の ingest の smoke が cursor..T の変わったパスを出す。
- **段階 4 の前に必須の 2 つ（#973 の 5・6、D-57-20・D-57-21）**: (1) **影の cursor は前にしか進まない（D-57-20 ★a）**: cursor を動かすには、仕事が GitHub の compare（`cursor...T` が `ahead`・`identical`）で確かめた「どの cursor から T へ進むか」の証（`cursor_from`、cursor がまだ無ければ null）を DO に渡す。DO は `register_version`（と `done(unchanged)`）で `cursor_from` が DO に保存した cursor と同じかを見て、違えば 409 `cursor_moved`（何も書かない）。flip（仕事の中でも、lease の外の修復でも、`applyFlip` の `advanceCursor` の 1 か所）では、版の `cursor_from` が今の cursor と同じときだけ cursor を T に動かす。証が無い・古い（登録の後に cursor が動いた）ときは flip はそのまま、cursor は動かさず `cursor_not_advanced` を知らせる（版の行に証の無い #973 より前の行も同じ）。T が今の cursor と同じなら動かないので証は要らない。theme build の影（`shadow-build.ts`）は claim の答えの cursor で compare し、T が cursor の子孫でない（古い・横の）run は commit の前に `cursor_regress` で `failed`（GitHub にも DO の版の行にも何も書かない）。ingest の仕事は前からの compare（`cursor_not_ancestor`）と cursor の結びつけ（`cursor_mismatch`）に加え、同じ証を渡す。prod のチャネルの cursor（§5.4、X）は変えていない（段階 4 で prod の cursor を動かす仕事にも同じ証を求める）。(2) **集計 3 つの信頼（D-57-21 ★a）**: 仕事は、commit する集計 3 つ（`themes-manifest.json`・`themes/_quality.json`・`lineage-quality-v1.json`）のうち GitHub の T の blob と違う（Container が作り直したバイトをそのまま使う）ものを自分で数え、`aggregates_unverified` として `register_version` に渡す。T の blob と同じ集計は、commit も T の木の blob（GitHub のバイト）なので確かめ済みと数える（目録が「変わっていない」と言っても、比べるのは GitHub の T の blob で、Container の申告ではない）。DO は版の行に記録し、影では断らない（ドリルどおり `_quality.json` の `generated_at` の違いは出る見込みで、観察を続けるため）。影以外のチャネルでは、Container の判定の仕事（`containerVerdictJob`）の版を、`aggregates_unverified` が無ければ 409 `aggregate_trust_required`、1 つでもあれば 409 `aggregate_unverified` で断る。この検査は `register_version` では `CONTAINER_OUTPUT_PROTECTED`（`container_verdict_unprotected`）より**前**にあり、flip と修復（条件 8）でも同じ検査をする。つまり出力の守りの PR がこの定数を true にしても、Container だけが言う集計は prod に入らない。theme build の公開では集計が必ず変わるので、段階 4 で Container の版を prod に入れるには、集計を Container の外で作り直して比べる（Worker か GitHub の runner の `measureCommit`）独立の確かめを別の PR で足し、そのときだけ `aggregates_unverified` から外す。影の答え（`shadow-build` の `aggregates_unverified`、ingest の `aggregate_changes`）にも同じ一覧が出る。
- **段階 4 の前の残り（#986、#985 の Opus のレビューから。D-57-20・D-57-21・D-57-22）**: (1) **Container の仕事の印（D-57-22 ★a）**: 列の item に印 `container` を持たせ、DO はこの印だけで Container の仕事かを決める（`containerVerdictJob`。仕掛け線 `container_verdict_unprotected`、集計の確かめ、修復の条件 7・8、`record_ingest_verdict`）。印は DO が enqueue の時に付け、`true` にできるのは内部の op `enqueue_container`（Worker の `shadow-build`・`ingest-verdict`、段階 4 の Workflow）だけ。公開の `enqueue` は印を `false` にし、Container の仕事に見える item（request id が `shadow-run-`、payload に `manifest_key`、run を名指す ingest）は 400 `container_job_internal_only` で断るので、新しい行では印と前の見分け方が食い違わない。版の行にも印を写す（item が消えた後の修復）。#986 より前に保存された行（印が無い。本番の影の `shadow-run-` の item）は前の見分け方のまま Container の仕事として扱う。(2) **証は Worker の中の計算だけ（D-57-20・D-57-21 の補い）**: `cursor_from` と `aggregates_unverified` を、`PUBLISHER_TOKEN` を持つ呼び手が `/api/publisher/register_version`（と `done`）に書けないようにした。公開の `register_version`・`done` はこの欄があれば 400 `internal_proof_field`、Container の仕事の登録は 409 `container_job_internal_only`、Container の仕事の `done(unchanged)` も 409。Worker の仕事は内部の op `register_version_internal`（`cursor_from` が必須、Container の仕事は `aggregates_unverified` も必須。値は claim の答えの cursor を GitHub で T と比べた結果と、T の blob と比べて違った集計）を使う。`done_internal`（証付きの `done`）は段階 4 の Workflow のためで、段階 3 には呼び手がいない。内部の op は `PUBLISHER_OPS` に無いので、`/api/publisher/:op` では 404。(3) **取り残しの鎖の途中の `abandoned`**: ref で見つかった（S6）`abandoned` の ingest の版も鎖の 1 つとして通り、その発見が積んだ rebuild（`abandoned <版> found on ref`）も下の修復の rebuild と一緒に閉じる（前は鎖がそこで止まり、下の rebuild が残った）。ingest でない `abandoned`（theme build のバイト）と、ref に有ると分かっていない `abandoned` では止まる。(4) **1 段目の ingest でない版**: theme build の仕事が生きている（`retry` で列に戻った）間は、priority で ingest より先に claim されるので、ingest がその上で flip して `superseded` にすることは無い。そうなるのは仕事が `failed` で終わった後で、依頼は `failed`・`job_failed` の知らせが残り、新しい run で作り直す。影の ingest は T の木をそのまま配るので、それより前の影の theme build のバイトは（flip 済みでも）develop のものに戻る。これは段階 3 の作り（`cf/shadow` は develop から作り直す）どおり。(5) **`cursor_moved` はやり直せる**: `register_version_internal` の 409 `cursor_moved`（claim と登録の間に cursor が動いた。何も書いていない）は retryable にした（item は列に戻り、次の呼び出しが新しい cursor で T を比べ直す。子孫なら commit、古ければ `cursor_regress` で `failed`）。前は `failed` になり、もう一度呼ぶと `request_already_failed` だった。(6) **T が cursor より古い theme build（任意の案）は採らない**: cursor を動かさずに commit すると、`cf/shadow` が cursor より古い develop の中身を配ることになり、「cursor = 影が作り直された元」という前提が崩れる。今どおり `cursor_regress` で `failed`（何も書かない）にし、今の develop の先端で run を作り直す。
- **段階 4 の前: 本番用の releases バケットと prod の T の鮮度（#963 の 3・4、D-57-23）**: (1) **別のバケット（#963 の 4）**: 本番の Worker（`wrangler.jsonc`）だけが非公開のバケット `paperpilot-releases-prod`（binding `PROD_RELEASES_BUCKET`、公開のアクセスなし・r2.dev の URL なし・独自ドメインなし。2026-12-26 に作成）を持つ。pipeline の Worker（`wrangler.pipeline.jsonc`）には入れない（テストで固定）ので、pipeline の Worker とその後ろの Container は prod の版を書けも消せもしない。Publisher DO はチャネルごとに自分のバケットだけを読む（`manifest-check.ts` の `RELEASE_BUCKET_BINDING`: shadow = `RELEASES_BUCKET`（影のバケット `paperpilot-pipeline-shadow`、段階 3 のまま）、prod = `PROD_RELEASES_BUCKET`。片方が無いとき他方に頼らず、その読み手は null で閉じる）。段階 3 は prod のチャネルを開けていない（`STAGE3_CHANNELS` = shadow）ので、今日の動きは変わらない。prod の版を書く仕事（段階 4 の Workflow）は、まだ無い。(2) **prod の T の鮮度（#963 の 3、D-57-23 ★a）**: 「develop から辿れる」だけでは古い祖先（ゲートの直し前のコードで作った木）も通るので、prod の版は (i) T が prod の指し先の版の `base_tip` の子孫で、(ii) develop の先端から `PROD_FRESHNESS_LIMITS`（50 commit、2 時間）以内の T からだけ作る。D-57-20 と同じ形で、確かめは仕事（Worker の側の `prod-freshness.ts` の `proveProdFreshness`: GitHub の compare `pointer_base...T` が `ahead`・`identical`、`T...develop` が `ahead`・`identical` で `total_commits` を数え、時間は develop の先端の committer の時刻 − T の時刻）、DO はその証（`prod_freshness` = `pointer_base`・`develop_tip`・`behind_by`・`behind_ms`）が自分の指し先についてのものか（違えば 409 `pointer_moved`）と上限（409 `tip_too_far_behind`・`tip_too_old`）を見る。claim の答えに `pointer_base_tip` を足した。証は内部の op `register_version_internal` だけが受け取る（公開の `register_version` は 400 `internal_proof_field`、証の無い prod の登録は 409 `prod_freshness_required`。影に送れば 400 `prod_freshness_not_prod`）。時間は登録の後も数え続け（`behind_ms` + 確かめてからの時間）、`ledger_created`（develop に commit を作る前）・`flip`・lease の外の修復（条件 9）でも同じ検査をする。修復で古くなった版は `superseded` になり rebuild が積まれる（今の先端から作り直す前への道）。ロールバックで前の版へ指し先を戻す操作（`applyFlip` の `rollbackTarget`）は新しい作りではないので検査しない（古い Vp に戻せる）。影は変えていない（D-57-20 の cursor のまま）。prod の `done(unchanged)` の cursor の証（`done_internal`）は段階 4 の Workflow の PR で足す（仕掛け線を外す条件の 1 つ、§12 の上）。 → 規則は #1013 で先に入れた（下の #1013 の項、D-57-29）。Workflow の呼び手は段階 4 の PR のまま。
- **段階 4 の前: prod の cursor の証と、prod の `done(unchanged)` を内部の op だけに（#1013、D-57-20 の prod 版・D-57-29 ★a）**: `src/publisher/rules.ts` だけ。(1) **flip**: `advanceCursor`（`applyFlip` から呼ばれる 1 か所。仕事の中の `flip` も lease の外の修復 `applyRepair` もここを通る）で、prod の行き先（commit の版は X、ただし台帳の親 [0] が T のときだけ。commit しない版は T）を先に決め、版の `cursor_from` が DO の prod の cursor と同じときだけ動かす（影と同じ `cursorMoveAllowed`、知らせの名前は `prod_cursor_not_advanced`。影は今までどおり `cursor_not_advanced`）。行き先が今の cursor と同じなら証は要らない。(2) **登録**: `register_version` の `cursor_moved`（証が DO の cursor と違う。409、何も書かない）を影だけでなく prod にも掛けた。prod の登録は前から内部の op だけ（公開の op は `prod_freshness_required` / `internal_proof_field`）で、内部の op は `cursor_from` が必須（400 `cursor_from_required`）。(3) **`done(unchanged)`**: 公開の `done`（`donePublic`）は影以外の `unchanged` を 409 `unchanged_internal_only` で断る（何も書かない。item は lease のまま、`retry`・`failed` は公開の op のまま）。内部の `done_internal` は影以外で `cursor_from` が必須（400 `cursor_from_required`）、DO の cursor と違えば 409 `cursor_moved`（何も書かない）。(4) **最初の prod の cursor（D-57-29）**: cursor の無い prod では、`cursor_from: null`（「cursor はまだ無い」と比べた）の版の flip だけが cursor を置く（その版は D-57-23 の鮮度の証も持つ）。指し先も cursor も無い prod での `done(unchanged)` は 409 `unchanged_without_pointer`（指し先の版が無いので「先端の P = 指し先の版」が成り立たない。仕事は作って flip する）。指し先はあるが cursor が無い（handback の flip だけが先にあった）ときは、`done_internal` の `cursor_from: null` で置ける（止まらない）。手では置かない。(5) **途中で止まったとき（前への道）**: (a) 登録の 409 `cursor_moved`・`done_internal` の 409 `cursor_moved` は何も書かないので、仕事は `done(retry)`（公開の op）で item を列に戻し、次の claim の cursor で GitHub の compare をやり直す。仕事がその前に止まっても lease が切れて列に戻る。(b) ref の更新（develop に X）の後・flip の前に止まった: 修復の flip が版の行の証で cursor を X に動かす。その間に cursor が動いていれば flip はそのまま・cursor はそのまま・知らせ（閉じた側）で、次の取り込みが今の cursor から比べ直す（`unchanged` なら `done_internal` で T に、違えば新しい版で X′ に）。(c) 公開の `done(unchanged)` の 409: 書き手は Worker の仕事だけなので、公開の op の呼び手は `retry`・`failed` で終えるか lease の切れを待つ。prod のロールバックの item も同じ（段階 4 のロールバックの仕事は影の `rollback-run` と同じく `done_internal` を使う）。(d) 同じ `done_internal` の 2 回目（答えを失った）は 409 `stale_lease` で cursor は 2 回動かない。(6) **変えていないもの**: 影の動き（`shadow` の分岐は前と同じ順と同じ結果）、prod は閉じたまま（`publisher-object.ts` の `STAGE3_CHANNELS = ["shadow"]`、`CONTAINER_OUTPUT_PROTECTED = false`）、本番の公開・公開データ・スイッチ。(7) テスト: `apps/api/test/publisher/review-1013-prod-cursor.test.ts`（規則・修復・DO と route）、`review-973-stage4.test.ts` の「prod は証なしで動く」を新しい規則に書き換え、prod の World で `unchanged` を公開の op で呼んでいた 4 つ（`review-793`・`review-802`・`review-877`・`review-884`）は `World.doneAsJob`（prod の `unchanged` は `done_internal` + cursor の証）に。
- **段階 4 の前: 最初の prod の cursor の証と、黙って止まる道の知らせ（#1018、D-57-29 の続き）**: `src/publisher/rules.ts` だけ。(1) `done_internal(unchanged)` で `cursor_from: null`（最初の cursor）のとき prod は `prod_freshness`（D-57-23）も必須にし、登録・flip と同じ `prodFreshnessProblem` で断る（400 `bad_prod_freshness`、409 `prod_freshness_required`・`pointer_moved`・`tip_too_far_behind`・`tip_too_old`。何も書かない）。公開の `done` は今までどおり証の欄を 400 `internal_proof_field` で断る。(2) 最初の cursor の前に、指し先の版が実在して `flipped` であることを求める（409 `unchanged_pointer_not_flipped`、`pointer_version_id` と `state` を返す。何も書かない）。(3) `prodCursorTarget` が null（台帳の行が無い・`parent_shas[0] !== base_tip`）のときも `prod_cursor_not_advanced` を 1 つ出す（`advanceCursor` は 1 回の flip に 1 回なので、1 flip に 1 つ。同じ flip の繰り返しは何もしない）。影の動きは変えていない。prod は閉じたまま。
  - 前への道（どの拒みも item は lease のまま・cursor はそのまま）: 鮮度の拒みは公開の `done(retry)` → 次の claim が証を取り直す。`unchanged_pointer_not_flipped` は、仕事が版を作って flip する（`cursor_from: null` の flip が cursor を置く。handback が先で指し先の版が flip 済みでないときも同じで、新しい版の flip が指し先を替える）。(3) は flip も cursor もそのまま、知らせだけ増える: cursor が空なら指し先は flip 済みなので、次の取り込みの `done_internal(unchanged, null)` と鮮度の証、または新しい版の flip で置く。ref の更新の後・DO の記録の前に止まったときも、修復の flip が同じ規則で動く（テスト）。
  - テスト: 新規 `review-1018-prod-cursor-seed.test.ts`（1〜3 それぞれに「直す前は失敗」の例と、前への道）。`harness.ts` の `doneAsJob` は cursor が空のとき鮮度の証も付ける。`review-1013-prod-cursor.test.ts` の最初の cursor の例は flipped な指し先と鮮度の証つきに。
- **P の再生（#992、段階 3 の受け入れ A1。D-57-24 ★a）**: §5.6 の「P の再生」のとおり。実装の場所: Container `containerGate.ts` の `runContainerReplayGate`・`classifyReplayDiff`・`replayEventTime`、包み `containerRunCli.ts` の `runReplay`（標準出力に `PAPERPILOT_RUN_REPLAY {…}` の 1 行、数と hex だけ）、env `PAPERPILOT_RUN_GATE_MODE=replay`・`_PROMOTED`・`_PROMOTED_TREE`（pipeline の Worker と名前を固定）。判定の無い理由に `not_a_promote` を足した（両側の一覧を固定）。pipeline の Worker は replay の run の版を kind `publish` として書く（判定の `mode` は `publish`。ingest の判定なら `mode_mismatch`）。本番 Worker `src/publisher/replay-verdict.ts`（仕事）・`replay-state.ts`（DO の内部の op `record_replay`。行の形を 1 つずつ確かめ、`match` が部分から導けない行は 400 `bad_replay_record`、`recorded_at` は DO の時計）。GitHub は `daily_check` の `contents: read` の token（後で取り消す）、blob は `/git/blobs/<sha>` を blob ID で照らして読む。行は 300 件まで、数と連続一致は外しても残る。image の CI は本物の P `1d5c8219`（12/10、Knowledge Distillation、テーマのファイル 4 つ・集計 3 つ）の replay の smoke（判定があること、pass でも fail でもよい。T = P^ の publish の形）。**限界**: 再生は今の image のコードで P の時の T を流すので、P より後にゲートのコードが変わっていれば判定が違うことがある（その P は不一致として数え、A1 の 10 回は新しい P で数える）。`shadow-build` に replay の run の版を渡すと 409 `replay_release` で断られる（何も書かない。直下の「P の再生の印」）。
- **P の再生の印（#994 の Opus FAIL、D-57-24）**: 再生の run は kind `publish` の release を書くので、theme build の run と見分けがつかなかった（shadow-build が再生の release を `cf/shadow` に commit して cursor を動かす、逆に replay-verdict が T = P^ の theme build や別の P′ の再生を P の再生として受け、`record_replay` が以後 `already_applied` を返し続ける）。直し: (1) run の記録（start の本文、Container の言葉ではない）の `gate.promoted`・`gate.promoted_tree` を、`gate.mode === "replay"` の run だけ、目録の `replay: {promoted, promoted_tree}` と `gate.json` の R2 customMetadata（`replay_promoted`・`replay_promoted_tree`、DO が書く）に付ける。(2) shadow-build は印のある目録・`gate.json`（片方だけでも）を、GitHub にも DO にも書く前に 409 `replay_release` で断る。(3) replay-verdict は `gate.json`（`pass` では目録も）の印が `input.promoted` と GitHub の P の tree に一致するときだけ受け、そうでなければ `not_a_replay` で何も記録しない。Publisher の目録の確かめ（`checkVersionManifest`）も `replay` のある目録を登録しない。低い指摘: `classifyReplayDiff`・`promoteSlugs` は元の mode も見る（100755→100644 の M は promote ではない）、state の `replay` に `gaps`（使える判定が無く断った回数）、行の上限で外れた P を数え直さない 16 桁の接頭辞の集合（2000 件）。
- **段階 3 の影のロールバックの仕事と A3・A4 の練習（#999、D-57-25・26・27）**: (1) **仕事** `POST /api/publisher-jobs/rollback-run`（`PUBLISHER_TOKEN`、`PUBLISHER_ENABLED=1` の間だけ、ほかは 404）、本文 `{channel: "shadow", rollback_id, slot, run_id, manifest_key}`（run は develop の T の Container の ingest の形の run、`ingest-verdict` と同じ読み直し）。`src/publisher/rollback-run.ts`。claim の前に内部の op `rollback_run_precheck`（記録が影・`reverting`・item が pending、DO の cursor）で断り、判定の cursor が DO の cursor と違えば `cursor_mismatch`（何も書かない）。claim の後は内部の op `rollback_plan_input`（lease を持つ影のロールバックの item だけ、Vp と悪い版の行、親の版の行）と R2 の目録の `files`（git blob ID）で `planRollbackRevert` を流し、T は GitHub の T の配るパスの blob。ingest の形の GitHub の確かめ（T が develop 上・cursor ≤ T・版が T・`removed`）は `ingest-verdict.ts` の `ingestReleaseOnGitHub` に切り出して共有した。終わり方: 計画の拒み → `done(stuck)`、`restore` が空でない → `done(stuck)`（`RESTORE_NEEDS_CANDIDATE_GATE`）、計画の入力が読めない（版の行・目録が無い）→ `done(stuck)`（`PLAN_INPUT_MISSING`）、held だけ → `done(held)`、`cf/shadow` がすでに指し先の commit で T を配る → `done_internal(unchanged)`（cursor の証つき）、それ以外 → Vr（kind `rollback`、木 = T の木、親 `[cf/shadow の先端, T]`、目録の親 = Vp）を commit → flip（`finishRollback` が `*` を外す）→ `done`。GitHub の再試行できる失敗は `done(retry)`（試しを使い切ると DO が stuck にする）、そのほかは `done(failed)`（DO が stuck: Vp のまま・hold も残る・知らせ）。commit の client の許可の一覧は、ingest と同じく `rollback` にも T に対して変更なしの commit を許す。(2) **ロールバックの item は Container の印を持たない**（`rollback()` が足す）が、判定は Container のもの。段階 3 では DO が影の外のロールバックを始めない（`STAGE3_CHANNELS`）ので仕掛け線は要らない。段階 4 で prod のロールバックの仕事を作るときは、印と集計の確かめ（D-57-21）を同じく掛けること。(3) **A3 の練習**（D-57-26）: theme build の影の `drill: "skip_flip"` と内部の op `drill_skip_flip`（`rules.ts` の `drillSkipFlip`）。(4) テスト: `apps/api/test/publisher/rollback-run.test.ts`（偽の GitHub・本物の DO。reverted・unchanged・stuck 3 種・held・failed・retry の使い切り・ref の更新と DO の記録の間の停止（次の呼び出しが X を見つけて Vr′ を上に載せる）・ほかの lease・cursor の移動・claim の前の拒み・prod と練習の鍵の拒み・内部の op の 404・A3 の修復の切り替え）。守りを 1 つずつ外す mutation 16 件はすべてテストが落とす。
- **Container の int8 の計算方式（#947、D-57-28 ★a）**: 実装の場所: wrapper `containerRunCli.ts` の `reportKernelAtStartup`（`main()` の最初の文、標準出力に `PAPERPILOT_RUN_KERNEL {"kernel","cpu"}` の 1 行）・`uploadThemeBuildRelease`（`x64-vnni` 以外は `PAPERPILOT_RUN_RELEASE_REFUSED {"reason","kernel"}` と stderr、upload しない）。pipeline の Worker `src/pipeline/run-kernel.ts`（`recordRunKernel`・`kernelRefusal`、路 `/v1/kernel/`、wrapper の `containerGateEnv.ts` と名前を固定）、`run-release.ts` の `finalizeShadowRelease`（publish の形で replay の印の無い run だけ断る。mode と replay の印の確かめの後、gate の判定の後。#1015 の 1・#1028）と目録の `int8_kernel`（報告の無い run は欄を書かない。#1028）。Publisher `manifest-check.ts` の `int8KernelProblem`・`EMBEDDING_KINDS`（publish・rebuild）、`shadow-build.ts` の `loadShadowRunRelease`（replay-verdict が渡す `replay` のときは見ない）。pipeline の目録の検査（`release/version/manifest.ts`）も prod の publish・rebuild に `x64-vnni` を求める。断った後に残るもの: pipeline 側は版が無いだけ（列は無い）。`shadow-build` は enqueue の前に断るので列に何も残らない。前から列にある item を後で claim して断れば `done(failed)`（終わり）。prod の prepare_commit で断れば item は列に戻り（再試行）、試しを使い切れば `failed`。commit 済みで切り替わっていない prod の版は修復で `superseded` と rebuild（今の先端から作り直す）、ロールバック先なら 422 で何も変えない（World のテスト）。image の CI（container-image）は、起動の command の smoke で wrapper の行の値が runner の CPU の flags と同じ分け方になることを確かめる。gate の drift set に `embeddingReferenceCli.ts` が入った（wrapper が `localKernel()` を import するため）。
- **PR8f-1: 指し先の読み口と Function の channel の設定（#1012、D-57-30）**: PR8f を 2 つに分けた。PR8f-1（この項）はコードとテストだけで、配備も本番の Pages の設定も変えない。PR8f-2 が `cf-shadow` の preview の配備（Function・binding・`_routes.json`）。(1) **指し先の読み口**: 本番 Worker の名前つき entrypoint `PublisherPointer`（`src/pointer-entrypoint.ts`、`src/index.ts` が export）。service binding（`{binding: "PUBLISHER_POINTER", service: "paperpilot-themes", entrypoint: "PublisherPointer"}`、PR8f-2 で preview にだけ付ける）からしか呼べず、インターネットの URL は無い（`app.ts` の表には足さない。`/pointer`・`/api/publisher/pointer_read` は今までどおり 404 をテストで固定）。答えるのは `GET /pointer?channel=<c>` だけ（`routes/publisher-pointer.ts`）: `PUBLISHER_ENABLED` がちょうど `1` でなければ素の 404、query は `channel` 1 つだけで値は `POINTER_READ_CHANNELS`（段階 3 は `shadow` だけ、`prod` は段階 4 まで 400）、ほかのパス・method は 404。DO の内部の op `pointer_read`（読むだけ、`pointerOf` を使わないので行を作らない、`PUBLISHER_OPS` に無いので `/api/publisher/:op` は 404）が `{ok, version_id, manifest_key}` を返し、route は形（版 ID・`releases/<channel>/<stamp>-<版 ID>.json`）を確かめ直して `{version_id, manifest_key}` の 2 つの鍵だけを出す（epoch・cursor・列・台帳・hold・知らせは出さない）。指し先なし = 404 `no_pointer`、DO が無い・throw・5xx・形の違う答え = 503 `pointer_unavailable`（閉じる側。Function は P に 503 を返し、推測で答えない）。どの答えも `cache-control: no-store`（Function が isolate ごとに 10 s 持つ。中間で持つと巻き戻しより長く古い指し先が残る）・`nosniff`、CORS のヘッダーは付けない。(2) **channel を設定で**: `entry.ts` の `functionChannel(PP_THEME_FUNCTION)`。開いている channel（`SERVING_CHANNELS`、段階 3 は `shadow` だけ）の名前とちょうど同じときだけ選ばれ、`prod`・空・大文字・前後の空白・ほかの値・文字列でない値は素通し（`next()`、R2 も指し先も読まない）。段階 4 で `prod` を開くのは `SERVING_CHANNELS` と `POINTER_READ_CHANNELS` に足す 1 つの PR。server は channel ごとに isolate で 1 つ、指し先の URL は channel から作る。(3) **Function の入口の失敗は静的なものへ**: 設定・binding の読み・server の作成・`handle` のどこで throw しても `next()`（今の本番と同じ静的な応答）。server が自分で返す閉じる側の答え（指し先が読めない・目録が通らない・object が無いときの P への 503、§3.3・#805）は throw ではないのでそのまま。(4) **preview の設定の置き場所**: 本番の `wrangler pages deploy` はすべて作業ディレクトリ `apps/api` で走り（`prod-off.test.ts`）、wrangler はそこの Pages の設定（`pages_build_output_dir` のある `wrangler.*`）を読む。`apps/api`・repo の根・`apps/web` の `wrangler.*` に `pages_build_output_dir`・`PP_THEME_FUNCTION`・`PUBLISHER_POINTER`・`RELEASES` の binding・`PublisherPointer` の entrypoint が無く、`apps/api/wrangler.toml` も無いことをテストで固定した（`test/pages-function/channel-1012.test.ts`）。PR8f-2 は preview の設定をその外（配備の時に作る一時のディレクトリ）に置く。(5) `pointerRead` は `src/durable/publisher-object.ts` に置いた（`src/publisher/` に新しいファイルを足すとゲートの drift set が変わるため）。
- **PR8f-2: `cf-shadow` の Pages preview の配備（#1025、D-57-33）**: コード・workflow・テスト・runbook だけ。この PR では配備も dispatch もしない（生きた preview はマージの後の別の段）。(1) **workflow** `.github/workflows/cf-shadow-preview.yml`（手動の dispatch だけ、develop から `confirm: cf-shadow` のときだけ。`deploy`・`stop`・`cleanup`）。environment は今の `cloudflare-pages-deploy`（`CLOUDFLARE_API_TOKEN` = Pages Edit）を使い、新しい秘密は作らない。concurrency は本番の Pages と同じ `paperpilot-pages-production`（`queue: max`）で、前後の読みの間に本番のリリース・ロールバックが入らない。(2) **束**（`apps/api/src/pages-function/preview.ts`・`preview-cli.ts`）: repo の外（`$RUNNER_TEMP/cf-shadow`）に、built site から P のファイルを除いた `out/`（P の要求は Function が R2 から答えるか答えないかで、古い静的なコピーで一致したように見えることが無い）、P から作った `_routes.json`、`_headers` の末尾に `/*` の `X-Robots-Tag: noindex`、全部 Disallow の `robots.txt`、`functions/[[path]].ts`（`entry.ts` の `onRequest` をそのまま出す）、Pages の設定 `wrangler.json`。設定の上の段は動かない形（binding なし・`PP_THEME_FUNCTION=off`）、`env.preview` にだけ `RELEASES`（影のバケット `paperpilot-pipeline-shadow`）・`PUBLISHER_POINTER`（`paperpilot-themes` の entrypoint `PublisherPointer`）・`PP_THEME_FUNCTION=shadow`・`PP_PREVIEW=1`、`env.production` は置かない。その作業ディレクトリで `wrangler pages deploy ./out --branch=cf-shadow`。(3) **本番が変わらない理由と証**: 本番の `wrangler pages deploy` はすべて `apps/api` から `apps/web/out` を `--branch="$CF_PAGES_PRODUCTION_BRANCH"` で配る（テストで固定。ほかの preview を作る workflow は無い。2026-12-27 に読んだ時点で project の preview の配備は 0 件、Git の接続なしの Direct Upload、本番・preview とも binding と変数なし）。wrangler は `project.production_branch === branch` のときだけ本番の設定を使い、binding はその配備の Functions の束に乗る。Pages の設定ファイルでの配備が変えるのは preview の設定（すべての preview で共通、Cloudflare の文書）と、**project 共通の `build_config.destination_dir`（空 → `out`。設定の `pages_build_output_dir` が書き込まれる。実地の確認で分かった。この文の最初の版は「本番の設定を変えない」と書いていて、この欄については誤りだった。下の (7)）**で、`deployment_configs.production` ではない。それでも配る前に project を読み（名前だけ）、本番の枝が `production`・`cf-shadow` でない・Git の接続なしのときだけ進め、終わりに（失敗しても）本番の指紋（本番の設定（変数は型と平文の sha256 だけ）・本番の配備の ID・枝・ドメイン・build の設定・本番の script 名）と本番の URL 10 個の応答（変わるヘッダーを除いたヘッダーと本文の sha256）を前と比べ、違えば run を失敗にする。preview の設定・`latest_deployment`・`uses_functions` は比べない（preview の配備で動いてよい）。(4) **Function の直し（#1017 のレビュー）**: channel が開いているときの予期しない throw は P（と #805 の偽装した P）なら 503 `no-store`、P の外だけ `next()`。設定が読めない・binding が無いときは今までどおり素通し（配る形になっていない）。指し先の 404 は本文が `{ok:false,error:"no_pointer"}` のときだけ「指し先なし」（P は 503）、ほかの 404（Publisher が off・つなぎ先の間違い）は読み失敗で、直前の版を最大 60 秒使ってから 503。`PP_PREVIEW=1` で全ての答えに `x-robots-tag: noindex`、R2 から配った P（200・304）に `x-pp-manifest-key`（runbook の照合用）。本番の Pages はこの変数を持たない（PUB-CF-6 のヘッダーは変わらない、テスト）。(5) **CI**: `tests` に本番 Worker の `wrangler deploy --dry-run`（`PublisherPointer` が束にあり、`ThemeDataServer`・`PP_THEME_FUNCTION`・`x-pp-manifest-key` が無い）。`pointer_read` は DO の alarm を動かさない（`setAlarm` が呼ばれない、時刻が同じ）ことをテストに足した。(6) **確かめていないこと**（生きた preview で確かめる）: Pages の service binding が `entrypoint` を受けるか（受けなければ #1017 のレビューの代わり = 公開 URL の無い小さな Worker）、Pages Edit だけのトークンで R2 と service の binding を付けた配備ができるか、inert の配備で preview の設定から binding が消えるか、`/themes/*` を Function に通したとき静的なページ（`/themes/`）のヘッダー（`_headers` が Function の答えに付かない）。 (7) **実地の確認（2026-12-27 JST の run 52094107812）と直し（#1025 のフォローアップ）**: 表示（R2 の目録の 67 ファイルの本文の sha256・noindex・目録の key、ブラウザの表示）は合格。run は 2 点で赤だった。1) Cloudflare は圧縮した応答の ETag を弱い形 `W/"<sha256>"` にする。`smoke`・`verify` は強い形だけを受けていたので、どちらも `"<sha256>"` と `W/"<sha256>"` の両方を受ける（本文の sha256 は復号した本文のもの、目録の key・noindex も引き続き必須。ほかは失敗）。2) 本番の設定の比べで project 共通の `build_config.destination_dir` が空から `out` に変わった。**本番の `deployment_configs.production`・配備・枝・本番の 10 URL の応答は変わらない。** 本番の公開は `wrangler pages deploy <ディレクトリ>` と置き場所を明示し、Git の接続も無いので、この欄は使われない（本番の `pages deploy` がすべて位置引数で場所を渡すことをテストで固定した）。比べでは、**最初の設定ファイルの配備のこの 1 つの変わり方（`destination_dir` が空 → `out`、ほかの欄・本番の設定が同じ）だけ**を予期した変更として表示して通し、ほかの `build_config`・本番の違いは今までどおり失敗にする。(8) **テーマの slug の比べ**: 影の目録だけ・本番だけにある theme の slug を出し、影だけにあるものがあれば失敗にする（入力 `allow_shadow_only_themes` で許す）。workflow は配る前に影の目録を安全に読めない（指し先は service binding の中、トークンに R2 の読みが無い）ので、配った後に preview 自身の `themes-manifest.json`（R2 から来た答えだけ）と本番のものを比べる。失敗しても preview は残る（noindex）ので `stop`/`cleanup` を流す。(9) **目録の key は `handle()` の中で答えと一緒に読む**: 以前は答えの後に server の getter で読んでいたので、版が切り替わる間に別の版の key が付き得た（誤って合格はしないが、確認が誤って失敗する）。`handle(request, served)` が、その答えを作った版の key を `served` に入れる（getter は無くした。`serve.ts` はゲートの drift set に入っているので、この変更で image の固定の値が変わる。#1029 の image の取り直しで揃う）。(10) **`stop` は一時の停止、最後は必ず `cleanup`**。実地の `cleanup`（run 直後、2026-12-27T10:25〜10:26Z）は成功: `cf-shadow` の配備 2 件を削除、本番の設定は変わらず（指紋 8f977922…）、本番の 10 URL の応答も変わらず、preview の設定から `RELEASES`・`PUBLISHER_POINTER` の binding が消えた（inert の配備で binding が消えることは確認済み。通常の変数 `PP_PREVIEW`・`PP_THEME_FUNCTION` は inert の設定の分として preview の設定に残る。Function の無い配備では何もしない）。preview の URL は 404。
- **段階 3 の練習の結果（2026-12-26〜27 JST、#999 の 2026-12-26 17:36Z のコメント）**: 影（`cf/shadow`）の上だけ。develop・本番の指し先・公開には触れていない。
  - (a) **12/26 の訓練**: 10:25:46Z に `PUBLISHER_ENABLED=1`（theme build の影の版が `cf/shadow` に commit `e90d472a`）、10:43:57Z に `PAPERPILOT_INGEST_SHADOW=on`、取り込みの仕事の commit `b92d1247`（`cursor.shadow` = `ca6d098e`）。
  - (b) **A3 合格**: theme build の影の run `gate-ss-202612270213`（Semantic Segmentation、T = `df81fe26`、35 ノード / 213 辺）。`shadow-build` を `drill: "skip_flip"` で呼び、答えは `drill_skip_flip` / `item_outcome: failed`、Vb = `v-20261226T172130Z-6219f9`、X = `9983d6bc`。指し先が Vb になったのは `repair_after` から 4 分 20 秒後・commit から 9 分 20 秒後（基準は 5 分 / 10 分以内）。アラート `request_published_after_failure`。
  - (c) **A5 合格**: `rollback`（`rollback_id` = `r-b420f8b778104b3b`）から約 1.5 秒で指し先 = Vp0（`v-20261226T104345Z-21b801`）。`rollback-run` は 14 秒で `state: reverted`、Vr = `v-20261226T173410Z-45ca19`、commit `41b1ab8e`、親 `[9983d6bc, df81fe26]`。Vr の木は T の木と `themes/_quality.json` の `generated_at` の 1 行だけ違う（D-57-21）。
  - (d) **A4 の手順 1 合格**: App の commit `7f805adc`（`apps/drill/a4-20261226.txt`、親 `41b1ab8e`）を、2026-12-27 00:31Z の毎日の検査が #1004 に 2 行として出した。手順 2〜5（`/api/publisher/state` の確認と `ack_daily_findings`）は未了（`PUBLISHER_TOKEN` が要る）。
  - (e) **受け入れの測定（2026-12-27 時点）**: A1 は 10/10（2026-12-27 15:59 JST、#875 のコメント。masked を一致に数える。全バイト一致 0・不一致 0・gaps 0。4 テーマ: 新規 2・更新 8）。取り込みの影の一致の割合は記録 1 件・一致（1 件中 1 件。`theme-feeds` の run 52195403292 / job `ingest-shadow` 161412243129 / commit `cc6991f3`、`served_files=67`・`match=true`・`tree_match=true`・`rebuild_match=true`。#964 の 2026-12-28 02:41Z のコメント。Container の中での生成は証明していない）。A3・A5 は合格、A4 は手順 1 まで合格。

- **段階 4 の前: Container の判定・出力の守りと集計の独立の確かめ（#1011、D-57-31・D-57-32）**: §19（spike の結果、選択肢の比較、PR-a〜g）。`CONTAINER_OUTPUT_PROTECTED` を外す道は §19.6 の PR-e だけ。

- 各 PR: Issue（`lineage-loop`、Refs #718）、ブランチ、CI 緑、Opus のレビュー（PR3・PR4・PR8 は反例を作らせる形で）。

---

## 13. 決めること（D-57-*）

（D-57-70〜77 は「新しいテーマを R2 から先に見せる」の決めることで、§19.10.10 の表にある。D-57-72 はオーナーが決める。）

推奨（★）で進める（オーナーの指示）。レビューで変われば本書を直す。D-57-11 だけはオーナーに聞く（推奨 a）。1 回目のレビューがオーナー判断の候補に挙げた 2 つ（D-57-2 の `max(generated_at)`、テーマのファイルの削除）は、公開の基準を変えない側（項を外す、削除の規則は今のまま）を採ったので、オーナーの判断は要らない。

| ID | 決めること | 選択肢 | 推奨 | 理由 |
|---|---|---|---|---|
| D-57-1 | 取り込みの作り方 | ★ a. develop の先端 T から毎回作り直す / b. R2 の版に `cursor..T` の差分を当てる | ★ a | 不変条件 1 で T ⊇ 切り替えた版。差分の順序・集計の食い違い・取りこぼしの問題が消える。費用は T の blob を R2 に写すことだけ（変わった分だけ） |
| D-57-2 | `as_of` | ★ a. max(出来事の時刻, T の `as_of`)。G7 は厳しいまま、落ちた行はその `slug` に帰す。publish の出来事の時刻が今＋120 s より先なら拒む（取り込みの未来の `tip_as_of` は知らせるだけ）。再試行のたびに `tip_as_of` を読み直す。`_quality.json` の `generated_at` も `as_of` に固定 / b. 今どおり凍結の時刻だけ / c. a に全 `generated_at` の最大を足す / d. 毎日 00:00 UTC の修復で壁時計に合わせる（a に足す） | ★ a（c・d はしない） | Publisher の commit で変わらない入力だけで、§2.4 の 1 も塞ぐ（T の行は T の `as_of` で通っている）。b は §2.4 の 1 が残る。c は `timestamp_not_future` を必ず通し公開の検査を消す・未来の `generated_at` で `as_of` がずっと先へ進む。d は毎日 commit が増える。GitHub の promote のバイトは重ならない run では変わらない（`_quality.json` の時刻だけ） |
| D-57-3 | テーマに帰せないゲートの落ち（I6）の間の新しい分野の公開 | ★ a. 止める（列で待つ。30 分で依頼を失敗にして知らせる。運用者は `PIPELINE_BACKEND=github` に戻せる） / b. 最後に取り込んだ `data/config` で続ける | ★ a | b は develop の先端の設定と食い違う集計を develop に commit することになり、develop のテストと Publisher のバイトがずれる。帰せない落ちの主な原因はコードのずれ（§5.5）で、数分〜数十分で直る |
| D-57-4 | ゲートのコードと設定（I7） | ★ a. 設定は T、コードは image（`code_sha` は T の祖先）、ずれの集合（ゲートと集計の CLI の import の閉包、テストで固定）が変わっていれば最大 30 分待つ。develop への push での image の build・配備を段階 4 の前に作る / b. ずれを無視 / c. ずれの集合を `apps/pipeline/**` 全体にする | ★ a | 今の promote は先端のコードで流す。同じにする。c は 1 日最大 24 件のコードのマージのたびに公開を止める |
| D-57-5 | Pages の列（I9） | ★ a. (i) 最初のジョブの最初の step の `admit` ＋ (ii) `pages.yml` の concurrency ＋ (iii) 呼び出し側の `release` ジョブの concurrency（`queue: max`）＋ ロールバックの最初に待ちの release を取り消す / b. (i)(ii) だけ / c. (iv) ロールバックの別の列と印 | ★ a | 列は動いている 1 本＋待ち 5 本以下、古い待ちは約 1 分で抜ける。ロールバックの待ちは実測の 1 本の時間（中央値 5.7 分・p95 7.0 分）から典型 6〜12 分の見込み（取り消しが効かなくても約 16 分、§9.3）。取り消しは theme-on-demand の run を除くb は concurrency の無い 3 つの workflow の本数に上限が無い。c は新しい故障の型を作る |
| D-57-6 | `tests.yml` | ★ a. develop の push は commit ごとの group で取り消さない＋push の `paths-ignore` に P / b. 今のまま | ★ a | コードのマージの `tests` が data の commit で取り消されない。data だけの push で走らないのは今の GitHub の書き手と同じ |
| D-57-7 | sitemap・JS なしのページが、commit 済みでまだ切り替えていないテーマを載せること（design 56 §2.4 の注） | ★ a. 許す（自動修復の条件がそろえば `committed` から 5〜10 分＋10 s、そろわなければ rebuild が列を通るまでで揃う。§4.3） / b. ビルドを R2 の版の `data_commit` に合わせる | ★ a | ずれは普通は 10 分ほど（修復の条件が外れたときは列の待ち＋1 回の作り直しまで）で、読者がたどっても JSON は 404 からその後に見える。b は `pages.yml` の build を R2 の状態に依存させる |
| D-57-8 | 回数と間隔 | ★ 乗せ直し 5 回、作り直し 3 回、仕事の試し 3 回、lease 15 分（【段階 2 待ち】で直す）、定期の確認 10 分、自動修復 5 分、テーマの入れ直し 1 日 1 回、取り込みの飢えの保険 30 分、コードのずれの待ち 30 分、時計のずれの許し 120 s | ★ | §5.4 の見積もり（git log で測った最も混んだ 1 時間の k = 3）で 3 回続けての邪魔は 4 × 10⁻⁴。段階 4 で試しの回数を測って直す |
| D-57-9 | 段階 3 の `cf/shadow` への commit | ★ a. 毎回 commit（親 2 つ） / b. 違ったときだけ | ★ a | commit の経路・台帳・毎日の検査を実際に動かす。push の workflow は起きない |
| D-57-10 | 影を見る場所 | ★ a. Pages の preview の配備（ブランチ `cf-shadow`）で Function を on / b. Worker の別の route | ★ a | 本番と同じ Function・同じヘッダーを試せる（PUB-CF-6） |
| D-57-11 | 強い辺の根拠の読み直し（D-R2-40 の規則）を公開の関門にするか | a. 影の間は観察だけ、関門にはしない / b. 関門にする（規則が変わった後の古い辺で公開が止まりうる） | **★ a を採用**（2026-12-28。オーナーの「全部推奨で」） | b は公開中のテーマを隠しうる |
| D-57-12 | ロールバックの形 | ★ a. すぐ前の版へ＋取り込みを止め、前向きの revert の版で直す。自動修復は `holds`・`epoch`・チャネルの ref の最新の台帳の commit・R2 の目録を確かめてから（§4.3）。revert するのは悪い版そのものが変えたパスだけ（§7） / b. 指し先を戻すだけ | ★ a | b は書き手が 2 つの間、次の取り込みが悪いバイトを入れ直す。修復の条件が無いと、ロールバックの後に修復が悪い版を公開し直す |
| D-57-13 | regen の許可パスと候補 | ★ a. 許可パスと包むパス（`package`、今は `PAPERPILOT_PACKAGE_INCLUDE_UNCHANGED=1` で themes 丸ごと）の両方を、作り直したテーマのディレクトリだけに絞る（段階 3 の PR3） / b. 今のまま / c. 許可パスだけ絞る | ★ a | b では今も theme-on-demand・theme-feeds と重なると regen の promote が落ち、段階 4 では Publisher が公開するたびに落ちる（§2.4 の 2）。c は丸ごとの候補が許可の外として拒まれ、regen が毎回落ちる |
| D-57-14 | theme-feeds の manifest | ★ a. `commit-push` の rebase のたびに、先端の木で `themes-manifest.json` を作り直してから push する（PR3） / b. 付属ファイルだけを push し、manifest は次の promote か Publisher の取り込みに任せる / c. 今のまま | ★ a | c は段階 4 で 3 回とも rebase がぶつかり、週 1 回の feed が落ちる（§2.4 の 3）。b は段階 3 では GitHub の promote が来るまで manifest の `has_new_papers`・`has_code_links` の旗が古いまま |
| D-57-15 | テーマのファイルの削除・rename | ★ a. 今の規則のまま（候補による削除は G2 で落ちる。人の PR の削除は取り込んで記録する。§6.2） / b. ゲートで削除・rename を許す | ★ a | b は新しい公開の基準になる。必要になったらオーナーが後で見直す。ingest の判定の `removed_by` に削除の commit の SHA・作者を残す（#884 で実装。App の名前で見分けるのは PR8e）。**PR8e-3c-2（#968）**: Container の木だけの鎖（D-57-18）は `removed_by` を作れないので、Worker が GitHub から取り直す（削除したパスごとに `GET /commits?sha=T&path=`、20 件まで）か「不明」と記録する（`removed_by_known: false`、`commit: null`）。`app` は分からないとき null で、false にしない |
| D-57-16 | ロールバックの revert が、悪い版が新しく足したテーマ・ファイルを消すことになるとき（§7、PR5、PR5b で書き直し） | ★ a. 消さない: 消すことにならない部分は戻して commit し、足されたファイルのあるテーマだけを `held` で保留（指し先は Vp、`*` の hold は残す）。人の PR が develop で消し、`retry_rollback` の仕事が先端と Vp が同じと確かめて hold を外す / b. revert に限り「悪い版が足したパスだけ」の削除を許す / c. revert しない（ファイルを残し、取り込みで外す） | ★ a | b は Publisher に削除の権限を足す新しい公開の基準（D-57-15 は削除を人の PR だけにした）。c は先端に悪いバイトが残り、`holds` を外すと次の取り込みで公開し直される。a の費用は人の PR が入るまで取り込み・公開が止まること（読者への影響は無い）。PR5 の a は「何も commit せず stuck」で、悪い版が変えただけのテーマ（A）も先端に残っていた（#798 のレビュー）。hold を外すのは `retry_rollback` の仕事が先端を確かめたときだけ（`clear_rollback_hold` は `held` に効かない） |
| D-57-17 | 影のチャネルで Container の判定を Publisher DO に渡す条件（§12 PR8c (7)、PR8e-3a） | ★ a. 影に限り、T が develop から辿れること＋Publisher の側の照らし直し（object・要約・木。R2 の壊れ・取り違えを防ぐもので、Container の嘘は防がない）で受け入れる。出力の守り（(7)(b)）は本番の版を決める前（段階 4）に要り、それまで `register_version` が影以外のチャネルでは断る（#963 の 1） / b. 出力の守りができるまで渡さない（PR8e の配線を止める） | ★ a | `cf/shadow` は配られず、公開の基準に触れない。develop から辿れる T では走るコードは develop のレビュー済みのコードで、今の GitHub の promote と同じ信頼。b では段階 3 の受け入れ（commit の経路・毎日の検査・修復の実物）が出力の守りの Container の作業を待つ |
| D-57-18 | Container の ingest の形のゲートで T の履歴をどう持つか（PR8e-3c-1） | ★ a. cursor と T の tarball の木を、固定の作者・時刻の木だけの鎖（cursor → T）にしてゲートを流す。本物の順（base ≤ cursor ≤ T）は Worker が GitHub で確かめる。`removed_by` は空 / b. egress に git の smart HTTP（`github.com/<repo>.git`）を足して履歴ごと取る | ★ a | ingest の形が履歴から読むのは 3 つの木だけで、gateParity が鎖 = 本物の履歴を本物の CLI で固定する。b は egress に新しい種類の host と経路を足し、取得の量も増える。`removed_by` は記録だけ（判定に使わない） |
| D-57-19 | 取り込みの仕事の Container の run の起こし方（PR8e-3c） | ★ a. 運用者の呼び出し（pipeline の `/api/pipeline/start` → 運用者の route） / b. 取り込み端点が記録の後に service binding で pipeline Worker を起こす | ★ a | b は本番の Worker の設定に新しい binding を足し、GitHub の通知ごとに Container（費用）を起こす。段階 3 は影の観察で、回数は運用者が決めてよい。自動の起動は段階 4 の Workflow で決める |
| D-57-20 | 影の cursor を前にしか進めない方法（#973 の 5、段階 4 の前に必須） | ★ a. 仕事が GitHub の compare（`cursor...T`）で確かめた証（`cursor_from`）を渡し、DO は登録の時に保存した cursor と同じかを見て（違えば 409 `cursor_moved`）、flip・`done(unchanged)` の時にもう一度同じかを見てから動かす（違う・無いときは動かさず知らせる）。theme build の影は T が cursor の子孫でなければ commit の前に `cursor_regress` / b. 仕事の中の compare だけ（`shadow-build` で 409 `cursor_regress`） / c. DO が自分で順を確かめる | ★ a | DO の規則は同期で GitHub を読めないので、順を確かめるのは仕事（Worker か段階 4 の Workflow）で、DO はその証が自分の cursor についてのものかだけを見る（ingest の `cursor_mismatch` と同じ形）。b は compare と flip の間に cursor が動く場合と、lease の外の修復の flip で後戻りが残る。c は DO に非同期の読みを足す。証の無い flip で cursor が止まるのは閉じた側（次の取り込みで古い cursor から比べ直すだけ）で、公開の基準に触れない #986: 証（`cursor_from`）は Worker の仕事の計算だけ。公開の `register_version`・`done` はこの欄を 400 `internal_proof_field` で断り、Worker は内部の op `register_version_internal`（`done_internal`）で渡す（`PUBLISHER_TOKEN` の呼び手は書けない）。登録の `cursor_moved` は retryable（次の呼び出しで新しい cursor と比べ直す）。T が cursor より古い run を cursor を動かさずに commit する案は採らない（影が cursor より古い中身を配る） #1013: **prod も同じ（この PR、D-57-29）**。prod の flip（仕事の中・lease の外の修復、`applyFlip` の `advanceCursor` の 1 か所）も、版の `cursor_from` が DO の prod の cursor と同じときだけ cursor（X か T）を動かす（違う・無いときは flip はそのまま・cursor はそのまま・`prod_cursor_not_advanced`）。prod の `register_version_internal` は `cursor_from` が必須で、違えば 409 `cursor_moved`（retryable）。prod の `done(unchanged)` は公開の `done` では 409 `unchanged_internal_only`、`done_internal` だけが証つきで受ける。鮮度の証（D-57-23 `prod_freshness`）とは別の欄のまま |
| D-57-21 | 集計 3 つ（themes-manifest・_quality・lineage-quality-v1）の Container の値の信頼（#973 の 6、段階 4 の前に必須） | ★ a. 仕事が GitHub の T の blob と比べ、違う（Container だけが言う）集計を `aggregates_unverified` として版の行に記録。影では記録だけ、影以外では Container の判定の版を 409 `aggregate_unverified` / `aggregate_trust_required` で断る（tripwire より前、flip・修復でも） / b. `cf/shadow` に commit する前に、違う集計があれば影でも断る / c. 出力の守り（(7)(b)）ができたら信じる | ★ a | b は `_quality.json` の `generated_at` の違い（ドリルで分かっている）で影の観察が全部止まる。c は Container の中の守りで、作り直したバイトが正しいことは確かめない。a は影の観察を続け、段階 4 は「集計を Container の外で確かめる」PR が入るまで閉じたまま（tripwire を外すだけでは開かない） #986: `aggregates_unverified` は Worker の仕事が T の blob と比べた結果だけ。公開の `register_version` はこの欄を 400 `internal_proof_field` で断り、Container の仕事の登録そのものを 409 `container_job_internal_only` で断る。内部の op `register_version_internal` は Container の仕事にこの欄を必須にする（無ければ 400） |
| D-57-22 | Container の仕事の見分け方（#986 の 1、段階 4 の前に必須） | ★ a. DO が enqueue の時に印 `container` を付け（`true` は内部の op `enqueue_container` だけ）、規則は印で決める。公開の `enqueue` は Container の仕事に見える item を断る。印の無い #986 より前の行は前の見分け方 / b. request id の前置き（`shadow-run-`）と payload の `manifest_key` で見分ける（#963 の形） / c. 段階 4 の Workflow が payload に印を書く | ★ a | b はどちらにも当たらない名前の Container の仕事に仕掛け線も集計の確かめも掛からない。c は印が呼び手の書く本文にあり、`PUBLISHER_TOKEN` の呼び手が印を外せる。a は印を op が決めるので呼び手は外せず、公開の側で形を断るので古い見分け方とも食い違わない。公開の基準に触れない |
| D-57-23 | prod の T の鮮度と prod の版のバケット（#963 の 3・4、段階 4 の前に必須） | ★ a. T は prod の指し先の版の `base_tip` の子孫で、develop の先端から 50 commit・2 時間以内（時間は develop の先端と T の committer の時刻の差＋確かめてからの時間）。仕事が GitHub の compare で確かめた証（`prod_freshness`）を内部の op で渡し、DO は登録・`ledger_created`・flip・修復で指し先と上限を見る。prod の版は pipeline の Worker が binding を持たない別の非公開バケット `paperpilot-releases-prod` / b. develop から辿れることだけ（今の影と同じ） / c. 上限を壁時計で T の commit の時刻から数える / d. 上限を 20 commit・1 時間 | ★ a | b は古い祖先（ゲートの直し前のコード）を通す。c は develop が静かな日（先端が何時間も動かない）に先端の T まで断る。PR を merge commit で入れるので compare の数は PR の中の commit も数え、d では大きい PR 1 本で上限に届く。50・2 時間は lease（15 分）と修復の間隔（5 分）の何倍もあり、普通の仕事（claim の時の先端から数分で登録）では当たらない。古くなった版は修復で `superseded` と rebuild になり、今の先端から作り直すので止まらない。公開の基準に触れない |
| D-57-24 | A1（GitHub の P と同じ候補で同じ判定・同じバイト）の測り方（#992） | ★ a. Container の「再生の形」（`gate.mode: "replay"`）で GitHub の P^..P のテーマのファイルを P のバイトのまま T = P^ でゲートにかけ、運用者の仕事 `replay-verdict` が P と比べて DO に 1 P 1 行・連続一致を記録（`cf/shadow` には commit しない） / b. 再生の結果も `cf/shadow` に commit する（§5.6 の「commit」の段のとおり） / c. Container が自分でテーマを作り直した run（今の theme build の影）のバイトを P と比べる | ★ a | c は S2 の揺れで同じバイトにならず、ゲートの一致を測れない（#875 の 12/26 の点検、A1 の (b)）。b は commit の経路を 3 つ目の仕事でも動かすだけで、theme build と取り込みの影がすでに毎日動かしている。commit すると cursor・版・修復の規則（D-57-20〜22）に 3 つ目の入口ができる。a は測るだけで、列・版・cursor・ref に触れず、公開の基準にも本番の経路にも触れない。`_quality.json` の `generated_at` の違いは `masked` で別に数え（#970）、masked は一致に数える。過去の promote も数える（オーナー判断 2026-12-27、#875 の 06:20Z のコメント）。P の知らせは repo の変数 `PAPERPILOT_REPLAY_SHADOW`（取り込みの影の `PAPERPILOT_INGEST_SHADOW` と別のスイッチ） |
| D-57-25 | 段階 3 のロールバックの仕事（§7 の 2）の形（#999、受け入れ A5） | ★ a. 運用者の仕事 `rollback-run` が、develop の T の Container の ingest の形の判定（cursor は DO の cursor）を使い、悪い版が変えたすべてのパスで T が Vp と同じバイトのとき（計画が `unchanged`）だけ、Vr = T の木（ゲートが見た木）を `cf/shadow` に commit して切り替え、`*` の hold を外す。Vp の古いバイトを戻す計画（`restore` が空でない）は `stuck`（理由に「候補の形の revert のゲートが無い」）、計画の拒み（S3）は `stuck`、悪い版が足したファイルを T がまだ配るなら `held` / b. Container に revert の形のゲート（候補 = Vp のバイトを T に重ねる）を足して `restore` も commit する / c. ゲートを通さずに Vp の木を commit する | ★ a | 影は develop から作り直す（D-57-9）ので、悪い影の版（theme build の影・取り込み）を戻す普通の場合は「T を配り直す」で足り、そのときの木はちょうど ingest の形のゲートが見た木。b は image・pipeline の Worker・deploy の変更が大きく、段階 4 の Workflow で要るのでそこで作る。c はゲートを通らないバイトを commit する（§7 の 2 に反する）。a で覆えない場合は止まって知らせる側（Vp のまま・hold も残る・`retry_rollback` か `clear_rollback_hold` の今の手順）。prod のチャネルは入力・DO の確かめ・commit の client の 3 か所で断る。公開の基準に触れない |
| D-57-26 | 受け入れ A3（「commit は成功、切り替えは失敗」→ 自動修復）の練習の入れ方（#999） | ★ a. theme build の影の route だけが本文の `drill: "skip_flip"` を受け、列が空のときだけ走り、commit の後で DO の内部の op `drill_skip_flip` が（影・DO が印を付けた theme build の item・commit 済みの自分の版のときだけ）item を `failed` で終えて知らせ `drill_skip_flip` を残し、切り替えない。§4.3 の修復の alarm が 5〜10 分で切り替え、§4.4 で依頼が `published` に戻る（`request_published_after_failure`） / b. ロールバックの仕事に付ける / c. 公開の op（claim・register・flip を手で、flip を飛ばす）で再現する | ★ a | b はロールバックの版が修復で切り替わらない（条件 5）ので A3 にならない（Container の ingest の版も条件 7 で同じ）。c は PUBLISHER_TOKEN の公開の op に練習の入口を作り、Container の仕事は公開の op で登録できない（#986）。a の入口は運用者の route 1 つだけで、ほかの仕事の本文（ingest-verdict・replay-verdict・rollback-run）は鍵を 400 で断り、内部の op は `/api/publisher/:op` では 404。「何もしない」を成功と言わない（答えは `ok: false`・`error: drill_skip_flip`）。DO が断ったら普通に切り替える（版を取り残さない） |
| D-57-27 | 受け入れ A4（毎日の検査が `cf/shadow` の `apps/**` を触る App の commit を見つける）の人工の commit の作り方（#999） | ★ a. オーナーの手元で App の鍵から installation token（`contents: write`、使った後に取り消す）を作り、`cf/shadow` の先端の上に `apps/drill/…` を 1 つ足す 1 親の commit を `force: false` で載せる（コードには入れない）。翌朝の検査の知らせを確かめて `ack_daily_findings` で閉じる。次の影の commit（T の木から作る）が中身を消す / b. Worker に練習の op を足して App にその commit を作らせる / c. 練習しない | ★ a | b は「App が書くのは配るパスだけ」というコードの守り（commit の client の許可の一覧）に、練習のためでも P の外を書ける道を作る。a は毎日の検査が見つけるべきもの（コードの外の App の書き込み）と同じ形で、鍵を持つ手元だけで起きる。c は A4 を満たさない |
| D-57-28 | Container の int8 の計算方式（#947、#902・#905 ★D の Container 側）: どの run で確かめ、何を正とし、どこで断るか | ★ a. wrapper（image の `containerRunCli.ts`）が起動の最初に `localKernel()` で分け（`x64-vnni`・`x64-maddubs`・`unknown`）、子のプロセスを作る前に run-result の `POST /v1/kernel/<class>` で pipeline の DO に報告する。DO は run の記録に 1 回だけ書く（ゲートの段の鍵 `gatePhaseAt` の後・目録の upload の後・summary の後は断る、違う値の上書きも断る）。埋め込みを Container で計算する theme build の run（`gate` があり ingest でも replay でもない）だけ、`x64-vnni` でなければ wrapper は版を upload せず理由を出し、DO も記録の値で版を `skipped`（`int8_kernel_not_vnni`・`_unknown`・`_unrecorded`）にする。版の目録には記録の値を `int8_kernel` として書く（ingest・replay も記録として）。Publisher では `shadow-build` が目録の `int8_kernel` が `x64-vnni` でない theme build の版を、列にも GitHub にも書く前に断る（#947 より前の目録も `int8_kernel_unrecorded`）。DO の目録の確かめ（`checkVersionManifest`: prepare_commit・ロールバック先・修復）は publish・rebuild の版で、prod は `x64-vnni` だけ（欄の無い古い目録も断る）、影は欄の無い古い目録を読める（記録された `x64-vnni` 以外は断る）。ingest・rollback は形だけ見る / b. 全部の run（ingest・replay も）で `x64-vnni` 以外を止める / c. Container の summary（`gate_verdict` の横）に kernel を載せ、DO はそれを使う / d. 記録だけして断らない | ★ a | 埋め込みを計算するのは theme build の CLI だけで、ingest と replay は GitHub のバイトをゲートにかけるだけ（ゲートのコードは埋め込みを使わない。`release/gate` に埋め込みの呼び出しは無い）。b は計算方式と関係のない取り込みの影と A1 の再生を止める。c の summary はゲートの後に送られ、T の木のコマンド（G8 など、Container の中で image 以外のコードはこれだけ）が先に送れる。a の報告はその前（子のプロセスを作る前）で、DO はゲートの段に入った後の報告を断るので、T のコードは欠けた値を足すことも、記録された値を変えることもできない。d は ★D（ずれる側で公開しない）に反する。`unknown`（cpuinfo が無い・AVX2 が無い・x64 でない）も断る側。今の Container が本当に `x64-vnni` かは deploy の後の最初の run の `run.int8Kernel` で確かめる（#864 の差 0 からの見込みだけ）。公開の基準・公開データ・スイッチは変えない |
| D-57-29 | 最初の prod の cursor の置き方（#1013、D-57-20 の prod 版） | ★ a. cursor の無い prod では、`cursor_from: null` の証を持つ版の flip（D-57-23 の鮮度の証も持つ）だけが置く。指し先も cursor も無い prod の `done(unchanged)` は 409 `unchanged_without_pointer`。指し先があって cursor が無いときだけ `done_internal` の `cursor_from: null` で置ける / b. 影と同じ（`done_internal(unchanged)` の `cursor_from: null` でも空の prod に置ける） / c. 運用者の op で手で置く | ★ a | 空の prod に `unchanged` は意味が無い（比べる指し先の版が無い）ので、最初の cursor は必ずゲートと鮮度の証を通った版の flip から来る。b は鮮度を確かめない `unchanged` が任意の T を最初の cursor にできる（Worker の仕事に限られても、古い T を拾う余地が残る）。c は手の op を増やし、手の値は証にならない。a で止まる場合は無い: 空の prod の仕事は作って flip し、handback の flip だけが先にあった場合も `done_internal` で置ける。公開の基準に触れない 。#1018 で追加: `done_internal(unchanged, null)` で置くときは (1) 鮮度の証（D-57-23）、(2) 指し先の版が `flipped`、を求める。どちらの拒みも前への道がある（`done(retry)` → 次の claim、または版を作って flip）。cursor の行き先が決まらない flip（台帳の行が無い・親 [0] が T でない）も `prod_cursor_not_advanced` を 1 flip に 1 つ出す |
| D-57-30 | Pages Function が Publisher の指し先を読む道と、段階 4 で配るのを速く止める形（#1012、PR8f-1） | 読む道: ★ a. 本番 Worker の名前つき entrypoint `PublisherPointer` への service binding（Function の binding は 1 つ、できるのは `GET /pointer?channel=` の読みだけ、URL もトークンも無い） / b. Function から Publisher DO への Durable Object の binding（`script_name`）で DO を直接読む / c. 本番 Worker に公開の URL の route を足し、Pages にトークンを置く。止める形: ★ x. 指し先で止める（段階 4 で DO に channel ごとの「配らない」の印と運用者の op を足し、読み口がそれを専用の答えで返したら Function は `next()`。isolate の 10 s の持ちの後に止まる） / y. Function が毎回（または 10 s ごとに）KV のフラグを読む / z. Pages の環境変数 `PP_THEME_FUNCTION`（配備のやり直しが要り約 6 分） | ★ a・★ x | b は DO の `fetch` がすべての op（書き込み・内部の op を含む）を受けるので、Function にすべての権限を渡す。c はインターネットから読め、Pages に秘密が要る（秘密はオーナーの手）。a は binding 1 つで読む 1 つのことしかできず、名前つき entrypoint はインターネットから届かない。止める形の x は今の 10 s の指し先の持ちをそのまま使い、新しい binding も 1 回ごとの読みも足さない（y は binding を 1 つ増やし、KV の伝わりは最大 60 秒程度）。z は戻すのに遅すぎる（#1011 §4）。x の実装は段階 4（この PR では「配らない」の答えを作らない。今は指し先なしも読めないも P に 503）。公開の基準・本番の公開の経路に触れない |
| D-57-31 | Container の判定を T のコードから守る形（#1011 の 4、§19） | ★ a. ゲートのコードを image に固定し T をデータとして扱う（コマンドは image のコードの写しの上で T の `data/`・`schemas/` だけを読む。閉包は image のコードが T を読むだけで作り、違えば判定しない）。外のデータを読む生成の run（A）とは別に新しく起動した verify の run（V）が固定の形でゲートをかけ、prod は V の版だけを受ける / b. 固定の形だけ（V なし） / c. 別の uid・VM の中の名前空間 / d. GitHub の runner でゲートを回し直す | ★ a | c は docs で守りにならない（`durable_object` のポリシーではどの user も root の capabilities）うえ、T のコードは G5〜G8 の結果を正当に決めるので通り道を分けても判定は T のコードのまま。d は公開の前に 2〜3.5 分足し GitHub に頼る。b は外のデータを読む CLI と判定・版の書き手が同じ VM に残る（GitHub は generate と promote が別の job）。a は spike（run 52081721260）で今と同じ判定・同じバイト、T のコードは動かない。5 分への影響はほぼ無い（V は T を先に取り、ゲートを A から移す）。公開の基準に触れない |
| D-57-32 | 集計 3 つの独立の確かめ（D-57-21 を開く条件、#1011 の 5、§19） | ★ a. D-57-31 の V が作った集計を確かめ済みとする（Worker が V の印・候補の object が A の目録と同じ・T が develop 上で新しいことを照らした版だけ。`aggregates_unverified` を空にする）。V でない Container の版は今のまま 409 / b. Worker で集計 3 つを作り直す / c. GitHub の runner の `measureCommit` / d. 公開の後に確かめて違えば巻き戻す | ★ a | V は外のデータを読まず image のコードだけが動く VM で、内容で名指した入力から作るので、D-57-21 の「Container だけが言う集計」（外のデータを読んだ A の言葉）に当たらない。b は `lineage-quality-v1.json` が 57 MB を読み 128 MB の isolate に今のコードでは収まる保証が無く、書き直しが要る。本番 Worker は develop から配備されるので image より強い信頼でもない。c は 2〜3.5 分を足す。d は D-57-21 に反する。image のコードの誤りは a・b・c のどれでも同じ誤りになる（違う実装でないと見つからない）ことは残る |
| D-57-33 | 影の版を見る preview の配り方（#1025、PR8f-2） | ★ a. 同じ Pages project の preview（枝 `cf-shadow`）に、repo の外で作った束と Pages の設定（binding は `env.preview` だけ）を手動の workflow で配り、前後で本番の設定の指紋と本番の URL の応答を比べる / b. 別の Pages project を作ってそこに配る / c. Pages の API で preview の設定（`deployment_configs.preview`）を直接書き換え、設定ファイルなしで配る | ★ a | a は D-57-10 の形（本番と同じ project・同じ Function・同じヘッダー）で、新しいトークン・project・アカウントの操作が要らない。preview の設定は全 preview で共通だが、ほかの preview を作る workflow は無く、Function の無い preview では binding は何もしない。b は本番の設定から完全に離れるが、project の作成（アカウントの操作）が要り、本番と同じ project で試すという D-57-10 から外れる。c は設定ファイルの配備と同じく preview の設定を変えるうえ、API の PATCH を直接書くので間違えると本番の欄に触れ得る（a では wrangler が枝で preview を選び、本番の欄は送らない）。どれも公開の基準・本番の公開の経路に触れない |
| D-57-34 | prefetch の V が別の slot の A の結果を知る道（#1044 の後半、§19.7.3） | ★ a. A の slot の DO に DO から DO へ聞く（生き死にだけ）＋版の中身は R2 の A の DO が書いた目録だけ（前半の解き方のまま） / b. R2 の A の run の目録だけを待つ / c. A の DO が終わりに V の DO へ知らせる（push） | ★ a | b は A が要約なしで終わった（止められた・落ちた・断られた・来なかった）ことを R2 から知れず、期限（最大 95 分）まで V が待ち続ける。c は A の start の本文か記録に V を名指す欄が要り、A の形（今は何も知らない）を変える。知らせが失われたときのために結局 a か b の問い合わせも要る。a は同じ Worker の DO namespace の中の RPC で Container から届かず、答えは数と印だけ。答えを版を受ける理由にしない（R2 と前半の確かめが決める）ので、DO の答えが間違っても版にはならない |
| D-57-35 | prefetch の V の待ちの上限と ceiling（#1044 の後半、§19.7.3） | ★ a. 待ちの期限 = A の start + A の run の上限 90 分 + 5 分（V の start から 104 分まで）。V の ceiling は待ちの間 149 分、A の版が解けた時から 45 分に縮む / b. V の ceiling を今の 90 分のまま、待ちの期限を「V の start + 90 分 − ゲートの分」にする / c. 上限なし（A の終わりまで待つ） | ★ a | b は A と V が同時に起動すると A の 90 分より前に V があきらめ、A が長い run のとき V が版を見ない（Issue の上限「A の lane の上限 + 5 分」に合わない）。c は A の DO が答えないと V が永遠に課金される。a は最悪でも 1 件約 $0.19（standard-3）で、ほかの形の ceiling・alarm は変えない |
| D-57-36 | 組にした A と V のどちらが判定するか（#1052、§19.7.4） | ★ a. 判定は V だけ。組にした A（`gate.mode: "candidate"`）はゲートをかけず、テーマのファイルを「関門を通っていない候補」として残す（DO が `candidates/shadow/` に `paperpilot-candidate-v1` の目録を書く）。V はその候補を固定の形でゲートにかけ、V の判定と版だけが残る / b. A は自分のゲートの前に候補を出し、A と V が同時にゲートをかけ、版は両方の合格を要る / c. 今のまま（A がゲートをかけて版を書き、V が A の版をかけ直す） | ★ a | b の A の判定は外のデータを読んだ VM の言葉で、D-57-31 で信じない側なので守りを足さない。それでいて「両方の合格」を Publisher か DO に足すことになり、公開の基準と PR-e の受け方を変える。待ちは a とほぼ同じ（遅い方のゲート）で、A の課金だけ伸びる。c は A の要約から V の判定まで 55〜90 s を足す（#1051 のレビュー）。a は依頼から V の判定までを A だけの形とほぼ同じにし（足すのは受け渡しの 5〜15 s の見込み、未実測）、どの関門で落ちたかは V の判定（`first_failed`・failures）と、A が候補を残せなかった理由（`verify_wait.source_reason`）で見える。候補は鍵の置き場所（`releases/`・`objects/` の外）と目録の形の両方で、今のどの読み手にも版として読めない（develop の読み手のままテストで固定）。公開の基準・ゲートの中身・Publisher の受け方に触れない |
| D-57-37 | PR-e の選び方の 4 点（#1054、§19.6 の PR-e） | ★ a. (1) prod に出せる A は依頼の quick の run だけ（background の A と V の組は影だけ、`verify_lane_not_quick`）。(2) V の集計が A と違う（`aggregates_match: false`）は断って知らせる（`verify_aggregates_mismatch`）。#1044 の形で `null` は「比べていない」で断る、候補の形で `null` 以外は断る。(3) 遅い V′: A の start（と依頼の受け付け）から 30 分（D-57-3）を、V の判定の時刻（V の目録の `created_at`）と DO の登録の時刻の両方で数え、越えたら断る（同じ候補に後から V′ を回しても出せない）。(4) cursor の無い prod のロールバックが `unchanged` で終わるとき、新しさの証は求めず cursor も置かず、`prod_cursor_not_advanced` で知らせて記録を閉じる（#1011 のコメントの b） / b. background の A も出す・`false` は知らせるだけで V の集計で出す・30 分は登録の時刻だけ・ロールバックで最初の cursor を置く | ★ a | どれも断る側に倒す。background は依頼が無く D-57-3 の 30 分の数え始めが無い。`false` は A と V の一方の集計が違う形で作られた印で、どちらが正しいか DO は決められない。判定の時刻も数えないと、30 分の内に登録を始めた遅い V′ が通る。最初の prod の cursor は確かめた新しい flip だけが置く（D-57-29）。どれも後から a→b に戻せる（定数 1 つか条件 1 つ） |
| D-57-38 | prod のロールバックの Vr を PR-e の規則に入れるか（#1054、D-57-25 の (2)） | ★ a. 入れない（#1054 の前と同じ: ロールバックの item は印が無く、規則は item で判定）。prod のロールバックはそもそも始まらない（`STAGE3_CHANNELS`・`rollback-run` の入力・commit の client が prod を断る、テストで固定）。Vr を規則の下に置くのは prod のロールバックの仕事を作る後の PR で、prod を開く前に要る / b. 今 Vr を規則に入れる（Vr には verify の形が無いので、prod の Vr はいつも 409） | ★ a | b は今の prod の世界を模したロールバックのテスト（#802・#876・#877・#886）15 件を、影では意味が変わる形（影の悪い版は develop に入らない）に書き直すことになり、1 つの PR で見られる大きさを越える。a で動く道は増えない（prod は閉じたまま）。prod を開く条件の一覧（§19.6）に「prod のロールバックの仕事と Vr の規則」を残す  #1067: 規則は D-57-40 で入れた（§19.7.8） |
| D-57-39 | develop が動くと prod の公開が失敗する（`not_fast_forward`）ことへの手当て（#1065、§19.7.7） | a. 今のまま（失敗 + `job_failed`） / b. 新しい先端 T′ で V をもう一度（1 回、30 分の内） / ★ c. `T..T′` がゲートの入力（`data/published/**`・`data/config/**`・`schemas/**`・ずれの集合）と公開のテーマのファイルに触れないときだけ X を T′ の上に作り直す（仕事の compare の証を DO が登録・flip・修復で確かめ直す）。そのうえで b を 1 回 / d. prod の lease の間 mergeq がマージを待つ / e. 同じ V で速くやり直す | ★ c（＋ b を 1 回） | 2026-12-28 に履歴から数えた: 7 日で develop は 120 回動き（1 日 17 回、ほぼ全部オーナーのマージ）、10 分の窓に動く割合は 11.6%（30 日で 6.0%）。c はゲートの読まない差だけを受けるので安全は同じで、待ちも Container も足さずに 7.6% / 4.0% に下げる。b を足すとデータだけの動きの後も拾える（≈ 0.3%）。b だけはコードのマージの後に image の配備を待ち 30 分に収まらないことが多い。d はマージを待たせ、mergeq の外のマージを守らない。e は T が決まっているので意味が無い。作るのは prod を開ける前の別の PR。公開の基準に触れない |
| D-57-40 | prod のロールバックの Vr を何で認めるか（#1067、D-57-38 の続き。§19.7.8） | ★ a. **公開済みの prod の版 Vp のバイトそのもの**: Vr の配るファイルは Vp の配るファイルとちょうど同じ（DO が Vp の行に固定した `files_sha256`。仕事は Vp の目録を prod の bucket から読み直してその値に一致することを確かめ、使う object を sha256 と git blob ID で確かめ直す。DO は `prepare_commit` で Vr の目録をその値と比べる）。集計 3 つも Vp のもの（Vp を公開したときに確かめ済み、D-57-21・D-57-32）。T と Vp の違いが戻すテーマと集計の外にある（後の別テーマの公開・bot の commit）なら `stuck`（何も書かない、知らせる） / b. 戻すテーマだけ Vp のバイトにし、集計は T のまま / c. 戻すテーマだけ戻し、集計は Container で作り直して V の規則で確かめる / d. 戻すテーマだけ戻し、集計は Worker で作り直す | ★ a | ロールバックは新しいデータを作らないので、ゲートに掛けるものが無い。a の Vr は「prod が前に配っていたバイト」そのもので、証は DO が書いた記録（固定した sha256）だけ、Container の言葉は要らない。b は集計がテーマと食い違う（`themes-manifest`・`_quality`・`lineage-quality-v1` が悪い版のまま）。c は prod の Container の道（閉じたまま）と数分を要し、急ぎのロールバックを Container に頼る。d は `lineage-quality-v1.json`（57 MB）が isolate に収まる保証が無い（D-57-32 の b）。a で戻せない場合（後に別テーマが公開された）は止まって知らせ、オーナーの道は新しい公開か Pages のロールバック（§19.7.8）。**オーナーの選び**: 「後の別テーマの公開を残したまま 1 テーマだけ戻す」は a では出来ない（集計を作り直す c か d が要る）。一番安全で元に戻せる a を採り、要るなら後の PR で c を足す（#1070）。**悪い版の名指し（#1069 のレビュー M2）**: prod では、Vp の後に 2 つ以上の版があるのに `bad_version_ids` が無い `rollback` を 409 `bad_version_ids_required` で断る（「後の版は全部悪い」と推測しない）。名指しから外した版のテーマは巻き戻さず `stuck` |
| D-57-41 | 最初の本番の公開で、だれが配るか（§19.8） | ★ a. 書くのは Cloudflare、配るのは今の `pages.yml` / b. 最初から R2 と Function で配る（#1011 §4 の順） | **★ a を採用**（2026-12-28） | a。読者への道と戻し方が今のまま変わらず、要る部品が最も少ない。速さは b の段まで得られない。2027-01-01 から、条件に合う公開は全テストを後に回す（D-57-60） |
| D-57-42 | #1070 の形と時期（§19.8） | ★ a. 案 A を段階 5 の前に作る / b. 今作る / c. 作らず人の PR だけ | **★ a を採用**（2026-12-28） | a |
| D-57-43 | prod の rebuild の Container の形（§19.8） | ★ a. ingest の形＋ingest 用の証 / b. verify の形を広げて兼ねる | **★ a を採用**（2026-12-28） | a |
| D-57-44 | 自動の公開を起こす所（§19.8） | ★ a. Workflows / b. 別の DO の alarm / c. Queues | **★ a を採用**（2026-12-28） | a |
| D-57-45 | prod の channel をどう開けるか（#1082、§19.8.11） | ★ a. 公開の仕事だけの一覧 `PROD_PUBLISH_CHANNELS` を足し、DO ではその仕事の 3 つの op だけがそれを見る / b. `STAGE3_CHANNELS` に prod を足す | **★ a**（オーナーの承認で merge する） | b は 1 語で済むが、同じ定数が prod のロールバック・全体の `claim`・取り込み・rebuild・指し先の読みも開く。ロールバックを始めると `*` の hold が立ち、進める仕事の入口が無い。a は開く範囲がコードで読め、閉じるのは PR の revert だけ |
| D-57-46 | この段で本番をどう戻すか（#1082、§19.8.6・§19.8.11） | ★ a. git が先: develop で revert か取り下げの PR、いつもの `pages.yml` で出し直す。`pages-rollback.yml` は本番で未確認の予備 / b. 練習 B で `pages-rollback.yml` を確かめてから、それに頼る | **a**（オーナーの決定、2026-12-28） | 運用が git なので、develop と本番がずれない。b の戻しは次の自動の公開で消える（#1079）。a の代償は時間で、CI と `pages.yml` を足して 20〜30 分の見込み |
| D-57-47 | 新しいテーマの依頼の行き先を何で切り替えるか（#1108、§19.9.2） | ★ a. KV の 1 つの鍵 `theme_route`（`github`・`canary`・`cloudflare`）＋ DO の遮断器 / b. Worker の var（配備で変える） / c. DO の値だけ | ★ a（案） | 既定・無い・読めない・知らない値は `github`。a は今の `accepting` と同じ道具で配備なしに変えられる。KV は反映に 60 秒以上かかりうるので、すぐ止める分は DO が受け持つ。行き先は受付で 1 回だけ決め、途中で見るのは遮断器だけ。b は配備の失敗で古い値が残る。c は DO が読めないと運用者が戻せない |
| D-57-48 | A・V の起動から片付けまでを何が進めるか（#1108、§19.9.3。D-57-44 の具体化） | ★ a. 本番 Worker の Workflows ＋ 5 分ごとの Cron の見回り / b. 別の DO の alarm / c. Cron だけ | ★ a（案） | a は段ごとの結果が残り、待ちに CPU を使わない。見回りは Workflow 自体が死んだときの受け皿。b は段取り・やり直し・時間切れを全部自分で書く。c は刻みが 5 分なら待ちが積み重なり、1 分でも二重起動の守りを別に書く |
| D-57-49 | 1 件の依頼を 2 つの経路から公開しない守り（#1108、§19.9.4） | ★ a. **develop の先端だけが決める**。GitHub の run に入力 `new_only` を足し、先端にそのテーマがあれば何も書かずに終わる。Cloudflare は今ある確かめ（先端に無い・fast-forward だけ） / b. Publisher に「もう公開させない」印（柵）の op を足す / c. 時間切れだけで GitHub へ渡す / d. 失敗したら渡さず、訪問者にやり直してもらう | ★ a（案。レビューの後に b から変えた） | a は新しい op も状態も要らず、台帳や Publisher の記録が間違っていても二重にならない。b は GitHub の側の穴（X を取り出した後の run が作り直して公開する）をふさげず、断る条件も 4 通りの状態で間違えやすい。c は a の守りが無いと二重になる。d は「途中の失敗で依頼を失わない」（#1108）に反する |
| D-57-50 | 同時の依頼と、途中で develop が動いたとき（#1108、§19.9.5。D-57-39 の時期の見直し） | ★ a. Cloudflare は同時に 1 件、2 件目と `not_fast_forward` は GitHub へ / b. 列で待たせる / c. D-57-39 の c と b を先に作る | ★ a（案） | a は新しい証の規則が要らず、待ちも増えない。c は GitHub への道ができれば必須ではなく速さの改善になる。作る線は §19.9.5 |
| D-57-51 | 無人で Container を動かすときの入口と止め方（#1108、§19.9.6） | ★ a. 決まった形の組だけを起こす内部の entrypoint（service binding）。`PIPELINE_ENABLED` は運用者の入口の専用のまま、普段は消しておく / b. `PIPELINE_ENABLED` を常に入れ、token で HTTP を呼ぶ / c. 依頼ごとに secret を入れて消す | ★ a（案） | b は任意の引数を受ける公開の URL が開いたままになり、自動の配備（この secret が消えるのを待つ）も止まる。c は Worker に secret を書く権限が要り、書くたびに配備になる |
| D-57-52 | 費用と件数の上限（#1108、§19.9.6） | ★ a. 1 日 10 件・1 か月 100 件・同時 1 件・1 回 14 分（#1150 までは 20 分）。超えた分は断らず GitHub へ / b. 今の依頼の上限（1 日 40 件）だけ / c. Cloudflare の支出の上限に任せる | ★ a（案。額はオーナーが変えられる） | 公式の支出の上限は Workers と Durable Objects だけで、Containers は対象に無い。a なら最悪でも月 約 $15、普通の長さなら約 $3（#1150 で V を大きくし、上限を 14 分にした後の最悪は約 $14.5、19.7.10）。**2027-01-02 のオーナーの判断（#1184）で、1 か月の上限を 10 件に下げた**（含まれる利用を引く前の最悪は月 約 $1.5） |
| D-57-53 | image が develop より古いとき（#1108、§19.9.7） | ★ a. A の前に比べて、違えば GitHub へ。`PAPERPILOT_PIPELINE_AUTO_DEPLOY` を `on` / b. 新しい image を待つ / c. 手で配備 | ★ a（案） | 直近 7 日の develop の動き 119 回のうち 71 回がずれの集合に触れた。c ではほとんどの時間が `code_drift` になる。b は訪問者を配備の分だけ待たせる |
| D-57-54 | V が流さないテスト（#1094）を無人の公開でどう扱うか（#1108、§19.9.8） | ★ a. 1 件ごとには待たない。**条件つき**: `canary` の最初の 2 件は、公開する版で全部のテストを通してから出し、develop に入ったのにサイトに出ないことが 1 回でも起きたら `github` に戻し、b か §19.9.11 の「途中の改善」ができるまで再開しない / b. 毎回、使い捨てのブランチで `tests.yml` を流してから公開 / c. G8 を広げる | ★ a（案、条件つき） | **a は 2026-12-29 と同じ失敗を防げず、この点は今の GitHub の経路より弱い**（§19.9.8 に比べた表）。それでも b を常設しないのは、公開を始めるまでが 5 分から 11 分に延び【実測】、develop が動いて断られる窓も倍になり、Worker にブランチを書く権限が要るため。c は 1 ファイルで約 105 秒かかるものがある |
| D-57-55 | develop に入った後で `pages.yml` が落ちたとき（#1108、§19.9.8） | ★ a. 1 回だけ流し直し、だめなら遮断器を開き、すぐ `alert.yml` で人に知らせる。直すのは人で、時間の上限は無い / b. App が自動で revert する / c. GitHub の経路でもう一度作る | ★ a（案） | b は Publisher に削除を許すことになる（D-57-15・16 に反する）。c は同じ develop で同じ所で落ち、二重の公開にもなる |
| D-57-56 | 訪問者に見せる状態（#1108、§19.9.9） | ★ a. 今の画面と状態の API の形のまま、台帳から答える。経路の名前は出さない / b. 経路ごとに別の画面 | ★ a（案） | 訪問者がすることはどちらの経路でも同じ |
| D-57-57 | 取り下げたテーマの再依頼（#1091、§19.9.10） | ★ a. 止める一覧（slug の sha256）を develop に置き、受付（Worker に同梱）・A の前・両方の経路の公開の直前（先端）で見る / b. KV だけ / c. 今のまま手順書で避ける | ★ a（案） | b は GitHub の公開の側が読めない。c は運用者がいる前提なので無人では効かない。sha256 にするのは、個人名などのテーマ名を公開の一覧に書かないため（推測した名前の照合はできる） |
| D-57-58 | R2 から配る仕組みをこの段に入れるか（#1108、§19.9.11） | ★ a. 入れない。経路を変えてから別の段で / b. 一緒に入れる | ★ a（案） | b は取り込み・rebuild・ロールバックの入口（§19.8.7 の 1）が先に要り、経路と配り方を同時に変えると原因を分けられない。a の間は今より速くならない |
| D-57-59 | だれが公開を起こせるか（#1108、§19.9.12） | ★ a. 運用者の route と、本番 Worker の中の Workflow だけ。新しい token も公開の URL も作らない / b. Workflow が token で自分の route を呼ぶ / c. 公開専用の Worker を分ける | ★ a（案） | b は秘密の使い道が増えるだけ。c は App の鍵の置き場所が 2 つになる |
| D-57-60 | App の commit を全テストの前に出すか（#1148、§19.9.11 の「途中の改善」） | ★ a. 最後に記録された公開から後が App のテーマのデータだけと git と GitHub の記録で証明できるときだけ / b. V の証を `pages.yml` に渡す / c. 今のまま | ★ a（2027-01-01） | GitHub の経路でオーナーが承認済みの順（D1・D2）を、同じ強さの検査で Cloudflare の経路にも当てる。b は Worker から GitHub への新しい受け渡しと信頼の境目が増える |

---

## 14. 段階 2 の測定待ち（Workers Paid の後）のもの

| 項目 | 本書のどこに効くか | 今の見込み |
|---|---|---|
| Container の起動（約 1.5 GB の image）と R2 からの T の復元の時間 | lease の期限（§4.2）、§5.4 の窓 w、段階 4 の 5 分 | 起動 10〜40 s、復元は未測 |
| Container でのゲート（§6）の時間 | 窓 w、5 分の予算（design 56 §3.2 のゲート 30〜60 s） | 手元の Mac で data-only 表 約 23 s、runner で約 2 倍（design 54 §4.3） |
| Git Data API の commit の時間と tree の `content` の大きさの上限 | §5.3、公開の時間 | 3〜10 s、上限は未確認 |
| image の build と配備の時間（コードのマージから） | §5.5 の待ち（D-57-4） | 10〜30 分 |
| R2 の書き込み・読み込みの時間、Function の指し先の取得 | 公開の時間、§3.5 | 数十 ms〜数百 ms |
| Pages Functions から別の Worker の DO を呼ぶ構成の確認 | §3.5 | 公式の機能（要確認） |

---

## 15. 確かめていないこと

- Git Data API の tree の `content` に入れられる大きさの上限（大きいテーマの `lineage.json` は blob を先に作る）。
- R2 の `put` の `sha256` の検査の動き（§3.2）。
- `pages.yml`（呼び出し側）の concurrency と、呼ばれる `pages-release.yml` の concurrency を重ねたときの GitHub の動き（呼び出し側の待ちの取り消しが、呼ばれる側の列に入る前に効くか）。PR3a（#788）では試験の workflow を作らず、group 名が重ならないことだけをテストで固定した（呼び出し側と呼ばれる側が同じ group 名を使うと互いを待って詰まるので、それを避ける）。段階 4 の始めの実測（§9.3）で列の長さとともに確かめる。
- push の `paths-ignore` を足しても、PR の必須のチェック `tests / test` が欠けないこと（push と PR は別の起動なので欠けない見込み）。
- §2.4 の 1 で、重なった run の後の promote が「blocked で公開」になるか「監査で promote が止まる」か（PR2 の再現テストで確かめる）。→ **PR2（#785）で確かめた**: promote そのものは止めず、B の行は `timestamp_not_future` が落ちた **blocked のまま公開される**（`promoteAsOfRace.test.ts`。validate の表は空の hook で流したので、表の中のデータのテストが拾うかは別）。PR2 の規則の後は起きない。
- ~~集計 3 つを作り直したバイトが GitHub の書き手の作ったバイトと一致する割合~~ → PR3b（#789）で測った（§3.4.1）: PR2 の前の 136 件で manifest と品質表は 130 件（bot の 106 件はすべて）一致、`_quality.json` は時刻を伏せて 135 件。**PR2 の後の data の commit はまだ 0 件**なので、3 ファイルそろっての一致は、PR2 の後の commit が出てから同じスクリプトで数える（PR8 の受け入れの前）。
- ロールバックの workflow が、`paperpilot-pages-production` の group で待っている `pages-release`（再利用の workflow なので呼び出し側の run）を API で見分けて取り消せるか、theme-on-demand の run を除けるか（§9.3。PR3 で確かめる）。
- Workers Builds の「Enable Preview Builds」が off のままか（ダッシュボードだけ、オーナーの確認。§5.6）。
- ~~今の静的な JSON の応答が持つヘッダーの一覧（PR7 で測る）~~ → 測った（§12 の PR7 の (3)、`apps/api/test/pages-function/fixtures/prod-static-headers.json`）。

---

## 16. 1 回目の Opus のレビュー（FAIL）への対応

| 指摘 | 直したところ |
|---|---|
| 事実: `_quality.json` の `generated_at` が壁時計で、作り直しが同じバイトにならない | §2.1、§3.4（`--now <as_of>`、GitHub の promote と Publisher の両方、PR2）、§0 の 4、§15 |
| 事実: theme-on-demand・collect-weekly・conference-on-demand に concurrency が無い | §2.2、§9.2 の (iii)、§9.3 |
| 事実: data-only 表に web build と `validate bundle` がある、publish guard の基点は known-good、削除を拒む | §6.1 の対応表、§6.2、§5.2、§3.3 の `removed` |
| 事実: theme-feeds は週 1 回（月曜）。k にコードのマージが抜けている | §2.2、§5.4（git log で測った k）、§5.5 |
| 事実: image は develop の push で作られていない | §2.3、§5.5（`code_sha` は T の祖先、develop への push の build・配備を段階 4 の前に） |
| 事実: regen の CAS の衝突は今も起きる | §2.4 の 2 |
| 事実: design 56 §2.4 の `as_of` の記述は正しかった | §2.1 |
| 事実: slug の規則の違いは 3 か所より多い | §2.4 の 4 |
| B1 決定性 | §3.4、PR2・PR3、I2 のテスト |
| B2 ロールバックと自動修復 | §4.3、§7、§10、§11 の新しい行、D-57-12 |
| B3 `max(generated_at)` を外す | §0 の 3、§3.3、§3.4、G7、§10、D-57-2 |
| B4 PUB-70 との対応、削除の規則 | §6.1、§6.2、D-57-15（今の規則のまま。オーナーの判断は要らない） |
| B5 I9 の数 | §9.2・§9.3、D-57-5 |
| 提案: regen の包むパス | D-57-13 |
| 提案: theme-feeds の manifest | §2.4 の 3、D-57-14 |
| 提案: ずれの集合・`code_sha` の祖先・image の配備 | §5.5、D-57-4、PR5・PR8 |
| 提案: 効く変更は `data/published/**`・`data/config/**`、「必ず終わる」の言い直し、k を測る | §5.4 |
| 提案: `admit` は既存の最初のジョブの step（#602） | §9.2 の (i) |
| 提案: e2e・data-audit の runner | §9.3 |
| 提案: regen・feeds・collect の取り込みも影で | §0 の 6、§5.6、PR8 |
| 提案: PR7 は PR8 まで本番で Function に通さない | §5.6、PR7 |
| 提案: App の権限・token・鍵・R2・ローテーション、段階 3 でも develop に push できる | §5.7、PR6 |
| 提案: 段階 5 の戻しの commit を監査つきの 1 ファイルの例外に | §0 の 7、§8、台帳の `kind` |
| 提案: I5 の外しと regen-pending・監査の fixture | §10、G4、§11 の I5 |
| 提案: `failed` の後に公開された依頼の状態 | §4.4 |
| 提案: PR2 の監査済みの行のテスト | PR2 |
| 提案: Preview Builds が off かの確認 | §5.6、PR8、§15（オーナーの確認） |

## 17. 2 回目の Opus のレビュー（FAIL、head `ceb96ccb`）への対応

| 指摘 | 直したところ |
|---|---|
| **N1（止める）**: §5.1 で目録を ref の更新の後に書き、修復は目録を求めないので、目録の無い版に指し先が移りうる（全体の 404） | 両方を直した: §5.1 の 9 で目録を ref の更新の前に書く（X の SHA は commit object を作った時点で決まる）、§5.3 の 4。§4.3 の修復の条件 4（`manifest_key` の目録が R2 にあり検証を通る、外れたら `superseded`＋rebuild）。§3.3、§10、§11 の (5)(6)、§12 の PR4 |
| 提案 1: 条件 3 はチャネルの ref | §4.3 の条件 3（段階 3 は `cf/shadow`、段階 4・5 は develop）、§11 の (8) |
| 提案 2: 修復は列の lease の外の DO の操作で、`(version_id, epoch)` の比較で守る。D-57-7 の時間 | §4.3、§4.1・§4.2（列の仕事から `repair` を外した）、§3.3 の `kind`、§5.1 の見出し、§11 の (7)、D-57-7 |
| 提案 3: GitHub の promote は再試行のたびに `tip_as_of` を読み直す（`promote.ts` は 1 回だけ） | §2.1、§3.4、§11 の I2（3 つの run の再現）、PR2、D-57-2 |
| 提案 4: ロールバックの取り消しは呼び出し側の run 全体。theme-on-demand は除く | §9.3、PR3、§15 |
| 提案 5: 「最悪 8 分・15 分を保証」→ 実測の典型・p95 | §0 の 8、§9.3（`pages.yml` 40 本: 中央値 5.7 分・p95 7.0 分）、D-57-5。保証は `admit` の早い抜けだけ |
| 提案 6: ジョブの `queue: max` は公式に文書がある | §15 から外し、§9.2 の (iii) に出典 |
| 提案 7: revert するのは悪い版そのものが変えたパス | §7 の 2、§4.3、D-57-12 |
| 提案 8: 時計のずれの拒否は publish だけ、未来の `tip_as_of` は I6 の知らせ | §3.4、§10、§11 の I2、D-57-2 |
| 提案 9: `regen-themes.yml` 374 行目の `computeThemeQualityCli` に `--now` が無い | §2.1、§3.4、PR2 |

---

## 18. PR4（#793）の反例レビュー（FAIL、head `0b548f15`）への対応

| 指摘 | 直したところ |
|---|---|
| **L1（止める）**: ロールバックの記録が「進行中」のまま残りうる（2 の仕事が `unchanged` で終わる、コードのずれの 30 分超で失敗する） | §7 の 4。`done(unchanged)` は記録を完了にして hold を外す（指し先が Vp でなければ 409）。`defer` の 30 分超は stuck＋知らせ。仕事が開いていない記録は alarm で stuck。運用者の `mark_rollback_stuck`。模擬のテスト（CX1 人が先に revert、CX2 コードのずれ 30 分超） |
| 提案: 書き込みを原子的に、失敗したらメモリを読み直す（CX4） | §12 の PR4 の (9) |
| 提案: 入力の上限（`request_id`・理由・payload） | 同上 |
| 提案: 保持の期限（版・台帳・依頼・時間・requeue・ロールバック） | 同上 |
| 提案: `prepare_commit` を早く拒む、ref が目録より先の知らせ、悪い版をロールバックの行き先にしない | 同上 |
| 提案: フラグを外しても alarm は止まらない | §12 の PR4 の (10) |
| 再レビュー（PASS）の提案（#782 のコメント）: hold の外しの確認、`force`、await の後の再確認、同期の読み直し、alarm、保持、入力の型 | §7 の 5、§12 の PR4 の (12)（#795） |

---

## 19. 段階 4 の前: Container の判定と出力の守り、集計の独立の確かめ（#1011 の 4・5、D-57-31・D-57-32）

#1011 の順番の 4（出力の守り）と 5（集計を Container の外で確かめる）の試し（spike）と設計。本番・スイッチ・公開データは何も変えていない。基準は develop `f88edb8c`（2026-12-27）。

### 19.1 結論

- **推奨（D-57-31 ★a・D-57-32 ★a）**: (1) **ゲートのコードを image に固定し、T をデータとして扱う**（以下「固定の形」）。ゲートが起こすコマンドは image のコードの写しの上で、T の `data/`・`schemas/` だけを読む。T の木の閉包（§5.5 のずれの集合）は image のコードが T を**読むだけ**で作り、image と 1 バイトでも違えば判定しない（`code_drift`、D-57-4 の待ち）。(2) **確かめるだけの別の run（verify）**: 外のデータを読む生成の run（A）とは別に新しく起動した Container（V）が、A の版の候補（R2 の object、sha256）と codeload の T だけを入力に、固定の形でゲートと集計 3 つを作る。prod の版は V の判定と V の集計からだけ作る。
- **5 分への影響はほぼ無い**: V は A と同時に起動して T の取得・復元を先に済ませ、A の CLI の後にしていたゲート（Container で `ms` 116〜128 s）を A から V に移すだけ。足されるのは候補の受け渡し（数秒の見込み）。
- **採らないもの**: 別の uid・VM の中の名前空間（Cloudflare の docs で守りにならない、§19.3 の 1・2）、Worker での作り直し（集計の 1 つが 57 MB を読み、128 MB の isolate に収まる保証がない。ゲート全体は回せない）、GitHub の runner での確かめ（公開の前に 2〜3.5 分足し、GitHub の待ち・障害が Cloudflare の経路にも効く）。
- **釣り合い**: develop に push できる者は今の GitHub の経路でも公開を全部決められるので、「T のコードから守る」こと自体は develop の書き手に対する新しい守りにはならない（§19.2）。本当に Cloudflare で増える危険は、外のデータを読む CLI と判定・版を書く包みが同じ VM・同じ uid で動くこと。固定の形＋verify は、GitHub の generate（`contents: read`）と promote（`contents: write`）の job の境目を Container にも作る最小の形で、今の本番と同じ強さまでにとどめる。

### 19.2 脅威のモデル: だれが T にコードを入れられるか

| 書き手 | GitHub が今止めるもの | T（develop から辿れる・新しい commit）にコードを入れられるか |
|---|---|---|
| オーナー（とその認証で動くエージェント） | develop の ruleset は削除と force-push の禁止だけ（`rulesets/24866871`、bypass なし）。branch protection は無い（必須のレビュー・必須のチェックなし）。collaborator はオーナー 1 人（admin）、deploy key 0 | **入れられる**（直接 push）。これが全部のコードの出どころで、image もここから作る |
| workflow の `GITHUB_TOKEN`（`contents: write` は theme-on-demand・regen-themes・theme-feeds など 8 つ） | GitHub はパスを絞らない。絞るのは workflow の手順（promote の許可パス）。theme-on-demand の checkout は `persist-credentials: false` | token を持つ手順の中で動くコード（依存を含む）が乗っ取られれば**入れられる**。ただしその者は今でも develop のデータもサイトのコードも書ける |
| GitHub App（Publisher） | コードの許可の一覧（`assertStage3Write`、段階 4 は P だけ）と毎日の検査（P の外の App の commit を知らせる、事後・日次） | P は JSON のデータだけなので、**コードは入れられない**（入れても実行の道に乗らない。§19.6 の CX5） |
| PR の枝・fork | T は develop から辿れること（D-57-17、`tip_not_on_develop`）と鮮度（D-57-23）で断る | 入れられない |
| Cloudflare のアカウントの token（pipeline の配備の token など） | GitHub の environment（develop だけ）に置く | T を通さずに image そのものを替えられる。さらに docs では Container に書き込みの権限のある者は動いている Container に `wrangler containers ssh` で shell を開ける（`durable_object` のポリシーでは鍵が要らない、`ssh.enabled` の既定は true） → T より強い書き手で、本節の守りの外 |

- **今の GitHub の経路も T のコードを動かしている**: theme-on-demand の promote（`contents: write`）は develop の先端のコードでゲート（data-only の表）を回す。つまり「ゲートのコードが同じ所で判定と書き込みをする」は今の本番にもある性質で、Container だけの穴ではない。
- **Container で本当に増える危険**: (i) CLI（image のコード）が外のデータ（S2・OpenAlex・arXiv の答えと HTML）を読み、そのあと同じ VM・同じ uid の包みが判定・集計・版を書く。GitHub では generate と promote が別の job・別の VM。CLI の部分が外のデータで乗っ取られれば、判定も集計も版も偽れる（可能性は低い: JS は memory safe、ネイティブは onnxruntime の数値だけ）。(ii) ゲートの中で動く T のコードは同じ uid なので、#896 の env の落とし（`PAPERPILOT_*` を落とす）を `/proc/<pid>/environ` から迂回でき（spike で再現、§19.4）、run-result の host にも届く（intercept は Container 単位で、プロセスを見分けない）。
- **結論**: 要件は「GitHub と同じ強さ」（T のコードを判定の Container で動かさない＋外のデータを読む run と判定する run を分ける）までなら釣り合う。それより強い守り（VM の中の名前空間、GitHub での二重の確かめ）は今の本番より強く、5 分の目標と釣り合わない。**もっと簡単な形**: オーナーが (i) を無視してよいと判断するなら、固定の形だけ（verify なし）で T のコードの問題は消える（PR は 3 つ減る）。ただしその形では集計は A の中だけで作られ、D-57-21 の「Container の外」を満たさない。

### 19.3 選択肢の比較

| 選択肢 | T のコードから判定を守るか | 集計の独立の確かめも解くか | 5 分への影響 | 費用 | 複雑さ・故障の型 |
|---|---|---|---|---|---|
| 1. 別の uid と権限 | **守らない**。docs: `durable_object` のポリシー（この repo の `wrangler.pipeline.jsonc`）では「user に関係なく、どのプロセスも root と同じ Linux capabilities を持つ。ファイルの権限で止まらず、root に戻れる」（[exec の `user`](https://developers.cloudflare.com/containers/api/durable-object-container/#exec) の Caution、[local dev の「Other Linux users keep root capabilities」](https://developers.cloudflare.com/containers/guides/local-dev/)。`default` のポリシーは非推奨、[scheduling policy](https://developers.cloudflare.com/containers/configuration/scheduling-policy/)）。runner の Docker では別 uid は効く（§19.4 の P0）ので、CI の結果は Cloudflare に当てはまらない。さらに T のコードは G5〜G8 の結果（終了コード・集計のバイト）を正当に決める側なので、通り道を分けても判定は T のコードのまま | 解かない | 0 | 0 | 中。守ったつもりで守れない（最悪の型） |
| 2. PID / user namespace・`unshare` | **未確認、かつ不十分**。docs にあるのは Container 全体の PID namespace（[`containers_pid_namespace`](https://developers.cloudflare.com/workers/configuration/compatibility-flags/#use-an-isolated-pid-namespace-for-containers)、2026-04-01 からの既定。この repo の `compatibility_date` は 2026-04-21）だけで、中で `unshare` できるかの記述は無い。runner の Docker では EPERM（§19.4）で、CI では何も言えない。全プロセスが root の capabilities を持つなら、閉じ込めたプロセスも `setns`・ptrace で戻れうる。T のコードが判定を決める問題（1 と同じ）は残る | 解かない | 0 | 0 | 高。Cloudflare の中身に依存し、黙って変わりうる |
| 3. **固定の形**（T のコードを動かさない） | **守る**（作りで）。T の `data/`・`schemas/` 以外は実行の道に無い。ずれの確かめは T を読むだけ（spike で T のコードは動かない、§19.4 の D1・G4） | A の中で image のコードが作るので「外」ではない（危険 (i) は残る） | ずれの確かめ 0.35 s（runner）、コードの写しは runner で測れない程度。ゲートの時間は同じ（19.4 / 19.9 s 対 19.7 s） | 0 | 低〜中。故障の型: T のコードが image と違うと判定しない → image の配備まで待つ（D-57-4 の 30 分）。だから develop への push での image の配備（#1011 の 8）を先に |
| 4. **別の新しい Container で確かめるだけ**（verify、V） | 3 と組めば**守る**（V で T のコードを動かすなら守らない） | **解く**（外のデータを読まず image のコードだけが動く VM が、内容で名指した入力から作る） | V を A と同時に起動して T を先に取る（Container の実測で取得 17〜20 s・復元 25〜58 s を隠す）。ゲートは A から V に移るので、足されるのは受け渡しの数秒。A の後に V を起こすなら +45〜75 s（取得・復元が隠れない）＋起動（docs は 1〜3 s、実測は配備の後の初回 13〜18 s） | standard-1（4 GiB・8 GB）で V が A と並んで約 10 分生きると 1 件 約 $0.008（memory 2,400 GiB-s × $0.0000025、disk と動いた分の CPU を足す、[pricing](https://developers.cloudflare.com/containers/pricing/)）。月 25 GiB-hours の込みの枠は V だけなら約 37 件分 | 中。新しい run の形（replay と同じ「外の bytes を候補にする」形）、A と V の組、Container の数が倍（`PIPELINE_SLOTS`）。故障: V が落ちても A の候補は R2 に残るので V だけやり直せる |
| 5. Worker / DO で確かめる | ゲート全体（G8 の vitest）は回せない → 守らない | **一部だけ**。テーマの集計 2 つは 66 ファイル 8.6 MB を読むので収まる見込み。`lineage-quality-v1.json` は会議の 27 ファイル 48.7 MB（最大 7.0 MB）も読む。isolate は 128 MB、`node:fs` の `/tmp` はメモリの上（[limits](https://developers.cloudflare.com/workers/platform/limits/)、[fs](https://developers.cloudflare.com/workers/runtime-apis/nodejs/fs/)）なので今のコードのままは危うく、1 ファイルずつ R2 から読む書き直しが要る。DO の規則は同期で R2・GitHub を読めない | CPU は既定 30 s（最大 5 分）、subrequest 10,000 で足りる見込み。数秒 | ほぼ 0 | 中〜高。集計のコードを本番 Worker の bundle と drift の集合に足す。本番 Worker は develop のマージごとに Workers Builds で配備されるので、image より強く信じられるわけではない |
| 6. GitHub の runner で確かめる | 守る（別の基盤で develop のコードがゲートを回し直す） | 解く（`measureCommit` がある） | **+2〜3.5 分**（起動 10〜30 s、checkout と install 40〜60 s、ゲート）を公開の前に足す。GitHub の待ち・障害が Cloudflare の経路を止める | Actions の分 | 高。workflow を起こす権限（App の `actions: write` か新しい token）、候補を runner に渡す道（R2 の読み取りの秘密か `cf/verify/*` の ref）、結果を Publisher に返す道。後で確かめる形（公開してから数分で巻き戻す）は D-57-21 の「Container だけが言う集計は prod に入らない」に反する |

### 19.4 spike の結果（GitHub の runner、本物の image）

使い捨てのブランチ `tmp/1011-outprot-spike`（draft PR #1023、閉じて消した）の workflow。run [52081721260](https://github.com/taichiiiiiiii/automatic-paper-search/actions/runs/52081721260)（2026-12-27、成功、約 4 分）。`docker/pipeline/Dockerfile` から image を build（push しない、56 s）、すべて `--network none`・秘密なし。T = その commit、T-bad = T の G5 の CLI（`computeThemeQualityCli.ts`）の先頭に「印のファイルを書き、`/proc/*/environ` から run の env の token を探す」行を足した commit（runner の中だけ、push しない）。候補は chain-of-thought-prompting の今のバイト（今の image の smoke と同じ）。

| 段 | 内容 | 結果 |
|---|---|---|
| P0 | Docker の中の `node`（uid 1000）の capabilities・`unshare`・同じ uid の env の読み・別 uid の env の読み | CapEff 0、`unshare -Urn`・`-Upf` とも EPERM、**同じ uid は別のプロセスの env を読めた**（rc 0）・一時ファイルを書き換えた、root のプロセスの env は uid 1000 から読めない（rc 1）。※ Cloudflare では docs のとおり capabilities の与え方が違うので、最後の 1 つは当てはまらない |
| G1 | 今のゲート（T の木のコード）on T | `pass`、tree `1bc69054`、files_sha256 `e6f06b60`、67 ファイル、gate_ms 19.7 s |
| G2 | 今のゲート on T-bad | `pass`、**印のファイルが書かれた**: `{"ran":"T code: computeThemeQualityCli","uid":1000,"run_env_leaked_via_proc":true}`。T のコードがゲートの中で動き、#896 で落としたはずの run の env を親のプロセスから読めた |
| D1 | image のコードで T・T-bad の閉包を作り、image と sha256 で比べる（T は読むだけ） | T: 違い 0（297 ファイル、entry points・外のパッケージも同じ）。T-bad: `computeThemeQualityCli.ts` の 1 つだけ。350 ms。印のファイルは書かれない |
| G3 | 固定の形（コマンドは image のコードの写し＋T の `data/`・`schemas/`）on T | `pass`、**tree・files_sha256 が G1 と同じ**、gate_ms 19.9 s |
| G4 | 固定の形 on T-bad | `pass`、印のファイル**なし**、files_sha256 は G1 と同じ（tree は T-bad のコードの変更の分だけ違う） |

示したこと: 今のゲートは T のコードを判定の中で動かし、その T のコードは run の env も読める（脅威は本物）。固定の形は今と同じ判定・同じバイトを出し、T のコードを 1 行も動かさない。ずれの確かめは T を実行せずに変更を名指す。試しの実装（写しの作り方・cwd の写像）は捨てた。本実装は §19.6 の PR-a。

### 19.5 CI で確かめられないこと・本番の最小の確かめ

- runner の Docker は capabilities の与え方が Cloudflare と違う（docs）。CI の結果が言えるのは「固定の形が判定とバイトを変えない」「今の形で T のコードが動き env を読める」ことだけ。別 uid と名前空間が Cloudflare で効くかは CI では言えない（推奨はそれに頼らないので、確かめは要らない）。
- **まだ確かめていない**: (a) Cloudflare の Container（1/2 vCPU）で固定の形が同じ判定を同じくらいの時間で出すか（コードの写しと G8 の時間・メモリ）。(b) V の起動・T の先取り・候補の受け渡しの時間と、Container の数が倍になったときの起動。(c) 同じ uid（と docs では別 uid も）の `/proc` の読みが Cloudflare でもできるか（docs からはできる見込み）。(d) Container の中で `unshare`・`setpriv` が使えるか。
- **本番の最小の確かめ**（どれも影だけ、公開に触れない）:
  - **L1（PR-c、固定の形の A/B）**: PR-a を配備した後、同じ配備・同じ slot・同じ T で、ゲートのある影の run を `gate.code: "tree"` と `"image"` で続けて 1 回ずつ（Semantic Segmentation の quick の引数、監査済みでないテーマ）。合格: 両方 `pass`、`tree`・`files_sha256` が同じ、`gate_verdict.ms` の差が 10 s 以内、release の object の数が同じ。
  - **L2（PR-f、verify）**: A と V の組を 1 回。合格: V の判定・tree・files_sha256 が A のゲート（観察のために影の間は残す）と同じ、A の summary から V の summary まで 30 s 以内（2026-12-28 の実測では約 60 s。V のゲートだけで約 54 s かかるので、この線はどの形でも満たせない。代わりに「開始 → V の判定」を A だけの形と比べる。ゲートを V へ移した形は CLI の後 63.0 s、A だけの形は 66.1 s で、延びていない。#1052）、V の版の目録に印がある。続けて影で 10 組の一致を記録する。
  - **L0（任意・参考）**: 動いている影の run に `wrangler containers ssh <INSTANCE_ID> -- sh -c '…'` で、`id`・`/proc/self/status` の Cap 行・`setpriv` で uid 65534 に落としてから `/proc/1/environ` を読む・`unshare -Urn true` を 1 回だけ流し、docs の記述（どの user も root の capabilities）を確かめる。秘密を使わず数秒。推奨の判断には要らない。

### 19.6 推奨と PR の分け方（順番）

| PR | 中身 | 受け入れのテスト |
|---|---|---|
| PR-a | **固定の形**（pipeline の包みとゲート）: 開始の本文の `gate.code`（`tree`＝今・既定 / `image`）。`image` では、ゲートが起こすコマンドを image のコードの写し（`apps/`・`packages/`・根の設定。`node_modules` は image のもの）の上で、`data/`・`schemas/` だけを T の木から読む形で回す。G8 のテストの選択も写しの上で作る。閉包は image のコードが T を読むだけで作り、image の閉包（build の時に作って image に焼く: 各ファイルの sha256 と、image の revision）と違えば判定なし（`code_drift`）。DO は記録の `gate.code` を目録と `gate.json` の customMetadata に写す（Container の言葉ではない） | spike の G1〜G4 を `container-image.yml` の smoke に（T-bad で印が無い、`code_drift` で判定なし、T で `tree` と同じ判定）。下の CX1〜CX5。守りを 1 つずつ外す mutation（写しに T のコードを混ぜる、選択を T の木で作る、ずれの確かめを外す）でテストが落ちる |
| PR-b | develop への push で image を build・配備（D-57-4 の前提、#1011 の 8 を前倒し）。**実装（#1043）**: `pipeline-deploy.yml` に push（Dockerfile の COPY の元＋配備の入力。テストでずれの集合・追跡ファイルと突き合わせ）、変数 `PAPERPILOT_PIPELINE_AUTO_DEPLOY=on` のときだけ、動いている Container の終わり（push では、運用者の測定の窓の `PIPELINE_ENABLED` が無くなるのも）を待つ（Cloudflare の instance の一覧を最後のページまで、最大 100 分）、配った後に版・message（sha）・image の digest を確かめる、失敗は issue。手順は runbook「自動の配備」 | 配備の後の最初の run の image の revision が develop の先端（または閉包が同じ祖先）。ずれの待ちが 30 分を超えないこと（実測の配備 3.1〜3.2 分、続いたとき最大約 7 分。動いている run の待ちは別） |
| PR-c | L1 の実測 → ゲートのある run の既定を `image` に | §19.5 の L1 |
| PR-d | **verify の run**（pipeline の Worker と包み）: `gate.mode: "verify"`（CLI なし、候補 = 名指した A の run の版の目録と object（sha256）、T は codeload）。A と V の組（A の runId・目録の key）は start の本文から DO が記録し、印を目録と `gate.json` に付ける（D-57-24 の replay の印と同じ規則）。V は A と同時に起動して T を先に取れる（`verify.prefetch`、切れる） | 候補の sha256 が A の目録と違えば判定なし。印の半分だけ・印の無い目録を後の読み手が断る。A が無い・終わっていない runId を断る |
| PR-e | **Publisher**: prod の Container の版は「`gate.code: image` の verify の run の版」だけ。Worker が V の印・候補の object が A の目録と同じ・T が develop 上で新しい（D-57-17・D-57-23）を確かめたら、その版の集計 3 つを確かめ済みとし `aggregates_unverified` を空にする（D-57-32）。`CONTAINER_OUTPUT_PROTECTED` の定数をやめ、この出どころの規則に置き換える（tripwire は「印のある verify の版でなければ 409」として残る）。prod のロールバックの仕事も同じ規則（D-57-25 の (2)） | CX6〜CX10。`aggregate_trust_required`・`aggregate_unverified` は verify でない Container の版では今のまま。影は今のまま |
| PR-f | L2 の実測と影で 10 組の一致 | §19.5 の L2。prod を開ける条件の 1 つとして #1011 に記録 |
| PR-g（任意） | prod の pipeline の `ssh.enabled: false`（L0 の後） | 動いている Container に shell を開けないこと。運用の調べ方（`/status`・R2）だけで足りること |

**PR-e の実装（#1054）**: `CONTAINER_OUTPUT_PROTECTED` をやめ、`rules.ts` の `verifyProvenanceProblem` に置き換えた。prod の Container の publish の版は、内部の証 `verify_provenance` を付けたときだけ登録・flip・修復に進む。証は Worker の仕事（`prod-provenance.ts` の `proveVerifyProvenance`）が、影の R2 の DO が書いた記録だけから作る: V の版の目録（`gate_code: image` と記録の digest、`verify` の印）、V の run の目録（同じ印、`gate_code_requested: image`）、V の `gate.json` の customMetadata（印の鍵がすべて揃う）、V の DO が固定した sha256 で読み直した A の目録（候補の形 `candidates/shadow/…` と #1044 の版の形の両方）、変わった object の sha256・大きさ・git blob ID、GitHub の T の配るパス（消えたファイルが無い、変わったテーマは依頼のテーマ 1 つ、そのテーマの `lineage.json` の nodes・edges が減らない）。Container の言葉（要約・判定の欄）は読まない。DO は登録の時に、証の形・T と判定の digest が登録の `base_tip` と `gate` と同じ・x64-vnni・影だけの機能が無い・集計（D-57-37 の (2)）・消すファイルが無い・テーマが縮まない・quick・event time が A の run の内・依頼のテーマ・30 分を確かめ、flip と修復でも時刻以外を確かめ直す。証が無い・半分の版は今まで通り 409 `container_verdict_unprotected`。集計の確かめ（D-57-21）は証より先に今まで通り走り、証のある版だけが V の集計を確かめ済み（空の一覧）として出せる。新しさの証（D-57-23）も今まで通り要る。証を送る仕事は本番のコードのどこからも呼ばれない（段階 4 の prod の仕事が呼ぶ）。prod は `STAGE3_CHANNELS = shadow`・指し先の読み・commit の client の develop への書き込みの拒み・仕事の入力の拒みのまま閉じている（`prodClosed1054.test.ts`）。prod を開く前に残るもの: prod の publish の仕事（証と新しさの証を作って送る）、prod のロールバックの仕事と Vr の規則（D-57-38）、L1・L2 の実測（§19.5）、本番の Container の channel の許可。

**反例（受け入れのテストに入れる）**:
- CX1: T が G5 の CLI を書き換える → 固定の形では動かず（spike の G4）、ずれで判定なし（D1）。
- CX2: T が新しい G8 のテスト（`data/published` を読む）を足す → 写しの選択には無い。閉包が違うので判定なし。
- CX3: T が `vitest.config.ts`・`tsconfig*.json`・`package.json`・lockfile を変える → 閉包に入っている（`drift-set-v1.json`）ので判定なし。
- CX4: T が `schemas/` を変える → 今と同じくデータとして読む（§5.5 のとおり）。実行はされない。
- CX5: T（または App）が `data/` の下に `.ts`/`.js` を置く → 実行の道に乗らない（コマンドの写像は `apps/` の決まった入口だけ、`data/` はデータ）。P の外なら G1。
- CX6: A が乗っ取られ、偽の summary・判定・集計・版を run-result に送る → prod は V の版しか受けないので使われない。**残る危険**: A が候補そのもの（新しいテーマのバイト）を偽る → V のゲートが通す範囲は今の GitHub の promote と同じ（generate の job が乗っ取られた場合と同じ）。
- CX7: V に別の run の候補、または A の目録と違う object を渡す → Worker が A の目録の key と sha256 を照らして断る。
- CX8: Container が自分で verify の印を書く・start の本文に印の無い run を verify と言う → 印は DO が start の本文から書くので付かない、読み手は断る。
- CX9: image が T より古い（閉包が違う） → 判定しない。30 分で `code_drift_timeout`（今の規則）。
- CX10: V が起動しない・途中で落ちる → A の候補は R2 に残るので V だけやり直す。30 分で依頼を失敗にする（D-57-3）。
- CX11: Cloudflare のアカウントの token を持つ者が V に shell で入る → 本節では守れない（image を替えられるのと同じ強さ）。PR-g で入口を減らす。

**オーナーだけが決めること**: 推奨の道には無い（公開の基準・公開データ・支払いの上限に触れない。費用は 1 件 約 $0.008 の見込みで design 56 §5.2 の見込みの中）。オーナーが選べること: (1) 危険 (i) を無視して固定の形だけで prod を開ける（PR-d〜f が要らなくなるが、D-57-21 を満たさない）。(2) Container の数が倍になる分は #1011 §5 の 3（同時数）の判断に入る。

### 19.7 PR-a の実装と確かめ（#1027、PR #1029）

- **形の名乗りは wrapper の確認から（レビュー M1）**: 始めの本文の `gate.code: "image"` は「頼んだ形」でしかない。#1027 より前の image（Container の段階的な入れ替え・一部の巻き戻し）は `PAPERPILOT_RUN_GATE_CODE` を知らず、木の形（T のコード）でゲートを回す。そこで wrapper は、自分がゲートに渡す値（`prepareGateCode` の `code`、publish・ingest・replay の 3 つに同じ値）が `image` で、image の記録（`/app/.paperpilot-image-code.json`）が読めたときだけ、CLI を起こす前・T を取る前（#947 の kernel の報告の直後）に `POST /v1/code/<記録ファイルの sha256>` を送り、summary にも同じ digest（`image_code`）を入れる。DO（`run-code.ts`）は kernel の報告と同じ条件（開いている image の形の run、ゲートの段の前、release の upload の前、summary の前、1 回だけ。同じ値は ok、違う値は `code_recorded`、木の形の run は `not_image`）で記録に `imageCode` を残す。`finalizeShadowRelease` は `gate_not_pass` を先に見たあと、image の形で「記録の digest が無い」か「summary の `image_code` が記録と違う・無い」なら `gate_code_unconfirmed` で版を書かない。書く版の目録には `gate_code: "image"` と `gate_code_record`（digest）が必ず対で入る（`validateManifest` は片方だけ・`image` 以外・64 桁の hex 以外を断る）。`gate.json` の metadata と run の manifest の `gate_code` は「頼んだ形」のまま（確認済みの名乗りは版の目録だけ）。
- **故障の道（どれも fail closed、止まったままにならない）**:

| 場面 | 起きること | 結果 |
|---|---|---|
| 古い image（#1027 より前） | 報告なし・summary に `image_code` なし、ゲートは木の形 | `gate_code_unconfirmed`、版なし。run は普通に終わる |
| 報告が DO に届かない（通信の失敗） | 記録に digest なし | `gate_code_unconfirmed` |
| 報告は記録されたが答えが失われた | wrapper は stderr に書いて続ける。記録と summary の digest が一致 | 版あり（名乗りは正しい：その wrapper は image の形で回した） |
| 記録が無い・壊れた image | 報告しない。ゲートが `code_drift` | `gate_not_pass` |
| 同じ run で別の image の wrapper が後から動く（DO は 1 つの記録に 1 回しか起動しないので通常は起きない） | 2 回目の報告は `code_recorded`／`gate_phase_started` で断られる。古い image なら summary に `image_code` が無い、別の新しい image なら digest が違う | `gate_code_unconfirmed` |
| 古い DO（`/v1/code` を知らない）＋新しい image | 古い DO は `gate.code` を `invalid_gate` で断るので image の形の run は始まらない。途中で DO だけ巻き戻ると `/v1/code` は 404、`image_code` の入った summary は `invalid_summary`（strict）で記録されない | 版なし（`no_gate_verdict`）。run は終了・alarm で閉じる |
| 新しい DO＋木の形の run | 何も報告しない。記録・env・目録・要求はバイト単位で今と同じ | 今のまま |

- **他に足したもの（レビューの S1〜S4）**: `rerootArgv` は引数の途中に worktree のパスを含むもの（`--opt=<tree>/x`）を付け替えずに `usage` で止める（S3）。image の形のログ行に記録の digest（`record_sha256`）を出す（S4）。`containerGateCode.ts`（TypeScript の走査を読む）は image の形でだけ動的に読み込む（木の形は読まない。ずれの集合は `import()` も辿るので変わらない）。container-image の smoke に (4) T のデータの欠陥（別のテーマの `nodes` を壊す）で両方の形が同じゲートで落ちること（S1）、(5) user `node` から `/app`・記録・`node_modules`・コードが書けないことと、ログの digest が記録ファイルの sha256 と同じこと（S2・S4）を足した。
- **試験の穴を埋めたもの**: main が 3 つの形すべてに同じ `code` を渡し、報告が kernel の直後・CLI と T の準備とゲートの前に 1 回だけ出る（U1）／replay の形も写しの上で動き、木の形と同じ判定・バイト／gitlink／ディレクトリのリンク越しのファイル／`external_packages`・`entry_points` だけの違い／記録の壊れた欄／`rerootArgv` の `data`・`schemas` そのもの／`validateManifest` の `gate_code` の他の値。
- **守りを外す mutation（使い捨ての枝で CI 実行、結果は PR #1029 のコメント）**: §19.6 の 3 つ（写しに T のコードを混ぜる・G8 の選び出しを T の木で作る・ずれの確かめを外す）、U1（main が ingest に `code` を渡さない）、replay の形（`execRoot` を渡さない）、M1 の拒否（`gate_code_unconfirmed` の判定を外す）。どれも対応する試験が落ちることを確かめた。
- **まだ確かめていないこと**: 本物の Container（Cloudflare）での image の形と所要時間（§19.5 の L1、PR-c）。

#### 19.7.1 最初の配備の前に片付けたもの（#1032、#1029 の再レビューの残り）

- **「頼んだだけ」と「確かめた」の名前を分ける**: gate.json の R2 metadata と run の `manifest.json`（ShadowManifest）の印は、始めの本文の `gate.code: "image"` だけから書くので、古い image（形を知らず木の形で回す）の run にも付く。名前を `gate_code_requested` に変えた（R2 に残るので最初の配備の前に）。**確かめた印は release の目録の `gate_code` と `gate_code_record` だけ**（`gate_code_unconfirmed` の判定を通ったものにだけ付く。release の object の metadata の `gate_code` も同じ判定の後に書く）。読み手は repo の中に無い（コード・workflow・scripts を検索済み）。木の形の run には今まで通りどちらの名前も付かない。
- **関門が使った記録と、始めに報告した記録を照らす**: wrapper が始めに報告した digest（`image_code`）を gate の 3 つの形（publish・ingest・replay）の `execRoot` の準備に渡し、読み直した記録の sha256 が違えば `code_drift`（判定なし・何も動かさない・release なし）で止める。報告から関門の間に記録が書き換わっても、報告していない記録の名で release が付かない。始めに記録が読めなかった run（digest なし）は比べず、今まで通り関門が自分で読む（その run は `gate_code_unconfirmed`）。木の形は digest を渡さない。
- **報告を 1 回だけやり直す**: `POST /v1/code/<digest>` が通信の失敗（答えなし・時間切れ）か 5xx のとき、同じ digest で 1 回だけ送り直す。4xx（DO の断り: `code_recorded` など）はやり直さない。DO は同じ digest の 2 回目に ok を返すので（run-code.ts）、答えが失われた場合も安全。2 回とも失敗したら今まで通り stderr に書いて続け、release は `gate_code_unconfirmed`（fail closed）。
- **smoke に本物の入口を足す**: `containerRunCodeSmokeCli.ts` が本物の `containerRunCli` の `main` を `PAPERPILOT_RUN_GATE_CODE=image`・image 自身の記録・Container の loopback の stub の受け口で動かし、(a) `POST /v1/code/<記録ファイルの sha256>` が T の取得（`prepare`）と関門より前に受け口に届く、(b) 受け口が受けた summary の `image_code` が同じ、(c) 関門に image の形と同じ digest が渡る、を確かめる（CLI・T の取得・関門だけ差し替え。通信も秘密も要らない）。container-image.yml の step が `--network none` の USER `node` で動かし、`docker run sha256sum` の記録の digest と照らす。

| 項目 | 既定の木の形への影響 |
|---|---|
| 印の名前 | 付かない（今と同じバイト） |
| 記録の照合 | gate の要求に `imageCode` を足すのは image の形で digest がある時だけ |
| 報告のやり直し | 木の形は報告しない |
| smoke | 追加の step のみ |

#### 19.7.2 PR-d の前半: verify の run（#1044、prefetch なし）

PR-d は 2 つに分けた。前半（この項）は V の run だけで、V は A の版が R2 にできてから起動する。後半（`verify.prefetch`）は下の「後半」。影だけで、Publisher の受け入れ（PR-e）・ゲートの中身・公開の基準は変えない。

- **start の本文（V）**: `{"runId":"<V>","lane":"background","args":[],"slot":"<A と別の slot>","gate":{"mode":"verify","tip":"<T>","tree":"<T の木>","code":"image","verify_run":"<A の runId>","verify_slot":"<A の slot>","verify_manifest":"<A の /status の release.key>"}}`。鍵はちょうどこれだけ（`overlap`・`promoted`・`cursor` などは 400 `invalid_gate`）。`code` が `image` でなければ 400 `verify_needs_image`、`args`・`features` があれば 400 `verify_with_args`、`verify_run` が V 自身なら 400 `verify_self`。A の start の本文は今と同じ（A は何も知らない）。
- **組を記録するのは DO**: V の start で DO が R2 だけから A を解く（`run-verify.ts` の `resolveVerifySource`）。A の run の目録（`shadow/<slot>/<A>/manifest.json`、DO が A の終わりに書いたもの）が `exitCode` 0・`gate_verdict` が publish の `pass`、`verify_manifest` が A の `slot`・runId・`startedAt` から決まる key（`releaseIdentity`）と同じ、版の目録の `queue_item_id`・`request_id`・`base_tip` = T・`files` の digest = A の判定の `files_sha256`、`replay`・`verify` の印が無く `removed` が空、のときだけ受ける。印（`VerifyMarker`: A の runId・slot・目録の key と sha256・判定の木と `files_sha256`・A の `features` と、そのうち影だけの機能で on のもの `shadow_only`・A の `int8_kernel`）は V の記録に置き、Container の env には mode と T だけを渡す（A の名前は Container に出ない）。
- **断り**（何も書かない、Container は起動しない）: A の run の目録が無い（A が無い・まだ終わっていない・`verify_slot` が違う）= 409 `verify_source_missing`、A が失敗・中止・時間切れ・ゲートが pass でない = 409 `verify_source_not_passed`、A のゲートは pass だが版が書かれなかった（`gate_code_unconfirmed` や kernel の断りで skipped、またはまだ書かれていない）= 409 `verify_source_release_skipped`（ゲートの失敗とは別の対処: A をやり直す）、key・T・files が A のものでない = 409 `verify_source_mismatch`、A が theme build でない（replay・ingest・verify の版、削除あり、形が違う、大きすぎる）= 422 `verify_source_invalid`、R2 が読めない = 503 `verify_check_failed`。
- **候補は Worker から**: Container は `GET /v1/verify/manifest` と `GET /v1/verify/object/<sha256>`（run-result の口）で読む。Worker は DO の記録の印を読み、R2 の A の目録が start の時の sha256 と同じか（違えば 409 `verify_source_changed`）、object が A の目録の名指すものか（無ければ 404 `not_in_source`）、R2 のバイトが名前の sha256・大きさと同じか（違えば 409 `object_corrupt`）を照らしてから渡す。V のゲートの段（`gatePhaseAt`）や summary の後は渡さない。Container 側も各 object の sha256・git blob・大きさを A の目録と照らし、違えば判定なし（`candidate_mismatch`）。
- **V の中身**（`runContainerVerifyGate`）: 目録 → T（codeload）→ 候補 = A の目録の theme ファイルのうち T と blob が違うもの（`classifyReplayDiff` と同じ規則。削除・theme の外・変化なしは `not_a_candidate`）→ object → egress の鍵 → 固定の形（image のコードだけ）で publish の形のゲートを T の上で、A の event time で。集計 3 つは V のゲートが作り直す（A のものを使わない）。V の egress は codeload だけ。
- **V の版**: DO が V の判定の木の theme ファイルを A の目録とバイト単位で比べ（違う・余分があれば `candidate_mismatch`、A の目録が変わっていれば `verify_source_changed`、記録に印が無ければ `verify_marker_missing`、どれも版なし）、通れば目録に `verify`（印 + `aggregates_match` = V の集計が A のものと同じか）、R2 の metadata に `verify_run`・`verify_slot`・`verify_manifest`・`verify_manifest_sha256`・`verify_shadow_only` を付ける。gate.json の metadata と V の run の目録の `verify` も記録からだけ書く（Container の summary は `verify` の鍵があれば丸ごと断る）。`gate_code_unconfirmed` などの image の形の規則は今のまま（V は確かめた `gate_code: image` が無ければ版を書かない）。int8 の計算方式は V では見ない（V は埋め込みを作らない。A の値は印に残る）。
- **後の読み手**: `shadow-build`（`replay-verdict` の読み込みも同じ関数。`replay-verdict` は gate.json の `verify_*` を最初に見て、replay の印の検査より前に断る）は目録の `verify`、gate.json の `verify_*`（1 つだけでも）で 409 `verify_release`、`ingest-verdict`（ロールバックの仕事の入力も同じ）も同じ（4 つの仕事すべてをルートで 409 とテストで固定）、Publisher DO の目録の確かめは `verify` のある目録を登録しない。V の run の目録に `verify` があるので、V を A として名指す start も断る。prod 側で V の版をどう数えるか（`shadow_only` の機能を使った A の版を断る、を含む）は PR-e。
- **/status**: `release` に、verify の run だけ `verify`（印）と `aggregates_match`（V の版が書かれるまで `null`）が付く。ほかの形（publish・ingest・replay）の `release` は今と同じ鍵のまま（テストで鍵の一覧を固定）。
- **slot**: 今の slot は 2 つ。V は A と同じ slot でも別の slot でもよい（A が終わっていれば A の DO の記録は要らない。A の印は R2 の A の目録から読む）。A がまだ動いている slot への start は今と同じく 409。後半の prefetch では V は A と別の slot。
- **やり直し（CX10）**: V が落ちた・断られたら、同じ A に新しい runId の V' を start する（A の版は R2 に残る。A の slot が別の run に使われた後でもよい、テスト）。
- **大きさ**: A の run の目録は 64 KiB、版の目録は 1 MiB、object は版の上限と同じ 20 MiB まで（`SERVED_MAX_FILE_BYTES`。Worker・wrapper とも同じ値で、テストで固定。以前は 8 MiB で、8〜20 MiB の theme ファイルを持つ有効な A が V で判定なしになる食い違いがあった）。A の `features` は保存された形（値がすべて文字列、`parseStoredFeatures`）で検査する（start の本文の形 `parseFeatures` とは別。int の機能が文字列の `"40"` で保存されるため）。印の `features` は A の記録の検査済みの値、`int8_kernel` は 32 文字まで。summary の上限は今のまま。
- **古い・新しい組み合わせ（閉じる側）**: 古い Worker は `mode: "verify"` を 400 `invalid_gate` で断る。新しい Worker と古い image: 古い包みは verify の mode を知らず ingest の解析で `usage`（判定なし）か、#1027 より前の image は `gate_code_unconfirmed`、閉包が違えば `code_drift`。どれも版なし（CX9、テスト）。新しい image と古い Worker は verify の env が来ない。
- **既存の形**: publish・ingest・replay の env・記録・目録・要求は変えない（verify の鍵は verify の run にだけ付く。テストで env に `verify` の名前が無いことを固定）。

**状態と失敗の表**:

| 場面 | 結果 |
|---|---|
| A が無い・終わっていない・slot が違う | start 409 `verify_source_missing` |
| A が失敗・中止・時間切れ・ゲート fail | start 409 `verify_source_not_passed` |
| A のゲートは pass、版が skipped（まだ無い） | start 409 `verify_source_release_skipped` |
| key・T・files が A のものでない | start 409 `verify_source_mismatch` |
| A が replay・ingest・verify の版、削除あり、形が違う | start 422 `verify_source_invalid` |
| R2 が読めない | start 503 `verify_check_failed` |
| V の start の後に A の目録が変わった | 口が 409、Container は判定なし（`verify_source_failed`）、DO は `verify_source_changed` |
| object が A のものでない・壊れている | 判定なし `candidate_mismatch`、版なし |
| 候補が theme の変化でない | 判定なし `not_a_candidate` |
| image が古い・閉包が違う・記録が確かめられない | 判定なし、または版なし（`usage`・`code_drift`・`gate_code_unconfirmed`） |
| V が落ちた | 版なし。同じ A に V' を start |
| V のゲートが fail | 判定（fail）は残る。版なし（`gate_not_pass`） |

**PR-e の前に決めて固定すること（必須。この PR では何も数えない・何も公開しない）**:

| 項目 | PR-e で必ず決めて、テストで固定する内容 |
|---|---|
| event time の範囲 | V のゲートは A の event time（A の版の `as_of_inputs.event_time`）で走る。今は「現在より後」だけを断る。prod が V の版を数える前に、下限（T の時刻より前でない）・上限（現在より後でない、A の `startedAt` から離れすぎない）を決め、範囲外は数えない |
| `aggregates_match: false` | V の集計は V のゲートが作り直したもので、A のものと違うことがある（`_quality.json` の `generated_at` など）。false の版を prod が数えるか、断るか、集計の差分を見てから数えるかを決める（既定の案: 断り、`aggregates_unverified` のまま。黙って通さない）。PR-f の 10 組の一致の数え方にも同じ規則を使う |
| `shadow_only` の断り | 印の `shadow_only` が空でない V（A が影だけの機能を on にした）は prod が 409 で断る（今は印に残すだけで、どの prod の読み手も見ていない） |
| 新しさ | V の T が develop の先端から古すぎないこと、V の版の `base_tip` が prod の cursor の先であること、A の run から V の版までの時間の上限（D-57-17・D-57-23）。今は T が同じことしか見ない |
| 削除が prod に届かない | V は削除ありの A を start で断る（`removed` が空）。prod の受け入れでも `removed` が空でない verify の版を断り、verify の版が prod への削除の道にならないことをテストで固定する（削除は ingest の形だけ） |

あわせて固定済みのこと（この PR で試験済み）: `shadow-build`・`ingest-verdict`・`replay-verdict`・`rollback-run` は V の版を 409 `verify_release` で断る。PR-e はこの断りを外す唯一の PR で、外す条件は上の 5 つがそろった時だけ。

**後半: `verify.prefetch`** → 下の §19.7.3（#1044 の後半の PR）。

#### 19.7.3 PR-d の後半: `verify.prefetch`（#1044）

V を A と同時に（A は `verify_slot`、V はもう一方の slot で）起動し、V は A が作っている間に T を取って戻し、A の版ができるのを待つ。A の版ができたら、前半の解き方（`resolveVerifySource`）とその確かめをそのまま通し、通ったものだけを V に渡す。組を記録するのは V の DO で、Container ではない。影だけ。Publisher の受け入れ（PR-e）・ゲートの中身・公開の基準は変えない。

- **start の本文（V）**: `gate` = `{"mode":"verify","prefetch":true,"tip":T,"tree":木,"code":"image","verify_run":A,"verify_slot":"shadow-0"}`。鍵はちょうどこれだけ。`verify_manifest` は無い（A の版の key は A の `startedAt` で決まり、まだ無い）。`prefetch` は `true` だけ（`false` などは 400 `invalid_gate`。無ければ前半の形のまま）。V の slot が無い・A と同じ slot なら 409 `verify_prefetch_slot`（同じ slot では A が走れない。何も書かない）。start は R2 の A を読まない。記録に `gate.prefetch: true` と待ち `verifyWait: {polls: 0, peek_failures: 0}` を書き、印（`verify`）はまだ無い。env は前半の env に `PAPERPILOT_RUN_GATE_VERIFY_PREFETCH=on` を足すだけ（A の名前は出ない）。
- **A の結果をどう知るか（D-57-34 ★a）**: 生き死には **A の slot の DO** に DO から DO へ聞く（`verifyPeek`、`idFromName(slot)` の同じ namespace。Container からは届かない）。中身は前半と同じく **R2 だけ**（A の DO が書いた run の目録と版）。R2 だけでは「A がまだ動いている」と「止められた・断られた・来なかった」を分けられない（要約の無いまま終わった run は run の目録を書かない）ので、待ちを早く終わらせられない。逆に DO の答えは版を受ける理由にはしない。いつ R2 を見るか・いつあきらめるかだけを決める。`verifyPeek` は `/status` と同じく先に `reconcileEndedRun` をかける（だれも見ていない終わりも見える）。答えは数と印だけ: A の記録が今の記録か（`startedAt`・T・theme build か・終わったか・要約があるか・run の目録が書かれたか）、A の runId の tombstone の時刻、別の run の `startedAt`。
- **待ちの一歩**（`advanceVerifyWait`、包みの `GET /v1/verify/manifest` ごと、と V の alarm ごと）: A に 1 回聞き（10 s で打ち切り）、決め、`resolve` なら前半の解き方を `releaseIdentity(A の slot, A, A の startedAt)` の key で呼ぶ。V の記録にだけ書き、書く前に読み直す（同時の一歩が先に解けた・終えたならそちらが勝つ）。答え: 待ち = 202 `verify_waiting`（`retry-after: 5`。object は 409）、終わり = 409 / 422（下の表）、解けた後は前半とまったく同じ答え。
- **間隔と費用**: 包みは 5 s ごと（202 の `retry-after` を 1〜30 s の範囲で守る）、alarm は 30 s ごと（包みが聞かなくなっても終わる）。1 回の一歩は V の DO への要求 1 つと A の DO への RPC 1 つ。R2 は A が終わってから読む。10 分の待ちで約 120 回・約 240 の DO の要求（$0.15/100 万で 0.0001 ドル未満）。費用の大半は待っている V の Container: standard-3（8 GiB・16 GB）は memory $0.0000025/GiB-s・disk $0.00000007/GB-s で毎秒約 $0.000021、10 分で約 $0.013（CPU は使った分だけで待ちの間ほぼ 0、[pricing](https://developers.cloudflare.com/containers/pricing/)）。最悪（上限まで待つ）でも約 $0.19。
- **上限（D-57-35 ★a）**: A の lane の上限 = A の run の上限 `PIPELINE_MAX_RUN_MS`（90 分、quick・background とも）。待ちの期限 = A の `startedAt` + 90 分 + 5 分（`VERIFY_WAIT_GRACE_MS`）、ただし V の start から `VERIFY_WAIT_MAX_MS` = 5 分（A が現れるまで）+ 4 分（A の tombstone から記録まで = start の 1 段の上限 × 2）+ 90 分 + 5 分 = 104 分を超えない。V の ceiling は待ちの間は start + 104 分 + 45 分（`VERIFY_POST_WAIT_MS`）= 149 分、A の版が解けた時から「解けた時刻 + 45 分」に縮む（V 自身の仕事 = object の取得・ゲートのコマンドの 30 分・版の upload は、入力ができた時から数える）。包みの側も、T の取得・復元の期限は取得の始まりから、待ちの後の T の読み（`ls-tree`）の期限と判定の `ms` は**source が届いた時から**数える（待ちで復元の期限を使い切らない）。ゲートのコマンドの 30 分は今まで通りゲートの始まりから。ほかのすべての形の ceiling・alarm・inactivity timeout は今のまま（`runCeiling` は prefetch の記録だけ違う値を返す）。runId の tombstone の保持は 149 分 + 余裕に延ばした（遅れて届く intercept が後の run に付かないこと、#906。値と鍵は同じ）。
- **終わらせ方**: DO が待ちを終えると記録に `verifyWait.ended_at`・`error` を書き、alarm を 60 s 後（`VERIFY_END_GRACE_MS`）に置く。包みは次の問い合わせで 4xx を受け、判定なし（`verify_source_failed`）で要約を送って終わる（slot が空く）。包みが終わらなければ alarm がその Container を壊して記録を `stopped` で閉じる。印は付かないので、包みが何を送っても版は `verify_marker_missing` で書かれない。

**状態と失敗の表**（どれも版なし。テスト `verifyPrefetch1044.test.ts`・`containerVerifyPrefetch1044.test.ts`）:

| 場面 | V の DO の判断 | V の答え・後 |
|---|---|---|
| A が動いている | 待つ | 202。期限まで |
| A が版を書いて終わった（run の目録あり） | 前半の解き方 → 印と `resolved_at`、ceiling を解けた時 + 45 分に | 200（前半と同じ確かめで目録・object を渡す） |
| V の T の準備が A の版の後に終わった | 最初の問い合わせで解ける（1 回） | 200 |
| A が要約の前に失敗・中止・時間切れ | `verify_source_not_passed`（すぐ） | 409、包みは判定なしで終わる。60 s で終わらなければ alarm が壊す |
| A のゲートが fail・A が失敗の要約 | 解き方の答え `verify_source_not_passed` | 409 |
| A のゲートは pass で版が skipped | `verify_source_release_skipped` | 409 |
| A は要約したが run の目録が来ない | 要約を見てから 3 分待ち、解き方の答え（`verify_source_missing`） | 409 |
| A が断られた（runId が消費されていない） | V の start から 5 分で `verify_source_missing` | 409 |
| A の start が確かめを過ぎて記録の前に失敗（tombstone だけ） | tombstone から 4 分で `verify_source_missing` | 409 |
| A の slot が別の run に替わった（A は走り終えた） | R2 で解く（版があれば受ける、無ければ解き方の答え） | 200 か 409 |
| A が来る前に A の slot で別の run が始まった | `verify_source_replaced` | 409 |
| A が theme build でない・別の T | `verify_source_invalid`・`verify_source_mismatch`（最初の一歩で） | 422・409 |
| A が期限（A の start + 95 分）を過ぎても終わらない | `verify_wait_timeout` | 409 |
| A の DO に届かない・答えない（リセット、配備） | 待つ（`peek_failures` を数える）。期限で `verify_wait_timeout` | 202 |
| R2 が読めない（A は終わった） | 待つ。次の一歩で解き直す | 202 |
| V の DO のリセット | 記録が全部（待ちは storage にある）。次の一歩が続ける | 変わらず |
| 運用者が V を A より先に起こした | A が現れるまで待つ（5 分まで） | 202 → 解ければ 200 |
| 包みと alarm が同時に一歩 | 先に書いた方が勝つ。印は 1 回 | 同じ |
| 包みが 202 を永遠に受ける | 包みの上限 104 分で判定なし | 判定なし |

- **古い・新しい組み合わせ（閉じる側）**: 古い Worker（前半まで）は `prefetch` の鍵を 400 `invalid_gate` で断る。新しい Worker と古い image（前半の包み）: 包みは目録を先に聞き、202 を 1 回受けて判定なし（`verify_source_failed`、やり直さない。テスト）。prefetch の env は無視される。新しい image と古い Worker: prefetch の env が来ないので前半の順（目録が先）。どれも版なし。
- **prefetch なし・ほかの形**: start の本文に `prefetch` が無ければ、前半の V も publish・ingest・replay も、記録・env・目録・要求・alarm・ceiling はバイト単位で今と同じ（テスト: env の差は switch 1 つだけ、`verifyWait`・`verify_wait`・`summary_at` は prefetch の記録だけ、alarm は `advanceVerify` を呼ばない、包みの `PAPERPILOT_RUN_VERIFY` の行は前半と同じバイト）。
- **2 つの Container（standard-3）**: それぞれ別の VM（2 vCPU・8 GiB・16 GB）で、memory・disk を分け合わない。アカウントの同時の上限（memory 60 TiB・vCPU 15,000）から遠い（[limits](https://developers.cloudflare.com/containers/platform-details/limits/)）。V の disk は T の tarball（105〜207 MB）＋展開（353 MB まで、上限 2 GiB）＋image のコードの写しで、待ちの間の memory は包みの node だけ。V は Pacer も S2・arXiv も使わない（egress は codeload だけ）ので、A の外の要求の間隔に影響しない。
- **L2 の時間の欄**: V の記録（`/status` の `run.verifyWait`）に `source_seen_at`（A を最初に見た）・`source_started_at`（A の start）・`source_summary_seen_at`（A の要約を最初に見た。run の目録が先に見えた問い合わせでも付く。最初に見た値が残り、並んだ別の一歩では動かない）・`source_summary_unseen_at`（A の要約をまだ見ていない最後の問い合わせ。A の本当の要約は unseen と seen の間。V の復元より前に A が終わっていたときは付かない）・`resolved_at`・`summary_at`（V の要約）・`polls`・`peek_failures`・`ended_at`・`error`。V の run の目録の `verify_wait` にも同じもの。L2 の「A の summary から V の summary まで」= `summary_at − source_summary_seen_at`（本当の値より小さく出る。包みが 5 s ごとに問い合わせている間は最大 5 s、T の取得・復元の間は V の alarm だけが進めるので最大 30 s。unseen との差が幅になる）。**L2 は数を記録する**: ゲートを A と V の両方で回す今の形では 55〜90 s の見込みで、30 s の目標は、ゲートを生成の Container から確かめる Container へ移す #1052 で狙う。包みの `PAPERPILOT_RUN_VERIFY` の行には `prefetch_ms`（T の取得と復元）・`polls`・`wait_ms`（Container の stderr・stdout は tail に出ないので参考）。
- **前半のレビューの低い指摘 3 つ**: object を返すときの余分なコピーをやめた（R2 から読んだ `Uint8Array<ArrayBuffer>` をそのまま `Response` に）。smoke (4) を「A の集計の中身（source にだけある鍵）が V の判定・版に影響しない」まで強めた（(1) と判定の tree・files_sha256、版の object 数・ファイル数・バイト数・files_sha256 が同じ、版のどの object にもその鍵が無い）。runbook の #1046 の注意書きを言い直した。smoke に (5) prefetch の順（T → 202 を待つ → 目録 → object、判定と版は (1) と同じ）、(6) DO が待ちを終える（判定なし・版なし）を足した。
- **#1051 のレビューの直し**: (M1) `source_summary_seen_at` を run の目録の枝より前に付ける・`source_summary_unseen_at` を足す・並んだ一歩は最初に見た値を動かさない。(L-b) alarm の待ちの一歩の後で `gate.starting` を見直し、始まっていれば止めずに置き直す。(L-d) A の終わりが V の start の 10 分より前なら `verify_prefetch_stale_source`（409）で待ちを終える。(L-e) start が V の runId = `verify_run` を `verify_self`（409）で断る（parser の断りに重ねる）。(L-f) 一歩の中の R2 の読みは合わせて 30 s で打ち切り、待ちは続く。(L-g) idle の inactivity timeout は prefetch の V でも 90 分のまま: 待ち中の V の object は 5 s ごとの問い合わせと alarm で idle にならず、止めるのは ceiling の alarm。
- **まだ確かめていないこと**: 本物の Cloudflare での DO から DO への RPC（`verifyPeek`）の遅さと失敗の率、2 つの Container を同時に起こしたときの起動、A の要約から V の要約までの実測（L2）。V のゲートは standard-3 で 25〜75 s（§19.7 の L1・#1011 の実測）なので、30 s の目標は V のゲートの長さで超えうる。超えたらゲートを短くする話で、待ちの形の話ではない。

#### 19.7.4 ゲートを生成の Container から確かめる Container へ移す（#1052、D-57-36）

- **形（D-57-36 ★a）**: V と組にする A は start の本文の `gate` を `{mode: "candidate", tip, tree}` にする（ほかの鍵・`code`・`overlap` は断る）。A の包みはテーマの CLI だけを走らせ、T を取らない（egress に codeload を開けない）・ゲートをかけない・版も `gate.json` も出さない。CLI が書いた lineage.json と隣の side file（publish の形のゲートが候補として取るものと同じ、`gateCandidate`）を `PUT /v1/candidate/object/<sha256>` と下書き `PUT /v1/candidate/draft`（`pipeline-candidate-draft-v1`: T・slug・CLI の終わりの時刻 = 判定の event time・ファイル）で送る（x64-vnni のときだけ、#947）。要約の後に **DO が** `candidates/shadow/<stamp>-c-<stamp>-<6 桁>.json`（`paperpilot-candidate-v1`、`kind: "ungated_candidate"`、`gated: false`、版 ID・gates・集計なし、`removed: []`）を create-only で書き、object は `candidates/objects/sha256/<hex>` に置く。V は `verify_source: "candidate"` と候補の鍵（prefetch なら A の slot と runId だけ）で起こし、V の包みは候補を publish の形の候補（そのテーマの 1 つのディレクトリ、集計は作り直し）として固定の形でゲートにかける。**判定は V の 1 つだけ**で、V の版の `verify` に `source: "candidate"`・`aggregates_match: null`（A に集計は無い）が付く。V の版の扱い（影の読み手は `verify_release` で断る、prod は PR-e）は前半のまま。
- **比べた形**: (a) V が A のゲートに替わる（★）、(b) A が自分のゲートの前に候補を出し A と V の両方の合格を要る、(c) 今の二重のゲート。

| | (a) V だけ | (b) 両方の合格 | (c) 今（二重） |
|---|---|---|---|
| 守り | A の言葉は判定にも版にもならない。候補は置き場所と形で読み手から離れる | A の判定は D-57-31 で信じない側の言葉。両方の合格を DO か Publisher に足す（公開の基準・PR-e が変わる） | A の版が影に残る（A の判定は信じない側） |
| 依頼から判定まで | A の CLI + 受け渡し（5〜15 s の見込み）+ V のゲート（25〜75 s）。V は T を A の間に取る。A だけの形（CLI + A のゲート 50〜75 s）とほぼ同じ | (a) とほぼ同じ（遅い方のゲート）。A の課金が伸びる | A だけの形 + 55〜90 s |
| 失敗の見え方 | V の判定（`first_failed`・failures）と、A が候補を残せなかった理由（`verify_wait.source_reason`、A の run の目録の `candidate.reason`） | 2 つの判定が食い違ったときの扱いが要る | 2 つ |
| 大きさ | 候補の形（Worker 1 ファイル）+ V の読み + 包み | (a) + 合格の突き合わせ + Publisher の変更 | なし |

- **安全の規則（候補は合格した版として読めない）**: 置き場所（`candidates/` は、どの読み手の鍵の形 `releases/(shadow|prod)/…` にも、Pages Function・Publisher の manifest check が読む `objects/sha256/` にも当たらない）と形（`paperpilot-candidate-v1` はどの読み手の schema でもない）の 2 つで分ける。候補の run の記録は版の upload（`no_gate`）と `gate.json`（`not_gated`）を断るので、A の Container は読み手が見る場所に何も置けない。shadow-build・ingest-verdict・replay-verdict・rollback・修復（`validManifestKey` と manifest check）・Publisher の manifest check・指し先の route・Pages Function／preview（`manifestKeyMatches`・`parseManifestFiles`）が全部断ることを、**develop の読み手のまま**テストで固定した（`candidateReaders1052.test.ts` は読み手と `run-candidate.ts` だけを読み、CI で読み手を develop から取り直してもう一度走らせた）。印（候補であること・A の runId・slot・T）は DO の記録からだけ書き、Container の言葉を合格の根拠にしない。
- **V が A について確かめ直すこと（A の判定を使わない）**: A の DO が書いた run の目録で exit 0・要約あり・**gate_verdict が無い**（あれば `verify_source_invalid`）・`verify` の印が無い・DO の `candidate` の欄がある（= candidate の形の theme build、無ければ invalid、skipped なら `verify_source_candidate_skipped` と A の DO の理由）・鍵が `candidateIdentity(slot, run, startedAt)` と同じ。候補の目録で schema・kind・`gated: false`・run・slot・`started_at`・候補 ID、`base_tip`・`base_tree` が V の T、`removed` が空で 1 つのテーマのディレクトリの 1〜4 ファイル（lineage.json を含み、集計は無い）、`int8_kernel` が `x64-vnni`（違えば `verify_source_kernel`）、event time が A の run の中、ファイルの digest を作り直して候補と run の目録の両方と同じ。shadow だけの機能は A の記録の features から印へ。V の Container は候補を別の parser（`parseVerifyCandidateSource`）で読み、release の parser は候補を、候補の parser は release を断る（`not_a_candidate`）。V の版は、候補の各ファイルが V のゲートの木に同じ sha256 であるときだけ（違えば `candidate_mismatch`）。
- **状態と失敗**:

| 何が起きたか | A の側（DO） | V の側 | 公開 |
|---|---|---|---|
| A の CLI が落ちた（exit ≠ 0） | `candidate.state: skipped`・`run_failed` | `verify_source_not_passed`（prefetch は A の終わりで） | なし |
| A が x64-vnni でない・kernel を報告しない | `int8_kernel_*` | `verify_source_candidate_skipped`（理由つき） | なし |
| A の包みが候補を送らない・足りない・時刻が外れる | `no_draft`・`objects_missing`・`event_time_out_of_range` | 同上 | なし |
| R2 に書けない・バケットが無い | `r2_failed`・`no_bucket` | 同上 | なし |
| A の要約に判定がある（古い image・誤り） | `gate_verdict_present` | 同上 | なし |
| 候補の目録・run の目録が変えられた・別の T | — | `verify_source_invalid`・`verify_source_mismatch`・`verify_source_kernel`（start は 409 で何も書かない） | なし |
| V が落ちた・起動しない・判定なし | — | V の版は skipped（`run_failed` など）か無い | なし。同じ候補に V だけ起こし直せる（候補は消えず、start は A の目録と候補だけを読む） |
| V のゲートが fail | — | V の `gate.json` の failures・`first_failed`（どの関門か） | なし |
| A が依頼の 30 分を過ぎても終わらない | — | `verify_wait_timeout`（A の start + 30 分） | なし |
| V が A の候補と違うバイトをゲートにかけた | — | `candidate_mismatch` | なし |

- **待ちの上限（D-57-3 と合わせる）**: 組にした A は依頼に答える run で、依頼は 30 分で失敗にして知らせる（D-57-3 ★a）。候補の V の待ちの期限は **A の start + 30 分**（`VERIFY_CANDIDATE_REQUEST_MS`）、ただし V の start から 5 分（A が現れるまで）+ 4 分 + 30 分 = 39 分（`VERIFY_CANDIDATE_WAIT_MAX_MS`）を超えない。V の ceiling は待ちの間 39 + 45 = 84 分（ほかのどの形の 90 分より短い）。30 分を過ぎた判定は依頼にはもう役に立たない（見るだけ）。A 自身の上限（90 分）と、候補でない V・ほかの形の上限は変えない。
- **変わらないもの**: 組にしない A（`gate` に `mode` が無い）、publish・ingest・replay、前半の verify と #1044 の prefetch は、記録・env・目録・要求・alarm・ceiling がバイト単位で今と同じ（`verifyPeek` の答えも `candidate` の欄は候補の A のときだけ付く。今のテストは書き換えずに通る）。ゲートの中身・公開の基準・Publisher の受け方（PR-e）は変えない。
- **L2（実機）**: 同じ依頼で 3 つを比べる。(1) A だけ（組にしない A: 依頼の始め → A の要約 = A の判定）、(2) 今の二重（A がゲート、prefetch の V が A の版をかけ直す: 依頼の始め → V の要約）、(3) 移した形（候補の A + `verify_source: "candidate"` の prefetch の V: 依頼の始め → V の要約）。時刻は A・V の `/status`（`startedAt`・`verifyWait` の `source_summary_seen_at`・`summary_at`）と run の目録から取る。目標: (3) − (1) が 5〜15 s の見込み（未実測）。
- **まだ確かめていないこと**: 本物の Cloudflare での (3) の時間、候補の upload（最大 4 ファイル）の時間、`/v1/candidate/*` の R2 の書き込みの失敗の率。

#### 19.7.5 prod の publish の仕事（#1058、本番は閉じたまま）

V の版が合格したあと、本番向けに登録 → commit → 切り替えへ進む仕事を `apps/api/src/publisher/prod-publish.ts`（`runProdPublish`）に作った。**本番の channel は閉じたまま**で、この PR では開けない。src のどこからも呼ばれない（route・queue・alarm・修復・ロールバックのどれも呼ばない。`prodClosed1054.test.ts` で固定）。

- **段取り**: `enqueue_container`（prod の publish、依頼の id）→ `claim` → App の token（`contents: write`、新しい job 名 `prod_publish`）→ 前の試みの行方の分からない commit を develop で探す（`ref_observed`）→ `proveVerifyProvenance`（#1054）→ T が prod の cursor の子孫 → `proveProdFreshness`（D-57-23）→ T と比べて変わったファイル（blob と **mode**）→ `register_version_internal`（`verify_provenance`・空の `aggregates_unverified`・`prod_freshness`）→ X（親は T の 1 つ）→ ledger → object と目録を **prod の R2**へ（create-only、読み直し）→ `prepare_commit` → develop を fast-forward（`force: false`、ref は作らない）→ `ref_updated` → `flip`（claim の epoch で CAS）→ `done`。
- **影の仕事と共有するもの**: DO の op と状態の機械はそのまま。commit の順番は影の `commitVersionToShadow` の中身を `commitVersionWith` に出して共有した（影は今まで通り再適用 5 回、prod は 0 回: ゲートは T そのものを見たので、develop が動いたら作り直す）。変わったファイルの判定・T の配るファイル・祖先の確かめは `shadow-build.ts` の関数をそのまま使う。新しいのは証・prod の R2・develop の client（`prod-commit.ts`）だけ。
- **信頼の言い方の訂正（D-57-31）**: #1054 で「Container の言葉は証拠にしない」と書いたのは不正確だった。証拠にしないのは **A の言葉**（外のデータを読んだ生成の run の要約・判定の欄・集計）。**V の判定と V が作り直した集計は、image のコードの出力として信じる**（image を信じるのと同じ範囲）。仕事が DO の記録だけから確かめるのは、その版が本当に V のもので、A の DO が中身で名指した候補を V がかけたこと。`rules.ts`・`prod-provenance.ts` の説明も同じ言い方に直した。
- **#1055 の review の low**: (1) 外への書き込みの直前（`prepare_commit`、develop の ref を動かす前の最後の DO の段）にも、時刻の部分を含めて証の規則を確かめ直す（依頼から 30 分以内・依頼が失敗済みでない）。(2) 同じ証を別の依頼に使えない: 別の依頼の版がすでに持つ V の run（または同じ A）なら 409 `verify_proof_reused`（証には V の run が入っている）。(3) 縮み・変わったファイルの判定（`proveVerifyProvenance` の変わったテーマ）で mode も比べる。(4) 集計の食い違いは仕事が `job_failed` の知らせで必ず伝える（下の表）。
- **同じ依頼の二度目**: 公開済みなら `already_published`、失敗済みなら `request_already_failed`。どちらも何も書かず、知らせを足さない。同時に 2 つ動いたら、後のほうは `claim` が `busy` で何も書かない。

**状態と途中で落ちたとき**（「書いた」は外への書き込み。落ちる = 仕事が止まり、DO の記録がその手前のまま）:

| 手前の状態 | 落ちたところ（外は書いた・DO はまだ） | 残るもの | 続き（前へ進む道） | 知らせ |
|---|---|---|---|---|
| 依頼を記録・claim 済み | 証を作る前・作る間（何も書いていない） | lease つきの item | lease が切れて item は pending に戻る。同じ依頼でもう一度呼べば続きから。呼ばれなければ依頼から 30 分 + lease（45 分）で tick が item と依頼を失敗にする | `prod_request_expired` を 1 回 |
| 版を登録（built） | X を作った・ledger の前 | 届かない commit object（ref から辿れない） | 次の試みで新しい版の id と X′。古い版は使われない | 次の試みの結果に従う |
| ledger 済み | object と目録を prod の R2 に書いた・`prepare_commit` の前 | 参照されない目録、中身で名付けた object（次の試みが使い回す） | 次の試みが新しい目録を書いて進む。`prepare_commit` が断れば版を諦め item は失敗 | 断れば `job_failed`（`prod_publish:<理由>`） |
| `prepare_commit` 済み（committing） | develop を動かした・`ref_updated` の前 | develop の X、DO では committing | 次の claim の `unresolved_commits` → `ref_observed` で committed。同じ依頼の登録は `prod_version_in_flight` で待ち（defer）、修復の alarm が証を確かめ直して flip し依頼を公開済みにする。tick がその item を done で閉じる | 修復の知らせ |
| `ref_updated` 済み（committed） | flip の前 | committed の版 | 同上（修復が flip。flip が断れば仕事は retry、次は `prod_version_in_flight`） | 同上 |
| flip 済み | `done` の前 | 公開済みの依頼と pending でない item | lease が切れて pending に戻っても、tick が依頼の公開を見て done にする | なし（flip が伝えた） |

**断ったとき**（どれも item を失敗にし依頼も失敗、`job_failed` を 1 回。二度目の呼び出しは `request_already_failed` で知らせを足さない。「何もしなかった」が成功に見える答えは無い: `ok: true` は flip だけ）:

| 断り | どこで | 外への書き込み |
|---|---|---|
| `verify_aggregates_mismatch` ほか証の規則（`verify_*`） | `proveVerifyProvenance`（DO も登録で確かめる） | なし |
| `verify_proof_reused` | 登録 | なし |
| `cursor_regress`・新しさ（`tip_*`）・`verify_theme_mismatch`・`theme_held` | 登録の前 | なし |
| `verify_request_expired`・`verify_request_failed` | `prepare_commit`（develop の前） | 届かない X、参照されない目録だけ |
| `not_fast_forward`（develop が T の後に動いた） | develop の ref | なし（ref は動かない）。新しい build が要る |
| V の記録がまだ（`manifest_missing` など） | 証 | なし。item を返す（retry、3 回まで） |

**本番を開けるときに変える場所**（この一覧の外は変えなくてよい。どれも review する PR で、env・secret・依頼では開かない。**最初の公開の段の実際の開け方は §19.8.11**: 1・2 は公開の仕事だけの別の定数にし、4 は閉じたまま）:

1. `apps/api/src/durable/publisher-object.ts` の `STAGE3_CHANNELS`（DO が prod の op を受ける）。
2. `apps/api/src/publisher/prod-publish.ts` の `deps.channels` の既定（今は `STAGE3_CHANNELS`）。`prod-commit.ts` はこの値を受け取るだけ。
3. 仕事を呼ぶ入口を 1 つ作る（今は無い）: V の合格を受けて `runProdPublish` を呼ぶ所（pipeline の V の終わり、または運用者の job の route）。入口の認証と、依頼の id・V の slot・run・版の鍵を DO の記録から渡すこと。
4. `apps/api/src/routes/publisher-pointer.ts` の `POINTER_READ_CHANNELS` と Pages Function（`serve.ts`・`preview.ts` の `shadow` の決め打ち）を prod に開く。
5. `apps/api/wrangler.jsonc` の `PROD_RELEASES_BUCKET` が本番で bind されていること、GitHub App が develop を fast-forward できること（branch の規則）を確かめる。
6. テスト: `prodClosed1054.test.ts`（閉じていることの固定、全体）、`prodPublish1058.test.ts` の最初の describe、`app-config.test.ts` の job 名。開いたことを固定するテストに置き換える。
7. 開く前に別の PR で要るもの: prod のロールバックの仕事と Vr の規則（D-57-38）、L1・L2 の実測（§19.5）、本番の Container の channel の許可（オーナー）、develop の動きへの手当て（D-57-39 ★ c ＋ b）。仕事を呼ぶ入口（3.）は `runProdPublish` ではなく `driveProdPublish` を呼ぶ（#1065）。

**入れていないもの**: prod のロールバックの仕事と Vr の規則（D-57-38）。影の仕事・取り込みと再生の比較・streak・GitHub の公開の経路・今ある記録は変えていない（影の commit の順番は共有の関数を通るだけで、要求の本文は今と同じ）。

#### 19.7.6 G8 の vitest worker の数（#1061）

- **今までの数**: G8 の `vitest run` に worker の数の設定はなく、vitest 4 の既定 `max(cpus − 1, 1)` で回っていた。image の node 24 の `os.availableParallelism` は CPU の affinity と cgroup の上限（libuv 1.49 以降）の小さい方なので、standard-3（2 vCPU）では 2 − 1 = **1 worker**。Container のログ（`container-gate: compute …`）は stderr だけで記録に無く、手元からも読めないため、実機の値は直接は見ていない。2 CPU に絞った runner（#1057）と同じ cgroup の CI（下）で 1 になること、実機の G8（44.6〜49.3 s）が 1 worker の runner の値と同じ高さであることから判断した。
- **変えたこと（Container のゲートだけ）**: wrapper の spawner が、G8 の data test のコマンド（`dataOnlyTestCommand` と完全に同じ形のものだけ）の env に `VITEST_MAX_WORKERS` を足す。数は使える CPU = `min(availableParallelism, cgroup の上限)`（v2 `cpu.max`、v1 `cfs_quota_us/cfs_period_us`、切り捨て）で、上限は 4（`GATE_VITEST_MAX_WORKERS`）。cgroup が読めない・形が違う・使える CPU が 2 未満のときは何も足さず、今と同じ vitest の既定になる。ほかのコマンドには足さず、親の env の値も渡さない。回すテスト・コマンドの引数・順（egress を締めた後・候補の木の上）・合格の条件（終了コード、G9 の no-skip）は変えない。GitHub の経路（promote の spawner）は触っていない。
- **記録**: 計算の行に `vitest_workers=<数> from=cgroup|vitest`、run の要約に `timing.gate_vitest_workers`（`@paperpilot/core/run-timing`。古い Worker の parser は知らない鍵を落とすだけで、要約は断られない）。
- **CI での確かめ（使い捨ての branch、削除済み）**: 本物の image の Container ゲート（`containerGateSmokeCli`、publish の形、この commit の木）を `--cpus=2 --cpuset-cpus=0,1 --memory=8g`（`cpu.max` = `200000 100000`、standard-3 と同じ）で、新しい image と「worker の数を出さない」ようにだけ変えた image を交互に回した。run 52235645490（2 runner × 各 5 組）と 52237661583（固定の event time、2 runner × 各 3 組）。

| runner | G8（今: 1 worker） | G8（2 worker） | 差（中央値） | ゲート全体の差 |
|---|--:|--:|--:|--:|
| 52235645490 #1 | 34.8〜35.4 s | 20.8〜21.0 s | −14.3 s | −14.3 s |
| 52235645490 #2 | 51.8〜54.9 s | 39.7〜41.7 s | −13.5 s | −13.4 s |
| 52237661583 #1 | 37.0〜37.5 s | 25.2〜25.9 s | −11.6 s | −12.3 s |
| 52237661583 #2 | 47.2〜47.7 s | 34.0〜34.9 s | −13.3 s | −13.1 s |

- 2 worker の 16 回はすべて pass、毎回 45 ファイル・979 本（core 432・api 93・web 184・pipeline 270）がすべて合格、skip 0。固定の event time の 12 回（新 6・今 6）は `tree`・`files_sha256` がすべて同じ。
- メモリ: Container の cgroup の `memory.peak`（page cache 込み）は 2 worker で最大 1.89 GiB（anon 最大 1.05 GiB）、1 worker で 1.50 GiB。上限の 4 worker（`--cpus=4`）でも 1.94 GiB。standard-3 の 8 GiB に対して十分に小さい。OOM kill は 0 回。
- 並べて壊れないこと: 繰り返しのほか、G8 の 45 ファイルを読んで、決まった port・決まった一時ファイルの場所が無いこと（一時の場所はすべて `mkdtemp`）を確かめた。env・cwd は process ごとのもので、別の worker（vitest の forks では別の process）の間では混ざらない。
- 落ちたときは不合格のまま: worker を SIGKILL（OOM killer が送るもの）・abort で落とす、テストの無いファイル、の 3 つで G8 のコマンドが 0 以外で終わることを、Container の spawner そのもので試験に固定した（`gateVitestWorkers1061.test.ts`）。
- **実機の A/B（まだ）**: worker の数は image で決まるので、A と B の入れ替えには配備が要る。同じ T にするため `gate.code: "tree"`（G8 の env を決める spawner はどちらの形でも wrapper の側）で T を 1 つの commit に固定し、standard-3・(3) の形・quick の引数で、(1) 今の image で A を 2 本 → (2) この PR の image を配備して B を 2 本 → (3) 交互にするなら前の image を配備し直して A を 2 本、の順。配備の直後の最初の start は数えない。`gate_stages_ms.G8`・`gate_verdict.ms` を比べ、計算の行か `timing.gate_vitest_workers` が A = 1・B = 2 であること、判定が同じことを見る。`tree`・`files_sha256` は event time（CLI の終わり）で変わるので、実機では一致を見ない（一致は CI の固定の event time で確かめた）。

#### 19.7.7 途中で止まったとき・やり直しの道（#1065、#1060 のレビュー、本番は閉じたまま）

#1060 の Opus レビュー（PASS）が「prod を開ける前に必須」とした 4 点と、残りのテスト・mutation を入れた。どれも今の本番には影響しない（仕事も driver も src のどこからも呼ばれない。影の要求の本文・op の順番・記録・知らせは今と同じ）。

- **答えの分からない develop の更新**（GitHub の 5xx・切断・読めない 2xx）: 再適用なし（prod）の `commitVersionWith` は版を捨てず `committing` のまま `ref_update_unknown`（retryable）を返し、仕事は `defer`（試しの回数に数えない）。次の claim の `ref_observed` で、develop にあれば committed（修復が切り替え、依頼は公開）、無ければ捨てて（lease が違う）作り直す。影は今まで通り捨てる（再適用 5 回の場合は変えていない）。前は捨てたため、X が develop にあるのに依頼が失敗・`job_failed`・宙に浮いた prod の rebuild になった。
- **commit 中の版を時刻より先に見る**: (1) `claim_request` の答えに、その依頼の commit 中・commit 済みの版（`in_flight`）を返す。仕事は `ref_observed` の後、commit 済みか develop で見つかれば、証を作る前に `prod_version_in_flight` で待つ（job の側の証も 30 分を見るため、DO の順番だけでは足りない）。(2) DO の登録も、`prod_version_in_flight` を証の規則（30 分を含む）より先に見る。28 分で develop を動かして落ち、31 分にやり直した場合は待ちになり、修復が X を公開する（失敗の知らせ・failed→published の揺れが無い）。
- **片付かない commit 中の版の知らせ**: tick が、prod の Container の版で `committing` のまま「依頼の 30 分 + lease（45 分）」を過ぎたものを、版ごとに 1 回 `prod_commit_unresolved` で知らせる（版の行の `unresolved_alerted_at`）。状態は変えない（tick は GitHub を読めない）。前への道は次の prod の claim の `ref_observed`（driver が仕事を起こす）。影の版・Container でない版は見ない。
- **自分の依頼だけを取る**: 内部の op `claim_request {channel: "prod", kind: "publish", request_id}`（`PUBLISHER_OPS` に入れない）。その依頼の印のついた prod の publish の item だけを lease する。ほかの的は 400（`claim_target_not_prod`・`bad_claim_target`）、channel が閉じていれば 400 `channel_not_allowed`（今の DO の既定）。§4.2 の順は守る: 先にかけられるロールバックがあれば `rollback_first`、lease は 1 つ（`busy`）、まだかけられない（`not_before`・hold）は `target_not_ready`。前は全体の `claim` で FIFO の先頭（影の依頼）を取って `defer` し、その item の 30 分の defer の上限を食い、自分の item は 45 分で失効した。
- **もう一度起こす仕組み**: `driveProdPublish`（`prod-publish.ts`）。同じ依頼の仕事を、後回し（`retry`）・待ち（`deferred`）・claim の待ち（`busy` など）の間だけ、60 s（DO の defer の待ち）ごとに起こし直し、終わり（公開・失敗・閉じている・既に終わった依頼）か「依頼の 30 分 + lease」で止める。自分の状態・知らせを持たない: 終わりの知らせはどれも DO のもの（断り = `job_failed` 1 回、30 分の待ち = `code_drift_timeout` 1 回、あきらめ = tick の `prod_request_expired` か `prod_commit_unresolved` 1 回）で、終わった依頼をもう一度起こしても `already_published`・`request_already_failed` で知らせを足さない。結果は最後の 1 回の答えで、`ok: true` は最後の 1 回が切り替えたときだけ。仕事と同じく誰からも呼ばれない（`prodClosed1054.test.ts` の固定に `driveProdPublish`・`prodPublishRerunnable` を足した）。
- **目録の出どころ**: prod の目録に `publisher_provenance`（V と A の run・slot・目録の鍵と sha256、T、`files_sha256`、V の判定の時刻）を残す。印（`verify`）ではない（印のある目録は今まで通り登録しない）。DO の行は 30 日で消えるが、版がどの確かめの run から来たかは目録に残る。どの規則も読まない。
- **tick の「公開済み」**: 依頼を公開した版が prod の版のときだけ item を `done(published)` にする（依頼の id は channel をまたいで同じ名前空間）。
- **本番の束に入っていないこと**: CI の `Production Worker bundle (wrangler deploy --dry-run)` が、出力の束に prod の仕事・driver・develop の client だけが持つ文字列（`prod_publish_other_item`・`prod-publish-driver`・`the prod commit client`）が無いことを確かめる（import の書き方によらない）。その文字列がそれぞれの持ち主のファイルにだけあることはテストで固定した。

**状態と途中で落ちたとき（#1065 の後。§19.7.5 の表のうち変わった行）**:

| 手前の状態 | 落ちたところ | 残るもの | 続き（前へ進む道） | 知らせ |
|---|---|---|---|---|
| 依頼を記録・claim 済み | 証を作る前・作る間（DO の呼び出しが投げた） | lease つきの item | driver が生きていれば、lease の切れた後に `claim_request` で同じ item を取り直して続ける。Worker ごと止まって誰も呼ばなければ tick が 45 分で依頼を失敗にする | 後者だけ `prod_request_expired` を 1 回 |
| `prepare_commit` 済み（committing） | develop の更新の答えが分からない（5xx・切断） | committing の版（捨てない）、develop に X があるかもしれない | 仕事は待ち（`defer`）。次の claim の `ref_observed`: develop にあれば committed → 待ち → 修復が切り替え → 依頼は公開。無ければ捨てて作り直す | なし（公開まで行けば修復の知らせ） |
| `prepare_commit` 済み（committing） | develop を動かした・`ref_updated` の前（落ちた） | develop の X、DO では committing | 次の claim（30 分を過ぎていても）: `in_flight` と `ref_observed` で committed を見て、証の前に待ち → 修復が切り替え | なし。誰も claim しなければ 45 分で `prod_commit_unresolved` を 1 回 |
| flip 済み | `done` の前 | 公開済みの依頼と leased の item | lease が切れて pending に戻ると、tick が（prod の版の公開を見て）done にする | なし |

**断ったとき**の表（§19.7.5）は変わらない。`ref_update_unknown` は断りではなく待ちになった。

**develop の動き（D-57-39、この Issue では作らない）**: T は A の起動の時に決まり、prod は再適用しない（ゲートは T そのものを見た）。A の起動から develop の更新まで（公開の窓、5〜10 分の見込み）に develop が動くと `not_fast_forward` で依頼は失敗し `job_failed` が出る。2026-12-28（develop の先端 c765d148）に `git log --first-parent origin/develop` から数えた（1 回の動き = first-parent の 1 commit。PR の中の commit は数えない。7 日の全 commit は 478 件 = 1 日約 68 件で、develop の動きは 120 回 = 1 日約 17 回）。「窓 w 分に動く」は、窓の始まりを一様に取ったとき (s, s+w] に動きがある割合:

| 期間 | 区分 | 動き | 1 日 | 5 分 | 10 分 | 15 分 |
|---|---|---|---|---|---|---|
| 7 日 | すべて | 120 | 17.1 | 5.9% | 11.6% | 17.1% |
| 7 日 | bot（Actions のデータの commit） | 1 | 0.1 | 0.0% | 0.1% | 0.1% |
| 7 日 | オーナーのマージ | 119 | 17.0 | 5.8% | 11.5% | 16.9% |
| 7 日 | ゲートの入力（`data/published`・`data/config`・`schemas`・ずれの集合）か公開のテーマのファイルに触れる | 77 | 11.0 | 3.8% | 7.6% | 11.4% |
| 7 日 | うち公開のテーマのファイル（`data/published/themes/`） | 1 | 0.1 | 0.0% | 0.1% | 0.1% |
| 7 日 | どちらにも触れない（docs・CLAUDE.md・web・workflow・ずれの集合の外のコード） | 43 | 6.1 | 2.1% | 4.1% | 5.9% |
| 30 日 | すべて | 286 | 9.5 | 3.2% | 6.0% | 8.6% |
| 30 日 | bot | 26 | 0.9 | 0.3% | 0.6% | 0.9% |
| 30 日 | オーナーのマージ | 260 | 8.7 | 2.9% | 5.5% | 7.8% |
| 30 日 | ゲートの入力か公開のテーマのファイルに触れる | 182 | 6.1 | 2.1% | 4.0% | 5.8% |
| 30 日 | どちらにも触れない | 104 | 3.5 | 1.2% | 2.3% | 3.3% |

7 日のゲートに触れる 77 回のうち、データ・`schemas` は 1 回だけで、76 回はずれの集合のコード（25 回は apps/api のファイルだけ: G8 が流す apps/api のテストの閉包に入るため。51 回は pipeline・packages・lock）。今の 1 週間はオーナーのマージ（このレーンの PR）がほぼ全部で、30 日では bot の data の commit が 1 日約 1 回。

| 案 | 内容 | 10 分の窓で失敗する割合（7 日 / 30 日） | 長所 | 短所 |
|---|---|---|---|---|
| a. 今のまま | `not_fast_forward` で失敗・`job_failed` | 11.6% / 6.0% | 作るものが無い | 公開の 10 件に 1 件が失敗の知らせ。オーナーが動いている日ほど多い |
| b. 作り直しだけ | 新しい先端 T′ で V をもう一度（1 回まで、依頼の 30 分の内） | ≈ 0.4%（2 回目の窓 5 分でまた動く割合 3.8% × 11.6%）。ただしずれの集合を変えたマージの後は image の配備まで `code_drift` で待つ（D-57-4、10〜30 分）ので、30 分に収まらないことが多い | 安全は今と同じ（ゲートが T′ を見る） | V の Container 1 回分の時間（2〜4 分）と費用。コードのマージの後は助けにならない |
| ★ c. 親 T′ を受ける | `T..T′` がゲートの入力（`data/published/**`・`data/config/**`・`schemas/**`・ずれの集合）にも公開のテーマのファイルにも触れないときだけ、X を T′ の上に作り直す（影の再適用と同じ形、V は回さない）。仕事が GitHub の compare（300 ファイルで切れたら断る）で確かめた証を内部の op で渡し、DO が登録・flip・修復で確かめ直す | 7.6% / 4.0%（失敗が約 1/3 減る）。b と組むと ≈ 0.3%（データだけの動きの後） | 待ちも Container も足さない。固定の形（D-57-31）ではゲートが読むのは T の `data/`・`schemas/` とずれの集合だけなので、それに触れない差では同じ判定・同じ集計になる | 新しい証と DO の規則（compare の切れ・名前の変更・mode も見る）。ずれの集合が今は apps/api のテストまで含むので、コードのマージの大半は助けない |
| d. 静かな窓 | prod の item が lease を持つ間、mergeq（`paper_mergeq.sh`）が develop へのマージを最大 10 分待つ | オーナーのマージ分が消え 7 日で ≈ 0.1%（bot だけ） | 安く、今の 1 週間の主な原因に効く | 守るのは mergeq を通るマージだけ（GitHub の画面からのマージ・bot は通らない）。公開の速さの代わりにマージを待たせる |
| e. 速いやり直し | driver が `not_fast_forward` の後に同じ V で起こし直す | a と同じ | — | T が決まっているので何度やっても `not_fast_forward`。意味が無い（c か b が要る） |

**★ c（そのうえで b を 1 回）**。c は安全を落とさず（ゲートが読まない差だけを受ける）、待ちも費用も足さずに失敗の約 1/3 を消す。残りのうちデータだけの動き（bot の data の commit）は b の 1 回で拾える。コードのマージで残る分（7 日で 7.6% のほとんど）は、ずれの集合の作りを狭める（apps/api のテストを G8 の閉包から分ける）か d を足すかを、prod を開ける前に実測して決める。それまでの失敗は今のまま `job_failed` で 1 回知らせる（driver は `not_fast_forward` を起こし直さない）。作るのは prod を開ける前の別の PR。

**入れていないもの（#1065）**: prod のロールバックの仕事と Vr の規則（D-57-38）、prod の rebuild の仕事（修復が supersede した prod の版の rebuild の item は、今は誰も実行しない）、prod の ledger の毎日の検査（`prod_commit_unresolved` は tick の知らせだけ）、c・b・d の実装。

**#1066 のレビューの low の直し（#1067 の前半、本番は閉じたまま）**:

- **作り直すのは「develop に無い」と決まったときだけ**: 同じ依頼の版が commit 中・commit 済みのとき、仕事はその回の `ref_observed` が `abandoned`（develop に無いと確かめて捨てた）と答えたときだけ証を作り直す。答えが `committed`・`already`・`committing_young`・無い・断られた、確かめそのものが失敗した（GitHub の 5xx・DO の答えが無い）は、どれも `prod_version_in_flight` で待つ。前は確かめの失敗が `retry`（試しの回数に数える）になり、3 回で依頼を失敗にした（X が develop にあるかもしれないのに）。
- **待ちの 30 分で失敗にしない**: `defer` は、prod の印つきの publish の item で同じ依頼の版が commit 中・commit 済みなら、待ちの合計が 30 分を越えても item を失敗にしない（`code_drift_timeout` を出さない）。前への道は今まで通り、commit 済みは修復、commit 中は次の claim の `ref_observed`。片付かなければ tick の `prod_commit_unresolved`（1 回）と driver の 45 分。
- **若い commit 中の版は捨てない**: `prepare_commit` が prod の版を commit 中にした時刻（`committing_at`）から 5 分（`PROD_ABANDON_MIN_AGE_MS`）より若い版は、別の lease の `ref_observed` が develop に無いと見ても捨てない（`committing_young`、仕事は待つ）。答えの失われた更新がまだ着いていない・読みが遅れている場合に、作り直しで同じ依頼の X が 2 つになる（後の方は `not_fast_forward`）のを防ぐ。lease（15 分）の後の普通の claim では当たらない。`committing_at` の無い古い行は `created_at` で数える。
- **捨てた後に着いた commit**: prod の台帳で「develop に無い」と確かめて捨てた commit（`not_on_ref`）を、台帳の行から 24 時間（`PROD_LANDING_WATCH_MS`）は prod の claim の `unresolved_commits` に入れ直す。仕事が develop で見つければ `markOnRef` が今まで通り作り直しを積み、`prod_abandoned_commit_landed` を版ごとに 1 回知らせる。24 時間の後は毎日の検査の `abandoned_commit_on_ref` が見る（develop も検査の範囲）。影は変えていない（今まで通り 1 回で決めて渡さない、#958）。
- **driver の答え**: `ProdPublishDriveOutcome.request` に依頼の行方（`published`・`failed`・`open`・`not_recorded`）を足した。修復が公開した後の最後の回は `ok: false, error: already_published, request: published`。`ok` は「この回が切り替えた」のまま（何もしなかった回を成功にしない）で、依頼の側は `request` で読む。
- **束の確かめ**: CI の `Production Worker bundle` は 3 つの文字列を `--outdir` 全体（`grep -r`）で探す。

#### 19.7.8 prod のロールバックの仕事と Vr の規則（#1067 の後半、D-57-38・D-57-40、本番は閉じたまま）

**決めること**: 本番を前の公開版 Vp に戻すとき、develop へ前向きに書く Vr を何で認めるか。ロールバックは新しいデータを作らない（ゲートに掛けるものが無い）。prod の Container の道は閉じたまま。

| 案 | Vr の中身 | 証 | 集計（D-57-21） | 速さ・道 | 戻せない場合 |
|---|---|---|---|---|---|
| ★ a. Vp のバイトそのもの | 配るファイル全部 = Vp | DO が Vp の行に固定した `files_sha256`。仕事が Vp の目録と object を prod の bucket から読み直して照らし、DO が Vr の目録を同じ値と比べる | Vp のもの（公開のとき確かめ済み） | Worker と GitHub だけ、数秒 | 戻すテーマと集計の外に違い（後の別テーマの公開・bot の commit）→ `stuck`、知らせる |
| b. テーマだけ Vp、集計は T | テーマ = Vp、集計 = T | テーマは a と同じ | 悪い版の集計のまま（食い違う） | 同じ | 少ない |
| c. テーマだけ Vp、集計は Container | テーマ = Vp、集計 = V の run | V の規則（D-57-31） | V が作る | prod の Container（閉じている）と数分 | 少ない |
| d. テーマだけ Vp、集計は Worker | 同じ | Worker の計算 | Worker が作る | 57 MB を読む（D-57-32 の b） | 少ない |

**★ a を採る**（D-57-40）。理由: Vr は「prod が前に配っていたバイト」そのものになり、証は DO が書いた記録だけ（Container の言葉を読まない）。集計も同じバイトなので D-57-21 を満たす。b は集計が嘘になる、c は急ぎの道を閉じた Container に頼る、d は大きさの保証が無い。a で戻せないのは「悪い版の後に別のテーマが公開された・bot が配るファイルを変えた」場合で、そのときは止まって知らせる（後から来たものを巻き戻さない）。**オーナーの選び（記録）**: その場合に 1 テーマだけ戻したいなら c が要る。今は一番安全で元に戻せる a を採り、c は要ると分かってから別の PR にする。

**規則（DO、`rules.ts`）**:

- prod（影でない）のロールバックの版は、Container の判定（gate）ではなく証 `rollback_evidence`（`prod-rollback-evidence/v1`: `rollback_id`・`to_version_id`・`to_manifest_key`・`to_files_sha256`・`base_tip`）で縛る。内部の op `register_version_internal` だけが受け取る（公開の `register_version` は 400 `internal_proof_field`）。無ければ 409 `rollback_evidence_required`。
- `prodRollbackEvidenceProblem`: 記録が `reverting` でこの item のもの、証の記録と Vp が記録のもの、`base_tip` が登録の T、Vp が公開済み（`flipped_at` と目録があり、固定した digest がある: publish は合格した gate の `files_sha256`、前の Vr は自分の証）、目録の鍵と digest が Vp の行と同じ。登録・`prepare_commit`・flip で確かめる。`prepare_commit` は Vr の目録の digest が `to_files_sha256` と違えば 409 `rollback_bytes_not_target`。
- **悪い版の名指し（prod だけ）**: Vp の後に flip した版が 2 つ以上で `bad_version_ids` が無ければ、`rollback` は 409 `bad_version_ids_required`（`versions` に版・種類・テーマ。何も書かない）。名指しから外した版は記録の `kept_version_ids` に残り、仕事はそのテーマのパスを戻さず `stuck`（理由に版の id）。同じテーマを悪い版と良い版の両方が変えていても同じ。Vp と同じ digest の版（前の Vr）は失うものが無いので数えない。影は今まで通り「後の版は全部」。
- **指し先が先に動く**: `rollback` が答えた時点で、Vp より後の版は悪くないものも含めて読み手から見えなくなる（計画の `hidden_from_readers`）。
- 仕事の lease は `claim_request`（`kind: "rollback"`、内部の op、prod だけ）で自分の item だけを取る。待ちの間は `target_not_ready`、ほかの lease があれば `busy`。ほかの channel の item には触れない。
- prod のロールバックの終わりの知らせは `rollback_stuck` の 1 件だけで、理由を本文に入れる（`job_failed`・`code_drift_timeout` は出さない）。影は今まで通り。
- Vr は今まで通り修復では切り替えない（条件 5）。修復が取りやめるときも、prod の Vr には作り直し（rebuild）を積まない（Vp のバイトは公開済みで、作り直すものが無い）。集計の信頼の規則（D-57-21）は Vr には掛からない（集計は Vp の公開済みのバイトで、digest の一致で確かめる）。影の Vr は今まで通り（gate、`rollback-run.ts`）。

**仕事（`prod-rollback.ts`、`runProdRollback`）**: 状態の機械は影のロールバックの仕事（A5 で練習済み）と同じ: `rollback`（運用者、指し先がすぐ Vp に戻り `*` の hold）→ 仕事: 内部の op `prod_rollback_inspect`（読むだけ）→ Vp の証を読む → `claim` → `ref_observed` → 計画 → `done(stuck | held)`・`done_internal(unchanged)`・Vr を commit → flip（記録と hold が閉じる）。

- **始め方**: 運用者だけ。入力 `{channel: "prod", rollback_id, apply?}`。既定は**確かめだけ**（dry run: DO・prod の bucket・GitHub を読むだけ、read の token、答えは `ok: false, stage: "dry_run"` と計画。成功とは読めない）。cursor・新しさ・object のバイトも `apply` と同じに確かめる。`apply: true` のときだけ書く。`rollback_id` の代わりに `to_version_id`（と `bad_version_ids`・`slug`）を渡すと、**始める前**の計画を答える（指し先は動かない。`rollback` が断るものは同じ code で断る。`apply` は `preview_never_applies`）。
- **計画**: T（develop の先端）と Vp の配るパスを全部比べる。戻すテーマ（記録の `slug`、無ければ悪い版のテーマ）と集計は Vp のバイトに戻す。ただし集計は、T のものが Vp か一番新しい悪い版と同じときだけ（ほかの人が変えていれば `stuck`）。テーマのファイルも同じ（§19.7.9）。戻すテーマで Vp に無いファイル（悪い版が足した）→ そのテーマを `held`（人の PR で消す、D-57-16）。監査済みテーマの `lineage.json` → `stuck`。Vp にあって develop で消えた → `stuck`。それ以外のパスの違い → `stuck`（後の別テーマの公開・bot の commit を巻き戻さない）。違いが無ければ `unchanged`。
- **develop は fast-forward だけ**: Vr は `[T]` の 1 親、`PATCH` は `force: false`（prod の commit の client、#1058）。
- **GitHub が公開した版（最初の Cloudflare の公開より前）へは戻せない**: DO の行が無いので `rollback` が断る（行があっても固定した digest が無ければ `target_not_published`）。その版へ戻すのは git（develop の revert）。予備は `pages-rollback.yml`（runbook、D-57-46）。

**状態と途中で止まったとき**:

| 状態・止まった所 | 起きること |
|---|---|
| prod が閉じている（今） | 仕事は DO・R2・GitHub を呼ぶ前に `prod_channel_closed`。DO は `rollback`（400 `channel_not_allowed`）・`prod_rollback_inspect`（409 `channel_not_allowed`）を断る |
| 二重の起動 | 先の仕事が lease を持つ間は `rollback_running`（何も書かない）。`claim` が別の item を渡したら `defer` して `claimed_another_item` |
| Vp の目録が固定した値と違う・無い | `stage: "evidence"`（claim の前、何も書かない） |
| hold | `rollback` が `*` を置く。publish は待つ。Vr の flip（か `unchanged`・`stuck` の後の運用者の手順）で外れる |
| `register` の前・`ledger_created` の前・`prepare_commit` の前で停止 | develop は動いていない。lease が切れた後の次の呼び出しが新しい Vr を作る（develop への書き込みは 1 回） |
| develop の更新の後、`ref_updated` の前・flip の前で停止 | 次の呼び出しの `ref_observed` が Vr を develop で見つけ `committed` にする。flip はその lease の仕事だけ（修復もしない、条件 5）なので、次の仕事は develop をそのまま計画し、develop が既に Vp のバイトを配るので `unchanged` で記録を閉じる（2 つ目の commit は作らない。指し先は Vp のまま、配るバイトは同じ）。そのとき自分の Vr を `superseded` にして id を記録の `revert_version_id` に残す。その前に alarm が走っても rebuild は積まない |
| 上と同じ所で停止し、その後 develop で別テーマが変わった | `done(stuck)` は 409 `stuck_after_commit` なので `done(failed)` に断ったパスを載せる。記録（`stuck_refusals`）と 1 件の知らせに残る。出口は `stuck` と同じ |
| `prepare_commit` と flip の間に Vp の固定した値が変わった | flip が 409 `rollback_evidence_*`、指し先は Vp のまま。次の呼び出しは `stage: "evidence"` で断る。出口は runbook の D |
| develop の更新の答えが失われた | `defer`。5 分より若い Vr は捨てない（#1067 の前半）。次の呼び出しが develop で見つけ、上と同じく `unchanged` で閉じる |
| develop が読みと更新の間に動いた | `not_fast_forward` → `retry`（知らせない）。次の呼び出しが新しい T で計画し直す（コードだけの commit なら `reverted`、別テーマが変わっていれば `stuck`）。3 回続けば `stuck`、知らせは最後の 1 回 |
| `rollback` が `bad_version_ids_required` で断った | 何も書いていない（指し先・hold・記録とも前のまま）。一覧を付けて送り直す |
| 自分の待ち（`defer`）の間に呼んだ | `target_not_ready`。何も書かない。待ってから同じ本文で呼ぶ |
| cursor が無い（D-57-37） | `unchanged` なら新しさの証なしで閉じ、`prod_cursor_not_advanced` を 1 回。Vr を作るときは cursor の証（null）と新しさの証を送る |
| cursor が T の祖先でない | `cursor_regress` で `failed`（記録は `stuck`、知らせ） |
| `stuck`・`held`・`failed` | 記録は `stuck`／`held`、Vp のまま・hold も残る（出口 A〜D は runbook「本番のロールバックはどちらを使うか」、どれもテストで端から端まで通した）、知らせは 1 回（同じ記録への 2 回目は `rollback_not_reverting`、知らせない）。claim の前の拒みは何も記録しないので知らせない（運用者への答え） |

**影は変えていない**: 影の Vr の規則・`rollback-run.ts`・要求の本文・順番・記録・知らせは同じ（新しい規則はどれも prod のロールバックの item だけ）。今まで prod の形で書いていたロールバックのテストのうち、D-57-40 の規則で落ちた 16 本の扱い: 部分の revert と Container の gate を見る 9 本（#802 の 3・#876 の 5・#886 の H1）は影の世界に移した。6 本（#877 の 3・#886b の 3）は prod のまま、試験の道具を本物の仕事に合わせた。残る 1 本は `prodClosed1054` の「証を送る module の一覧」で、この仕事を足した。#1069 のレビューの直しで落ちた 12 本（#793 の 3・#795 の 1・#802 の 2・#876 の 1・#877 の 2・#886 の 2・simulation の 1）は、悪い版の名指し（11 本。道具 `rollbackNamingAll` が 409 の一覧をそのまま送り返す）と 1 件の知らせ（#793 CX2。prod と影の両方で流す）に合わせた。#877 (b) の性質のテストは prod と影の両方で流す。影に移した 9 本の性質が prod でどこに固定されているかは PR #1069 の本文の表。

**prod を開く前に残るもの**（§19.7.9 の後）: prod の rebuild の仕事（出口 B の「次の版」は、それまで新しい公開の依頼だけ）、prod の台帳の毎日の検査、ロールバックの仕事の route（運用者の入口）と runbook の手順の練習、L1・L2 の実測、本番の Container の channel の許可、c（後の別テーマの公開を残して 1 テーマだけ戻す、#1070）が要るかの判断。

#### 19.7.9 開く前に直すと決めた残り（#1067、#1068・#1069 のレビュー、本番は閉じたまま）

- **エラーで失敗にしない範囲**: 仕事は「develop にあるかもしれない自分の依頼の版」を 1 つ覚える（`mayBeOnDevelop`）。始めは claim の `in_flight`、その回の確かめが `abandoned` と決めたら空、自分の develop の更新を出す直前に自分の版。空でない間のエラーは、鍵（App の token）を取る所の 5xx・401 も、develop を動かした後の `ref_updated` の答えが無い・5xx も、`prod_version_in_flight` で待つ（`defer`、試しの回数に数えない）。前への道は今まで通り、次の claim の `ref_observed` と修復。
- **lease 切れ**: `backToPending` は、同じ依頼の版が commit 中・commit 済みの prod の publish の item を、回数に数えず `pending` に戻す（`attempts exhausted` にしない）。版が無ければ今まで通り 3 回で失敗・`job_failed` 1 回。誰も片付けない commit 中の版は、下の `prod_commit_unresolved` が知らせ続ける。
- **捨てた後の見張り**: 24 時間は、捨てたと決めた時（台帳の行の `not_on_ref_at`、prod だけ）から数える。無い古い行は `created_at`。
- **driver の答え**: enqueue・claim の 5xx（`transient`）はもう一度起こす。`not_recorded` は、DO が受け取る前に断ったときだけ。前の回が受け取られていれば `open`、enqueue の答えが一度も無ければ `unknown`（同じ依頼を送り直しても 1 つにまとまる）。待ちの 30 分・3 回目の `retry` で終わった回は `item_outcome: failed`・`request: failed`。切り替えの後で `done` の答えだけが無い回（`done_*`）は `request: published`。ロールバックの仕事の待ちの上限は `waits_exhausted`（記録は `stuck`）。
- **見張りの Issue への道**: DO の `alerts` は DO の外に出ない。prod の次の 2 つは、DO が毎日の検査の知らせ（`daily_findings`、確かめて閉じるまで残る）にも入れる。毎日 00:30 UTC の見張りがそれを読んで Issue に書く。

| 出来事 | DO の `alerts` | 見張りの Issue |
|---|---|---|
| 捨てた commit が後から develop に載った | `prod_abandoned_commit_landed` を版ごとに 1 回 | `publisher-daily:abandoned_commit_on_ref:<sha>:-` を 1 回。仕事と毎日の検査のどちらが先に見つけても同じ key で、先に知らせた方だけ（`landed_alerted_at`。ack の後にもう片方が見つけても開き直さない） |
| commit 中のまま 45 分を過ぎた | `prod_commit_unresolved` を 6 時間ごと（片付くまで） | `publisher-daily:prod_commit_unresolved:<sha>:-` を最初の 1 回だけ。繰り返しは Issue に書かない・ack の後に開き直さない。閉じるまでは、ほかの知らせと同じ 7 日ごとの再通知に入る |

- 影はどちらも起きない（prod の版だけを見る）。ほかの prod の知らせのうち、失敗で終わった依頼・修復が断った commit・順番の違反は §19.8.10 で Issue に出すようにした。ロールバックの知らせ（`rollback_stuck`・`rollback_held`・`rollback_hold_standing`）は、ロールバックの入口を作るときに足す。
- **戻すテーマの後からの変更（N1）**: 戻すテーマのファイルも、T のバイト（と mode）が「そのテーマを変えた一番新しい悪い版の commit」と同じときだけ Vp に戻す。違えば人か bot の後からの変更なので `stuck`（理由 `themeChanged`、develop には何も書かない、知らせ 1 回）。全体で一番新しい悪い版と比べないのは、2 つの悪い版の間に人が直した場合も止めるため。出口は A・B（runbook）。
- **計画を見た時の指し先**: 計画の `pointer_version_id` を `rollback` に `expected_pointer_version_id` として渡せる（任意）。今の指し先が違えば 409 `pointer_version_moved`（今の `pointer_version_id` 付き、何も書かない）。前への道は計画の読み直し。答えの版が Vp そのものなら、前の `rollback` が通っている（`GET /api/publisher/state` の `rollbacks`）。影でも、この欄を送ったときだけ見る（今は誰も送らない）。

#### 19.7.10 確かめる側の Container を 4 vCPU にし、版の中身を並べて送る（#1150、#570 の PR 2）

新しいテーマの依頼の組（19.9.6）のうち、確かめる側の V だけを速くする。作る側の A、回すテスト、合格の条件は変えない。

**1. V だけを `standard-4` で起こす（D-57-61）**

A と V は同じ class（`PipelineContainer`）・同じ Container のアプリ・同じ image で、違うのは DO の名前（`shadow-0`・`shadow-1`）だけ。うちの `durable_object` の scheduling policy では、大きさは設定ファイルではなく **`ctx.container.start({ instance })` で起動ごとに渡す**（[scheduling policy](https://developers.cloudflare.com/containers/configuration/scheduling-policy/)・[型の一覧](https://developers.cloudflare.com/containers/platform/limits/)、2027-01-01 に確認）。

| 案 | 要るもの | 決めたこと |
|---|---|---|
| **★ a. 起動の引数だけを変える** | `routed-runs.ts` の定数と、受け付ける大きさの一覧に `standard-4` を足す | 採用。migration・binding・`wrangler.pipeline.jsonc` の設定・image は変わらない |
| b. V 用の class を足す | migration、binding、2 つ目のアプリ、配備の待ちと確かめの作り直し | 得るものが同じなので、しない |
| c. 既定を `standard-4` にする | 定数 1 つ | A と運用者の run まで高くなる。A は通信待ちが大半で速くならない |

| 型 | vCPU | メモリ | ディスク | CPU を使い切ったときの 1 秒 |
|---|--:|--:|--:|--:|
| `standard-3`（A、既定） | 2 | 8 GiB | 16 GB | $0.0000611 |
| `standard-4`（V） | 4 | 12 GiB | 20 GB | $0.0001114 |

- **worker の数**は今の決まりのまま（19.7.6）: `min(node が見る CPU, cgroup の上限, 4)`。4 vCPU では 4 になる。上限の 4 は前から入っているので、ゲートのコードは変えていない。
- 単価は [料金表](https://developers.cloudflare.com/containers/platform/pricing/)（メモリ $0.0000025/GiB 秒、CPU $0.00002/vCPU 秒、ディスク $0.00000007/GB 秒）。CPU は使った分だけ、メモリとディスクは型の分。**月 100 件で約 $0.3 増える**（V が約 290 秒動き、CPU の仕事の量は同じと置いた。込みの枠は引いていない）。
- **1 回の上限を 20 分 → 14 分にした**（A・V とも、`PIPELINE_ROUTED_MAX_RUN_MS`）。20 分のままだと、両方が上限まで CPU を使い切る最悪が月 100 件で約 $21 になり、オーナーに示した約 $15 を超える。14 分なら 1 件 $0.145・**月 約 $14.5**（15 分では約 $15.5 で超える）。月の上限いっぱいの額（#1184 で 10 件にしてからは $1.5 以下）はテストが型と単価から計算して固定する。
- 14 分は、記録のある 18 組の一番長い V（340 秒）の約 2.5 倍。Workflow の打ち切り（起動を頼んでから 15 分）より普通は先に来るので、止まったままの組は `timed_out` ではなく `a_failed` か `v_failed` で GitHub へ渡る。行の終わり方と、遮断器の数え方はどちらも同じ。14〜15 分で終わるはずだった組だけが、新しく GitHub へ回る。

**CI での確かめ**（使い捨ての branch、削除済み。run 53083804749）: この PR の image で、依頼と同じ形（A の候補を受け取る V、`--candidate --prefetch`）のゲートを、2 CPU・8 GiB と 4 CPU・12 GiB で交互に 4 組ずつ、3 つの runner で回した。

| runner の CPU | G8（2 CPU・2 worker） | G8（4 CPU・4 worker） | 差（中央値） | ゲート全体（中央値） |
|---|--:|--:|--:|--:|
| Intel Xeon 6975P-C | 21.1〜21.5 秒 | 14.8〜15.0 秒 | −6.4 秒 | 26.3 → 19.5 秒 |
| AMD EPYC 9V45 | 28.5〜31.8 秒 | 15.4〜16.2 秒 | −13.9 秒 | 35.5 → 21.1 秒 |
| AMD EPYC 9V74 | 31.4〜32.6 秒 | 17.7〜18.1 秒 | −13.9 秒 | 38.1 → 23.4 秒 |

- 27 回（最初の空回し 3 回を含む）すべてで、判定は合格、`tree`・`files_sha256`・テストの一覧（45 ファイル）・合格の数（986 本）が同じ、飛ばしたテストは 0。
- 実機の見込みは、G8 が約 30 秒 → 16〜21 秒（上の比から）。**実機ではまだ測っていない。** Cloudflare の vCPU の速さは runner と違う。5 秒以上縮まなければ `standard-3` に戻す。

**2. 版の中身を 6 本ずつ送る**

- V の wrapper は、ゲートが**合格した後にだけ**、版のファイルを最大 6 本ずつ送る（今までは 1 本ずつ）。全部の答えが返ってから下書きを送り、Worker は要約の後に、全部そろっているときだけ目録を書く。この順は変わらない。1 つでも保存できなければ、今までどおり版はできない。
- 6 にしたのは、Worker が R2 へ同時に開ける接続の数（1 回の呼び出しで 6）に合わせたため。ほかの形（影のビルド・取り込み・再生）は 1 本ずつのまま。
- Worker の側では、run の記録の「読んで書く」を 1 つずつ順に行う（`RecordEdits`）。重なると、後の書き込みが前の 1 件を消し、版が `objects_missing` になりうるため。R2 への書き込みは順番の外で、並んで進む。
- 見込みは約 3 秒（推定。1 件ごとの時間の記録は無い）。

**3. 配備の直後の空の起動は、入れない**

配備の直後の最初の起動は約 15.5 秒で、普段の約 2 秒より長い（18 本中 3 本）。空の起動を 1 回入れる案は、次の理由でやめた。

- 配備の workflow から Container を起こす道は運用者の `start` だけで、`PIPELINE_ENABLED` が要る。入れて消すと Worker の版が 2 つ増えて DO が作り直され、消すのに失敗すると入口が開いたままになる。専用の入口を足すと、いつも開いている URL が 1 つ増える。
- 依頼と同じ slot で起こすと、その間の依頼は `busy` で GitHub へ回る。起動の途中の Container は取り消せない（#906）。別の名前の DO で起こせば slot はふさがないが、そこで温まったものが次の依頼に効く保証が無い。Cloudflare は、止まった後の次の起動は別の場所になりうるとしている（[Container の一生](https://developers.cloudflare.com/containers/platform-details/architecture/)）。
- 普段の依頼の縮みは 0 秒。

**配備と戻し方**

- `containerRunCli.ts` はずれの集合に入る（一覧は変わらず、中身だけが変わる）。**merge してから image を配備するまでの新しい依頼は、`image_stale` で GitHub へ回る。**
- 配備は、動いている Container が 0 になるのを待ってから始まる。待ちの後、build の約 2〜3 分の間に始まった依頼は、DO の作り直しで切れうる。そのときは GitHub へ渡り、配備の job は赤くなって知らせる。
- 戻すときは revert の PR を merge して `pipeline-deploy.yml` を流す（`wrangler rollback` は使わない）。大きさだけなら定数の 1 行で足り（#1187 から `ROUTED_SIZES`。19.7.11）、このファイルはずれの集合に無いので、配備までの依頼も止まらない。
- `standard-4` の空きが無いなどで V が起きなければ、V は `failed` で終わり、依頼は GitHub へ渡る。自動で `standard-3` に下げることはしない。

#### 19.7.11 2 つの Container のメモリを 4 GiB にし、V を 90 秒後に起こす（#1187、#1184）

メモリの料金は、使った量ではなく、選んだ大きさと動いていた時間で決まる。A と V の時間の約 7 割は通信か相手を待つ時間なので、大きさと V の待ちを減らす。作るもの・回すテスト・合格の条件・1 組ずつ・14 分の上限は変えない。

**1. 大きさ（D-57-78）**

| | 前 | 今 | CPU を使い切ったときの 1 秒 |
|---|---|---|--:|
| A | `standard-3`（2 vCPU・8 GiB・16 GB） | `2cpu-4gib`（2 vCPU・4 GiB・16 GB） | $0.0000511 |
| V | `standard-4`（4 vCPU・12 GiB・20 GB） | `4cpu-4gib`（4 vCPU・4 GiB・20 GB） | $0.0000914 |

- うちの `durable_object` の scheduling policy は、起動ごとに `start({ instance: { vcpu, memoryMib, diskMb } })` で好きな大きさを渡せる。書かれている決まりは、下限（1/16 vCPU・256 MiB・2 GB）と、1 台の上限（8 vCPU・24 GiB・40 GB）だけで、CPU とメモリの比の決まりは無い（[大きさと上限](https://developers.cloudflare.com/containers/platform/limits/)・[scheduling policy](https://developers.cloudflare.com/containers/configuration/scheduling-policy/)、2027-01-02 に確認）。比の決まりがあるのは古い `default` の policy の方。**実機ではまだ起こしていない。**
- 名前は上の 2 つだけを受け付ける。数字をそのまま受け取ることはしない。設定ファイル・migration・image は変わらない。
- 足りる見込みの根拠: V のゲートの最大は 1.94 GiB（worker 4 つ、CI で実物の image）。A の最大は測っていないが、2026-12-27 までの run は、同じ 4 GiB の `standard-1` で、ゲートまで同じ Container で回して終わっている。
- ディスクは前と同じ。減らしても 1 組 $0.001 に届かず、足りなくなる危険だけが増える。
- **メモリが足りなくなったら止める側に倒れる。** kernel がプロセスを落とした数（`oom_kills`）が 1 以上なら、版ができていても使わない。包みごと落ちて要約が無いときは、終了コード 137 で見分ける。どちらも GitHub に渡し、理由は `a_failed`・`v_failed`、詳しくは `a_out_of_memory`・`v_out_of_memory`（137 だけなら `a_killed`・`v_killed`）。何も公開しない。
- **戻し方**: `routed-runs.ts` の `ROUTED_SIZES` を `"standard"` にする 1 行。このファイルはずれの集合に無い。

**2. V を起こす時刻（D-57-79）**

- A の 90 秒後、または A が終わったと分かったときの早い方で V を起こす（`drive.ts` の `VERIFY_DELAY_MS`）。A が失敗していれば V は起こさない。
- 記録のある 19 組に当てはめると、V の用意（起動・T の取得・復元）は、どの組でも A が終わる 34 秒以上前に済む（一番短い組で 34.2 秒）。一番遅い起動・取得・復元が重なっても約 154 秒で、一番速い A の約 164 秒より前。この計算はテストが固定する。**見えるまでの時間は変わらない見込み。** これより速い A（90〜150 秒）が出たときだけ、V の用意の残りの分、最大 1 分ほど遅れる。
- 段は `start-1`（A だけ。`RoutedRuns.startSource`）→ `wait-n` → `start-v-1`（今までの `start`。足りない V だけを起こす）。A を起こす前に V の slot の空きも見る。やり直し・遮断器・停止は `start-1` と同じ決まり。V の 14 分は V の起動から数えるが、組は A の開始から 15 分で打ち切るのも同じ。
- pipeline の Worker が古くて `startSource` が無いときは、10 秒後に今までどおり両方を一度に起こす。前の版で始まった Workflow は、V がもう動いているので起こし直さない。
- 戻すときは `VERIFY_DELAY_MS` を 0 にする（この時刻を確かめるテストも直す）。

**3. 測る**

run の要約の `timing.usage` に、cgroup から読んだ 4 つを足した: `memory_peak_mib`（ファイルの cache を含む最大）・`memory_limit_mib`（実際にもらった大きさ）・`cpu_ms`（全部のプロセスの CPU 時間）・`oom_kills`。要約を送る直前に読むので、その後の送信の分は入らない。見えるのは運用者の `/status` と練習の状態、影の R2 の記録だけで、公開の API とサイトには出ない。読めない項目は出ないだけで、run は失敗しない。

**費用の見込み**（19 組の平均。メモリだけ）

| | A | V | 1 組 |
|---|--:|--:|--:|
| 前 | 218 秒 × 8 GiB | 259 秒 × 12 GiB | 1.35 GiB 時 |
| 今 | 218 秒 × 4 GiB | 169 秒 × 4 GiB | 0.43 GiB 時 |

最悪（両方が 14 分、CPU を使い切る）は 1 組 $0.145 → $0.120。

**配備**: `containerRunCli.ts` と `run-timing` はずれの集合に入る（一覧は変わらず、中身だけが変わる）。merge から image の配備までの新しい依頼は GitHub へ回る。

#### 19.7.12 起こす前に費用の許しを取る（#1194、設計 58 §7.2・§11 の 4b-1。スイッチは切）

- **起動の口は 1 つ。** 運用者の HTTP（`/api/pipeline/start`）、訪問者の A と V、練習の A と V は、どれも `PipelineContainer.start` から `container-run.ts` の `container.start()` に着く。許しはその手前、`runId` を使い切る前に取る。断られても `runId` は使い切らないので、同じ依頼をもう一度出せる。ただし 1 日の組の数（10 組）は許しより前に数えるので、**断られた組も 1 組と数える**（同じ依頼の出し直しでは増えない）。口の一覧はテスト（`costPermit1194.test.ts`）が固定し、新しい口を足すと落ちる。
- **台帳**は `shadow-0` の Durable Object（1 日の組の数と同じ場所）に、UTC の月ごとに 1 つ。新しいクラス・migration・binding は無い。まだ台帳に伝わっていない許しは、起こした slot の側にも残す。
- **状態**: 取り置き（`held`、最悪の時間 = その run の上限 + 30 秒）→ 実際の時間と CPU（`settled`）か、起こさなかった（`released`）。後の 2 つは変わらない。止まったと確かめられない間は取り置いたままで、最悪の時間を過ぎても動いていれば増やす。終わりの記録があっても、Container が動いている間は直さない。終わりを見られなかった run は最悪の時間で数える。台帳が 1 つの許しを受け取れなくても、ほかの許しは伝える。
- **CPU**: 取り置きは全部使ったとみなす。自分で終わった run は、測った `cpu_ms`（§19.7.11 の 3）の 1.25 倍に直す（全部使った量は超えない）。無い・0・数でない・有りえない大きさと、止められた run・時間切れは、全部使ったとみなす。
- **$6.00 で受けられる数**【計算。2027-01-02】: 拡張の無い今の組なら、2027-01-02 の練習（A 272 秒・V 211 秒、CPU 19 秒・73 秒）と同じ大きさで 207 組、#1184 の平均で 173 組、全部が時間切れなら 13 組。拡張込みの数と、15 件を約束しない理由は設計 58 §7.2。
- **A と V**: A の時に V の分も取り置く。V はその分を使うので、途中で月の枠が埋まっても止まらない。V が来なければ 30 分で外れる。月をまたいだ V は、A の月に数える。
- **スイッチ** `COST_PERMIT` は pipeline の Worker の secret（`PIPELINE_ENABLED` と同じ置き方）。無い・知らない値は `off`。KV に置かないのは、`off` の間に 1 回も読みに行かないため。`record` は台帳の答えを待たず、失敗はログ 1 行だけ。`enforce` は、終わった run を先に伝えてから許しを取り、上限を超えるか、合わせて 5 秒で答えが無ければ起こさない。
- `enforce` で枠が埋まった訪問者の依頼は、1 日の上限と同じ扱い（`slot_busy`）で GitHub へ渡り、遮断器は数えない。台帳が読めない時は `start_failed` で、遮断器が数える。
- ずれの集合のファイルは変えていない。

#### 19.7.13 非公開の生成と、枠と費用を分け合う（#1203、設計 58 §5.4・§11 の 5b。入口は閉じたまま）

- 台帳と見回りの中身は設計 58 §5.4 の「実装の記録」。ここは、今の公開の道に触れる所だけ。
- **枠の予約**（`private-pair.ts`）: 非公開の生成は、`shadow-0` と `shadow-1` の両方が空いた時だけ、2 つまとめて予約する。予約の中身は生成の番号と時刻だけ。訪問者の組・練習・運用者の起動は、予約のある枠を「使用中」（`busy`）と見る。いつもの使用中と同じ扱いなので、訪問者の依頼は GitHub へ進み、1 日の 10 組の数も減らない。
- **だれがだれを待つか**: 公開の道は待たない。非公開が待つ。公開の組の A が始まってから 5 分は、V がこれから来るかもしれないので、枠が空いて見えても予約しない。公開の組は 1 日 10 組までなので、非公開が待ち続けることはない。非公開どうしは 1 組ずつ、受け付けた順。
- 予約は 45 分で自然に切れる。見回りが 1 回も動けなくても、公開の道はふさがらない。
- **費用の許し**: 種類 `private` を足した。受付の時に、生成・検査・拡張・拡張の検査の最悪の額（合計 90 分、約 $0.39）を 1 回で取り置く。各 run はその中から使い、取り置きの無い非公開の run は起動を断る。取り置きを断る時だけ `cost_busy`（作成中のものが終われば入る）という答えがあり、公開の道の答えは変わらない。
- 予約が無い今は、どの口の答えも前と同じ。起動の前に予約の有無を 1 回読むことだけが増える。
- ずれの集合のファイルは変えていない。

### 19.8 本番の公開を始めるまでに残る最小の部品（#1070・#1067・#1058、設計だけ）

設計の記録で、コード・スイッチ・本番は変えていない。基準は develop `5157e7f7` と PR #1069（2026-12-28 にマージ済み）。**推奨（★）はどれも 2026-12-28 に採用した**（オーナーの「推奨で進めて」。開ける前なら変えられる）。開ける PR の承認と最初のテーマだけはオーナーを待つ（練習 B は同じ日にオーナーが「行わない」と決めた。D-57-46）。

#### 19.8.1 結論

1. **最初の本番の公開は「書くのは Cloudflare、配るのは今まで通り GitHub の `pages.yml`」で始める（D-57-41 ★a）。** Publisher は develop に App の commit を 1 つ足す。App の push は `pages.yml` を起こし（§9）、全部の検証を通ってから静的なサイトに出る。Pages Function・指し先の公開の読み・Workflows・rebuild の仕事・ロールバックの仕事の入口は、この段では読者に効かないので要らない。
2. **最初は「develop にまだ無いテーマ」だけに限る。** 段階 4 の対象は新しい分野で、公開済みテーマの作り直しは段階 5。新しいテーマには「戻す前のバイト」が無いので、1 テーマの取り下げは「消す」になり、Publisher は消せない（D-57-15・D-57-16）。つまり **#1070 は最初の公開の前には役に立たない。段階 5 の前まで延ばす。**
3. 開ける前に残るのは **PR 4 本（うち 1 本は開ける PR）と、影の通し練習 1 回**（19.8.6）。Pages のロールバックの練習は行わない（D-57-46）。
4. #1070 の形は、verify の形に「公開済みの版から取った 1 テーマ」という入力を足す案 A を採る（D-57-42）。rebuild は ingest の形を使う（D-57-43）。**同じ形 1 つで両方は賄えない**が、image のコード・egress・証の読み手・commit の道は共有できる。

**この段で得られないもの**: 速さ。読者に見えるまでは、V の判定まで（L2' の実測の中央値 305.9 s）に `pages.yml`（40 本の中央値 5.7 分・p95 7.0 分、§9.3）が続くので、今の GitHub の道（同じテーマで約 11.5 分）と同じくらいの見込み。目標の 5 分は R2 から配る次の段（19.8.7）で見る。この段の目的は、本物の証・develop への書き込み・知らせを、読者への道を変えずに 1 回ずつ確かめること。

#### 19.8.2 1 テーマだけ戻す（#1070）

**比べた形**

| 案 | 作り方 | 長所 | 短所 |
|---|---|---|---|
| ★ A. verify の形に入力を 1 つ足す（`verify_source: "published_theme"`） | 本番 Worker が Vp の目録からテーマ 1 つのファイルを取り、影のバケットに「戻す候補」を書く。V が T の上に置き、集計 3 つを作り直してゲートを通す | T への重ね・集計の作り直し・image のコード・codeload だけの egress が今のまま使える。develop の commit は 1 つ。後の公開は T に入っているので残る | 候補の形・解き方・証の規則が 1 つずつ増える |
| B. ingest の形 | 戻したテーマを先に別の枝へ commit し、その先端を ingest でかける | 新しい候補の形が要らない | ingest は T をそのままかける形で、重ねる入力が無い。develop に無い T をかけることになり D-57-17・D-57-23 に反する。書き込みが 1 つ増える |
| C. GitHub の workflow | 運用者の workflow がテーマのファイルを戻し、今の promote の道で集計を作り直して commit する | Container が要らない。GitHub が公開した版にも使える | R2 から配る段では、後に ingest が 1 回要る。書き手が 1 つ増える |
| D. 人の PR（今ある出口 B） | テーマと集計を人が直す | 作るものが無い。削除もできる | 手作業。CI とレビューの分だけ長い |

**採る順**: 今は D。段階 5 の前に A を作る。A が使えないときの出口は D のまま。C は、D の手作業が実際に重いと分かったときだけ作る。

**入力（運用者だけ、既定は確かめだけ）**: `{channel, slug, from_version_id: Vp, bad_version_id: Vb, apply?}`。

**進め方**

1. T（develop の先端）・Vp・Vb の 3 つで、そのテーマのディレクトリの全ファイルを比べる（下の表）。1 つでも止まる行があれば、Container を起こす前に全体を止める。一部だけは戻さない。
2. 本番 Worker が候補を `candidates/shadow/` に create-only で書く。形は A の候補と別の schema（`paperpilot-restore-candidate-v1`）にし、互いの読み手が断る。**pipeline の Worker は prod のバケットの binding を持たないまま**（D-57-23）。
3. V を image の形で起こす。event time は候補を書いた時刻で、今の規則（T の `as_of` との大きい方）に従う。
4. 証を確かめ、`[T]` を親に commit し、fast-forward だけで develop に入れ、flip する。

| そのファイルの T の状態 | 扱い |
|---|---|
| Vb と同じバイト | Vp のバイトに戻す |
| Vp と同じバイト | そのまま |
| **どちらとも違う**（後で人や bot が直した。週次の feeds も含む） | `stuck`。黙って上書きしない（#1069 の再レビューの N1） |
| Vb が足した（Vp に無い）で、T が Vb と同じ | `held`。消すのは人の PR（D-57-16） |
| Vp にあって T に無い | `stuck` |
| テーマ全体が Vp に無い（新しいテーマ） | `restore_theme_not_in_target`。取り下げは人の PR |
| 監査済みテーマ | いつも断る（ゲートの G4(a) と二重） |

**受ける証（D-57-31・D-57-38 と合わせる）**: 新しい証 `theme_restore_evidence` を使い、publish の `verify_provenance` は使い回さない。publish の規則は「quick の依頼・30 分・A の run の時刻・ノードと辺が減らない」を求め、戻しには当てはまらないため。DO は登録・`prepare_commit`・flip で次を確かめる。

- テーマのバイト: DO が Vp の行に固定した `files_sha256` の目録を読み直し、そのテーマの各ファイルの sha256 が候補・V の版の両方と同じ。
- 集計 3 つ: `gate_code: image` が確かめ済みの V が作ったものだけ（D-57-32）。V の印（元の種類・候補の鍵と sha256）は DO の記録からだけ読む。
- ほか全部: V の版 = T のファイル。違うのは戻すテーマと集計だけ。
- Vp・Vb が公開済みの行で、Vb が Vp より後。新しさ（D-57-23）と cursor（D-57-20）は今の規則のまま。
- 同じ V の run を別の記録に使えない。

Vp のバイトも今のゲートを通す。昔は通ったが今の基準で落ちる場合は、基準を緩めずに止める。

**読者の側**: この仕事は指し先を先に動かさない。`*` の hold も立てず、そのテーマの hold だけを置く。後の公開は見えたままで、悪いテーマは終わるまで見える。すぐ隠す必要がある（取り下げ・個人情報）なら、この仕事ではなく全体のロールバックを先に使う。

**止まり方と出口**

| 場面 | 結果 | 出口 |
|---|---|---|
| V の前に develop が動いた | 計画からやり直す | 自動（何も書いていない） |
| V の後に develop が動いた | `not_fast_forward` | 新しい T で V をもう 1 回だけ。D-57-39 c があれば、その証で V を省ける |
| V が起動しない・落ちた・`code_drift` | 書き込みなし、テーマの hold は残る | V をやり直す。だめなら人の PR（D） |
| ゲートが不合格 | `stuck`、落ちた関門を知らせる | 人の PR（D） |
| develop の更新の答えが分からない | 今の `ref_observed` で確かめてから進む | 自動 |
| develop に入ったが flip の前で止まった | 次の呼び出しが develop を見て閉じる | 同じ本文でもう一度呼ぶ |
| Vp の目録や object が壊れている | claim の前に断る | 別の Vp を選ぶか、人の PR |

#### 19.8.3 prod の rebuild の仕事

**今の状態**: rebuild の item は 5 か所で積まれる（運用者・捨てた commit が develop で見つかった・テーマを外した・修復が断った・ロールバックの後）が、prod では実行する仕事が無い。D-57-41 ★a の段では配るのが `pages.yml` なので、item が残っても読者の見るものは変わらない。**最初の公開の前には作らない。**

ただし 1 つだけ先に直す。影の仕事が使う全体の `claim` は channel を分けず、順番は publish → rebuild → ingest。prod を開けると、影の仕事が prod の item を取って `no_stage3_handler` で後回しにし、影の取り込みは prod の rebuild の後ろで待つ。`claim` に channel を渡し、影の仕事は影の item だけを取るようにする（19.8.6 の PR-1）。

**作るときの形（R2 から配る前に必須、D-57-43）**

- **いつ**: rebuild の item があるとき、または GitHub の書き手（feeds・regen・人の PR）が develop の P を変えたとき。後の方が無いと、R2 から配る段で GitHub の公開が読者に届かない。
- **入力**: T = develop の先端、cursor = DO の prod の cursor。候補は無い。
- **Container の形**: ingest の形・`code: "image"`。今の規則は rebuild に publish の形の判定を求める（`requiredGateMode`）ので、prod の rebuild は ingest に変える。
- **証**: 今は prod の Container の版は publish しか通らない（`verify_provenance_not_publish`）。ingest 用の証を足す: image の記録の digest、T・cursor が DO の値と同じ、集計 3 つを除く全ファイルが GitHub の T の blob と同じ、削除は人の commit のものだけ。
- **commit**: 集計が T と同じなら develop に何も書かず、`data_commit` = T の版を作って flip する（§5.2 の設計どおり。prod の道は未実装）。違うときだけ集計の commit を 1 つ足す。
- **ループを防ぐ**: (1) 台帳にある Publisher の commit は「GitHub の書き手の変更」に数えない。(2) channel ごとに待ちは 1 件にまとめる。(3) 指し先と `files_sha256` が同じなら `unchanged` で終わる。(4) 同じ T の自動の実行は 1 回まで。(5) rebuild の失敗は次の rebuild を積まず、知らせだけ出す。(6) 今のテーマごと 1 日 1 回の上限は残す。

**A と同じ形で両方できるか**: できない。verify の形は T と違う候補が必ず要り（`not_a_candidate`）、ingest の形は候補を受けない。無理に 1 つにすると、どちらかの断りを外すことになる。

#### 19.8.4 運用者の入口と、公開の仕事を起こす側

**最初の段**: `driveProdPublish` は route から呼ばない。運用者の route は `runProdPublish` を **1 回だけ**動かして答え、`retry`・`deferred` なら運用者の側が同じ本文でもう一度呼ぶ。状態は全部 DO にあり、同じ依頼の 2 回目は書き込みを増やさない（§19.7.5・19.7.7）。これで Worker の中に 45 分のループを置かずに済む。§19.7.5 の一覧の 7（入口は `driveProdPublish` を呼ぶ）は、依頼を自動で流す段の話に読み替える。

- **入口**: 今の `POST /api/publisher-jobs/<job>` に prod の公開を足す。認証は今の `PUBLISHER_TOKEN`（取り込みの token では呼べない）。既定は確かめだけで、書くのは `apply: true` のときだけ。
- **確かめだけは channel が閉じていても動く**: 影の R2 と GitHub を読むだけで、証・新しさ・変わるファイルを答える。DO・prod のバケット・develop には書かない。`apply` は閉じている間は断る。
- **止めるスイッチ**: 新しく作らない。`PUBLISHER_ENABLED` を外せば route は 404 になる。自動で動くものが無いので、呼ばなければ何も始まらない。始まった 1 回は数秒の仕事で、途中で止まっても §19.7.7 の道で片付く。
- **ロールバックの入口**: この段では作らず、DO の prod の `rollback` も断ったままにする。`*` の hold だけが立って、進める仕事が無い状態を作らないため。

**自動で流す段（D-57-44）**: 45 分の見張りをどこに置くか。2026-12-28 に公式の docs で確かめた値（Workers Paid）。

| | ★ Workflows | Durable Object の alarm | Queues |
|---|---|---|---|
| 1 回の長さ | step ごとの実時間は無制限、CPU は既定 30 秒（最大 5 分） | 1 回 15 分まで | 1 回 15 分まで |
| 45 分の見張り | `step.sleep` で待つ（最長 5 年）。待ちは同時実行の数に入らない | 60 秒ごとに alarm を置き直す | 遅らせた再送で回す（遅らせは最長 24 時間、再送は最大 100 回） |
| 上限 | 1 本 10,000 step（sleep は数えない）、状態 1 GB | alarm は DO ごとに 1 つ。Publisher の DO は修復の 5 分の alarm で使用中なので、別の DO が要る | 1 通 128 KB |
| やり直し | step ごとに決められる | 少なくとも 1 回動く。失敗は最大 6 回やり直す | 再送あり |
| 料金 | step は月 50 万まで込み、超過 10 万ごとに $0.80。保存は 1 GB-月まで込み、超過 $0.20。CPU と要求は Workers と同じ | 要求は月 100 万まで込み、超過 100 万ごとに $0.15。時間は 40 万 GB-s まで込み、超過 100 万ごとに $12.50 | 操作は月 100 万まで込み、超過 100 万ごとに $0.40 |
| 向き・不向き | A・V の起動、待ち、公開、時間切れを 1 本の記録で追える | 小さく済むが、段取りの状態を自分で書く | 順番と重複の扱いを DO と二重に持つ |

★ Workflows。60 秒ごとに 45 回起こしても、仕事と待ちで 1 依頼あたり約 90 step（料金の step は sleep も数える）で、この規模なら込みの枠に収まる見込み。

- **認証**: 公開の URL を持たせない。本番 Worker の binding からだけ作る。
- **二重に動かさない**: instance の ID を依頼の id から決める（最長 100 文字）。同じ ID の作成は `instance.already_exists` で失敗し、これを「もう動いている」と読む。終わった instance の記録は既定 7 日（最長 30 日）で消えるので、**最後の守りは DO の依頼の記録**。step は少なくとも 1 回動く前提で、`runProdPublish` を 1 step に 1 回、自動のやり直しなしで呼ぶ。
- **止める**: 依頼の経路のフラグを `github` に戻す（新しい依頼が止まる）。動いている分は各 step の頭で `PUBLISHER_ENABLED` を見て止まる。instance の `terminate()` は補助で、develop への書き込みの途中を取り消すものではない。

出典: [Workflows の上限](https://developers.cloudflare.com/workflows/reference/limits/)・[Workflows の料金](https://developers.cloudflare.com/workflows/reference/pricing/)・[step の料金の開始](https://developers.cloudflare.com/changelog/post/2026-07-07-workflows-billing-updates/)・[Workflows の API](https://developers.cloudflare.com/workflows/build/workers-api/)・[Workflows の書き方](https://developers.cloudflare.com/workflows/build/rules-of-workflows/)・[DO の alarm](https://developers.cloudflare.com/durable-objects/api/alarms/)・[DO の上限](https://developers.cloudflare.com/durable-objects/platform/limits/)・[DO の料金](https://developers.cloudflare.com/durable-objects/platform/pricing/)・[Queues の上限](https://developers.cloudflare.com/queues/platform/limits/)・[Queues の料金](https://developers.cloudflare.com/queues/platform/pricing/)・[Workers の上限](https://developers.cloudflare.com/workers/platform/limits/)

#### 19.8.5 D-57-39 の c の受け渡し（形だけ）

最初の公開の前には作らない。運用者が選ぶ 1 件ずつの公開では、A の開始から develop に入るまでマージを止めればよい（D-57-39 の d を人が行う形）。動いてしまったら `not_fast_forward` で失敗し、develop は変わらない。

作るときは、差分の一覧（300 ファイルで切れる）ではなく **git の木の ID が同じこと**で確かめる。

```
tip_rebase_proof {
  schema: "tip-rebase-proof/v1",
  from_tip: T, onto_tip: T',          // T は T' の祖先（compare が ahead）
  trees: { "data/published": <sha>, "data/config": <sha>, "schemas": <sha> },  // T と T' で同じ
  drift_set: { record_sha256, blobs_sha256 },   // ずれの集合の全ファイルの mode と blob が T と T' で同じ
  checked_at
}
```

- **作る側**: Worker の仕事だけ。GitHub の木の一覧が `truncated` なら断る。内部の op だけで渡し、公開の op は 400 `internal_proof_field`。
- **DO の規則**: `from_tip` = 判定の T、`onto_tip` = 登録の `base_tip` で X のただ 1 つの親。新しさは T' で数える。1 依頼に 1 回まで。登録・`ledger_created`・flip・修復で確かめ直す。
- **木の照合**: 判定の木は T のもので、X の木とは一致しない（コードが違う）。証があるときだけ、木の代わりに配るファイルの digest（`files_sha256`）が同じことを求める。証が無いときの規則は変えない。
- **断り**: `tip_rebase_inputs_changed`・`tip_rebase_incomplete`・`tip_rebase_used`。どれも b（V を 1 回やり直す）へ渡す。

#### 19.8.6 本番を開けるお願いができるまでの順番

| 順 | 中身 | 大きさ | 要るもの | 閉じたままマージ | 影の実物の練習 |
|---|---|---|---|---|---|
| 0 | PR #1069 をマージする（レビュー済み。新しい作業は無い） | — | CI | できる | 要らない |
| 1 | **運用者の入口**: prod の公開の route（1 回だけ動く・既定は確かめだけ・閉じていても確かめは動く）、「develop に無いテーマだけ」の断り、影の `claim` を影だけにする | M | 0 | できる | 練習 A で使う |
| 2 | **公開の仕事の取り違えを直す**（#1067 の 2026-12-28 のコメントの 1・2・4）: GitHub が落ちている間は失敗にせず待つ、commit 中の依頼を lease の回数で失敗にしない、答えの名前を直す | S | 0（1 と並べてよい） | できる | 要らない（テスト） |
| 3 | **runbook**: 最初の公開の手順、マージを止める窓、`pages.yml` が起きないときの手の実行、取り下げの手順、§19.7.5 の一覧の書き直し | S | 1・2 | できる | 要らない |
| A | **練習 A（影、公開なし）**: 今の develop の image で、develop に無いテーマの A と V を動かし、その本物の記録に 1 の「確かめだけ」をかける。証の規則はまだ本物の記録で一度も動いていない | — | 1・2、pipeline の配備、`PIPELINE_ENABLED` を入れて終わったら消す | — | これが練習 |
| B | ~~練習 B（本番）: `pages-rollback.yml` を 1 回動かして戻す~~ **行わない**（オーナーの決定、2026-12-28、D-57-46）。戻すのは git で行い、この workflow は本番で未確認の予備（実行の記録は 0 件） | — | — | — | — |
| 4 | **開ける PR**: prod の channel を公開の仕事にだけ開く。prod の `rollback`・指し先の公開の読み・Function は閉じたまま。閉じていることを固定するテストを、開いた範囲を固定するテストに置き換える | S | 1〜3、A の合格 | **できない**（これが開ける操作） | 直後に 1 件だけ公開して確かめる |

**影では確かめられないこと**: App の commit が develop に入って `pages.yml` を起こす所は、最初の 1 件で初めて動く。起きなければ `gh workflow run pages.yml --ref develop` で出せる。

**この段での戻し方**（D-57-46。手順は runbook「最初の本番の公開」の手順 8）: (1) **まず git**。人の PR で、App の commit `X` を revert する。`X` の後に集計 3 つかそのテーマが変わっていれば revert はぶつかるので、テーマのディレクトリを消して集計を作り直す。どちらも merge の push が `pages.yml` を起こし、後の公開は残る。(2) 公開そのものを止める = 運用者が呼ばない。GitHub の公開の道はずっと動いている。(3) 予備 = `pages-rollback.yml`。Cloudflare が書いた版も `pages.yml` が配るので、記録され、戻し先に選べる。直した（#1078）が本番では未確認。先に develop を直すか止める規則は同じ。

**要らない・延ばすもの**

| 部品 | 判断 | 理由 |
|---|---|---|
| #1070（1 テーマだけ戻す） | 段階 5 の前まで延ばす | 新しいテーマには戻す前のバイトが無い |
| ロールバックの仕事の入口と N1 | R2 から配る前まで延ばす | 指し先を動かしても、この段の読者には効かない。N1 は入口と一緒に必須 |
| rebuild・prod の取り込みの仕事 | R2 から配る前まで延ばす | 同上。配る前には必須 |
| Workflows の段取り | 依頼を自動で流す前まで延ばす | 運用者が 1 件ずつ呼ぶ |
| D-57-39 の c と b | 依頼を自動で流す前まで延ばす | 1 件ずつなら、マージを止めれば足りる |
| 知らせの low（#1067 のコメントの 3・5）と prod の台帳の検査 | 依頼を自動で流す前まで延ばす | 運用者が答えと `/api/publisher/state` を直接見る。App の commit と台帳の照合は、毎日の検査が develop も見ている |
| 影で 10 組の一致（PR-f） | **やめて練習 A に替える** | 採った形（D-57-36）では A に判定も集計も無く、比べる相手がいない。二重の形の 3 組の一致は L2' で確かめた |
| pipeline の `ssh.enabled: false`（PR-g） | 任意のまま | 公開の条件ではない |
| 専用の prod のスイッチ・別の token | 作らない | `PUBLISHER_ENABLED` と「呼ばない」で足りる |

#### 19.8.7 最初の公開の後

1. **R2 から配る前に必須**: prod の取り込みと rebuild（L）、ロールバックの入口と N1（M）、Function を prod に開く＋配るのを止める印（M、D-57-30 の x）。順番もこの通り。取り込みが先に無いと、GitHub の公開が読者に届かなくなる。
2. **依頼を自動で流す前に必須**: Workflows の段取りと経路のフラグと依頼の状態の表示（L）、D-57-39 の c と b（M）、残りの low と台帳の検査（S）。 → **§19.9 で具体化し、D-57-39 の c と b は必須から外す案にした**（途中で develop が動いたら GitHub の経路へ渡すため。D-57-50）。
3. **段階 5 の前に必須**: #1070 の案 A（M）。#1011 にある「公開済みのノードが欠けていないか」の確かめも同じ時期。

#### 19.8.8 決めること

| ID | 問い | 選択肢 | 推奨 |
|---|---|---|---|
| D-57-41 | 最初の本番の公開で、だれが配るか | ★ a. 書くのは Cloudflare、配るのは今の `pages.yml` / b. 最初から R2 と Function で配る（#1011 §4 の順） | a。読者への道と戻し方が今のまま変わらず、要る部品が最も少ない。速さは b の段まで得られない |
| D-57-42 | #1070 の形と時期 | ★ a. 案 A を段階 5 の前に作る / b. 今作る / c. 作らず人の PR だけ | a |
| D-57-43 | prod の rebuild の Container の形 | ★ a. ingest の形＋ingest 用の証 / b. verify の形を広げて兼ねる | a |
| D-57-44 | 自動の公開を起こす所 | ★ a. Workflows / b. 別の DO の alarm / c. Queues | a |

**オーナーだけが決めること**: (1) D-57-41 の順番でよいか（最初の公開は速くならない）。(2) 開ける PR の承認と、最初に公開するテーマ（公開データが 1 つ増える）。練習 B は行わないと決まった（D-57-46）。ほかは推奨どおりに進められる。

#### 19.8.9 運用者の入口の実装（#1073、D-57-41 ★a の PR-1、本番は閉じたまま）

`POST /api/publisher-jobs/prod-publish`（`prod-publish-call.ts`）。認証と切り方は今の運用者の route と同じ（`PUBLISHER_ENABLED` が無ければ 404、`PUBLISHER_TOKEN` だけ、取り込みの token は 401）。1 回の呼び出しで `runProdPublish` を 1 回だけ動かす。`driveProdPublish` は今も src のどこからも呼ばれない。§19.7.5 の「仕事は src のどこからも呼ばれない」と、一覧の 3・7 の「入口」はこの節に読み替える。

本文は `{request_id, request_slug, slot, run_id, manifest_key}` と、任意の `apply`（真偽値だけ）。ほかの形は 400。

| 呼び方 | 閉じている今 | 開いた後 |
|---|---|---|
| `apply` なし・`false`（確かめだけ） | 409 `{ok: false, stage: "dry_run", error, channel: "closed", plan?}`。`error` は、妨げが無ければ `dry_run`、あれば断りの名前（`theme_not_new`・`verify_*`・`tip_*`・`not_fast_forward`・`manifest_missing` など） | 同じ（`channel: "open"`） |
| `apply: true` | 409 `{ok: false, stage: "closed", error: "prod_channel_closed"}`。DO・R2・GitHub を呼ぶ前 | 切り替えたときだけ 200 `ok: true`。ほかは 409。`item_outcome` が `retry`・`deferred` なら同じ本文でもう一度呼ぶ |

- **確かめだけが読むもの**: 影の R2、GitHub（`contents: read` の token）、DO の読むだけの内部の op `prod_publish_inspect`（cursor・指し先の版の `base_tip`・hold・依頼の状態・V と A の使い回し。閉じていても答える）。登録の前の確かめは仕事と同じ関数（`prodPublishChecks`）。lease・止まっている印・`reverted_tip` も答える（§19.8.10）。**見ないもの**: prod の bucket、develop に書けるか、DO が登録と `prepare_commit` で見る規則の全部。A の開始から 30 分を過ぎると `verify_request_expired` になる。
- **develop に無いテーマだけ**: GitHub の木で `data/published/themes/<slug>` を見る（配るファイルでなくても、あれば「ある」）。登録の前は T、`prepare_commit` の後・develop の更新の直前は develop の先端で確かめ、やり直しのたびに両方を見る。木が切れている・形が違う・読めないときは更新を送らない（GitHub の 5xx は `retry`、ほかは失敗）。DO はこの規則を持たない（GitHub を読めない）。
- **影の `claim`**: 影の 3 つの仕事は `claim` に `{"channel": "shadow"}` を送り、影の item だけを取る。変わったのはこの要求の本文（前は `{}`）だけで、影の item だけがある今は、答え・順番・DO の行・知らせは同じ（テストで比べた）。lease は今も全体で 1 つ。channel を付けない `claim` は前と同じ。
- **閉じていることの固定**: 「src のどこからも呼ばれない」の代わりに、(1) 入口が route の 1 本だけで、途中のどこも `channels` を渡さないこと（`prodClosed1054`）、(2) CI が **ビルドした Worker の束そのものを動かし**、`apply` が外を 1 回も呼ばずに断られ、確かめだけが何も書かず、束の DO が prod の op を全部断ること（`test/bundle/prod-closed.mjs`）を見る。driver とロールバックの仕事の文字列は今も束に無い。
- **1 回の要求の大きさ**: 配るファイル 70 個（約 12 MB）で、外への呼び出しは確かめだけ 102 回、最初の公開（prod の bucket に全部写す）404 回。Workers Paid の上限は 10,000 回・CPU 30 秒（既定）。

#### 19.8.10 通し練習の前の最後の直しと手順書（#1067・#1073、本番は閉じたまま）

手順書は [`p5-runbook.md`](../migration/p5-runbook.md) の「段階 4 の通し練習 A」と「最初の本番の公開」（19.8.6 の順 3）。開ける PR まで動かない手順には【開】の印を付けた。

- **公開済みの依頼を失敗にしない（L1）**: `backToPending`（lease 切れ・`retry`）と `defer` は、その依頼を prod の版がすでに公開していれば、回数も 30 分も見ずに item を `done(published)` で閉じる。仕事の答えは `item_outcome: "published"`、driver は起こし直さず `request: published`。前は、切り替えの後に `done` の答えが失われたのが 3 回目だと `job_failed` になった（依頼の記録は `published` のまま）。
- **帰せない失敗の後ろでの待ち（#1076 のレビュー）**: `tick` の 30 分の失敗も、prod の版がすでに公開したか、commit が develop に載った（かもしれない）依頼には使わない。終わらせるのは `settleProdRequests`・次の `claim`・修復。影は今まで通り 30 分で失敗する。
- **待ちの本当の理由（L2）**: `prod_version_in_flight` の待ちに、起きたことの符号を添える（答えの `detail` と DO の item の `outcome`。例 `v-… (github_401)`）。`error` の名前は変えない。
- **見張りの Issue に出すもの（prod だけ。どれも `daily_findings` に入り、ack まで残る。文は id・符号・commit だけ）**:

| 出来事 | DO の `alerts` | 見張りの Issue の key |
|---|---|---|
| 依頼が失敗で終わった（断り・3 回目の `retry`・待ちの 30 分・45 分の放置・帰せない失敗の後ろでの待ち・未来の時刻） | 今までの名前のまま 1 回 | `publisher-daily:prod_request_failed:-:<依頼の id>` を 1 回。終わった依頼は二度と失敗しないので、ack の後に開き直さない |
| commit は develop に載ったが、修復が公開済みにするのを断った | `prod_commit_superseded`（新しい。理由の全文） | `publisher-daily:prod_commit_superseded:<sha>:-`。文には条件の番号だけ（理由は非公開の R2 の鍵を含みうる） |
| 目録の記録より先に develop に載った | `ref_before_manifest`（今まで通り） | `publisher-daily:ref_before_manifest:<sha>:-` |

- **影と今ある記録**: 影の版・依頼はどの新しい枝にも入らない（`channel` が prod のときだけ）。影の要求の本文・順番・行・知らせは同じで、同じ手順を影で流して知らせが増えないことをテストで固定した。
- **別名と目録（`prod-new-theme.ts`）**: 「develop にある」に `themes-manifest.json` の行を足した（ディレクトリが無くても `theme_not_new`）。公開済みテーマの別名は `theme_alias_published`。別名の出どころは pipeline が使っている `data/config/theme_aliases.json` だけで、GitHub の git の object から T（登録の前）と develop の先端（更新の直前）で読む。1 つの項目の名前の組と、つなげた形・末尾の s の違いを同じものとみなす。どちらのファイルも、無い・読めない・形が違うなら `theme_tree_unreadable` で断る。**このファイルは検索の言葉の一覧で、略称の台帳ではない**（NeRF・LoRA・RLHF は無い）ので、人の見比べを手順書に残し、確かめだけの答えに `published_themes`（T の全テーマ）を足した。
- **確かめだけの答え**: `plan.publisher` に lease（全体で 1 つなので影の仕事の分も）・`unattributable_since`・`reverted_tip`。ある間はそれぞれ `busy`・`blocked_by_unattributable_failure`・`tip_not_reverted_tip`（T がその先端のときは通る）で止まる。
- **`apply` の記録**: 始めと終わりの 2 行を Worker の log に残す（依頼・テーマ・V の run・終わり方の符号・版・commit。`detail` は書かない）。
- **固定の強化**: 束の確かめは、確かめだけの DO の呼び出し（証が無ければ 0 回）と、DO の `prod_publish_inspect` が行を作らないことも見る。影の `claim` の固定は、本文や op の名前を変数で渡す書き方も捕まえる。

**途中で落ちたとき（新しい枝）**

| 落ちたところ | 残るもの | 前へ進む道 |
|---|---|---|
| 切り替えの後、`done` の前（何回目でも） | 公開済みの依頼と lease つきの item | lease 切れで `done(published)`。知らせは無し |
| 修復が断った（`superseded`）後 | develop の commit、待ちの item、Issue の `prod_commit_superseded` | 同じ依頼を送ると `theme_not_new` などで失敗し、`prod_request_failed` が 1 回。誰も送らなければ 45 分で失敗。中身は手順書の「develop に載ったのに公開済みでない」 |
| 別名・目録の断りが develop の更新の直前 | 参照されない版と object | 版は捨てられ、依頼は失敗（知らせ 1 回）。develop には何も入らない |
| 知らせを書く途中 | — | DO の 1 つの transaction なので、状態と知らせは一緒に残るか一緒に消える |

**残り**: rebuild の仕事・ロールバックの入口と知らせ・Workflows・#1070 は作っていない。§19.7.5 の「変える場所」の 1・2・5・6 は開ける PR で行う（4 はこの段では閉じたまま、3 は §19.8.9 で済み、7 は §19.8.6 の順に読み替える）。

#### 19.8.11 本番の公開を、運用者の公開の仕事にだけ開く（#1082、D-57-45。オーナーの承認で merge する）

**この PR を merge することが、本番を開ける操作**。merge の後も、運用者が `apply: true` を送るまで何も公開されない。

**実行（2026-12-29）**: 01:19 JST に #1084 を merge して開いた。最初の公開は Federated Learning（25 論文・127 関係）で、App の commit `63dd8005`（01:43）→ `pages.yml` は `gate.test.ts` の時計で 1 回失敗（#1094）→ #1095 の後に run 52343445151 が 02:12 に成功。受付は 01:25〜02:15 頃（見込み）止めて戻した。

**開け方**: `STAGE3_CHANNELS`（影だけ）は変えない。公開の仕事だけの定数 `PROD_PUBLISH_CHANNELS`（`publisher-object.ts`）を足し、仕事とその route の呼び出し、DO の 3 つの op だけが読む。env・secret・依頼の本文では開かない。

| channel を見る所 | 前 | 後 |
|---|---|---|
| 公開の仕事 `runProdPublish`・route の `apply: true` | 断る（`prod_channel_closed`） | **開く** |
| develop の client（`ProdCommitClient`・`assertProdWrite`） | 作れない | **公開の仕事からだけ**作れる（ロールバックの仕事からは作れないまま） |
| DO `enqueue_container` | 400 | **`kind: "publish"` だけ開く**。取り込み・rebuild・rollback は 400 |
| DO `claim_request` | 400 | **`kind: "publish"` だけ開く**。`rollback` は 400 |
| DO `ref_observed` | 400 | **prod の公開の item の lease のときだけ開く**。影の lease で prod を名指すと 400（channel は本文の値なので、lease を見ないと影の仕事が prod の commit の行方を決められる） |
| DO `enqueue`（公開の op）・`claim`（channel あり） | 400 | 400 |
| DO `claim`（channel なし） | prod の item は渡さない | 同じ（prod の item が先頭の間は `channel_not_allowed` で空。影の仕事は `shadow` を名指すので待たされない） |
| DO `rollback`・`clear_rollback_hold`・`mark_rollback_stuck`・`retry_rollback` | 400 | 400 |
| DO `prod_rollback_inspect`（記録・計画） | 409 | 409 |
| DO `pointer_read`・Worker の `PublisherPointer`（`POINTER_READ_CHANNELS`）・Pages Function（`SERVING_CHANNELS`） | 400・素通し | 同じ |
| ロールバックの仕事 `runProdRollback`（route なし） | `prod_channel_closed` | 同じ |
| DO `state` の `holds` | 影だけ | 同じ |
| DO `prod_publish_inspect`（読むだけ） | 答える | 同じ |

**channel を見ない所**（前から同じ。prod の行ができると働く）: lease で縛る op（登録・ledger・`prepare_commit`・`ref_updated`・`flip`・`done`・`defer`・`abandon`・`extend`・`exclude_theme`）は item の channel に従う。prod の lease は `claim_request` だけが渡す。5 分ごとの alarm は、期限切れの依頼を失敗にし、`committed` の版を修復で切り替える。毎日の検査は develop の App の commit を台帳と照合する。

**影**: 同じ手順の答えと DO の行が、閉じている DO と 1 バイトも違わないことをテストで比べる。

**固定するテスト**: `prodScope1082.test.ts`（`prodClosed1054.test.ts` の後継。開いた 3 つ以外の固定は全部残し、DO の全部の op を「channel を名指すか」で分けた一覧に、新しい op が載っていなければ落ちる）、`prodPublishRoute1073.test.ts`（本番の定数のまま route から公開 1 回・閉じ直し）、`test/bundle/prod-scope.mjs`（ビルドした束を動かす）。

**閉じる**: revert か `PUBLISHER_ENABLED` を外す（1 手）。途中の依頼の行方の表は runbook「公開の入口を閉じる」。lease の後の op は channel を見ないので、始まった 1 件は途中で断られない。閉じている間に行方が決まらないのは「develop を更新したが DO がまだ知らない」だけで、知らせが出て人が決める。

**読むだけの確かめ（2026-12-28）**

| 確かめたこと | 結果 |
|---|---|
| develop の規則 | ruleset は `deletion`・`non_fast_forward` だけ、branch protection は無し。必須のレビュー・検査・更新の制限は無いので、App の fast-forward を断る規則は無い |
| App の権限 | `contents: write`・`metadata: read`。App は `cf/shadow` を同じ API（ref の PATCH）で進めた記録がある（2026-12-26）。**develop への書き込みは最初の 1 件で初めて動く** |
| 本番のバケット | 動いている Worker の版に `PROD_RELEASES_BUCKET` → `paperpilot-releases-prod` がある。**書き込みは最初の 1 件で初めて動く** |
| `pages.yml` が起きるか | `push`・develop・`data/published/**`。GitHub の docs は、`GITHUB_TOKEN` の出来事は workflow を起こさず、App の installation token なら起こせると書く（[Triggering a workflow](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow)）。App の `cf/shadow` の更新は GitHub の記録で `push`。`pages.yml` の配備の environment は develop の枝だけを求め、だれが起こしたかは見ない。同じ push で `data-audit`・`e2e` も起きる（`GITHUB_TOKEN` の bot の commit では起きなかった） |
| 修復の alarm | 今 prod の行は 0 件。修復が切り替えるのは公開の仕事が作り、証・鮮度・目録・台帳の条件を全部満たす版だけ。断ると rebuild の item が 1 つ残る（実行する仕事はまだ無い） |
| 毎日の検査・見張り | 正しい公開では新しい行は出ない（台帳にあり、親は T、パスは P の中、mode は 100644）。出うる行は `prod_request_failed`・`prod_commit_unresolved`・`prod_commit_superseded`・`ref_before_manifest`・`abandoned_commit_on_ref` |

**戻し方を git に決めた（オーナーの決定、2026-12-28、D-57-46）**: 練習 B は行わない。コードと記録で確かめたこと（今の公開の形でテーマを外した記録はまだ無い）:

- **動く**: 人の PR の merge は `pages.yml` を起こす（#1083 の merge → run 52306913931）。`pages.yml` は全部の検査の道だけを通り、known-good と比べない。毎日の検査は App の commit と台帳だけを見るので、人の revert では新しい行を出さない。次の公開の版の順番の検査（`cursor`・`pointer_base` の子孫か）は、履歴を書き換えないので通る。
- **revert だけでは済まないとき**: 集計 3 つは全テーマで 1 つ。テーマを初めて足した commit 13 個と、その後に集計を変えた commit の組 621 通りの全部で、revert は `lineage-quality-v1.json` でぶつかった（`git merge-tree` で計算だけした）。このときは取り下げのかたまりを使う。
- **残る穴**（どれもコードの変更が要り、この PR では直さない。手順書に避け方を書いた）: (1) 取り下げの merge から本番の記録までの間、`theme-on-demand` の data-only の検査は、記録された版との差をテーマの削除とみなし、関係の無いテーマの依頼も落としうる（`dataOnlyCheckCli.ts`）。(2) 取り下げたテーマをだれかが頼むと、また作られて公開される（抑止リストが無い。design 51 の C4）。(3) DO の `pointer.prod` は取り下げた版を指したまま。R2 から配る段（19.8.7）の前に、取り込みで今の develop に合わせる。
- 見張りの `themes:drop` は 1 回だけ知らせうる（次の日から新しい数が基準）。

**merge の前の条件**: オーナーの承認、最初のテーマの決定、新しい head の CI が緑、手での merge。merge の後は、ゲートのずれの集合のファイル（`publisher-object.ts`・`rules.ts`）が変わるので、`pipeline-deploy.yml` の成功を待ってから手順を始める。

### 19.9 新しいテーマの依頼を Cloudflare へ自動で流す（#1108 の 2）

> **2027-01-01（#1148、D-57-60）**: 「途中の改善」（§19.9.11）を入れた。最後に記録された公開から後が Publisher の App の commit だけで、変わったのがテーマのデータだけのとき、`pages.yml` は先に公開し、全テストを後に流す。条件・失敗したときの道は設計 54 §4.4。条件に合わないときは、この節に書いた今までの動きのまま。

**実績（2026-12-31、`canary` 3 件とも合格。#1108）**: 要る PR は merge・配備済み。名指しの 3 件を Cloudflare で作って公開した。続けてオーナーの承認を受け、**2026-12-31 23:34 JST に鍵を `{"v":1,"mode":"cloudflare"}` にした。今は新しいテーマの依頼を全部 Cloudflare で作る。** 鍵が無い・読めない・形が違うときに GitHub と読むこと（19.9.2）は変えていない。

| テーマ | 依頼 → 見える | 人の待ちを除く | 公開の commit |
|---|---|---|---|
| Meta-Learning（待たせて放した） | 19 分 28 秒 | 約 13 分 7 秒 | `b3d32ba7` |
| Image Super-Resolution（待たせて放した） | 23 分 10 秒 | 約 14 分 49 秒 | `c16b4cbf` |
| Domain Adaptation（無人） | 11 分 47 秒 | 11 分 47 秒 | `fb3de8d3` |
| Knowledge Graph Embedding（切り替え後の最初の依頼、無人） | 13 分 22 秒（受付から `visible` まで） | 13 分 22 秒 | `2b41d605` |

4 件とも、公開の commit は 1 件に 1 つ、GitHub へ渡ったもの 0 件、本番の知らせ 0 件（練習の 2 件を除く）、ほかのテーマの家系図の変化 0 件。Knowledge Graph Embedding は 28 論文だったので、公開の後に GitHub が拡張版を作った（`f03fd94b`）。配信は GitHub の `pages.yml` のまま。Image Super-Resolution は、公開の後の GitHub の作り直しで誤った関係が 1 本入った（経路ではなく判定の規則の問題。#1123）。画面の目安は「10〜15 分」に直した（19.9.9）。以下は 2026-12-30 の設計の文で、見込みの数字は当時のまま残す。

設計の案。コード・スイッチ・本番は何も変えていない。基準は develop `1923b0dd`（2026-12-30）。Cloudflare の上限と料金は同じ日に公式の docs で読み直した（19.9.17）。数字は【実測】と【見込み】を分けて書く。

#### 19.9.1 結論

1. **行き先は KV の 1 つの鍵で決め、既定は GitHub。** 名指ししたテーマだけ（`canary`）→ 全部（`cloudflare`）の順に広げる。戻すのは、遮断器を開いて鍵を 1 つ書くだけ。
2. **進めるのは本番 Worker の Workflow 1 本**（D-57-44）。Workflow が死んだときのために 5 分ごとの見回りを置く。
3. **公開の前なら、どこで失敗しても GitHub の経路へ渡す**（別名のテーマが公開済み・取り下げ済み、は渡さず止める）。二重に公開しないことは **develop の先端**が決める: どちらの経路も、先端にそのテーマがあれば何も書かない（GitHub の側は新しい入力 `new_only`）。Publisher に新しい op は足さない。
4. **迷ったら GitHub。** image が古い・別の依頼が動いている・上限を超えた・何かが読めない、はどれも待たせず今の経路へ流す。
5. **この段では速くならない。** 依頼から見えるまで約 12〜13 分の見込みで、今と同じか少し長い（19.9.11）。得られるのは、運用者なしで Cloudflare から公開できることと、次の段（R2 から配る）の土台。
6. 作るのは PR 7 本。どれも、鍵が無い間は訪問者の依頼の扱いを変えない（取り下げの一覧だけは両方の経路に効くが、空なら何も変わらない）。

**今の道と、足す道**

```
POST /api/themes … 今の確かめと件数の上限は同じ
  └ 台帳で slug を取る ─ github ─→ theme-on-demand.yml（今のまま）
                      └ cloudflare ─→ Workflow
 Workflow: 事前の確かめ → A・V を起こす → 待つ → 確かめだけ → 公開 → サイトに出るのを待つ → 片付け
              └────── 公開の前の失敗 ──────┘
              台帳を github に → theme-on-demand.yml（同じ request_id、new_only=true）
```

#### 19.9.2 切り替え（D-57-47）

鍵 `theme_route`（`CONFIG_KV`）の値は JSON 1 つ: `{"v":1,"mode":"github"}`、`{"v":1,"mode":"canary","slugs":["…"],"hold":true}`（1〜10 件。`hold` は省くと true）、`{"v":1,"mode":"cloudflare"}`。

- **`github` と読むもの**: 鍵が無い・KV の例外・JSON でない・知らない `v` や `mode`・余分な欄・`slugs` の形の誤り。読むのは依頼 1 件につき 1 回。
- **`canary`**: slug が一覧と完全に同じときだけ Cloudflare。訪問者を無作為に割り振る形は、件数が少なく、起きたことをテーマと結びつけにくいので採らない。
- **変わる速さ**: KV はほかの場所から見えるまで 60 秒以上かかることがあり、「鍵が無い」も覚えられる。だから**戻した後の数分は、まだ Cloudflare へ行く依頼がありうる**と考える。
- **すぐ止める**: 遮断器（`QuotaCounter` の DO の行）。台帳に書くのと同じ 1 回の操作で見るので、開いた直後の依頼から GitHub になる。運用者が開閉でき、19.9.8 の条件では自動で開く。**閉じるのは運用者だけ。**
- **動いている依頼**: 行き先は**受付で 1 回だけ決めて台帳に書く**。途中で鍵は読み直さない（KV の古い値や一時の例外で、合格した run を捨てないため）。各段の頭で見るのは遮断器だけ。開いていれば、`applying` より前のものは GitHub へ渡し、`applying` からは最後まで進める。**だから `github` に戻す手順には、遮断器を開くことを含む**（19.9.16）。

順番は「受付の確かめ・件数の上限（今のまま）→ 台帳で slug を取り、行き先も決める → 起動」。台帳が答えないときは、今と同じく重複の確かめなしで GitHub。ただし `new_only=true` を付ける（別の依頼が公開したばかりのテーマを作り直さないため）。

| 案 | 長所 | 短所 |
|---|---|---|
| ★ a. KV ＋ DO の遮断器 | 配備なし。`accepting` と同じ使い方。すぐ止まる分もある | 見る所が 2 つ |
| b. Worker の var | 履歴が git に残る | 戻すのに merge と配備。配備が失敗すると古い値のまま |
| c. DO の値だけ | すぐ変わる | 運用者の入口が壊れると戻せない |

#### 19.9.3 進める仕組み（D-57-48）

| | ★ a. Workflows ＋ 見回り | b. 別の DO の alarm | c. Cron だけ |
|---|---|---|---|
| 1 回の長さ | step の実時間は無制限。CPU は既定 30 秒 | alarm 1 回 15 分 | 1 回 15 分 |
| 待ち | `step.sleep`（最長 5 年） | alarm を置き直す | 次の刻みまで待つ |
| 記録 | 段ごとの結果が 7 日（最長 30 日）残る | 自分で書く | 自分で書く |
| 落ちたとき | 終わった step は飛ばして続ける。step は 2 回以上動きうる | 失敗は 6 回までやり直し | 次の刻み |
| 足すもの | Workflow の class と binding、Cron 1 本 | DO の class と段取りの全部 | 段取りの全部 |

**Worker の出し直しに耐えること**: develop への merge のたびに `paperpilot-themes` は出し直される。**App の公開の commit も出し直しを起こす**【実測: `63dd8005` で Workers Builds が 45 秒で成功】。つまり、公開した依頼はほぼ必ず自分の途中で出し直しに会う。

- DO は既定で最長 300 秒まで古いコードで動き、その後で作り直される。保存した行は残るが、途中の呼び出しは失敗しうる。
- 動いている Workflow が出し直しでどう扱われるかは、読んだ docs に書かれていない。**どの step も途中で切れて、もう一度動く前提で作り**、公開しない練習で確かめる（19.9.15 の 5）。
- step の名前は固定し、意味を変えるときは新しい名前にする（終わった step の結果は名前で引かれる）。

**段**（instance の ID = `request_id`。`theme-<uuid>` は 42 文字で、上限 100 文字と使える文字に合う）

| 段 | すること | 二度目に動いたら |
|---|---|---|
| 1 `preflight` | 遮断器・取り下げの一覧・`PUBLISHER_ENABLED`・Publisher の空き（読むだけの `prod_publish_inspect`）・両方の slot の空き・image のずれ（19.9.7）・T にそのテーマも別名も無いこと（今の `lookForTheme`）。T と木の id を決めて記録 | 記録した T を使う |
| 2 `start` | 台帳を `accepted → building`。A（`candidate`）を内部の入口で起こし、V（`prefetch`）は 90 秒後か A の終わりに `start-v-n` で起こす（#1187、19.7.11）。run の ID は `request_id` から決める | pipeline の DO は使った run の ID を覚えているので、2 つ目は起きない。`status` で追う |
| 3 `wait-n` | 10 秒ごとに（A が終わった後は 2 秒ごと、60 回まで。19.9.18）両方の状態を見て、台帳に `heartbeat_at` を書く。終わったかどうかは下の「A と V の終わりの見方」で決める。**A の開始から 15 分で打ち切る**（遅い run のための上限で、落ちたことを知る手段ではない） | 読むだけ |
| 4 `check` | 確かめだけ（今の関数）。**待たせない依頼では省き、公開の仕事が同じ検査をする（19.9.18）**。`dry_run` なら台帳を `building → verified`。`busy` と一時の読み取りの失敗は 60 秒おきに 3 回まで。ほかは 19.9.4 の表 | 読むだけ |
| 5 `apply-n` | 台帳を `verified → applying`（できなければ何もせず終わる）。`runProdPublish` を 1 step に 1 回、step の自動のやり直しは 0。1 回ごとに `heartbeat_at` を書き、`retry`・`deferred`・`busy` は 60 秒後に次の番号の step。依頼の 30 分を過ぎれば DO が `failed` で終わらせるので、必ず終わる | 同じ依頼の 2 回目は公開を増やさない（§19.7.7） |
| 6 `visible-n` | サイトの `themes-manifest.json` にその slug が出るまで 15 秒ごとに見て、`heartbeat_at` を書く。5 分たっても `pages.yml` の run が無ければ 1 回だけ起こす。30 分出なければ止まった印・遮断器・`alert.yml`（19.9.8） | 起こす前に run を探す |
| 7 `after` | 追いかけの作り直しを今の `upgrade` ジョブと同じ条件で 1 本だけ頼む（下）。`tests.yml` を develop で流す | 起こす前に run を探す |
| 8 `cleanup` | 両方の slot を止め、台帳を閉じる（止まった印の行は開いたまま。19.9.8）。**失敗の道でも必ず通る** | 止まっているものを止めても同じ |

**A と V の終わりの見方（段 3）**: 途中で止まった A は、`candidate.state` が `pending` のまま変わらない。V の `release.reason` も、本当の原因ではなく `verify_marker_missing` になる【実測、#1108 の失敗の練習】。だから、この 2 つを待ったり理由に使ったりしない。

| 見るもの | 決めること |
|---|---|
| A の `run.outcome` が `failed`・`stopped`・`timed_out` | すぐ GitHub へ |
| V の `verifyWait.error` がある | すぐ GitHub へ。理由はこの値と `source_reason` を記録する |
| V の `run.outcome` が `failed`・`stopped`・`timed_out` | すぐ GitHub へ |
| どちらかの `run.outcome` が `unknown`、または A が `exited` なのに候補がまだ無い | 記録の遅れがありうるので 60 秒だけ待ち、変わらなければ GitHub へ |
| V が `exited` で、版が書かれた | 段 4 へ |
| V が `exited` で、版が無い | GitHub へ。理由は V の判定（`gate_not_pass` など） |

練習では、A を止めてから V が終わるまで 3 秒だった【実測】。

1 件あたりの step は sleep を入れて 200〜250【見込み】。月 100 件でも 2.5 万で、込みの 50 万に収まる。

**追いかけの作り直し（段 7）**: 今の GitHub の経路には 2 つある。Cloudflare で作ったテーマにも両方要る。A は GitHub の 1 回目と同じく arXiv の本文を 10 件までしか読まないので、`arxiv_rebuild` を省くと今より関係が欠けたまま残る。

| 条件（A の `lineage.json`・`result.json` から。GitHub の run と同じ式） | 頼むもの |
|---|---|
| 深さ 1 で、論文 30 未満か関係 5 未満 | `expand=true`、`request_id` は `expand-<元の依頼>` |
| 上に当たらず、`arxiv_html_truncated` が true | `expand=false`、`request_id` は `arxiv-rebuild-<元の依頼>` |

どちらも公開済みのテーマの更新なので `new_only` を付けない。今の `dispatchInputs` は `theme-<uuid>` だけを受け、`expand` の欄も無いので、**専用の起動の関数を別に作る**。

**見回り**（Cron `*/5`。今の毎日の Cron とは `controller.cron` で分ける）。台帳の開いた行のうち、`heartbeat_at` が 10 分より古いものだけを引き取る。待ちの段は 1 回見るごとに書くので、遅いだけの run は取らない。開いた行が無ければ何もしない。

1. `heartbeat_at` を「古い値なら今に」で書き換える。負けた見回りは何もしない。
2. **先に Workflow の instance を `terminate()` する。** もう無い・終わっている、は成功。結果が分からなければ次の回。
3. `applying` より前なら slot を止めて GitHub へ渡す。`applying` なら `runProdPublish` を 1 回だけ呼び、続きは次の回。`committed` ならサイトの一覧を 1 回見る。**ほかの段は動かし直さない**（段 7 が抜けたら、そのことを知らせる）。

**実装（PR 5、`apps/api/src/theme-route/`）で決めたこと**

- この版は練習だけを動かす。Workflow に渡す手は、Publisher の読むだけの op 1 つ、影のバケットの読み取り、`contents: read` の token だけ。公開の関数、書き込みの token、`GH_DISPATCH_PAT` は渡さない。
- 練習の行は `inflight:~rehearsal:<slug>`。台帳の規則はそのまま使い、動けるのは `building` と `verified` までで、`end` で閉じる（`would_publish`・`would_hand_over`・`would_refuse`）。件数の上限と「続けて 3 件」は数えない。遮断器は共通。
- 台帳が `state_mismatch` か `no_row` と答えたら、Workflow は slot も止めずに終わる。その組は引き取った側のもの。
- 起動と停止は、落ち着くまで 10 秒おきに 18 回まで呼ぶ。止められなければ「止まった」印を付け、行は開けたままにする。
- 見回りは `accepted` の行だけは、instance の終わりを確かめられなくても閉じる（まだ何も起こしておらず、古い epoch では先へ進めない）。ほかは、終わったと分かるまで slot も止めない。1 時間たっても終わらなければ印を付ける。
- `trip` は原因（理由と、`request_id` か `run_id`）を遮断器の行に 50 件まで覚え、同じ原因には `changed: false` と答える。4 つの理由は `trip` だけが受け、`stuck` は `use_trip` で断る。
- 知らせは、読んだ `seq` で先に起こし、起こせたらその `seq` を記録する。書く理由は `by: "auto"` のものだけで、無ければ決まった文にする。
- 知らせは出たのに台帳へ記録できないときは、それをログに残し、CONFIG_KV に番号と時刻を書いて、同じ番号の知らせを 6 時間は繰り返さない（台帳と同じ DO には頼らない）。KV も読めなければ知らせる。
- `scheduled()` の道は 3 つ: 見回りの Cron、毎日の Cron（`watchdog/cron.ts`）、それ以外は記録だけして何もしない。
- 見回りが引き取るのは練習の行だけ。訪問者の行の引き取り、先端をもう一度見てから渡すこと、起動は PR 6。

**実装（PR 6 の前半、`visitor.ts`・`handoff.ts`・`publish.ts`・`site.ts`・`patrol-visitor.ts`）で決めたこと**

- 大きくなったので 2 本に分けた。前半は公開・渡す・見届ける・見回り（受付からは届かない）。後半は受付の接続・`canary` の待ちと放す操作・状態の API の直し。
- 段 1〜4 は練習と同じ関数（`createBuild`）。その後は別のファイルで、手も別に作る。練習の側はどれも import しない（`prodScope1082.test.ts` で固定）。
- step は `apply-n`・`hand-off-n`・`visible-n`（やり直し 0）と `after-*`・`tests-n`。どの step も、何をするかは台帳の行を読んで決める。例外は「分からない」と読み、次の番号でもう一度見る。
- slot は公開の**前**に止める。A も V も自分で終わっているので、止める答えが無くても公開は止めない。
- 見回りは引き取り（epoch を上げる）の後、5 分ごとに 1 回ずつ同じ関数を呼ぶ。「止まった」印のある行も見続け、原因が消えれば自分で進む。
- **自分の移動の直後でなければ、起動は 2 分待ってから**: 前の呼び出しが起こした run が検索に出るまでの間。待ちの後は先端も読み直す。
- 待ちの上限: 先端が読めない・Publisher の答えが決まらない・起動を断られた、は 60 分。`PUBLISHER_ENABLED` が無いのは 30 分。過ぎたら「止まった」印。
- `github:sent` の行は、run が終わって 6 分たってから先端を見て進める（一覧の遅れと `cpu-retry` のため）。run が見つからないまま 20 分たっても先端に無ければ `failed`。
- 印の付いた依頼が失敗した理由は DO の行に残り、`prod_publish_inspect` の `routed` で返る。証・digest・目録の食い違いは `publish_proof_refused` で遮断器をすぐ開く。記録が無いだけ（`verify_run_manifest_missing`・`verdict_missing`）なら開かない（#1162、19.9.18）。
- `PUBLISHER_ENABLED` は DO が、依頼の記録・引き受け・`prepare_commit` の 3 か所で見る（印の付いた依頼だけ）。`prepare_commit` で消えていたときは、develop に何も書かず、依頼は GitHub へ渡る。
- 見つけた穴: `prepare_commit` の答えだけが失われると、依頼は `failed`、版は `committing` のまま残り、(ii) がいつまでも成り立たなかった。仕事の側で「載ったかもしれない」に入れ、次の回の先端の確かめで片付ける。
- 段 7 が始まったら行に `after` を書く。サイトに出て 10 分たっても無ければ、見回りが 1 回知らせる。

**実装（PR 6 の後半、受付・`release.ts`・状態の API）で決めたこと**

- 受付は、件数の上限の後に鍵を 1 回だけ読む。`github` と読めば今の道だけを通り、台帳の新しい操作も Workflow も呼ばない（`today1108.test.ts` を develop の前の src でも流し、束でも確かめる）。
- 受付が Workflow を作れなかったときの「渡す」は、行が `accepted` の間だけ。先へ進んでいれば Workflow が動いているので何もしない。作る呼び出しは 10 秒、渡すのは 20 秒で打ち切り、続きは見回り。Cloudflare の行ができた後は、何が失敗しても `queued` と答える。
- 待ちの step は `hold-n`（20 秒おき）。Container は待つ前に止める。待たない依頼も `hold-1` で行を 1 回見る。待っている間に遮断器が開けば渡す。
- 放す操作は `release {request_id, tests_run_id}`。版そのものと比べる: run が見た commit の木 = T の木に、版の目録のファイル（`git_blob`）を載せたもの。1 つでも多い・少ない・違うなら断る。行の `version_id` も同じ transaction で比べる。
- 状態の API: 行のある ID は上限に数えず、3 秒は覚えた答えを使う。`failed` の行は見回りが develop を見た後なので、一覧の遅れを待たずに失敗と言う。
- 渡す前に何も作っていなければ（`handoff.from` が `accepted`）、`rebuilding` を付けない。

**実装（canary の前の直し）で決めたこと**

- 証や中身の食い違い（すぐ知らせる理由）は `PROOF_REFUSAL_RE` の 1 か所。`rules.ts` の断る理由は、すべてテストの 2 つの一覧のどちらかに載せる（載せ忘れた新しい理由は CI で落ちる）。やり直しを使い切った依頼は、最後の理由を `<理由>:attempts_exhausted` で残す。
- 何かを起こす前に、行に印を書く: `dispatch`（GitHub の作り直し）・`rebuild`（追いかけの作り直し）。次の人は、印から 2 分たって run の一覧に無いときだけ、もう一度起こす。これで二重はほぼ無くなるが、GitHub の一覧が 2 分を超えて遅れれば起こりうる（どちらも公開は二重にならない）。
- 緑で終わった `pages.yml` でも、5 分たってサイトに出ていなければ 1 回だけ流し直す（古いとして飛ばされた公開も緑で終わるため）。落ちたときの流し直しと合わせて 1 回。
- `tests.yml` の結果は、Workflow が約 35 分見て、分からなければ知らせる（遮断器は開かない）。Workflow が先に死んだら、見回りがサイトに出てから 41 分より後に見て、結果を読むか、分からないと知らせる。
- `release` は、見回りが引き取った行（`epoch` が 1 でない）と、A の開始から 28 分を過ぎた行を断る（`not_waiting`・`too_late`）。公開の仕事は 30 分で断るので、間に合わない依頼を「放した」と答えない。
- この経路の GitHub への呼び出しは 1 回 20 秒まで、受付の鍵の読み取りは 2 秒まで。
- 遮断器を閉じた知らせは `alert.yml` の `status=note`。開いている Issue があればコメントし、無ければ何もしない。
- `POST /api/theme-route/pat_check`（`PUBLISHER_TOKEN`）: `{}` は `GH_DISPATCH_PAT` で run の一覧・run とそのジョブ・develop・commit・木・compare を読むだけ。`{"start_tests":true}` のときだけ、全部読めて、直近に動いている `tests.yml` が無ければ、develop で `tests.yml` を 1 回起こす。ワークフロー名とブランチはコードに書いてあり、本文からは変えられない。

2 つ目の Cron を足す PR は、`wrangler-config.test.ts` の「Cron は 1 本だけ」と、`wrangler.jsonc` の「2 本目を足さない」の注記も直す（有料の枠では 1 アカウント 1,000 本まで。19.9.17）。

#### 19.9.4 公開する経路を 1 つにする（D-57-49）

**決めるのは develop の先端だけ。** develop は fast-forward だけで動くので、「先端にそのテーマが無いことを見て、その先端の上に積む」を両方の経路が守れば、2 つ目は必ず負ける。

| 経路 | 守り |
|---|---|
| Cloudflare | **今ある。** T にそのテーマが無いことと、更新の直前の先端に無いことを見る。commit X の親は T で、強制なしで入れる。先に GitHub が公開していれば `theme_not_new` か `not_fast_forward` |
| GitHub | **足す: 入力 `new_only`**（既定 false）。下 |

**`new_only` が無いと何が起きるか**: 今の promote は、生成の始めの commit と先端の間で候補のパスが変わったときだけ断る（`candidate paths changed…`）。**X が載った後に取り出した run は、X を含む所から始まるので通り、作り直して更新として公開する。**

- **付けるとき（true）**: Cloudflare から渡すとき。経路の鍵が `github` 以外のとき（上限や同時の依頼で GitHub に行くものも）。台帳が答えないとき。
- **付けないとき**: 鍵が無いか `github` で、台帳が答えた依頼（送る本文は今と同じ）。`expand-…` と `arxiv-rebuild-…`。運用者が手で起こす run。
- **見る所は 2 つ**: (1) 生成の前。無駄な生成を省くだけ。(2) **promote の各回で、先端を取り直した直後**。こちらが守り。今の「候補のパスが変わった」の確かめより前に置く。push に負けてやり直す回も見る。
- **「ある」の定義**は Cloudflare と同じ: `data/published/themes/<slug>` か、`themes-manifest.json` の行。
- **run の 2 回目以降の試行（Re-run）で「ある」なら、赤で終わる**（(1) も (2) も）。前の試行が push だけして公開の前に落ちた commit かもしれず、緑だと「出た」と読まれるため。
- **あれば何も書かずに成功で終わる**（`changed=false`）。(1) で終わるときは、後ろの step と、`always()` のキャッシュの保存も飛ばす。
- `cpu-retry` は `new_only` を引き継ぐ。`upgrade` が起こす 2 つの追いかけには渡さない。

**依頼の台帳**（`QuotaCounter` の DO。今の `inflight:<slug>` の行を広げる）は、二重の仕事を省き、訪問者に状態を見せるためのもの。公開の正しさは台帳に頼らない。1 行に `request_id`・`route`・`phase`・T・run の ID・`heartbeat_at`。変えるのは「今の値がこれなら」の形だけ。

```
accepted → building → verified → applying → committed → visible
    └────────┴───────────┴───────────┴─ 渡す ─→ github（dispatch: pending → sent）
```

- **Cloudflare の開いた行と、`dispatch: pending` の行は期限を持たない。** 今の `live()`（50 分で無視）と `sweepExpired`（期限の数字が無い行も消す）を直し、どちらもこの行を消さない。`sent` になった行と終わった行は、今と同じ 50 分で消える（失敗はすぐ放す）。
- `request:<request_id>` → slug の索引を、行と同じ transaction で書いて一緒に消す（状態の API は `request_id` しか持たない）。
- **`route` の無い今の形の行は `github` と読む。** 切り替えの時に動いている GitHub の依頼も重ならない。
- 開いた行がある間は、台帳のコードを前の版に戻さない（前の版の掃除が行を消す）。

**渡してよいとき**

| 台帳 | 条件 |
|---|---|
| (i) `accepted`・`building`・`verified` | 台帳を `github` に変えられれば、それだけでよい。遅れて動いた Workflow は、自分の `verified → applying` で負けて終わる |
| (ii) `applying` | Publisher（今ある読むだけの `prod_publish_inspect`）の答えで、依頼が `failed` か行が無く、かつ `in_flight` が false。そのうえで develop の先端にテーマが無い |

(ii) で**先端にテーマがあれば渡さず、`committed` にして段 6 へ進む**。修復が断った版（`superseded`）も、台帳（ledger）が `on_ref` の版も、commit は develop に載っているのでここに入る。先端を読めない間は渡さずに待つ。

**柵（`fence_request`）は作らない。** 確かめたこと:

- `failed` になった依頼は、今ある規則が断る（`enqueue_container` は `request_already_failed`、登録と `prepare_commit` は `verify_request_failed`）。
- `not_fast_forward` は、版を `abandoned`、依頼を `failed` にして終わるので、そのまま (ii) に当たる。
- 更新の答えが失われ、X が載らず、develop も動かないとき: 次の仕事が「載っていない」と決め、30 分の内なら同じ依頼でやり直し、過ぎていれば `verify_request_expired` で `failed`。どちらも先へ進む。前の案の「先端が T から動くまで渡さない」は、ここで止まるので外した。
- 渡した後に X が遅れて載っても、GitHub の run は何も書かずに終わる。先に GitHub が載せれば、X は fast-forward にならない。

**DO に足すのは 1 つだけ**: 今は、本番の依頼が `failed` で終わると、消すのに人の操作が要る知らせ `prod_request_failed`（「新しい id で出し直す」）が必ず出る。Workflow が起こした依頼には、`enqueue_container` で「失敗したら GitHub へ渡す」印を付け、`failRequest` はこの印があれば知らせを出さない。時間切れの失敗にも効く。運用者の route からは付けられない。`prod_commit_unresolved` と `prod_commit_superseded` は今まで通り出す。渡すのが続いたことは遮断器が知らせる（19.9.8）。

**渡す前に必ず**（(i) も (ii) も、Workflow でも見回りでも同じ関数で）先端を `lookForTheme` と止める一覧で見る: 同じ slug → 段 6、別名 → 止めて案内、一覧にある → 断る、読めない → 待つ。step の答えが失われて断られた理由が分からなくても、渡してはいけないものを渡さないため。

**GitHub へ渡す手順**: 台帳を `github`（`dispatch: pending`）→ 同じ `request_id` の run を探す → 無ければ `new_only=true` で起こす → `dispatch: sent`。**run の検索が失敗したら「無い」とは読まず**、次の見回りでもう一度探す。探しても見つからず 2 本起きたときは、後の run が何も書かずに終わる（無駄になるのは Actions の時間だけ）。

**受付で Workflow を作れなかったとき**: 台帳を `accepted → github` に変えてから渡す。変えられなければ Workflow がもう動いているので、起こさずに `queued` と答える。

**渡すもの・渡さないもの**

| 起きたこと | 行き先 |
|---|---|
| 事前の確かめで落ちた・A か V が起きない・落ちた・15 分を過ぎた・`code_drift`・`not_fast_forward` | GitHub |
| Publisher がふさがっている（`busy`） | 段 4 で 60 秒おきに 3 回まで待ち、だめなら GitHub。`applying` の後は (ii) まで待つ |
| V のゲートが不合格 | GitHub（1 回だけ）。同じ関門がかかるので基準は変わらない。訪問者が自分で頼み直すのと同じ |
| 別の仕事が先に同じテーマを公開した（`theme_not_new`） | 渡さない。段 6 へ進んで見えるのを待つ |
| 別名のテーマが公開済み（`theme_alias_published`） | **渡さない。止めて、今あるテーマを案内する。** GitHub の promote は別名を見ないので、渡すと Cloudflare が断ったほぼ同じテーマが出てしまう |
| 取り下げの一覧にある | 渡さない。断る |
| develop に入った後の失敗 | 渡さない（19.9.8） |

はじめから GitHub に行く依頼は、今と同じく別名を見ない（この段では変えない）。

#### 19.9.5 同時の依頼と develop の動き（D-57-50）

- **同じテーマが 2 回**: 今と同じく、先の依頼の `request_id` を返す。経路が違っても同じ台帳なので重ならない。
- **違うテーマが同時**: Cloudflare で動くのは 1 組だけ（slot が 2 つで、A と V で使い切る）。2 件目は待たせず GitHub。同時の依頼は、公開しないテストでも**試していない**（19.9.15 の練習 6 で確かめる）。
- **途中で develop が動いた**: 公開は `not_fast_forward` で断られ、develop には何も書かれない。**Cloudflare でのやり直しは 0 回で、すぐ GitHub へ 1 回だけ渡す。** やり直すと新しい T で約 5 分を最初から使い、また動けば同じになる。GitHub の promote は新しい先端で 3 回まで自分でやり直す。それもだめなら依頼は失敗で終わり、訪問者が頼み直せる（自動では繰り返さない）。10 分の窓に動く割合は 7 日で 11.6%・30 日で 6.0%【実測、D-57-39】。このとき訪問者の待ちは約 5 分延びる。
- **GitHub の公開が Cloudflare の公開とぶつかった**: promote が新しい先端で 3 回までやり直す（今のまま）。

§19.8.7 では D-57-39 の c と b を「自動で流す前に必須」としていた。あれは失敗した依頼に行き先が無い前提だった。GitHub へ渡す道ができれば、c と b は速さの改善になる。**作る線: A を起こした直近 50 件のうち、`not_fast_forward` で渡したものが 13 件（26%）以上。** 前の案の「20 件の 1 割」は普段の割合（6〜12%）と同じ高さで、普段が 11.6% でも 41% の確率で偶然に超える。新しい線なら 0.4%（二項分布の計算）。

#### 19.9.6 無人で動かすスイッチと上限（D-57-51・D-57-52）

**入口**: pipeline の Worker に名前つきの entrypoint `RoutedRuns` を足し、本番 Worker が service binding で呼ぶ。URL は無い。

- できることは 4 つ: 組を起こす・A だけを先に起こす（#1187）・組の状態を見る・組を止める。受けるのは `request_id`・テーマ名・T・木の id だけ。**CLI の引数・証のスイッチ・型・レーンは entrypoint の中で固定**し、呼ぶ側は変えられない。
- 1 回の上限は 14 分（#1150 までは 20 分。今の 90 分は運用者の run のまま）。slot がふさがっていれば断る。
- **entrypoint 自身も 1 日 10 組で断る**（UTC。数は `shadow-0` の DO が持つ。練習も数える）。台帳の上限は呼ぶ側にしか無いので、呼ぶ側が壊れても 1 日 約 $1.2 で止まる。
- `PIPELINE_ENABLED` と `PIPELINE_TOKEN` は運用者の HTTP の入口だけを守る。**この secret を消しても、自動の経路の Container は止まらなくなる**。止めるのは遮断器。runbook も直す。**依頼ごとに入れたり消したりはしない**: 入れてから落ち着くまで約 80 秒、消した後も約 20 秒は答えが混ざる【実測】。自動の経路はこの secret を読まない。普段は消えたままなので、自動の配備の「消えるまで待つ」もそのまま使える。
- 配備の順: service binding は相手の Worker と entrypoint が先に要る。**entrypoint の PR を配備してから、binding の PR を merge する。**

**実装（PR 2、`apps/api/src/pipeline/routed-runs.ts`）で決めたこと**

- `start({request_id, theme, tip, tree})`・`status({request_id})`・`stop({request_id})`。`request_id` は `theme-<uuid>` か `rehearsal-<uuid>` だけ。run の ID は `a-<request_id>` と `v-<request_id>`。
- 事前の確かめ（slot の空き・image の commit・今日の組の数）は、起こす前の `request_id` で `status` を呼ぶ。`image_commit` が null なら古い image と同じ扱いにする。
- `busy` と `daily_limit` は数えずに断る。A を起こす直前に数え、起動に失敗しても数は戻さない。同じ依頼を別のテーマ・T・木で呼ぶと `request_mismatch`。
- 数えてから 30 分を過ぎた依頼は始まらない（`request_expired`）。run の ID の記録は約 3 時間で消えるので、これが無いと古い依頼が数えずにまた起きる。
- `stop` した依頼は二度と始まらない（`request_stopped`）。数える前に来た停止も 7 日覚える。途中の起動に当たると `stop_incomplete` で、もう一度呼ぶ。
- `start` が失敗しても、起きた A を自分では止めない（`a_started: true`）。呼ぶ側が、`retryable` ならもう一度 `start` を、違えば `stop` を呼ぶ。A の後で V の slot がふさがっていたときの `busy` は `retryable: true`。
- 14 分は run の上限で、見張りの期限ではない。動いたところを一度も見ていない Container は、上限や `stop` の後も開始から 90 分まで 30 秒ごとに見て、後から起動したら止める。その間も slot は空きとして使える。

**止める手段（速い順）**: 遮断器を開く（次の依頼から）→ `theme_route` を `github`（60 秒以上）→ `PUBLISHER_ENABLED` を外す（公開そのものを止める。運用者の公開も止まる。`applying` の依頼は、戻すまで動けない。19.9.13）→ `accepting=false`（両方の経路の受付を止める）。

**費用**: CPU を使い切り続けたとして、A（2 vCPU・4 GiB・16 GB）は 1 秒 $0.0000511、V（4 vCPU・4 GiB・20 GB）は 1 秒 $0.0000914（#1187 から。19.7.11）。込みの枠は引いていない。

| | A と V の合計 | 1 件 | 月 10 件（#1184） |
|---|---|---|---|
| 普通（約 220 秒 ＋ 約 170 秒） | 390 秒 | $0.03 以下 | 約 $0.3 以下 |
| 最悪（両方が 14 分の上限まで） | 1,680 秒 | $0.120 | 約 $1.2（#1187 までは約 $1.5） |

- **上限は台帳が数える**: 1 日 10 件・1 か月 10 件（UTC。#1184 までは 100 件）。超えたら断らずに GitHub へ流す。Containers は公式の支出の上限の対象に無いので、これが実際の歯止め。予算の知らせ（メール）は止める力が無いので補助。
- **いたずらへの備え**: 今の上限（同じ接続から 1 時間 5 件、全体で 1 時間 10 件・1 日 40 件）は両方の経路の前にあるので変えない。Cloudflare の側は同時 1 件と 1 日 10 件で頭打ちになる。

#### 19.9.7 image が古いとき（D-57-53）

V は、T のコードが image と違えば `code_drift` で版を書かない。直近 7 日（2026-12-23〜30）で develop は 119 回動き、うち 71 回がずれの集合（300 ファイル）に触れた【実測、`git log --first-parent`】。手で配備する今の形では、無人の経路はほとんど動かない。

- **A の前に比べる**: 配備の workflow が image の commit を Worker の var に書く。段 1 が GitHub の compare（image の commit → T）の変わったファイルを、T のずれの集合の一覧と比べる。重なる・300 件の上限に届いた・読めない・祖先でない、はどれも GitHub へ。約 5 分の無駄な run を防ぐための早い確かめで、**正しさを守るのは今まで通り V**。
- **`PAPERPILOT_PIPELINE_AUTO_DEPLOY` を `on`**: 配備は 1 回 約 3〜4 分【実測、直近 2 回で 3 分 16 秒・3 分 56 秒】。ずれている間の依頼は GitHub へ行くので新しい Container は起きず、配備を待たせ続けることもない。
- **配備が動いている run に当たったとき**: 配備は Container が 0 台になるのを待つが、待ちの後に始まった run は切られうる（workflow が知らせる）。Workflow から見れば「A か V が落ちた」なので GitHub へ渡る。

#### 19.9.8 V が流さないテストと、`pages.yml` の失敗（D-57-54・D-57-55）

#1094 の数え方で、公開データを読むのに V が流さないテストは 45 ファイル。

| 組 | 数 | 公開の前 | 読者に出る前 | この設計 |
|---|---|---|---|---|
| 規則に当たらないもの | 18 | 流れない | `pages.yml` が流す | そのまま |
| サイトのビルドが要るもの | 17 | 流れない | `pages.yml` が流す | そのまま |
| `test/system/` | 10 | 流れない | **流れない** | 公開の後に `tests.yml` を develop で流す（段 7） |

**無人の公開を守るもの**: (1) V のゲート G1〜G10（基準は同じ）。(2) `pages.yml` は全テストの後に出す。**ただし、落ちた後に GitHub の経路の依頼が来ると、前の公開との差がデータだけなら、そのテーマと一緒に X も全テストの前に出る。** だから、壊れたものを読者に出さない強さは今の GitHub の経路と同じで、それより厳しくはない。(3) 落ちたら遮断器が開き、次の依頼は GitHub へ行く。

**残る危険: develop に入ったのにサイトに出ない。** 2026-12-29 の最初の公開で実際に起きた。X は develop に入ったが、V が選ばない `gate.test.ts` が `pages.yml` で落ち、運用者がいて約 29 分かかった。**この設計は同じ失敗を防げない。** 今の GitHub の経路と比べると、この点は弱い:

| 同じテストが落ちるとき | 訪問者に見えるもの | その後 |
|---|---|---|
| 今の GitHub の経路、差がデータだけ | テーマは先に出る | 全テストが後で落ち、知らせが出る |
| 今の GitHub の経路、差にコードがある | 依頼が失敗と分かる | promote が断るので develop は動かない |
| **Cloudflare の経路** | **出ない。「準備で止まっています」のまま** | develop は進んでいる。差にコードがあれば、**直すまで GitHub の経路の公開も止まる** |

直すのは人で、**かかる時間に上限は無い**（夜なら朝まで）。自動でできるのは、早く知らせることと、次の依頼を GitHub に回すことだけ。

**それでも 1 件ごとには待たない（D-57-54 の a）理由**

- 公開の前に全部流す練習は GAN で合格し、**6 分 1 秒**（A の開始から 11 分 10 秒）だった【実測、1 回】。常設すると見えるまで約 18〜19 分【見込み】になり、今の GitHub の経路（中央値 13.3 分）より遅い。
- 公開を始めるまでが 5 分から 11 分に延び、develop が動いて断られる窓も倍になる。
- Worker がブランチを作って push する権限と段取りが要る。今は運用者の手で行っている。
- 12-29 の原因（集計の日付が進むと落ちる）は直してあり、GAN の練習では日付が 12-30 に進んでも落ちなかった。#1094 の調べで、テーマを 1 件足しただけで落ちるテストは 0 件（読んだ範囲で、実行したのは GAN だけ）。

**条件（守れなければ a は採らない）**

1. **`canary` の最初の 2 件は、公開する版そのもので全部のテストに通してから出す。** `canary` の Workflow は `verified` で待ち、運用者がその版で手順 5-2 を流し、テストの run の ID を付けて放す。コードはその run が成功で、確かめた版と同じことを見てから `applying` へ進む。生成の開始から 30 分の内に放されなければ GitHub へ渡す。1 つでも落ちたら、直すまで切り替えない。3 件目は待たせず、無人で最後まで進むことを確かめる。待つかどうかは `canary` の鍵の欄で決め、`cloudflare` では待たない。
2. **自動の経路で「develop に入ったのにサイトに出ない」が 1 回でも起きたら `github` に戻す。** 原因を直すだけでは再開しない。b か、19.9.11 の「途中の改善」（先に出して後で全テスト。今の GitHub の経路と同じ順）ができてから再開する。`pages.yml` の流し直しで出たもの（一時の故障）は数えない。戻すのは人の記憶ではなくコード: 止まった印が遮断器を開く。待ち行列が長かっただけで、直しも流し直しもなくサイトに出たときは、運用者が理由を記録して閉じてよい。

**運用者が 1 件ずつ出すときの手順 5-2 は変えない。**

**#1148 の後（D-57-60）**: 条件に合う公開では、上の表の Cloudflare の行は「テーマは先に出て、全テストが後で落ち、知らせが出る」（GitHub の経路の 1 行目と同じ）になり、「develop に入ったのにサイトに出ない」は起きにくくなる。無くなるわけではない: 間に merge があるとき・配備が落ちたときは今までどおり。条件 2 の再開の決まりは変えない。

**Worker は変えなくてよい**: `watchSite` は run の結果より先にサイトの一覧を見るので、公開後の全検査が続いている間でも、一覧に出た次の見回し（15 秒ごと）で `visible` にする。訪問者の画面の段も台帳（`committed` = 公開中）から決まり、`pages.yml` のジョブ名を読まない。後で run が赤になっても行は閉じているので、流し直しも遮断器も動かない（`visitor1108.test.ts` で固定）。`prod-e2e` は run が緑で終わってから動くので、公開の約 6〜7 分後になる。全検査が赤なら動かず、知らせだけが出る。

**`pages.yml` が落ちたとき**

1. 同じ commit を含む後の run が動いていれば、それを待つ（pending は新しい push に置き換わる）。
2. 無ければ `pages.yml` を 1 回だけ流し直す（一時の故障のため）。
3. それも落ちたら遮断器を開き、台帳の行に「止まった」印を付け、**すぐ `alert.yml` を起こす**（channel は `watchdog`。テーマ・commit・run）。起こせなければ次の見回りでやり直し、それもだめなら毎日の見張りが出す（最長 24 時間）。訪問者には「公開の準備で止まっています」。
4. 人が、直して流し直すか、runbook の手順 8 で外す。App は自動で戻さない（消すのは人の PR だけ。D-57-15・D-57-46）。

**止まった行**は消えない。見回りはサイトの一覧を見続け、出れば閉じる。毎日の見張りは、行がある間は問題として数える。人が閉じる操作は、止まった印のある行にだけ効く。

**遮断器が自動で開く条件**: **台帳の行に「止まった」印を付けたとき（理由を問わない。付けるのが Workflow でも見回りでも、印と遮断器は `QuotaCounter` の同じ transaction で書く）**、`pages.yml` の 2 回目の失敗、公開の後の `tests.yml` の失敗（新しい run に取り消されたものは数えない）、`prod_commit_unresolved`、`prod_commit_superseded`、GitHub へ渡すのが 3 件続いた（同時の依頼・上限・image の古さは数えない）。開いたときは必ず `alert.yml` で知らせる。答えの `breaker_opened` は 1 回しか返らないので当てにしない: 台帳は最後に知らせた番号（`alerted_seq`）を持ち、見回りは `alert_due` が true なら知らせて、その後で `breaker_alerted` に番号を記録する。自動の印は、もう印のある行には何もしない（理由が違っても。運用者が閉じた遮断器をまた開かないため）。

#### 19.9.9 訪問者に見えるもの（D-57-56）

状態の API は台帳を先に見る。**台帳が読めない（2 秒で打ち切る）・行が無い・`github` の行は、今と同じ GitHub の run の検索へ進む。** 今の状態の API は DO を読まないので、DO の不調で GitHub の依頼の表示まで止めないため。Cloudflare の依頼も、今の画面が読める形（`stage` と `conclusion`）で返す。経路の名前・符号・run の ID は出さない。

| 台帳 | 画面の段 | 言葉 |
|---|---|---|
| `accepted` | 処理の順番待ち | 今のまま |
| `building`（A） | 論文収集と関係の判定 | 今のまま |
| `building`（V）・`verified` | 自動検査 | 今のまま |
| `applying`・`committed` | 公開の準備 | 今のまま |
| `visible` | 公開 | 今のまま |
| GitHub へ渡した | 論文収集へ戻る | 「作り直しています。通常より 10 分ほど長くかかります。このままお待ちください。」 |
| 公開の準備で止まった | 止まった表示 | 「家系図はできましたが、サイトに出す準備で止まっています。運営者が確認します。もう一度依頼する必要はありません。」 |
| 別名のテーマが公開済み | 終わり | 「同じ内容のテーマが公開されています。」＋ そのテーマへのリンク |
| 取り下げの一覧にある | 受付で断る | 「このテーマは現在公開していません。」（理由は書かない。窓口へのリンクを添える） |
| 両方の経路で失敗 | 失敗 | 今の失敗の文 |

- 目安の「8〜12 分」は、実測で「10〜15 分」に直した（2026-12-31）。Cloudflare の 3 件が 11 分 47 秒〜14 分 49 秒、GitHub の新しい分野の最近の 2 件が 10 分 57 秒（run 47628731415）と 11 分 30 秒（run 48398184430）で、どちらの経路でも入る。「通常より時間がかかっています」は 13 分から 16 分にした。
- 画面の打ち切り（50 分）は変えない。渡した依頼も、普通は 30 分以内に終わる見込み。
- **渡した依頼の GitHub の run が、落ちた・何も書かずに終わったとき**: develop の一覧（受付と同じ読み方）にその slug があれば失敗にせず「公開の準備」とし、画面は公開の一覧を見続ける。一覧を読めなければ失敗と決めない。
- 失敗で終わったら台帳の行を放し、すぐ頼み直せる。止まった依頼は放さない（二重に作らないため）。

**実装（PR 4）で決めたこと**

- 状態の API の `run` に `notice` を足した: `rebuilding`・`publish_stopped`・`stopped`・`same_theme`（と、そのテーマの slug `theme`）・`not_public`。台帳から答えたときは、言うことが無くても `null` で必ず付く。画面は、一度この印を見たら、印の無い答え（台帳が読めない間の、今の検索の答え）で待ちを終わらせない。
- `building` の A と V は台帳で区別できないので、どちらも「論文収集と関係の判定」。`verified` から「自動検査」。
- 公開の準備より前で止まった行は「処理の途中で止まっています。運営者が確認します。もう一度依頼する必要はありません。」（家系図ができたとは言えないため）。
- 一覧の写しは最大 5 分古いので、終わってから 6 分たつまで「一覧に無い」を失敗と読まない。
- 台帳の読み取りは 1 つの Worker で 10 秒に 60 回まで。超えたら今の検索へ進む。
- `failed`・`closed` の行も、同じように一覧を見てから失敗とする。

#### 19.9.10 取り下げと再依頼（D-57-57、#1091）

運用者がいる間は手順書で避けられた穴のうち、無人で届くもの:

| #1091 の穴 | 無人で届くか | この段ですること |
|---|---|---|
| 取り下げたテーマをだれでもまた頼める。途中の生成も戻してしまう | **届く** | **先に直す**（下） |
| 取り下げの記録までの間、関係ないテーマの依頼が落ちる | GitHub の経路だけ（渡した依頼も入る） | 取り下げの間は `accepting=false` のまま（今の手順）。コードの直しは別 |
| Publisher の指し先が消した版のまま | この段の読者には効かない | R2 から配る前に必須（§19.8.7） |
| 案内が `pages-rollback.yml` を先に書いている | 人の操作だけ | 小さな文の直し。並行でよい |

**止める一覧** `data/config/theme_suppressions.json`: slug の sha256 と日付だけ。理由と名前は書かない。

- **受付が見るのは Worker に同梱した一覧**。develop への merge のたびに Worker が出し直されるので、別に読みに行かない（新しい 503 の原因を増やさない）。出し直しまでの間と失敗したときは古い。
- **守りは公開の直前**: Cloudflare の develop の更新の直前と、GitHub の promote の各回で、先端の一覧を見る（段 1 でも T の一覧を見る）。だから、途中の生成も、受付の一覧が古くても、ここで止まる。読めなければ公開しない。
- 足すのは取り下げの PR の中。テーマを消すのと同じ merge に入れるので、消えてから一覧に載るまでの隙間が無い。戻すのも PR。
- 別名（`theme_aliases.json`）で同じになる名前も断る。それ以外の言い換えは防げない（限界として残る）。
- 公開の基準は緩めない。断る条件が 1 つ増えるだけで、一覧が空なら今と同じ。
- 個人情報が入ったテーマ名は Workflow の入力と記録にも残る（既定 7 日）。取り下げの手順に、instance の `delete()` を足す。

#### 19.9.11 速さ: この段と後の段（D-57-58）

**この段の時間（1 件、中央値の足し算）**

| 段 | 時間 | 根拠 |
|---|---|---|
| 受付 → Workflow → 事前の確かめ | 10〜15 秒 | 見込み |
| A の開始 → V の判定 | 274 秒 | 実測（#1108 の公開しない run 5 回の中央値。249〜296 秒） |
| V の判定 → 確かめだけの答え | 22 秒 | 実測（同じ 5 回。答えまでの中央値は A の開始から 296 秒、270〜318 秒。待ちの刻みを含む） |
| 公開（目録・commit・develop の更新・切り替え） | 15〜30 秒 | 見込み |
| `pages.yml` | 407 秒（95% は 500 秒） | 実測（2026-12-20〜30 の成功 39 本の run 全体。サイトに出るのは終わりの約 30 秒前） |
| **合計** | **約 12〜13 分** | 見込み。**別の公開（Pages）の後ろで待つ時間は入っていない**。重なると 1 本につき約 7〜8 分延びうる |

§19.8.1 の「5.7 分」は前の 40 本の値で、直近は 6.8 分に延びている。今の GitHub の経路は同じテーマで約 11.5 分、直近の成功 25 本の中央値は 13.3 分（手動の run が多く、テーマも違うので参考）。

| 場合 | 見えるまで（見込み） |
|---|---|
| 事前の確かめで GitHub へ | 今 ＋ 約 15 秒 |
| V の後で GitHub へ | 約 17〜19 分 |
| 15 分の打ち切りで GitHub へ | 約 27〜29 分 |

**後の段**

| 段 | 要るもの | 見えるまで（見込み） |
|---|---|---|
| この段 | 19.9.14 の 7 本 | 約 12〜13 分 |
| 途中の改善（**実装した**、#1148。設計 54 §4.4。V の記録ではなく、commit の作者・署名・差分で確かめる） | V が確かめた木を `pages.yml` が信じ、全テストを後に回す（今の GitHub の経路と同じ順）。全テストは 213 秒【実測、run 52343445151】 | 約 9 分 |
| R2 と Pages Function で配る | prod の取り込み・rebuild・ロールバックの入口・配るのを止める印（§19.8.7 の 1） | 約 6 分 |
| 5 分 | 上に加えて A と V を約 1 分縮める | 未達。やり方は未定 |

（#1148 の後）条件に合う公開では、commit からサイトまでが約 95 秒の見込みになる。間にコードの merge があれば上の `pages.yml` の行のまま（文書と api/pipeline のテストだけの merge は妨げない。#1166）。

途中の改善は「全テストの後に出す」を手放すが、19.9.8 の「develop に入ったのにサイトに出ない」も無くす。この段の実績を見てから別に決める（1 回でも起きたら、再開の条件になる）。

#### 19.9.12 だれが何をできるか（D-57-59）

| 主体 | できること | できないこと |
|---|---|---|
| 訪問者 | テーマ名を送る（origin・形・件数の上限） | 経路を選ぶ・状態を変える |
| 本番 Worker の Workflow | 決まった形の組を起こす、確かめだけ、公開 1 回、決まった 4 つの workflow の起動 | Container の引数を変える、prod のロールバック・取り込み |
| 運用者（`PUBLISHER_TOKEN`） | 今の route、遮断器の開閉、公開しない練習 | — |
| pipeline の Worker | 影のバケットへの書き込み | prod のバケット（D-57-23）、GitHub への書き込み |
| Container | A は外のデータを読む、V は T だけ | どの秘密も持たない（今のまま） |

- 公開を呼ぶのは「運用者の route」と「Workflow」の 2 か所だけ。`prodScope1082.test.ts` と `prod-scope.mjs` の一覧を、理由を書いて 1 つ増やす。
- 新しい secret は作らない。App の token は今まで通り仕事ごとに作って捨てる。
- 既存の `GH_DISPATCH_PAT` で起こす workflow は、コードの一覧で `theme-on-demand.yml`・`pages.yml`・`tests.yml`・`alert.yml` に固定する。同じ PAT で `scheduled.ts` が毎日ほかの workflow と `alert.yml` を起こしているので、後の 2 つも起こせる見込み。1 回ずつ確かめる（go-live の 3）。
- step の結果と記録に、token・IP・エラーの本文を書かない。
- 公開しない練習の route は、本文で何を送っても公開に進めない（`publish: false` をコードで固定）。

#### 19.9.13 途中で落ちたとき

「見回り」= 5 分ごとの Cron で、`heartbeat_at` が 10 分より古い行だけを引き取る。どの行も、公開は多くて 1 回（守りは develop の先端。19.9.4）。

| 落ちた所 | 残るもの | 前へ進む道 |
|---|---|---|
| 台帳に書いた後、Workflow を作る前 | `accepted` の行 | 見回りが `github` に変えて渡す |
| Workflow を作ったが答えが失われた | 行と instance の両方 | 受付が `accepted → github` に変えられれば渡す（遅れた Workflow は何もせず終わる）。変えられなければ `queued` と答えるだけ |
| 台帳の答えが失われ、受付が GitHub へ流した | `accepted` の行と GitHub の run（`new_only`） | 見回りが同じ `request_id` の run を見つけ、`github` と記録する |
| 事前の確かめの途中 | T の無い行 | step がもう一度動く |
| A だけ起きて V が起きない | A の run | 同じ run の ID で V を起こす。だめなら止めて渡す |
| A が遅い（429 が続く） | 進んでいる run | 10 秒ごとに `heartbeat_at` が新しくなるので、見回りは取らない。Container の上限の 14 分（#1150）か、遅くとも 15 分で段 3 が渡す |
| 待ちの途中で A の Container が止まった | A は `stopped` など。`candidate.state` は `pending` のまま | 段 3 が `run.outcome` か V の `verifyWait.error` を見て、すぐ渡す。15 分を待たない |
| 待ちの途中で Workflow が死んだ | 動いている Container | 見回りが instance と slot を止めて渡す。最悪でも 14 分で自分で止まる |
| V の合格の後、`applying` の前 | 影のバケットの版 | step が続ける。Workflow が死んでいれば見回りが渡す |
| `applying` の後、Publisher が記録する前 | 台帳だけ | 呼び直す。DO に行が無いままなら (ii) で渡す |
| 版の登録の後、`prepare_commit` の前 | 参照されない版 | 呼び直す（lease は最長 15 分）。30 分を過ぎれば `failed` になり、(ii) で渡す |
| `not_fast_forward`（develop が動いた） | `abandoned` の版と `failed` の依頼 | Cloudflare ではやり直さず、(ii) で GitHub へ 1 回渡す。`prod_request_failed` は出ない |
| develop の更新の答えが失われ、X は載っていた | `committing` の版 | 次の仕事が見つけて `committed`。段 6 へ |
| 同じく、X は載っていない。develop も動かない | `committing` → `abandoned` | 30 分の内ならやり直し、過ぎれば `failed` になり (ii) で渡す |
| develop に入ったが切り替えの前 | App の commit | 修復が公開済みにする。`pages.yml` はもう動いている |
| 修復が断った | `superseded` の版 | 先端にテーマがあるので渡さず、段 6 へ。`prod_commit_superseded` で遮断器が開く |
| 渡した後に X が遅れて載った | X と GitHub の run | run は何も書かずに終わる。状態の API は失敗にしない |
| 台帳を `github` にした後、起動の前 | `dispatch: pending` | 見回りが run を探してから起こす。検索の失敗は次の回 |
| 起動の後、記録の前 | GitHub の run | 見つけて記録する。見逃して 2 本になっても、後の run は何も書かない |
| `applying` の間に `PUBLISHER_ENABLED` が消えた | 台帳と DO の行 | App の token が作れず、公開も develop の確かめもできない。渡さずに待ち、30 分で「止まった」印を付けて知らせる。戻せば見回りが続ける（`applying` より前なら渡す） |
| `committed` の後に Workflow が死んだ | develop の commit | 見回りがサイトの一覧を見て閉じる。見回りも `pages.yml` の run を見て、失敗で終わっていれば 30 分を待たずに印を付ける。30 分出なければ止まった印・遮断器・`alert.yml`。段 7 は抜けるので知らせる |
| `pages.yml` の失敗 | develop の commit | 19.9.8。**人が要る** |
| 片付けの前 | 止まっていない slot | 見回りが止める。最長 14 分 |
| 見回りも動かない | 開いた行 | 行は期限で消えない。毎日の見張りが、1 時間より古い開いた行を知らせる |

#### 19.9.14 PR の分け方

どれも merge だけでは訪問者の依頼の行き先を変えない（鍵が無いので `github`）。大きさは src の行数の目安: S = 200 以下、M = 200〜500、L = 500〜900。

| 順 | PR | 大きさ | 前に要るもの | `github` の間に害が無い理由 |
|---|---|---|---|---|
| 1 | develop の先端で断る 2 つ: `new_only`（promote・workflow・`cpu-retry`）と止める一覧（受付・promote・公開の直前） | M | — | `new_only` は既定 false で、だれも渡さない。一覧が空なら今と同じ |
| 2 | pipeline の `RoutedRuns`（1 日 10 組）、image の commit の var、20 分の上限（#1150 から 14 分） | M | — | binding が無いので呼べない |
| 3 | 鍵の読み取り・台帳（期限・索引・`heartbeat_at`・今の形の行）・遮断器・件数の上限と、運用者の route | M | — | 受付からはまだ使わない。今の形の行の動きはテストで固定 |
| 4 | 状態の API と画面の言葉 | S | 3 | 行が無い・台帳が読めないときは今の検索へ進む |
| 5 | Workflow・見回り（2 つ目の Cron）・公開しない練習の route（公開と、渡す起動は入れない） | L | 3、**2 の配備の後** | 運用者だけが起こせ、公開の道が無い |
| 6 | 公開の段・GitHub へ渡す道・追いかけの作り直し・受付の接続・DO の印（19.9.4）・`canary` の待ちと放す操作（19.9.8）・一覧の固定の更新 | L | 1・4・5、**練習 5（出し直し）の合格** | 鍵が無ければ受付は今の道だけを通ることをテストで固定 |
| 7 | runbook（go-live・戻し方・遮断器・止まった行・取り下げ・`PIPELINE_ENABLED` の意味） | S | 6 | 文だけ |

- **すぐ並行できるのは 1・2・3。** その後 4 と 5 が並行、6 は最後に 1 本で。
- 公開しないテストが動いている間は、どれも merge しない（merge のたびに本番の Worker が出し直される）。
- 1（`promote.ts`）と 6（`rules.ts`・`publisher-object.ts`）はずれの集合に入るので、merge の後に Container の配備が要る。
- **5 の merge の後に新しい Worker の版が出なければ、すぐ 5 を revert する。** Workers Builds が Workflow か service binding を配備できないと、古い版が動き続けるだけでなく、その後の本番の配備も全部失敗する。
- 1・2・3・5・6 は Opus のレビュー。6 には「二重の公開を起こす手順を探す」ことを頼む。

#### 19.9.15 受け入れテスト

コードのテスト（外を呼ばない）:

1. 鍵が 無い・例外・壊れた JSON・知らない `mode`・余分な欄 のそれぞれで（台帳は答える）、GitHub への要求と答えが今と 1 バイトも違わない。
2. `canary` で、一覧のテーマだけが Workflow になり、ほかは GitHub（`new_only=true`）。受付の後に鍵が変わっても、動いている依頼の行き先は変わらない。
3. 19.9.13 の全部の行: その場所で落とし、見回りまで進めて、公開が 1 回以下。依頼は終わりの状態か、知らせの付いた「止まった」になる。
4. `new_only`: 先端にテーマがある／無い × 生成の前／promote の 1 回目／push に負けた後の 2 回目。あるときは commit も push も 0 で、成功で終わる。`cpu-retry` は引き継ぎ、`expand-…`・`arxiv-rebuild-…` は付かない。
5. 台帳: Cloudflare の開いた行と `pending` の行は、50 分を過ぎても `live()` と掃除で消えない。`route` の無い行は `github`。索引と行がいつも一緒に書かれ、一緒に消える。
6. 同じテーマの同時の 2 件で起動は 1 回。違うテーマの 2 件で 2 件目が GitHub。
7. 件数の上限の 11 件目・月の上限の次の 1 件が GitHub。遮断器が開いた直後の依頼が GitHub。`RoutedRuns` は 11 組目を自分で断り、決めた欄のほかも断る。
8. 一覧のテーマが、受付・Cloudflare の直前・promote の 3 か所で断られる。途中で一覧に載った場合も。
9. 別名のテーマは GitHub へ渡らず、今あるテーマが案内される。
10. 台帳が例外・遅い・行が無いとき、状態の API の答えが今と同じ。run の検索の失敗で、起動は 0 回。
11. `publish: false` の Workflow が公開の関数に届かない（ビルドした束を動かして見る）。
12. 訪問者への答えに、内部の言葉（今の `INTERNAL_TERMS_RE`）と経路の名前が出ない。
13. **止まった run**: A の `run.outcome` が `stopped`・`failed`・`timed_out` で `candidate.state` が `pending` のまま、V の `verifyWait.error` があり `release.reason` が `verify_marker_missing`。次の 1 回の見回しで GitHub へ渡り、15 分を待たない。記録する理由は `verifyWait.error` で、`verify_marker_missing` ではない。A だけ・V だけが止まった場合と、`unknown` が 60 秒続いた場合も。
14. `not_fast_forward` の後、Cloudflare の 2 組目は起きず、GitHub の起動は 1 回。その run も失敗したら依頼は失敗で終わり、自動の起動は増えない。
15. 自動の経路の動きが `PIPELINE_ENABLED` の有無で変わらず、この secret を書く道が無い。
16. 印の付いた依頼が `not_fast_forward`・時間切れで終わっても `prod_request_failed` は 0 件。印の無い運用者の依頼では今まで通り 1 件。
17. `committed` の直後に Workflow が死に、`pages.yml` が落ちる → 見回りだけで遮断器が開き、次の依頼は GitHub。

**レビューの反例**（公開が 1 回以下で、依頼が終わること。GitHub の取り出しが X の**前**と**後**の両方で）:

1. **止まる依頼**: 0 分に A、24 分に更新の答えが失われ、X は載らず、develop も動かない。30 分を過ぎて `verify_request_expired`。→ (ii) で GitHub へ渡り、公開される。
2. **2 回の起動**: 渡す起動の後、`sent` の前に Workflow が死ぬ。見回りの検索が見つけられず、もう 1 回起こす。1 本目が公開し、2 本目はその後に取り出す。→ 2 本目は何も書かない。
3. **重複の確かめなしの道**: X が載り、Worker の出し直しで台帳の答えが無く、公開の一覧の写しも古い。別の人が同じテーマを頼む。→ GitHub に行くが `new_only` で何も書かない。鍵が `github` に戻った後でも同じ。
4. **早すぎる引き取り**: A が 12 分かかる。→ 見回りは取らず、その run が公開する。
5. **修復が断った版**: X は載り、切り替えが失われ、epoch が動いて `superseded`。→ 渡さず段 6 へ。間違って渡しても、run は何も書かない。

本物での確かめ（公開なし。PR 5 の後）:

1. 練習の依頼（`rehearsal-<uuid>`）で、事前の確かめから確かめだけまでが運用者の手なしで進み、片付けの後に Container が 0 台。
2. 待ちの途中で遮断器を開くと止まり、「渡すはずだった」記録が残る（練習では GitHub を起こさない）。
3. image を古いままにした T で、Container を起こさずに終わる。
4. 公開済みのテーマで `theme-on-demand.yml` を `new_only=true` で手で起こすと、生成の前に成功で終わり、develop が動かない（PR 1 の後ならいつでも）。
5. **待ちの途中で本番 Worker を出し直し、続きから進むか、見回りが引き取る。** 出し直しは、develop の一番新しい build の Workers Builds の「Retry build」で行う（同じ commit なので先端は動かない）。合格は `would_publish` か、10〜15 分後の `workflow_lost`。代わりに develop への merge で出し直したときは先端が T より進むので、`would_hand_over` / `not_fast_forward` も合格。**どの場合も、`a.run_id` が 1 つ、Container が 0 台、行が閉じていること。** そうならなければ 19.9.3 を直すまで PR 6 を merge しない。
6. **違うテーマの練習を同時に 2 件**始めると、1 件だけが両方の slot を使い、2 件目は Container を起こさずに「GitHub へ渡すはずだった」で終わる。

#### 19.9.16 本番に入れる手順・戻し方・オーナーが決めること

**go-live**

1. #1108 の 1（公開しないテスト）が合格し、PR 1〜7 が merge・配備済み。19.9.15 の練習 6 つが合格。公開しないテストは 5 回とも合格した（2026-12-30、#1108）。ただし本当の公開・続けて 2 件・同時の依頼は試していない。
2. image の commit が develop と合う（ずれの集合で）。配備は**手動のまま**とする（2026-12-31、#1108）: `pipeline-deploy.yml` を手動で起こして追いかけ、変数 `PAPERPILOT_PIPELINE_AUTO_DEPLOY` は設定しない。自動にする条件 3 つのうち 2 つがまだのため。ずれている間の依頼は GitHub へ行く（D-57-53）。
3. `GH_DISPATCH_PAT` が `pages.yml`・`tests.yml` を起こせる（練習の route で 1 回ずつ）。`new_only` の無い `theme-on-demand.yml` の run が動いていない。App の鍵と `PUBLISHER_ENABLED` があり、`/api/publisher/state` に開いた知らせ・hold が無い。
4. 戻す練習（下）が済んでいる。
5. `canary` の最初の 2 件は `verified` で待たせ、その版を手順 5-2 で全部のテストに通してから放す。3 件目は待たせない（19.9.8 の条件 1）。そのうえで名指しのテーマを 1 件ずつ、3 件。1 件ごとに、サイトに出たか・時間・費用・知らせ 0 件・Container 0 台を #1108 に書く。3 件が続けて成功し、うち 1 件は公開の時に運用者が何も触っていないこと。
6. 画面の目安の時間を実測に直し、`cloudflare` にする（済み。2026-12-31 23:34 JST）。最初の 1 週間は毎日、件数・GitHub へ渡した割合と理由・時間を見る。
7. **進めない・戻す線**: 遮断器が自動で開いた、develop に入ったのにサイトに出ない（再開の条件は 19.9.8）、二重の公開の疑い、develop に載ったか分からない依頼、20 件以上たまった後で、渡した割合が 3 割を超えた（同時の依頼・上限・image の古さは除く）。

**GitHub に戻す**

1. **遮断器を開く**（すぐ効く。`applying` より前の依頼も GitHub へ渡る。鍵だけを戻しても、動いている依頼は止まらない）。
2. `theme_route` を `{"v":1,"mode":"github"}` にする。消してもよいが、書く方が読み戻して確かめられる。
3. 台帳の開いた行が、**止まった印の行を除いて** 0 になるまで待つ（普通 15 分以内。develop に載ったか分からない依頼は 45 分以上かかりうる）。止まった行は別に一覧を出し、人が見る。公開の途中のものは最後まで進む。
4. `/api/health` に足す `theme_route` の表示が `github`。公開済みのテーマはそのまま。中身を戻すのは git（D-57-46）。

**公開せずに練習する**: 練習の Workflow を待ちの段まで進め、上の 1〜4 を流す。受付の側は、`canary` に**存在しない slug**（例 `zz-route-drill`）だけを入れて鍵の読み書きと表示を確かめ、`github` に戻す。どの訪問者の依頼も Cloudflare へ行かず、テーマも増えない。

**オーナーだけが決めること**

1. **1 か月の費用の上限**。★ 100 件（普通は約 $3、最悪でも約 $15。#1150 で V を大きくした後も、1 回の上限を 14 分にしたので約 $14.5。**2027-01-02 に 10 件へ変えた**、#1184、最悪 約 $1.5）。超えた分は今の経路で作るので、依頼は断らない。
2. **まれに、develop に入ったのにサイトに出ず、人が直すまで止まることを受け入れてよいか**（19.9.8）。★ 条件つきで受け入れる。受け入れないなら、「途中の改善」を先に作る。
3. **速くならないまま切り替えてよいか**。★ 切り替える。この段の見込みは約 12〜13 分で、速くなるのは次の段。待つなら、R2 から配る段まで今の経路のままにできる。
4. 本番の切り替えそのものは「何回かテストして問題なければ進めてください」（2026-12-30）で承認済みと読む。テストの結果は切り替える前に知らせる。

ほかは ★ で進められ、どれも後で戻せる。

**まだ分からないこと**

| 分からないこと | どこで分かるか |
|---|---|
| 動いている Workflow が Worker の出し直しでどうなるか | 練習 5 |
| Workers Builds の権限で Workflow と service binding の付いた Worker を配備できるか | PR 5 の merge。新しい版が出なければすぐ revert（19.9.14） |
| 既存の PAT で `pages.yml`・`tests.yml` を起こせるか（起こせる見込み。19.9.12） | go-live の 3 |
| Container が動いている間に Pacer の DO が作り直されたとき、A が最後まで進むか | 練習 5 と一緒に見る |
| ~~無人の公開の時間~~ 分かった: 11 分 47 秒と 13 分 22 秒（2 件） | `canary` の 3 件目と、切り替え後の最初の依頼（2026-12-31） |
| `durable_object` のスケジュールは公開ベータ。仕様が変わりうる | docs の変更の記録を見る。だめなら GitHub へ流れる |

#### 19.9.17 出典（2026-12-30 に確認）

- [Workflows の上限](https://developers.cloudflare.com/workflows/reference/limits/): step の実時間は無制限、CPU は既定 30 秒、10,000 step（sleep は数えない）、ID は 100 文字、記録は 7 日（最長 30 日）。
- [Workflows の料金](https://developers.cloudflare.com/workflows/reference/pricing/): step は月 50 万まで込み、超過 10 万ごとに $0.80。
- [Workflows の規則](https://developers.cloudflare.com/workflows/build/rules-of-workflows/): step は何度も動きうるので冪等に、名前は決まった形に、ID は使い回せない。[API](https://developers.cloudflare.com/workflows/build/workers-api/): 同じ ID の作成は `instance.already_exists`、状態の一覧、`delete()`。
- [Workers の上限](https://developers.cloudflare.com/workers/platform/limits/): Cron と DO の alarm は 1 回 15 分。Cron は有料で 1,000 本まで。
- [DO の alarm](https://developers.cloudflare.com/durable-objects/api/alarms/): 少なくとも 1 回動き、失敗は 6 回までやり直す。
- [DO のコードの更新](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/): 既定は最長 300 秒の猶予の後に作り直し。
- [KV の仕組み](https://developers.cloudflare.com/kv/concepts/how-kv-works/): ほかの場所に見えるまで 60 秒以上かかることがあり、「無い」も覚えられる。
- [service binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/): 相手の Worker が先に要る。公開の URL なしで呼べる。
- [Containers の料金](https://developers.cloudflare.com/containers/platform/pricing/)・[FAQ](https://developers.cloudflare.com/containers/faq/)・[スケジュール](https://developers.cloudflare.com/containers/configuration/scheduling-policy/): 単価と型、決まった長さ動き続ける保証は無いこと、`durable_object` は公開ベータ。
- [支出の上限](https://developers.cloudflare.com/billing/manage/spend-management/): 対象は Workers と Durable Objects。[予算の知らせ](https://developers.cloudflare.com/billing/manage/budget-alerts/): 知らせるだけで止めない。

#### 19.9.18 待ちと二重の確かめを無くす（#1151、#570 の PR 1）

Worker だけの変更で、image は作り直さない。

| 何を | どう変えたか | 縮み（中央値） | 根拠 |
|---|---|--:|---|
| 確かめだけ | 待たせない依頼では省く | 約 11 秒（10〜13 から、下の「見るだけ」の 1 回を引く） | 実測 16 本 |
| 公開の仕事の読み | R2 の存在の確かめと、GitHub の独立した読みを並べる。同じ commit・木・blob は 1 回だけ読む | 約 8 秒（5〜11） | 推定 |
| V を見る間隔 | A が終わった後だけ 10 → 2 秒 | 約 3.5 秒（0〜7） | 実測 16 本 |
| 事前の確かめ | テーマの有無と image のずれを並べて見る | 約 2 秒（1〜5） | 推定 |

V の側の問い合わせ（5 → 1 秒）は入れていない。間隔は Worker の答え（`retry-after`）で決まるので image は要らないが、置き場所の `run-verify-wait.ts` はこの変更の範囲の外で、image の側の定数と同じ値であることもテストで固定してある。

**確かめだけの検査は、全部、公開の仕事の最初の書き込みの前にもある**

「書き込み」は、版の登録・GitHub の object・本番の R2・develop のこと。依頼の記録と lease は、今までも検査の前に取っている。

| 確かめだけの検査 | 公開の仕事での場所 | 断ったときの行き先（前 → 今） |
|---|---|---|
| 入力の形 | 同じ関数（最初） | GitHub → 同じ |
| 本番の channel が開いている | 一番最初。DO も呼ばない | 前は答えに書くだけで、公開の仕事が断った → 同じ |
| 遮断器 | `ledger-verified` と `ledger-applying` の前で行が進まない | GitHub → 同じ |
| `PUBLISHER_ENABLED` | 事前の見るだけで分かれば確かめだけへ。その後に消えたら `applying` で待つ | GitHub → 同じ（後から消えた場合も今までと同じ） |
| 依頼が失敗・公開の済み、run の使い回し、途中の版 | 受付と claim、版の登録。**見るだけで先に分かれば、確かめだけへ回す** | GitHub → 同じ |
| 全体の hold・テーマの hold・原因の分からない失敗・戻した先端・ほかの lease | 同上（公開の仕事では「待ち」になるもの） | GitHub → 同じ |
| V と A の証（目録・判定・digest・object・kernel・30 分） | 同じ関数 `proveVerifyProvenance` | GitHub → GitHub。**食い違いなら遮断器も開く** |
| V の土台が、行に書いた develop の commit と同じ | **足した**（`verify_other_tip`） | GitHub → GitHub。遮断器も開く |
| develop に無いテーマ・別名・取り下げ | 同じ関数 `prodPublishChecks`（先端でも更新の直前にもう 1 回） | develop を見て、公開済み・別名・取り下げで終わる → 同じ |
| cursor が戻らない・土台の新しさ・変わるファイルは 1 テーマだけ | 同じ関数 `prodPublishChecks` | GitHub → 同じ |
| develop の先端が土台のまま | **書き込みの前に足した**（`not_fast_forward`）。前は commit を作った後の更新で断っていた | GitHub → 同じ |

- **結果が変わる点の 1 つ目（ほかの 3 つは下）**: 証の食い違いで遮断器が開く。前は確かめだけが断って GitHub へ渡すだけだった。公開の仕事が断ったときの決まり（19.9.4）がそのまま当たるもので、止める側へ寄る。出し直しは GitHub がする。
- GitHub の一時の失敗は、前は確かめだけを 60 秒おきに 4 回。今は公開の仕事を同じ間隔で 3 回。その後は GitHub へ渡す。
- **V の記録がまだ無いとき**（`manifest_missing`・`verify_run_manifest_missing`・`verdict_missing`。#1162）: 前は確かめだけがやり直さず、すぐ GitHub へ渡した。今は公開の仕事が 60 秒おきに 3 回まで試す。そろわなければ `publish_failed` で GitHub へ渡る（約 2 分遅い）。**遮断器は開かない**（`opensBreaker`。記録の書き損ねは、2 つの記録の食い違いではない）。ただし後の 2 つの名前は `PROOF_REFUSAL_RE` に残し、知らせ `prod_request_failed` は 1 件出る。書き損ねが続けば「続けて 3 件」で開く。待たせる依頼と練習の確かめだけも、この 3 つの名前では 60 秒おきに 4 回まで見直し、そろわなければ `check_failed` で渡す（公開の仕事に届いていないので、知らせは今までどおり出ない）。
- **やり直さない誤り**（#1162）: 確かめだけは `busy`・`publisher_unreadable`・`unexpected`・`github_*` を 4 回まで試した。公開の仕事がやり直すのは、誤りが一時のもの（`retryable`）のときだけ。develop に載った可能性が出る前（`manifest_written` より前）の `unexpected`（R2 の読みが一度投げた、など）と一時でない `github_*` は 1 回で `failed` になり、GitHub へ渡る。遮断器は開かない。それより後の誤りは `prod_version_in_flight` で待つ。
- **見るだけ（`straight`）**: 台帳の行と Publisher の読み取りを 1 回ずつ。行が `building` で、待たせる印が無く、上の「待ち」になるものが 1 つも無いときだけ省く。読めない・形が違うときは省かない。断る権限は無い。
- 待たせる依頼（canary）と練習は、確かめだけを残す。練習は今までどおり `would_publish` で終わり、公開の関数を持たない。

**並べて読む決まり**（`publisher/reads.ts`）

- 同時に 6 つまで（Workers の、応答の頭を待つ接続の上限）。
- 失敗したら新しい読みは始めず、動いている分を待ってから投げる。複数が失敗したら**順番が前のもの**を答える。早く返った順では変わらない。
- 覚えるのは 40 桁の id で読む git の object だけ。**先端（ref）と compare は毎回読み直す。** develop の先端は、更新の直前にもう一度読む。失敗した読みは覚えない。
- 本番の R2 への写しは、1 MB までは並べ、それより大きいものは 1 つずつ（Worker の memory は 128 MB）。目録は全部の object の後に書く。

**上限と費用**: V の関門は約 40 秒なので、見る回数は 1 件あたり約 5 → 約 20 回。1 回に DO の呼び出しが 4 つ、step が 1 つ。月 100 件で step が約 1,500、DO の要求が約 6,000 増えるだけで、どちらも込みの枠（50 万・100 万）の中。2 秒の間隔は 60 回で終わり、その後は 10 秒に戻る。公開の 1 回の外への要求は約 250 で、上限 10,000 の中。CPU は変わらない。

**配備をまたぐ Workflow**: step の名前は 1 つ増えた（`straight`）だけで、今ある名前・順・意味は変えていない。前の版で `check-1` まで進んだものは、行が `building` を過ぎているので `straight` は省かないと答え、記録済みの `check-1` を使う。まだ `building` なら公開の仕事へ直接進み、検査はそこで行う。前の版の `wait-n` の記録には「A が終わった」が無いので、次に見るまで 10 秒のまま。

**Worker を前の版（この変更の前）に戻したとき**（#1162。コードを読んだもので、試していない）: 確かめを省いた依頼の記録には `check-1` が無いので、前の版は作り直しの途中でそれを新しく実行する。行がまだ `building` なら、確かめがもう 1 回走るだけ。行が `verified` より先なら、`check-1` の「まだ自分の行か」の確認が状態の食い違いになり、その Workflow は何もせず終わる（`lost`）。開いた行は、10 分 `heartbeat_at` が止まった後に見回りが引き取る（`verified` は GitHub へ、`applying` は同じ公開をもう一度、`committed` はサイトを見る）。訪問者の開いた行がある間は戻さない、という今の決まりのままでよい。

- **見回りが公開まで進めた行**: サイトに出れば行は `visible` で閉じるが、段 7（追いかけの作り直しと `tests.yml`）は Workflow だけが始めるので、自動では始まらない。10 分たっても `after` の印が無ければ見回りが 1 回知らせる。人が手で起こす。
- **`github:pending` の行**（渡すと決めたが、起動をまだ確かめていない）: 同じく 10 分後に見回りが引き取る。先にこの依頼の run を探し、あればそれを使って `github:sent` にする。無ければ、最後の移動か起動の試みから 2 分たつのを待ち、develop にそのテーマが無いことをもう一度見てから `theme-on-demand.yml` を起こす。

**測り方**: 練習では「V の終わり → 確かめの開始」（中央値 2 秒以下）と `preflight` の長さ。次の本番の依頼では `check-1` が無いこと、`apply-1` の長さ（前は中央値 23 秒）、「V の終わり → commit」。合計では比べない（同じテーマでも生成の長さが 100 秒ゆれる）。

### 19.10 新しいテーマを R2 から先に見せる（#1158、#570、D-57-41 の b の最初の段）

設計だけ。コード・スイッチ・本番は何も変えていない。基準は develop `aa45daa8`（2027-01-01）。まだ merge していない #1153〜#1156 は「入った後」と書く。秒数は【実測】【計算】【推定】を分ける。

#### 19.10.1 結論

1. **推奨は形 2「先出し」（D-57-70）。** サイトにまだ無いテーマを開いたときだけ、画面が今の本番 Worker に聞き、Worker が R2 にある公開済みの 4 ファイルを返す。サイトの配り方・`pages.yml`・Publisher は変えない。
2. **公開の仕事の終わりから約 8 秒（悪いとき約 15 秒）、commit の時刻からは約 20 秒（同 27 秒）で見える見込み。** 実物では未確認。今は 496 秒【実測 1 件】、#1154 の後は条件に合うとき約 95 秒【見込み】。
3. **正しい元は develop と、いつもの `pages.yml` の公開のまま。** サイトに出れば画面はそちらだけを使う。先出しが落ちても、切っても、今の時間に戻るだけ。
4. **新しい Cloudflare の資源・秘密・Container の配備は要らない。** R2 と KV は今の Worker につながっている。スイッチは KV の鍵 1 つで、既定は切。
5. 作るのは PR 3 本。**本番で見せ始める前に、オーナーの承認が 1 つ要る**（D-57-72。19.10.10）。

5 分の目標への効き方（受付 → 見える、秒）:

| 前半（#570 の 18 本からの計算。公開の仕事の終わりまで） | ＋ #1154 の約 95 | ＋ 先出しの 8〜15 |
|---|--:|--:|
| 今 308（遅い回 378） | 403（473） | 316〜323（386〜393） |
| #1153・#1155・#1156 の後 262（同 332） | 357（427） | **270〜277**（340〜347） |

中央値は 300 秒を切る見込みだが、**遅い回は切れない**。前半の S2・arXiv の待ちが残るため。

#### 19.10.2 影に今あるもの

| 部品 | 今の状態 | この設計で使うか |
|---|---|---|
| 版の中身と目録 | **本番でも動いている。** 公開の仕事は、develop を更新する前に、版の全 object（`objects/sha256/…`）と目録を非公開の `paperpilot-releases-prod` に書く（`prod-publish.ts` の `writeProdManifest`） | 使う。**見せたいバイトは、commit の時点でもう R2 にある** |
| 指し先（`pointer`） | prod も公開のたびに切り替わる。ただし読む口は影だけ（`POINTER_READ_CHANNELS`、DO の `STAGE3_CHANNELS`） | 使わない |
| 内部の読み口 `PublisherPointer` | 影で動いた | 使わない |
| Pages Function（`src/pages-function/`） | 影の preview で 1 回動いた（2026-12-27、run 52094107812）。67 ファイルの sha256 が目録と一致し、ブラウザでも表示。run そのものは確認側の 2 件で赤、後で片付け済み。**今は配備されていない**。`SERVING_CHANNELS` は影だけ | 使わない |
| prod の取り込み・rebuild・ロールバックの入口 | **無い**（§19.8.7 の 1） | 形 1 には必須、形 2 には要らない |
| 依頼の台帳と見回り | 本番で動いている。`committed` の行に commit・V（影）の目録の key・「自分が公開した」印がある | 使う |

新しいテーマの公開の commit は、これまでの 5 件とも**ちょうど 4 ファイル**（`lineage.json` と集計 3 つ）【実測: `63dd8005`・`b3d32ba7`・`c16b4cbf`・`fb3de8d3`・`2b41d605`】。`new-papers.json`・`feed.xml`・`code-links.json` は後の週次の仕事が足し、それまで一覧の行に印が無いので画面も読みに行かない。だから先出しは 4 ファイルで足りる。

#### 19.10.3 形の比較

- **形 1 全部を R2 から**: `/themes/*` のデータを Pages Function が指し先の版で答える（design 56 の元の形）。
- **形 2 先出し（★）**: 上の結論のとおり。
- **形 2' GitHub から直接**: 形 2 と同じだが、画面が `raw.githubusercontent.com` の commit 固定の URL を読む。
- **形 3 データだけの配備**: Worker が Cloudflare の API で、4 ファイルだけ変えたサイトを配備する。

| | 形 1 | **形 2 ★** | 形 2' | 形 3 |
|---|---|---|---|---|
| 公開の仕事の終わり → 見える | 約 11 秒、最大約 20【推定。指し先の写し 10 秒を含む】 | **約 8 秒、最大約 15**【推定】 | 約 8 秒【推定】 | 約 20〜35 秒【推定。今の配備の step 8〜11 秒を元に】 |
| 見える範囲 | 全部の画面 | そのテーマのページ（共有リンクを含む）。一覧・トップは後 | 形 2 と同じ | 全部のデータ。sitemap は後 |
| 先に要るもの | **prod の取り込み・rebuild・ロールバック（大）**、Function の本番への配備。取り込みが無いと GitHub の公開が読者に届かない | Worker と画面の小さな追加 | 画面の追加、CSP に外の host | 全ファイルの一覧の保存、配備の鍵、known-good の作り直し |
| 壊れたとき | **全テーマのデータが 503**（今は静的で独立） | そのテーマが今の時間で出るだけ | 同じ | 配備を誤ると**サイト全体** |
| exact-SHA の証 | P の分は別の証が要る | **触らない** | 触らない | **合わない**（記録の無い配備が本番になる） |
| 取り下げ | 指し先を戻す | 1 件の記録を無効にする（すぐ） | **止められない**（履歴の URL は残る） | もう 1 回配備 |
| 足す費用（閲覧 月 1,000 回） | $0（込みの枠の中） | $0（同左） | $0 | $0 |
| 大きさ | 大 | **小〜中** | 小 | 中〜大 |

**形 3 を採らない理由（docs）**: Pages の Direct Upload の docs は wrangler と画面の手順だけで、ファイルを送る API の仕様は書かれていない（読んだ範囲）。Workers の静的ファイルには API があるが、サイトを Pages から移すことになる。しかも「変えないファイルも含めて全部の道を目録に書く」必要があり、「今の版のファイルを一覧・取得する方法は無い」。Worker にサイト全体を書き換えられる鍵を持たせることにもなる。

**形 2' を採らない理由**: 取り下げができず、訪問者の IP が GitHub に渡り、匿名の読み取りの制限に当たりうる。同じバイトがもう R2 にある。

**形 1 は捨てない。** 公開済みテーマの作り直しやロールバックも速くする段（段階 5 以降）で要る。形 2 はその邪魔をせず、形 1 が入れば外せる。

#### 19.10.4 形 2 の動き

```
公開の仕事: object と目録を R2 へ → develop を更新 → 指し先 → 終わり（今のまま）
  └ 台帳が committed になった最初の見回し（watchSite）で
      確かめ（下の 1〜5）→ R2 に「先出しの記録」を 1 つ書く
待っている画面: 状態の答えに fresh: true → 4 ファイルを今と同じ関門で確かめる → テーマのページへ
テーマのページ: サイトの一覧に slug が無い → Worker に聞く → あれば表示 / 無ければ今の「存在しません」
いつもの pages.yml がサイトに出す → 画面はサイトの方だけを使う → 記録は 10 分後に切れる
```

**先出しの記録**: `paperpilot-releases-prod` の `fresh/v1/<slug>.json`。中身は slug・commit X・書いた時刻・期限・4 ファイルの sha256 と大きさ。テーマの中身は持たない。

**R2 に置く（D-57-71）理由**: R2 は書いた直後から世界中で最新が読める。KV は反映に 60 秒以上かかることがあり、「無い」も覚えるので、公開の直前に見た画面が 1 分待つ。台帳の DO は訪問者の受付の件数も数えているので、だれでも読める口からは呼ばない。

**書く前の確かめ**（1 つでも違う・読めないなら書かず、15 秒後の次の見回しでまた見る）:

1. 行が `committed`・`published_by: self` で、commit X がある。
2. X が develop の先端の祖先か先端で、**先端に同じテーマがある**（一覧の行があり、`lineage.json` が X と同じで、止める一覧に無く、**品質の表の行も X と同じ**〔`availability`・`publication_tier`・`input_sha256`〕。取り下げ・直し・非表示の後に書かない）。
3. V の目録から 4 ファイルの sha256 を得る（object を探すためだけに使う）。
4. 本番のバケットの 4 つの object を**実際に読み**、sha256 と、**X の木の blob の id** の両方が合う（commit と同じバイト）。
5. 記録に「下げた」印が無い。書き・延ばしは「読んだ時のまま（etag が同じ）か、まだ無いとき」だけの条件つきにし、同時に「下げた」が入ったら負ける。印は条件なしで書き、自動では消えない（同じ名前を後で出し直すときは先出しなしで、今の時間）。

object が先、記録が最後で、記録は 1 回の書き込み。だから**途中まで書いた版は見えない**。失敗しても `watchSite` の結果は変えない（例外を捨て、10 秒で打ち切る）。

**期限（D-57-73）**: 30 分。行が `committed` の間、Workflow か 5 分ごとの見回りが 2 を確かめ直して延ばす。最長は最初に書いてから 24 時間。見回りが死ねば 30 分で自然に消える。`visible` になったら残り 10 分にする（配備が場所によって遅れて見える間の保険）。

**読む口（だれでも GET できる。D-57-75）**

| 口 | 答え |
|---|---|
| `GET /api/themes/fresh?slug=<slug>` | いつも 200。`{ok:true, fresh:null}` か `{ok:true, fresh:{slug, commit, expires_at, files}}`（`files` は 4 ファイルの sha256 と大きさ） |
| `GET /api/themes/fresh/file?slug=<slug>&name=<manifest\|rollup\|quality\|lineage>` | R2 のバイトをそのまま（送る前に sha256 を確かめる）。無ければ `{ok:true, fresh:null}`。`name` はこの 4 つだけ |

- 「無い」を 404 にしないのは、ブラウザが 404 をコンソールのエラーに残し、`prod-e2e` の「エラー 0 件」を壊すため。スイッチが切・期限切れ・下げた・読めない、は全部同じ `fresh:null`。理由は見せない。
- 読むたびに: スイッチ（KV）→ slug の形 → 同梱の止める一覧 → 記録の形・slug・期限 → object。どれも閉じる側。
- どの答えも `cache-control: no-store` と `x-robots-tag: noindex`。CORS は今の許可の一覧だけで、`*` は使わない。

**画面**

- **テーマのページ**: 今の 3 つの読みは同じ。**サイトの一覧に無い slug のときだけ** 1 回聞く（3 秒で打ち切り、失敗は「無い」）。あれば 4 ファイルを読み、**今と同じ関門**（品質表の厳しい読み取り・`ready`＋合格・`lineage.json` の sha256 の一致）を通ったものだけ描く。一覧に足すのはその 1 行だけで、ほかの行は使わない（X の集計には、まだサイトに無い別のテーマが入りうる）。
- **待つ画面（D-57-74）**: 台帳が `committed` で記録が有効なら、状態の答えの `run` に `fresh: true` を足す。公開の段の間だけ、状態を 10 秒でなく 5 秒ごとに見る。関門を通れば今と同じように移る。
- 表示中は「一覧には数分後に載ります」と 1 行添える。

**変えないもの**: 台帳の `visible` は「サイトに出た」のまま（D-57-76）。拡張版の作り直し・全テスト・遮断器・30 分の知らせは今の時刻で動く。先出しの時刻は記録とログにだけ残す。

#### 19.10.5 秒数の根拠

| 段 | 普通 | 悪いとき | 根拠 |
|---|--:|--:|---|
| X の時刻 → 公開の仕事の終わり | 12 | 12 | 【実測 1 件】`2b41d605`: X は受付から 294 秒、仕事の終わりは 305.7 秒。#1153 の後は短くなる見込み |
| 台帳の移動 → 確かめ → 記録 | 2 | 5 | 【推定】GitHub の読み 3〜4 回、R2 の読み 5 回・書き 1 回 |
| 画面が気づく | 2.6 | 5.2 | 【計算】5 秒ごとの問い合わせ。ほかの人も同じ依頼を待つと、行の写しで最大 3 秒足される |
| 4 ファイルの確かめ、今ある 0.8 秒の間、ページの移動と描画 | 3 | 5 | 【推定】Worker の応答は約 0.1 秒（1 回目 0.98 秒）、静的な 4 ファイルは 0.05〜0.23 秒【実測、2027-01-01、1 か所から】 |
| **仕事の終わりから** | **約 8** | **約 15** | |
| **X の時刻から** | **約 20** | **約 27** | |

待たずに後からリンクを開く人は「画面が気づく」が無い。

#### 19.10.6 費用と上限（2027-01-01 に docs で確認）

- 1 回の表示で Worker 5 回、R2 の読み（Class B）9 回、KV の読み 10 回（スイッチと origin の一覧が 5 回ずつ）。テーマ 1 件の公開で R2 の書き（Class A）は数回〜数十回（期限を延ばす分）。
- 込みの枠は月に Worker 1,000 万回・KV 1,000 万回・R2 の Class B 1,000 万回・Class A 100 万回、R2 の転送は無料。**月 1,000 回の表示で足す費用は $0**。枠まで約 100 万回の表示がある（先に当たるのは KV）。
- 存在しない slug で叩かれても、1 回につき Worker 1・KV 2・R2 1。DO には届かないので、受付の件数の守りには影響しない。
- Worker の応答の大きさに上限は無い。一番大きい公開中の `lineage.json` は約 1 MB。送る前に全部読んで sha256 を確かめるので、1 ファイル 8 MiB・同時に 16 MiB を上限にする。**送り終わっていない答えも数える**（最後まで読まれるか 20 秒たつと席が空く。手元の workerd では、読み手の切断は伝わらず 20 秒で空いた）。

#### 19.10.7 失敗したとき

| 何が起きるか | 見えるもの |
|---|---|
| R2 が落ちる・object が無い | 先出しは「無い」。サイトに出るのを待つ（今の時間） |
| 台帳の DO が落ちる | 記録を書けないか、待つ画面が気づかない → 今の時間。**書いた後の記録は DO なしで読める** |
| KV が読めない・鍵が無い・形が違う | 切。今の時間 |
| 途中まで書いた版 | 起きない（記録が最後。読む側も大きさと sha256 を見る） |
| Workflow が commit の直後に死ぬ | 見回りが引き取るのは動きが 10 分止まってからなので、書かれるのは約 10〜15 分後。その前にサイトに出れば不要 |
| GitHub へ渡した依頼・運用者の手の公開 | 先出しなし。今の時間 |
| `pages.yml` が失敗する・止まる | テーマのページは出たまま、一覧には出ない。30 分で今の知らせと遮断器。見回りが先端を確かめ続け、最長 24 時間 |
| 速い道（#1154）の後の全テストが赤 | 今と同じ知らせ。サイトにもう出ているので先出しは関係しない |
| **先出しの間に取り下げる** | (1) 運用者が `fresh_drop` で「下げた」印を書く（すぐ効き、後から書き直されない）。(2) いつもの git の取り下げ。(1) を忘れても、先端から消えたこと・品質の表で隠されたことを、Workflow が見ていれば約 5 分、止まっていれば見回りが引き取った後（約 10〜15 分）に見て下げ、merge で出し直した Worker の止める一覧でも止まる。**取り下げと一時的な非表示の手順書の最初に (1) がある**（`docs/policy/takedown.md`、p5-runbook の自動 10・自動 11） |
| Publisher のロールバック | 本番では閉じている。開ける PR は、戻すテーマの記録を下げることを条件にする |
| 拡張版が後から出る | サイトの方が優先。先出しは古い版を見せない |
| 一覧・トップ・カタログ・検索の索引・sitemap にまだ無い | 受け入れる。いつもの公開で載る |
| 同じテーマをもう一度頼まれる | 今と同じ。develop の一覧で「既にある」と答え、そのリンクが先出しで開く |
| CDN の写し | 先出しは `no-store`。R2 の binding は CDN を通らない。サイトの側は今のまま |
| CORS・CSP | Worker の origin は `connect-src` にもうある。preview など許可の無い origin では「無い」になる。#491 で origin を変えるときは KV の許可の一覧に足す（今の受付と同じ作業） |
| 古いタブ（前の画面のコード） | `fresh` を読まないので、今までどおりサイトに出るまで待つ |
| 出た直後にリンクを共有 | 受け取った人も同じように開ける。JS を動かさない相手には、今もテーマごとの内容は出ない |
| SEO・404 | テーマのページは今も `?theme=` で、無い slug でも 200。この設計で変わらない。Worker の答えは索引させない |
| `prod-e2e` | 今のまま、`pages.yml` の後にサイトを見る。無い slug を開くテストが Worker を 1 回読むようになる（200 なのでエラーは出ない） |

#### 19.10.8 安全と、ほかの PR との関係

- **公開していないものは読めない**: 記録は X が develop に載った後にだけ書く。口は記録にある 4 ファイルだけを返し、R2 の key・sha256・版の ID は受け取らない。生成の途中・影のバケット・断られた版には道が無い。返すものは、公開リポジトリの develop にもうあるバイトと同じ。
- **書けるのは本番 Worker の Workflow と見回りだけ。** pipeline の Worker は本番のバケットを持たない（D-57-23）。下げる操作は今の `PUBLISHER_TOKEN` の口に足す。新しい秘密は無い。
- **関門は減らさない。ただし見える順番が変わる。** V のゲート（G1〜G10）は全部 commit の前に通っている。#1154 の速い道が公開の前に流すもののうち、web build・build 出力を読むテスト・`validate local` は、先出しでは**見えた後**になる。これらはサイトの組み立ての検査で、先出しは組み立て済みの今のサイトの画面を使う。それでも順番の変更なので、オーナーに聞く（D-57-72）。
- **exact-SHA の証**: サイトの配備・目印・GitHub の配備の記録・known-good に触らない。#1154 の証は git と GitHub の記録だけを見るので影響しない。
- **#1154**: 互いに独立。#1154 は間に merge が 1 つでもあると約 500 秒に戻るが、先出しはその時も同じ秒数で見える。#1154 は要らなくならない（一覧と、先出しが落ちたときの速さ）。
- **#1153**: 公開の仕事を短くするので、足し算で効く。この設計の PR は `site.ts`・`github.ts`・`visitor-deps.ts` を触り、#1153 の触るファイルとは重ならない。
- **Container**: 触るファイルは関門のコードの組（`drift-set-v1.json`）の外に収める。組に入っている `packages/core`・`publisher/rules.ts`・`lib/manifest.ts`・`themes-feed.ts` は触らない。
- **実装で気をつけた点**: 今の `lookForTheme` は「もうある」を「止める一覧にある」より先に答える。確かめの 2 は「ある」ことを見るので、止める一覧は別に見る（書く側は先端の一覧、読む側は同梱の一覧）。

#### 19.10.9 PR の分け方・スイッチ・テスト

| PR | 中身 | 触るファイル（この PR だけが持つ） | 大きさ |
|---|---|---|---|
| 1. Worker（切のまま merge できる） | 記録を書く・延ばす・下げる、読む口 2 つ、スイッチ、状態の `fresh`、運用者の `fresh`（見る）と `fresh_drop` | 新: `theme-route/fresh.ts`・`routes/theme-fresh.ts`・`lib/theme-fresh.ts`・`lib/theme-fresh-mode.ts`。変: `app.ts`・`config.ts`・`theme-route/{site,visitor-deps}.ts`・`publisher/prod-new-theme.ts`・`lib/request-status.ts`・`routes/{theme-route,health}.ts`、束の検査 | 中（src 約 450 行 + テスト約 700 行） |
| 2. 画面（1 の配備の後に merge） | 一覧に無い slug の読み、待つ画面、1 行の案内 | `lib/data-themes.ts`・`lib/themes-request.ts`・`components/themes/{ThemesClient,ThemeRequestForm}.tsx`、e2e | 中（src 約 200 行 + テスト約 400 行） |
| 3. 入れる前の直しと文書（#1171） | 品質の表での非表示・メモリの上限・時計の直し、手順書（入れる・切る・下げる、取り下げの最初の 1 行） | 1 の一部・`p5-runbook.md`・`takedown.md` | 小 |

**スイッチ（D-57-77）**: KV の鍵 `theme_fresh`。

| 値 | 動き |
|---|---|
| 無い・読めない・形が違う・`{"v":1,"mode":"off"}` | 切（既定）。書かない・答えない |
| `{"v":1,"mode":"record"}` | **影**: 記録を書くだけ。だれでも読める口は `fresh:null`、状態にも出さない。運用者の口でだけ見える |
| `{"v":1,"mode":"on"}` | 見せる |

**戻し方**: 1 件だけなら `fresh_drop`（すぐ）。全部なら鍵を `off`（全部の場所に届くまで 60 秒以上のことがある）。コードは画面（PR 2）→ Worker（PR 1）の順に git の revert。`wrangler rollback` は使わない。残った記録は、読むコードが無ければ何もしない。

**テスト（本番の前）**

1. Worker: 確かめの 1〜5 を 1 つずつ破ると書かれない。先端から消えたら下がる。下げた印は上書きされない（延ばす途中で下げた場合も）。期限・24 時間。記録に無い名前・別の slug・形の違う slug は出ない。切と `record` では全部の口が同じ `fresh:null`。R2・KV・DO・GitHub を 1 つずつ落としても `watchSite` の結果と行の動きが今と同じ。守りを 1 つずつ外す変異も流す。
2. 束の検査: 練習（公開しない依頼）は記録を書けない。読む口は DO と GitHub を 1 回も呼ばない。
3. 画面: 一覧にある slug では 1 回も聞かない。sha256 違い・不合格・3 秒の打ち切りは今の「存在しません」。X の集計にある別のテーマは足さない。古い答えの形でも動く。
4. e2e: 無い slug の画面で Worker の答えを手元で返す（本物に行かせない）。コンソールのエラー 0 件。

**本番での確かめ（影 → 本物 1 件）**

1. #1154 が入った後の「commit → サイト」を 1 件測る。
2. `record` にして、次の本物の依頼 1 件を待つ。運用者の口で、4 ファイルの sha256 が `git show X:<path>` と同じこと、書くまでの秒数、サイトに出た後に切れることを見る。続けて `fresh_drop` を、もうサイトに出ているその記録に流す（読者には影響しない）。
3. オーナーの承認の後、`on` にして、本物の依頼 1 件をサイトの画面から流す。待つ画面が移る時刻、別のブラウザで開いた共有リンク、一覧に載る時刻、`prod-e2e` の緑を見る。

影の preview（`cf-shadow`）はこの形では使わない。

**進む・やめるの線**

| 時 | 進む | やめる・戻す |
|---|---|---|
| 作る前 | #1154 の後も commit → サイトの中央値が 35 秒を超える（前半 262 秒と足して 300 秒を切れない） | 35 秒以下なら作らない（もう目標に届く） |
| `record` の 1 件 | 4 ファイルが全部一致、公開の仕事の終わりから記録まで 10 秒以内、行の動きが今と同じ | 1 バイトでも違う、`watchSite` が遅れる・失敗する |
| `on` の最初の 3 件 | 仕事の終わりから見えるまで、中央値 15 秒以内・どれも 30 秒以内 | どれかが 60 秒を超える、コンソールのエラー、取り下げたものが見えた（すぐ `off`） |

#### 19.10.10 決めること

| ID | 問い | 選択肢 | 推奨 |
|---|---|---|---|
| D-57-70 | 新しいテーマを先に見せる形 | 1. 全部を Function で / ★ 2. 無いテーマだけ Worker から / 2'. GitHub から直接 / 3. データだけの配備 | 2。落ちても今に戻るだけで、先に要る大きな部品が無い |
| D-57-71 | 「見せてよい」の記録の置き場所 | ★ a. R2 / b. KV / c. 台帳の DO | a。すぐ読めて、受付の DO に負荷をかけない |
| **D-57-72** | **V のゲートと develop の commit の後、サイトの組み立ての検査の前に見せてよいか** | ★ a. よい（新しいテーマだけ） / b. #1154 の配備の前の検査が通るまで待つ | a。b では約 80 秒かかり、先に見せる意味がほぼ無い。**オーナーが決める** |
| D-57-73 | 期限 | ★ a. 30 分で、確かめながら延ばし、最長 24 時間 / b. 延ばさず 6 時間 | a。見張りが死んだら自然に消える |
| D-57-74 | 待つ画面の気づき方 | ★ a. 今の状態の答えに `fresh` を足す / b. 先出しの口を毎回読む | a。古い画面は無視する |
| D-57-75 | 「無い」の答え | ★ a. 200 で `null` / b. 404 | a。コンソールのエラーを出さない |
| D-57-76 | 台帳の `visible` の意味 | ★ a. サイトに出た、のまま / b. 先出しでも `visible` | a。後の仕事と知らせの時刻を変えない |
| D-57-77 | スイッチ | ★ a. KV の鍵 1 つ（off → record → on） / b. コードの定数 | a。切るのに配備が要らない |
| D-57-78 | A と V の Container のメモリ（#1187、§19.7.11） | ★ a. 両方 4 GiB（CPU とディスクは今のまま） / b. 今のまま（8・12 GiB） / c. A の CPU も減らす | a。測った最大は 1.94 GiB。c は通信待ちの仕事では料金がほぼ変わらず、遅くなる危険だけがある |
| D-57-79 | V を起こす時刻（#1187、§19.7.11） | ★ a. A の 90 秒後か A の終わりの早い方 / b. A と同時 / c. A の終わりだけ | a。19 組のどれも遅くならない。c は V の用意の約 35 秒だけ見えるのが遅れる |

**オーナーだけが決めること**: D-57-72 と、`on` にする承認。ひとことなら「★で」。GitHub で作ったテーマには、全テストの前に公開する順を 2026-12-02 に承認済み（D1・D2）。今回はその一歩先で、サイトの組み立ての検査も後になる。PR 1・2 の実装と `record` は、読者に何も見せないので承認の前に進められる。

#### 19.10.11 確かめていないこと

- 秒数の合計。足し算と推定で、実物の測定は無い。X の時刻から仕事の終わりまでは 1 件だけ。
- V のゲートは通ったのに、サイトの組み立ての検査だけが落ちるテーマが実際にどれくらいあるか（読んだ記録では 2026-12-29 の 1 件が全テストで落ちた。原因はテストの固定の日付）。
- 携帯の回線での、約 1 MB の `lineage.json` の時間（圧縮の後は、622 KB の例で 84 KB【実測、静的な配信】。Worker の答えが同じように圧縮されるかは未確認）。
- #1154 の本番での秒数（まだ merge していない）。

#### 19.10.12 出典（2027-01-01 に確認）

- [R2 の一貫性](https://developers.cloudflare.com/r2/reference/consistency/)（更新 2026-11-10）: 書き・消しの直後から世界中で最新が読める。Worker の binding は CDN の写しを通らない。
- [R2 の料金](https://developers.cloudflare.com/r2/pricing/)（同 2026-12-30）: 無料枠 Class A 100 万・Class B 1,000 万/月、転送は無料。
- [KV の仕組み](https://developers.cloudflare.com/kv/concepts/how-kv-works/)・[料金](https://developers.cloudflare.com/kv/platform/pricing/): 反映に 60 秒以上のことがあり、「無い」も覚える。有料の込みは読み 1,000 万/月。
- [Workers の料金](https://developers.cloudflare.com/workers/platform/pricing/)・[上限](https://developers.cloudflare.com/workers/platform/limits/): 込み 1,000 万回/月。応答の本文に上限なし、メモリ 128 MB。
- [Pages Functions の料金](https://developers.cloudflare.com/pages/functions/pricing/)・[経路](https://developers.cloudflare.com/pages/functions/routing/): Function を通る要求は Workers の要求として数える。通らない静的な要求は無料。
- [Workers の静的ファイルの直接の送信](https://developers.cloudflare.com/workers/static-assets/direct-upload/)（同 2026-12-30）: 変えないファイルも全部目録に書く。今の版のファイルを一覧・取得する方法は無い。
- [Pages の Direct Upload](https://developers.cloudflare.com/pages/get-started/direct-upload/)。

#### 19.10.13 実装の記録（PR 1、#1167・PR #1168。スイッチは切）

コードで確かめて、上の設計から変えた所:

| 設計の最初の形 | 実装 | 理由 |
|---|---|---|
| 台帳の目録の key は本番の目録 | V（影）の目録。object を探すのにだけ使う | 本番の目録の key は Publisher だけが知っている。正しさは X の木と、読んだバイトで決まる |
| object は大きさだけ見る | 4 つとも読み、sha256 と blob の id を見る | 「commit と同じバイト」を目録の言葉に頼らない |
| 先端にテーマがあればよい | `lineage.json` が X と同じで、止める一覧にも無い | develop で一部を直した・消したときに、古い方を見せない |
| ファイルを流して返す | 全部読み、sha256 を確かめてから返す | 違うバイトを 1 つも送らない |
| 答えは slug・commit・期限 | 4 ファイルの sha256 と大きさも返す | 画面が「無い」と本物を区別でき、途中で下げられても分かる |

- **見せ始める前の直し（#1171、PR #1168 のレビュー）**: 品質の表だけで隠したテーマも先出しを終わらせる（前は気づかず延ばしていた）。見るのは「格下げ」ではなく**行のどんな変化も**（上の 3 つの欄）。人の監査で `audited` に上がったときも終わり、いつもの時間に戻る。表を読むのは、先端の表が X と違うときだけ。送り終わっていない答えもメモリの上限に数える。10 秒の時計はスイッチを読む前から始める（打ち切りの時にもう始まっていた書き込みは、後で届くことがある。確かめ済みのバイトで、条件つきなので「下げた」が勝つ）。読む口の GET 以外は HEAD も 404。
- develop を見直すのは 4 分ごとで、画面のための GitHub の確かめと同じ回（1 分に 1 回）にだけ行う。Workflow が見ている間の取り下げ・非表示は約 5 分で下がる。**Workflow が止まった行は、見回りが引き取るまでの約 10 分が足される**（最長でも期限の 30 分）。すぐ下げるのは `fresh_drop`。
- サイトに出た後の残り 10 分は、develop を見直さない。その間の取り下げも `fresh_drop` を先に行う。
- 1 つの isolate で 10 秒に 300 回まで読む。超えたら「無い」と答える（今の時間に戻るだけ）。
- `fresh_drop` の印を消す口は作っていない。消すのは、運用者が R2 の `fresh/v1/<slug>.json` を手で消すとき。

#### 19.10.14 arXiv のページを横で読む（#1206、設計 54 §3.12）

新しいテーマの A の生成は、arXiv のページを待つ間にほかの仕事を進める。A・V・公開の順番、渡すもの、時間の上限は変えない。A の終わりが早くなる分だけ、全体が早くなる。

- A に渡す env は、Worker の secret `PIPELINE_ARXIV_BACKGROUND` がちょうど `off` の時だけ 1 つ増える（`PAPERPILOT_ARXIV_BACKGROUND=off`）。依頼の本文と run の記録（`features`）には入らない。家系図が同じなので、出どころの確かめは変えない。
- 関門のコードの組に `arxivBackground.ts` が増えた。配備するまで、前の image は `image_stale` になり、新しいテーマは GitHub で作る。
- run の要約に `s2_walk_ms` と `phases_ms.arxiv_wait` が増えた。大きさの上限（2048 B）は同じ。
