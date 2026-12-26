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
| G2 | スキーマとテーマの契約 | 変わったテーマのファイルの検証（`dataOnlyCheckCli` の中身: JSON として読める、`validateLineageArtifact`、品質表の `validateLineageQualityManifest`、空でない `feed.xml`、**候補がファイルを消さない**（§6.2）） | テーマに帰せる |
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
- 段階 3 は `shadow` の channel だけで練習する（受け入れ: 指し先の巻き戻し ≤ 1 分、Vr の commit が `cf/shadow` に入る）。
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
- 各 PR: Issue（`lineage-loop`、Refs #718）、ブランチ、CI 緑、Opus のレビュー（PR3・PR4・PR8 は反例を作らせる形で）。

---

## 13. 決めること（D-57-*）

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
| D-57-11 | 強い辺の根拠の読み直し（D-R2-40 の規則）を公開の関門にするか | a. 影の間は観察だけ、関門にはしない / b. 関門にする（規則が変わった後の古い辺で公開が止まりうる） | **オーナー判断**（推奨は a。ただし公開の基準に触るので自分では決めない） | b は公開中のテーマを隠しうる |
| D-57-12 | ロールバックの形 | ★ a. すぐ前の版へ＋取り込みを止め、前向きの revert の版で直す。自動修復は `holds`・`epoch`・チャネルの ref の最新の台帳の commit・R2 の目録を確かめてから（§4.3）。revert するのは悪い版そのものが変えたパスだけ（§7） / b. 指し先を戻すだけ | ★ a | b は書き手が 2 つの間、次の取り込みが悪いバイトを入れ直す。修復の条件が無いと、ロールバックの後に修復が悪い版を公開し直す |
| D-57-13 | regen の許可パスと候補 | ★ a. 許可パスと包むパス（`package`、今は `PAPERPILOT_PACKAGE_INCLUDE_UNCHANGED=1` で themes 丸ごと）の両方を、作り直したテーマのディレクトリだけに絞る（段階 3 の PR3） / b. 今のまま / c. 許可パスだけ絞る | ★ a | b では今も theme-on-demand・theme-feeds と重なると regen の promote が落ち、段階 4 では Publisher が公開するたびに落ちる（§2.4 の 2）。c は丸ごとの候補が許可の外として拒まれ、regen が毎回落ちる |
| D-57-14 | theme-feeds の manifest | ★ a. `commit-push` の rebase のたびに、先端の木で `themes-manifest.json` を作り直してから push する（PR3） / b. 付属ファイルだけを push し、manifest は次の promote か Publisher の取り込みに任せる / c. 今のまま | ★ a | c は段階 4 で 3 回とも rebase がぶつかり、週 1 回の feed が落ちる（§2.4 の 3）。b は段階 3 では GitHub の promote が来るまで manifest の `has_new_papers`・`has_code_links` の旗が古いまま |
| D-57-15 | テーマのファイルの削除・rename | ★ a. 今の規則のまま（候補による削除は G2 で落ちる。人の PR の削除は取り込んで記録する。§6.2） / b. ゲートで削除・rename を許す | ★ a | b は新しい公開の基準になる。必要になったらオーナーが後で見直す。ingest の判定の `removed_by` に削除の commit の SHA・作者を残す（#884 で実装。App の名前で見分けるのは PR8e）。**PR8e-3c-2（#968）**: Container の木だけの鎖（D-57-18）は `removed_by` を作れないので、Worker が GitHub から取り直す（削除したパスごとに `GET /commits?sha=T&path=`、20 件まで）か「不明」と記録する（`removed_by_known: false`、`commit: null`）。`app` は分からないとき null で、false にしない |
| D-57-16 | ロールバックの revert が、悪い版が新しく足したテーマ・ファイルを消すことになるとき（§7、PR5、PR5b で書き直し） | ★ a. 消さない: 消すことにならない部分は戻して commit し、足されたファイルのあるテーマだけを `held` で保留（指し先は Vp、`*` の hold は残す）。人の PR が develop で消し、`retry_rollback` の仕事が先端と Vp が同じと確かめて hold を外す / b. revert に限り「悪い版が足したパスだけ」の削除を許す / c. revert しない（ファイルを残し、取り込みで外す） | ★ a | b は Publisher に削除の権限を足す新しい公開の基準（D-57-15 は削除を人の PR だけにした）。c は先端に悪いバイトが残り、`holds` を外すと次の取り込みで公開し直される。a の費用は人の PR が入るまで取り込み・公開が止まること（読者への影響は無い）。PR5 の a は「何も commit せず stuck」で、悪い版が変えただけのテーマ（A）も先端に残っていた（#798 のレビュー）。hold を外すのは `retry_rollback` の仕事が先端を確かめたときだけ（`clear_rollback_hold` は `held` に効かない） |
| D-57-17 | 影のチャネルで Container の判定を Publisher DO に渡す条件（§12 PR8c (7)、PR8e-3a） | ★ a. 影に限り、T が develop から辿れること＋Publisher の側の照らし直し（object・要約・木。R2 の壊れ・取り違えを防ぐもので、Container の嘘は防がない）で受け入れる。出力の守り（(7)(b)）は本番の版を決める前（段階 4）に要り、それまで `register_version` が影以外のチャネルでは断る（#963 の 1） / b. 出力の守りができるまで渡さない（PR8e の配線を止める） | ★ a | `cf/shadow` は配られず、公開の基準に触れない。develop から辿れる T では走るコードは develop のレビュー済みのコードで、今の GitHub の promote と同じ信頼。b では段階 3 の受け入れ（commit の経路・毎日の検査・修復の実物）が出力の守りの Container の作業を待つ |
| D-57-18 | Container の ingest の形のゲートで T の履歴をどう持つか（PR8e-3c-1） | ★ a. cursor と T の tarball の木を、固定の作者・時刻の木だけの鎖（cursor → T）にしてゲートを流す。本物の順（base ≤ cursor ≤ T）は Worker が GitHub で確かめる。`removed_by` は空 / b. egress に git の smart HTTP（`github.com/<repo>.git`）を足して履歴ごと取る | ★ a | ingest の形が履歴から読むのは 3 つの木だけで、gateParity が鎖 = 本物の履歴を本物の CLI で固定する。b は egress に新しい種類の host と経路を足し、取得の量も増える。`removed_by` は記録だけ（判定に使わない） |
| D-57-19 | 取り込みの仕事の Container の run の起こし方（PR8e-3c） | ★ a. 運用者の呼び出し（pipeline の `/api/pipeline/start` → 運用者の route） / b. 取り込み端点が記録の後に service binding で pipeline Worker を起こす | ★ a | b は本番の Worker の設定に新しい binding を足し、GitHub の通知ごとに Container（費用）を起こす。段階 3 は影の観察で、回数は運用者が決めてよい。自動の起動は段階 4 の Workflow で決める |
| D-57-20 | 影の cursor を前にしか進めない方法（#973 の 5、段階 4 の前に必須） | ★ a. 仕事が GitHub の compare（`cursor...T`）で確かめた証（`cursor_from`）を渡し、DO は登録の時に保存した cursor と同じかを見て（違えば 409 `cursor_moved`）、flip・`done(unchanged)` の時にもう一度同じかを見てから動かす（違う・無いときは動かさず知らせる）。theme build の影は T が cursor の子孫でなければ commit の前に `cursor_regress` / b. 仕事の中の compare だけ（`shadow-build` で 409 `cursor_regress`） / c. DO が自分で順を確かめる | ★ a | DO の規則は同期で GitHub を読めないので、順を確かめるのは仕事（Worker か段階 4 の Workflow）で、DO はその証が自分の cursor についてのものかだけを見る（ingest の `cursor_mismatch` と同じ形）。b は compare と flip の間に cursor が動く場合と、lease の外の修復の flip で後戻りが残る。c は DO に非同期の読みを足す。証の無い flip で cursor が止まるのは閉じた側（次の取り込みで古い cursor から比べ直すだけ）で、公開の基準に触れない #986: 証（`cursor_from`）は Worker の仕事の計算だけ。公開の `register_version`・`done` はこの欄を 400 `internal_proof_field` で断り、Worker は内部の op `register_version_internal`（`done_internal`）で渡す（`PUBLISHER_TOKEN` の呼び手は書けない）。登録の `cursor_moved` は retryable（次の呼び出しで新しい cursor と比べ直す）。T が cursor より古い run を cursor を動かさずに commit する案は採らない（影が cursor より古い中身を配る） |
| D-57-21 | 集計 3 つ（themes-manifest・_quality・lineage-quality-v1）の Container の値の信頼（#973 の 6、段階 4 の前に必須） | ★ a. 仕事が GitHub の T の blob と比べ、違う（Container だけが言う）集計を `aggregates_unverified` として版の行に記録。影では記録だけ、影以外では Container の判定の版を 409 `aggregate_unverified` / `aggregate_trust_required` で断る（tripwire より前、flip・修復でも） / b. `cf/shadow` に commit する前に、違う集計があれば影でも断る / c. 出力の守り（(7)(b)）ができたら信じる | ★ a | b は `_quality.json` の `generated_at` の違い（ドリルで分かっている）で影の観察が全部止まる。c は Container の中の守りで、作り直したバイトが正しいことは確かめない。a は影の観察を続け、段階 4 は「集計を Container の外で確かめる」PR が入るまで閉じたまま（tripwire を外すだけでは開かない） #986: `aggregates_unverified` は Worker の仕事が T の blob と比べた結果だけ。公開の `register_version` はこの欄を 400 `internal_proof_field` で断り、Container の仕事の登録そのものを 409 `container_job_internal_only` で断る。内部の op `register_version_internal` は Container の仕事にこの欄を必須にする（無ければ 400） |
| D-57-22 | Container の仕事の見分け方（#986 の 1、段階 4 の前に必須） | ★ a. DO が enqueue の時に印 `container` を付け（`true` は内部の op `enqueue_container` だけ）、規則は印で決める。公開の `enqueue` は Container の仕事に見える item を断る。印の無い #986 より前の行は前の見分け方 / b. request id の前置き（`shadow-run-`）と payload の `manifest_key` で見分ける（#963 の形） / c. 段階 4 の Workflow が payload に印を書く | ★ a | b はどちらにも当たらない名前の Container の仕事に仕掛け線も集計の確かめも掛からない。c は印が呼び手の書く本文にあり、`PUBLISHER_TOKEN` の呼び手が印を外せる。a は印を op が決めるので呼び手は外せず、公開の側で形を断るので古い見分け方とも食い違わない。公開の基準に触れない |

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
