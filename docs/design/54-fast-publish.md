# 54. テーマの依頼から公開まで 5 分（#570）— 実測と高速公開の設計

状態: **Cloudflare で作ったテーマ（Publisher の App の commit）にも先に公開する道を広げた（#1148、§4.4。本番での 1 回目は未確認）。** PR-A（#601、PR #607）・PR-C（#603、PR #609。#602 の publish ジョブ化を含む）をマージ済み（2026-12-01 UTC）。PR-B（#608）は #609 に統合して未マージで閉じた。マージ後の実測は §3.3。生成段の短縮は #604・#605・#606 に分けた。#605 の G1'（seed のページの先読みと共有 pacer）の実測と実装は §3.4。ステップ別の実測（依頼から読者に見えるまで 388 s）と残りの短縮案の順位は §3.5（#628）。promote の準備を generate と重ねる案（#627）の評価は §3.7（実装しない、D4）。残りの短縮（D3・キャッシュ保存の省略・検査の並行・S2 abstract の先読み）と、実装しない固定費の実測は §3.8（#642〜#645）。新しい分野の初回の生成 508 s（Semantic Segmentation、run 47628731415）の時間割、S2 と arXiv の待ちが直列であること、結果を変えない短縮案（S2 参考文献リストの先読み #669・PR #676、時間の内訳のログ #668・PR #670、2026-12-06 にマージ済み）と判断が要る案（D5・D6）は §3.9（#667）。#676 は Opus のレビューの修正（使われなかった先読みの数え方・窓の見積もり・中断・守りのテスト、§3.9.5）を入れて未マージ。G1（初回の arXiv 取得枠、D6）の質のオフライン測定と推奨（★ 新しい分野の初回は 10 ページ、公開済み・監査済みは対象外、落ちた辺の扱いは D6a）は §3.10（#605、2026-12-09）。D6=★・D6a=b はオーナー承認（2026-12-09）を受けて #702 で実装済み（§3.10.7）。#703 の Opus 再レビューの指摘（MEDIUM 1・LOW 3）は #704 で対応: 追従 run（arxiv-rebuild / expand）の失敗を低優先の別枠で通知・R2-49 の expand dispatch に `expand-<id>` マーカー・§3.10.7 の文言修正（§3.10.7）。#705 の Opus 再レビュー MEDIUM（追従だけの通知が開いた issue が永遠に閉じない）は #705 再レビューで resolved-once クローズ＋check-runs URL の正確な形のガードにして修正（§3.10.7）。
目標（ユーザー、2026-12-02「5分にして欲しい」）: **サイトで新しい分野を入力してから、その分野のページが見えるまで 5 分以内**。品質（公開基準・関係の判定）は同じ。

## 1. 決定（2026-12-02、ユーザー）

| ID | 決定 | 内容 |
|---|---|---|
| D1 | 採用 | data-only の変更は、読者を守る検査だけを公開前に流して公開し、lint・typecheck・全テスト・独立ビルドの比較は公開後に並列で流す（PUB-11/39 の緩和、PUB-70〜72） |
| D2 | 採用 | 公開後の全検査が落ちても自動ロールバックしない。run を赤にし、annotation と issue（`alert.yml` の channel `post-publish`）で大きく知らせる。known-good は記録しない |
| D3 | 採用（2026-12-06、ユーザー「推奨で進めて」。それまでは「採らない（必要になるまで）」） | テーマの付属ファイル（新着・コード）をページの公開の後に別の run（theme-feeds の 1 テーマの形）で作って公開する。upgrade が続く quick の結果だけは今までどおり generate の中で作る（§3.8、#642） |
| D4 | 未決（ユーザー） | promote を generate と同時に起動して checkout・setup を重ねる（#627、約 −16〜−19 s）。受け渡しを artifact に、`actions: read` で generate を待ち、contents: write の runner が generate の間ずっと待つ。別ジョブの prewarm（約 0 s）と web build のキャッシュ（配備物にキャッシュが入る）は採らない（§3.7） |

## 2. 実測（GitHub Actions の job / step の開始・終了時刻）

### 2.1 依頼の経路（サイト → 生成開始）

| 区間 | 実測・根拠 |
|---|---|
| フォーム送信 → Worker が受付（重複確認・枠・dispatch） | Worker 内で GitHub の dispatch API を 1 回呼ぶ（`apps/api/src/routes/themes.ts`）。run の作成時刻と依頼時刻を両方残すログは無いので数秒と見積もる |
| run 作成 → generate 開始 | 3〜6 s（下の全 run） |
| 公開 → 画面が気づく | 画面は 5 s ごとに manifest を見る（`POLL_INTERVAL_MS`）。平均 +2.5 s |

### 2.2 新しい分野の初回（cold cache）

| run | 分野・日付 | S2 | generate job | うち生成 step | 付属ファイル | promote | 公開（smoke 終了）まで |
|---|---|---|---|---|---|---|---|
| 42951764398 | Neural Radiance Fields 11-11 | 鍵あり、429=0 | 344 s（checkout 25） | 271 s | 21 s | 399 s | 1,108 s |
| 45131346314 | Prompt Tuning 11-23 | 鍵あり、429=38（#570 の短い待ちの前） | 491 s（checkout 21） | 420 s | 28 s | 163 s | 1,065 s |
| 41326367305 | State Space Models 11-01（サイトから） | 鍵なし | 444 s（checkout 21） | 373 s | 19 s | 203 s | 1,058 s |

NeRF の生成 271 s の内訳（ログの時刻）: seed 検索 18 s、BFS と話題判定 122 s、引用の取得と cross-node 121 s、仕上げ 10 s。arXiv HTML の取得が 17 件あり、robots.txt の Crawl-delay（15 s 間隔、`ARXIV_CRAWL_DELAY_MS`）だけで 17 × 15 ≈ 255 s。**初回の生成は arXiv HTML の間隔がほぼ下限を決めている**（#605）。SSM は鍵なしの S2 で 429 に 5 分かかった（いまは鍵あり）。

### 2.3 公開済みテーマの再依頼（warm、#583/#584 の後）

| 段（job） | 46237172207 Prompt Tuning | 46164193453 Prompt Tuning | 46281321762 regen（参考、attested でない） |
|---|---|---|---|
| generate | +4〜+328（324 s: checkout 8・setup 8・生成 260・付属 31） | +4〜+313（309 s: 生成 248・付属 34） | +4〜+811（807 s、depth 2 を最初から） |
| promote | +331〜+516（185 s: checkout 6・setup 9・検証と push 167） | +316〜+523（207 s） | +814〜+1056（242 s） |
| release / validate | +518〜+543（25 s、attested） | +526〜+556（30 s） | +1060〜+1264（204 s、全検査） |
| release / build | +545〜+606（61 s: web build 35） | +558〜+620（62 s） | +1267〜+1327（60 s） |
| release / admit | +608〜+618（10 s） | +623〜+633 | +1330〜+1347 |
| release / deploy | +622〜+653（31 s: deploy 9） | +638〜+675（37 s） | +1351〜+1394（43 s） |
| release / smoke | +656〜+682（26 s: smoke 4） | +678〜+700（22 s） | +1396〜+1430（34 s） |
| release / full-validation | +545〜+738（193 s、並列） | +558〜+701 | — |
| release / record | +741〜+766 | +703〜+722 | +1432〜+1454 |
| **公開（smoke 終了）** | **+682 s（11.4 分）** | **+700 s** | +1430 s |

promote の 167 s の内訳（46237172207）: install 3・共有出力の作り直し 3・biome 2・typecheck 12・web build 27・全テスト 107（apps/pipeline が 104 s で律速）・監査と索引と bundle 6・commit/push 2。

warm の生成 260 s の内訳: depth-1 の前段 73 s（公開済みが depth 2 なので捨てられる、#606）、depth 2 の BFS 96 s・話題判定 35 s・cross-node 49 s。S2 abstract fallback（話題判定専用）の 429 待ちが合計 132 s（#604）。

### 2.4 ジョブごとの固定費

1 ジョブ = 起動 2〜5 s + checkout 5〜9 s（`fetch-depth: 0`。11 月前半までの depth 1 は 21〜36 s）+ setup-pnpm 7〜15 s ≈ **20〜30 s**。公開までの経路に 7 ジョブ（generate・promote・validate・build・admit・deploy・smoke）が直列で並び、固定費だけで約 3 分。

### 2.5 クリティカルパス（46237172207）

generate 324 → promote 185 → validate 25 → build 61 → admit 10 → deploy 31 → smoke 26（＋ジョブ間 2〜5 s ずつ）= 682 s。full-validation と record は公開の後ろ。

## 3. 計画（PR ごとの変更と見積もり）

| PR | 変更 | 公開までの短縮（見積もり） | 公開まで（再依頼 warm） |
|---|---|---|---|
| 今 | — | — | 682 s |
| PR-A #601 | promote が検証した木で作った `apps/web/out` を artifact にし、release/build は作り直さず検証だけ（§4.1） | build 61 → 約 30 s、promote +5 s（upload）: −25 s | 約 655 s |
| PR-B #602 | admit・deploy・smoke を `publish` 1 ジョブに（§4.2） | 3 ジョブ 76 s → 約 40 s: −35 s | 約 620 s |
| PR-C #603 | data-only の高速経路（§4.3）: promote は公開前の安全検査だけ、release は validate＋build＋publish を `fast-publish` 1 ジョブに | promote 185 → 約 80 s、release 約 165 → 約 50 s: −220 s | 約 400 s（6.7 分） |

promote＋公開の目標 1.5 分に対し、PR-C 後の見積もりは約 2.2 分（promote ジョブ 80 s＋fast-publish 50 s＋待ち）。ジョブ 2 つの固定費（約 50 s）は権限分離（promote は contents: write、配備は Cloudflare の秘密）を保つ限り残る。

### 3.1 新しい分野（cold）の見積もり

PR-C 後: 依頼と起動 約 8 s ＋ generate ジョブ（NeRF 型で 生成 271 + 付属 21 + checkout/setup 約 20）約 315 s ＋ promote＋公開 約 135 s ＋ 画面の検知 約 3 s ≈ **約 460 s（7.7 分）**。**5 分には生成段をさらに約 160 s 縮める必要があり、公開側の変更だけでは届かない**。

### 3.2 生成段の短縮案（公開基準は下げない）

| # | 案 | 効果（実測から） | 安全性 | 扱い |
|---|---|---|---|---|
| G1 | 初回（quick）の arXiv HTML 取得枠を小さくし、残りは upgrade run で取る | 17 件 → 8 件で約 −135 s | 間隔（15 s）は守る。quick 版の強い関係が減りうる（公開基準は同じ） | #605（要判断） |
| G1' | arXiv HTML の取得を S2/OpenAlex の取得と並行させる（判定順は変えず先読み） | 実測で見直し（§3.4）: seed のページの先読みで NeRF 型 depth 1 は約 −15 s、depth 2 の cold は最大約 −75 s | 同一の結果をバイト一致テストで確認（§3.4） | #605（実装） |
| G2 | 公開済み depth 2 のテーマの再依頼は depth-1 の前段を省く | 再依頼で −73 s（新しい分野には効かない） | regen の `--match-published` と同じ | #606 |
| G3 | S2 abstract fallback（話題判定専用）の答えを run をまたいで保持 | warm で約 −130 s | ライセンス上キャッシュに書かない設計（#560）。判断が要る | #604（要判断） |
| G4 | OpenAlex のリスト（参照・被引用）を、使う順は変えずに同時 4 本で先読み（topic gate の pool と cross-node） | 再依頼（warm）で約 −35〜−50 s（§3.5） | gate より下の HTTP 層で答えを預かるだけ。予算・memo・数え方は今と同じ順。バイト一致テスト（§3.5） | #626（実装） |
| D3 | 付属ファイル（新着・コード）を公開の後に回す | −20〜30 s | ユーザー決定で採らない（必要になるまで） | — |

G1＋D3 を採れば cold の見積もりは約 300〜330 s。5 分（300 s）を確実に下回るには G1 と G1' の両方が要る。

### 3.3 マージ後の実測（run 46696570974、Prompt Tuning、warm、n=1）

PR-A・PR-C マージ後の最初の再依頼（公開済み depth 2 のテーマ、fetch cache あり）。時刻は `gh run view 46696570974 --json jobs` と generate のログから取った。

| 段 | 秒 | 内訳・メモ |
|---|---|---|
| 依頼 → 公開（run 作成 → fast-publish 完了） | **604** | 16:53:11Z → 17:03:15Z |
| generate ジョブ | **444** | depth-1 の前段 63 s（publish guard が 26 ノードの版を拒否して深さ 2 へ）、depth 2 の再構築 332 s、付属ファイル 20 s、残りは checkout・setup・cache |
| 　うち S2 abstract fallback の 429 待ち | 89 | 35 回のスリープの合計（ゲート専用の abstract 取得） |
| 　うち arXiv HTML の新規取得 | — | depth 2 で 13 件（キャッシュ命中 115/134） |
| promote ジョブ | **87** | 見積もり約 80 s |
| fast-publish ジョブ | **60** | 見積もり約 50 s。full-validation（152 s）は公開の後に走り、record まで成功 |

見積もり（再依頼 warm で約 400 s）より約 200 s 長い。公開側（promote 87 s＋fast-publish 60 s）はほぼ見積もりどおりで、差のほとんどは生成段にある。残りの短縮は生成段の #606（depth-1 の前段 63 s を省く）、#604（abstract fallback の 429 待ち、要判断）、#605（arXiv HTML の間隔、要判断）と、S2 の 429（この run では citations で 34 回）。1 回だけの測定なので、ばらつきは次の run で確かめる。

### 3.4 arXiv HTML の取得の時間割と G1' の実装（#605）

**実測**（Actions のログの時刻。arXiv の要求ごとの時刻はログに無いので、regen が commit した `arxiv_html_contexts.json` の `fetched_at`（応答の時刻、秒単位）で補った）。

| run | 段 | 時刻（生成 step の CLI 起動からの秒） | arXiv HTML |
|---|---|---|---|
| 42951764398 NeRF（cold、depth 1、鍵あり） | seed 決定 | +1 | — |
| | topic gate の準備（seed の参考文献・被引用の取得と埋め込み） | +1〜+17（16 s） | 要求なし（空き） |
| | BFS（祖先と子孫） | +17〜+138（121 s） | 17 件（budget 40、キャッシュ命中 1/60） |
| | cross-node | +138〜+260（122 s） | 同上 |
| | 仕上げ（DBLP・GitHub・S2 引用数・書き出し） | +260〜+270（10 s） | — |
| 46281321762 Prompt Tuning regen（cold、depth 2、鍵あり、S2 429=91） | seed 決定 | +1 | — |
| | topic gate の準備（S2 abstract fallback の 429 待ちを含む） | +1〜+78（77 s） | 要求なし（空き） |
| | BFS | +78〜+549（471 s） | 26 件。最初の 10 件（+80〜+215）は 10 個の seed 自身のページで、すべて 15 s ちょうどの間隔 |
| | cross-node | +549〜+760（211 s） | 14 件。最後の要求は終わりの 8 s 前。40/40 で budget を使い切り、7 件 skip |
| 46696570974 Prompt Tuning 再依頼（warm） | depth-1 の前段 / depth 2 | 63 s / 321 s | 2 件 / 13 件（キャッシュ命中 115/134） |

読み取り:

- **待ちはすでに他の仕事と重なっている**。15 s の間隔は「前の要求の開始から」測るので、間の S2/OpenAlex の処理はその待ちに吸収される。NeRF では 17 件に最低 16 × 15 = 240 s かかり、BFS＋cross-node の 243 s とほぼ同じ（余り 3 s）。つまり arXiv 列が律速で、他の仕事を並行させても縮まらない。
- 重ねられるのは **arXiv が空いている時間だけ**: 最初の要求の前（topic gate の準備: NeRF 16 s、regen 77 s）と、需要が 15 s より遅れて来た隙間（regen で 6 か所、合計 87 s）。どんな先読みでも、短縮はこの合計（NeRF 約 19 s、regen 約 164 s）を超えない。§3.2 の当初の見積もり（NeRF で −30〜60 s）は過大だった。
- 最初の空きを埋められる要求は予測できる: BFS の最初の段は各 seed を「引用する側」として参考文献を判定するので、S2 に引用文が無いペアがあると seed 自身のページを読む（regen では最初の 10 件が 10 個の seed と一致）。それ以降のページ（子孫・cross-node の引用元）は BFS の結果しだいで、先読みすると外れた分だけ要求が増えるので採らない。

**実装**（`arxivPacer.ts`、`arxivHtmlSource.ts`、`build.ts`）:

- プロセスに 1 つの pacer（`processArxivPacer()`）: arxiv.org への要求は 1 度に 1 件、開始の間は必ず 15 s 以上。需要側（いま判定中のペア）の要求が先読みより先で、待ち中の先読みは需要に順番を譲る。auto-expand の 2 回目の build・会議の edition lineage も同じ pacer を使い、`$RUNNER_TEMP/paperpilot-arxiv-last-request` の stamp で続けて動くプロセス（regen は 1 テーマ 1 プロセス）の間も 15 s を守る。これまでは source ごとに別の時計だったので、2 回目の build の最初の要求が前の build の最後の要求から 15 s 以内になりうる作りだった（先読みを入れると実際に起こりうる）。
- seed のページの先読み: seed が決まった時点で、seed のレコードにある arXiv id（S2 への追加の要求はしない）のうち、今回まだ読んでおらず新しいキャッシュも無いものを低い優先度で予約する。BFS が終わったら、始まっていない予約は取り消す（取得済みの応答は cross-node でも使える）。
- 結果が変わらない理由: 先読みの応答は「HTTP の答えを預かる」だけ。予算（`maxFetches`）・#527 の予約・今回のメモ・キャッシュの書き込み・`fetched_at`・429/403/5xx での停止は、需要側がそのページを読む時点で、先読みが無いときと同じ順・同じ条件で適用する。だから同じ答えが返る限り、判定に使うページとその状態は同じ。外れた先読みは 1 回分の要求（15 s の枠）を使うだけで、判定には入らない。
- 例外（判定が変わりうる唯一の場合）: 先読みの要求が 429/403/5xx で断られたら、その run の arXiv の要求はすべて止める（礼儀を優先）。需要側の順でそのページより前のページがまだ取れていなければ、先読み無しの run なら取れていたかもしれない。断られる時刻はもともと再現しないので、同一性の対象外とした。
- `PAPERPILOT_ARXIV_HTML_PREFETCH=off` で先読みだけ止められる（pacer の共有は残る）。

**証明（`test/lineage/theme/arxivOverlap605.test.ts`、vitest の偽の時計）**:

- 間隔: 需要 6 件＋先読み 6 件を乱数の遅延（0〜25 s、15 s を超える要求も）で同時に流し、どの 2 つの要求の開始も 15 s 以上、同時に飛んでいる要求は 1 件以下。source 2 つで pacer を共有した場合、stamp を共有する別の pacer（別プロセス相当）でも同じ。
- 同一性（source 単体）: 200・404・410・書誌なし・例外の混ざった 9 ページに 12 回の需要を、先読み無しと先読み 3 通り（需要順、順不同で需要されないページと失敗するページを含む、全ページ）× budget 2 通り（既定、4）× 遅延 3 通りで比べ、返る結果・キャッシュファイルのバイト・判定に関わる数（fetches・budget skip・no-html・failed・blocked・matched…）がすべて一致。#527 の予約がある場合も一致。先読みを予算前に消費させる改変を入れると、このテストと下の build のテストが落ちることを確かめた。
- 同一性（build 全体）: S2 を主とした小さな世界（seed 3、親 2、seed 1 のページに強い手がかり、seed 3 は 404）で `buildThemeLineage` を先読みあり・なしで 3 通りの遅延で回し、`lineage.json`（arXiv HTML 由来の強い関係を含む）と arXiv キャッシュがバイト一致、偽の時計で先読みありの方が早く終わる。
- 実データでの再生は未実施: OpenAlex の検索・参照の応答は Actions のキャッシュにしか無く、リポジトリに commit されていない（`data/state/lineage-cache` は S2 の参考文献と arXiv の文脈だけ）ので、ネットワーク無しでは本物のテーマを作り直せない。

**見積もり**（arXiv 列が律速のときの終わりは「最初の要求の開始＋15 s ×（件数−1）＋残り」）:

| 場合 | 根拠 | 短縮 |
|---|---|---|
| 新しい分野の quick（depth 1、NeRF 型、seed 5） | 最初の要求が +17 s → +1 s に早まる。その後は今までどおり arXiv 列が律速 | 約 −15 s（生成 271 s → 約 256 s） |
| depth 2 の cold（auto-expand の 2 回目、regen 型、seed 10） | 10 個の seed のページが +1〜+136 s に取れる（今は +80〜+215 s）。その後の隙間 87 s は残る | 最大約 −75 s |
| 公開済みテーマの再依頼（warm） | seed のページはキャッシュ済みで先読みしない | ほぼ 0 |

§3.1 の cold の見積もり（約 460 s）は約 445 s になる。5 分（300 s）には足りない。残る手は G1（初回の arXiv 取得枠を小さくする。初回の強い関係が減りうるので要判断）と、arXiv 以外の段（topic gate の準備の S2 429 待ち、#604）。初回の run で `arxiv html: GET <id> (demand|prefetch)` の時刻と summary の `prefetched=N (used M)` を見て、この見積もりを確かめる。

### 3.5 ステップ別の実測と残りの削れる所（#628）

**対象**: run 46920731609（Prompt Tuning の再依頼、#606 の `--match-published` で depth 2 を直接、fetch cache あり、data-only 高速経路）。比較に 46916834597（同じ再依頼、known-good がコードの merge だったので全表の promote）と 46911144839（#621 で promote が落ちた run）。時刻は `gh run view <id> --json jobs`（step の開始・終了）と `gh run view <id> --log`（step 内の行の時刻）。

**「公開」の時刻の定義**: 画面は live の manifest を 5 s ごとに見る（§2.1）ので、読者に見えるのは Cloudflare の `Deployment complete!`（16:02:57.7）の時点で、依頼から **388 s**（＋画面の検知 平均 2.5 s）。fast-publish の終わり（16:03:14、404 s）との差 16 s は配備のあとの deployment id・smoke 2 つ・配備物の upload で、読者の待ちには入らない。

#### 3.5.1 時間割（依頼 15:56:30Z からの秒）

| 区間 | 秒 | 内訳（10 s を超える step は太字） |
|---|---|---|
| run 作成 → generate 開始 | 6 | ジョブの待ち |
| **generate ジョブ** | **208** | 起動 3・**checkout 11**・**setup-pnpm 17**（1 回目の setup-node 4.8、pnpm store の cache 10.7（275 MB を約 35 MB/s）、install 1.3）・embedding の model/vectors と fetch cache の復元 8・**生成 step 147**・付属ファイル 8・候補の upload 2・fetch cache の保存 2・vectors の保存（post）3・後片付け 1 |
| 　生成 step 147 の中 | | seed 決定 2・topic gate の準備 58（うち S2 abstract fallback の 429 の sleep 40 s、2 チャンクは 4 回の再試行の後も失敗）・BFS と子孫 34・**cross-node 53**（S2 要求 12、arXiv 0。ほぼ OpenAlex のリストの順番待ち）・仕上げ 1 |
| ジョブ間 | 3 | |
| **promote ジョブ** | **118** | 起動 2・checkout 7・setup-pnpm 10・候補の取得 2・known-good 1・**検証と push 86**・web build の upload 5・後片付け 1 |
| 　検証と push 86 の中 | | tsx と worktree 3・install 1・共有出力の作り直し 3・**web build 39**（compile 10、型検査 9、page data 2、静的生成 5、build traces 8、postbuild 2）・data-only 検査 1・**データのテスト 28**（core 2、api 0.3、web 6、pipeline 17 のうち `release/cli.test.ts` 16、vitest の起動 各 0.7）・no-skip 1・監査 2・索引 2・bundle 1・commit/push/書き出し 4 |
| ジョブ間 | 7 | |
| **fast-publish ジョブ（配備の完了まで）** | **46** | 起動 1・checkout 10・**setup-pnpm 12**（setup-node 3.1、cache 6.7、install 2.3）・known-good 1.5・web build の取得 2・公開前の検査 7（data-only 1.3、seed 監査 0.8、品質監査 0.9、索引 1.8、web build の照合 0.9、marker と `validate local` 1.7）・鮮度 0.2・deploy 9（wrangler 起動 1.5、94 ファイルの upload 2.1、_headers 等 1.5、deploying 1.5） |
| **依頼 → 読者に見える** | **388** | （fast-publish の終わりまでなら 404） |

他の 2 run: 生成 step は 142 s / 195 s。topic gate の準備は 75 s / 71 s（S2 429 の sleep 49 s / 45 s）、cross-node は 52 s（S2 要求 0・arXiv 0）/ 110 s（S2 429=11、arXiv 5 件 ×15 s）。46916834597 の promote は全表で 177 s（`pnpm -r test` が律速）。

**固定費の合計**: ジョブの待ち 16 s（6+3+7）、起動 6 s、checkout 28 s、setup-pnpm 39 s（うち pnpm store の取得 約 25 s、1 回目の setup-node 約 11 s。ただし後者の大半は runner で最初に node を起動するときのディスクの読み込みで、setup-node を省いても次の step に移るだけだった（下の #624））＝ **約 89 s**。promote（contents: write）と配備（Cloudflare の秘密）の分離を保つ限り、ジョブは 3 つ残る。

#### 3.5.2 各 step の扱い

| step | 秒 | 判定 | 理由 |
|---|---|---|---|
| 1 回目の setup-node（3 ジョブ） | 11 | 削れない（#624 で実測、PR #625 は効果なし） | PR #625 の tests run（46925076529）で setup-node を省くと、その数秒は `corepack enable`（最初の node の起動）に移った（3.2 s / 0.4 s）。setup-node 自体の手間は 1 回 0.4〜0.5 s。`Setup pnpm` 全体は 9 s / 8 s で、旧版の 9〜10 s と差が無い |
| pnpm store の取得（3 ジョブ） | 25 | 削りにくい | 275 MB（onnxruntime-node・next/swc・workerd が大半）。役割ごとの小さい store は cache の作りの変更で、効果は 1 ジョブ数秒。要実測 |
| checkout（3 ジョブ） | 28 | 残す | `fetch-depth: 0` は depth 1 より速かった（§2.4）。partial clone は未実測 |
| embedding・fetch cache の復元 | 8 | 残す | 生成の入力 |
| S2 abstract fallback の 429 待ち | 40〜49 | 要判断（#604） | 答えを run をまたいで保持すれば warm で消えるが、ライセンス上の設計判断（#560） |
| cross-node と BFS の OpenAlex 待ち | 50〜85 | **重ねられる（#626）** | 必ず読むリストを並行で先読みし、判定は今の順で memo から読む。#605 と同じバイト一致の証明が要る |
| 付属ファイル | 8 | 要判断（D3） | 公開の後に回す案はユーザー決定で採らない |
| cache の保存（fetch・vectors） | 5 | 削れる（小） | 中身が変わらない warm の run だけ保存を省ける。新しい分野では効かない |
| promote の準備（起動〜setup-pnpm）＋ジョブ間 | 22 | **重ねられる（#627、要レビュー）** | promote を generate と同時に起動し、generate の成功を待って候補を取り込む。候補の metadata を artifact で渡すことになり、信頼の経路が変わる |
| promote の web build の型検査 | 9 | 要判断 | data-only では型検査は公開後（PUB-71）だが、いま公開前に流れている検査を外すことになる |
| promote のデータのテスト | 28 | 重ねられる（要実測） | build 出力を読まないテスト（core・api・pipeline）を web build と並行に。4 vCPU での取り合いで実際の短縮は 10〜15 s の見込み |
| fast-publish の公開前の検査 | 7 | 重ねられる（小） | 読むだけの検査 5 つを並行に: 約 −4 s。PUB-44 の順序の書き換えが要る |
| 検査と Cloudflare の upload を重ねる | — | 不可 | `wrangler pages deploy` は upload と配備が一体。検査の前に配備はしない |
| promote と fast-publish を 1 ジョブに | 約 30 | 採らない | contents: write と Cloudflare の秘密が同じジョブに入る（PUB-42 の分離） |
| Next の build cache（`.next/cache`） | 5〜10 | 採らない | 配備物を作る入力に actions/cache を使わない（だれでも develop で書ける cache の汚染） |
| deploy 後の deployment id・smoke・upload | 16 | 読者には 0 | 配備の後。並列にしても run の終わりが数秒早まるだけ |

#### 3.5.3 順位（読者に見えるまでの短縮、W = 再依頼 warm、C = 新しい分野 cold）

| 順 | 案 | W | C | リスク | 要判断 |
|---|---|---|---|---|---|
| 1 | #626 OpenAlex の先読み（cross-node・pool） | −35〜−50 | 小（arXiv 間隔が律速） | 中（生成コード。バイト一致テストで抑える） | 不要 |
| 2 | #604 abstract fallback の答えを保持 | −40 | 0 | 低 | **要**（ライセンス） |
| 3 | #627 promote を generate と同時に起動 | −20〜−25 | −20〜−25 | 中（受け渡しの経路が変わる。初回は見張る） | レビュー |
| 4 | #624 toolcache の Node（PR #625） | 約 −1 | 約 −1 | 低 | 不要（実測で効果なし。close 推奨） |
| 5 | データのテストを web build と並行 | −10〜−15 | −10〜−15 | 中（CPU の取り合い、要実測） | 不要 |
| 6 | data-only の build で型検査を省く | −9 | −9 | 低 | **要** |
| 7 | D3 付属ファイルを公開の後に | −8 | −20 | 低 | **要**（D3） |
| 8 | 保存の省略（warm のみ）・fast-publish の検査の並行 | −5・−4 | 0・−4 | 低 | 不要 |
| 9 | G1 初回の arXiv 取得枠を小さく | 0 | −135 | 品質（初回の強い関係が減りうる） | **要**（#605） |

#### 3.5.4 到達できる時間の見積もり（正直な値）

- **再依頼（warm）**: いま 388 s。判断の要らない案（1・3・5・8）をすべて入れて **約 305 s**（5 分ちょうど前後）。S2 の 429 は run ごとに ±30 s 揺れる（topic gate の準備 58〜75 s）ので、確実に 5 分を切るには #604（−40 s）が要る。判断の要る 2・6・7 も入れると約 250 s。
- **新しい分野（cold）**: §3.4 の約 445 s から、判断の要らない案で約 −40 s（約 405 s）。arXiv HTML の 15 s 間隔（17 件で約 240 s）が律速のままなので、**G1（要判断）なしでは 5 分に届かない**。G1＋D3＋型検査の省略まで入れて約 240〜270 s。
- 固定費（ジョブの待ち・起動・checkout・setup-pnpm、約 89 s）は 3 ジョブの権限分離を保つ限り下限として残る。

### 3.6 OpenAlex のリストの先読み（#626）

**実測**（generate step のログ。OpenAlex の要求ごとの時刻はログに無いので、段の境目の行と終わりの `openalex budget:` 行から読んだ）:

| run（Prompt Tuning、再依頼 warm、鍵あり） | topic gate の準備 | BFS＋子孫 | cross-node | OpenAlex（run 全体） |
|---|---|---|---|---|
| 46916834597 | 75 s（S2 abstract fallback の 429 待ち 49 s を含む） | 8 s | **52 s**（S2 要求 0・arXiv 0、S2 引用 548 件すべてキャッシュ命中） | calls=160（search 1・list 88・singleton 71）、429=0 |
| 46920731609 | 58 s（同 40 s） | 34 s | **53 s**（S2 要求 12・arXiv 0） | calls=160（同じ内訳）、429=0 |

- 関係のキャッシュ（`references_*.json`・`citations_*.json`）は Actions で復元されないので、再依頼でも参照リストは毎回取り直す。singleton 71 件は「参照リストを取ったノード」の数（ノード 69＋低被引用で落ちた 2）と一致し、各ノードで 1 回ずつ（pool の seed 10 件、BFS、cross-node のどこかで）取っている。
- 46916834597 の cross-node は S2・arXiv の要求が 0 なので、52 s はほぼ OpenAlex の順番待ち。1 ノード = work 1 件（singleton、無料）＋参照先の一括取得（100 件ごとに list 1 件）。手元からの計測では singleton 約 0.23 s、25 件の一括取得 約 0.9 s（246 KB）で、同時 4 本でも 1 件あたりの時間は変わらなかった（singleton 8 件: 順に 2.31 s、同時 4 本で 0.58 s）。cross-node はおよそ 55〜60 ノード × 2 要求 ≈ 110〜120 要求、1 要求あたり約 0.45 s と読める。
- topic gate の準備のうち OpenAlex は seed 10 件 ×（参照 1〜3 要求＋被引用 1 要求）≈ 30 要求（推定 10〜20 s）。残りは S2 abstract fallback の 429 待ち（#604）。

**実装**（`openalexPrefetch.ts`、`bfs.ts`、`cli.ts`）:

- 先読みは OpenAlex gate（`openalexGate.ts`）の**下**の HTTP 層に置く: `fetchRelated → requestWithRetry → gate.wrap → prefetcher.fetchImpl → ネットワーク`。歩く側（cross-node のループ、pool のループ）は今までどおり 1 件ずつ順に `fetchRelated` を呼び、gate（予算の breaker、run の memo、calls/lists などの数、`X-RateLimit-*` の読み取り）も今までと同じ順で同じ答えを見る。変わるのは最後の 1 段だけで、先に取ってある答えがあればそれを返し、無ければ今までどおり送る。
- 先読みする URL は `fetchRelatedViaOpenalex` と同じ組み立て関数（`relatedFirstGet`・`parseReferencedWorks`・`worksByIdsGets`・`buildRequestUrl`）から作り、ヘッダーも gate の `authorize`（鍵付き）で同じ。参照の一括取得は、work の答えを歩く側に渡す**前**に、その本文から歩く側と同じ検査で URL を決めて登録する。
- 先読みしないもの: 関係のキャッシュで答えが出るリスト、gate の memo で答えが出る URL、すでに予約・取得済みの URL（双子の版で同じ一括取得になる場合）、breaker が止めている種類の要求。歩く側がまだ始まっていない予約に追いついたら、その要求は歩く側が自分で送る（`preempted`）。
- 答えは 1 回だけ渡して忘れる。5xx・429・壊れた本文・例外もそのまま 1 回目の試行として渡し、再試行はネットワークへ行く。だから同じ URL への試行の回数と順は今と同じ。
- 同時 4 本（OpenAlex の上限は 100 req/s。約 0.35 s/要求なら約 11 req/s）、歩く位置から 8 ジョブ先まで。段の終わり（例外でも）に閉じ、読まれなかった答えは捨てる。1 段ごとに `openalex prefetch [cross-node]: jobs=… requests=… used=… wasted=… preempted=… skipped=…` を 1 行出す。
- 予算: 先読みの要求も同じ鍵で同じ日次予算から払う（gate の `calls` は歩く側の要求を数えるので今と同じ値。実際のネットワーク要求はそれに `wasted` を足した数）。今と比べて要求が増えるのは、段の途中で breaker が開いた（日次予算切れ）か段が例外で止まったときに読まれなかった分だけで、`wasted` に出る。上限は同時 4 本＋8 ジョブ分（1 ジョブ最大 3 要求）。breaker が開いた後は新しい先読みを送らない。生成ジョブには run あたりの OpenAlex 呼び出し上限は無く（theme-feeds の 200 件の上限は別ジョブ）、予算は gate の breaker が守る。
- `PAPERPILOT_OPENALEX_PREFETCH=off` で止められる（すべての要求を使う時点で送る、今までの動き）。

**証明（`test/lineage/theme/openalexPrefetch626.test.ts`、vitest の偽の時計）**:

- 合成の OpenAlex（work 260 件、参照 0〜149 件で一括取得 2 回のリストを含む、同じ参照リストを持つ双子、存在しない参照先）に対し、cross-node と同じ形の `fetchRelated` の歩き（参照 48 ジョブ＋被引用 12 ジョブ。S2 id 1 件、同じノードの重複 1 件、関係キャッシュ命中 2 件を含む）を先読みあり・なしで回し、6 通りの失敗の型（無し／一時的: 503・429 Retry-After・タイムアウト／失敗: 毎回 500 で部分的な答え・壊れた JSON・配列の本文・410・ネットワーク例外・`referenced_works` 欠落／singleton の 404／日次予算の 429 で breaker が開く／`x-ratelimit-remaining: 0` で breaker が開く）× 3 通りの遅延で比べた。返るリストまたは例外、関係キャッシュの全ファイルのバイト、完全性台帳（attempted/failed）、gate の summary（calls・lists・singletons・429・blocked・cache_hits・breaker）、ログの全行がすべて一致。
- 要求の同一性: breaker が開かない型では、ネットワークが受けた要求の多重集合と URL ごとの試行回数が一致し、`wasted=0`。breaker が開く 2 型では、先読み無しの要求はすべて含まれ、増えた分はちょうど `wasted`（この fixture では 4）で上限以内。読まれない先読みを 1 件足すと要求の比較が落ちることも確かめた（負の対照）。歩きが途中で例外を投げても、先読みは上限以内で止まる。
- 先読みが答えを 2 回渡すように壊すと、このファイルの 8 テストが落ちることを確かめた。
- build 全体: 同じ合成の世界で `buildThemeLineage`（OpenAlex 主、seed 4、width 8、埋め込みの topic gate あり）を先読みあり・なしで回し、`lineage.json`（32 ノード・415 エッジ）とキャッシュ・ディレクトリの全ファイルがバイト一致、gate の summary とログ（一時ディレクトリの名前を除く）が一致、要求の多重集合が一致。偽の時計で、障害無しは 61.6 s → 17.3 s、一時的な障害ありは 144 s → 95 s。pool と cross-node の 2 段とも先読みが働き（pool 14 要求、cross-node 69 要求）、`wasted=0`。
- 実データでの再生は未実施（OpenAlex の応答はリポジトリに無い。§3.4 と同じ）。system test（`themeLineage`・`failureInjection`・`themeDescendantSearch`・`regenGuard`）は先読みが既定で有効な CLI でそのまま通る。

**見積もり**（再依頼 warm、Prompt Tuning 型）:

| 段 | 今 | 先読み後 | 根拠 |
|---|---|---|---|
| cross-node | 52〜53 s | 約 15〜18 s | 約 115 要求 × 0.45 s ÷ 4 本 ≈ 13 s ＋ 歩く側の処理（S2 引用はキャッシュ命中） |
| topic gate の準備 | 58〜75 s | 約 −10〜−15 s | OpenAlex の約 30 要求が S2 abstract fallback の 429 待ちの間に取れる。429 待ち自体（40〜49 s）は残る（#604） |
| 合計 | — | **約 −35〜−50 s** | 依頼→公開 約 388 s → 約 340〜350 s |

新しい分野（cold）は arXiv HTML の 15 s 間隔が律速（§3.4）なので、cross-node の OpenAlex が速くなっても終わりはほとんど早まらない。BFS の段は次に読むリストが前のリストの結果で決まるので先読みしない。次の再依頼で `openalex prefetch [...]` 行と cross-node の時間（見積もり 52 s → 約 15 s）を確かめる。

### 3.7 promote の準備を generate と重ねる案（#627）— 実装しない

**結論**: 別ジョブで準備する案（prewarm）は短縮が約 0 s、web build を先に作ってキャッシュに入れる案は「キャッシュが配備物に入らない」規則に反する。promote を generate と同時に起動する案（#627 の本文）は約 −16〜−19 s 縮むが、受け渡しの経路・権限・re-run の扱いが変わり、本番の run でしか確かめられないので、ここでは実装せず判断を D4 に残す。

**実測**（run 46932667500、Prompt Tuning の再依頼、data-only、promote 112 s。46920731609 もほぼ同じ形で 118 s）:

| 区間 | 時間 | データに依存するか |
|---|---|---|
| generate の終わり → promote の開始 | 3 s | — |
| Set up job（runner の割り当て） | 約 2 s | しない |
| checkout（`fetch-depth: 0`、fetch 5.2 s） | 7.8 s | しない |
| setup-pnpm: setup-node 0.6・corepack 0.2・**pnpm store のキャッシュ復元 7.4 s**（キャッシュは命中。288 MB の取得 3.3 s＋展開 2.1 s＋検索）・`pnpm install` 1.5 s | 9.8 s | しない |
| 候補の download | 1.3 s | する（generate の成果物） |
| known-good の検索 | 1.5 s | しない（Deployments だけ）。ただし公開の基点なので、なるべく遅く読む方がよい |
| 検証と push: worktree＋`install --offline`＋共有出力の作り直し 7 s、web build 33 s（copy-data 0.4・compile 9.6・Next の lint と型検査 8.6・page data 1.9・静的ページ 50 枚 6.0・finalize/traces 4.8・export 0.3）、データのテスト・no-skip・監査・bundle 検証・commit/push 約 39 s | 79 s | する（候補を入れた木で動く） |
| web build の upload | 5.7 s | する |

候補が来る前にできる仕事は、runner の割り当て・checkout・setup-pnpm・known-good の検索で合計約 21 s（＋ジョブ間 3 s）。検証の表（data-only 表）にはデータに依存しない段がもう無い（lint・typecheck は #603 で公開後に移った）。web build はデータに依存する: `prebuild` の copy-data が `data/published` を `public/` に写して配備物に入り、`app/page.tsx`・`app/[conf]/…`・`lib/data.ts` などが build 時にデータを読む。

**案ごとの評価**:

| 案 | 短縮（クリティカルパス） | 判定 |
|---|---|---|
| A. prewarm ジョブ（generate と並列に checkout＋setup-pnpm＋install して pnpm store のキャッシュを温める） | **約 0 s** | 採らない。store のキャッシュ（`node-cache-Linux-x64-pnpm-<lockfile の hash>`）は今でも命中しており、7.4 s は promote の runner 自身がキャッシュを取得・展開する時間。別の runner はディスクを渡せず、同じ key がすでにあるので prewarm はキャッシュを書くことすらできない。checkout も runner ごとに要る |
| B. prewarm が同じ base commit で web を build し、`.next/cache` をキャッシュに入れて promote の build を速くする | 最大約 −18 s（compile 9.6＋lint/型 8.6） | 採らない。actions/cache が配備物（promote の `apps/web/out` は fast-publish がそのまま配備する）を作る入力になる。PUB-40 は HTML/JS を「attested の木から作った」として照合しないので、別の木から作ったキャッシュが混ざると「配備物＝検証した木」が崩れる。公開後の `compare-rebuild` も `_next/` は比べない |
| C. data-only 表のうちデータに依存しない段を先に流す | 0 s | 該当する段が無い（上の表） |
| D. promote を generate と同時に起動し、checkout と setup-pnpm を済ませてから generate の成功を待つ（#627 の本文） | **約 −16〜−19 s**（消える: ジョブ間 3＋割り当て 2＋checkout 8＋setup 10 ≈ 23 s。増える: 状態の polling の待ち 平均約 2.5 s（5 s 間隔）、jobs API の反映の遅れ 1〜3 s、メタデータの artifact の取得 約 1 s） | **実装しない（D4）**。下の変更とリスクがあり、「明らかに安全」と言えない |

**D の実装に要る変更とリスク**（採るときの設計メモ）:

1. 受け渡しの経路: `needs.generate.outputs`（`as_of`・`base_sha`・`primary_path`・`candidate_name`）は `needs` でしか渡せない。generate が小さな artifact（`theme-candidate-meta-<run_id>-<attempt>`）に書き、promote が今と同じ正規表現で検査する。書き手は同じ generate（contents: read）だが、経路が変わる。
2. 待ち方: promote に `actions: read` を足し、`/actions/runs/{run_id}/attempts/{attempt}/jobs` で generate の `conclusion` を polling する。success 以外なら promote は**失敗**で終わる必要がある（success で終わると「失敗したジョブの再実行」で promote が再実行されず、作り直した候補が公開されない）。今の「skipped」が「failure」に変わるので、run の見え方と `post-publish-alert` の条件を見直す（Worker の `run-stage.ts` は ORDER の順に読むので generate が終わるまでは今と同じ「generate」）。
3. re-run の最難所: promote だけが落ちて「失敗したジョブの再実行」をしたとき、今は `needs` が前の attempt の generate の outputs を引き継ぐ。D では attempt N の promote が前の attempt の generate とその meta artifact を探す必要があり、どの attempt の候補を取るかを fail-closed に決める規則と試験が要る。
4. 権限の時間: contents: write の token を持つ runner が、generate の上限（quick 40 分・expand 60 分）の間ずっと待つ（今は約 2 分）。待つ間に動くのは checkout と frozen-lockfile の install だけだが、露出する時間は長くなる。promote の timeout も generate の上限＋20 分にする。
5. 枠: 依頼 1 件で runner を 2 つ持つ（public repo なので分数は無料、同時 20 ジョブの枠は使う。Worker は同時の依頼を受け付ける）。
6. 確かめ方: dispatch は本番公開になる（promote は `HEAD:develop` に push する）ので、scratch ブランチでは本物の経路を流せない。最初の本番 run を見張るしかない。

**計測中に見つけた、重ねるのではない短縮の候補**（別 issue にする。どれも約 10 s 未満）:

- data-only 表の web build の中の Next の lint と型検査（8.6 s）: data-only ではコードが known-good とバイト一致なので重複。ただし配備物を作る build の設定を変えることになるので要レビュー。
- pnpm store のキャッシュ 288 MB の復元（7.4 s）は promote・fast-publish・full-validation・record の各ジョブで払っている。クリティカルパス上は promote と fast-publish の 2 回。

**マージ後の実測**（run 46932667500、Prompt Tuning の再依頼、warm、data-only の高速経路、n=1。#626 は PR #630、#605 の G1' は PR #622 でマージ済み。比較は §3.5 の run 46920731609）:

| 区間 | 46920731609 | 46932667500 | 差 |
|---|---|---|---|
| 依頼 → Cloudflare の配備完了 | 388 s | **308 s**（17:16:52Z → 17:22:00Z） | −80 s |
| generate ジョブ | 208 s | 140 s | −68 s |
| うち生成 step | 147 s | 102 s | −45 s |
| うち cross-node | 53 s | 約 7 s | −46 s |
| promote ジョブ | 118 s | 112 s | −6 s |
| release / fast-publish ジョブ | 62 s | 62 s | 0 s |

- cross-node の先読みは `openalex prefetch [cross-node]: jobs=54 requests=112 used=112 wasted=0`（読まれなかった先読みなし）。見積もり（約 15〜18 s）より短い約 7 s だった。
- 生成 step には S2 abstract fallback の 429 が 30 回残っている（再試行 29 回、1 チャンクは再試行の後も失敗、`failed-chunks=1`。#604）。今回の run の S2 引用は全件キャッシュ命中（`requests=0 429=0`）。
- 5 分（300 s）まであと約 8 s。n=1 で、S2 の混み具合で生成 step は前後する（#604・#612）ので、判断には次の再依頼の実測も合わせる。

### 3.8 5 分を切るための残りの短縮（#642〜#645、2026-12-06）

**基準の run**: 47544092117（Prompt Tuning の再依頼、warm、data-only 高速経路、#626・#605・#606 のあと）。依頼（run 作成 16:47:57Z）→ Cloudflare の `Deployment complete!`（16:52:56.9）＝ **300 s**、fast-publish の終わりまで 316 s。generate 152 s（うち生成 step 89 s・付属ファイル 22 s）、ジョブ間 2 s、promote 88 s、ジョブ間 5 s、fast-publish 65 s（配備の完了まで 48 s）。

#### 3.8.1 生成 step の段（ログの行の時刻、CLI 起動からの秒）

| 段 | 47544092117 | 46932667500 | 中身 |
|---|---|---|---|
| publish guard と seed 決定 | +0〜+2.9 | +0〜+2.4 | OpenAlex の検索 1 件と singleton |
| topic gate の準備（pool） | **+2.9〜+60.9（58.0 s）** | **+2.4〜+82.8（80.4 s）** | OpenAlex は #626 で先読み済み（`openalex prefetch [topic-gate pool]: jobs=20 requests=31 used=31 wasted=0`）。残りは pool の 20 本のリストごとの S2 abstract fallback（`/paper/batch`）の列: 429 の行 20 / 26、sleep の合計 31 s / 約 47 s、1 チャンクは 4 回の再試行の後も失敗（`failed-chunks=1`）。pacer は 1.25 s 間隔（`gap_before_429_ms median=1251`） |
| BFS と子孫 | +60.9〜+76.4（15.5 s） | +82.8〜+93.4（10.6 s） | depth 2 の段のリスト（前の段の判定しだいで決まる）と、その S2 fallback 3〜4 要求（429 の sleep 約 8 s） |
| cross-node | +76.4〜+88.3（11.9 s） | +93.4〜+100.7（7.3 s） | `openalex prefetch [cross-node]: jobs=54 requests=112 used=112` |
| 仕上げ | 0.4 s | 0.5 s | |

**#4（OpenAlex の先読みを残りの段へ）の判断: 実装しない**。topic gate の準備の OpenAlex はすでに先読みされていて、律速は S2 の要求の列（#5 で扱う）。残る OpenAlex の順番待ちは seed 決定（約 2 s）と BFS の depth 2 の段（10〜15 s のうち S2 の待ちを除いた数秒）で、BFS の次のリストは前のリストの判定で決まるので、外れの無い先読みはできない（外れは予算を使う）。上限は数秒。

#### 3.8.2 実装した短縮（PR、いずれも未マージ）

| # | issue / PR | 変更 | 短縮の見積もり（根拠） | リスク | 最初の本番 run で見ること |
|---|---|---|---|---|---|
| 5 | #644 / PR #646 | topic gate の pool の S2 abstract fallback を、リストを先に全部読んでから 1 回（250 件ごと）の `/paper/batch` で先読みし、各リストの fallback は今までどおりの順・条件で、預かった答えをネットワークの代わりに受け取る（`S2AbstractPrefetch`）。同じ pacer（鍵ありで 1 要求/秒）を通る | topic gate の準備 58〜80 s → 約 10〜20 s: **約 −40〜−60 s**（20〜26 要求と 429 の sleep 31〜47 s が 1〜2 要求に） | 中（生成コード）。判定・memo・統計・`MAX_FAILED_CHUNKS` が同じことを 6 つの失敗の型と BFS 全体の一致で証明（`s2AbstractPrefetch644.test.ts`）。先読みが 429 で失敗した run は最大約 20 s 遅くなる | `s2 abstract prefetch: ids= chunks=1 failed=0 served≈20 unused=0`、`s2 abstract fallback (gate only)` の asked/filled が今までと同じ桁、`seeds: final` → `topic gate: method` の秒 |
| D3 | #642 / PR #648 | 付属ファイルを公開の後に theme-feeds（1 テーマの形）で作る。upgrade が続く quick の結果だけは generate の中で（upgrade の promote が CAS で止まるため） | 再依頼で **約 −8〜−22 s**（46920731609 で 8 s、47544092117 で 22 s）。upgrade の続く新しい分野は 0 | 低〜中。新しい分野は付属ファイルの公開まで（約 7 分）新着・コードの欄が出ない。theme-feeds の release（全検査の経路、約 7 分）が `paperpilot-pages-production` を持つので、その間の別の依頼の公開は後ろで待つ | on-demand の `side-files` が dispatch、theme-feeds の run がそのテーマのファイルと manifest だけ commit、live の `has_new_papers`。同時の依頼での待ち |
| 3a | #643 / PR #647 | generate の終わりの fetch cache と vectors の保存を、中身の sha256 が復元時と同じなら省く | warm で中身が同じなら **約 −5 s**（保存 2 s ＋ vectors の post 4 s、指紋 2 回で +0.3 s）。新しい分野は 0 | 低 | `... unchanged: not saved` の行。出なければ何が変わっているか（github_stars など） |
| 3b | #643 / PR #647 | fast-publish の読むだけの検査 5 つを 1 step で並行に | **約 −4 s**（計 6.2 s → 最長 約 2 s） | 低（1 つでも落ちれば配備しない） | `Reader checks in parallel` の秒と 5 つの ok |

合計（再依頼 warm）: 約 −57〜−91 s → 依頼から配備完了まで **約 210〜245 s**（基準 300 s）。S2 の 429 の揺れ（±30 s）があっても 5 分を下回る見込み。新しい分野（cold）は arXiv HTML の 15 s 間隔が律速のまま（§3.4）で、#644 の −40 s 前後と D3 の −20 s（upgrade の続かない場合）だけ効く。

#### 3.8.3 実装しない固定費の実測（#2・#6）

各ジョブの setup の内訳（2 run、`Cache Size` と `Done in` の行の時刻）:

| ジョブ | checkout | pnpm store の復元（275 MB、キャッシュ命中） | `pnpm install --frozen-lockfile` |
|---|---|---|---|
| generate | 7.3〜8.7 s | 5.5〜6.7 s | 1.4〜3.6 s |
| promote | 6.6〜7.5 s | 4.4〜7.6 s | 1.4〜2.1 s |
| fast-publish | 8.2〜9.2 s | 6.6〜8.0 s | 0.9〜1.6 s |

- **#2 promote と fast-publish で install を共有する: 実装しない**。2 つは別の runner なのでディスクは渡せない。共有の手段は artifact（node_modules 数百 MB の upload＋download で 1 回 10 s を超える）かキャッシュ（今すでに命中している store を各 runner が取る）しかない。小さくできるのは「役割ごとの小さい store」だけで、fast-publish に要るのは tsx の CLI（apps/pipeline、onnxruntime-node・transformers を含む）と wrangler（workerd）なので、外せるのは next・@next/swc・biome・playwright ほど（手元の展開後の大きさで約 4 割）。見積もりは 1 ジョブ約 −2〜−3 s で、5 s に届かない。キャッシュの中身は依存だけ（配備物は入らない）が、setup-pnpm に役割ごとの key と install の分岐が増える。
- **#6 generate の固定費を `pnpm install --filter @paperpilot/pipeline...` で減らす: 実装しない**。install 自体は 1.4〜3.6 s。setup-node の pnpm キャッシュは store 全体（275 MB）を key 1 つで復元するので、filter だけでは復元の時間は変わらない（install が 1 s ほど縮むだけ）。役割ごとの store にすれば生成に要らない next・swc・workerd・biome・playwright を外せるが、生成に要る onnxruntime-node（展開後 約 210 MB）・onnxruntime-web・transformers が大半を占めるので、見積もりは約 −2〜−4 s。checkout（7〜9 s）は `fetch-depth: 0` が depth 1 より速かった（§2.4）。partial clone（`filter: blob:none`）は未実測で、generate は `data/published` と `data/state` の blob を読むので効果は小さいと見る。測るなら scratch ブランチの使い捨て workflow で 3 回ずつ交互に。
- 3 ジョブの固定費（起動・checkout・setup）は合わせて約 60 s で、promote（contents: write）と配備（Cloudflare の秘密）の分離を保つ限り下限として残る（§3.5.4）。

#### 3.8.4 S2 abstract fallback を OpenAlex の先読みと重ねる案（#5 の分析）

- 求められた形（fallback の要求を OpenAlex の先読みと同時に出して待ちを重ねる）は、もう起きている: #626 の先読みで pool の OpenAlex 31 要求は fallback の 429 待ちの間に取れている（`used=31 wasted=0`）。それでも 58〜80 s かかるのは、S2 の要求そのものが 1 本の列（1.25 s 間隔、約半分が 429 → 1・2・4・8 s 待ち）だから。S2 の要求を並行にすることは鍵の 1 要求/秒の約束に反する。
- 縮める手は要求の数を減らすことだけ: pool の 20 本のリストは先に全部そろうので、足りない abstract をまとめて 1 回で取る（#644）。同じ答えを各リストの fallback に「ネットワークの代わりに」渡すので、どのリストの処理でも同じ状態・同じ統計になる（#626 と同じ答えを預かる形）。
- BFS の depth 2 の段の fallback（3〜4 要求）は、次のリストが前の判定で決まるので今回は対象外。段ごとにまとめる案は残る（上限 約 −5〜−8 s）。

### 3.9 新しい分野の初回の生成 508 s の時間割と、結果を変えない短縮（#667、2026-12-06）

**対象**: run 47628731415（サイトから依頼した新しい分野「Semantic Segmentation」、cold、depth 1、鍵あり）。依頼 08:36:07Z → generate 08:36:10〜08:44:38（**508 s**）→ promote 08:44:41〜08:46:13（92 s）→ fast-publish 08:46:17〜08:47:04（47 s）。公開まで約 **657 s（11 分）**、data-only の高速経路。サイトの「15〜25 分」の体感は古い目安の表示が一因（PR #666 で直す）。律速は cold の generate。時刻は `gh run view 47628731415 --json jobs` と generate のログの行の時刻（秒単位）。S2 の要求ごとの時刻はログに無いので、S2 の内訳は終わりの統計（`requests=101 429=65 retries=64`、1 件の give-up）からの推定（下の「推定」）。#668（PR #670）を入れた後の初回の run では `s2 time:`・`arxiv html time:`・`phase: … done` の行で実測に置き換える。

#### 3.9.1 時間割（生成 step の開始 08:36:32 からの秒）

| 段 | 区間 | 秒 | 中身 |
|---|---|---|---|
| job の準備 | 08:36:10〜08:36:32 | 22 | checkout 6・setup-pnpm 9・model/vectors/fetch cache の復元 3・指紋 3 |
| seed 決定 | +0〜+1 | 1 | OpenAlex 検索 1 件、seed 5 本。arXiv の seed ページの先読み 4 件を予約（#605） |
| topic gate の準備 | +1〜+7 | 6 | OpenAlex の pool 15 要求（#626 で先読み）、S2 abstract の先読み 1 チャンク（429 1 回・1 s、#644）、埋め込み（pool 176） |
| BFS 祖先の段（seed が引用元） | +7〜約 +60 | 約 53 | seed 5 本の S2 参考文献リスト（429 あり）、seed のページ 2 件を使用（先読み 4 件のうち 2 件は使われず） |
| BFS 子孫の段（seed を引用する 20 本） | 約 +60〜+212 | 約 152 | 子 20 本の S2 参考文献リスト。**2105.00097 の参考文献リストが 429 を 12 回受けて give-up（backoff 1+2+4+8×9 = 79 s ＋送信 12 回）**。arXiv の需要は 3 件（37:33・37:48・40:04）。**08:37:48 → 08:40:04 の 136 s は arXiv の要求が 1 件も無い**（歩く側が S2 の待ちで止まっている） |
| cross-node | +212〜+443 | 231 | OpenAlex の参照 68 要求（#626 の先読み、`wasted=0`）、残りのノードの S2 参考文献リスト、arXiv の需要 12 件（ログの `arxiv html: GET … (demand)` の行で 08:40:19〜08:43:55。子孫の段の最後の需要 08:40:04（2105.00097、`descendants pass added` の行 08:40:04.86 より前）から 15 s 間隔なら 12 × 15 = 180 s）。15 s を超える隙間 3 か所（08:40:19→08:40:51、08:41:51→08:42:28、08:42:28→08:42:55）で計 51 s |
| 仕上げ | +443〜+450 | 7 | DBLP 0 件、GitHub の検索 12 件（403、約 4 s）、S2 引用数 34 件、classify 28、書き出し（34 ノード・138 辺） |
| 付属ファイル | 08:44:03〜08:44:30 | 27 | 新着 3 ページ・HF 30 件（D3 の PR #648 で公開の後へ移せる） |
| 候補の upload・cache の保存・後片付け | 08:44:30〜08:44:38 | 8 | |
| **generate job** | | **508** | うち生成 step 450 |

arXiv HTML の要求は 19 件（需要 15・先読み 4、うち使われた先読み 2 → `fetches=17/40`）で、最初が +1、最後が +443。19 件を 15 s 間隔で詰めれば 18 × 15 = 270 s なので、**+1〜+443 の 442 s のうち 172 s は「次に読むページがまだ決まっていない」ために arXiv の列が空いていた時間**（子孫の段 121 s、cross-node 51 s）。この空きはすべて歩く側の S2 待ち（429 の backoff）と重なる。

#### 3.9.2 生成 step 450 s の内訳（推定を含む）

| 種類 | 秒（この run） | 根拠 |
|---|---|---|
| (a) arXiv の 15 s 間隔（必須） | 約 240〜270 | 必要なページ 17 件 → 16 × 15 = 240 s が下限。先読みの外れ 2 件が seed の段で 0〜30 s の枠を使った |
| (b) S2 の 429 の backoff の sleep | 約 140〜170 | give-up 1 件で 79 s（確定）。残り 53 回の 429 は 1 要求あたり 1〜2 回（`gap_before_429_ms median=2096` から、多くは 1 s か 2 s の backoff の後）で約 60〜90 s |
| (b') S2 の pacer（1.25 s）と HTTP | 約 60〜80 | 101 送信 × 約 0.6〜0.8 s |
| (c) OpenAlex | 約 5〜15 | topic gate の準備と seed。cross-node の 68 要求は先読みで arXiv の待ちの裏に隠れた |
| (d) 計算（埋め込み・判定・書き出し） | 約 5〜10 | |

(a)〜(d) の合計は 450 s を超える: **S2 の待ちと arXiv の待ちは一部だけ重なる**。重なるのは seed のページの先読み（#605）と、arXiv の需要が 15 s の pacer を待つ間に前の S2 の仕事が終わっていた所だけ。

#### 3.9.3 重なるか直列か（コードで確認）

- **直列**。BFS と cross-node はペアごとに `classifyPair` → `deriveS2Relation` → `S2CitationSource.lookup`（引用元の参考文献リスト。429 なら 1→2→4→8 s の backoff、最大 12 回）を `await` し、S2 に使える引用文が無いペアだけ続けて `ArxivHtmlContextSource.contexts`（15 s の pacer）を `await` する（`bfs.ts`・`s2Relations.ts`）。どちらかが待つ間、もう一方は何もしない。
- 08:37:48 → 08:40:04 の 136 s は、子孫の段で歩く側が 2105.00097 の参考文献リストの 12 回の 429（79 s の sleep）と他の子のリストを待っていた時間。最後に give-up した直後（同じ秒）に、R2-68（S2 に届かなかったペアは arXiv HTML も見る）でそのページを取っている。
- S2 の要求の重なり: theme の build の S2 の要求（参考文献リスト・`externalIds`・abstract の fallback と先読み（`paceWithGap()`）・引用数（`pace()`）・S2 expansion）はすべて `S2CitationSource` の 1 つの pacer を通る。`gap_before_429_ms_min=1249`（間隔 1250 ms の丸め）なので、送信が 1.25 s より詰まったことは無い。08:36〜08:44 に鍵を使う別の workflow も動いていない（同じ時間の run は tests・e2e・lighthouse・prod-e2e で、S2 の鍵を使わない）。**65/101 の 429 は S2 側の負荷制限**で、#570 の probe（1.25/2.5/5 s で 65/40/55 %）と同じく、間隔を広げても減る見込みは無い。

#### 3.9.4 短縮案（この run での見積もり、順位順）

| 順 | 案 | 短縮（この run） | 結果 | リスク | 扱い |
|---|---|---|---|---|---|
| 1 | **S2 参考文献リストの先読み**（#669、PR #676）: これから引く引用元（seed、各 seed の子、cross-node のノード）のリストを、歩く側が arXiv の 15 s を待つ間と自分の backoff の sleep の間だけ、同じ 1 本の S2 の列で先に取って預かる。歩く側がそのリストを引く時点で、統計・429 の記録・breaker・警告・memo・キャッシュの書き込みを今と同じ順に適用する | 約 −40〜−60 s（cross-node の隙間 51 s の大半と、子孫の段の他の子のリスト。give-up の 79 s は歩く側がそのリストを待つので残る） | 同じ（バイト一致を証明） | 中（生成コード）。外れた先読みは S2 の要求が増えるだけで数える（`wasted_requests`・`read_ahead_429`） | 実装（PR #676、レビューの修正済み・未マージ） |
| 2 | **D3: 付属ファイルを公開の後に**（#642） | −27 s（この分野は depth 1 で 34 ノード・138 辺なので upgrade が続かない） | 同じ（付属ファイルは数分後に公開） | 低〜中 | PR #648 は閉じた（全検査の経路で本番の公開の列を約 7 分占有するため）。作り直すなら「theme-on-demand の中でデータ専用の速い経路で公開する案」 |
| 3 | **先読みしたリストから、要るはずの arXiv ページを先に取る**（1 の上に足す）: cross-node の引用元のうち、S2 のリストで「グラフ内の古いノードを引用しているのに使える引用文が無い」ものは、cross-node で arXiv のページを読む。この run の cross-node の 12 ページのうち約 8 ページは祖先の段で入った参考文献のノード（RefineNet・CRF as RNN・DPT など 2015〜2021 年）で、子孫の段が始まる時点で候補が分かる。#605 の先読み（答えを預かるだけ、予算・memo は需要の時点）に流せば、子孫の段の空き 121 s に入る | 約 −60〜−100 s（1 との合計で約 −100〜−150 s） | 同じ（#605 の証明の範囲） | 中。予測が外れたページは arXiv への要求が 1 件増え、需要を最大 15 s 遅らせうる | 1 の実測の後に実装（判断は不要） |
| 4 | **keyed の 429 の再試行に時間の上限**（例: 1 要求 30 s または 6 回）。超えたらそのペアは `fetch-failed` で R2-68 の arXiv HTML へ | 約 −45〜−50 s（give-up の 79 s → 約 31 s） | **変わりうる**: 7〜12 回目で通っていたリストが失敗になり、そのペアの判定が S2 の引用文から arXiv HTML／引用だけに落ちる | 品質 | **要判断** |
| 5 | G1: 初回（quick）の arXiv 取得枠を小さく（§3.2） | 17 件 → 8 件で約 −135 s | 初回の強い関係が減りうる（この run は `strong edges from html=0`） | 品質 | **要判断**（既出） |
| 6 | S2 に引用文があるペアの arXiv HTML を省く（案 iv） | 0 s | — | — | 今すでにそう: arXiv HTML を読むのは S2 に使える引用文が無いペアだけで、S2 の強い関係は先に返る（`s2Relations.ts` の R2-28）。残る 17 ページを省くのは 5 と同じ判断 |
| 7 | S2 の間隔を 2〜3 s に広げる・呼び出し元を 1 本にそろえる（案 iii） | 0 s（悪化しうる） | — | — | 採らない: すでに 1 本の pacer で重なりは無く、429 は間隔によらない（§3.9.3） |
| 8 | seed のページの先読みの外れ（2/4 件） | 0〜−30 s | 同じ | 低 | 採らない: どの seed に S2 の引用文が無いかは S2 のリストを読むまで分からない（1 で seed のリストも先に取るので、外れの影響は小さくなる） |

**見積もりの合計**: 判断の要らない 1＋3 で generate 508 s → 約 360〜410 s、依頼から公開まで 657 s → 約 510〜560 s（8.5〜9.5 分）。D3 を作り直せばさらに約 −27 s。**cold の新しい分野で 5 分を切るには、4（429 の上限）か 5（G1）のどちらか（品質に触れる判断）がまだ要る**。arXiv の 15 s 間隔そのもの（この分野で 240 s）は robots.txt の Crawl-delay なので縮めない。

#### 3.9.5 1 の実装（PR #676、#669）と証明

- `S2Lane`（`s2Lane.ts`）: S2 の送信（pacer の待ち・要求・本文の読み込み）は 1 本の lane を持って行う。歩く側の要求が先読みより先。429/5xx の backoff の sleep は lane の外。外から pacer を使う呼び出し（abstract の fallback・引用数）も lane の上で間隔を計る。
- 先読みは歩く側が「しばらく S2 に送らない」と分かっている窓の中だけで送る: arXiv の需要が pacer を待つ時間（`onDemandWait`、`ArxivPacer.nextSlotInMs()`）と、歩く側の backoff の sleep。窓の終わりの 2 s 前（`S2_READ_AHEAD_MARGIN_MS`）までに送れる時だけ送るので、たいていは歩く側の次の要求の pacer の枠を後ろへずらさない。ただし保証ではない: 窓は見積もりなので、S2 の先読みへの応答が 2 s より遅い時や歩く側が窓より早く S2 に戻った時は、歩く側の次の要求が先読みの 1 送信分（応答と 1.25 s の間隔）待つ（lane は同時 1 本）。arXiv の窓は、そのページの seed の先読みがまだ始まっていない（予約だけ、または無い）時だけ知らせる（レビューの修正）: 先読みがもう取りに行っていれば歩く側は pacer ではなくその応答を待つので、`nextSlotInMs()` は窓を最大で 15 s 近く大きく見積もり、先読みが歩く側の動いている間に送って最大 1.25 s 遅らせうるため。歩く側がまだ走っている先読みを必要としたら、その先読みは窓を待たずに進む。
- 同じ結果である理由: 先読みは `fetchCiting` を同じ URL・同じ順で行い、共有の状態（`requests`・`429`・`retries`・`citingFetched`/`NotInS2`/`Failed`・`forbidden`・429 の記録・breaker の連続 give-up と開閉・警告）への変更を記録だけしておき、歩く側がその引用元を最初に引いた時点で同じ順に適用する。memo・キャッシュの `fetched_at`・`n` もその時点で書く。歩く側の記録と ids・題名が違う（`lookupIdsOf` と題名の署名が違う）か、breaker が開いている／probe 待ちなら、預かった答えは捨てて歩く側が自分で送る（breaker の判断は今と同じ）。先読みは S2 が失敗している間（連続 give-up が 0 でない・自分の give-up が未消費・breaker が開いている）は始めない。使われなかった先読みは数えるだけでキャッシュに書かない（`s2 read-ahead: queued= used= wasted= preempted= aborted= dropped= requests= wasted_requests= read_ahead_429=`）。
- 数え方（レビューの修正）: 使われなかった先読み — 歩く側が捨てた答え・close の時に未使用の答え・breaker が開いたか close で再試行の途中で止めた先読み（`aborted`）— の送信はすべて `wasted_requests` に、その 429 は `read_ahead_429` に入る（`s2 429 telemetry:` 行の末尾にも出す。`count` は歩く側の 429 のまま）。これで「ネットワークの要求の多重集合 = 先読み無しの分＋`wasted_requests`」「S2 が返した 429 = `429`＋`read_ahead_429`」が中断の場合も成り立つ。先読みの pacer の待ち・HTTP・backoff の時間は #668 の `s2 time:` の他の欄に入れず `read_ahead_s` に出す（歩く側の時間と重なるので足さない）。
- 中断（レビューの修正）: 先読みの backoff の sleep は注入の `sleep` ではなく自前のタイマー（`unref` 済み）で、close と breaker が開いた時にその場で消して止める。close の後に sleep 中の先読みがプロセスを生かし続けることは無い。pacer の待ちの後にも中断を確かめ、止めるなら送らない。
- 採らなかった案（レビューの検討）: 先読みの give-up の答えを捨てて（`wasted` に数え）歩く側に自分で再試行させると、breaker の連続 give-up を歩く側の要求だけで動かせて作りは単純になり、出力も同じ（同一性のテストは通った）。しかし偽の時計で先読み無しより遅くなった（同じ 3 通りの遅延で、全部を先読み: 251/252/269 s → 使う 169/185/170 s、捨てる 261 s（1 通り目。バッファ 1 では 290 s）。後ろから先・S2 が遅い: 309/288/328 → 247/234/251、捨てる 355/342/355。breaker が早く開く: 396/394/419 → 309/306/417、捨てる 401/400/516）。歩く側が同じ 12 回の 429 を自分で待ち直し、その間の窓に先読みが入るため。give-up 1 件ごとに 12 要求の無駄も増える。よって give-up の答えも記録した順に適用する今の形のまま。
- 先読みする引用元: 祖先の段の seed（BFS の開始時）、depth 2 以上で次の段の引用元になる親、各 seed の子（その seed の子を選んだ時点）、cross-node の候補（子孫の段の開始時は優先度を下げて、cross-node の開始時にその順で全ノード）。新しいキャッシュがある引用元は先読みしない（歩く側が要求を出さないかもしれないので）。
- `PAPERPILOT_S2_READAHEAD=off` で止められる（CLI は既定で有効、ライブラリとテストは既定で無効）。
- 証明（`test/lineage/theme/s2ReadAhead669.test.ts`、vitest の偽の時計）: 13 本の引用元（成功・DOI の 404 から arXiv へ・題名一致・S2 に無い・429 2 回／3 回（Retry-After 付き）・503・2 ページ・12 回の 429 の give-up・壊れた本文・403）と、give-up 3 回で breaker が開く世界 2 通り（途中と、先読みが後ろのリストを預かった後）に対し、先読み無しと 8 通りの先読み（歩く順・バッファ 1／2・後の段の優先度から今の段へ・後ろから先に・使われない 2 本と ids の違う記録・S2 が遅い（5 s）場合）× 遅延 3 通りで、歩く側が受け取る結果・`s2_references.json` のバイト・全統計・429 の件数と Retry-After・breaker（trips・refused）・警告がすべて一致し、ネットワークの要求の多重集合は先読み無しの分＋`wasted_requests` ちょうど。S2 の送信の間隔はどの場合も 1.25 s 以上で同時は 1 本。build 全体（seed 3・親 3・子 3、429 の列 0〜4 回、arXiv は 404）で `lineage.json`・S2 と arXiv のキャッシュ・`s2 citations summary`・429 の件数・警告（レビューで追加）がバイト一致し、偽の時計で 137→128 s・135→127 s・145→132 s。そこでも S2 が受けた送信 = `requests`＋`wasted_requests`、429 = `429`＋`read_ahead_429` を確かめる。レビューで足したテスト: 再試行の途中で close した先読み（5 送信 → `aborted=1`・`wasted_requests=5`・`read_ahead_429=5`、歩く側の `requests=0`、close の直後にタイマーが 0 本）、backoff のタイマーが `unref` され close で消えること（本物のタイマー）、歩く側の連続 give-up が 0 でない間は始めないこと、自分の give-up が未消費の間は始めないこと、seed の先読みが始まっているページでは `onDemandWait` を呼ばないこと。負の対照: 記録した変更をその場で適用する・署名の確認を外す・breaker の確認を外す・lane を外す・窓の確認を外す、に加え、2 つの守り・`onDemandWait` の条件・中断の数え方・`read_ahead_429` の数え方・close で sleep を止めること・`unref`・自前のタイマーの 8 つの改変でもテストが落ちることを確かめた。
- 本番で見ること: 次の新しい分野の run の `s2 read-ahead:` 行（`used` が大きく `wasted_requests`・`read_ahead_429` が小さい）、`s2 time:` の `read_ahead_s`、`phase: descendants done` → `phase: cross-node done` の秒（この run は 231 s）、`arxiv html time:` の `demand_blocked_s`、`s2 citations summary` の `requests`（今と同じ桁）。

#### 3.9.6 判断が要ること

| ID | 内容 | 推奨 |
|---|---|---|
| D5 | keyed の 429 の再試行に時間の上限を置くか（案 4）。置くと 1 件の give-up で約 50 s 縮むが、7〜12 回目で通るリストは失敗扱いになり、そのペアの判定が S2 の引用文から落ちる | 1・3 の実測の後に、`s2 time:` の `backoff_429_s` と give-up の件数を 3〜5 run 見てから決める |
| D6 | 初回の arXiv 取得枠（G1、§3.2）を小さくするか | **オーナー承認 2026-12-09 = ★、実装済み #702（§3.10.7）。** §3.10 でオフライン実測済み。★ 公開 lineage が無い slug（新しい分野）の初回だけ 10 ページ（arXiv lane ≤ 150 s）。公開済み・監査済みは対象外（40 のまま）。8 ページ（§3.2 の当初案）でも典型分野の損失は同じ。落ちた辺は D6a=(b)（承認・実装済み #702）で公開後に枠 40 の裏 rebuild が埋める（§3.10.6・§3.10.7） |

### 3.10 G1 の質の測定（#605、D6、2026-12-09）

ネットワークを使わず、キャッシュ（`data/state/lineage-cache/arxiv_html_contexts.json`・`s2_references.json`）と公開中 15 テーマの `lineage.json`・強い辺の正解集（`strong-edge-gold-v1.json`）だけで、初回 quick の arXiv HTML 取得枠（G1）を小さくした時の質の損失を測った。**この節（PR #698）は測定と文書だけで、コードの挙動は変えない**。実装は D6・D6a のオーナー承認（2026-12-09、D6=★・D6a=b）を受けて #702 で入れた（§3.10.7）。

#### 3.10.1 どの辺が arXiv HTML に依存するか

arXiv HTML は「S2 が使える引用文を持たないペア」にだけ強い辺を**足す**（`s2Relations.ts::deriveS2Relation`。強い S2 辺・title_version は HTML を読まない）。公開辺のうち `provenance.evidence.source = arxiv_html`（根拠文に `arXiv:<id>`）がそれにあたる。15 テーマで **25 本**（extends 16・contrasts 9）。うち 17 本が `citation.function` を持つ: NeRF 15 本（builds_on 12・contrasts 3）・prompt-tuning 1 本（contrasts）・state-space-models 1 本（contrasts）。NeRF が 15 本（60%）を占め、他の 14 テーマは合計 10 本（多くは 1 本）。

#### 3.10.2 冷えた初回の需要と取得順（オフライン再生）

- **需要ページ**: 公開辺のうち「強くない ∧ S2 に使える引用文が無い」ペアの引用元（dst）の arXiv id（`arxivIdOf` をオフライン再現: ノードの arxiv_id → S2 の `ARXIV:` id → キャッシュの `ax`）。S2 キャッシュが無い引用元は、公開辺の引用文・`citation.basis`・conf 0.6 の `context_no_cue` を代理に「使える文あり」を判定（キャッシュありのテーマで 464/474 = 98% 一致）。HTML 強い辺自身のページも需要に加える。公開グラフは topic gate 後なので、落ちたペアの需要は見えず**需要は下限**。
- **取得順**: 本来の BFS（seed から FIFO、祖先の段で自分のページ・子孫の段で子のページを引用数順に要求）を公開グラフで近似したものを主軸に、キャッシュの `fetched_at` 順・公開辺の（src,dst）順でも感度を見た。冷えた初回はキャッシュも #527 の予約も無い（前回の公開 lineage が無い）ので、需要順の先頭から枠ぶんだけ取得し、残りのペアは S2 のみの結果に落ちる。
- **枠**: 0 / 5 / 8 / 10 / 17 / 40 ページ。1 ページ = 15 s（robots.txt の Crawl-delay、短縮しない）。落ちた強い辺は baseline_only（S2 が参照リストで確認）か citation_heuristic に下がり、**ノードは消えない**（R2-45 の低影響葉・辺なし pruning を再適用しても枠による追加削除は 0）。

#### 3.10.3 結果（15 テーマ合計、BFS 順）

| 枠 | 取得ページ計 | 失う強い辺 | 残る強い辺 | 失う citation.function（NeRF＋他） | 影響ノード（辺が下がる） | arXiv lane 短縮計（vs 40） | 40 比の追加損失 | 非 NeRF 14 テーマの損失 |
|---|---|---|---|---|---|---|---|---|
| 0 | 0 | 25 | 0 | 17（15＋prompt 1・SSM 1） | 35 | 5205 s | 19 | 10 |
| 5 | 73 | 20 | 5 | 15（14＋SSM 1） | 27 | 4110 s | 14 | 6 |
| 8 | 112 | 17 | 8 | 14（13＋SSM 1） | 22 | 3525 s | 11 | 4 |
| **10** | **136** | **16** | **9** | **13（12＋SSM 1）** | **21** | **3165 s** | **10** | **4** |
| 17 | 215 | 14 | 11 | 12（11＋SSM 1） | 18 | 1980 s | 8 | 3 |
| 40（今） | 347 | 6 | 19 | 6（6＋0） | 7 | 0 | 0 | 0 |

枠 10 で失う 16 本の内訳: NeRF 12 本（うち 6 本は枠 40 の冷えた初回でも失う分、6 本が枠 10 で増える分）＋他の 4 テーマ（CoT・LoRA・RAG・SSM）各 1 本。40 比の追加損失 10 本 = NeRF 6＋他 4。

テーマ別の arXiv lane の最大秒（= min(需要, 枠) × 15）: 8 → 120 s、10 → 150 s、17 → 255 s、40 → 600 s。需要の中央値は約 23 ページ、範囲 4〜64。**40 でも冷えた初回は NeRF の 6 本を失う**（需要 64 > 40。公開中の NeRF 15 本は 11 月の複数 run で温めて取ったもの）。取得順の感度（失う強い辺の合計）: BFS 0/5/8/10/17/40 = 25/20/17/16/14/6、`fetched_at` 順 = 25/19/16/14/11/5、辺順 = 25/17/16/16/11/4。順によるぶれは ±3 本程度で、枠の優劣は変わらない。

テーマ別（失う強い辺 @0/5/8/10/17/40）:

| テーマ | 監査 | ノード | 辺 | HTML 強い辺 | 需要ページ | 損失 @0/5/8/10/17/40 |
|---|---|---|---|---|---|---|
| chain-of-thought-prompting | — | 43 | 227 | 1 | 20 | 1/1/1/1/1/0 |
| contrastive-learning | — | 53 | 250 | 0 | 30 | 0/0/0/0/0/0 |
| diffusion-models | — | 60 | 452 | 0 | 32 | 0/0/0/0/0/0 |
| flash-attention | 済 | 14 | 46 | 0 | 4 | 0/0/0/0/0/0 |
| graph-neural-network | 済 | 34 | 141 | 0 | 15 | 0/0/0/0/0/0 |
| low-rank-adaptation | — | 65 | 242 | 1 | 23 | 1/1/1/1/0/0 |
| mixture-of-experts | 済 | 21 | 65 | 1 | 4 | 1/0/0/0/0/0 |
| neural-radiance-fields | — | 67 | 600 | 15 | 64 | 15/14/13/12/11/6 |
| prompt-tuning | — | 68 | 482 | 1 | 43 | 1/0/0/0/0/0 |
| reinforcement-learning-from-human-feedback | — | 65 | 349 | 1 | 23 | 1/1/0/0/0/0 |
| retrieval-augmented-generation | — | 83 | 269 | 1 | 40 | 1/1/1/1/1/0 |
| semantic-segmentation | — | 36 | 215 | 0 | 23 | 0/0/0/0/0/0 |
| speculative-decoding | — | 41 | 227 | 0 | 14 | 0/0/0/0/0/0 |
| state-space-models | — | 73 | 444 | 1 | 31 | 1/1/1/1/1/0 |
| vision-transformer | 済 | 20 | 48 | 3 | 8 | 3/1/0/0/0/0 |

#### 3.10.4 監査済み 4 テーマは対象外（regen は 40 のまま）

監査済みは flash-attention・graph-neural-network・mixture-of-experts・vision-transformer の 4 テーマ。監査は成果物の `input_sha256` に縛られるので、**regen で強い辺が 1 本でも変わればバイトが変わり、監査が落ちて BLOCKED、publish guard が拒否する**（`allow_reaudit=true` が無い限り）。

- 冷えた初回の想定でも、枠 10 なら 4 テーマとも HTML 強い辺の損失は 0（MoE のページは需要順 1 位、ViT は 0/3/5 位、FA・GNN は 0 本）。
- 実際の regen は温かく（キャッシュヒット）、#527 の予約（前回強い辺を支えたページを枠の半分まで確保）が働く。予約ありの再生でも枠 5 以上で 4 テーマとも損失 0（ViT の 3 ページは予約で守られる）。
- それでも **G1 は「その slug の公開 lineage が無い」（= 本当に新しい分野）ときだけに適用し、監査済みを含む公開済みテーマの再ビルドは 40 のまま（対象外）** を勧める。条件を quick ステップに結び付けてはいけない: quick ステップ（`--auto-expand --defer-sparse-expansion --match-published`）は公開済みテーマ（監査済みを含む）の再依頼も扱うので、quick を条件にすると監査済みの再ビルドにも枠 10 がかかる。理由: (1) 公開済み・監査済みは初回ビルドでは無いので G1 の対象外にするのが自然、(2) 枠が小さいと予約の上限（枠の半分）を超えて ViT の 3 ページが入らずバイトが変わりうる（枠 5 未満）、(3) regen は温かく枠が律速にならないので短縮の旨味が無く、リスクだけが残る。

#### 3.10.5 強い辺の正解集（strong-edge-gold-v1.json、118 本）

正解集はテーマ 15・会議 7 の lineage と synthetic-588 にまたがる。118 本中 112 本が公開辺と（テーマ・引用元/被引用の題名で）一致。不一致 6 本 = synthetic-588 の 3 本（非公開）＋ gold 作成（2026-11-01）後の再生で辺が変わった 3 本（prompt-tuning・state-space-models・NeRF）。一致した 112 本のラベルは correct 81・wrong 14・rule_based 9・unclear 8 で、**正解（correct）は 81 本**（wrong・rule_based・unclear の 31 本は「検証済み正しい強い辺」に数えない）。正解 81 本のうち **12 本（14.8%）が arXiv HTML 由来**、69 本が S2 由来。HTML 由来の正解 12 本は neurips-2025（会議 lineage）1・NeRF 4・ViT 2・CoT・LoRA・MoE・prompt-tuning・RAG 各 1。会議 lineage（`editionLineageCli`）は G1（テーマの quick）の対象ではないので、**G1 に効くテーマだけで数えると正解 47 本中 11 本（23.4%）が arXiv HTML 由来**（会議は 34 本中 1 本）。つまり arXiv HTML は検証済み正しい強い辺の少数の根拠源（全体で約 15%、テーマだけで約 23%）で、残り（S2）は arXiv 枠の影響を受けない。

#### 3.10.6 推奨（★）と判断

**★ arXiv HTML 取得枠は、その slug の公開 lineage が無い（本当に新しい分野の）初回だけ 10 ページ（`PAPERPILOT_ARXIV_HTML_MAX_FETCHES=10`）。quick ステップでも公開済みテーマの再依頼（`--match-published`、監査済みを含む）・regen は 40 のまま。**

- **時間**: arXiv lane ≤ 150 s（2.5 分）で 5 分目標の半分。残り 150 s を S2・生成・公開に回せる。17 ページ（255 s）では残りが 45 s しか無く 5 分に届かない（§3.9.4 の「G1 なしでは 5 分に届かない」と一致）。40 比で 1 run あたり最大 450 s（7.5 分）短縮、15 テーマ合計 3165 s。
- **質**: 冷えた初回の強い辺は 25 本中 9 本残る（16 本失う）。16 本 = NeRF 12 本（需要 64 の外れ値。うち 6 本は 40 でも失い、6 本が枠 10 で増える）＋他 4 本。**典型分野（非 NeRF 14 テーマ）の損失は 4 本だけ**（CoT・LoRA・RAG・SSM の contrasts 各 1 本、0.29 本/テーマ）。落ちた辺は baseline_only / citation_heuristic に下がるだけでノードは消えず、影響ノード 21・失う citation.function 13（NeRF 12・SSM 1）。
- **初回の強い辺は取得順で遅れがち**: 単一 HTML 辺の 7 テーマ中、ページが需要順 10 位以内なのは prompt（0）・MoE（1）・RLHF（5）の 3 つで、LoRA（13）・CoT（19）・SSM（25）・RAG（29）は枠 10 で落ちる。これは #527 の予約が初回（前回 lineage 無し）には効かないため（予約が守るのは前回の強い辺を支えたページだけ）。**G1 は「初回の強い辺の完全性」と「速度」のトレードオフで、落ちた辺は多くの新しい分野で手動の regen まで戻らない**。upgrade run は自動では回復しない: `theme-on-demand.yml` が upgrade を出すのは quick の結果が depth 1 かつ（ノード < 30 または 辺 < 5）のときだけで、公開中 15 テーマのうち 12 テーマはノード 30 以上（この条件に当たらない）。`regen-themes.yml` は `workflow_dispatch` だけで定期実行は無い。
- **8 ページ（§3.2 の当初案 17→8）でも典型分野の損失は同じ 4 本**で、NeRF が 1 本多く落ち、30 s/run 多く縮む。オーナーが §3.2 に合わせるなら 8 でもよい。10 と 8 の質の差は実質 NeRF の 1 本だけ。
- **公開基準は下げない**: 強い辺が減っても分野は未監査で公開され（0 強い関係の on-page 注記はオーナー判断 2026-10-23）、D3 の S2 障害ゲート・topic gate・confidence は不変。落ちた辺は、D6a=(b)（オーナー承認 2026-12-09・実装済み #702）で公開後の枠 40 の裏 rebuild が埋める（§3.10.7）。裏 rebuild が無い場合（打ち切られていない・expand run）は手動の regen まで baseline_only / citation_heuristic のまま。

判断（D6）: **オーナー承認 2026-12-09 = ★（実装済み #702）。** 1＋3（#669・#668、マージ済み）でも cold が 5 分に届かないことを §3.9 で確かめた後、この測定を持って G1 を採る（枠 10、公開済み・監査済みは対象外）。実装は「その slug の公開 lineage が無い」ときだけ `maxFetches` を min(10, 変数) にし（#702 レビュー: 変数を 10 未満に下げると新規の枠も下がる）、公開済みテーマの再依頼（`--match-published`）・regen・監査済みは 40 を保つ（§3.10.7）。

判断（D6a、オーナー）: **オーナー承認 2026-12-09 = (b) 裏で埋める（実装済み #702）。** 枠 10 で落ちた強い辺をどう扱うか。

| 案 | 内容 | 費用 |
|---|---|---|
| (a) 受け入れる | 落ちた辺は手動の regen（`regen-themes.yml`）まで baseline_only / citation_heuristic のまま。典型分野で 1 テーマ 0〜1 本 | 追加なし |
| (b) 裏で埋める | quick の arXiv 取得が枠で打ち切られた（需要 > 10）ときだけ、公開後に枠 40 の upgrade / regen を裏で dispatch する（現行の upgrade 条件とは別に）。2 回目は温かく、quick で取れたページはキャッシュに当たる | 打ち切られた新しい分野ごとに 1 run（arXiv lane 最大 600 s＋生成）。publish guard は不変 |

推奨は決めない（オーナー判断）。(b) を採るなら G1 の実装 PR で同時に入れる。→ **オーナーは (b) を承認（2026-12-09）。G1 の実装 PR #702 で同時に入れた（§3.10.7）。**

#### 3.10.7 実装（#702、D6★・D6a=b、2026-12-09。#704 追従、2026-12-10。#705 再レビュー、2026-12-10）

測定（§3.10.1〜§3.10.6）は PR #698 の文書。コード実装は #702（ブランチ `feat/702-g1-new-field-arxiv-budget`）。

- **D6（枠 min(10, 変数)）**: `theme-on-demand.yml` の quick generate の前に「Resolve arXiv HTML fetch budget」ステップ（`id: arxiv_budget`、`if: inputs.expand != true`）を置く。`slugCli.ts` で slug を出し、`data/published/themes/<slug>/lineage.json` が**無ければ** `capped=true`・`max=min(10, 変数)`（変数は `vars.PAPERPILOT_ARXIV_HTML_MAX_FETCHES`、既定 40、非数値は 40 にフォールバック。**オーナーが変数を 10 未満に下げると新規の枠も下がる**、#702 レビュー）、**有れば** `capped=false`・`max=${VAR_MAX_FETCHES:-40}`。quick ステップの `PAPERPILOT_ARXIV_HTML_MAX_FETCHES` はこの `max` を読む。generate の**前**に解決するのは、generate 後は公開ファイルがどちらでも存在し、freeze 段で「新規の capped run」と「公開済みの再依頼」を区別できなくなるため。expand（upgrade）run はこのステップを skip し、自身の env で `vars || 40` のまま。`regen-themes.yml` も `vars || 40` のまま（`--match-published`）。監査済み 4 テーマ（flash-attention・graph-neural-network・mixture-of-experts・vision-transformer）の再ビルドは枠 40 で、成果物のバイトは変わらない。
- **D6a=(b)（打ち切りシグナルと同一スコープの裏再実行）**: `buildThemeLineage` は build 末尾で `deps.arxivHtml.onStats(stats)` を呼び、CLI（`runThemeCli`）は各試行の stats を集めて `--result-json` に `arxiv_html_truncated`（いずれかの試行で `budgetSkips > 0`）・`arxiv_html_fetches`・`arxiv_html_budget_skips`（試行間の合計、arXiv off なら null）を書く。**シグナルは runner-temp の結果 JSON にだけ置き、公開 `lineage.json` の meta には足さない**（監査は `input_sha256` に縛られるので、meta を足すと監査済み再生のバイトが変わり BLOCKED になるため）。freeze ステップは `EXPAND != true` かつ `ARXIV_CAPPED = true` のときだけ結果 JSON の `arxiv_html_truncated` を読んで `arxiv_rebuild` 出力を出す。`upgrade` job の条件は `needs.release.result == 'success' && (upgrade == 'true' || arxiv_rebuild == 'true')` で、dispatch は 2 つのアームに分かれる（#702 レビュー）: **R2-49 の upgrade 条件（`upgrade == 'true'`）が真のときだけ従来の `expand=true`（depth 2 / 10 seeds / width 12。#704 で `request_id=expand-<run id>` を付与）**、**`arxiv_rebuild == 'true'` かつ `upgrade != 'true'` のときは `expand=false` の同一スコープ再実行**（`gh workflow run theme-on-demand.yml --ref develop -f theme=… -f expand=false -f request_id="arxiv-rebuild-<run id>"`、`GH_TOKEN=${{ github.token }}`、`permissions: actions: write`）。再実行は quick generate（`--match-published`）を通り、**公開直後の `lineage.json` が存在するので budget ステップは `capped=false` → 枠 40** を解決し、公開時と同じパラメータで rebuild する（seed は実行時に探し直す）。通常は再依頼と同じ depth 1（`--match-published` は run 内の拡張があり得る）。落ちた HTML 由来の辺は温かいキャッシュの上で枠 40 が埋める。**マーカー**: `request_id=arxiv-rebuild-<元 run id>`（裏再実行）と `request_id=expand-<元 run id>`（R2-49 の expand、#704）は run 名（`theme-on-demand: <theme> / arxiv-rebuild-<id>` または `… / expand-<id>`）に出て追従 run を識別できる。既存の `REQUEST_ID_RE`（`^[A-Za-z0-9._:-]{1,128}$`、pages-release 側も同じ）に適合し、Worker の訪問者 request id（`theme-<uuid>`）とは衝突しないので run-status の照合（`pickMatchingRun`）に影響しない。
- **ループしない・ガード不変・daily cap・watchdog**: 裏再実行は `expand=false` でも、公開ファイルが存在する限り `capped=false` → `arxiv_rebuild=false` で再 dispatch しない（freeze の `EXPAND != true` ゲートもそのまま残る）。再実行側で R2-49 の upgrade 条件（depth 1 かつノード < 30 または辺 < 5）が立てば従来どおり `expand=true` が出る（既存動作）。裏再実行は quick と同じ generate→promote→release を通り、publish guard（`build.ts`）・full validation・#699 の freeze 検査（`status=ok` + `meta.generated_at` が generate 開始より新しい）がそのまま効く。2 回目は温かく（quick で取れたページは `arxiv_html_contexts.json` のキャッシュヒット）、需要 > 40 で打ち切られても `capped=false` なので再 dispatch しない。GITHUB_TOKEN dispatch は workflow_dispatch run を起動する（R2-49 で実証済み。`workflow_run` は発火しないので prod-e2e は `prod-e2e` job が dispatch する）。theme-on-demand に concurrency group は無く（promoter の CAS が並行を捌く）、**両アームとも Worker の依頼ルート（`quota.consume`）を通らない内部 dispatch なので、訪問者の daily/hourly request cap は消費しない**。**watchdog（#702 レビュー・#704）**: Worker watchdog（`apps/api/src/watchdog/checks.ts`）は theme-on-demand.yml だけ `per_page=10` で読み、`display_title` にマーカー（`/ arxiv-rebuild-` または `/ expand-`）を**含まない**最新 run を「最新の実行」として選ぶ。訪問者 run の alert は不変（訪問者 run が失敗していればその run id で従来どおり alert）。**追従 run の失敗は別枠（#704）**: 過去 24 時間に失敗で終わったマーカー付き run は、低優先の別の問題（key `followup:theme-on-demand.yml:<run id>`、メッセージ先頭「【低優先】」）として報告する。通知経路は他の問題と同じ watchdog issue/email 経路（低優先と明示。別チャネルではない）。公開ガードの想定内の拒否（exit 6）は対象外 — runs API に終了コードは無いので、generate job の check-run annotation に拒否メッセージ（`refusing to replace the`、`publishGuard.ts`）があるかで判定する。runner の「Process completed with exit code 6.」annotation も第二シグナルとして受け付ける（exit 6 は CLI の `EXIT_REGRESSION_REFUSED` 専用なので安全。#705）。失敗した job が generate 以外なら annotation は読まずに報告する（#705）。PAT は設定 repo の check-runs URL の正確な形 `https://api.github.com/repos/<owner>/<repo>/check-runs/<数字 id>`（https・host は api.github.com 完全一致・query/fragment/userinfo 無し・pathname は数字 id で終わる・owner/repo は正規表現エスケープ。#705 再レビュー）にしか送らず、それ以外の `check_run_url` は読めないものとして扱う（多層防御、#705）。job/annotation を読めないときは原因未確認として報告する近似（読み取り失敗で黙らない）。24 時間の窓は完了 run の `updated_at`（完了時刻の近似。無ければ `run_started_at`・`created_at`）で測る。**追従問題はコアの resolved/fingerprint 判定に参加しない（#705 レビュー）**: state はコア問題の fingerprint（`alerted_fingerprint`）と通知済み追従 key（`alerted_followups`）を分けて持つ。初出の追従 key は 1 回だけ通知（訪問者問題が併存・不変なら追従のみを通知し、訪問者問題を再送しない）、同じ間は沈黙。コア alert が開いている間は 24 時間の窓から外れたら黙って消える（偽の resolved で issue を閉じない・再通知メールも出ない）。**追従だけの通知が issue を開いた場合（コア alert 無し・`alerted_fingerprint` が空）は、通知済みの追従がすべて窓から外れたとき `resolved` を 1 回だけ返してその issue を閉じる（#705 再レビュー MEDIUM: 従来の silent age-out では issue が永遠に残った）。閉じるコメントの文言は「低優先の問題（追従 run の失敗）は 24 時間を過ぎたため対象外にしました。問題の修正ではなく、通知期間の終了です」（解消を主張しない）。通知済みの追従が 1 つでも窓内に残っていれば沈黙。resolved dispatch 後は `alerted_followups` が空になり次の tick は沈黙（resolved は 1 回だけ）。** 7 日ごとの再通知はコア問題のみ（追従は低優先・24 時間限定なので初出 1 回。追従だけの通知は `alerted_at`・`alerted_fingerprint` を進めない）。訪問者フローの alert とは別 key なので、追従 run の失敗が訪問者フローの破損として誤検知されない。直近 10 件がすべてマーカー付きの場合、訪問者 run は窓の外で見えないので訪問者フローの検査は黙る（テストで固定）。ただし失敗したマーカー付き run は別枠で報告される。他の workflow は `per_page=1` のまま。
- **テスト**: 契約 `apps/pipeline/test/workflows/r702-g1-new-field-arxiv-budget.test.ts`（budget 解決の構造と実 bash 挙動: 新規 10・公開済み 40・変数尊重・**変数 < 10 は min で追従・非数値はフォールバック**、quick/expand/regen の env、`arxiv_rebuild` と upgrade の OR 条件、**2 アームの dispatch 条件と `expand=false` + request_id マーカー**、ループ無し（公開済みなら capped=false の挙動含む）、#699 凍結検査の維持、**freeze ステップ全体の実 bash 挙動を EXPAND×CAPPED×truncated の 8 組み合わせ + stale generated_at / non-ok 結果の拒否 + upgrade 出力不変で実行**、実 node スクリプトのシグナル挙動）と単体 `apps/pipeline/test/lineage/theme/arxivTruncation702.test.ts`（result JSON のシグナル: off / 非打ち切り / 打ち切り / auto-expand 試行間の集約、実 build の `onStats` 配線と枠 1・2 で `budgetSkips > 0`、枠 40 で 0）。`r2-49-quick-then-upgrade.test.ts` は R2-49 アーム（`upgrade == 'true'` のときだけ `expand=true`）と **#704 の expand マーカー（`request_id=expand-<run id>` が両 workflow の `REQUEST_ID_RE` に適合・訪問者 id パターンと非衝突）**を固定。Worker watchdog は `apps/api/test/watchdog/scheduled.test.ts` がマーカー skip を固定（裏再実行失敗 + 訪問者成功 → 無通知、訪問者失敗 → 訪問者 run id で alert、未マーク失敗 → alert、display_title 無し → skip しない、他 workflow は per_page=1）。**#704 の追加**: 同ファイルが別枠報告を固定（24 時間窓・exit 6 の annotation 除外・job/annotation 読み取り失敗時の原因未確認報告・generate 以外の job 失敗・cancelled・直近 10 件すべてマーカー付きの沈黙 + 別枠報告）。**#705 の追加**: 初出 1 回通知/沈黙/age-out は issue を 1 回だけ閉じる（resolved once・文言は「24 時間を過ぎたため対象外」で「解消」を主張しない）・コア alert が開いている間の silent age-out・コア回復＋新追従の同一 tick → 次 tick resolved（追従だけの通知はコア fingerprint と `alerted_at` を保ち、7 日リマインダーを進めない）・訪問者問題との併存（追従のみ通知・訪問者問題を再送しない）・PAT の check-runs URL 正確な形の限定（他 repo/他ホスト/?/#/userinfo/host suffix/path suffix は取得しない・owner/repo エスケープ）・runner exit-6 第二シグナル・generate 以外の job 失敗時の annotation 取得 skip・旧 state の followup key 移行を固定。`apps/api/test/lib/run-match.test.ts` がマーカー run は訪問者 request id に一致しないことを固定、契約 `apps/pipeline/test/workflows/r704-followup-failure-report.test.ts` が拒否シグナルと publishGuard の全拒否メッセージの一致・CLI の `::error::` 配線・両マーカーと run 名の整合・24 時間窓・exit 6 の第二シグナル（runner annotation）と exit 6 の専用性（generate job の自前スクリプトに exit 6 が無いことを含む。#705 再レビュー）を固定。ゲート: root biome・`vitest run test/lineage test/workflows test/release`・test:system・`pnpm -r typecheck`・apps/api テスト（テスト件数はここに固定しない。最新の counts は CI の `tests.yml` の実行結果を参照）。
- **本番で見ること**: 次の新しい分野の quick run の `arxiv html summary: … fetches=N/10 … budget skips M`（M>0 なら打ち切り）と結果 JSON の `arxiv_html_truncated`、公開後の `upgrade` job の**同一スコープ dispatch**（`expand=false`、run 名 `… / arxiv-rebuild-<id>`）、その裏再実行の `fetches=N/40` と強い辺の回復（`strong edges from html`）。公開済み再依頼・regen は `fetches=N/40` のまま。裏再実行・expand の失敗は watchdog が同じ watchdog issue/email 経路で低優先として知らせる（#704。想定内の exit 6 拒否は鳴らない。初出の 1 回だけ。窓外はコア alert が開いていれば黙って消え、追従だけの通知が開いた issue なら resolved を 1 回だけ dispatch して閉じる（文言は通知期間の終了）。#705・#705 再レビュー）。run 名のマーカー（`/ arxiv-rebuild-`・`/ expand-`）で追従 run を見つけ、その run のログ（exit 4/6・timeout）を直接読む。

### 3.11 種の段で総説どうしを重ねる（#1152、#570 の PR 3、2027-01-01）

**何を**: R2-17 の種探し（`build.ts`）は総説（最大 3 本）を 1 本ずつ「S2 の参考文献の一覧 → OpenAlex の対応づけ（`filter=doi:`）→ その総説の OpenAlex の参照リスト」の順に読む。1 本 4〜16 秒の多くは OpenAlex の待ちで、その間 S2 の列は空いている。`seedsOverlap.ts` はこの 2 つを重ねる。

- 歩く側のループは変えていない。今までどおり元の順に自分で全部を頼み、答えが先に届いているだけ（§3.6・§3.9.5 と同じ形）。統計・警告・memo・キャッシュ・予算の gate は、歩く側が答えを受け取った時に、今の順で変わる。
- S2: `S2CitationSource.readAheadNow`。同じ 1 本の列・同じ間隔で、総説の一覧を続けて取る。歩く側が自分で一覧を取っている間（give-up の後）は始めないので、S2 が受ける要求の列は重ねない時と同じ。
- OpenAlex: `OpenAlexPrefetcher.startChains`。総説ごとに 1 本の鎖。前の要求が「歩く側が次へ進む答え」（200 で `results` が配列）だった時だけ次を送る。同時 4 本まで。
- 余分な要求: 総説は必ず全部読まれるので、総説が少ない・S2 に無い・対応づけが失敗した場合も、今送らない要求は送らない。残りの予算が 100 未満なら先読みしない（`CHAIN_MIN_CREDITS`）。OpenAlex が 429 を返したら新しい先読みを止める。
- **例外（前もって分からない拒否）**: 予算切れの 429 が来た時に別の総説の要求がもう出ていた場合と、build が例外で止まった場合は、その分が読まれずに残る（`wasted` に出る）。結果は変わらない。
- **同じ総説が 2 つの記録にあるとき（#1162 で直した）**: 前は、歩く側が読み取り中の URL を受け取ると（`consume()`）先読みの表から消え、その間に別の総説の鎖が同じ URL をもう一度送っていた（見積もりで最大約 10 件、`wasted` に出る）。今は応答が来るまで `live` に残すので、送るのは 1 回。同じ URL に当たった鎖はそこで止まり、残りは歩く側が自分で送る。結果は変わらない（`seedsOverlap1152.test.ts`）。
- S2 の 429 は OpenAlex の先読みを止めない。最初の実装は全ホストの 429 を数えていて、記録した応答の再生で先読みが 0 件になって見つかった（テストで固定）。
- 止め方: `PAPERPILOT_SEEDS_OVERLAP=off`。`PAPERPILOT_S2_READAHEAD=off`、`PAPERPILOT_OPENALEX_PREFETCH=off`、offline の記録・再生でも重ねない。Container の依頼からこのスイッチを渡す口は無い（image の側で止める）。

**arXiv の頁ごとの時刻**: `--result-json` の `arxiv_requests` に、枠を取れた要求ごとの `why`・`queued_ms`・`reserved_ms`・`sent_ms`・`finished_ms`・`status`・`used` を書く（最大 200 行、論文の番号も中身も無い）。run の要約（2048 B）・公開するファイル・版の目録は変えない。

**証明**:

- `seedsOverlap1152.test.ts`（偽の時計、build 全体）: 16 通りの応答（S2 の 429・give-up・breaker・404・403・壊れた本文、OpenAlex の 5xx・429・timeout・対応づけの失敗・抜け）× 遅延 3 通りで、`lineage.json`・全キャッシュ・gate の数・警告の文と順・S2 の要求の列・総説ごとの OpenAlex の要求の列が一致。
- 記録済みの応答（#1063 の 13 本、4 テーマ、遅延 2 通り）の再生で、`lineage.json`・全キャッシュ（231〜361 ファイル）・gate・ログ・要求が一致。総説が 3 本あるのは GNN の 4 本、1 本が MoE と ViT、0 本が Flash Attention。この再生は LLM なしの設定で、記録に無い要求には両側とも同じ 404 を返した（1 回 3〜40 件）。スクリプトは repo に入れていない。

**縮みの見込み（計算。本番では未計測）**: #570 の 5 本の予約時刻から。

| run | 総説の S2 の組 | 縮み（中心の仮定） | 幅 |
|---|--:|--:|--:|
| Meta-Learning 1 回目 | 3 | 13.8 s | 8.7〜15.3 |
| OD | 3 | 18.8 s | 12.7〜20.5 |
| Meta-Learning 2 回目 | 3 | 14.2 s | 8.2〜15.7 |
| GAN | 3 | 13.6 s | 7.5〜15.4 |
| NAS | 1 | 0 s | 0 |

中央値は 13.8 s（仮定を変えて 8.6〜15.4 s）。中心の仮定は S2 の応答 1.5 s・総説の後の仕事 1.5 s・OpenAlex は重ねても遅くならない。幅は応答 0.7〜3 s、後の仕事 0〜3 s、OpenAlex が 1.3 倍遅い場合まで。続けて送ることで S2 の 429 が増える場合は入れていない。

### 3.12 arXiv のページを、歩きながら横で読む（#1206、2027-01-02）

**何を**: 家系図をたどる処理（walk）は、arXiv の本文ページが要る組に来るたびに止まっていた（1 ページ約 16.5 秒おき）。今は `arxivBackground.ts` の 1 本の列に頼むだけにして、先へ進む。ページ・頼む順・上限（初回 10 ページ）・15 秒の間隔・再試行と失敗の扱いは変えない。**途中の家系図は見せない**（完成してから 1 回だけ出す）。

- 列は 1 本で、前の読み取りが終わってから次を始める。`ArxivHtmlContextSource` から見ると、呼ばれる順は前と同じ。だから「次にどのページか」「枠が残っているか」は同じ答えになる。
- ページが足せるのは、引用の文が付いた強い関係だけ。それまでは S2 の答え（または普通の引用）を仮に置き、walk が終わってから、頼んだ順に置き換える。届いた時刻は結果に出ない。
- LLM を使うビルド（学会・深掘りと `PAPERPILOT_LINEAGE_LLM=on`）では使わない。ページの中身で、モデルに聞くかどうかが決まるため。

**ページの答えが、後の判断に使われる所の一覧**

| 使う所 | 今の結果を保つ方法 |
|---|---|
| 関係の種類・説明文・根拠（辺） | 仮の辺を置き、`settle()` で頼んだ順に置き換える。walk の中で関係の種類を読む所は無い（読むのは後の `confirmWeakAdmissions`・`confirmPreSeedEmbeddingAdmissions`・集計で、全部 `settle()` の後） |
| 辺があるかどうか（重複の確認、次の組、点の支え） | ページが無いと辺が作られない組だけ、そこで待つ |
| `api_citation`・`s2_unreachable` の数 | 仮に数えた分を覚え、置き換えた時に引く |
| 論文の情報（題名・引用数は後で書き換わることがある） | 頼んだ時の写しを使う（`arxivBackgroundCopy1206.test.ts`） |
| 次にどのページか、10 ページの枠、#527 の取り置き、同じページの使い回し | 1 本の列で順に呼ぶので、ページの側の判断はそのまま |
| 404・410・通信の失敗・本文が壊れている | ページの側の判断のまま。S2 の答えが残る |
| 429・403・5xx（その run では arXiv をやめる） | 列の順に効くので、それより後のページだけが止まる |
| 種のページの先読み | walk が頼んだページは、先読みを止める時も捨てない（捨てると 2 回頼む） |
| S2 に頼む順（arXiv の番号を S2 に聞くものを含む） | walk の中に残した。順も中身も同じ |
| S2 の先読み（walk が止まっている間だけ送る） | 本当に止まった時だけ「空いている」と伝える |
| S2 の遮断器（時計で冷ます） | 開いている間は、前と同じくページごとに待つ。早く着いて断られる S2 の要求を増やさない |
| 大きな古典の段の、別の枠（既定 0 ページ） | 0 より大きい時は、先に列を空にしてから、前と同じ順で待つ |
| キャッシュの書き込み | 前と同じ所で、`settle()` の後に 1 回 |
| 途中で失敗した時 | まだ送っていないページは送らない。次のビルドの間隔も守る |
| 使わなかった先読みが 429・403・5xx で断られた時 | **ここだけは前と同じにならないことがある。** 前は、walk が使わないままの先読みが断られても、その run の arXiv を全部やめた。今は walk が早く終わって、その先読みを送らずに捨てることがあり、その時は必要なページを読み続ける。前の動きも、先読みがどこまで進んだかという時刻しだいだった。この時だけは、頼む数が前より増え、時間も延びることがある（上限 10 ページの中）。断られた後に頼まないことは同じ。例（`arxivBackground1206.test.ts`、仮の時計）: 前は 3 ページで止まる形が、今は 8 ページ読む。家系図は同じか、根拠が増える方にだけ違う |
| 実行の時間切れ | 前と同じく何も公開しない。全体が短くなる分、切れにくくなる（1 つ上の行の時だけは延びることがある） |

**S2 の時間を分けて記録する**: `timing.cli` に `s2_walk_ms`（walk が S2 を待った時間）、`phases_ms.arxiv_wait`（walk が終わった後、残りのページを待った時間）を足した。`arxiv_blocked_ms` は「walk が arXiv のために止まった時間」のまま。公開するファイルは変えない。途中の版（設計 58 の S5、D-58-27）を先に見せた時の縮みは、`arxiv_wait` から分かる。

**証明**

- `arxivBackground1206.test.ts`（偽の時計、ビルド全体）: 24 通りの遅れ、枠 1〜4、404・410・429・403・500・503・切断、S2 の 429・あきらめ・遮断器で、`lineage.json`・2 つのキャッシュ・数・警告が同じバイト。
- 記録の再生（記録した 8 つの run。答えの遅れ・ページの失敗や拒否・S2 の 429 を乱数で変えた 310 通り。初回の形 181、深掘りの形 129。深掘りは初回の記録を 2 世代・幅 12 で回したもので、記録に無い検索は「0 件」と答えた）: 前のコード（`5acbb876`）と今のコードで、309 通りは `lineage.json` と 2 つのキャッシュが同じバイト。残り 1 通りは `lineage.json` が同じで、上の表の「断られた先読み」の形だけが違った（送ったページは 5 → 4）。間隔が 15 秒を切ること、同じページを 2 回頼むこと、遅くなることは 1 回も無かった。

**縮み（計算。本番では未計測）**: 記録した 21 本（初回の生成 18 本と、ページごとの時刻がある練習 3 本）の、段の長さ・止まった時間・429 の数と待ち・先読みの当たりに合うように walk を作り、**実物の S2・arXiv・間隔のコード**を仮の時計で前と今の両方で動かした。

| | たどり終わるまでの縮み |
|---|---|
| 21 本の中央値 | 約 20 秒 |
| 初回の生成 18 本だけの中央値 | 約 16.5 秒 |
| 1 本ごとに少ない方の見積もり（下から 1 割）を取った時の中央値 | 21 本で約 16 秒、18 本で約 15 秒 |
| 10 秒以上縮む | 21 本のうち 15 本 |
| 縮みが 10 秒に届かない | 4 本（3〜7 秒。Image Super-Resolution の 3 本と Neural Machine Translation） |
| 縮まない | 2 本（Meta-Learning の 1 本と Generative Adversarial Networks） |
| 遅い方の 2 本（261 秒と 272 秒。Image Super-Resolution） | どちらも約 6 秒 |

記録にうまく合わせられなかった 3 本（Image Super-Resolution の 2 本、Knowledge Graph Embedding）は、値の信頼が低い。この 3 本を除いても中央値は 10 秒を超える（約 20 秒）。頼む数が増えた例は無かった。

- 止め方: GitHub はリポジトリの変数 `PAPERPILOT_ARXIV_BACKGROUND=off`、Container は Worker の secret `PIPELINE_ARXIV_BACKGROUND=off`。どちらも新しい image は要らない（手順は `docs/migration/p5-runbook.md` の「arXiv のページを横で読む（#1206）」）。

## 4. 設計

### 4.1 PR-A: web build を 1 回だけ（#601）

- promote（`promote.ts`）は検証後・push の前に、検証した worktree の `apps/web/out` を `PAPERPILOT_PROMOTE_WEB_OUT` に写し、`_paperpilot-build.json`（`source_sha` = promote の commit、`tree` = `validated_tree`）を書く。out が無ければ push せずに失敗。theme-on-demand は `promote-web-<run_id>-<attempt>` として上げ（保持 3 日）、`attested_web_artifact` で release に渡す。upload は push の後なので `continue-on-error`: 失敗しても release は止めず、`web_artifact` を空にするだけ（release は従来どおり git から build。develop に未公開の commit を残さない）。
- release/build（contents: read、exact SHA の git checkout）は attested のときだけ取り込み、`verify-web-artifact` で (1) stamp の commit・木が checkout の HEAD・`HEAD^{tree}`・`attested_tree` と一致、(2) 配信するデータ（`data/published` の `*.json`・`themes/<slug>/feed.xml`・head assets）が checkout とバイト一致（欠け・追加・改変なし）を確かめてから stamp を消し、marker と `validate local` を通す。attested でないとき、または artifact を取れないとき（保持期限後の re-run など）は従来どおり git から build する。照合の失敗は許さない（赤）。
- full-validation は独立に web を作り直し（従来どおり）、`compare-rebuild` で実際に配備した bundle（`cf-pages-<sha>`、build ジョブの upload）と比べる。比べるのは**ページとファイルの一覧と、データファイル（`*.json`・`feed.xml`）のバイトだけ**。HTML/JS のバイトは比べない（`_next/` はビルドごとに build id が変わるので丸ごと除外）。違えば run が赤、record されない。
- PUB-40 の独立性: データは公開前に別ジョブで git とバイト照合する。HTML/JS は独立には照合しない。同じ run の promote が attested の木（前後の木の一致を確かめた tree）から作ったものなので信頼する、という扱い（§5）。公開後の `compare-rebuild` が見るのはページ・ファイルの欠けや増えとデータのバイトまで。

### 4.2 PR-B: publish ジョブ（#602）

- `publish` = develop 以外を拒否 → exact SHA を checkout → 鮮度確認（旧 admit、`deployable`）→ artifact 取得 → marker 確認 → deploy → deployment id → smoke（per-deployment URL、alias）→ `deployed=true`。
- Cloudflare の秘密は deploy と id 解決の step の env にだけ置く。`record` は `needs.publish.outputs.deployed == 'true'` のときだけ。
- concurrency: ジョブ単位の `concurrency: {queue: max}` は scratch ブランチの push run（46677698644）で受け付けられた。ただし release の group は `pages-rollback.yml` と共有で、1 件の依頼の速さは変わらないので、workflow 単位のまま（PUB-45 不変）。
- Worker の進み具合（`apps/api/src/lib/run-stage.ts`）は無いジョブ名を「その段の途中」と読むので、admit/deploy/smoke が消えても `publish` 段のまま。Worker は変えない（変えると本番 deploy になる）。
- 残る表示のずれ（PR-C）: 高速経路では `release / validate` が `fast-publish` の終わりまで「待ち」なので、画面は公開中も「🧪 自動検査」と出る。`release / fast-publish` を ORDER に足すのは Worker の変更（本番 deploy）なので別に扱う。

### 4.3 PR-C: data-only 高速経路（#603）

**data-only の定義（機械的）**: 最後の known-good 配備（`cloudflare-pages-production` 環境の success の GitHub Deployment の `payload.source_sha`）から promote の commit までの `git diff --name-only` が、すべて次に入ること。新しいテーマの追加（ディレクトリごと新規）も含む。

- `data/published/themes/<slug>/`（`lineage.json`・`new-papers.json`・`feed.xml`・`code-links.json`）
- `data/published/themes/themes-manifest.json`・`data/published/themes/_quality.json`・`data/published/lineage-quality-v1.json`

テーマは検索索引（`search-index-v2.json`）に入らないので、索引の差分は data-only に含めない（入っていれば旧経路）。`apps/`・`packages/`・`.github/`・`schemas/`・`data/config/`・`pnpm-lock.yaml`・`package.json` ほか 1 つでも当てはまらなければ旧経路。known-good が無い・祖先でない・API が読めないときも旧経路（fail-closed）。さらに、各ファイルは git mode 100644 の通常ファイル（symlink・gitlink・実行可能は不可、`git diff --raw` で判定）で 20 MiB 以下、テーマのディレクトリで認めるのは `*.json` と `feed.xml` だけ。known-good は Actions bot（`github-actions[bot]`）が production environment に `gh-record` の形（`source_sha` = ref、`cf_deployment_id`、`release_kind`、`artifact_name`）で書いた記録だけを数え、それ以外の Deployment は無視する（偽の記録で基点を動かせない）。

**公開前のテストの選び方**: data-only 表は、公開データか build 出力を読むテストを機械的に選ぶ（`layoutFor(`・`data/published`・`OUT_DIR`/`PUBLIC_DIR`・`join(…, "out")` などの `out/`・`public/` の指定・`apps/web/out`、または先頭の `// @reads-built-site`）。`dataOnly.test.ts` は apps/web の全テストを広めの規則で走査し、build 出力を読むのに選ばれないファイルがあれば落ちる。

**fast path と全経路**: release の `fast-publish` が eligible（木・known-good が一致し、promote の web build を取り込めた）なら設計どおり validate・build・publish を飛ばして公開し、全検査は公開後。eligible でない・fast-publish が飛ばされた、のどれでも、release は通常の attested でない release と同じになる: validate は `data_only_base` を見て attested を認めず（promote は data-only 表しか流していない）、lint・typecheck・web build・全テスト・no-skip を公開前に流し、build は git から作り、`full-validation` は流れない。fast-publish が失敗（data-only 検査や照合が赤）したら全経路にも進まず run が赤。


**公開前に必ず流す（読者を守る検査）**: 変更されたテーマのファイルのスキーマ検証、publish guard の再確認（ノード数・監査済みテーマ）、テーマ seed 監査・家系図品質監査・検索索引の検査、web build と `validate bundle`、走らせたテストの no-skip、同一木の attestation（promote の前後の木の一致、release 側の `HEAD^{tree}` 一致と §4.1 の照合）。

手元の Mac での実測: data-only 表は web build 10.8 s・データのテスト 4 パッケージ 9.3 s・no-skip と監査と bundle 2.5 s、合計約 23 s（runner ではおよそ 2 倍）。公開済みの on-demand の commit（Prompt Tuning、8c3cf2ae）は data-only と判定され、`data/state/` を含む regen の commit（7718aea6）と theme-feeds の commit（9fa6d4d2）は data-only でないと判定された。

**公開後に並列で流す（D2）**: Biome・typecheck・全テスト・no-skip・独立ビルドの比較。落ちたら run が赤、record されず、theme-on-demand の `post-publish-alert` が annotation と `alert.yml`（channel `post-publish`）の issue で知らせる。この警告は #570 の attested 公開（`release / publish` が成功した run）のあとで `full-validation` が落ちたときにも出る。自動ロールバックはしない（運用者が `pages-rollback.yml`）。

**安全である理由**: コードは develop の CI（tests.yml）と直前の known-good 公開の全検査を通っており、data-only の差分ではコードもスキーマも依存も変わらない。変わるデータは公開前に、スキーマ・publish guard・監査・bundle 検証・git とのバイト照合を受ける。

### 4.4 Publisher の App の commit も先に公開する（#1148、PUB-73）

Cloudflare で作ったテーマは、Publisher の GitHub App が develop に commit し、その push で `pages.yml` が動く。promote を通らないので §4.3 の証（検証した木・web build・基点）が無く、いつも全部の検査の後に出ていた（`2b41d605` で commit から公開まで約 500 秒）。代わりに `fast-publish` の中で、git と GitHub の記録だけから確かめる（`apps/pipeline/src/release/appRelease.ts`）。

**使う条件（全部を満たすときだけ。1 つでも違う・読めないときは、同じ run で今までの全経路）**

1. develop への push で起きた `pages.yml` で、push したのが Publisher の App（`github.actor`。ほかの push にこのジョブの時間を払わせないための入口で、証は 2〜5）。手での起動と Worker の流し直し（`workflow_dispatch`）はいつも全経路。
2. 一番新しい本番の記録が、成功した通常の公開である（それが基点の known-good）。ロールバックの後は全経路。
3. develop の本線（first-parent）を基点から公開する commit までたどれて、20 段以内。merge は 1 段と数え、中身は**本線との差の全体**で見る（2 つ目の親から何が入っても差に出る）。
4. **どの段も**、次のどちらか（#1166 で b を足した）。1 段に両方が混ざる・どちらでもない・何も変えない（`-s ours` の merge など）なら全経路。
   - a. **テーマのデータだけ**（§4.3 と同じ規則。パス・mode 100644・20 MiB 以下）を変える、親が 1 つの commit。条件 5 も要る。
   - b. **サイトにも公開前の検査の土台にも影響しないファイルだけ**を変える commit か merge（だれのものでもよい）: `docs/`・一番上の `*.md`・`apps/api/test/`・`apps/pipeline/test/`。普通のファイル（100644）の追加・変更・削除だけで、symlink と実行可能ファイルは認めない。
5. a の commit は、GitHub の API が「作者は App の bot（名前と番号）、commit したのは GitHub 自身（`web-flow`）、署名は有効（`verified`・`valid`）、親は git と同じ」と答える。

1 段ずつ見るので、コードを変えて元に戻した commit が本線に挟まっていても全経路。全体の差にテーマのデータが 1 つも無いときも全経路。

**b を「`pages.yml` が動かないパス」にしない理由**: 動かないことと影響しないことは違う。`apps/pipeline/src`（検査そのもの）・`tsconfig.base.json`・`pnpm-workspace.yaml` は `pages.yml` を起こさないが、ビルドか検査を変える。`apps/web/test` は Tailwind が `apps/web` を読むので CSS が変わりうる。`apps/api/src` は build 出力を読むテストが動かす。どれも入れない。b のテストの変更は配備の前に動くことがあるが、赤なら全経路に回るだけで、公開の後の全検査がもう一度見る。

commit の文面や名前は読まず、ログにも出さない。

**公開の前に流すもの**: web build、data-only の検査（基点と比べる。`appRelease.ts data` が b のパスを除いて `dataOnlyCheckCli.ts` と同じ関数を呼ぶ）・監査 2 つ・索引の検査、build 出力を読むテスト（PUB-CF-2 の「配備の前」の半分）とその no-skip、marker、`validate local`、鮮度確認。公開データだけを読む残り半分のテストは、commit の前に Container のゲート（G8）が同じ木で流している。合わせて promote の data-only 表と同じ。web build は同じジョブが exact SHA から作る（使い回さない）。

**公開の後**: `full-validation`（全検査と、別に作った web との比較）→ 緑なら `record`。赤・時間切れ・取り消しなら `pages.yml` の `post-publish-alert` が annotation と issue（channel `post-publish`）で知らせ、known-good は記録しない。自動では戻さない（D2）。

**途中で失敗したとき**

| 何が起きたか | どうなるか |
|---|---|
| 条件に合わない、API が読めない、web build・検査・テストが赤・5 分を超えた | `eligible=false`。同じ run で validate → build → publish。run は緑になれる |
| その前後の step が落ちた（checkout・install・配備・smoke）、ジョブが 15 分の上限で打ち切られた（`cancelled`） | 同じ run で全経路を流し、同じ commit を全部の検査の後にもう一度配備する。サイトには出るが、落ちたジョブがあるので run は赤で残る（prod-e2e は動かず、毎日の見張りが知らせる） |
| 全経路も落ちた（`fast-publish` は配備していない） | 今までどおり: Worker が 1 回だけ流し直し（これは全経路）、2 回目の失敗で「止まった」印・遮断器・知らせ（設計 57 §19.9.8） |
| `fast-publish` が配備した後に落ち、全経路も落ちた | テーマはもうサイトに出ているので、Worker は行を `visible` で閉じ、流し直しも遮断器も動かない。`post-publish-alert` が、`fast-publish` の配備の step が動いたのに `publish` が成功していないことを見て、`post-publish` の Issue で知らせる（#1166） |
| 知らせの後に、人が直した版が公開された | 全検査が緑で `record` まで進んだら、だれの push でも、手での起動でも、開いている `post-publish` の Issue を閉じる（#1166） |
| 配備の後の全検査が赤 | テーマは出たまま。上の知らせ。Worker の行はもう `visible` なので流し直しも遮断器も動かない |

**場面ごと**

| 場面 | 道 |
|---|---|
| App の commit が 2 つ続く | 1 つ目の run（公開後の全検査と記録まで）が終わるのを 2 つ目が待つのは今と同じ。その後は 1 つ目を基点に速い道。1 つ目の push が待ち行列で置き換わったときは 2 つとも確かめて速い道。1 つ目の全検査が赤で記録が無いときも、2 つとも App の commit なら速い道（GitHub の経路と同じ。知らせは 1 つ目の run から出ている） |
| まだ公開していないコードの merge の直後 | 全経路。merge の公開が記録されていれば速い道 |
| 文書・api/pipeline のテストだけの merge の直後 | 速い道（#1166） |
| run の再実行 | 条件を最初から確かめ直す。もう公開した commit・古い commit は全経路に回り、鮮度確認が古いものを止める。失敗したジョブだけの再実行（`full-validation` など）も今までどおり |
| develop に新しい配る内容がある（stale） | 最初の step が止め、何も出さない。新しい push の run が両方を出す |
| 続く拡張版の作り直し | GitHub の経路（theme-on-demand）のまま。公開の後の全検査と記録（約 6〜7 分）が終わる前に promote が来ると、基点が食い違って全経路に回る（遅くなるだけ）。直近の例では公開から promote まで 10 分あった |
| `github-actions[bot]` のデータの commit（regen・theme-feeds など） | 変えていない。それぞれの workflow が全経路で出す。記録の前に App の commit が来れば、作者が違うので全経路 |

**見えるまでの時間**

| 段 | 秒 | 根拠 |
|---|---:|---|
| commit → run ができる | 13 | `2b41d605`（run 52984441955） |
| runner が始まるまで | 4 | 同じ run |
| 準備・stale の確かめ・checkout・install | 20（17〜27） | 公開済みの `fast-publish` 5 回（run 52985636121・52913377364・52907537114・48401211951・48116444703） |
| 証（`prove`） | 2 | 使い捨ての run 53083853064 |
| web build と検査・テスト（`check`） | 40（36〜59） | 同じ形を runner で 6 回（run 53083841999・53083853064） |
| marker・`validate local`・鮮度確認 | 3（2〜4） | 公開済みの 5 回 |
| 配備（読者に見える） | 11（8〜11） | 公開済みの 5 回 |
| **合計** | **約 95（80〜121）** | 足し算の**見込み**。今は約 500 |

この後に smoke と記録用の upload が約 20 秒、公開後の全検査と記録が約 6〜7 分続くが、読者は待たない。**前の公開が終わっていなければ、その分（最大で約 7 分）待つ**のは今までどおり（run は 1 本ずつ）。条件に合わないときは、今の約 500 秒に確かめの約 35 秒が足される【見込み】。

**効かないとき**: 最後の公開の後に、条件 4 の b に入らない変更（`apps/api/src`・`apps/pipeline/src`・workflow・設定など）が 1 つでも merge されていると全経路になる。そのうち配るファイルを変えない merge は `pages.yml` を起こさず、基点も進まない。その後に `pages.yml` を手で 1 回流しておくと、次の依頼から速い道になる。

どのくらい効くか【リプレイ】: 2026-12-19 23:10〜2027-01-01 13:45（JST）の develop を 15 分ごとに 1,211 回見て、「今 App がテーマを commit したら速い道か」を本番の記録と本線から計算した。

| 認める変更 | 速い道になる時間の割合 |
|---|---:|
| テーマのデータだけ（#1148） | 27% |
| ＋ 文書 | 34% |
| **＋ 文書と api/pipeline のテスト（#1166）** | **42%** |

記録にある App の commit 5 つでは、#1148 で速い道が 2 つ（`c16b4cbf`・`fb3de8d3`）、#1166 で `2b41d605` が加わって 3 つ。`63dd8005`・`b3d32ba7` は間にコードの merge があって全経路のまま。この割合は merge の多かった 2 週間のもので、merge が減れば上がる。

## 5. 証明の範囲

| PR | 契約テスト・単体テストで示せること | 本番の初回 run でしか示せないこと |
|---|---|---|
| A | promote が stamp 付きで書き出す・out が無ければ push しない、verify が木・commit・データの不一致を拒む、ワークフローの形（条件・順序・名前の検査） | artifact の受け渡し（同じ run の reusable workflow 間）、upload/download の時間、`compare-rebuild` が本物の 2 つのビルドで一致すること（手元の 2 回のビルドで一致は確認） |
| B | ジョブの形、record の条件、秘密が deploy の step だけ | environment の秘密と鮮度確認を同じジョブで回すこと、時間 |
| C | data-only の判定（パス集合）、経路の分岐、fail-closed | known-good の取得、fast-publish の時間、post-publish の警告 |
| #1148 | App の commit の判定（本物の git と、決まった形の GitHub の答え）、どの結果でどのジョブが動くか（workflow の `if:` を計算して）、知らせの step、配備の前の検査（runner で実行） | 本番の鍵のあるジョブで続けて動くこと、commit からの時間 |

安全な確かめ方: 既存の小さなテーマを theme-on-demand で再依頼する（公開済みデータが作り直されるだけ。新しい分野を出さない）。最初の 1 回は run を見張り、`release / build` の `verify-web-artifact` の行、`full-validation` の `compare-rebuild` の行、公開の時刻を §2.3 の表と比べる。
