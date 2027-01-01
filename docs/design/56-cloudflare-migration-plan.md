# 56. Cloudflare への移行計画 — 速さと運用の一本化（#718）

- 状態: **オーナー承認済みの計画**（2026-12-13、オーナー「Cloudflare に移動で」: 移行する。§7 の ★ をすべて採用。ただし同じ日のオーナー判断で **D-56-8 は「しない」**: Semantic Scholar に上限の引き上げを頼まず、S2 の 429 は全体 Pacer・キャッシュ・要求の数を減らす・D-56-7 の arXiv の枠というこちら側の手段だけで扱う）。本番（`apps/api` の Worker `paperpilot-themes`・Pages・既存の workflow）と Cloudflare/GitHub の本番の設定はまだ変えていない。**段階 0 の道具だけが進んでいる**: Issue #724 の実装（PR #725 と、そのレビューのフォローアップ PR #726）は 2026-12-13 に develop へマージ済み（`gh pr view 725` / `726`: どちらも MERGED、マージ commit `c2658619`・`b312d286`）。使い捨て Worker `paperpilot-s2-probe` は 2026-12-13 10:35 UTC に deploy してある（`wrangler deployments list --name paperpilot-s2-probe`。認証なしの `GET /results` は 401。secret は `PROBE_TOKEN` だけが登録済みで、Worker 側の `S2_API_KEY` はオーナーの登録待ち）。**実験（腕 G の dispatch）は 0 回**（2026-12-13 23:19 JST 時点。`gh run list --workflow=stage0-s2-probe.yml --event workflow_dispatch` は 0 件。run 一覧にあるのは PR #725 の枝への push での起動失敗 1 件（job なし）だけで、腕 G は走っていない）。各段階の deploy・フラグの切り替えは段階ごとに承認を取る（§5.4）。Opus のレビュー（PR #719、2026-12-13）の指摘 14 項目と、再レビューの指摘（D-56-15 の事実の誤り＋7 項目）、3 回目のレビューの指摘（D-56-15 ★c の写し: 書き手 2 つの不変条件、`GITHUB_TOKEN` の push が他のワークフローを起こさないこと、写しの安全、ロールバックの経路、毎日の検査）、4 回目のレビューの指摘（★c の写しを書き手 2 つの期間に動かすと、取り込みと写しが互いを待つ・compare-and-swap の基準が動き続ける・同じテーマの衝突に出口が無い・`data/state` が取り込みの外に落ちる）を反映した版。4 回目は規則を足さず、**写しを書き手 2 つの期間に動かさない**形に簡単にした（D-56-15 を時期で分ける、§2.4・§6.1）。5 回目までのレビューでは、§2.4 に取り込みの手順を書き足すたびに新しい不具合が見つかった。そこで本書は**オーナーが決めるための全体計画**にとどめ、§2.4 には不変条件と要件だけを残し、取り込みの手順そのものは段階 3 の成果物 **design 57**（段階 3 を始める前に書き、Opus のレビューを通す）に回した。あわせて事実の誤り（今の `as_of` の決まり方、`pages-release.yml` の列、`tests.yml` の起動、`data/state` の中身、App の push が起こすワークフロー）を直した。
- **承認の後に変えた ★ が 1 つある**: D-56-15。承認時の ★「a. push ruleset でパスを絞る（使えなければ b）」の a は、**public の個人リポジトリでは使えない**（GitHub 公式: push ruleset は GitHub Team・GitHub Enterprise Cloud の private・internal リポジトリだけ、§10）。新しい ★ は **時期で分ける**形（§6.1）: **段階 3〜5 は b**（App を本リポジトリに入れ、`workflows` 権限なし、Publisher は develop に直接 commit、毎日の検査。承認時の ★ の落ちる先そのもの）、**段階 5 の後**（GitHub の書き手が無くなり Publisher がただ 1 つの書き手になってから）**データ用の別リポジトリ＋写し（c）**に移る。c は新しい public リポジトリを作るので、**段階 6 の前に**オーナーが確認する（確認されなければ b を続ける）。**b の期間は短くない**: 段階 3 の開始から段階 6 で c に移るまで、PR 日の見積もりと段階 4 の後の 30 日の安定の待ちを合わせて**早くても 2〜3 か月**。オーナーが c を確認しなければ、b は**期限なしに**続く（§6.1）。
- 依頼: オーナー判断（2026-12-13）。Cloudflare に移る。目的は 2 つ。
  - **(a) 速さ**: 新しい分野の依頼から読者に見えるまで **5 分以内**（短いほどよい）。
  - **(b) 運用を 1 か所に**: 実行・定期実行・データ・公開を Cloudflare にまとめる。**コードと PR の CI は GitHub に残す**。
- 前の調査: design 55（[`55-cloudflare-architecture-study.md`](55-cloudflare-architecture-study.md)。Cloudflare だけの構成に移るか、#691、PR #692。**2026-12-13 に develop へマージ済み**、マージ commit `e2788254`）。55 は「全面の書き直し（案 C）は勧めない、上流（arXiv・S2）が律速、移すなら Containers で今の CLI をそのまま動かす」と結論した。本書はその結論を引き継ぎ、**書き直しではなく「置き場所の移動」**として全体の運用を移す計画にする。
- 関連: #570（5 分公開）、#443（改善ループ）、design 50（インフラ）、51（規約）、54（5 分公開の実測、§3.10 は G1）、`docs/migration/safety-contracts.md`（PUB-*）、`docs/migration/p5-runbook.md`。
- 数値の出典: run の jobs とステップの時刻（`gh run view` / jobs API）、design 54・55 の実測、Cloudflare と GitHub の公式ドキュメント（§10、**取得 2026-12-13**）。確かめていない値には **（未確認）** を付けた。

---

## 0. 結論（先に）

1. **構成**: 受付は今の Worker、段取りは **Workflows**、生成と検査は **Containers で今の Node の CLI をそのまま**（埋め込みも今の q8 ONNX のまま、数値はずれない）、データとキャッシュは **R2**、送信の間隔は **Durable Object 1 つの全体 pacer（予約制・優先レーンつき、§1.5）**、定期実行は **Cron Triggers / Workflow の schedules**。画面（HTML/JS）は今の Pages プロジェクトのまま（URL `paperpilot.pages.dev` を変えない）。**ビルド時にデータを読むページ（会議のページ・sitemap・JS なしのページ）は今どおり web build と Pages の配備が要る**ので、GitHub の `pages.yml` をコードとビルドの配備用に残す（§1.6、D-56-5 ★b）。
2. **「公開」の定義（推奨）**: Container の中で今と同じ品質ゲートを通った版を、**先に git へ bot が commit し（段階 3〜5 は本リポジトリの develop に直接、段階 5 の後はデータ用の別リポジトリ、D-56-15）、その後で R2 の「いまの版」の指し先を切り替えた瞬間**を公開とする（commit-then-flip）。git は今と同じく監査の記録のまま。ロールバックは指し先を前の版に戻すだけで、読者に届くまでの時間は**指し先のキャッシュの寿命（TTL、10 s を予定）**（§2.3）。
3. **速さの見込みと、その内訳（§3）**:

   | 構成 | 新しい分野の初回（依頼→公開） | 中身 |
   |---|---|---|
   | 今（KD、run 48398184430） | **690 s** | コードが known-good から変わっていたので promote が全表（288 s）、通常の release（101 s） |
   | **GitHub のまま最適化** | **約 450 s**／付属ファイルを公開の後に回せば **約 390 s** | promote が data-only（105 s）＋ fast-publish（53 s）。実測は同じ日の expand run 48401211951 |
   | Cloudflare | **約 200〜305 s** | ジョブの固定費が消え、ゲートと公開が短くなる |

   - 「GitHub のまま最適化」の約 450 s は、**コードの配備のときに known-good を記録すれば、コードのマージの後の最初の依頼も data-only の promote（105 s）になる**という前提に立つ（**要確認**、§3.2・§9）。前提が崩れると、マージ直後の 1 件目は今と同じ全表（288 s）になる。
   - 690 → 390 s の **約 300 s は移行しなくても GitHub で取れる**（data-only の経路を毎回通す・付属ファイルを公開の後へ）。**Cloudflare に移ったことで縮むのは残りの約 100〜190 s**（見込みの幅の端では 85 s）。「Cloudflare で 390 s 縮む」という前の版の書き方は誤りだった。
   - 5 分（300 s）は GitHub の最適化だけでは届かない（約 390 s）。届かせるには Cloudflare（約 200〜305 s）か、GitHub のままでも G1 の枠を 5 に（−75 s）を重ねる必要がある。S2 に上限の引き上げを頼むことは**しない**（オーナー判断 2026-12-13、D-56-8）。
   - したがって **移行のいちばんの理由は目的 (b)（運用を 1 か所に）**で、速さは「最後の 1〜3 分を詰める」寄与にとどまる。速さだけが目的なら、先に GitHub 側の最適化（§3.3）をやる方が安く早い。
4. **Cloudflare でも直らないもの**: arXiv HTML の 15 s 間隔（robots.txt の Crawl-delay、全マシン合算）と、S2 の鍵ごとの上限と S2 側の絞り（429）。G1（arXiv 枠 10 = 最大 150 s）が生成の下限になる。**S2 の 429 が嵐になる回（55 §2.1 では 136 s 止まった）は 5 分を超える**。同時に 2 件の新しい分野が来ると arXiv の 15 s を分け合うので、2 件目は 5 分を超える（§1.5）。**S2 の 429 はこちら側だけで扱う**（S2 への相談はしない、オーナー判断 2026-12-13、D-56-8）: 全体 Pacer で全呼び出し元の合算を鍵の上限以下に保つ、R2 の共有キャッシュで同じ要求を繰り返さない、1 件あたりの S2 の要求の数を減らす、そして arXiv の枠を下げる D-56-7 の規則で生成全体を短くする。p90 まで 5 分以内にできるかは、これらでどこまで 429 の待ちが減るかしだい（保証はできない、§3.6）。
5. **段階**: 0（S2・arXiv・OpenAlex の送信元の実験、無料）→ 1（全体 pacer、無料）→ 2（Workers Paid・R2、生成を影で動かし、凍結したキャッシュからのオフライン再生でバイト一致を確かめる）→ 3（ゲートと公開の形式、二重化で一致を確かめる）→ 4（新しい分野を Cloudflare 経路に切り替え）→ 5（残りの定期の仕事を移す）→ 6（D-56-15 をデータ用の別リポジトリに移し、GitHub の運用ワークフローを外す）。**計 約 32〜46 PR 日**（段階 3 は最初に取り込みの手順の design 57 を書いてレビューを通すので、いちばん重い）。各段は戻せる。**今の GitHub の経路は、切り替え後 30 日安定するまで残す**。段階 4 の後に G1=5 にしても中央値が 5 分を超えるなら、段階 5 に進まずオーナーに報告して止める（§4.2）。
6. **D-56-15 の b（App を本リポジトリに入れる）の期間**: 段階 3 から段階 6 で c に移るまで。PR 日の見積もり（段階 3・4 で 13〜19 PR 日）に、段階 4 の後の 30 日の安定の待ち（段階 5 の 7〜10 PR 日はこの間に進める）を足すと、**早くても段階 3 の開始から 2〜3 か月**。PR 日は暦の日ではないので、実際はもっと長くなりうる。**オーナーが c を確認しなければ b は期限なしに続き**、Worker が乗っ取られたときに `apps/**`・`packages/**` を書かれるリスクを受け入れ続けることになる（§6.1）。また b の間は Publisher の commit が `pages.yml` → `pages-release.yml` を起こし、Pages のロールバックと同じ列に並ぶので、**commit が続くと Pages のロールバックが待たされうる**。これを防ぐことを design 57 の要件にした（§2.4 I9）。
7. **費用**: 月 **約 $6〜8**（Workers Paid の $5 ＋込み枠を超えた分）。上限（1 日 40 件の依頼、各依頼に裏の rebuild が 1 本つく）まで使い切ると **約 $36**。Workers と Durable Objects には支払いの上限を設定できるが、**Containers と R2 は対象外**（§5.3）。オーナーがすること: Workers Paid への切り替えとカード登録（R2 にも必要）、GitHub App の作成、秘密の登録（`wrangler secret put`、本人が入力）、請求の通知の設定。

---

## 1. 目標の構成

### 1.1 図

```
 読者のブラウザ
   │ HTML/JS（今の Next.js 静的 export）           │ データ（themes/*.json など。_routes.json で限定）
   ▼                                                ▼
 Cloudflare Pages「paperpilot」（URL そのまま）     Pages Functions（同じ origin、データのパスだけ）
   画面と、ビルド時にデータを読むページ             → 指し先（TTL 10 s）→ 版の目録 → R2 の中身（sha256 名、不変）
   配備はコードのマージと、データ変更後の            │  セキュリティ・キャッシュのヘッダーは Function が付け直す
   まとめての再ビルド（GitHub の pages.yml）         ▲
                                                    │ 指し先の切り替え（公開）
 Worker「paperpilot-themes」（今の Hono）            │
   POST /api/themes → 入力検証・上限（今の QuotaCounter）→ その後で Workflow の instance を作る
   ▼                                                │
 Workflow「theme-build」（段取り。step ごとに再試行・step.sleep）
   1 受付記録 → 2 Container 起動・生成 → 3 ゲート（Container）→ 4 git に commit（Publisher）
   → 5 指し先の切り替え（Publisher DO）→ 6 公開後の全検査・付属ファイル・arXiv 40 の裏 rebuild・
     ビルド時のページの再ビルド依頼
   │                         ▲
   ▼                         │ 外への HTTPS は outbound intercept の Worker（鍵の付与・ホストの検査）
 Container「pipeline」（今の CLI・onnxruntime-node・q8 ONNX・Node 24・検査用の dev 依存）
   R2 からキャッシュと現在のデータを復元 → 生成 → 候補とゲートの結果を R2 へ
                             │ 送る前に予約（送ってよい時刻を受け取る）
 Durable Object「Pacer」（全体で 1 つ）: 予約制。quick を優先、裏の仕事は割合に上限
 Durable Object「Publisher」（1 つ）: 公開を 1 本の列にする・指し先と版の台帳（SQLite）・git からの取り込み
 R2（非公開バケット）: キャッシュ・候補・版（中身の sha256 名のファイル＋版の目録）
 Cron Triggers / Workflow schedules: watchdog・regen-retry・theme-feeds・collect・会議の見張り・
   突き合わせ・lighthouse/prod-e2e の起動（GitHub の schedule: をすべて置き換え）
                             │ bot commit（GitHub App、contents:write、workflows 権限なし。D-56-15）
                             ▼
 GitHub: 段階 3〜5 は本リポジトリの develop に直接 commit（監査の記録）。
   段階 5 の後はデータ用リポジトリ → 写しのワークフロー（data のパスだけ）→ develop の data
   コード・PR の CI（tests・e2e・lighthouse）・pages.yml（コードとビルドの配備）
```

### 1.2 部品ごとの置き場所

| 仕事 | 今 | 移行後 | 理由 |
|---|---|---|---|
| 画面（HTML/JS） | Pages（GitHub Actions の `pages.yml` が `wrangler pages deploy`） | **Pages のまま**。配備は GitHub の `pages.yml`（コードのマージ時と、データ変更後のまとめての再ビルド、D-56-5 ★b） | URL を変えない。テーマのページは JSON をクライアントで読むので、新しいテーマの JS のページは画面の配備なしで見える |
| ビルド時にデータを読むページ（§1.6） | data-only 公開でも promote の web build を配備（PUB-70・71） | **web build と Pages の配備が要る**。新しい分野の公開の後に裏で再ビルドを依頼（数分〜1 時間でまとめる）。会議の新規・作り直しは配備まで含めて公開 | sitemap・JS なしのページ・会議のページは HTML そのものにデータが入る |
| 公開データ（`data/published`、511 ファイル・120 MB） | git → Pages の配備に同梱 | **テーマの公開で変わるファイル**（`themes/<slug>/*`・`themes/themes-manifest.json`・`themes/_quality.json`・`lineage-quality-v1.json`）は **R2 の版**を Pages Functions（同じ origin）から配る。会議のデータなどは今どおり Pages の配備 | 新しい分野の公開のたびに配備しなくてよい（数秒で切り替え）。静的 assets を毎回配備し直す案は配備の権限を生成の経路に持たせることになり、版のずれも起きる |
| 依頼の受付・上限・重複排除 | Worker（今） | **Worker（今のまま）**。上限（QuotaCounter）を通ってから Workflow を作る（§4.3） | すでに動いている |
| 段取り（生成→検査→公開→後処理） | `theme-on-demand.yml` の jobs | **Workflows** | step ごとの再試行、wall time 無制限、`step.sleep`（最大 1 年）。Cron で起動もできる |
| 生成・検査の実行 | Actions の runner（Node 22＋tsx） | **Containers**（今の CLI を Docker の image に入れる） | 書き直し不要（55 §4.2 では Workers への移植は 15〜25 PR 日）。fs・onnxruntime-node・transformers.js がそのまま動く |
| 埋め込み | runner の q8 ONNX（`Xenova/bge-small-en-v1.5`） | **Container の中の同じ q8 ONNX**（モデルは image に入れる） | Workers AI の bge-small は精度・正規化が文書に無く、ベクトルはバイト一致しない（55 §4.1）。監査済みテーマの不変を守れない |
| キャッシュ（`data/state/lineage-cache` 55 MB、fetch cache、埋め込み） | git と Actions cache | **R2**（キーごとの小さなファイル、または run ごとの tar）。git への commit は 1 日 1 回まとめて（§2.2）。`seen_ids*.json` などの**状態**はキャッシュと分け、仕事ごとに引き渡す（§2.4 I10） | 全 run で共有できる。公開ごとの commit に入れると GitHub の書き込みの上限に当たる |
| 送信の間隔 | run ごとの pacer（run が重なると合算で超えうる、55 §4.4） | **Durable Object の Pacer 1 つ（予約制・優先レーン、§1.5）** | S2 規約（上限を超えない）と arXiv の「全マシン合算」を構造で守る |
| 公開の直列化 | promoter の git の CAS | **Durable Object の Publisher 1 つ** | 強い整合（KV は結果整合なので指し先には使わない） |
| 版の台帳 | git の履歴＋known-good の記録 | Publisher DO の SQLite ＋ R2 の版の目録 ＋ **git の commit（監査の記録）** | §2 |
| 定期実行 | Worker の Cron 1 本から GitHub を dispatch、`lighthouse.yml`・`prod-e2e.yml` は GitHub の `schedule:` | **Cron Triggers（Paid は 1,000 本/アカウント）と Workflow の schedules（100 本/アカウント）** | 曜日で分岐する工夫が要らなくなる |
| D1・KV・Queues・Vectorize・Workers AI | 使っていない | **使わない** | 状態は DO の SQLite、ファイルは R2 で足りる（55 §4.3・§7） |
| GitHub に残るもの | — | コード、PR の CI（`tests`・`e2e`・`lighthouse`）、**`pages.yml`（コードとビルドの配備）**、data の監査の記録（Publisher の bot commit。段階 3〜5 は develop に直接、段階 5 の後はデータ用の別リポジトリと写しの `data-mirror.yml`、D-56-15）、`prod-e2e`（Worker の Cron が dispatch）、`legacy-redirects.yml`、data の監査の履歴（bot commit） | コードの置き場、ブラウザを使う検査、web build |

### 1.3 Container の中身と動かし方

- image: Node 24・pnpm の lockfile どおりの依存（**検査に要る dev 依存を含む**: vitest・biome・TypeScript・Next.js の build。公開前のデータのテストと公開後の全検査を同じ image で流すため）・`apps/pipeline`・`apps/web`・`packages/*`・q8 ONNX のモデル（約 34 MB）。image の大きさは **約 1.5 GB の見込み（未確認）**。base image は digest で固定。
- 形: `standard-1`（1/2 vCPU・4 GiB・ディスク 8 GB）から始める。生成は通信待ちが大半で、CPU を増やしても上流の待ちは縮まない。公開後の全検査（web build・全テスト）が遅ければ、その step だけ `standard-2` の別の Container にする。**（#1036 で既定を `standard-3`（2 vCPU・8 GiB・16 GB）に変えた。同じ入力の A/B（#1033）で関門の時間が約 157 秒 → 約 75 秒。本文で `standard-1` を指せば元の大きさ。）**
- 入力: R2 から (1) 現在の版の `data/published` 一式（publish guard と品質表の作り直しに要る）と (2) キャッシュを復元。**git の checkout はしない**（コードは image、データは R2）。
- 出力: 候補・`--result-json`（G1 の打ち切りシグナルなど）・ゲートの結果を R2 に置き、Workflow に完了を知らせる。
- Container はいつでも止まりうる（ホストの再起動。公式 FAQ）。Workflow の step の再試行で起動し直し、キャッシュは段ごとに R2 へ書き出して途中から続けられるようにする。
- 終わったら Workflow が Container を明示的に止める。止め忘れに備えて無操作で眠るまでの時間（`setInactivityTimeout()`）を短く（1〜2 分）する。眠るまでの時間も課金される（§5.2）。**#816 で訂正**: `setInactivityTimeout` は「DO が非活動になってから Container を動かし続ける時間」で、DO は start の後すぐ非活動になるので、1〜2 分では生成の途中で止まる。PR4 では 90 分（1 run の上限）にして、同じ時刻の DO の alarm で `destroy()` する。CLI が終われば Container も終わるので、眠るまでの課金は残らない（§4.1 の PR4）。
- image のコードの版 = **配備済み（PR の CI と develop の tests を通った）commit**。image の tag と版の目録に commit SHA を記録する。今の「known-good からコードが変わっていたら全表を流す（KD の promote 288 s）」場合が、構造上起きなくなる（コードの検査はコードの配備のときに済んでいる）。

### 1.4 外への通信（outbound intercept）

- Container は `enableInternet: false` で起動し、外への HTTP(S) は Worker の outbound intercept だけを通す（公式: Handle outbound traffic）。許すホストは `api.semanticscholar.org`・`api.openalex.org`・`arxiv.org`（HTML）・`export.arxiv.org` など今の CLI が使うものだけ。
- **HTTPS の intercept には Cloudflare が起動時に作る一時的な CA**（`/etc/cloudflare/certs/cloudflare-containers-ca.crt`）を Container が信頼する必要がある。CA は実行時にしか無いので image には焼かず、entrypoint で読み込む。Node は自前の CA の束を使うので **`NODE_EXTRA_CA_CERTS` にこのファイルを指定**する。HTTPS の intercept は `start()` の前に登録する（公式）。
- **鍵を付ける handler の検査**（公式の注意）: intercept は TLS のサーバー名で振り分けるが、handler が見る URL は **Container が自由に書ける `Host` ヘッダー**から来る。だから handler は鍵を付ける前に `protocol === "https:"` と hostname が許可リストのものと一致することを確かめ、`fetch(..., { redirect: "manual" })` で転送する（転送先の 3xx に鍵がついて別のホストへ行かないように）。
- intercept の Worker が **S2・OpenAlex の鍵を付ける**（Container は鍵を持たない）。送信の間隔は Pacer の予約（§1.5）で守る。実装は `apps/api/src/egress/`（段階 2 の PR3、§4.1）。
- 段階 1 では同じ Pacer を GitHub の run からも使えるようにする（Worker の認証つきの端点）。Worker に届かないときは今の run ごとの pacer に戻る（今より速くは送らない）。

### 1.5 全体 Pacer: 予約制と優先レーン

全体で 1 つの列にすると、裏の仕事（arXiv 40 の rebuild・expand・regen・会議）が arXiv の 15 s 枠を先に取って、新しい分野の初回（quick）を待たせうる。arXiv 10 ページの quick の前に 40 ページの rebuild が並べば、quick は最大 600 s 待つ。これを防ぐ。

- **予約制（接続を保持しない）**: 呼び出し元（CLI）は送る前に Pacer に「次に送ってよい時刻」を聞き、Pacer は時刻と予約 ID を返すだけ。CLI は自分で待ってから送る。Pacer も intercept の Worker も、待っている間の接続を持たない（DO と Worker の時間を使わない）。
- **待ち時間は HTTP のタイムアウトに数えない**: 今の CLI は要求ごとに 10〜15 s の `AbortSignal.timeout` を使う（例: `collect/signals/*`）。待ちを intercept の中でやると、列の待ちだけでタイムアウトする。予約制なら、CLI の待ちが終わってからタイムアウトの時計が動く。intercept は予約 ID を確かめて転送するだけで、予約より早い要求は 429 相当で返す（CLI は予約を取り直す）。
- **使われなかった予約**: 予約には期限（予定時刻＋数秒）をつける。期限内に使われなければ「送った」とみなして枠は戻さない（安全側。間隔が縮むことはない）。予定時刻の前なら CLI が取り消して枠を返せる（Container が止まったときは Workflow が取り消す）。
- **優先レーン**: レーンは quick（新しい分野の初回、公開済みテーマの再依頼）と background（rebuild・expand・regen・会議・collect）の 2 つ。
  - background は先の予約を **1 件までしか持てない**。
  - **quick は、まだ使われていない background の予約を予定時刻の前に横取りできる**。横取りされた background の予約 ID は無効になり（intercept が「取り直し」で返す）、background は次の空きを取り直す。これで quick の待ちは「最後に実際に送った時刻から 1 間隔（arXiv は 16.5 s、下の「猶予」を参照）」以内に収まる（横取りが無いと、background が次の枠を予約した直後に来た quick は、その次の枠まで最大約 2 間隔待つ）。段階 1 の受け入れ条件 (2)（quick の arXiv の待ち ≤ 1 間隔 = 16.5 s）はこの横取りを前提にする。
  - quick が動いている間、background の割合に上限をつける: arXiv は background を止める（quick の 10 ページを先に）。S2 は **初期値 4 回に 1 回まで**。この 1/4 でも quick の S2 の段が遅くなりうるので、**値は段階 1 の測定で決める**（background ありとなしで quick の S2 の段の時間を比べ、差が 10 s を超えるなら割合を下げる。0 = quick の間は S2 も止める、まで）。
  - quick 同士は先着順。同時に 2 件の新しい分野が来ると arXiv は 10＋10 ページ × 15 s = 300 s を分け合うので、**2 件目は 5 分を超える**（これは今の GitHub でも同じで、今は run ごとの pacer なので合算の間隔を超えうる）。
- **段階 1（intercept が無い間）の送り方**（PR1 #745 の Opus レビューで必須とされた点、#742）: GitHub の run は自分で直接送るので、横取りされた background がそのまま送ると quick と同時に送ってしまう（arXiv の Crawl-delay を破る）。そこで次の約束にする。
  - **待ちは `waitMs`（DO の時計で測った値）を手元の時計で待つ**。絶対時刻の `notBefore` までは待たない（2 つの時計はずれる）。
  - **猶予**（PR2b で直した。#742 の PR2 レビュー）: 遅れは **reserve の要求を出す前から**測る（「reserve を出してからの手元の経過時間 − `waitMs`」）。DO は要求の途中のどこかで `waitMs` を計算するので、返事が届くまでの時間も遅れに数える（安全側）。遅れが猶予（**S2 150 ms・arXiv 1 s**）を超えたら（返事が遅れた、またはイベントループが止まっていた）、送らずに取り消して予約し直す。遅れて送ると、次の枠との実際の間隔が縮むため。DO の間隔は「上限＋猶予」以上にしてあるので、猶予ぎりぎりで送っても実際の間隔は上限を下回らない: **arXiv は 16.5 s**（16.5 − 1 = 15.5 s ≥ Crawl-delay 15 s）、**S2 は 1250 ms のまま**（1250 − 150 = 1100 ms ≥ 1 秒 1 回＋余裕 100 ms。S2 の量は変わらない）。両方の不等式を `apps/api/test/lib/pacer.test.ts` で pipeline の定数（`ARXIV_CRAWL_DELAY_MS`・`PACER_GRACE_*_MS`）から確かめる。reserve の往復が常に 150 ms を超える環境だと S2 は取り直しを繰り返すので、PR2c で続けて 15 回外したら「Pacer が遅い」として今の pacer に戻す（下の「上限」）。PR3 で往復の時間を測り、超えるなら grace 250 ms・間隔 1350 ms に替える。arXiv は run ごとの pacer も 15 s を守り続ける（run の中の間隔は今と同じ）。
  - **background は `commit` を「確保」として使う**: 予定時刻に `commit` を呼び、**200 のときだけ送る**。409 `preempted`（quick に横取りされた）・409 `too_early`・404（期限切れ）なら送らずに予約し直す。横取りは「予定時刻の前」、確保は「予定時刻の後」にしか成り立たず、どちらも DO の中で原子的に行うので、確保した枠が後から横取りされることは無い。確保の時刻が次の枠の起点になるので、間隔は広がる方にしか動かない。**`waitMs` が 0 の予約は commit しない**（予定時刻を過ぎているので横取りされない。横取りは予定時刻の前だけ）。
  - **commit の返事の後にも遅れを確かめる**（PR2c）: commit の 200 が届いた時点で、もう一度「reserve を出してからの経過 − `waitMs`」が猶予以内かを見る。超えていたら送らずに予約し直す（確保した枠は DO で「送った」と数えられたまま。取り消せないので、間隔は広がる方にしか動かない）。
  - **猶予を外した取り直しには上限がある**（PR2c）: 429 も横取りも無いまま、続けて **15 回**（`PACER_GRACE_MISS_LIMIT`、レビューの 10〜20 の中）猶予を外したら、「Pacer が遅い」（往復が遅い・イベントループが詰まる runner）として、届かないときと同じく run の残りを今の pacer だけで続ける（ログ 1 回、token は出さない）。429・横取り・too_early・期限切れ、それと実際に送れた枠で数え直す（429 と横取りは Pacer の混雑で、混雑では切らない）。PR3 で runner→DO の往復を測り、p99 が大きければ grace 250 ms・間隔 1350 ms に替える。
  - **#766 で直したこと（段階 1 PR3 の測定で 2 本の background が livelock した、2026-12-20）**: 上の PR2b・PR2c の猶予の測り方では、background の S2 の枠は reserve＋commit の往復（≒280 ms、runner→DO の往復は p50 140 ms・最大 296 ms）がいつも猶予 150 ms を超え、もう一方の run の `background_busy` の 429 が「15 回で切る」の数え上げを 0 に戻したので、2 本とも S2 を 1 件も送れなかった。今の約束（上の PR2b・PR2c の箇条のうち、ここと食い違うところはここが優先）:
    - **間隔と猶予**: S2 は DO の間隔 **1400 ms**・猶予 **300 ms**、arXiv は 16.5 s・1 s のまま。DO の `PACER_MIN_GAP_MS`（S2 1100 ms = 1 秒 1 回＋100 ms、arXiv 15.5 s = Crawl-delay＋500 ms）に対し「間隔 − 猶予 ≥ 最小の間隔」をテストで固定。client は猶予を「返事の `intervalMs` − 最小の間隔」で頭打ちにするので、古い DO（1250 ms）相手でも 150 ms に戻る。run ごとの S2 の pacer は 1250 ms のまま（Pacer が off なら何も変わらない）。
    - **commit した枠の遅れは commit を出す前から測る**: DO は後の予約を確保の時刻から数えるので、commit の 200 に `sendWithinMs`（確保の後にまだ送ってよい時間 = min(この枠より後の予約の notBefore, この枠の末尾か確保の時刻の遅い方 ＋ 間隔) − 最小の間隔 − 今）を付け、client は「commit を出してからの経過 ≤ `sendWithinMs`」のときだけ送る。reserve の往復は数えない。`sendWithinMs` の無い古い DO では PR2c の測り方のまま。
    - **確保の前の枠を削らない**: 予定時刻が来ても確保されていない background の枠は、確保が来るまで background の枠のまま（他の background は `background_busy`、200 ms 後に取り直し。持ち主が来なければ期限切れの 5 s まで）。その間に取る予約は「その枠の予定時刻 ＋ 200 ms（S2 だけ、`PACER_CLAIM_ALLOWANCE_MS`）」か「今」の遅い方から数える。これで確保した側は 300 ms 前後の送れる幅を持つ。arXiv は幅が 1 s あるので足さない（quick の arXiv の待ちは 1 間隔のまま）。
    - **background は先に断られた run から順に**（`background_turn`）: 2 本の background が同じ枠を取り合って片方が待たされ続けないように、DO が断った run を覚え（資源ごとに 16 件まで、戻る予定＋2 s を過ぎたら忘れる）、先に断られた run に次の枠を渡す。
    - **猶予を外し続けても Pacer を切らない**: Pacer が答えている間は他の run も Pacer を使っているので、どんな間隔で自分の pacer に戻っても他の run との間隔は保証できない。そこで続けて 15 回外したら（数え直すのは実際に送れたときだけ。429 と横取りは数えも戻しもしない）**幅の広い枠**（reserve の `span` 2、さらに 15 回で 4）を頼む。span の枠は後ろに span − 1 個の空きを持つので、(span − 1) × 間隔だけ遅れて送っても間隔は保たれる。古い DO は `span` を返さないので 1 のまま（安全側）。1 回の acquire で使えない枠が 50 回続いたら、警告 1 回のあと 5 s に 1 回だけ予約する（Worker の 1 日の量を守る。livelock では 1 本 1.1 件/s ≒ 9.9 万件/日だった）。
    - **（#768 で廃止。下の (b) の保守的な fallback は 1 組の間隔を守れないので、今は fail closed。下の「#768 の Opus レビューで直したこと」の L1・C5 を見る）** 今の pacer に戻る（fallback）のは Pacer が無いときだけ、そして戻り方を 2 つに分けた: (a) reserve の 404（`PACER_ENABLED` を消した kill switch）は今までどおり run ごとの pacer だけ（どの run も同じ 404 を受けるので、全体の間隔に残る run は無い。切った時点で予約済みの 1 枠だけ）。(b) それ以外（届かない・時間切れ・5xx を 5 回まで 1/2/4/8 s おきに試した後、401/403、約束を外れた返事）は、他の run がまだ Pacer を使っているかもしれないので、その run の送信を **S2 は 3 × 1.4 s = 4.2 s、arXiv は 10 × 16.5 s = 165 s 以上**あけ、最後の送信から数える（切り替えでまとめて送らない）。これでも 2 つの run の 1 組ごとの間隔は保証できない（手元だけでは不可能）が、Pacer の流れが埋まっていても合計の平均は上限以内（S2 1/1.4 + 1/4.2 = 0.95 回/s、arXiv 1/16.5 + 1/165 = 1/15 回/s）。ログ 1 回と stats の行（`fallback_sends`）で見える。
    - **証明（DO の時計で、commit の遅れを含む）**: quick と commit しない枠は送信が [nb, nb＋猶予]、commit した枠は [確保, 確保＋`sendWithinMs`] にあり、どちらも次の枠の nb より最小の間隔以上前。後の枠は nb ≥ 前の枠の末尾（確保の時刻を含む）＋間隔。だから全 client の送信の間隔 ≥ S2 1100 ms・arXiv 15.5 s。`apps/pipeline/test/lineage/shared/pacerSimulation766.test.ts` は本物の client と DO の規則を 1 つの仮想の時計で動かし（往復 p50 140 ms・裾 300 ms・揺れ、runner ごとに時計のずれ）、background 2 本＋quick 1 本で、全員が送り切ること、S2 の自分の送信の間が 25 s 未満（quick の間は 4 枠に 1 枠を 2 本で分ける）、送信の間隔 ≥ 最小の間隔、S2 に届く時刻の間隔 ≥ 1000 ms、quick の arXiv の待ち ≤ 1 間隔、送信 1 件あたりの Worker の要求 < 4 を確かめる（往復の遅い runner は span 2 に広げて進む場合も）。
    - **egress の `consume`（#758、#765）との関係**: commit は `commit(state, id, now, config, { consume })`。200 には毎回 `firstClaim`（#765）と `sendWithinMs` が付く。consume も最初の commit と同じく `committedAt` を入れるので、`needsClaim` の枠の確保になる（他の background の待ちが解ける）。**最初の consume は anchor をその時刻へ動かす**（レビューの提案を採用）: egress は consume の直後に送るので、それが本当の送信の時刻。後の予約はそこから数え、間隔は広がる方にしか動かない。自分の consume で動いた anchor は自分の `sendWithinMs` を削らない（自分の確保の時刻 = max(commit, consume) と比べる）。PR4 では consume の `sendWithinMs` が負なら送らないようにする。
    - `pacer-measure.yml`: CLI は SIGINT/SIGTERM でも `global pacer stats:` の行を書く。build には 120 分の自分の締め切り（`timeout`、cancel の信号も CLI へ渡す）、job の `timeout-minutes` は 150、stderr を artifact に残し、always の step で stats の行を出す。
- **#768 の Opus レビュー（FAIL）で直したこと（2026-12-20、同じブランチ `fix/766-pacer-livelock` の追加のコミット）**: 上の #766 の箇条と食い違うところはここが優先。
    - **L1（必須）: 壊れた Pacer では送らない（fail closed）**: #766 の「保守的な fallback」（S2 4.2 s・arXiv 165 s ごとに自分の時計で送る）は、Pacer に残る run の送信と 1 組の間隔が 0 ms になりうる（fallback した 2 本＋Pacer の 1 本で平均 1.19 回/s > 1、arXiv も同じ）。そこで kill switch 以外（届かない・時間切れ・5xx を 5 回試した後、401/403、約束を外れた返事、commit の 5xx）では、**その資源には 1 件も送らず**、`PACER_CLOSED_REPROBE_MS` = **45 s ごとに reserve を 1 回だけ**（再試行なし、同じ資源の同時の呼び出しは 1 つの試しを待つ）送り、答えが返ればその枠をいつもどおり使って再開する。戻らなければ step の `timeout-minutes` で run が終わる。始まり・5 分ごと・終わりにログ 1 行、stats の行に `probes`・`closed_wait_s`。S2 が閉じても arXiv は止めない（資源ごと）。
    - **L2: span と猶予外れの数え上げは資源ごと**: S2 の外れで arXiv の枠が広がらず、arXiv の送信で S2 の数え上げが戻らない（テストで固定）。
    - **L3: arXiv は広げない（選んだ案と証明）**: client は arXiv に `span` を頼まず、DO も arXiv の `span` を 1 に丸めて返す（`PACER_MAX_SPAN_BY_RESOURCE`）。だから arXiv の枠の末尾は notBefore と同じで、quick の arXiv の枠は「最後の枠（確保を含む）＋間隔」か、横取りした background の枠の時刻。background は quick の間は arXiv を取れず、保留中の background の枠は 1 つだけ（横取りされる）ので、**ほかの quick が先に並んでいなければ quick の arXiv の待ち ≤ 1 間隔（16.5 s）**。もう 1 つの案（quick が background の span の後ろの空きを飛ばす）は、空きを前提に遅れて送る background とぶつかるので取らない。arXiv の猶予は 1 s あり往復（≤ 300 ms）より十分広いので、広げる必要もない（外れ続けたら下の絞りだけ）。
    - **C5（有効化・停止の途中）: kill switch でも 120 s ごとに確かめる**: 404 の run は今の pacer で続けるが、プロセスの残り全部ではなく、`PACER_KILL_REPROBE_MS` = **120 s ごとに reserve を 1 回**送り、200（または Pacer の 429）が返れば全体の Pacer に戻る。切り替えの前後で run の中の間隔を保つ: (a) 今の pacer → 全体: 試しの reserve は、その run の最後の自分の送信から Pacer の間隔（S2 1600 ms・arXiv 16.5 s）たってから出す（全体の枠は reserve の要求より後なので、その間隔以上あく）。(b) 全体 → 今の pacer（途中の 404）: 最初の自分の送信は最後の全体の送信から 1 間隔待つ。commit の素の 404（route が消えた）も kill switch として扱う。試しが 5xx などで答えないときは今の pacer のまま（最後に答えた Pacer は off だったので、ほかの run も今の pacer）。**別の run との間隔は切り替えの瞬間には保証できない**ので、下の「再び有効にする条件」で防ぐ。
    - **S2 の最小の間隔を 1100 → 1300 ms、間隔 1400 → 1600 ms（猶予 300 ms のまま）**: Pacer が守るのは「送信」の間隔で、S2 が数えるのは「届いた」時刻。接続が冷えた runner（undici は 4 s 使わない socket を閉じる。background は順番待ちでそれより長く空くことが多い）は DNS＋TCP＋TLS 1.3（S2 まで往復 2 回分、GitHub の米国の runner から ≤ 約 200 ms）を払うので、前の送信が冷えていると次の run の（温かい）送信との間が縮む。keep-alive は順番待ちの間に保てないので、間隔を広げる方を選んだ（冷えた接続 ≈ 200 ms ＋片道の揺れ ≈ 100 ms = 300 ms の余裕）。S2 の流れは 0.714 → 0.625 回/s（−12.5 %）。
    - **429 と Worker の要求の量**: Pacer の JSON の `error` が無い 429（Cloudflare の 1027 のページなど）は **60 s 以上**待つ。Pacer の 429 が 1 回の acquire で 10 回続いたら、次からは 1 s 以上あける（DO の待ち人の余裕 2 s の中なので順番は失わない）。commit の 429 はその枠を使わず、待って予約し直す。使えない枠が 50 回続いた後の絞りは 5 → 10 → 20 → 30 s（以後 30 s）。DO は順番待ちの k 番目の background に「k 間隔より前に戻っても無駄」と答える（`background_busy`・`background_turn` の `retryAfterMs` に k × 間隔を足す）: background 4 本の sim で Worker の要求は送信 1 件あたり 7.4 → 4.5 件、終わる時刻は同じ。待ち人の表が満杯（16）のときは新しく来た run を入れない（先頭を捨てていたのを直した）。
    - **stats の行**: 資源ごとの Worker の要求（`req_s2`・`req_arxiv`）とその run の速さで 1 日続けたときの見込み（`req_per_day_s2`・`req_per_day_arxiv`）、`mode_s2`・`mode_arxiv`（global / own / closed）、`own_sends`、`switch_wait_s`、`foreign_429`、`span_s2`・`span_arxiv`。#766 の `fallback_sends`・`fallback_wait_s` は無くなった。
    - **間隔の証明（更新）**: (i) Pacer に答える状態の run は DO の枠でしか送らない（quick と commit しない枠は [nb, nb＋猶予]、commit した枠は [確保, 確保＋`sendWithinMs`]、どちらも次の枠の nb より最小の間隔以上前。後の枠の nb ≥ 前の枠の末尾と確保の時刻＋間隔）。(ii) **Pacer が壊れた run は何も送らない**（L1）ので、(i) の送信の集まりに入らない送信は kill switch のときだけ。(iii) kill switch のときは route が全員に 404 を返すので、全体の間隔に残る run は無い（切った時点で予約済みの枠だけ。それも run の中では次の自分の送信まで 1 間隔あける）。よって全 client の全体の送信の間隔 ≥ **S2 1300 ms・arXiv 15.5 s**（DO の時計、送信の時点）で、S2 に届く時刻（片道の揺れと冷えた接続の分を引いて）≥ 1000 ms、arXiv ≥ 15 s。(iv) DO の追い出し・再起動: DO は返事の前に毎回 state を保存するので、作り直した DO（`blockConcurrencyWhile` で読み直す）は同じ台帳から続ける。再起動の間の 5xx は client の再試行か fail closed で、送信は増えない。
    - **sim に足したもの**（`pacerSimulation766.test.ts`、すべて本物の client と DO の規則）: 冷えた接続の届く時刻（最後の S2 の送信から 4 s 超なら 2 往復＋DNS を足す）。3 本のうち 2 本が数分間 5xx・時間切れで fail closed（その間その run の送信 0 件、Pacer に戻る、組の間隔 S2 ≥ 1300 ms（届く時刻 ≥ 1000 ms）・arXiv ≥ 15.5 s（15 s））。3 % の呼び出しが無作為に 5xx・時間切れ（時間切れの半分は DO に届いている）。DO の追い出し 2 回（state を structuredClone で戻し、3 s・8 s の 503）。background 4 本（先に断られた順で全員が進む、送信 1 件あたりの要求 < 5）。kill switch を途中で切って戻す（404 の間は今の pacer、戻って 120 s 以内に全員が全体へ、run の中の切り替えの間隔 ≥ 1 間隔、全体の送信同士は最小の間隔以上）。結果（seed ごと、送信の時点 / 届く時刻の最小の間隔）: 2 本＋quick で S2 1499〜1531 / 1305〜1403 ms、arXiv 16.4 s 以上、quick の arXiv の待ちの最大 3.3 s、送信 1 件あたりの要求 3.4。fail closed で S2 1523・1530 / 1420・1424 ms。
- **#769（#768 の再レビューの追加の指摘。Pacer を再び有効にする前の守り、2026-12-20）**: 上の #768 の箇条と食い違うところはここが優先。
    - **b2: run の中の全体 → 今の pacer は、送信中の全体の枠も待つ**: 同じ run の別の呼び出しが、予約済みの全体の枠を持ったまま待っている（または reserve の返事を待っている）ときに、ある呼び出しが kill switch の 404 を受けることがある。#768 は「最後に使った全体の枠から 1 間隔」だけを待ったので、B が今の pacer で 1250 ms に送り、A がその後に全体の枠で 3000 ms に送る（そして B の pacer の次の送信が A の枠の約 500 ms 前に来る）ことがありえた。今は資源ごとに送信中の全体の acquire を数え（`inFlight`）、渡された枠を送れる最後の時刻（手元の時計の notBefore＋許容の遅れ、commit した枠は確保＋`sendWithinMs`）を覚える。今の pacer の最初の送信は、送信中が 0 になり、その時刻（と最後の全体の送信の遅い方）から 1 間隔たってから（待ちの間に試しが全体で送ったらもう一度数える）。stats の行に `in_flight_waits`。テスト: `pacerInFlight769.test.ts`（その例そのもの: B は 4900 ms、#769 の前の client では 1000 ms。本物の DO の規則で 2 本 × 同時 3 呼び出し、kill switch を 2 回切って戻す: run の中の全体と今の pacer の送信はどの組も ≥ 1600 ms。#769 の前の client では 35 ms）。 **#771（CX2、#770 のレビュー）**: 今の pacer の送信は、送信中の acquire を待った後と間隔を待った後のたびに資源のモードを確かめ直し、`own` でなくなっていれば（待つ間に別の呼び出しの答えで global に戻った、または closed になった）送らずに acquire のループに戻って全体の枠を取る。前は global に戻った後も今の pacer で送りえた（どの run の Pacer の枠にも数えられない送信）うえ、全体の acquire が続くと待ちが終わらなかった。テスト: `pacerFollowups771.test.ts`（#771 の前の client では落ちる）。
    - **決まった設定の誤りでは run を早く終える（終了コード 8、`EXIT_PACER_FATAL`）**: (1) Pacer の 401/403（`PAPERPILOT_PACER_TOKEN` が Worker の `PACER_TOKEN` と違う）は、その場で。(2) 429 `client_outdated`（Pacer の方が新しい、下）も、その場で。(3) fail closed（L1）と Pacer の JSON の無い 429 には上限を付けた: 資源ごとに **10 分**（`PACER_UNANSWERED_MAX_MS`）Pacer の正しい答えが 1 回も無ければ、その後の最初の失敗した試しで終える（45 s ごとの試しなので 10〜10.75 分）。Pacer の 429（混雑）は答えなので数えない（1 時間続いても終えない。テストで固定）。(4)（#771）reserve は答えるが commit が失敗し続ける（5xx・届かないを 5 回試した後、または約束を外れた答え）と、資源は closed → 答えた reserve で global → commit の失敗で closed を繰り返し、(3) の 10 分は答えた reserve のたびに 0 に戻るので終わらなかった。そこで「commit の失敗の続き」を数える: 最初に commit が失敗した時刻から、台帳が答えた commit（200・409・404 `unknown_or_expired`）も使った枠も無いまま **10 分**（同じ `PACER_UNANSWERED_MAX_MS`）たち、その間の失敗が **3 回以上**（`PACER_COMMIT_FAILS_MIN`）なら、その境を越えた失敗した commit で終える（1 回の繰り返しは commit の再試行 15 s＋closed の 45 s ほどなので 10〜11.5 分）。Pacer の 429（混雑）は数えも 0 に戻しもせず、そもそも closed にしないので、混雑で止まることはない。commit の一時的な障害が 2 回、間に長い混雑を挟んで起きただけでは終えない（3 回の下限。テストで固定）。kill switch（今の pacer へ）も数えを 0 に戻す。(5)（#771）401/403 の本文が JSON のオブジェクトでなければ（Worker は必ず JSON で答えるので、WAF・bot の規則など Worker の前で止められた）、理由を token の違いではなく `blocked in front of the Worker (not a Pacer answer)` と出す（終了コード 8 は同じ）。終わり方は `pacerClientFromEnv` の `onFatal`: `::error::global pacer: <理由> (exit 8; …)` を 1 行（URL・token は出さない）書いて `process.exit(8)`（`exit` のハンドラが stats の行を書く）。その時点まで Pacer なしで送ったものは無い。**workflow での見え方**: theme-on-demand は生成の step が `set -e` で失敗し、promote・release が飛ばされ（公開済みのデータはそのまま）、run の結論が `failure` になる。Worker の run-status（`apps/api/src/lib/run-status.ts`）がそれを画面に返すので、依頼は 40 分の timeout まで「生成中」で待たずに数分で「失敗」と見える。regen-themes・conference-lineage-regen・collect-weekly の繰り返しは、最初の終了コード 8 で止めて step を失敗にする（残りの 1 件ごとに 10 分かけない。その run のものは何も package・promote しない）。テスト: `pacerGuards769.test.ts`、`test/workflows/r769-pacer-fatal-exit.test.ts`、`pacerFollowups771.test.ts`（(4)・(5)）。**オーナーの判断待ち（#771、実装しない）**: collect-weekly が終了コード 8 で止まったとき、それまでに集め終えた分（途中までの結果）を package するか。今は何も package しない（その run のものは捨て、次の週の run が全部やり直す）。package するなら、Pacer なしで送ったものは無いので間隔の面では安全だが、途中の結果が公開の形として正しいかを別に確かめる必要がある。
    - **古い client の締め出し**: 新しい client は reserve・commit・cancel に protocol の欄 `v: 2`（`PACER_PROTOCOL_VERSION`、DO と同じ値をテストで固定）を付ける。DO は `v` が 2 未満（無い）reserve に、台帳に触る前に **429 `{error: "client_outdated", retryAfterMs: 600000}`**（`Retry-After: 600`）を返す。枠も待ち人の場所も作らず、何も保存しない。commit・cancel には `v` を求めない（古い client は枠を得ないので commit まで来ない。egress の consume（#758）は DO を直接呼ぶ）。`v` の形が壊れていれば 400（送るのは新しい client だけ）。**429 を選んだ理由（git の履歴で確かめた）**: `pacerClient.ts` の版のうち、PR2b（9d2b6e60）以後のすべて（PR2c 4bfa99d0、#756 fa57f6b3、#768 dcc83f98）は、429 を Pacer の混雑として待って予約し直すだけで、429 では Pacer を離れず送らない（#768 は JSON の `error` のある 429 で `retryAfterMs` を待つ）。400 などの他の答えでは、#768 より前の版は今の pacer に戻って送るので使えない。**PR2（#751、5566761b）の版だけは 429 の待ちが合計 15 分を超えると今の pacer に戻る**が、その版で Pacer の env を渡す run は 1 件も無い（develop の c6b43fba・392ae847 で走ったのは tests・e2e だけ、2026-12-20 に Actions の run を確かめた）ので re-run では起きない。起きうるのはその版の client を持つブランチでの新しい dispatch だけで、下の「再び有効にする条件」(d) の走査（origin のすべてのブランチに `PACER_MAX_BACKOFF_MS = 15` が無いこと）で防ぐ（#771 で直した: 前の版は「`feat/742-stage1-pacer-client` が origin に残っている」と書いたが、そのブランチはもう消えている。もう 1 本の危ないブランチ `fix/750-groq-free-plan-pacing` も 2026-12-20 に origin に無いことを確かめた。ブランチ名の一覧ではなく中身の走査を条件にする）。テスト: 実際に re-run で戻りうる 2 つの版（#756・#768）をそのまま写した `fixtures/legacyPacerClient{756,768}.ts` を本物の DO の規則に 40 分（step の timeout）つなぎ、quick・background とも送信 0 件・Pacer を離れない・Worker の要求 ≤ 5 件、同時に動く今の client は 200 件を送り切る。新しい client が `client_outdated` を受けたら終了コード 8（上）。
    - **kill switch の 120 s ごとの確かめ直しは多重の守り（defence in depth）にすぎない**: 120 s ごとの試しは「止めた Pacer が戻ったら全体に戻る」ための仕組みで、有効にした瞬間に今の pacer で動いている run と Pacer の run の間隔（最大 120 s 並ぶ）は保証しない。別の run との間隔は、下の「再び有効にする条件」（動いている run が 0 件）だけが守る。この仕組みに頼って条件を緩めない。
    - **Workers のプランと要求の量**: Worker `paperpilot-themes` は **Workers Free**（1 日 10 万要求、`/api/themes` などの本番の端点と共有）。Pacer の要求は background の 1 送信あたり 2 件（reserve＋commit）、quick 1 件、`client_outdated` の古い run は 10 分に 1 件。測定の run では stats の行の **`req_per_day_s2`・`req_per_day_arxiv` を必ず読み**、全 run の合計の見込みが 10 万/日に近づかないことを確かめる（#766 の livelock では 1 本で約 9.9 万/日）。
  - **quick は `commit` しない**（横取りされないので要らない）。Free の Workers は 1 日 10 万リクエストで、本番の `/api/themes` と同じ枠を使う。S2 が飽和すると予約だけで約 6.9 万/日、全部に commit をつけると約 13.8 万/日になりうるので、commit は background の確保だけにする。1 日の量は PR3 で測る。
  - **429**（`queue_full`・`background_busy`・`background_blocked`・`background_share`・`background_turn`）は `retryAfterMs`（無ければ `Retry-After`）だけ待って予約し直す（#768: Pacer の JSON の無い 429 は 60 s 以上、10 回続いたら 1 s 以上）。**429 の待ちや、横取り・too_early・期限切れによる取り直しが何回続いても Pacer を切らない**（PR2b。切ると、その run だけが他の run の横で送ってしまう。猶予を外し続ける場合だけは上の上限で切る）。待ちの上限は workflow の step の `timeout-minutes` で、429 の待ちが 5 分たまるごと・取り直し 20 回ごとにログを 1 行出す。Pacer がおかしくて待ち続けるときは、Worker の `PACER_ENABLED` を外せば 404 で全 run が今の pacer に戻る。
  - **（#768 で置き換え: 下は PR2 の当時の規則。今は「#768 の Opus レビューで直したこと」の L1・C5 のとおり、今の pacer に戻るのは kill switch の 404 だけで 120 s ごとに確かめ直し、それ以外は fail closed）** Pacer を切る（その run＝プロセスの残りを今の run ごとの pacer だけで続ける、ログは 1 回）のは、Pacer が無いときだけ: 届かない・時間切れ（1 回 5 s）・5xx・reserve の 404（`PACER_ENABLED` が off）・401/403（token）、約束を外れた返事（それ以外の 4xx、形の壊れた本文）、それと猶予を続けて 15 回外す遅い runner（PR2c）。Pacer の呼び出しは redirect を追わない（`redirect: "error"`。token を別の origin に送らない。redirect は届かない扱い）。
  - 要求の HTTP のタイムアウトは、予約の待ちが終わってから始まる（待ちの後に fetch を呼ぶ）。`requestWithRetry` を使う呼び出し（種の検索・collect）では、待ちを全体の締め切り（`overallDeadlineMs`）にも数えない（`withPacerGate` が `now` から待ちの分を引く）。PR2c: 引くのは呼び出しごとの自分の待ちだけで、同じ deps を共有する呼び出しの待ちが重なっても 1 回分（和集合）しか引かない（`now` は戻らない）。種の検索では、Pacer の待ちで再試行の予算（`overallDeadlineMs`、既定は timeout × 3）より実際の時間が長くなったとき、ログを 1 行出す。
  - arXiv の run ごとの pacer（`ArxivPacer`）は、全体の枠を待つ間も自分の鍵を持ったままなので、その間に来た demand（今判定する要求）は待たされる。PR2b で、枠が来たときに demand が待っていれば、先読み（prefetch）は送らずにその枠を demand に渡す（同じ tick で送るので遅れない。50 ms を過ぎた枠は使わない）。取り消された ticket の枠も次の要求に渡す。列で待つ間に取り消された demand に渡した枠も、先読みがそのまま使う（gate を 2 回待たない。gate の回数 = 送った数、PR2c でテスト）。
  - **`arxiv` の資源は arxiv.org の HTML（`ArxivHtmlContextSource`、`processArxivPacer()` を通るもの）だけ**。collect の arXiv の source（`export.arxiv.org` の API、run ごとの `delay_seconds`）は Pacer を通らない（別のホストで別の規則）。
  - **S2 の呼び出しで Pacer を通るもの**（PR2・PR2b）: `S2CitationSource`（参照・被引用の一覧、`pace()` を共有する #560 の要旨の補完と #562 の被引用数）、種の検索（`discoverSeeds` の `paper/search`・`paper/batch`、`requestWithRetry` の再試行も 1 回ずつ）、collect-weekly の collector（S2 の source、citation・author の signal）。
  - **Pacer の外に残る S2 の呼び出し**（PR2c で書き直した。#753 のレビュー）: 自動の run の中では、テーマの生成の `fetchRelated` の S2 の経路（S2 の ID の節点の参照・被引用、survey の参照）と、会議の `buildLineage.ts` の `fetchPaperByArxiv`。どちらも `shared/fetchRelated.ts` の `s2Get` で送り、**鍵（`x-api-key`）をつけない**（認証なしの共有枠、`S2_RATE_DELAY_MS` = 3.5 s 間隔）。鍵の「1 秒 1 回」の合計には入らないので、Pacer に通さなくても鍵の約束は破れない（認証なしの枠の 429 は今どおり各呼び出しの後退で扱う）。手で動かす CLI のうち `catalog/resolveAbstractReplacementsCli.ts`・`lineage/eval/apiRelationsCli.ts` も鍵なしで、`lineage/quality/auditDraft.ts` は S2 に送らない（リンクを作るだけ）。**鍵を使う CLI（テーマの `lineage/theme/cli.ts`、会議の `buildLineageCli.ts`・`editionLineageCli.ts`）を手で動かすときは、Pacer の env（`PAPERPILOT_PACER_URL`・`_TOKEN`）を渡すか、生成の workflow が動いていない時間に流す**（env なしでは Pacer の外なので、同時に流すと鍵の上限を超えうる）。
  - 取り消しの墓標（409 で理由を返すための記録）は資源ごとに 256 件まで（古い順に捨てる）。
- 段階 1 で GitHub の run に入れ、段階 4 の受け入れに同時の依頼を含める（§4）。

### 1.6 data-only でないもの（web build と配備が要るもの）

R2 から配るのは「クライアントの JS が実行時に読む JSON」だけ。次のものは **ビルド時にデータを読んで HTML に入れる**ので、データが変わったら web build と Pages の配備が要る。

| もの | どこでデータを読むか | 移行後の扱い |
|---|---|---|
| 会議のページ（`apps/web/app/[conf]/**`、`generateStaticParams`） | ビルド時に `conferences.json`・会議ごとの JSON | 会議の新規・作り直しは **web build＋Pages の配備まで含めて公開**（GitHub の `pages.yml`、または段階 5 で Container の web build＋配備用の資格情報。D-56-5） |
| `sitemap.xml`（`apps/web/scripts/sitemap.ts`、postbuild） | build 出力の HTML と品質 manifest | 新しい分野の公開の後に裏で再ビルドを依頼。sitemap への反映は数分〜1 時間遅れてよい（読者に見えるかどうかには関係しない） |
| JS なしのページ・メタデータ（`[conf]/lineage/layout.tsx` が `lineage-quality-v1.json` を読む、paper-links の JS なし版） | ビルド時 | 同上（裏の再ビルド） |
| `_headers`・CSP のハッシュ（`csp-hash.ts`） | build 出力 | コードの配備のときだけ変わる |

- したがって D-56-5 は **★b（`pages.yml` をコードとビルドの配備に残す）**に変えた。Workers Builds で代わりにやる案（a）は、Direct Upload の Pages プロジェクトでは Git 連携に切り替えられないうえ、web build と配備の権限を Cloudflare 側に持たせる別の検証が要る。
- 裏の再ビルドは、データの commit が develop に入ったときの `pages.yml` の起動をまとめる（数分の debounce）か、Workflow が `pages.yml` を dispatch する。いずれも 5 分の予算の外。

---

## 2. 「公開」の定義と監査の記録

### 2.1 守る品質ゲート（今と同じコードを同じ順で）

| ゲート | 今の場所 | 移行後 |
|---|---|---|
| 生成の終了コード（exit 4/6 など）と freeze の検査（#699） | generate job | Container（同じ CLI）＋ Workflow が結果 JSON を読む |
| publish guard（公開済みより縮む・壊れる候補を拒否、exit 6） | `build.ts`・`publishGuard.ts` | Container（同じコード、R2 から復元した現在の版と比べる） |
| 監査済み 4 テーマ（flash-attention・graph-neural-network・mixture-of-experts・vision-transformer）の不変 | promote の監査 | Container（同じコード）。**違えば公開しない** |
| 品質表（`lineage-quality-v1.json`）と manifest・`_quality.json` の作り直し | promote | Container |
| data-only の検査表のうちデータの検査（`dataOnlyCheckCli`・データのテスト・no-skip・監査・索引） | promote（PUB-70） | Container の公開前ゲート（**黙って減らさない**） |
| data-only の検査表のうち **web build と `@reads-built-site` のテスト**（PUB-70） | promote | **D-56-13 で決める**。★a: 読むものでテストを分ける。公開する JSON の写しを読むテストは **R2 に置く候補の木**に向けて公開前に流す。HTML・sitemap・build 出力を読むテストは、その出力を実際に配る Pages の配備（`pages.yml`）の前に流す。b: 今どおり公開前に web build と全部の `@reads-built-site` を流す（ゲートが約 30〜40 s 長くなる、推定） |
| 公開後の全検査（lint・typecheck・web build・全テスト、PUB-71・72） | `full-validation` | 公開後に Container で流す。**失敗したときは今のオーナー決定 D2（PUB-72）どおり警告だけ**: 自動では戻さず、watchdog で issue を開き、known-good を書かない。自動で前の版に戻すかは新しい決定 D-56-14 |

- PUB-70 は「web build を含む data-only 表」を公開前の関門と定めているので、★a を採るなら PUB-70 の例外として **新しい行 PUB-CF-2** に書く（どのテストがどちらの関門で流れるかを、今の `dataOnly.test.ts` の走査と同じやり方で機械的に決め、選び漏れをテストで落とす）。
- 新しい PUB 行（PUB-CF-*）を段階 3 の最初に書き、契約テストで固定する。案:

| 行 | 中身 |
|---|---|
| PUB-CF-1 | R2 への公開前ゲートの中身（上の表の Container の行すべて）。1 つでも落ちれば指し先を切り替えない |
| PUB-CF-2 | `@reads-built-site` のテストの分け方（D-56-13）。分類の漏れは走査テストで落とす |
| PUB-CF-3 | commit-then-flip の順序と、「commit は成功・切り替えは失敗」の自動修復（§2.4） |
| PUB-CF-4 | 公開後の失敗は警告だけ（D2 を引き継ぐ。D-56-14 で変えるまで） |
| PUB-CF-5 | git からの取り込み（段階 4・5 で GitHub の書き手が残る間。要件は §2.4、手順は design 57）と毎日の突き合わせ |
| PUB-CF-6 | Function の応答のヘッダー（セキュリティ・キャッシュ・nosniff・CORS）が静的な応答と同じ（§6.1） |

- 今の PUB 行（約 100）は「どの行がどこに移るか」の対応表を同じ PR で作る。

### 2.2 git の監査の記録の残し方（推奨と代わりの案）

| 案 | 中身 | 長所 | 短所 |
|---|---|---|---|
| ★ **A. commit-then-flip** | ゲートを通った版を、Publisher（Worker）が GitHub App の短命トークンで commit する（Git Data API、親を指定した fast-forward。先端が動いていたら新しい先端の上に作り直す。同じファイルが動いていたらゲートからやり直し。段階 4・5 の詳しい手順は design 57）。書き先は D-56-15 で時期により変わる: **段階 3〜5 は本リポジトリの develop に直接**（段階 3 は確認用のブランチ、§4.1）、**段階 5 の後はデータ用の別リポジトリ**（develop へは写しのワークフローが data のパスだけを写す、§6.1）。commit が成功してから R2 の指し先を切り替える。版の目録に commit SHA と各ファイルの sha256 を書く | 公開されたバイトには必ず先に commit がある（今と同じ監査の強さ）。CHANGELOG・issue・`git log` の運用がそのまま | GitHub の API が落ちていると公開が止まる（fail-closed）。数秒（3〜10 s、未確認）遅くなる |
| B. flip-then-mirror | 先に指し先を切り替え、その後で commit | 最も速い | commit が失敗し続けると、git に無いバイトが公開されたままになる |
| C. R2 の版の目録だけ＋毎日の git snapshot | 版の台帳は R2/DO。git には 1 日 1 回まとめて commit | GitHub への依存が最小 | どの依頼で何が変わったかが git で追えなくなる |
| D. 今のまま（git が正本、Actions が promote・配備） | — | 変更なし | (a)(b) を満たさない。段階 4 までの予備として残す |

- 推奨は **A**。速さの差は数秒で、監査の強さを今と同じに保てる。
- **GitHub の書き込みの上限**: GitHub は内容を作る要求を「1 分に 80・1 時間に 500 まで」と定めている（secondary rate limit、公式）。1 回の公開は、変わるファイル（テーマの JSON 5〜8 個＋manifest・`_quality.json`・品質表で約 10）を **tree 作成の要求 1 回に中身ごと入れる**（Git Data API の tree は blob の中身を直接受け取れる）と、tree・commit・ref の更新で約 3 要求。blob を 1 つずつ作っても約 13 要求。上限（1 時間 10 件の依頼 × quick と裏の rebuild の 2 回 = 20 公開）で 60〜260 要求/時で、500 の内に収まる。
- **`data/state/**` は公開ごとの commit に入れない**。中身は 2 種類ある（§2.4 I10）。`lineage-cache/`（55 MB の大半）は**キャッシュ**で、正本を R2 にし、git には 1 日 1 回まとめて commit する。`seen_ids.json`・`seen_ids.daily.json`・`conference-watch/`・`run_history.jsonl`・`identity-coverage-v1.json`・`hf-papers/` は**状態**（失うと同じ論文を新着として出し直す・見張りの記録が途切れるなど、正しさに効く）で、それを書く仕事が Cloudflare に移るときに仕事ごとに引き渡す。Publisher の 1 日 1 回の `data/state` の commit は、**GitHub の書き手のフラグが 1 つも on でないときだけ**動かす。
- 毎日の Cron で **R2 の「いまの版」と develop の `data/published` のバイトを突き合わせる**（§2.4）。
- bot の commit は `data/published/**` と `data/state/**` のパスだけ（Publisher が許可リストで検査）。ただしこの検査は Worker のコードの中にあり、Worker が乗っ取られれば効かない。**GitHub App の contents:write は、入れたリポジトリの全体に書ける**。GitHub 側でパスを絞る push ruleset（「Restrict file paths」）は **GitHub Team・GitHub Enterprise Cloud の private・internal リポジトリだけ**で、public の個人リポジトリの本リポジトリでは使えない（公式、§10）。
- App に `workflows` の権限を付けなければ `.github/workflows/**` は書き換えられない（GitHub App はこのディレクトリの変更に contents とは別の `workflows` 権限が要る、公式）。それでも App を本リポジトリに入れると、`apps/**`・`packages/**` は書き換えられ、develop への push で `pages.yml` が `CLOUDFLARE_API_TOKEN` を使ってそれをビルド・配備する。これが残るリスク。
- そこで D-56-15 は**時期で分ける**（§6.1）: **段階 3〜5 は b**（App を本リポジトリに入れ、Publisher は develop に直接 commit。毎日の検査で事後に見つけ、`apps/**`・`packages/**` を書けるリスクはこの期間だけ受け入れる）、**段階 5 の後は c**（App をデータ用の別リポジトリだけに入れ、GitHub の側で本リポジトリに届かなくする）。書き手が 2 つある段階 4・5 に写しを挟まないのは、写しの遅れの間に取り込みと写しが互いを待ったり、互いの変更を消したりするのを避けるため（§2.4）。
- **どのトークンで push するかで、後に走るワークフローが変わる**。GitHub が新しい run を作らないのは **`GITHUB_TOKEN`（`github.token`）が起こした出来事だけ**（例外は `workflow_dispatch`・`repository_dispatch` など、§10）。今の GitHub の書き手は `github.token` で push するので、自分の run の中で `pages-release.yml` を呼んで配備している（`pages.yml` の冒頭のコメントのとおり）。
  - 段階 3〜5（b）: App のトークンの push は普通の push と同じく push のワークフローを**起こす**。`tests` は develop への push のたびに毎回走る（paths の絞りは無い）。`pages.yml` は paths に `data/published/**` を含むので、Publisher の commit のたびに `pages-release.yml` を呼ぶ。`data-audit` はテーマの `lineage.json`・`themes-manifest.json` が変わったときに走る。
  - `pages-release.yml` の concurrency は `paperpilot-pages-production`・`cancel-in-progress: false`・`queue: max` で、待っている run を古い順（FIFO、最大 100）に**すべて**流し、**まとめない**。`pages-rollback.yml` も同じ列に並ぶ。古くなった run は stale の検査で配備をやめるが、その検査は validate と build の**後**にあるので、そこまでは走る。したがって Publisher の commit が続くと列が伸び、Pages のロールバックがその後ろで待たされうる。対策は design 57 の要件（§2.4 I9）。data だけの commit で `tests` を流さないなら、`tests.yml` に paths-ignore を足す変更が要る（§9）。
  - 段階 5 の後（c）: 写しの commit は `github.token` の push なので**何も起こさない**。`data-audit` と要るときの `pages.yml` は写しが dispatch する（§6.1）。

### 2.3 版の形式とキャッシュ（R2）

- ファイルは**中身の sha256 を名前にして 1 度だけ置く**（同じ中身は重ねて置かない。120 MB の全体を版ごとに複製しない）。中身が変わらないので、Function の中のキャッシュ（Cache API）には**長い寿命で置いてよい**。
- 版の目録 `releases/<時刻>-<短い id>.json`: パス → sha256、コードの commit SHA、データの commit SHA、ゲートの結果、依頼 id。**目録は上書きしない**（追記だけ）ので、これも長い寿命でキャッシュできる。
- 「いまの版」の指し先は Publisher DO が持つ（比較つきの書き換え）。Function は指し先だけを **短い寿命（10 s を予定）**でキャッシュする。
- **キャッシュを消して回る設計にしない**: Cache API の `cache.delete` は、その Worker が動いたデータセンターの分しか消さない（公式）。世界中の分は消せないので、「中身は不変・指し先だけ短い寿命」にして、消す操作を要らなくする。
- 結果: 公開・ロールバックが全世界に届くまでの時間は **最大で指し先の寿命（10 s）**。ただし新しい分野は、Function が目録に無いパスを聞かれたら指し先を取り直すので待たない（古い指し先のせいで新しい分野が 404 にならない）。
- **無いパスでの取り直しに歯止めをつける**: でたらめな `/themes/*` のパスを大量に送られると、そのたびに指し先を取り直して DO と R2 に要求が飛ぶ。そこで (1) slug の形（今の slug の規則）に合わないパスは取り直さずに 404、(2) 取り直しは 1 つの isolate で 2 s に 1 回まで（その間の要求は手元の指し先で答える）、(3) 取り直しても無かったパスは 404 を短く（5 s）覚える（negative cache）。新しい分野が公開直後に 404 を覚えられても、最大 5 s で見えるようになる。
- 読者のブラウザ向けの `Cache-Control` は今と同じ（JSON は毎回確かめ直す）。`ETag` に sha256 を使い、変わっていなければ 304 を返す。

### 2.4 書き手が 2 つある期間（段階 4・5）: 守ることと要件

段階 4 では新しい分野だけが Cloudflare で公開され、regen・collect・theme-feeds・会議は段階 5 で移るまで GitHub の Actions が develop に直接 commit する。この期間、develop の data に書くのは **GitHub の書き手と Publisher の 2 つ**で、**どちらも develop に直接 commit する**（D-56-15 は b。データ用リポジトリと写しはこの期間に動かさない、§6.1）。このままでは R2 の「いまの版」が GitHub 側の更新を取りこぼす。

- **この節は要件だけを決める**。git の更新を R2 に入れる取り込みの手順（差分の取り方、集計のファイルの作り直し、衝突の処理、`cursor` の進め方、再試行の回数）は、段階 3 の成果物の **design 57** に書く。design 57 は**段階 3 を始める前に書き、Opus のレビューを通す**。design 57 は下の不変条件と要件 I1〜I12 をすべて満たし、要件ごとに「どう満たすか」と「どのテストで確かめるか」を書く。本書の 5 回のレビューでは、ここに手順を書き足すたびに新しい不具合が見つかった。手順は実装と一緒に設計してテストで固める方が確かなので、本書はオーナーが決めること（方針と要件）にとどめる。
- **方針（D-56-16 ★a）**: GitHub の書き手の release の最後に Publisher の「取り込み」端点を呼び（認証つき）、呼び忘れ・失敗は Cron の定期の確認（10 分ごとを予定）で拾う。GitHub の書き手もすべて Publisher に公開を頼む案（b）は、GitHub の各ワークフローの書き換えが大きいので採らない。
- **不変条件**:
  1. Publisher は commit-then-flip なので、**切り替えたどの版のバイトも、切り替えの前に develop の commit に入っている**（develop の先端は切り替えたすべての版を含む）。
  2. 公開・取り込み・Publisher の commit は、**Publisher の 1 本の列**で順に処理する。
  3. 版の目録の `data_commit` は、R2 で配るパス（§1.2: `themes/<slug>/*`・`themes/themes-manifest.json`・`themes/_quality.json`・`lineage-quality-v1.json`）のバイトがその版と一致する develop の commit。集計のファイル（manifest・`_quality.json`・品質表）は、同じ版のテーマのファイルと食い違わない。

**要件 I1〜I12（design 57 が満たすこと。I は取り込み ingest の頭文字）**

| # | 要件 |
|---|---|
| I1 | **止まらない**: 互いに待ち合って止まること（deadlock）も、互いにやり直させ合って進まないこと（livelock）も無い。取り込みは GitHub の書き手を待たない。再試行には回数の上限があり、使い切ったらその回をやめて知らせ、R2 は前の正しい版のまま |
| I2 | **commit が終わらなくならない**: (1) 取り込みの結果が R2 のいまの版と同じ（差分が空）なら、commit も切り替えもせず `cursor` だけを進める。(2) Publisher が自分で commit したら、`cursor` はその Publisher の commit にする（自分の commit を次の取り込みの入力にしない）。(3) 品質表の `as_of` は、**Publisher の commit で変わらない入力**から決める。committer の時刻は使わない（Publisher が commit するとその時刻が変わり、作り直し → commit が続くため）。(4) `as_of` が**すべてのテーマの `generated_at` 以上**であることを検査し、外れたら公開しない |
| I3 | **develop の先端と集計が揃う**: 切り替えと Publisher の commit の前には毎回、同じ列の中で `cursor..develop の先端` を取り込む。その間に develop の先端が動き、その差が R2 で配るパスを**1 つでも**変えていたら（集計のファイルだけでも）取り込みをやり直す。これで develop の先端は切り替えたすべての版を含み、`data_commit` の集計はテーマのファイルと一致する |
| I4 | **同じテーマの衝突は必ず終わる**: `cursor` の後に Publisher が切り替えたテーマ S を GitHub の書き手も変えていたら、**Publisher の版が勝つ**（R2 と develop の S を Publisher の版にする）。GitHub 側の変更は S の作り直しとして Publisher の列に入れ直す（**S ごとに 1 日 1 回まで**）。超えたら入れ直さず watchdog で知らせる。ほかのパスの取り込みは止めない |
| I5 | **テーマのゲートの落ち**: 取り込んだテーマ S だけがゲートで落ちたら、S を外して残りを通す（S は I4 と同じ扱い）。1 つのテーマが後の取り込みを止め続けない |
| I6 | **テーマに帰せないゲートの落ち**（集計・設定・データのテストなど）: `cursor` は進めない。取り込みを止めて watchdog で知らせる。その間、Publisher の新しい分野の公開を**止める**か、**古い設定（最後に取り込んだ `data/config`）で続ける**かは design 57 で決め、理由を書く |
| I7 | **どの `data/config` を使うか**: 新しい分野の公開と取り込みが、それぞれどの commit の `data/config` で集計とゲートを作るかを決める。同じ列の中で同じ規則にし、だれがいつ作り直しても同じバイトになる |
| I8 | **削除と rename**: 削除は明示的に消し、rename は削除＋追加として扱う。黙って古いファイルを残さない。R2 で配らないパス（会議のデータなど）は取り込まない（今どおり Pages の配備で届く） |
| I9 | **`pages-release` の負荷と Pages のロールバック**: App の push は `pages.yml` → `pages-release.yml` を起こし、その列（`paperpilot-pages-production`、`queue: max`）は FIFO で最大 100、まとめず、stale の検査は validate と build の後にある（§2.2）。Publisher の commit が続いても、**`pages-rollback.yml` が待たされすぎない**ことと列が 100 を超えないことを示す。手段は (i) ビルドの前に stale を判定して早く抜ける、(ii) data の commit では `pages.yml` を push で起こさず、まとめた（debounce した）dispatch にして paths を絞る、のどちらか（または両方）。どれにするかは design 57 で決める |
| I10 | **`data/state` の分け方**: (1) `lineage-cache/` は**キャッシュ**。段階 4・5 の間は R2 と git で別々でよく、段階 5 の終わりに R2 に無いキーを足す（上書きしない）だけでよい。(2) `seen_ids.json`・`seen_ids.daily.json`・`conference-watch/`・`run_history.jsonl`・`identity-coverage-v1.json`・`hf-papers/` は**状態**。それを書く仕事が Cloudflare に移るときに、その仕事の状態を develop のバイトから R2 へ**引き渡し**、仕事ごとのロールバックで GitHub に戻すときは R2 から git へ**戻す**。1 つの状態ファイルの書き手は、どの時点でも 1 つだけ。(3) Publisher の 1 日 1 回の `data/state` の commit は、**GitHub の書き手のフラグが 1 つも on でない**ときだけ動く（仕事ごとのロールバックで GitHub の書き手が戻れば自動で止まる） |
| I11 | **Publisher の commit の見分け方**: Publisher の台帳（SQLite）にある SHA で見分ける。作者の名前や trailer だけでは判断しない（台帳に無い bot 名の commit は GitHub の書き手として扱い、毎日の検査で知らせる） |
| I12 | **ずれの判定**: 下の表の状態を、定期の確認と毎日の突き合わせで判定できる |

- **今の `as_of` の決まり方（事実）**: 今の promote は `as_of` を、環境変数 `PROMOTE_AS_OF`（凍結した時刻）があればそれ、無ければ **promote を動かした時刻**（`apps/pipeline/src/release/promote.ts` の 303 行目、`new Date()`）から取る。Publisher の取り込みでこのまま「動かした時刻」を使うと、取り込みのたびに品質表のバイトが変わり、要件 I2 を破る。design 57 はこの点を I2 の (3)(4) に沿って決める。
- **注（sitemap・JS なしのページ）**: これらは develop の先端からビルドするので（§1.6）、commit 済みでまだ切り替えていない（または切り替えに失敗した）テーマを載せることがある。読者がたどると JSON は R2 のいまの版から返る（新しい分野なら、切り替えまで 404）。下の自動修復で数分のうちに揃う。これを許すか、ビルドを R2 の版の `data_commit` に合わせるかは design 57 で決める。
- **窓は段階 4・5 だけ**: 段階 3 は GitHub 経路が公開し、Publisher の commit は確認用のブランチに入れ、R2 は確認用（取り込みは段階 3 でテストする、§4.1）。段階 5 の後は GitHub の書き手が残らず、Publisher が develop のただ 1 つの data の書き手になる。D-56-15 c の写しはその後（段階 6）で入れるので、**写しと取り込みが同時に動く期間は無い**。
- **ずれの定義と扱い**（毎日の突き合わせと 10 分ごとの確認で判定）:

  | 状態 | 意味 | 扱い |
  |---|---|---|
  | R2 の版の `data_commit` が develop の先端か、その後の commit が R2 で配るパスを変えていない | 正常 | — |
  | develop が `cursor` より先に進み、Publisher でない commit が R2 で配るパスを変えた | 未取り込み | 自動で取り込む（手順は design 57） |
  | 衝突・ゲートの落ちでテーマ S の入れ直しが 1 日の上限に達した | S は Publisher の版のまま | watchdog で知らせる（運用者が見る） |
  | R2 の版の `data_commit` が develop に無い | 起きないはず（develop の branch ruleset が削除と force-push を禁止。branch ruleset は public の Free でも使える） | 公開を止め、watchdog で知らせる |
  | `data_commit` が同じなのに R2 と git のバイトが違う | 版の作り方の不具合 | 公開を止め、git の commit から版を作り直して切り替え、知らせる |

- **「commit は成功、切り替えは失敗」**: Publisher は SQLite に `committed`（commit SHA を記録）→ `flipped` の順で状態を残す。切り替えは「前の指し先がこれなら」の比較つきで、同じ版への切り替えは何度やっても同じ結果になる。Workflow の step の再試行で切り替え直す。それでも `committed` のまま 5 分たった版は、Cron が自動で直す: より新しい版がまだ切り替わっていなければ切り替える。新しい版がこの commit を含んでいれば「追い越された」と記録する。どちらでもなければ watchdog で知らせる。

### 2.5 ロールバック

| 何を | どうやって | かかる時間 |
|---|---|---|
| データ（あるテーマが壊れた） | Publisher DO の指し先を前の版に戻す（Workflow かコマンド 1 つ）。同じ列の中で Publisher が App で revert を commit し、その commit を戻した版の `data_commit` にする（§2.4 の突き合わせで「正常」に戻る）。**段階 3〜5（D-56-15 b）は develop に直接**入るので develop にもすぐ見える。**段階 5 の後（c）はデータ用リポジトリ**に入り、develop には写しで**数分後**に届く（読者に見えるのは R2 の指し先なので、その遅れは公開には効かない） | 数秒＋指し先の寿命（10 s）。c のときの develop の記録は数分後 |
| 公開後の全検査の失敗 | **D2 どおり自動では戻さない**。watchdog の issue を見た運用者が上の手順で戻すか原因を直す（自動で戻すかは D-56-14） | 運用者しだい |
| Worker・Workflow・Container のコード | Workers の版のロールバック（版の保持 30 日）。Container の image は前の tag | 数分 |
| 画面とビルド時のページ | 今と同じ Pages の前の配備へ（`pages-rollback.yml`。Pages は直近 100 配備を保持）。`pages-rollback.yml` は `pages-release.yml` と同じ FIFO の列に並ぶので、段階 3〜5 に Publisher の commit で列が伸びていると待たされうる（防ぎ方は §2.4 I9、design 57） | 数分（列が伸びていればその分遅れる） |
| Cloudflare 経路まるごと | Worker のフラグ `PIPELINE_BACKEND=github` で今の GitHub 経路に戻す（段階 6 まで残す）。Function のデータ配信を止め（フラグ）、Pages の配備に同梱したデータに戻す。D-56-15 を c に移した後は、すべてを戻すなら Publisher と写しも止め、一部だけ戻すなら先に b に戻す（§6.1） | 5 分以内（フラグ＋Pages の再配備） |

---

## 3. 時間の予算

### 3.1 実測（依頼 → 読者に見える）

| run | 種類 | 依頼→公開 | 内訳 |
|---|---|---|---|
| 47628731415（Semantic Segmentation、2026-12-06、G1 前） | 新しい分野 | 約 650 s | 生成 step 450 s（arXiv 17 件 × 15 s ≥ 255 s、S2 101 要求のうち 429 が 65、1 件で 136 s 停止）、promote 92 s（data-only）、fast-publish 約 40 s（55 §2.1） |
| **48398184430（Knowledge Distillation、2026-12-09 UTC、G1 あり）** | 新しい分野 | **690 s**（run 全体 15.9 分） | 下の表 |
| 48401211951（同、expand の裏 run） | 深い版 | 全体 20.1 分 | generate job 727 s（生成 step 656 s。S2 207 要求のうち 429 が 130）、**promote 105 s（data-only）**、**fast-publish 53 s** |
| 47544092117（Prompt Tuning、再依頼） | warm | 300 s | 生成 step 89 s、promote 88 s、fast-publish 65 s（54 §3.8） |

KD の初回（run 作成 20:29:09Z からの秒）:

| 区間 | 秒 | 中身 |
|---|---|---|
| run 作成 → 生成 step | 39 | ジョブの待ち・checkout・setup-pnpm・install・cache の復元 |
| 生成 step | **179** | arXiv `fetches=10/10`（枠どおり、最大 150 s）、S2 `requests=60 429=28`、OpenAlex `calls=67 429=0` |
| 付属ファイル（新着・コード） | 61 | 公開の前に走っている |
| upload・cache の保存・ジョブ間 | 21 | |
| promote | **288** | known-good からコードが変わっていたため **全表** |
| release（validate・build・publish） | 101 | fast-publish は対象外（全表の経路） |
| **依頼 → 公開** | **690** | この後 full-validation・record で計 15.9 分 |

expand run の promote（105 s）の内訳: checkout 8 s・setup-pnpm 8 s・検査と promote 77 s（web build・データのテスト・git push を含む）・web build の upload 6 s ほか。fast-publish（53 s）の内訳: checkout 6 s・setup-pnpm 9 s・読む側の検査 3 s・配備 11 s・配備 id の取得 4 s・smoke 5 s・upload 4 s ほか。

### 3.2 3 つの構成の比較（新しい分野、G1 = 10）

| 段 | 今（KD） | GitHub のまま最適化 | Cloudflare | Cloudflare の根拠と不確かさ |
|---|---|---|---|---|
| 受付 → 生成の開始 | 39 | 39 | **10〜40** | Container の cold start は公式に「多くは 1〜3 秒、image の大きさしだい」。約 1.5 GB の image と R2 からの復元は**未確認** |
| 生成 | 179 | 179 | **150〜180** | arXiv の 10 ページ × 15 s = 150 s が下限（Cloudflare でも変わらない） |
| 付属ファイル | 61 | 61 → **0**（公開の後へ） | **0** | 公開に要らない。**GitHub でもできる** |
| 保存・受け渡し | 21 | 21 | **3〜10** | R2 への書き込み |
| ゲート（promote 相当） | 288（全表） | **105**（data-only、expand run の実測） | **30〜60** | image = 検査済みのコードなので常にデータの検査だけ。checkout・setup が無い。D-56-13=★a の前提（b なら +30〜40 s、推定） |
| 公開 | 101 | **53**（fast-publish、expand run の実測） | **5〜15** | git の commit（API）＋指し先の切り替え。Pages の配備が無い |
| **合計** | **690** | **約 450**／付属ファイルを後へ回して **約 390** | **約 200〜305 s（3.3〜5.1 分）** | 中央値で 5 分を切る見込み。S2 の嵐の回・同時の依頼は超える |

- 「GitHub のまま最適化」は、(1) promote が毎回 data-only の経路を通る（KD はコードのマージの後の最初の依頼で、known-good が古かったので全表になった。コードの配備で known-good を記録できれば、最初の依頼も data-only になる。**要確認**）、(2) 付属ファイルを公開の後に回す、の 2 つ。どちらも GitHub の中で実装できる。
- 列の間の数秒（ジョブの間の待ち）は丸めた。

### 3.3 速さの寄与の分け方

| 縮み | 秒 | どこで取れるか |
|---|---|---|
| 690 → 約 450 | 約 240 | GitHub（data-only の経路を毎回） |
| 約 450 → 約 390 | 約 60 | GitHub（付属ファイルを公開の後へ） |
| 約 390 → 約 200〜305 | **約 85〜190（およそ 100〜190）** | **Cloudflare に移ってはじめて取れる分**（ジョブの待ち・checkout・setup・install・upload・Pages の配備が消える） |

- 5 分の目標のうち、**約 300 s ぶん（全体の縮みの 6〜8 割）は移行しなくても取れる**。移行の速さの寄与は最後の約 1.5〜3 分。
- そのため、移行の主な理由は目的 (b)（実行・定期実行・データ・公開を 1 か所に）であり、本書もそう位置づける。GitHub 側の最適化は段階 0・1 と並行して先に入れてよい（移行をやめても無駄にならない）。

### 3.4 warm（再依頼）

warm は生成が 89 s（47544092117）。§3.2 の Cloudflare の列の幅をそのまま使うと、10〜40 ＋ 89 ＋ 0 ＋ 3〜10 ＋ 30〜60 ＋ 5〜15 = **約 137〜214 s**（今は 300 s）。前の版の「120〜170 s」は表の幅と合っていなかった。

### 3.5 Cloudflare で直らないもの

| 律速 | 理由 | 直す手段（Cloudflare 以外） |
|---|---|---|
| arXiv HTML の 15 s 間隔 | `arxiv.org/html` の robots.txt の Crawl-delay。arXiv の規約は全マシン合算。送信元を増やして間隔を縮めるのは回避にあたる | G1 の枠（今 10）。枠を下げるのはオーナー判断（§3.6） |
| S2 の鍵ごとの上限と S2 側の絞り | 間隔を広げても 429 は減らなかった（1.25/2.5/5 s で 65/40/55 %）。1 本の列で 1.25〜2 s 間隔でも 64 % が 429 | **こちら側だけで扱う**（S2 への相談はしない、D-56-8＝しない）: 全体 Pacer（合算を上限以下に）、R2 の共有キャッシュ、1 件あたりの要求の数を減らす（重複の除去・batch の端点・要らない項目を取らない）、D-56-7 の arXiv の枠の規則。段階 0 の実験で送信元の差を確かめる。**差が出ても「両方から送って量を倍にする」には使わない**（規約 §5.1） |
| 同時の新しい分野 | arXiv の 15 s を分け合う（§1.5） | 優先レーンで裏の仕事は待たせられるが、quick 同士は分け合うしかない |
| 公開後の全検査の長さ（約 4.5 分） | 検査そのもの | 公開の後に回す（今も同じ） |

### 3.6 5 分を確実にするための組み合わせ

| 手段 | 効果（新しい分野） | どこで | 状態 |
|---|---|---|---|
| G1（arXiv 枠 10、公開後に枠 40 の裏 rebuild） | 450 → 179 s（KD の生成） | 両方 | 済み（#702） |
| data-only の経路を毎回・付属ファイルを公開の後へ | 690 → 約 390 s | **GitHub でもできる** | 未着手（§3.3） |
| Cloudflare の固定費の削減 | 約 390 → 200〜305 s（約 −85〜−190 s） | Cloudflare | 本計画 |
| 全 run 合算の Pacer（優先レーンつき） | 速くはしない。重なった run 同士の 429 と、裏の仕事による quick の待ちを防ぐ | 両方（段階 1） | 段階 1 |
| R2 の共有キャッシュ | 再依頼・近い分野で効く。KD の初回は S2 のキャッシュ命中 3/130 で、初回にはほぼ効かない | Cloudflare | 段階 2 |
| S2 の要求の数を減らす（重複の除去・batch の端点・要らない項目を取らない） | 429 の待ちが減れば効く。**効果は未測定で、上の見込みの数値には入れていない**（S2 への上限の相談はしない、D-56-8） | 両方 | 段階 1〜2 で要求の数と 429 の待ちを測って確かめてから入れる |
| G1 の枠を 5 に（D-56-7） | −75 s。質の損失は 54 §3.10.3 の測定で、典型分野（NeRF 以外の 14 テーマ）の **14 テーマ合計で失う強い辺が 4 本 → 6 本** | 両方 | 段階 4 の後に中央値が 5 分を超えたときの切り替え規則として決めておく |
| G1 の枠を 0 にし、arXiv は裏 rebuild だけで埋める | −150 s。初回の公開は S2 だけの強い辺になり、約 10 分後の裏 rebuild で埋まる | 両方 | 選択肢として記録（推奨しない） |

正直な見込み: **中央値 5 分以内は高い確度、p90 まで 5 分以内は、こちら側の S2 の対策（全体 Pacer・キャッシュ・要求の数を減らす）と D-56-7 の arXiv の枠でどこまで縮むかしだい**（S2 への上限の相談はしない、D-56-8）。数値は 1〜2 本の run からの見積もりで、±60 s 程度は揺れる。段階 2・4 で実測して本書を直す。

---

## 4. 段階の計画（小さく、戻せる順）

### 4.1 段階の表

| 段階 | 中身 | 受け入れ条件 | 戻し方 | Container の `max_instances` | 月額 | PR 日 |
|---|---|---|---|---|---|---|
| **0. 送信元の実験** | 55 §6 の手順（使い捨て Worker `paperpilot-s2-probe`、DO の alarm で 1.25 s ごとに 1 要求、再試行なし。GitHub と交互に 2 分 × 3 対、計 576 要求、同時に走らせない）。**同じ Worker から arXiv HTML（15 s 間隔を守って数ページ、GitHub の run が arXiv を取っていない時間に）と OpenAlex（数十要求）も測る** | S2 の 3 対すべての 429 率と応答時間、arXiv HTML と OpenAlex の応答（拒否・遅さが無いか）を記録し本書に追記。判断の目安は 55 §6 | Worker と secret を削除 | — | $0（Free） | 1 |
| **1. 全体 Pacer** | 今の Worker に Pacer DO（SQLite、予約制・優先レーン、§1.5）と認証つき端点。GitHub の run は S2・arXiv の前に予約を取る（届かなければ今の pacer） | (1) 2 本の run を同時に流して、合算の間隔が S2 で鍵の上限以下・arXiv で 15 s 以上（ログで確認）。(2) 裏の rebuild の最中に quick を流し、quick の arXiv の待ちが 1 間隔（16.5 s、§1.5 の猶予）を超えない（background の予約の横取り、§1.5）。S2 の background の割合を測って決める（§1.5）。(3) 予約の待ちで HTTP のタイムアウトが起きない（ログに 0 件）。(4) Pacer が中立: 同じ日・同じキャッシュで Pacer on と off を作り、2 つの `lineage.json` が `meta.generated_at` を除いて一致（#766。公開中の監査済みテーマ（2026-10-11 の版）とは、Pacer と関係なく今の普通の作り直しでも一致しない。#773: off の run は全体の Pacer の台帳の外で送るので、ほかの S2・arXiv を送る run が 1 本も待ち・実行中でないときだけ流し、on と off は続けて 1 本ずつ流す。§4.1 の段階 1 の注を参照） | フラグで無効にすれば今と同じ | — | $0（Free の DO の範囲） | 3〜4 |
| **2. Container で影の生成**（**完了 2026-12-23**、#858） | オーナーが Workers Paid とカード登録。R2 の非公開バケット。Dockerfile、Workflow の骨組み、outbound intercept（CA の信頼、鍵の付与、ホストの検査）。**公開はしない**（結果は R2 に置くだけ） | **(1) 必須: 凍結したキャッシュの snapshot からのオフライン再生**（design 54 §3.10 のやり方: ネットワークを使わず、キャッシュに無い要求は失敗させる）で、GitHub の runner と Container の出力が**バイト一致**。監査済み 4 テーマの公開中の `lineage.json` との比較は**参考**（記録だけ。一致は求めない。#858: 公開中の版は 2026-10-11 のデータから作られ snapshot が無い。publish guard は監査済みテーマの作り直しを必ず止める）。キャッシュだけで動かす切り替えが CLI に無ければ、この段階で足す。(2) ネットワークありの生成は参考（時間の記録だけ。一致は求めない）。(3) 段ごとの時間（cold start・復元・生成）を記録。(4) Container の環境と image に秘密が無い。(5) outbound の検査: 許可リストに無いホスト・`http:`・`Host` ヘッダーの偽装・鍵つき要求の別ホストへの 3xx がすべて拒否され、鍵が外に出ないことをテストで示す | Workflow を止め、R2 を消す。Paid は解約できる | 2 | 約 $5〜6 | 5〜7 |
| **3. ゲートと版の形式（二重化）** | **最初に design 57（取り込みの手順。§2.4 の不変条件と要件 I1〜I12 を満たす）を書き、Opus のレビューを通す**。次に PUB-CF-* と契約テストを書く。Container でゲート、R2 の版の形式、Publisher DO、GitHub App の commit（commit-then-flip。D-56-15 b: App は本リポジトリに入れ、この段階の commit は確認用のブランチ `cf/shadow` へ）、git からの取り込み（design 57 のとおり）、Function（`_routes.json`・ヘッダーの付け直し、無いパスの歯止め）。**GitHub 経路が今どおり公開**し、同じ候補を Container のゲートにも通して比べる | 10 回続けて、同じ候補に対するゲートの判定と、作られる木（品質表・manifest を含む）のバイトが GitHub と一致。R2 の版は確認用の別 URL でだけ見える。「commit 成功・切り替え失敗」を人工的に起こして自動修復が働く。Function のヘッダーが静的な応答と一致（テスト）。**取り込みのテスト**: design 57 が要件 I1〜I12 ごとに定めたテストがすべて通る。少なくとも (a) Publisher の公開と GitHub の書き手の commit がどの順で入っても両方の変更が残り、集計のファイルは何度作っても同じバイト、(b) 差分が空なら commit しない（commit が終わらなくならない、`as_of` ≥ すべての `generated_at`）、(c) 同じテーマの衝突が終わり、ほかのパスの取り込みは止まらない、(d) テーマに帰せないゲートの落ちで `cursor` が進まず知らせが出る、(e) 削除と rename が R2 の版に出る、(f) 状態ファイルの引き渡しと仕事ごとのロールバックでの戻し、(g) App の commit が続いても `pages-rollback.yml` が待たされすぎない。ほかに、毎日の検査が許可の外のパス（`apps/**` など）を触った App の commit を見つける（確認用のブランチに人工的に作る） | Publisher を止める（公開に影響しない） | 2 | 同上 | **9〜13**（design 57 の 1〜2 を含む） |
| **4. 新しい分野を Cloudflare で公開** | Worker のフラグで依頼を Workflow へ。テーマのデータの配信を Pages Functions ＋ R2 に。GitHub の書き手の更新は取り込みで R2 に反映（§2.4）。GitHub 経路は予備（フラグで戻せる） | 新しい分野 10 件で **中央値 ≤ 5 分・最大 ≤ 7 分**。**そのうち 3 件以上は裏の rebuild・regen・会議の仕事が動いている最中に依頼し、それでも中央値 ≤ 5 分**。2 件を同時に依頼する試験を 1 回（1 件目 ≤ 5 分、2 件目は記録して §3.5 の見込みと照らす）。移行が原因のゲートの失敗 0、毎日の突き合わせ（R2 = develop）が一致。戻す訓練（指し先の巻き戻し ≤ 1 分、GitHub 経路への切り替え ≤ 5 分）を 1 回ずつ | フラグを `github` に、データの配信を Pages の配備に | 3（quick 2・裏 1） | 約 $6〜8 | 4〜6 |
| **5. 残りの定期の仕事を移す** | regen（`regen-themes`・`regen-retry`）、`theme-feeds`、`collect-weekly`・`collect-daily-watch`、会議の見張り・作り直し・新規（web build＋Pages の配備まで、§1.6）、watchdog を Workflows ＋ Container ＋ Cron に。`lighthouse`・`prod-e2e` は GitHub のまま Worker の Cron が dispatch（`schedule:` を外す） | 各仕事を 2 回ずつ Cloudflare で回し、結果が GitHub の回と同じ（データの差分が同じ、または説明できる）。GitHub の `schedule:` が 0。git からの取り込みが不要になったことを確認。状態ファイル（`seen_ids*.json`・`conference-watch/`・`run_history.jsonl`・`identity-coverage-v1.json`・`hf-papers/`）は仕事を移すときに仕事ごとに引き渡し、戻すときは git へ戻す（§2.4 I10）。最後に develop の `lineage-cache/` のうち R2 に無いキーを R2 に足し、GitHub の書き手のフラグが 1 つも on でないことを確かめてから、Publisher の 1 日 1 回の `data/state` の commit を始める | 仕事ごとにフラグで GitHub に戻す（その仕事の状態ファイルも git へ戻す） | 4 | 同上 | 7〜10 |
| **6. D-56-15 を c に移し、GitHub の運用ワークフローを外す** | 段階 4 の後 30 日安定したら予備のワークフローを無効に、さらに 30 日で削除（§8）。**予備の GitHub の書き手を無効にした後で**（オーナーが c を確認していれば）D-56-15 を c に移す: データ用リポジトリを develop の data のバイトで始め、App をそこに入れ直して本リポジトリから外し、`data-mirror.yml` と「data のパスを変える PR を落とす」検査を入れる（§6.1）。runbook・safety-contracts・CLAUDE.md の手順を書き換え、GitHub の不要な secret を消す | 30 日間、Cloudflare 経路の失敗が予備で救われた例が 0、または原因が直っている。**c に移るとき**: 本リポジトリの App の installation が無い（installation の一覧で確認）。写しの入力の検査（形の合わない SHA・symlink・submodule・実行権つき・許可の外のパス・`..` を含むパス）がすべて拒否され、一部だけ写すことが無い。develop の data を写し以外が変えていると写しが止まって知らせる。写しの後に `data-audit`（と要るときの `pages.yml`）が dispatch で起動する。データ用リポジトリの revert が数分で develop に届く | 削除前なら有効に戻すだけ。削除後は git の履歴から戻す。c は写しを止めて App を本リポジトリに入れ直せば b に戻る | 4 | 同上 | 3〜5 |
| **計** | | | | | | **約 32〜46** |

- 前の版（計 25〜40）から増やした理由: 段階 1 に予約制と優先レーン、段階 2 に CA・outbound の検査・オフライン再生の切り替え、段階 3 に取り込みの手順の design 57（段階 3 の前に書いてレビュー）と取り込みの実装・自動修復・Function のヘッダー、段階 6 にデータ用リポジトリと写しのワークフロー（D-56-15 c）が加わった。段階 3 がいちばん重く、幅の上の方になる見込み。
- **段階 0 の実装（Issue #724、PR #725）**: 使い捨ての Worker `apps/s2-probe`（S2 96 件・arXiv HTML 6 件・OpenAlex 36 件）、腕 G の `stage0-s2-probe.yml`（`workflow_dispatch` のみ）、順番を回す `stage0-probe.mjs` を実装した。PR #726（#725 のレビューのフォローアップ）も develop にマージ済み。使い捨て Worker `paperpilot-s2-probe` は 2026-12-13 に deploy 済みで、secret は `PROBE_TOKEN` だけ登録済み（Worker 側の `S2_API_KEY` の登録はオーナー待ち）。**実験（腕 G の dispatch）はまだ 0 回**（2026-12-13 23:19 JST 時点）。2026-12-26 にも `stage0-s2-probe.yml` の dispatch の実行は無い。**2026-12-19 に aux（arXiv HTML・OpenAlex）は使い捨て Worker から測った**（#724 の 2026-12-19 のコメント）: arXiv HTML 6/6・OpenAlex 36/36 が 200。ただし Cloudflare の送信元 IP では鍵なしの 1 日の予算が最初から尽きていた（`x-ratelimit-remaining: 0`）。S2 の腕 G と腕 C の比較は未実施のまま（コメント時点で Worker の `S2_API_KEY` の登録待ち）。手順は `apps/s2-probe/README.md`。実施後に Worker・secret・workflow・`apps/s2-probe` を削除し、結果をこの表に書く。
- **段階 1 の実装（Issue #742）**: 3 つの PR に分ける。PR1（#745、2026-12-19 に develop へマージ） = 今の Worker `apps/api`（`paperpilot-themes`）に Pacer DO（SQLite、migration v2、クラス `Pacer`、名前つきの 1 instance）と認証つきの端点 `POST /api/pacer/{reserve,cancel,commit}`。間隔は arXiv 15 s（`ARXIV_CRAWL_DELAY_MS`）、S2 1250 ms（pipeline の `S2_KEYED_INTERVAL_MS`、#555。同じ値であることをテストで固定）。PR2b で arXiv は 16.5 s（Crawl-delay＋client の猶予 1 s 以上、テストは等号から不等号に）に変えた。§1.5 の規則（background は資源ごとに先の予約 1 件まで、quick の横取り、quick の間は arXiv の background を止め S2 は `PACER_S2_BACKGROUND_SHARE` 回に 1 回 = 既定 4、使われない予約は予定時刻＋5 s で期限切れ＝送ったとみなす）を実装した。割合で得た S2 の background の枠は横取りしない（横取りすると割合が 0 になるため）。認証は Worker の secret `PACER_TOKEN`（未設定なら 503）、端点は `PACER_ENABLED == "1"` のときだけ（既定は 404）なので、マージしても本番の動きは変わらない。migration v2 の後は、それより前の版へ `wrangler rollback` できない（Cloudflare の制約。runbook の ↩ Worker）。PR2 = pipeline の client（送る前に予約、待ちの後にタイムアウトの時計、届かなければ今の pacer、`PAPERPILOT_PACER_URL`）、PR3 = 受け入れ条件 (1)〜(4) の測定。`PACER_TOKEN` の登録はオーナー。
  - **PR2（ブランチ `feat/742-stage1-pacer-client`）**: pipeline に `PacerClient`（`apps/pipeline/src/lineage/shared/pacerClient.ts`）を足し、S2 の pacer（`S2CitationSource` の送信の直前。`pace()` を共有する #560 の abstract fallback・#562 の citation counts も通る）と arXiv の pacer（`ArxivPacer`、`processArxivPacer()`）の両方から、run の中の間隔を守った後で予約を取る。§1.5 の「段階 1 の送り方」のとおり（`waitMs` で待つ、猶予を超えたら取り直し、background は commit で確保して 200 のときだけ送る、quick は commit しない、429 は待って取り直し、届かなければ今の pacer）。**`PAPERPILOT_PACER_URL`（リポジトリの variable）と `PAPERPILOT_PACER_TOKEN`（secret）の両方があるときだけ動き、無ければ 1 件も余分に送らない**（監査済み 4 テーマのバイトは変わらない。テストで固定）。レーンは `PAPERPILOT_PACER_LANE`（`quick` のときだけ quick、既定は background）: theme-on-demand の初回の生成の step（公開済みテーマの再依頼を含む）だけ `quick`、expand の step・`regen-themes`・`conference-lineage-regen`・`collect-weekly` の会議の家系図の step は `background`。runId は `GITHUB_RUN_ID-GITHUB_RUN_ATTEMPT`。workflow は S2・arXiv を呼ぶ 5 つの step にだけ 2 つの値を渡す。Worker 側はレビューの軽微な指摘（commit が次の予約を広げるテスト、content-type 415 のテスト、墓標の件数の上限 256、横取りと確保の競合のテスト）を直した。PR2 の時点で通らなかった S2 の呼び出しのうち、種の検索と collect は PR2b で通した（残りは §1.5 の一覧）。
  - **PR2b（ブランチ `feat/742-stage1-pacer-pr2b`、#751 の Opus レビューの「有効にする前に必ず直すこと」）**: (1) arXiv: 遅れを reserve の要求を出す前から測り、猶予 1 s、DO の arXiv の間隔 16.5 s。(2) S2: 同じ測り方で猶予 150 ms、間隔 1250 ms のまま。(3) 429 の待ち・取り直しの回数では Pacer を切らない（step の timeout まで待つ）。切るのは届かない・時間切れ・5xx・404・401/403・約束を外れた返事だけ。(4) `discoverSeeds` の `paper/search`・`paper/batch` と、collect-weekly の collector の S2（source・citation/author の signal）を `withPacerGate` で通す（env が無ければ deps をそのまま渡す＝1 バイトも変わらない。テストで固定）。collector の step にも 3 つの値（lane は background）を渡した。軽微: Pacer の fetch は `redirect: "error"`、`waitMs` 0 の background は commit しない、`ArxivPacer` は全体の枠を待つ間に来た demand に枠を渡す、§1.5 に `arxiv` の資源の範囲と Pacer の外の S2 の呼び出しの一覧。
  - **有効にする手順（オーナー）**: (1) `openssl rand -hex 32` などで作った同じ値を Worker の secret `PACER_TOKEN`（`cd apps/api && pnpm exec wrangler secret put PACER_TOKEN`）と GitHub の secret `PAPERPILOT_PACER_TOKEN` に入れる。(2) GitHub のリポジトリの variable `PAPERPILOT_PACER_URL` = Worker の origin（`https://paperpilot-themes.<subdomain>.workers.dev`、末尾の `/api/...` は付けない）。(3) Worker の `PACER_ENABLED` を `"1"` にする: `apps/api/wrangler.jsonc` の `vars` に `"PACER_ENABLED": "1"` を足す小さな PR（develop へのマージで deploy される）、または `wrangler secret put PACER_ENABLED`（値 `1`）。dashboard で var を足すだけだと、`wrangler.jsonc` に `keep_vars` が無いので次の deploy で消える。(1)〜(3) のどれが欠けても client は今の pacer だけで動く（(1)(2) が無ければ client 自体が off、(3) が無ければ 404 を見て off）。戻すときは (3) を外すだけ。
  - **#766（ブランチ `fix/766-pacer-livelock`）**: 段階 1 PR3 の測定の livelock（S2 の background の枠が往復 2 回で必ず猶予を外し、他の run の 429 が数え上げを戻した）を直した。中身と証明は §1.5 の「#766 で直したこと」。受け入れ条件 (4) は上の表のとおり「同じ日・同じキャッシュでの Pacer on/off の比較」に変えた（公開中の監査済みテーマは 2026-10-11 の版で、今の作り直しは Pacer と無関係にもう一致しない）。`PACER_S2_BACKGROUND_SHARE` は測れていないので既定 4 のまま。DO の API は後方互換（`span`・`sendWithinMs` は足しただけで、古い client は今までどおり動き、新しい client は古い DO に対して安全側に動く）。マージと Worker の deploy の後に `PACER_ENABLED` を戻して (1)〜(4) を測り直す（戻すのはこの PR ではしない）。#768 の Opus レビュー（FAIL）の直し（fail closed・資源ごとの span・arXiv は広げない・kill switch の 120 s ごとの確かめ直し・S2 1600 ms）は §1.5 の「#768 の Opus レビューで直したこと」。
  - **#769（ブランチ `fix/769-pacer-reenable-guards`）**: #768 の再レビュー（PASS）の追加の指摘を、再び有効にする前に 1 つの PR で入れた: run の中の全体 → 今の pacer で送信中の全体の枠も待つ（b2）、決まった設定の誤り（401/403・`client_outdated`・10 分答えなし）で終了コード 8 で早く終える、古い client の締め出し（`v: 2`、無ければ 429 `client_outdated`）。中身と証明は §1.5 の「#769」。DO の API は新しい client と古い DO の組では後方互換（古い DO は `v` を無視する）、古い client と新しい DO の組は 429 で止まる（意図どおり）。
  - **#771（ブランチ `fix/771-pacer-guard-followups`）**: #770（#769）の Opus レビューの提案を再び有効にする前に入れた: 今の pacer の送信は待った後にモードを確かめ直す（CX2）、Worker の前で止められた 401/403（本文が JSON でない）はそう出す、reserve は答えるが commit が失敗し続ける繰り返しにも 10 分の上限、下の条件 (d) をブランチの中身の走査に置き換え。collect-weekly の終了コード 8 での途中までの package はオーナーの判断待ち（実装しない）。中身は §1.5 の「#769」の箇条。
  - **Pacer を再び有効にする条件（#768 レビュー C5、#769 で追加。全部満たすまで `PACER_ENABLED` を戻さない）**: (a) **Pacer を使う workflow（`theme-on-demand.yml`・`regen-themes.yml`・`collect-weekly.yml`・`conference-lineage-regen.yml`・`pacer-measure.yml`）に in_progress・queued・waiting・pending・requested の run が 0 件**（`gh run list --workflow <file> --json status` を全部確かめる。途中で有効にすると、今の pacer で動いている run と Pacer の run が最大 120 s 並ぶ）。(b) **live の Worker の版がこの PR のマージより後**（`wrangler deployments list` の最新の時刻 > `gh pr view 768 --json mergedAt`、その後に `apps/api` を変えた PR が無いこと）。古い DO（S2 1400 ms・arXiv の span あり・待ち人の先頭を捨てる）に新しい client をつなぐと、client は猶予を「`intervalMs` − 1300 ms」= 100 ms に縮めるので間隔は保つが、往復の遅れでほとんどの枠を外す（#766 の livelock に近い）。(c) 有効にした直後に `reserve` が 200 と `intervalMs: 1600` を返すことを 1 回確かめる（#769 の後は本文に `"v": 2` を付ける。付けないと 429 `client_outdated` が返る＝古い client の締め出しが効いている確かめにもなる）。(d) **#769 のマージより前に始まった run を re-run しない**（re-run は古い SHA の client を使う。#769 の DO は 429 `client_outdated` で止めるので間隔は破らないが、その run は step の timeout まで待って失敗する。新しく dispatch し直す）。**origin のどのブランチにも PR2 の版の client が無いこと**を確かめる（#771 で置き換え。PR2 の版だけは 429 の待ちが 15 分を超えると今の pacer に戻る。§1.5 の「#769」）: `git fetch --prune origin && for b in $(git branch -r | grep -v -- '->'); do git grep -l 'PACER_MAX_BACKOFF_MS = 15' "$b" -- 'apps/**/*.ts'; done` の出力が**空**であること（1 行でも出たら、そのブランチを消すか直すまで有効にしない）。前の版の「`feat/742-stage1-pacer-client` で dispatch しない」は、そのブランチが消えた今は意味が無く、もう 1 本の危ないブランチ（`fix/750-groq-free-plan-pacing`）を見落としていた。名前ではなく中身で調べる。2026-12-20 に 78 本で空を確かめた（有効にする直前にもう一度）。(e) live の Worker の版が #769 のマージより後（(b) と同じ確かめ方）。(f) 測定の run（`pacer-measure.yml`）では stats の行の `req_per_day_s2`・`req_per_day_arxiv` を必ず読み、Workers Free の 1 日 10 万要求（`/api/themes` と共有）に余裕があることを確かめる。kill switch の 120 s ごとの確かめ直しは多重の守りで、(a) の代わりにはならない。止めるとき（kill switch）も同じく、動いている run は最大 1 間隔＋予約済みの 1 枠だけ全体の外になる（§1.5）ので、止めるのは問題が見えたときだけにする。
- **段階 2 の実装（Issue #758）**: 支払いと deploy が要らない部分から PR に分ける（#758 の表）。PR1 = 受け入れ条件 (1) の前提の**オフライン再生**（2026-12-20、ブランチ `feat/758-offline-replay`）、PR2 = Container の雛形（`docker/pipeline/Dockerfile`・`.dockerignore`・PR で build だけする `container-image.yml`。秘密が無いこと・非 root・ネットワークなしで CLI とモデルが読めることを CI で確かめる、受け入れ (4) の image の側）、PR3 = outbound intercept の handler とテスト（(5)）、PR4 以降（Workflow・R2・測定）はオーナーの Workers Paid の後。
  - **PR1 の使い方**: (a) GitHub の runner で `PAPERPILOT_OFFLINE_CAPTURE=<新しい dir>` をつけてテーマの CLI を普通に流す（snapshot = `manifest.json`・`cache/`（開始時の `lineage-cache` の写し、`models/` を除く）・`http/index.jsonl`＋`http/bodies/*.gz`）。(b) runner と Container の両方で同じ引数に `PAPERPILOT_OFFLINE_REPLAY=<dir>` をつけて流し、`lineage.json` のバイトを比べる。再生はネットワークを使わず、snapshot に無い要求は URL を名指しして exit 7（その出力は使わない）。時刻は snapshot の時刻に固定、キャッシュは snapshot の一時的な写し（リポジトリのキャッシュは触らない）、埋め込みのモデルは手元のファイルだけ（Container では image の中）、全体 Pacer は使わない、鍵は有無だけを置き字で再現する（snapshot に鍵の値は入らない。URL の `api_key`・`mailto` などは伏せる）。監査済み 4 テーマを公開中の `lineage.json` と比べるときは、公開中のファイルを `--output` の先に置いてから再生する（publish guard は `--output` の先を「公開中」として読む）。
  - **PR1 で分かっている限界**: (1) 照合は要求ごとの順番なので、時間で決まる道（再試行の締め切り・先読みの取り消し）が記録と違う順に進むと出力が変わりうる（そのときは exit 7 になるか、バイトが違って見つかる）。(2) 再生でも arXiv の 15 s など run の中の間隔は待つ（10 ページで約 150 s）。(3) `new Date()` から年だけを取る所（種の順位・trending）は時刻を固定していないので、年をまたいだ再生は違いうる。(4) snapshot の `cache/embeddings` はそのまま使うので、埋め込みの数値の一致（q8 ONNX）まで確かめるときは、そのディレクトリを消してから再生する。(5) **Retry-After は実時間で待つ**: 記録に 429＋`Retry-After` があれば、再生でもその秒数を本当に待つ（S2 の後退・arXiv の 503 など）。出力は変わらないが再生が遅くなり、待ちの間に締め切り（`overallDeadlineMs`・`AbortSignal.timeout`）が切れる道は記録と違う順に進みうる（→ (1) と同じく exit 7 かバイトの違いで見つかる）。(6) **同じ要求の同時実行の順番**: 同じ method・URL・本文の要求には記録の順に答える（1 回目の答え、2 回目の答え …）。同じ要求が並行に出る所（先読みと demand が同じ URL を同時に取る、など）では、どちらが先に `fetch` を呼ぶかが実行ごとに変わりうるので、記録で 1 回目が 429・2 回目が 200 だった場合などに答えが入れ替わりうる。今の CLI は同じ URL を同時に 2 回出さない作り（キャッシュと in-flight の共有）なので実害は見ていないが、保証ではない。
  - **段階 2 の手直し（ブランチ `feat/758-stage2-hardening`、#758 の PR1・PR2 の Opus レビューの次の PR の提案）**:
    - 再生: `finish()` の後も `fetch` は全部拒む（遅れて走る先読みが本物のネットワークに出ない。テストと埋め込みの呼び出し側は `releaseNetwork()` で戻す）。再生で埋め込みのモデルが読めない・動かないときは規則だけに黙って落ちず、snapshot に無い要求と同じく **exit 7**（`failClosedEmbedder`）。
    - manifest に run の記録: 引数（パース後、`--output`・`--result-json` のパスは除く。runner と Container でパスが違っても同じに見える）・動きのフラグ（`PAPERPILOT_*` のうち鍵・連絡先らしい名前、`PAPERPILOT_OFFLINE_*`・`PAPERPILOT_PACER_*`・`PAPERPILOT_FIXTURE_*`・`PAPERPILOT_IMAGE_REVISION` を除いたもの、と `R2_9_CACHE`。例 `PAPERPILOT_LINEAGE_LLM`・`*_PREFETCH`・`PAPERPILOT_S2_RELATIONS`・`PAPERPILOT_S2_READAHEAD`）・git SHA（image の `PAPERPILOT_IMAGE_REVISION`、無ければ `GITHUB_SHA`、無ければ `git rev-parse HEAD`）・記録の run の終了コード。**引数かフラグが違う再生は exit 2 で拒む**（比べても意味が無い）。`PAPERPILOT_OFFLINE_ALLOW_MISMATCH=1` なら警告だけで進める。**git SHA の違いは警告だけ**（新しいコードで古い snapshot を再生して確かめるのは正しい使い方）。古い snapshot（記録なし）は警告だけ。
    - 秘匿のクエリの名前は固定の一覧ではなく正規表現（`key`・`api_key`・`apiKey`・`access_token`・`client_secret`・`sig`・`password`・`mailto`・`email` など）。
    - 記録の終わりに snapshot の全部（`http/index.jsonl`・**展開した `http/bodies/*.gz`**・**`cache/`**）から、その run の鍵の値（env と `.env`、鍵らしい名前すべて）と、URL の秘匿のクエリで送った値を探す。見つかれば snapshot を未完了のままにして（再生が拒む）**exit 7**、ファイル名だけをログに出す（値は出さない）。API が要求の URL を答えに写す場合もこれで止まる。
    - Container の雛形: `.dockerignore` と CI の秘密の検査に `**/.dev.vars*`・`**/.npmrc`・`**/*.pem`（と `*.key`・`*.p12`）。Dockerfile の `# syntax=docker/dockerfile:1` は**削除**（digest で固定する代わり。build のたびに動く frontend の image を取りに行かない。使っている構文は builder に入っている frontend で足りる）。`packageManager` を `pnpm@10.34.6+sha512.<npm の integrity>` に（corepack がダウンロードを確かめる）。`container-image.yml` の paths に `pnpm-workspace.yaml`・`tsconfig.base.json`・`packages/core/**`・`apps/pipeline/src/lineage/theme/cli.ts`。モデルの bake は読んだ 4 つのファイル（`config.json`・`tokenizer.json`・`tokenizer_config.json`・`onnx/model_quantized.onnx`、`<cache>/<repo>/<revision>/` の下）の **sha256 を固定値と照合**し、違えば image の build を落とす。
    - **しないこと（任意の提案）**: pipeline だけの install（`--filter`）はしない。§1.3 のとおり、公開前のデータのテストと公開後の全検査（web build を含む）を同じ image で流すため。
    - **PR3・PR4 への注意**: (a) CA の読み込み（`NODE_EXTRA_CA_CERTS`）は image の `ENTRYPOINT`（`docker/pipeline/entrypoint.sh`）にある。公式の例のように `container.start({ entrypoint })` で entrypoint を上書きしない（上書きすると HTTPS の intercept が全部 TLS の失敗になる）。引数は `CMD` 側で渡す。テストで ENTRYPOINT を固定した。(b) R2 からキャッシュを戻すとき `data/state/lineage-cache/models/` を消さない・上書きしない（モデルは image の中にしか無く、Container はダウンロードできない。snapshot の `cache/` にも `models/` は入らない）。戻すのは `models/` 以外のディレクトリごと。
  - **PR3 の測定の結果（2026-12-20、#755 の `pacer-measure.yml`）: 受け入れ不可。kill switch で Pacer を止めた**（2026-12-20 01:24 JST に Worker の secret `PACER_ENABLED` を削除。`reserve` は 404 になり、どの run も今の pacer だけで動く。`/api/health` は 200）。
    | 条件 | run | 結果 | 判定 |
    |---|---|---|---|
    | (1) 2 本同時（background × 2、cold） | 50504298926（flash-attention）、50504298988（mixture-of-experts） | **S2 の送信 0 件のまま 2 本とも 60 分の timeout**（build は失敗扱い、stats の行は消えた）。arXiv は flash-attention だけ 5 件、同じ run の中の最小の間隔 16,203 ms（DO の時計、`nb_B − (nb_A + late_A)`）、late 266〜297 ms。run をまたぐ組は 0。間隔の違反は無い | **不合格**（測れない） |
    | (2) 裏の rebuild ＋ quick | — | 流していない（下の原因が直るまで、background の run が「too slow」で今の pacer に落ちて全体の間隔の外で S2 に送るため） | 未実施 |
    | (3) HTTP のタイムアウト | 上の 2 本＋warm 4 本 | 0 件（ただし cold の 2 本は S2 を 1 件も送っていない） | 一部のみ |
    | (4) 監査済み 4 テーマの warm の作り直し | 50510769010・50511199096・50511541463・50513457962（Pacer は off＝404 で今の pacer） | 4 本とも build 0、`identical_except_generated_at=false`。種（`meta.seeds`）が変わり、`citation_detail_version` が増えた（公開中は 2026-10-11 の版）。ノード 14→16・21→17・20→16・34→32 | **公開中のバイトとは一致し得ない**（Pacer と無関係の上流・コードの変化） |
    - **原因（S2 の background の livelock）**: background は reserve の後に commit が要り、遅れは reserve を出す前から測るので、遅れ ≒ reserve の往復 ＋ commit の往復（arXiv の送信で reserve の往復 p50 140 ms・最大 296 ms、arXiv の late 266〜297 ms）が S2 の猶予 150 ms をいつも超える。毎回 lateClaim／猶予切れで取り直し、もう一方の run の `background_busy` の 429 が「猶予切れ 15 回で今の pacer へ」の数え上げを毎回 0 に戻すので、2 本とも抜けられない（2 本で約 1,350 回の予約と 900〜1,200 s の 429 の待ち）。1 本だけなら 15 回で今の pacer に落ちる（全体の間隔の保証が消える）。
    - **Worker の要求**: livelock の間、2 本で外からの `/api/pacer/*` が 35.5 s に 81 件（≒ 1 本あたり 1.1 件/s ≒ 9.9 万件/日）。Free の 10 万/日（`/api/themes` と共有）を 1 本の詰まった run でほぼ使い切る。正常なら background 1 送信あたり 2 件（reserve＋commit）、quick 1 件。
    - **直すこと（再び有効にする前に）**: (a) commit した background の枠は DO が予約の基準を claim の時刻に動かすので、遅れは commit の要求を出す前から測り、許す幅は「間隔 − 上限」= 250 ms にする（次の枠まで ≥ 1,250 − 片道 ≥ 1,000 ms）。(b) quick の S2 も reserve の往復だけで p99 が 150 ms を超えるので、猶予を 300 ms・間隔を 1,400 ms にするか、往復の半分で数える。(c) `background_busy` の 429 は猶予切れの数え上げを 0 に戻さない。(d) 1 回の acquire で予約の回数に上限を置き、超えたら警告して今の pacer へ（Worker の 1 日の量を守る）。(e) 2 本の background と往復 140 ms を模したテスト。(f) `pacer-measure.yml` は cancel（SIGINT/SIGTERM）でも stats の行を出し、cold の background の `timeout-minutes` を延ばす。
    - **(4) の測り方を変える**: 公開中の監査済みテーマは今のコードと上流では作り直しても同じにならないので、「同じ日・同じキャッシュで Pacer on と off を作り、2 つの出力が `generated_at` を除いて一致」で測る（段階 2 のオフライン再生と同じ考え方）。
    - **#773 の `pacer` 入力（`pacer-measure.yml`）**: `pacer=on`（既定）はすべての送信が全体の Pacer を通る。`pacer=off` はその run の Pacer の env を外し、run の中の pacer だけで送る。この送信は**全体の Pacer の台帳の外**にあり、ほかの run はこれを見ず待たない。だから `off` は、S2・arXiv を送るほかの run（`pacer-measure`・`theme-on-demand`・`regen-themes`・`conference-lineage-regen`・`collect-weekly`）が 1 本も待ち・実行中でないときだけ流す。build の前の手順がこれを `gh run list`（`in_progress`・`queued` ほか、自分の run を除く）で確かめ、あれば失敗する（権限は `actions: read` だけ足した）。確かめるのは始まるときの 1 回だけなので、終わるまでほかの run を手で流さない（Web の依頼の `theme-on-demand` は止められず、重なると鍵の上限を超えて 429 になりうる。両方とも後退する）。on と off は同時に流さず、続けて 1 本ずつ流す（concurrency `pacer-measure`、`cancel-in-progress: false`。GitHub は待ちの run を 1 本しか残さないので、2 本目は 1 本目が始まってから流す）。`off` では `::warning::` を出す。
    - **注意**: cold の run でも git で追跡している `search_*.json`・`references_*.json`・`citations_*.json` は残るので、S2 の送信数は少なめに出る。`PACER_S2_BACKGROUND_SHARE` は測れていないので既定 4 のまま。
  - **PR3 の測り直しの結果（2026-12-20 04:30–05:05 JST、#768・#770 の後、develop `e9f67bf5`、`PACER_ENABLED` は有効のまま）: (1)・(3) 合格、(2) 条件つき合格、(4) 未実施**（(4) はこの後の「(4) の測定」で合格）（結果の表と stats の全部は #755・#742 のコメント）。測定中は `wrangler tail` を見張り、5 分の平均で 8 万/日超・livelock（10 分間 429 だけ）・Worker のエラー・health の異常で kill switch を入れる設定にしたが、一度も当たらなかった。
    | 条件 | run | 結果 | 判定 |
    |---|---|---|---|
    | (1) cold の background × 2 同時（arXiv 40） | 50530090099（flash-attention）、50530114364（mixture-of-experts） | S2 の送信 38・47 件、2 本とも完了。run をまたぐ最小の間隔（DO の時計）**S2 1,386 ms・arXiv 16,316 ms**。違反 0 | 合格 |
    | (2) 裏の rebuild ＋ quick（graph-neural-network、arXiv 10） | 裏 50531941416（flash-attention）＋ quick 50531986921（20 s 後）。quick だけ 50531424195・50533047326 | DO の待ち（`waitMs`）の最大 16,053 ms ≤ 16.5 s。quick の最初の arXiv の 1 ページだけ acquire 全体で 36,991 ms（quick の runner で topic gate の埋め込みが約 7.5 s イベントループを止め、猶予 1 s を 2 回外した）。quick の S2 の Pacer の待ちの合計は裏なし 25.8・26.3 s、裏あり 27.2 s（差 +1.2 s < 10 s） | 条件つき合格 |
    | (3) 予約の待ちの HTTP のタイムアウト | 上の 7 本 | 0 件 | 合格 |
    | (4) Pacer on/off（同じ日・同じキャッシュ） | 50536679606・50537239230（FA on/off）、50537809960・50538180682（MoE on/off）、対照の on 50538639815・50539056756 | 下の「(4) の測定」 | 合格（Pacer は中立） |
    - stats: 全 7 本で lateClaims 0、graceRetries 0〜2（quick の猶予切れ）、`in_flight_waits` 0、fail closed（`probes`・`closed_wait_s`）0、exit 8 0、mode は全部 global、span の拡大 0。reserve の往復 p50 157〜220 ms・p99 289〜391 ms（1 本だけ 1,492 ms、上のイベントループの止まり）。
    - Worker（Free、1 日 10 万を `/api/themes` と共有）: 35 分で `/api/pacer/*` 660 件、エラー 0。最も多い窓は 60 s で 1.37 件/s、120 s で 1.08 件/s、300 s で 0.70 件/s（6.0 万/日相当）。cold の background 2 本の stats の `req_per_day_*` の合計は 7.4 万/日。
    - 決めたこと: `PACER_S2_BACKGROUND_SHARE` は **4 のまま**（差 +1.2 s）。ただし quick の間、裏は arXiv の待ち（245 s）で止まり S2 を 2 件しか送らなかったので、割合いっぱいの負荷は未測定。段階 4 の同時依頼の測定で測り直す。
    - 残り: (a) (4) は下の「(4) の測定」で済み。(b) quick の arXiv の猶予切れ: 埋め込みを worker thread に出すか、埋め込みの間は arXiv の予約を取らない（別 Issue）。(c) 段階 4 で同時の run が増える前に、background の reserve＋commit を 1 回にまとめるか Workers Paid を検討する。
  - **(4) の測定（2026-12-20 05:35–06:05 JST、#773・#774 の後、develop `f484abba`、`PACER_ENABLED` は有効のまま）: 合格（Pacer は中立）**。結果の表は #742・#755 のコメント。warm・background・arXiv 40 で、flash-attention（FA）と mixture-of-experts（MoE）を on → off の順に 1 本ずつ続けて流し（前の run の終了後に次を dispatch、off はガードで他の S2・arXiv の run が無いことを確認）、Pacer on どうしの対照として on をもう 1 本ずつ流した。6 本とも同じキャッシュのキー `upstream-fetch-cache-v1-48715437847-1` を復元し、build は全部 0。tail の監視は一度も当たらず、kill switch は使っていない。
    | 組（`generated_at` を除く） | 一致 | 違い |
    |---|---|---|
    | FA on 50536679606 vs off 50537239230 | いいえ | 辺 2 本の `provenance.evidence.sha256`、うち 1 本の `citation.intents` の並び順 |
    | FA on 50539056756 vs on 50536679606 | いいえ | 同じ 2 本・同じ種類（Pacer on どうし） |
    | MoE on 50537809960 vs off 50538180682 | いいえ | `meta.completeness.expansions_attempted` 13 / 12 だけ（ノード・辺は同じ） |
    | MoE on 50538639815 vs off 50538180682 | はい | — |
    - 違いの分類: (1) FA は**上流の非決定性**。キャッシュが古く warm でも S2 の references を 16 件 live で取っていて、S2 は引用側 Ring Attention の `intents` を毎回違う順で返す（3 回で 3 通り）。pipeline はその順を出力し、evidence の sha256 の入力にも入れる。ラベル・確信度・引用文の sha は同じ。(2) MoE は**run ごとの非決定性**: on 50537809960 だけ ancestors の段で 1 ノード多く（後で落ちる）、off と on 50538639815 は一致。(3) **Pacer が原因の違いは無い**: どの違いも Pacer on どうしで再現した。off は自分の間隔で送るので 429 の直前の間隔が短く（最小 1250 ms、on は 1773 ms 以上）429 も多めだが、出力の違いには結びついていない。直し（`intents` を並べてから出す・hash する、ancestors のノードのログ）は #778。
    - **これで段階 1 の受け入れ (1)〜(4) の測定は完了**: (1)・(3)・(4) 合格、(2) は条件つき合格（quick の arXiv の猶予切れ、#776 で追う）。字句どおりの「on と off の 1 組がバイト一致」は FA では #778 を直すまで満たせない（MoE は満たした）。
    - #774 の再レビューの提案（ガードに `stage0-s2-probe.yml`・`gh run list --all`・conference-on-demand と collect-daily-watch の注）は #777。
- 段階 0・1 は今の GitHub の経路の改善でもあり、移行をやめても無駄にならない。§3.3 の GitHub 側の最適化も同じ。
- 段階 2 に進む条件: 段階 0 の結果に関係なく進めてよい（目的 (b) は速さとは別）。ただし段階 0 で「Cloudflare からの方が 429 が多い」「arXiv・OpenAlex が Cloudflare の送信元を拒む」と出たら、その要求だけ GitHub に残す案を検討する。
  - **PR3 = outbound intercept の handler（ブランチ `feat/758-outbound-intercept`、2026-12-20）**: `apps/api/src/egress/`（`policy.ts`・`handler.ts`・`pacer-hook.ts`・`index.ts`）。Worker の実際の配線（`WorkerEntrypoint`・`interceptOutboundHttps` の登録）は PR4（Workers Paid の後）で、PR3 は配線に依らない純粋な関数とテストだけ。deploy も Cloudflare の資源も無い。
    - **許可リスト**（pipeline のソースを grep して確かめた）: `api.semanticscholar.org`（S2）・`api.openalex.org`・`arxiv.org`（HTML）・`export.arxiv.org`・`api.crossref.org`・`sparql.dblp.org`（DBLP は SPARQL の POST）・`huggingface.co`（HF Papers の API、`/api/papers/` だけ）・`api.groq.com`（`/openai/v1/` だけ）・`api.github.com`・Pacer の Worker の origin（`EGRESS_PACER_ORIGIN`、`/api/pacer/` の POST だけ）。**埋め込みモデルの CDN は入れない**（モデルは image に焼いてある、#762）。完全一致だけで、サブドメイン・末尾の `.`・IP は通さない。
    - **登録の形**: 許可するホストごとに `interceptOutboundHttps(host, Egress({ props: { registeredHost: host } }))`（HTTP も同じ handler に登録し、handler が拒む）、最後に `*` を全部拒む handler にする。handler は URL のホスト（= Container が書く `Host` ヘッダー）が `registeredHost`（= TLS のサーバー名で選ばれた登録）と一致しなければ拒む。これが `Host` の偽装への答え（公式の注意、#719 のレビュー）。
    - **拒むもの（受け入れ (5)、テストで固定）**: 許可リストに無いホスト（403）、`http:`（すべてのホストで 403、鍵は平文に出ない）、userinfo・既定以外のポート、`Host` の偽装（403 `host_mismatch`）、規則に無い method（405）・パス（403）、1 MiB を超える本文（413）、**鍵を付けた要求の別ホスト・別スキーム・別ポートへの 3xx**（`redirect: "manual"` で受けて `Location` を確かめ、502。`Location` も Container に渡さない）。鍵の無い要求の 3xx はそのまま返す（Container が追う次の要求がまた handler を通って検査される）。
    - **鍵**: Container は鍵を持たない。Worker の secret `EGRESS_S2_API_KEY`・`EGRESS_OPENALEX_API_KEY`・`EGRESS_GROQ_API_KEY`・`EGRESS_GITHUB_TOKEN`・`PACER_TOKEN` から、そのホストの鍵だけを付ける（1 つの鍵は 1 つのホストだけ、テストで固定）。Container が送った鍵らしいもの（`authorization`・`x-api-key`・`cookie`・`proxy-*`・`cf-*`・`x-forwarded-*` などのヘッダー。PR4 前の手直しで `x-goog-*`・`x-amz-*`・`private-token`・`x-access-token` も）は**どのホストでも捨てる**。鍵らしいクエリ（`api_key`・`key`・`token` など）は手直しで「捨てる」から「**400 で拒む**」に変えた（下の「PR4 の前の手直し」）。**OpenAlex は常に鍵を付ける**（段階 0: Cloudflare の送信元の鍵なしの予算は 0）。Groq と Pacer も常に。S2 と GitHub は Container が鍵のヘッダーを送ったときだけ（`on-request`。今の「鍵があれば鍵の道、`fetchRelated` は鍵なしで 3.5 s 間隔」の分け方をそのまま保つ）。Container の env は鍵の名前に置き字 `injected-by-egress` を入れる（今のコードが鍵の道を選ぶため。値は捨てられる）。secret が無いときは鍵なしで送らず 503（気づけるように）。
    - **漏れ**: 応答から `set-cookie` を落とし、secret の値を含む応答のヘッダーは `[redacted]` にする。エラーの本文は固定の JSON（上流のエラー文・URL・ヘッダーを含めない）。ログはホスト・パス（クエリなし）・状態・捨てたヘッダーとクエリの**名前**だけで、最後に secret の値を伏せてから出す。テストは全テストのログと応答に secret が 1 つも出ないことを最後に確かめる。
    - **全体 Pacer のフック**: S2（鍵を付けるときだけ）と arXiv は、Container が予約 ID をヘッダー `x-paperpilot-pacer-reservation` で送り、handler が今の Pacer の `commit` で枠を確保してから送る（200 = 送る。手直しで `consume: true`＋`firstClaim: true` のときだけに変えた（下）。409 `too_early`・`preempted`、404・409 `cancelled` = 429 と `x-paperpilot-pacer: retry` で返し、Container は予約し直す。Pacer が答えないときは 503 で送らない）。予約 ID が無ければ 428、資源の違う ID は 400。ヘッダーは上流に送らない。`commit` は anchor を前にしか動かさないので、間隔は広がる方にしか動かない（§1.5）。quick の予約もここで確保する（DO の要求が 1 送信に 1 回増える。段階 2 は Workers Paid）。フックを渡さないとき（`pacer: null`）は今の run ごとの pacer だけで、ログに `pacer: off`。
    - **PR4 で要ること**: `WorkerEntrypoint` と登録（上の形、`start()` の前、entrypoint は上書きしない）、Container の env の置き字、pipeline の `PacerClient` が予約 ID をヘッダーで送ること（今は送らない）と、Pacer の URL を Container から intercept 経由で呼ぶこと（token は intercept が付ける）、`EGRESS_*` の secret の登録（オーナー、§5.5）。
  - **PR4 の前の手直し（#763・#764 の Opus レビューの「PR4 で本番につなぐ前に必ず直すこと」、ブランチ `fix/758-egress-must-fix`、2026-12-20）**:
    - **予約は 1 回だけ使える**: 以前は `commit` が同じ予約の 2 回目にも 200 を返し、egress はそれを許可とみなしたので、1 つの予約で何回でも送れた。`commit` の 200 に `firstClaim`（初回の確保なら true、再確認なら false）を足し、egress のフックは `{reservationId, consume: true}` で呼ぶ。DO は `consume` の初回を `consumedAt` に記録し、`firstClaim: true` は予約ごとに 1 回だけ。egress は `firstClaim === true` のときだけ送り、2 回目以降は 429（`x-paperpilot-pacer: retry`、理由 `already_used`）で予約し直させる。`firstClaim` の無い 200（この変更より前の Pacer）は 503 で送らない（使い回しを許すより止める方を選ぶ）。
      - **今の client（段階 1、本番で有効）との互換**: 普通の `commit`（`consume` なし）は今までどおり冪等で、2 回目も 200（`firstClaim: false` が付くだけ。pipeline の `PacerClient` は本文の `ok`・`error` しか読まないので動きは変わらない。`PacerClient` は commit を自分では再送しない＝届かなければ今の pacer に戻る、なので再送の扱いも変わらない）。公開の端点 `/api/pacer/commit` は `consume` を DO に渡さない（Container が intercept 経由で自分の予約を使い切って邪魔することもできない）。`consume` は egress から DO を直接呼ぶときだけ。client が自分で commit した background の予約も egress で 1 回は通る（`committedAt` と `consumedAt` は別）。
      - **本番への反映**: `apps/api/src/lib/pacer.ts`・`durable/pacer-object.ts` の変更は、マージでは本番に出ない。次の Worker の deploy で入る。DO の保存形式は `consumedAt` が増えるだけ（古い状態はそのまま読める）。
    - **本文の上限**: `request.arrayBuffer()` で全部読んでから 1 MiB を確かめていたのを、`Content-Length` を先に見て（1 MiB 超は 413、数字でなければ 400、どちらも読まない）、本文はストリームを 1 MiB の上限つきで読み、超えた時点で読むのを止める（413）に変えた（`readCappedBody`）。`Content-Length` が無い・嘘でも、読むのは上限＋1 チャンクまで。
    - **鍵らしいクエリは 400 で拒む**: 黙って消すと要求の意味が変わる（S2 の `/paper/search/bulk` の `?token=` は次のページの印で、消すと 1 ページ目を繰り返す）。`api_key`・`key`・`token`・`access_token`・`auth`・`password` などと、名前の終わりが `_key`・`-token`・`secret`・`signature` などのもの、`x-amz-*`・`x-goog-*` は 400 `egress_credential_param`（本文とログには**名前だけ**。値は出さない。64 文字を超える・記号を含む名前は `(unprintable)`）。例外はホストの規則に書いた完全一致だけ: S2 の `/graph/v1/paper/search/bulk` の `token`（`catalog/resolveAbstractReplacementsCli.ts` がページ送りに使う。テストでソースを grep して固定）。`mailto`（Crossref）は鍵でないので通す。
    - **推奨の分**: 鍵を付けた要求の 4xx/5xx の本文を 64 KiB まで読んで secret を伏せる（上流がリクエストのヘッダーを本文に写す場合。テキストは `[redacted]` に置き換え、64 KiB を超える本文と secret を含むバイナリは固定の JSON に置き換える。状態コードと `retry-after` はそのまま）。成功の本文と鍵なしの要求の本文はそのまま流す。
    - **#763 の推奨（オフライン再生）**: (a) capture でも埋め込みモデルが使えなければ snapshot を未完了にして exit 7、manifest に `model_unavailable`（理由）を残す（規則だけに落ちた出力は比べる基準にならない）。(b) 動きのフラグに `.env` だけで設定した `PAPERPILOT_*` も記録する（env が優先、`loadEnv` と同じ）。(c) snapshot に鍵の値が見つかったときのエラーに、env の**名前**（URL から知った値は `query parameter <名前>`）を出す（値は出さない）。(d) **snapshot を上げる処理（Actions の artifact・R2 など）は必ず `manifest.json` の `complete: true` を確かめる**（`assertSnapshotComplete(dir)`。未完了は鍵が見つかった・capture が途中で落ちた・モデルが使えなかったのどれか）。今は snapshot を上げる処理は無い。PR4 以降で作るときにこれを呼ぶ。
  - **PR4 = egress の配線と Container の設定（#816、ブランチ `feat/816-egress-wiring`、2026-12-20。Workers Paid の後）。マージしても本番は何も変わらない**:
    - **別の Worker `paperpilot-pipeline`（`apps/api/wrangler.pipeline.jsonc`、入口 `src/pipeline/worker.ts`）**。本番の `wrangler.jsonc`（`paperpilot-themes`、develop へのマージで Workers Builds が deploy）には Container も新しいクラスも足さない。理由（2026-12-20 に公式の文書と wrangler 4.147.0 で確かめた）: (a) `containers` の image に Dockerfile を指すと **`wrangler deploy` のたびに Docker で image を build して Cloudflare の registry へ push する**（Image Management「Push images during deploy」）。本番の設定に置くと develop のマージのたびに約 1.5 GB の build と Container の application の作成・rollout が Workers Builds で走り、build が落ちると本番の Worker の deploy まで止まる。(b) 同じファイルの `env` に置く案は、`triggers`（cron）などの継承できる項目が引き継がれ、本番のファイルに置くこと自体が事故の元なので、別のファイルにした（`-c` で明示したときだけ読まれる。`wrangler.preview.jsonc` と同じやり方）。(c) Container は動いている間だけ課金（start から sleep・停止まで）。この Worker は認証つきの start でしか Container を起こさないので、deploy した後も止まっている間の費用は registry の image の保存だけ。テスト（`test/pipeline/pipeline.test.ts`）で、本番の設定に `containers`・`PIPELINE`・`EGRESS_*` が無いこと、本番の入口が `src/pipeline/` を import しないことを固定し、本番の bundle（`wrangler deploy --dry-run`）が変更の前とバイト一致することも確かめた。
    - **scheduling policy は `durable_object`**（`default` は非推奨になった。`durable_object` は public beta）。`images.base` = `../../docker/pipeline/Dockerfile`（build context はリポジトリの root、`container-image.yml` と同じ）。この policy には `max_instances` が無いので、**§4.1 の天井 2 は Durable Object の名前 `shadow-0`・`shadow-1`（`PIPELINE_SLOTS`）で守る**（routes はほかの名前を受けない）。Container の形は、既定 `standard-3`（#1036。当初は `standard-1`、§1.3）。
    - **Container の大きさ（#1033、既定は #1036 で変更）**: 既定は **`standard-3`**（定数 `PIPELINE_INSTANCE`。#1033 までは `standard-1`。同じ入力の A/B で関門 約 157 秒 → 約 75 秒、G8 約 101 秒 → 約 47 秒）。本文で `standard-1` を名指しすれば今までと同じ大きさ。start の本文の任意項目 `instance` は `standard-1`・`standard-3`・`standard-4`（#1150）だけを受け、`ctx.container.start({ instance })` にそのまま渡す（この policy は start ごとに大きさを取り、省くと `lite` なので、既定でも明示して渡す）。ほかの値は 400 `invalid_instance` で何も始めない。DO の run の記録と `/status` の `run.instance` は、本文が名指しした run にだけ載る（省いた run の記録は従来とバイト単位で同じ。**省いた run は「そのときの既定」＝今は `standard-3`**。#1036 の前に省いた run の記録が残っていれば `standard-1` だった）。`run.instance` は**頼んだ大きさ**で、アカウントが断った大きさなら start 自体が失敗するので、動いた証拠ではない。Container が起動できずに終わった run（`monitor()` の拒みに終了コードが無い）は、理由の 1 行（最大 200 文字・鍵や長い token 状の並びは `[redacted]`・stack なし）を Worker のログに出す（#1036）。`/status` は従来どおり `failed`・`exitCode` null。`max_instances` は無いので、同時に動く数の上限は slot 2 のまま（standard-3 でも 2 × 2 vCPU・8 GiB・16 GB で、アカウントの上限より桁違いに小さい）。
    - **Pacer**: 本番の Pacer DO を **cross-script binding**（`script_name: "paperpilot-themes"`）で参照し、egress の `commit`＋`consume` を同じ台帳で行う（GitHub の run と Container が 1 つの台帳）。本番の側には何も足さない。
    - **intercept の登録**（`registerEgressIntercepts`、`start()` の前）: 許可リストの各ホストに HTTPS と HTTP の両方を `Egress({ props: { registeredHost: host } })` で登録し、**その後で** `*`（HTTPS）と全 HTTP を `EgressDeny`（403）に。公式の優先順位（ホスト名の登録は `*` より前でないと届かない）。`enableInternet: false`。登録の順・props・`*` が最後であることをテストで固定。
    - **CA**: `start({ entrypoint })` は image の ENTRYPOINT と CMD を置き換えるので、コマンドの先頭を必ず image の `/usr/local/bin/paperpilot-entrypoint` にする（`NODE_EXTRA_CA_CERTS` を設定してから残りを exec。§4.1 の「PR3・PR4 への注意」(a)）。続きは **`node --import tsx apps/pipeline/src/lineage/theme/cli.ts <引数>`**（image の既定の `CMD` と同じ。#817 の Opus レビュー L1 で `pnpm exec tsx` から直した: image の `pnpm` は corepack の shim で、build のときに取ってきた pnpm は root のキャッシュにあって消してあるので、USER node・`enableInternet: false` の Container では shim が pnpm をダウンロードしようとして CLI が始まる前に落ちる）。Dockerfile の ENTRYPOINT・`CMD` と一致し、pnpm・npx・corepack を通らないことをテストで固定。`container-image.yml` は `pipelineEntrypoint()` を image の中でソースから組み立て、その通りのコマンドを `--network none --user node` で走らせ、CLI まで届く（引数なしで exit 2・`--theme` を求める）ことを確かめる（このコマンドや egress のモジュールを変える PR でも走る）。走らせられるのはテーマの CLI だけ（引数は 64 個・各 512 文字まで、制御文字なし）。
    - **Container の env**（`pipelineContainerEnv`）: `PAPERPILOT_PACER_URL`（`EGRESS_PACER_ORIGIN`）・`PAPERPILOT_PACER_TOKEN`＝置き字・`PAPERPILOT_PACER_LANE`・`PAPERPILOT_PACER_RUN_ID`＝`cf-<runId>`（Container ごとの pid は同じになりうるので、pipeline の `pacerRunIdFromEnv` はこの env を優先する）。鍵の名前（`PAPERPILOT_S2_API_KEY`・`_OPENALEX_API_KEY`・`_GROQ_API_KEY`・`_GITHUB_TOKEN`）には、**対応する Worker の secret があるときだけ**置き字 `injected-by-egress`（secret が無ければ CLI は鍵なしの道へ。intercept の 503 を集めない）。秘密の値は env に入らない（テスト）。**Pacer の origin か `PACER_TOKEN` が無ければ start を 503 で拒む**（S2 の鍵と arXiv の Crawl-delay は GitHub の run と共有なので、Container が台帳の外で送ることはない）。
    - **予約 ID のヘッダー**（pipeline、`egressReservation.ts`）: `PacerClient.acquire()` は何も返さないので、`PAPERPILOT_EGRESS_PACER_HEADER=1`（Container の env だけ）のとき、client は渡した枠の ID を資源ごとの列に入れ、`globalThis.fetch` の包みが S2（鍵ヘッダーつき）と arxiv.org の要求に古い順に 1 つずつ `x-paperpilot-pacer-reservation` を付ける。同じ資源の 2 枠が同時に送られると ID が入れ替わりうるが、どちらも待ち終えた枠なので admit される（各 1 回）。送られなかった枠の ID は 5 s（DO の期限）で捨てる。ID の無い要求はそのまま出て intercept が 428 で拒む（黙って Pacer の外で送ることはない）。**GitHub の run は env が無いので 1 バイトも変わらない**（テスト）。対象のホストと条件は intercept の `STATIC_EGRESS_RULES` の `pacer` と同じであることを apps/api のテストで固定。`PAPERPILOT_EGRESS_*` はオフライン再生の「動きのフラグ」に数えない（runner の capture を Container で再生して exit 2 にならないように）。
    - **egress のフック**: `EGRESS_PACER_ENABLED == "1"` のときだけ有効（既定は off = `pacer: "off"`、run ごとの pacer と Container の client の予約だけ）。有効なのに `PACER` の binding が無ければ、間隔を付けるすべての要求を 503 で拒む（fail closed）。§1.5 の PR4 の宿題: **consume の 200 で `sendWithinMs` が負なら送らない**（`late` → 429 retry。枠は送ったとみなされ、間隔は広がる方にだけ動く）。テストは直す前に落ちることを確かめた。
    - **止め方と費用の天井**: DO は start の要求を返すとすぐ非活動になり、Container は `setInactivityTimeout` の時間を過ぎると止められるので、§1.3 の「1〜2 分」はこの使い方では run を殺す。そこで inactivity を **`PIPELINE_MAX_RUN_MS` = 90 分**にし、同じ時刻に DO の alarm で `destroy()` する（1 run の上限。2 slot × 90 分 = 最悪 3 Container-時間/起動）。CLI が終われば Container も終わる。`POST /api/pipeline/stop` で手で止められる。
    - **start・止め方の順序（#817 の Opus レビュー L2〜L4 で直した）**: (L2) run の記録と 90 分の alarm を **`container.start()` の前に**書く（前は start の後で、その間に落ちると alarm の無い Container が残りえた）。`start()` が投げたら alarm を消し、記録を前のもの（無ければ削除）に戻して 503 `start_failed`。(L3) 1 つの DO で start は 1 つずつ: DO の中の旗（`StartGate`、最初の `await` の前に立てる）で、start の途中に来た 2 つ目の start は 409 `starting`、stop も `starting` で断る（記録を終わらせて alarm を消した直後に start が Container を起こすのを防ぐ）。（#901 で改めた: 前は worker.ts が start 全体を `blockConcurrencyWhile` の中で走らせていたが、deploy 直後の最初の start では `container.start()` の後の `setInactivityTimeout` が新しい image の初めての起動を待って 30 s の上限を超え、DO が reset されて Container が起きず、記録だけが開いたまま 503 になった。今は start を `blockConcurrencyWhile` の外で走らせ、並びは `StartGate` だけで守る（start の途中の stop・alarm・`/status` の記録の締めは今までどおり断る）。start の中のランタイム呼び出し（intercept の登録全体、`setInactivityTimeout`）はそれぞれ `PIPELINE_START_STEP_TIMEOUT_MS`＝120 s で打ち切る: intercept が間に合わなければ何も書かずに 503 `intercept_failed`、`setInactivityTimeout` が間に合わなければログに残して 202（#869 の /status・alarm・要約がかけ直し、90 分の alarm が上限）。start の行に段ごとの時間（`checks=… intercepts=… record+launch=… timeout=…`）を出す。テストは `test/pipeline/startOutsideBcw901.test.ts`）。(L4) stop・alarm は**最終の結果（`stopped`・`timed_out`）を `destroy()` の前に書く**。`destroy()` で `monitor()` が reject しても、その callback は終わった記録を見て何も書かない（前は `failed` が先に書かれ、alarm の `timed_out` が消えた）。どれも直す前に落ちるテストを足した（`test/pipeline/pipeline.test.ts` の `#817 L1`〜`L4`）。
    - **端点**: `POST /api/pipeline/{start,status,stop}`（body に `slot`）。`PIPELINE_ENABLED` が `"1"` でなければすべて 404、`PIPELINE_TOKEN` が無ければ 503、bearer が違えば 401（定時間の比較、Pacer の端点と同じ）。フラグと origin は vars ではなく secret（設定ファイルの再 deploy で黙って切り替わらない）。
    - **Pacer の kill switch との関係**: 本番の `PACER_ENABLED` を外すと Container の client は reserve の 404 で今の pacer に移り ID を出さないので、`EGRESS_PACER_ENABLED=1` のままだと **Container の S2・arXiv の要求はすべて intercept で 428 になり、送られない（fail closed。Pacer の外で送ることはない）**。その run は S2・arXiv を使えないので、kill switch を入れたら Container の run を止める（`POST /api/pipeline/stop`）。
    - **`EGRESS_PACER_ENABLED` を切り替えてよいのは、動いている Container の run が 0 本のときだけ**（`POST /api/pipeline/status` を `shadow-0`・`shadow-1` の両方で見て `running: false`）。Container の env の `PAPERPILOT_EGRESS_PACER_HEADER` は start のときに決まるので、run の途中で intercept の側だけを on にすると ID を送らない run の要求が 428 になり、off にすると ID の consume が行われず台帳の外の送信になりうる。runbook の秘密の表にも同じことを書いた。
    - **まだ無いもの（次の PR）**: R2（snapshot・キャッシュの復元と出力の書き出し。受け入れ (1) のオフライン再生には snapshot を Container へ入れる道が要る）、Workflow、image の push と deploy の workflow（この Mac では Docker を使わない。GitHub の runner で `wrangler deploy -c wrangler.pipeline.jsonc`）。今の Container の出力（`--output` の先）は Container が止まると消えるので、PR4 だけでは時間とログ（受け入れ (2)・(3)・(5) の実地の確認）しか取れない。
  - **影の生成を GitHub のビルドと比べられるようにする（#841、ブランチ `feat/841-pipeline-run-parity`、2026-12-23）**。最初の影の run（2026-12-22、127 秒で `exited`）で、(i) start が CLI の引数しか渡さないので arXiv HTML・Crossref 参照・DBLP 会場・S2 子孫検索の環境スイッチが Container では常に off（GitHub の theme-on-demand・regen-themes はリポジトリ変数で on）、(ii) CLI の標準出力・終了コード・結果が見えない（`wrangler tail` に Container の stdout は載らず、observability の API は wrangler の OAuth トークンを Forbidden で拒む）、の 2 点が分かった。マージしても本番は変わらない（pipeline Worker は手動の deploy だけ）。
    - **(a) `features`**: start の本文に許可リストの `features` を足した。キーは 5 つだけで、それぞれちょうど 1 つの環境変数に対応する: `arxiv_html` → `PAPERPILOT_ARXIV_HTML`、`arxiv_html_max_fetches` → `PAPERPILOT_ARXIV_HTML_MAX_FETCHES`、`crossref_references` → `PAPERPILOT_CROSSREF_REFERENCES`、`dblp_venues` → `PAPERPILOT_DBLP_VENUES`、`s2_descendant_search` → `PAPERPILOT_S2_DESCENDANT_SEARCH`。値はスイッチが `"on"`・`"off"`（大文字・空白・真偽値・数は拒む）、`arxiv_html_max_fetches` が 1〜120 の整数（JSON の数。GitHub の既定 40、arXiv の Crawl-delay 15 s で 120 ページ = 30 分、90 分の上限の内）。ほかのキー（環境変数の名前そのもの、`__proto__`・`toString` など）や値は 400 `invalid_features` で、Durable Object に届かない。環境を設定できる道はこれだけ（引数では設定できない）。Container の env は features を先に置き、固定の名前（Pacer・鍵の置き字・結果の URL）と重ならないことをテストで固定した。CLI の定数名と theme-on-demand.yml の build の env にも同じ 5 つがあることをテストで確かめる。run の記録に `features` を残す（on/off と数だけ）。
    - **egress の確認**: 4 つのホストは許可リストに既にあった（`arxiv.org` GET・HEAD、`export.arxiv.org` GET、`api.crossref.org` GET、`sparql.dblp.org`、どれも鍵なし。S2 子孫検索は既存の S2 の規則）。DBLP だけ path を `/sparql` の完全一致に絞った。メソッドは GET と POST のまま: テーマの CLI の `dblpVenues` は問い合わせを form で POST する（読むだけ）。GET に変えるとオフライン再生の snapshot（#758）が変わるので変えない。
    - **(b) 終了コード**: `monitor()` は終了コード 0 で解決し、0 以外では `exitCode` を持つ Error で拒む（公式の Durable Object Container API）。記録に `exitCode` を足し、結果を明示した: `exited` = 0、`failed` = 0 以外（`exitCode` にその値）または Container の異常（`exitCode: null`）、`stopped`・`timed_out` = 止めた（値なし）、新しく **`unknown`** = 終わったのを `monitor()` が見ていない（DO の再起動・退去）かつ要約も無い。これまで「既に終わっていた」を `exited` と書いていたのは推定だったので `unknown` に直した。要約があれば、その終了コードで `exited`/`failed` を決める。注: 公式の文書では、待っている `monitor()` が DO の退去を防ぐのは最大 15 分なので、それより長い run は `monitor()` を失いうる。そのときも (c) の要約が終了コードを運ぶ。
    - **(c) 結果の要約と、その経路の選び方**: Container が走らせるのを、テーマの CLI そのものから小さな包み `apps/pipeline/src/lineage/theme/containerRunCli.ts` に変えた（image の `CMD` も同じ。`node --import tsx` のまま、pnpm を通らない）。包みは CLI を子として `--result-json <一時ファイル>` と run の引数で走らせ、終わったら要約 `{"schema":"pipeline-run-summary-v1","exitCode","status","nodes","edges","gate","duration"}` を作る（`gate` = 書いた `lineage.json` を監査の fixture つきで判定した公開の段階 `audited`・`unaudited`・`blocked`、publish guard と同じ。`duration` = CLI の実時間 ms）。標準出力に 1 行 `PAPERPILOT_RUN_SUMMARY {…}` を出し、`PAPERPILOT_RUN_RESULT_URL` があれば同じ JSON を POST し、CLI の終了コード（signal なら 128+番号）で終わる。要約は数と決まった値だけで、メッセージ・path・引数は入らない（Worker 側も鍵の集合と範囲を厳しく検査し、余分なキーは 400）。送り先は **`http://run-result.paperpilot.internal/v1/summary`**: 公開の DNS に無い名前で、DO が run ごとに `interceptOutboundHttp(その名前, RunResult({ props: { doId, runId } }))` を catch-all の拒否より前に登録する。公式の文書どおり、この名前への要求は Container の外へ出ずに Worker の `RunResult` に届き（`enableInternet: false` では intercept が覆う名前しか解決しない）、`RunResult` は props の DO に `recordSummary(runId, …)` を渡す。DO は記録の `runId` が同じとき 1 回だけ受け取る（古い run の遅れた POST は 409）。**選んだ理由**: (1) 外への新しい入口が無い — `RunResult` には route も公開のホスト名も無く、届くのはこの run の Container だけ。結果を外へ送る POST も無い。(2) token が要らない — run との結び付きは Container が変えられない props（DO が登録時に決める）にあるので、秘密を Container に渡さない。(3) `/status` が DO の記録から要約を返せる。比べた案: stdout と Workers Logs（`observability.logs`）だけでは、DO も `/status` もログを読めず、手元からは tail に載らず API は Forbidden（今回の問題そのもの）。Container の HTTP の port を DO から読む案は、CLI が終わると Container も止まるので終わった後に読めない。Worker の公開の端点を per-run token で呼ぶ案は、外から届く入口と Container に渡す token が増える。
    - **`/status`**: `{ok, running, run, exitCode, summary}`。`exitCode` は `monitor()` の値、無ければ要約の値、どちらも無ければ null。`summary` は `{nodes, edges, gate, duration, status}`（無ければ null）。秘密・鍵の置き字・引数は含まない（テストで固定）。
    - **container-image.yml**: start のコマンド（包み）を `--network none --user node` で走らせ、exit 2 と `--theme`、要約の 1 行が `"exitCode":2` を含むことを確かめる。包みのファイルも trigger の path に足した。
  - **影の生成の出力を R2 に残し、GitHub のビルドと比べる（#845、ブランチ `feat/845-shadow-r2-parity`、2026-12-23）**。段階 2 の残りのうち「出力を R2 に置く（公開しない）」と「同じテーマ・同じ入力の GitHub のビルドとの比較」。マージしても本番は変わらない（pipeline Worker は手動の deploy だけ）。
    - **R2**: `wrangler.pipeline.jsonc` だけに binding `SHADOW_R2`（既にある非公開バケット `paperpilot-pipeline-shadow`）。本番の `wrangler.jsonc` には入れない（テストで固定。本番の bundle は変更の前とバイト一致を確かめた）。キーは `shadow/<slot>/<runId>/<名前>`。
    - **送り方**: Container の包みが CLI の後で、出力の木を #841 の要約と同じ Container の中だけの名前（`PUT /v1/output/<名前>`、DO が run ごとに登録する intercept）で送る。新しい route・公開のホスト名・token は無い。名前は許可リスト（`lineage.json`・`result.json`・`new-papers.json`・`code-links.json`・`feed.xml`）、通常のファイルだけ（symlink は読まない）、1 ファイル 8 MiB・1 run 16 MiB。Worker は sha256 を確かめ、Worker の秘密の値（`EGRESS_*`・`PACER_TOKEN`・`PIPELINE_TOKEN`）を含むものは 422 で書かない（Container は置き字しか持たないので多重の守り）。受け付けるのはその run が保存中の run で、まだ終わっていない間だけ、名前ごとに 1 回、既にある物は上書きしない（同じ `runId` の使い回しは 409 `exists`）。DO は R2 に書く前に記録に予約し、失敗したら外す。要約が届いたら `manifest.json`（キー・sha256・バイト数・features・要約）を書く。`/status` の `r2` に `bucket`・`prefix`・`objects`・`manifest`。
    - **比べる相手（D-845、推奨で決めた）**: GitHub 側は `pacer-measure.yml` の新しい入力 `container_parity=true`。Container と同じ入力にする: 公開中の `lineage.json` を写さず `--match-published`・`--allow-reaudit` なし（Container には `data/published` が無い。ある側だけ publish guard の縮みの拒否・作り直しの拡大が効くので比べられない）、`data/state/lineage-cache` は `models/` 以外を空に（git にある 474 個のキャッシュを Container は持たない）、`identity-aliases-v1.json` を外す（CLI が `data/published` から読む唯一のファイル。Container には無い）。引数とスイッチは揃える。ネットワークありの生成は S2 の非決定性（#778・#810）があるので一致は求めない（受け入れ (2)）。
    - **比較の CLI**: `apps/pipeline/src/parity/shadowParityCli.ts`。`lineage.json` のバイト一致と `meta.generated_at` を除いた一致（parity の `diffJsonValues`）、ノード・辺の集合の差、同じ `src->dst` の関係の変化、強い関係（品質方針の `strong_relations`）の辺の差、両側の publish guard の段階（design 57 の G3 と同じ判定）、`meta` の違うキー、横のファイル、`manifest.json` の sha256 の照合。終了コード 0（一致）・1（違う）・2（入力）・3（manifest と違う）。
    - **まだ無いもの（段階 2 の完了に要る）**: 受け入れ (1) のオフライン再生のバイト一致には、snapshot を Container に入れる道（R2 → Container の復元）が要る。次の PR。完了の判定の表は `docs/migration/p5-runbook.md` の「段階 2 の完了の判定」。
  - **オフライン再生の snapshot を Container へ・実行記録の締め・展開回数の差（#849、ブランチ `feat/849-snapshot-replay`、2026-12-23）**。受け入れ (1) を Container で測る道と、最初の比較（#758、Flash Attention）で残った 2 点。マージしても本番は変わらない（本番の Worker の bundle は変更の前とバイト一致を確かめた。pipeline Worker は手動の deploy だけ）。
    - **実行記録が閉じない（原因と直し）**: 記録の `endedAt`・`outcome` を書くのは、start のときに付けた `monitor()` の約束の後始末だけだった。その約束は start を受けた Durable Object の実体のメモリにしかない。実体が入れ替わる（追い出し・再起動・新しい版）とその後始末は二度と走らず、要約（exitCode 0）が届いても「要約の前に終わった（unknown）」ときしか締めない、`/status` は読むだけ、アラームは 90 分の天井だけ、なので `running:false` のまま空で残った（#758 の記録そのもの）。実体が入れ替わった直接の証拠（ログ）は無い（Container の stdout は tail に出ず、tail も間引く）が、コードの道筋ではこれ以外に空のまま残る道は無い。直し: `/status`・要約・アラームのどれからでも締める（`reconcileEndedRun`）。Container が動いていなければ、要約の exitCode から `exited`/`failed`、要約が無ければ start から 60 秒たってから `unknown`（start 直後に動いていると見えない窓のため）。要約が届いたら、もう終わっていればその場で締め、まだなら アラームを 30 秒後（天井より後にはしない）に早める。アラームは天井より前なら、動いていれば 30 秒後にかけ直し、終わっていれば締める。天井では今までどおり `timed_out`。締めるときに天井のアラームは消さない（動いている Container から天井を外す道を作らない）。
    - **`expansions_attempted` 13 対 12（原因、直さない）**: この数は「関係の一覧（references／citations）を取りに行って、キャッシュに無かった回数」（`fetchRelated` がキャッシュに無いときだけ数える）。depth 1 では、種 5 本の一覧 10 本は話題の門の下ごしらえ（`topic-gate pool`）が数えずに取ってキャッシュに入れるので、BFS では数えない。残るのは cross-node の段で、その時点のグラフ（後で話題の門と影響の小さい葉で削る前）の各ノードの参考文献の一覧。GitHub の 2 本はどちらも `openalex prefetch [cross-node]: jobs=13`（キャッシュに無かった一覧 13）で、`expansions_attempted` 13 と一致し、cross-node の時点で 18 ノード、その後 3 ノード削って 15。Container の 12 は、cross-node の時点のグラフが 1 ノード少なかった（または 1 ノードが S2 の ID のまま入り S2 の道で数えられなかった）ことを意味する。削られる 3 ノードはどれも S2 の要約の代わり（`s2 abstract fallback`、429 の待ちあり）や話題の門の境目で入ったもので、上流の答え次第で入ったり入らなかったりする。最終のノード・辺・強い辺・門の判定は同じ。Container だけの数え方の不具合ではないので直さない。どのノードかは Container の stderr が残らないので名指しできない。同じ snapshot の再生（下）では答えがすべて同じになるので、この差は出ないはず（出たら不具合）。**追記（#856）**: 出た。同じ snapshot の再生でも Container（と Mac）は 12、runner は 13。原因は上の推測ではなく、話題の門の埋め込み（q8 モデル）の数値が CPU で違い、子孫の段で境目の 1 本（引用 28、後で影響の小さい葉として落ちる）の採否が変わること。capture でベクトルも凍結して直した。
    - **snapshot の道（D-849、推奨で決めた）**: (a) 書き込みの資格は **既存の pipeline Worker と `PIPELINE_TOKEN`**（新しい R2 の鍵を作らない）。R2 の S3 鍵はバケット全体の読み書きで期限も長く、作るのはオーナーの手作業。Worker の route なら書ける先が `snapshots/<slug>/<id>/` の 2 つの名前（`snapshot.tar.gz`・`run.json`）だけ、create-only、R2 自身が sha256 を確かめ（`put(..., {sha256})`）、`PIPELINE_ENABLED` の止めスイッチも同じ。この token は既に Container を起動できる（広がる権限は小さい）。(b) 形は **1 つの決定的な tar.gz**（自前の ustar、mtime 0・uid 0・名前の順）。展開は厳しく: 通常のファイルとディレクトリだけ、`..`・絶対パス・symlink・ハードリンク・pax を拒む、ヘッダーの checksum、大きさの上限、既存のパスに書かない、先に sha256。(c) snapshot は **Actions の artifact にしない**（API の生の答え。S2 のデータは再配布できない）。artifact は系譜・比較の報告・`run.json` だけ。(d) `--now`（ISO UTC）を CLI に足した。capture の時計を固定し、正規化した argv に入るので再生でも同じ値が要る。capture・replay 以外では exit 2（日付を偽った公開を作らない）。古い snapshot（`--now` 無し）とは argv が今までどおり一致する。(e) 包みの `PAPERPILOT_RUN_*`（結果の URL・snapshot の sha256）は CLI に渡さず、動きのフラグにも数えない（数えると runner の capture を Container で再生すると exit 2）。
    - **流れ**: `snapshot-capture.yml`（手動だけ・公開なし・contents: read）が監査済み 4 テーマを 1 本ずつ、Container と同じ入力（キャッシュはモデルだけ・別名なし・公開の写しなし）と固定の引数・`--now` で capture → 動きのフラグが Container の `features` の 5 つだけかを確かめる → 固めて sha256 → `sudo unshare --net` の中（先に外へ出られないことを確かめる）で同じ tar を `snapshotReplayCli.ts` で再生 → `shadowParityCli.ts --require-identical`（`identical` 以外は失敗）→ 公開中の `lineage.json` とも比べる（参考）→ `upload=true` なら Worker に PUT。Container は start の本文の `snapshot`（`snapshots/<slug>/<id>/` だけ）で、外へのホストを 1 つも登録せず（結果のホストと全拒否だけ）、Pacer も鍵の置き字も付けず、sha256 を env に入れて起動。包みが `GET /v1/snapshot`（Container の中だけの名前。DO がその run の物か確かめ、R2 から流す）で取り、sha256 を確かめて展開し `PAPERPILOT_OFFLINE_REPLAY` で CLI を走らせ、復元の時間（取得＋確認＋展開）を要約の `restore`（ms）に入れる。復元に失敗したら CLI を走らせず exit 2。
    - **まだ測っていないもの**（→ 下の #858 で測った）: 実際の 4 テーマの capture と Container での再生（merge → `pipeline-deploy.yml` → 手順は `docs/migration/p5-runbook.md` の「オフライン再生の受け入れ（#849）」）。
  - **段階 2 の完了（#858、2026-12-23）**。受け入れ (1)〜(5) を測り終えたので、段階 2 を完了にした。
    - **(1) の文言を変えた（公開中の版との一致は参考）**: 前の文言「監査済み 4 テーマは公開中の `lineage.json` とも一致」は満たせない。公開中の 4 テーマ（flash-attention・graph-neural-network・mixture-of-experts・vision-transformer）は 2026-10-11 のデータから作った版で、その時点の snapshot が無い。今のコードと今の上流の答えで作り直すと、Container と関係なく同じにならない（段階 1 の (4) を変えたのと同じ理由、#766）。また publish guard は監査済みテーマの作り直しを必ず止める（実測でも 4/4 が `blocked`）ので、作り直しが公開されることも無い。段階 2 の目的は「GitHub の runner と Container が同じ入力から同じバイトを作る」ことなので、必須はその一致だけにし、公開中の版との比較は記録だけにした。公開の基準・強い関係の規則・公開データは変えていない。
    - **(1) の実測**: snapshot `acc3-20261223`（`snapshot-capture.yml` の run 51176571244、develop `32a08502`、`--now 2026-12-22T00:00:00Z`）を runner と Container で再生し、`shadowParityCli.ts --require-identical` で 4/4 テーマとも `identical`（`lineage.json` の sha256 も一致）。Container の復元 439〜610 ms、CLI 73〜309 s。公開中の版との比較（参考）は 4/4 とも違い、段階は 4/4 とも `blocked`（公開中は `audited`）。数は #849 のコメント。
    - **(2)・(3)**: (2) は #758・#845 の影の run と比較で記録済み（一致は求めない）。(3) は上の復元・CLI の時間と、影の run 2 本目の全体 219 s・CLI 195 s。(4)・(5) はテストで済み。
    - **#855・#857 のマージ後の Opus レビュー（2026-12-23、合格）**: この 2 つ（#854 arXiv の種ページの先読みを capture・再生で止める、#856 capture で埋め込みのベクトルも凍結し再生で使う）は Opus のレビューを通さずにマージされたので、マージ後にレビューした。
      - **ふだんの生成への影響なし（コードの道筋で確認）**: #855 の変更は `prefetchSeeds` に `&& !offlineRun(env)` を足しただけで、`offlineRun` は `PAPERPILOT_OFFLINE_CAPTURE` / `_REPLAY` が空でないときだけ真。#857 の変更は `startCapture`・`startReplay` の中だけで、どちらも `offlineModeFromEnv` が null でないとき（同じ 2 つの変数）にしか呼ばれない。この 2 つの変数を入れるのは `snapshot-capture.yml` と、snapshot つきで起動した Container の包み（`containerRunCli.ts`）だけ。`regen-themes`・`theme-on-demand` などの公開する経路は入れない。公開データ・監査済み 4 テーマ・強い関係の規則・公開の基準は変わらない。
      - **確かめたこと**: 触ったテスト、オフライン・snapshot・Container 関係の pipeline のテスト 18 ファイル（232 件）、`apps/api` 全体（983 件）、`pnpm -r typecheck`、root の biome（エラーなし）、develop の CI（`tests`・`pipeline-deploy`・`snapshot-capture` 緑）。
      - **(1) が示すものの範囲（注意）**: #857 の後の再生は埋め込みを計算しない（runner の capture の数値を使う）。なので (1) のバイト一致は「同じ HTTP の答えと同じベクトルから、runner と Container が同じ系譜を作る」ことを示し、**Container の CPU で埋め込みを計算したときの数値が runner と同じか**は示さない。Container の image のモデルが壊れていても、再生ではモデルを読まないので気づかない。CPU による数値の違いそのものは #856 で見えたとおり実在し（境目の 1 本の採否）、ネットワークありの生成ではそのまま出る。§6.2 の「埋め込みの数値」の行をこれに合わせて直した。
      - **提案（次の PR、段階 2 の完了を止めない）**: (a) Container の再生のあとで、凍結したベクトルの一部（または全部）を Container のモデルで計算し直し、凍結した値との差（各成分の最大の差・コサイン）を要約に入れる。許容の目安は 4 桁の丸めの差（各成分 ≤ 1e-3、コサイン ≥ 0.9999）で、超えたら知らせる（失敗にはしない）。あわせて、計算し直したベクトルで話題の門の採否が変わる論文の数も記録する。(b) `container-image.yml` のネットワークなしの検査で、決まった文を 1 つ埋め込み、固定したベクトルと許容つきで比べる（モデルが読めるだけでなく、数値が合うことを確かめる）。(c) 再生で埋め込みのキャッシュに無く計算し直したベクトルの数を記録する（0 でなければ CPU の違いが再生に入りうる）。今は凍結の値の形（`model`・`revision`・数値の配列）を読み込み時に確かめず、合わないものは黙って計算し直しになる。また、capture の前からキャッシュにあって形が合わず run の中で計算し直したベクトルは、名前が前のキャッシュにあるので凍結されない（今の capture はモデル以外のキャッシュを空にするので起きない）。
      - **snapshot の形・大きさ・ライセンス**: `embeddings.json` は 1 ファイル（キャッシュのファイル名 → その JSON）で、1 テーマ 147〜187 本（run 51176571244 のログ。4 テーマとも capture で凍結した数と再生で戻した数が同じ）。圧縮後の snapshot は 2.9〜6.9 MB で、展開の上限（1 ファイル 128 MiB・全体 512 MiB）に十分収まる。ベクトルは S2・OpenAlex の要約から作ったものなので、HTTP の答えと同じく非公開の R2（`snapshots/<theme>/<id>/`）にだけ置く。`snapshot-capture.yml` の artifact は `$RUNNER_TEMP/out`（系譜・報告・`run.json`）だけで、snapshot の `$RUNNER_TEMP/snapshot` は入らない。
      - **セキュリティ**: 問題なし。再生はファイル名を `emb_…_<sha256>.json` の正規表現で確かめてからキャッシュに書く（`..` などのパスは拒否、テストあり）。読み込みの失敗は env・fetch を変える前に snapshot を拒む。凍結は capture の秘密の走査（`findSecretHits`）の前に書くので、`embeddings.json` も走査される。snapshot 自体は sha256 で確かめた、create-only の非公開 R2 の物だけを使う。
      - **#860 で実装（提案 (a)(b) とその後の追加）**: (b) `container-image.yml` のネットワークなしの検査で、決まった 5 つの文を image のモデルで埋め込み、GitHub の ubuntu runner で計算して固定したベクトル（`apps/pipeline/src/lineage/theme/topicEmbeddingReference-v1.json`、run 51187315311、Intel Xeon 8573C）と比べる（各成分の差 ≤ 1e-3・コサイン ≥ 0.9999、超えたら失敗）。基準と比べた差は、run 51187896523 の参照を作り直した runner のジョブ（AMD EPYC 9V74）で 5e-8、同じ run の image の検査（AMD EPYC 7763 の docker）で 2.6e-5、PR #861 の最後の run 51190036614 の image の検査（AMD EPYC 9V45）で 5e-8。Mac（arm64）は 5.6e-3（許容の外）。(a) Container の再生のあと、包み（`containerRunCli.ts`）が再生の話題の門が使ったベクトルを全部 Container のモデルで計算し直し、要約に `embedding_drift`（比べた本数・再生が自分で計算した本数・各成分の最大の差・最小のコサイン・判定に z を使った論文の数・判定が変わる論文の数・警告・時間）を入れる（/status にも出る）。報告だけで失敗にはしない（1e-3 / 0.9999 を超えたら警告）。`snapshot-capture.yml` の runner の再生（`snapshotReplayCli.ts`）も同じものを報告に入れ、`run.json` と step summary に出す。判定が変わる数は「記録した判定を、計算し直した z でもう一度判定する」一次の数（別の歩き方で出会う論文は数えない）。そのため再生は、話題の門が z を使って判定するたびに「z の区間ごとの判定」を記録する（`setTopicGateDecisionObserver`。再生で包みが頼んだときだけ。ふだんの生成では入らない）。再生がモデルで計算した本数はログに出す。`readFrozenEmbeddings` は 1 本ずつ形（ピンしたモデル・revision、ファイル名、有限の数 384 個）を確かめ、1 本でもおかしければ snapshot を拒む。凍結は名前だけでなく中身でも判断する（run が同じ名前で書き直したものも凍結し、形のおかしいものは凍結しない）。Mac での実測（snapshot `acc3-20261223` の flash-attention、runner の値との比較）: 147 本、最大の差 0.0121、最小のコサイン 0.9975、判定が変わる論文 130 本中 1 本、再生の出力は capture とバイト一致のまま（#856 の 1 本の違いと同じ規模）。Container での実測（#862、2026-12-23、同じ snapshot を 4 テーマ、#861 を deploy した後）: 出力は 4/4 とも capture とバイト一致。graph-neural-network・mixture-of-experts・vision-transformer は計算し直したベクトルが capture と完全に同じ（161・187・148 本、最大の差 0、判定が変わる論文 0/150・0/161・0/137）。flash-attention だけ 147 本で最大の差 0.0129・最小のコサイン 0.9974・130 本中 1 本（Mac の 0.0121 とほぼ同じ）。q8 のモデルは同じ batch（16 本ずつ）に入る他の文で数値が変わる（Mac で、5 つの文を 1 batch と 1 本ずつで比べると差 0.020、1 本ずつなら並べ順を変えても差 0）。~~計算し直しは trace の文を 16 本ずつ埋め込むので、run が別の分け方で埋め込んだ flash-attention では batch の違いが出たと考えられる（CPU の違いなら 3 テーマで 0 にはならない）。~~（**#864 で取り消し**: 再生の embed は 1 回だけで、計算し直しの batch は run と同じだった。次の「#864 での訂正」を見る）つまり Container の CPU と runner の数値の差は 4 桁に丸めた後で 0 で、残るずれは batch の組み方と、ディスクの埋め込みの cache（最初に埋め込んだ batch の値が残る）による。対策の案は #758・#860 のコメント（実装はしていない）。
      - **#864 での訂正**: 4 テーマとも再生の話題の門は embed を **1 回だけ**呼んでいた（147〜187 本を 1 回）。なので #860 の計算し直し（trace の文を順に 16 本ずつ）は、もともと再生の batch の組み方と同じだった。flash-attention の Container の 0.0129 は「計算し直しの batch が run と違う」では説明できない。Mac の 0.0121 も batch ではなく arm64 と x64 の違いで、Mac は 4 テーマすべてで runner と 0.012〜0.020 ずれる（graph-neural-network 0.0125、mixture-of-experts 0.0204・判定 1/161、vision-transformer 0.0138。Container ではこの 3 テーマが 0）。flash-attention の残りの候補は 2 つ: (i) capture の run の embed の順・区切りが再生と違った（再生の trace は再生の区切りしか見えない）、(ii) flash-attention の capture のジョブだけ別の x64 の CPU で、長い文で q8 の数値が変わる（参照の 5 文は Intel Xeon 8573C と AMD EPYC 9V74 で 5e-8 だが、短い文の 1 batch だけ）。capture は CPU 名を残していなかったので、#864 から `run.json` の `capture.cpu` に残す。見分けるには flash-attention を capture し直して Container で再生する（§6.2.1）。 **(ii) の方が起こりやすいと見ている**（#865 の後）: 再生の出力は capture とバイト一致なので、歩き方も話題の門が embed を呼ぶ順と中身も capture と同じはずで、空の cache の capture の batch の区切りは再生の区切りと同じになる（(i) が起きるには、同じ入力で embed の呼び方だけが変わる必要がある）。一方、capture は 4 テーマを matrix の別々のジョブで動かすので、テーマごとに別の runner（別の x64 の CPU）に当たりうる。3 テーマが Container と 0 で揃い flash-attention だけずれたのは、flash-attention のジョブだけ別の CPU に当たったと考えると説明がつく。
- `max_instances` は費用の天井でもある（§5.2）。上げるときは本書を直してから。

### 4.2 止める規則（オーナーに見える形で）

- 段階 4 の 10 件で中央値が 5 分を超えたら、D-56-7 の規則どおり G1 の枠を 5 にして、さらに 10 件測る。
- **それでも中央値が 5 分を超えたら、段階 5 に進まずに止め、オーナーに報告する**（#718 にコメントし、`needs-decision` の issue を開く）。選択肢は「S2 の要求の数をさらに減らす（こちら側の対策だけ。S2 への相談はしない）」「G1 の枠を 0 に近づける」「5 分の目標を見直す」「目的 (b) のためだけに進める」。勝手に先へ進めない。
- 段階 4 以降、毎週の p50・p90（下）が前の週より 60 s 以上悪くなったら、watchdog の issue を開く。

### 4.3 段階の間で抜けていたもの

- **依頼の上限と Workflow の作成**: Worker は今の QuotaCounter（1 時間 10 件・1 日 40 件）を**通ってから** Workflow の instance を作る。instance の id は依頼 id にし、同じ依頼の再送で 2 つ目を作らない。Workflow の step の再試行（最大 3 回）と、依頼ごとの裏の rebuild（1 本まで）は依頼の数に数えないが、回数に上限をつけて費用の天井に入れる（§5.2）。
- **依頼 → 公開の時間の見張り**: Publisher が依頼の受付時刻と切り替えの時刻を SQLite に残し、毎週の p50・p90 を watchdog が出す（段階 1 から GitHub の run でも同じ数え方で記録して、移行の前後を比べられるようにする）。
- **秘密の移し替え**: §5.5 の表のとおり、段階ごとに登録・削除する。

---

## 5. 費用とオーナーがすること

### 5.1 料金（公式、取得 2026-12-13）

| 製品 | 込み枠（Workers Paid、月 $5） | 超過 |
|---|---|---|
| Workers | 1,000 万要求・CPU 3,000 万 ms | $0.30/100 万要求・$0.02/100 万 CPU ms |
| **Pages Functions** | **Workers の要求として数える**（同じ込み枠）。Functions を呼ばない静的な要求は無料・無制限 | Workers と同じ |
| Workflows | 1,000 万要求・CPU 3,000 万 ms・保存 1 GB-月・step 50 万 | 保存 $0.20/GB-月・step $0.80/10 万 |
| Containers | メモリ 25 GiB-時・CPU 375 vCPU-分・ディスク 200 GB-時。外向き通信は北米・欧州 1 TB（R2 への送信もこの料金） | $0.0000025/GiB-秒・$0.000020/vCPU-秒・$0.00000007/GB-秒。メモリとディスクは**割り当て量**、CPU は実使用。**眠るまでの時間も課金** |
| **ログ（Workers Logs・Containers のログ）** | **2026-12-01 から Cloudflare Observability の料金**: 取り込み 50 GB/請求期間・保存 10 GB-月（アカウントで共有） | 取り込み $0.25/GB・保存 $0.10/GB-月 |
| Durable Objects | 100 万要求・40 万 GB-秒。SQLite の行の読み 250 億・書き 5,000 万・保存 5 GB-月 | $0.15/100 万要求ほか |
| R2（Standard） | 保存 10 GB-月・Class A 100 万・Class B 1,000 万・外向き無料 | $0.0185/GB-月（2027-01-01 から、既存の契約は 2027-03-15 から）・A $4.50/100 万・B $0.36/100 万。**上限で止まらない** |
| Cron Triggers | アカウントに 1,000 本（Free は 5 本） | — |

### 5.2 月額の見積もり

前提（推定）: 新しい分野の依頼 60 回。**各依頼に裏の rebuild が 1 本つく**ので Container の run は 2 本（quick 8 分＋裏 20 分）。定期の仕事 30 回（各 10 分）。各 run の終わりに眠るまで 2 分（`setInactivityTimeout`）。Container は `standard-1`（4 GiB・ディスク 8 GB）、CPU の実使用率 30 %（見積もりの前提。#1036 から既定は `standard-3`、1 件あたりの増え方は #1033 の実測で 1 円未満）。

| 項目 | 量 | 費用 |
|---|---|---|
| Workers Paid の基本 | — | $5.00 |
| Container の稼働時間 | 60 ×（8＋20＋2×2）分＋30 ×（10＋2）分 ≈ **38 時間** | — |
| Containers のメモリ | 38 時間 × 4 GiB = 152 GiB-時（込み 25） | 約 $1.14 |
| Containers の CPU | 38 時間 × 0.5 vCPU × 30 % ≈ 342 vCPU-分（込み 375） | $0 |
| Containers のディスク | 38 時間 × 8 GB = 304 GB-時（込み 200） | 約 $0.03 |
| Containers の外向き通信 | 候補・キャッシュの書き戻しで 1 run 数十 MB、計 10 GB 未満（込み 1 TB） | $0 |
| ログ | 1 run 数 MB として月 1 GB 未満（込み 50 GB）。Container のログは警告以上に絞る | $0 |
| R2 | 保存 1 GB 未満、書き込み 3 万、読み 30 万（Function のキャッシュの後ろ）。外向き無料 | $0 |
| Pages Functions・Workers・Workflows・DO | `_routes.json` でデータのパスだけに限るので、テーマのページの表示 1 回で数要求。込み枠の 1 % 未満 | $0 |
| **計** | | **約 $6〜8/月** |

上限まで使った場合（依頼の上限 1 日 40 件 × 30 日 = 1,200 件、各依頼に quick 8 分＋裏 20 分＋眠るまで 2 分 × 2 = 32 分 → 640 時間）: メモリ 約 $23・CPU 約 $6.5・ディスク 約 $1.2・基本 $5 で **計 約 $36/月**（前の版の $25 は、裏の rebuild と眠るまでの時間を数えていなかった）。上限は QuotaCounter（1 時間 10 件・1 日 40 件）、Workflow の再試行の上限、Container の `max_instances` で決まる。**この $36 は Workflow の step の再試行を含まない**。再試行は R2 に書き出した段から続けるので 1 回で数分だが、仮に 1 割の run が 1 回ずつ最初からやり直すと Container の分（約 $31）が 1 割増えて **約 $39**。理屈の上の最悪（すべての run が最大 3 回やり直す）は Container の分が 4 倍で **約 $128**。再試行の上限（3 回）と、再試行の回数を watchdog で見張ることで、この最悪には近づけない。GitHub Actions は public repo なので PR の CI は今も無料。

### 5.3 費用の歯止め

- **支払いの上限（spending limit）**: Cloudflare は Workers と Durable Objects に製品ごとの上限と通知を設定できる（公式）。**Containers・R2 などは対象外**（「他の製品は今後」）。上限に達すると新しい Worker の呼び出しが止まり、サイトの Function も止まるので、**止める上限は高め（例 $50）にし、通知（80 % で警告）を主に使う**。
- Containers と R2 の歯止めは、請求の通知（金額のしきい値）、依頼の上限、`max_instances`、Workflow の再試行の上限、Container を明示的に止めること、ログの絞り。

### 5.4 オーナーがすること（エージェントは秘密を入力しない）

1. Cloudflare のアカウントを Workers Paid（月 $5）に切り替え、支払いカードを登録（R2 の有効化にも必要）。**アカウント全体の契約なので、同じアカウントの他のプロジェクトにも Paid の上限と課金が及ぶ**。
2. 請求の通知と、Workers・Durable Objects の支払いの上限（§5.3）を設定する。
3. **段階 3 の前**: GitHub App を作り（権限は contents:write だけ。`workflows` は付けない）、**本リポジトリに入れる**（D-56-15 b、段階 3〜5）。秘密鍵は `wrangler secret put` で本人が入力。**段階 6 の前**: D-56-15 c を確認したら、データ用の別リポジトリ（public、例 `paperpilot-data`）を作って削除と force-push を禁じる branch ruleset を付け、App をそのリポジトリに入れ、**本リポジトリから外す**。watchdog の issue を Worker から開く（D-56-12 ★a、段階 6）なら、**別の App（issues:write だけ）**を本リポジトリに入れる（App の権限は入れたリポジトリすべてに及ぶので、Publisher の App を使うと contents:write も届いてしまう）。
4. S2・OpenAlex の鍵を Worker に `wrangler secret put` で本人が入力（GitHub の secret とは別に）。
5. 各段階の deploy・フラグの切り替えの承認。

### 5.5 秘密の移し替え表

| 秘密 | 今の置き場 | 移行後の置き場 | 入れる段階 | 消す段階 | 入れる人 |
|---|---|---|---|---|---|
| Pacer の認証トークン（新規、`PACER_TOKEN`。#742） | — | Worker の secret と GitHub の secret（GitHub の run が予約を取る） | 1 | GitHub 側は 6 | オーナー |
| S2 の鍵（`PAPERPILOT_S2_API_KEY`・`S2_API_KEY`） | GitHub の secret | Worker `paperpilot-pipeline` の secret **`EGRESS_S2_API_KEY`**（outbound intercept が付ける。#816） | 2 | GitHub 側は 6 | オーナー（値は GitHub の secret からは読み出せないので、Semantic Scholar の鍵の控えから入れる） |
| OpenAlex の鍵とメール（`PAPERPILOT_OPENALEX_API_KEY`・`OPENALEX_EMAIL`） | GitHub の secret | 鍵は Worker `paperpilot-pipeline` の secret **`EGRESS_OPENALEX_API_KEY`**（#816。メールは Container に渡さない: 鍵つきの OpenAlex は polite pool を使わない） | 2 | GitHub 側は 6 | オーナー（openalex.org の Settings → API key） |
| **#816 で足した段階 2 の secret（Worker `paperpilot-pipeline`、`apps/api` で `pnpm exec wrangler secret put <名前> -c wrangler.pipeline.jsonc`）** | | | | | |
| `PACER_TOKEN`（intercept が Container の Pacer の呼び出しに付ける） | Worker `paperpilot-themes` の secret・GitHub の secret `PAPERPILOT_PACER_TOKEN` | 同じ値を `paperpilot-pipeline` にも | 2 | 6 | オーナー（`~/.hermes/profiles/paper/private/` の控え、または作り直して 3 か所に） |
| `EGRESS_GROQ_API_KEY` | GitHub の secret `PAPERPILOT_GROQ_API_KEY` | `paperpilot-pipeline` の secret（LLM を使う run だけ。無ければ Container は鍵なしの道） | 2（任意） | GitHub 側は 6 | オーナー |
| `EGRESS_GITHUB_TOKEN` | — | `paperpilot-pipeline` の secret（collect の GitHub の signal だけ。テーマの影の生成には要らない） | 2（任意） | — | オーナー |
| `PIPELINE_TOKEN`（新規、`/api/pipeline/*` の bearer） | — | `paperpilot-pipeline` の secret（と、run を起こす側の控え／後の Workflow） | 2 | — | エージェントが作れる使い捨ての token（`openssl rand -hex 32`、`private/` に控え） |
| `EGRESS_PACER_ORIGIN`・`EGRESS_PACER_ENABLED`・`PIPELINE_ENABLED`（秘密ではないフラグ。再 deploy で消えないよう secret に置く） | — | `paperpilot-pipeline` の secret。origin = `https://paperpilot-themes.<subdomain>.workers.dev`（path なし）、フラグは `1` | 2 | — | オーナーの承認で、エージェントでも可 |
| GitHub App の秘密鍵・App id・installation id（新規。段階 3〜5 は本リポジトリの installation、段階 6 でデータ用リポジトリの installation に替える、D-56-15） | — | Worker（Publisher）の secret | 3（installation id は 6 で入れ替え） | — | オーナー |
| watchdog の issue 用の App（新規、issues:write だけ、本リポジトリ） | — | Worker の secret | 6 | — | オーナー |
| Publisher の取り込み端点のトークン（新規） | — | Worker の secret と GitHub の secret（GitHub の書き手が呼ぶ） | 3 | 両方とも 6（段階 5 の後は呼ぶ書き手がいない） | オーナー |
| `GH_PAT` | GitHub の secret | 不要 | — | 6 | — |
| `GH_DISPATCH_PAT` | Worker の secret | Worker の secret（権限を actions:write だけに絞り、`prod-e2e`・`lighthouse`・`pages.yml` の dispatch に使う） | 5 で絞る | — | オーナー |
| `CLOUDFLARE_API_TOKEN`・`CLOUDFLARE_ACCOUNT_ID` | GitHub の secret | GitHub の secret のまま（`pages.yml` が使う、D-56-5 ★b） | — | — | — |
| 使わなくなった LLM の鍵 | GitHub の secret | 不要 | — | 6 | — |

runbook の秘密の表（期限つき）も同じ PR で直す。

### 5.6 TODO（段階 2 の後続、#817 の Opus レビュー S1）

- [x] **Container からの Pacer の経路を絞る**: 今の intercept は Pacer の origin を許可リストに入れ、Container の Pacer の呼び出しに `PACER_TOKEN` を付けて通す。Container が呼べる Pacer の端点を reserve・commit（と stats の読み取り）に限り、**`consume` を Container から送ってきたら拒む**（`consume` は intercept 自身が台帳を使うときだけ。Container が自分で consume すると、intercept の consume が `already_used` になり、送信と台帳の対応が崩れる）。`EGRESS_PACER_ENABLED=1` で実際の run を流す前に、テストつきの小さな PR で入れる。
  - 済み（#823）: Pacer origin への要求は `POST /api/pacer/reserve`・`/commit`・`/cancel` の完全一致だけを通す（pipeline の Pacer client が呼ぶ 3 つ。stats は公開ルートに無く client も呼ばないので入れない。cancel を外すと使わない予約が期限まで残る）。クエリは 403 `egress_query_not_allowed`、本文は UTF-8 の JSON の object だけ（他は 400 `egress_pacer_body_invalid`。route と同じ fatal な UTF-8 で読む）で、どの深さのキーにも `consume`（大文字小文字を問わない、`\u` エスケープも）を含めば、またクエリに `consume` があれば 403 `egress_consume_not_allowed_from_container`。`EGRESS_PACER_ENABLED` の有無によらず効き、intercept 自身の consume（DO を直接呼ぶ）はそのまま通る。文字列の値は見ない（DO が読むのは `consume` キーだけで、運用者が選ぶ runId に語が入っても reserve を止めないため）。

---

## 6. リスクとセキュリティ

### 6.1 秘密と権限

- **Container は GitHub の書き込み権限を持たない**。S2・OpenAlex の鍵も持たない（outbound intercept の Worker が、hostname と protocol を確かめてから付け、`redirect: "manual"` で転送する。§1.4）。Container が持つのは R2 の読み書き（Worker 経由）だけ。
- GitHub への commit は Publisher（Worker）だけが、App の短命トークン（1 時間）で行う。許可するパスは `data/published/**`・`data/state/**` だけで、Publisher が commit の前に検査する（GitHub の書き手のフラグが 1 つでも on の間は Publisher が `data/state` を commit しないので `data/published/**` だけ、§2.4 I10）。
- **GitHub App の権限の広さ（D-56-15、時期で分ける）**: contents:write は入れたリポジトリの全体に書ける。Publisher の許可リストは Worker のコードの中の検査なので、Worker が乗っ取られれば効かない。今の develop の ruleset は「develop・main の削除と force-push の禁止」だけ。
  - App に `workflows` 権限を付けなければ、`.github/workflows/**` は書き換えられない（公式）。どの時期も付けない。
  - a. **使えない**。push ruleset の「Restrict file paths」でパスを絞る案は、GitHub 公式（About rulesets・Available rules for rulesets）で「push ruleset は internal・private リポジトリ（とその fork）だけ」で、使えるプランは GitHub Team と GitHub Enterprise Cloud とされ、**public の個人リポジトリ（本リポジトリ）では作れない**。承認時の ★ だったが、事実の誤りだったので外す。
  - **段階 3〜5 は b**（承認時の ★ の落ちる先そのもの）:
    - App を本リポジトリに入れる（contents:write だけ、`workflows` 権限なし）。Publisher は今の commit-then-flip のとおり **develop に直接 commit** する（段階 3 は確認用のブランチ `cf/shadow` に。§4.1）。写しは無い。
    - 毎日の Cron が、前日からの App の commit（すべてのブランチ）ごとに触ったパスを調べ、`data/published/**`・`data/state/**` の外が 1 つでもあれば watchdog で知らせる。App の push は `data-audit` を起こすので、同じ検査をそこに入れて早く見つけてもよい（これも事後の検出で、防止ではない）。
    - **残るリスク（段階 3〜5 だけ受け入れる）**: Worker が乗っ取られると、App のトークンで `apps/**`・`packages/**` を書き換えられる。App のトークンの push は `GITHUB_TOKEN` と違って `pages.yml` を起こすので、`CLOUDFLARE_API_TOKEN` でそれが本番に配備されうる。気づくのは最大 1 日後。
    - **b の期間の長さ**: 段階 3 の開始から段階 6 で c に移るまで。PR 日の見積もり（段階 3 が 9〜13、段階 4 が 4〜6）に、段階 4 の後の 30 日の安定の待ち（段階 5 の 7〜10 PR 日はこの間に進める）を足すと、**早くても 2〜3 か月**。PR 日は暦の日ではないので、実際はもっと長くなりうる。オーナーが c を確認しなければ、b は**期限なしに**続き、上のリスクを受け入れ続ける。
    - **Pages のロールバックの遅れ**: b の間、Publisher の commit は `pages.yml` → `pages-release.yml` を起こし、`pages-rollback.yml` と同じ FIFO の列（`queue: max`、まとめない）に並ぶ。commit が続くと Pages のロールバックが待たされうる。防ぐことを design 57 の要件にした（§2.4 I9）。
    - 受け入れる理由: 段階 4・5 は develop の data に書き手が 2 つある。そこにデータ用リポジトリと写しを挟むと、写しの遅れの間に「取り込みが写しを待ち、写しが取り込みを待つ」「compare-and-swap の基準が動き続けて写しが終わらない」「同じテーマの衝突に出口が無い」「`data/state` が取り込みの外に落ちる」が起きる（4 回目のレビュー）。それを防ぐ規則を足すより、期間を区切ってリスクを受け入れる方が単純で壊れにくい。期間は段階 3〜5 に限り、Worker の秘密は本人だけが入れ、Publisher の許可リストも効く。
  - **段階 5 の後は ★c**（GitHub の書き手が無くなり、Publisher がただ 1 つの書き手になってから。§4.1 の段階 6 で、予備の GitHub の書き手を無効にした後）:
    - App の書き込み先をデータ用の別リポジトリ（public、例 `paperpilot-data`）に移す。App はそこにだけ入れ、本リポジトリからは外す。App のトークンが本リポジトリに届かないことは GitHub の installation の範囲で決まり、Worker のコードにも ruleset のプランにも頼らない（**防止**）。データ用リポジトリは、移るときの develop の `data/published`・`data/state` のバイトで始め、その最初の commit を写しの最初の基準にする（移るときの develop の commit に `Mirrored-From: <その SHA>` の trailer を付ける。中身は変えない空の commit でよい）。
    - develop の `data/published`・`data/state` へは、本リポジトリの写しのワークフロー（新規 `data-mirror.yml`、`github.token`）が写す。ワークフローのコードは本リポジトリにあり App は書き換えられないので、写すパスの制限も App から守られる。**書き手は Publisher だけ**なので、写しは取り込みも compare-and-swap の繰り返しも要らない。
    - 流れ: Publisher の commit の後に Worker が `GH_DISPATCH_PAT`（actions:write）で `data-mirror.yml` を dispatch する。10 分ごとの確認が、データ用リポジトリの先端が develop の最後の写しの `Mirrored-From` より先に進んでいれば dispatch し直す（取りこぼしを拾う）。写しは「前回写した commit（develop の最後の写しの commit の `Mirrored-From`）→ 今回の commit」で変わったファイルを `git diff --no-renames --name-status` で取り（削除も明示的に写す）、develop の先端の上に 1 つの commit にして push する（trailer `Mirrored-From: <データ用リポジトリの commit SHA>`）。push が fast-forward でなければ（コードのマージが先に入った）、先端を取り直して作り直す（3 回まで。コードのマージは data のパスを変えないので重ならない）。
    - **書き手が 1 つであることを 1 回だけ確かめる**: push の前に、develop の `data/published`・`data/state` の木（tree の SHA）が、前回写したデータ用リポジトリの commit の同じ木と同じかを比べる。違えば（写し以外が data を変えた）写しは何もせず失敗し、watchdog で知らせる（繰り返さない。直すのは運用者）。PR が data のパスを変えないよう、c に移るときに `tests` へ「`data/published/**`・`data/state/**` を変える PR は落とす」検査を入れる。コードの変更でデータの作り直しが要るとき（例: 監査の fixture を変えて品質表を作り直す）は、コードの配備の後に Publisher の作り直しとして流す。
    - **写しのワークフローの守り（`data-mirror.yml`）**:
      - 入力: dispatch の inputs（データ用リポジトリの commit SHA と版の id）は、最初の step で厳しい正規表現（SHA は `^[0-9a-f]{40}$`、版の id は `releases/` の名前の固定の形）で検査し、合わなければ何もせず失敗。`run:` の中に `${{ inputs.* }}` を直接書かず、`env:` で渡してシェルでは `"$SRC_SHA"` のように引用して使う（式の展開によるコマンドの注入を防ぐ）。データ用リポジトリの URL はワークフローに固定で書き、inputs からは受け取らない。
      - 写すもの: git の tree のモードが通常のファイル（`100644`）のものだけ。symlink（`120000`）・submodule（`160000`）・実行権つき（`100755`）が差分に 1 つでもあれば写し全体を止める。パスは正規化（`.`・`..`・重複の `/`・先頭の `/`・バックスラッシュの扱い）の後で `data/published/**`・`data/state/**` の中だけを許し、外に出るものが 1 つでもあれば写し全体を止める（一部だけ写さない。全部か無しか）。
      - sha256 の出所: 期待する sha256 は**データ用リポジトリの版の目録**から取る。これは App（= Publisher）が書いたものなので、**写しの途中で壊れていないこと（コピーの完全性）しか示さず、セキュリティの対策ではない**（乗っ取られた Worker は目録ごと書ける）。R2 の目録と突き合わせる案は、写しに R2 の読み取り専用の API トークンが要り、これも R2 に書ける Worker が乗っ取られれば防げないので採らない。R2 と git のずれは毎日の突き合わせ（§2.4 の表と同じ判定）で見る。
      - 権限: `permissions: contents: write, actions: write`（commit と dispatch）だけ。データ用リポジトリは public なので読むのに資格情報は要らない。
      - 後の起動: 写しの commit は `github.token` の push なので、`pages.yml`・`tests`・`data-audit` を**起こさない**（§2.2）。写しは同じ run の中で `gh workflow run` で、develop を ref に `data-audit.yml` を毎回、ビルド時のページ（§1.6）に効くファイルが変わったときだけ `pages.yml` を dispatch する（`workflow_dispatch` は `GITHUB_TOKEN` でも run を作る）。`tests` は起こさない（コードが変わらない）。dispatch に失敗したら写しの run を失敗にし、10 分ごとの確認が `GH_DISPATCH_PAT` で dispatch し直す。
    - 毎日の検査（b の保険を続ける）: データ用リポジトリの App の commit が `data/published/**`・`data/state/**` だけを触ること、develop の写しの commit ごとに (1) 触ったパスが `data/published/**`・`data/state/**` だけ、(2) `Mirrored-From` の trailer がある、(3) その commit の data のパスのバイト（blob の SHA）が trailer の指すデータ用リポジトリの commit の同じパスと一致する、を調べ、外れたら watchdog で知らせる（写しのワークフロー自体の不具合や、写し以外の書き手が bot の名前で入れた commit を見つける）。
    - ロールバック: revert の commit はデータ用リポジトリに入り、develop には写しで数分後に届く（§2.5）。
    - 乗っ取られた Worker にできるのは「データ用リポジトリと R2 に悪いデータを書く」までで、これは R2 を持つ以上もともと残るリスク（ゲートの外の書き込み。毎日の突き合わせで見つける）。短所: 監査の記録が 2 つのリポジトリにまたがる（データ用リポジトリが一次、develop は写し）、写しの遅れ（数分）、ワークフローが 1 本増える、新しい public リポジトリができる。
    - c に移った後で GitHub 経路に戻すとき: すべてを戻すなら Publisher と写しを止める（develop の data の書き手を GitHub の書き手だけにする）。一部の仕事だけを GitHub に戻す（書き手が 2 つになる）なら、先に b に戻す（写しを止め、App を本リポジトリに入れ直す。オーナー）。c のまま書き手を 2 つにしない。
  - d. 同じリポジトリの別ブランチに書かせ、develop は branch ruleset の「Restrict updates」で守る。branch ruleset は public の Free でも使えるが、今の GitHub の書き手（regen・collect・theme-feeds など）が `github.token` で develop に直接 push しているので、それらを例外（bypass）にできるかが**未確認**で、例外にできなければ段階 5 まで develop を守れない。App は他のブランチやタグにも書ける（本リポジトリの push の起動は develop・main だけなので配備はされないが、汚せる）。防止の確かさで c に劣るので採らない。
  - **★ は「時期で分ける」**: 段階 3〜5 は b、段階 5 の後は c。c は新しい public リポジトリを作るので、**段階 6 の前にオーナーが確認**する（確認されなければ b を続ける）。どの時期も App に `workflows` 権限は付けず、毎日の検査は保険として残す。
- 秘密はすべて `wrangler secret put`（本人が入力、stdin）。リポジトリ・ログ・文書に秘密・アカウント ID・個人名・個人のメール・ローカルのパスを書かない（public repo）。bot の commit の作者は App の名前。
- R2 のバケットは非公開。配信は Pages Functions のパスの許可リスト経由だけ。
- **`_routes.json`**: Functions を置くと、何も指定しなければ**すべての要求が Function を通り**、Workers の要求として課金される（公式）。`include` をテーマのデータのパス（`/themes/*`。`themes-manifest.json`・`_quality.json` もこの下にある。ほかに `/lineage-quality-v1.json`）だけにし、`/themes/*` のうち JSON・`feed.xml` 以外は Function が静的なファイル（`env.ASSETS`）に渡す。規則は合計 100 本・1 本 100 文字まで。
- **ヘッダー**: Pages の `_headers` は **Function の応答には付かない**（公式）。今の `_headers`（`csp-hash.ts` が書く: CSP の `frame-ancestors 'self'`・HSTS・`X-Content-Type-Options: nosniff`・Referrer-Policy・Permissions-Policy）と、今の静的な JSON の応答が持つ Cache-Control・Content-Type・CORS のヘッダーを、Function が同じ値で付け直す。静的な応答と Function の応答のヘッダーを比べるテストを置く（PUB-CF-6）。
- 保存してはいけないものは今と同じ表を R2 でも守る: S2 abstract fallback の答え（#560、NOTICE.md）、`classifications.json`、arXiv HTML の原文（引用文だけ）、論文の PDF（design 51 B8）。
- 依頼の乱用は今の上限（QuotaCounter）＋ Container の `max_instances` で止める。

### 6.2 リスク

| リスク | 影響 | 対策 |
|---|---|---|
| Containers は 2026-04 GA の新しい製品。ホストの再起動で途中で止まりうる | run の失敗・遅れ | step の再試行、段ごとに R2 へ書き出して途中から続ける。予備の GitHub 経路を段階 6 まで残す |
| image が大きく cold start が長い（未確認） | 5 分の予算を食う | 段階 2 で測る。依頼の受付と同時に起動。生成用と検査用で image を分けることも検討 |
| 埋め込みの数値（CPU の違い・batch の組み方） | 境目の候補の採否 | §6.2.1（#864: batch の影響と案 A・D の実測。#870: ★A を実施、1 本ずつの計算で batch の影響は 0、残りは CPU の系統の差）。同じ q8 ONNX と 4 桁の丸め・キャッシュ。違いは実在する（#856: 同じ snapshot で runner と Container の境目の 1 本の採否が違った）。オフライン再生は #857 から capture のベクトルを使うので、この違いはバイト一致では確かめない。#860 から、image の検査で決まった文のベクトルを runner の値と許容つきで比べ（超えたら失敗）、Container・runner の再生のあとで全部のベクトルを計算し直してずれと判定が変わる数を報告する（警告のみ。§4.1 の #860 の注） |
| 配信の正本が 2 つ（R2 と git）、書き手が 2 つ（段階 4・5） | 食い違い・取りこぼし | commit-then-flip、git からの取り込み、10 分ごとの確認と毎日の突き合わせ（§2.4） |
| 全体 Pacer が新しい分野を遅らせる | 5 分を超える | 予約制・優先レーン・background の割合の上限（§1.5）。段階 4 の受け入れに同時の依頼を含める |
| 公開後の全検査の失敗が公開されたまま残る | 壊れた版が見え続ける | 今の D2 と同じ（警告・issue）。指し先の巻き戻しは数秒なので、自動で戻すかは D-56-14 で改めて決める |
| GitHub の API の障害・書き込みの上限 | 公開が止まる（fail-closed） | Workflow の再試行（指数の待ち）、1 公開を約 3 要求にまとめる、`data/state` は 1 日 1 回 |
| App の権限が広い | 段階 3〜5: Worker が乗っ取られたらコードも書き換えられ、`pages.yml` が配備する | D-56-15: 段階 3〜5 は b（`workflows` 権限なし・Publisher の許可リスト・毎日の検査。残るリスクはこの期間だけ受け入れる）、段階 5 の後は c（App はデータ用リポジトリだけ）。push ruleset は public の個人リポジトリでは使えない |
| R2・Containers の超過は上限で止まらない | 想定外の請求 | 請求の通知、依頼の上限、`max_instances`、Workflow の保持期間を短く、Container を明示的に止める |
| Publisher の commit で `pages-release` の列が伸びる（段階 3〜5） | Pages のロールバックが待たされる | §2.4 I9（ビルドの前の stale の判定、またはまとめた dispatch と paths の絞り。design 57 で決め、段階 3 で測る） |
| 1 社にすべてを集める | Cloudflare の障害で全部止まる | 目的 (b) の裏返しとして受け入れる。コードは GitHub にあり、CLI は書き換えないので他所でも動く |
| S2 の規約（上限を超えない・回避しない） | 鍵の停止 | Pacer で全呼び出し元の合算を守る。送信元を増やして量を増やさない |
| 移行中の保守の重さ（2 系統） | 1 人保守の負担 | 段階を小さく、予備は期限つきで消す（§8）。止める規則（§4.2） |
| Workflows・Containers の料金や上限の変更 | 費用・設計の前提 | 段階ごとに公式ページを取り直す |

#### 6.2.1 埋め込みの batch の影響（#864・#870、Refs #860 #758）

**仕組み**: 話題の門の q8 モデルは 16 本ずつの batch で計算し、ベクトルは同じ batch に入る他の文で変わる（量子化の目盛りが batch 全体から決まるため、と考えられる）。ディスクの埋め込みの cache は文ごとに最初に計算した値を残し、次からは cache に無い文だけを batch にする。なので本番の生成でも、cache の状態が違えば同じ文が別の batch で計算され、境目の判定が変わりうる: GitHub（cache あり）と Container（毎回空から）、GitHub どうし（cache の中身が違う日）でも起きる。

**#864 で入れたもの（報告だけ）**: 再生の trace（v2）に embed の呼び出しの区切り（文の番号）と batch の大きさを記録し、ずれの計算し直しは空の cache の capture と同じ batch（呼び出しごとに初めての文を 16 本ずつ）で埋め込む。`embedding_drift` は再生の区切りでの CPU の差になる。別に `batch_sensitivity`（同じ文を 1 本ずつ埋め込み直し、同じ機械の run の区切りと比べた最大の差・最小のコサイン・判定が変わる数、batch の数）を再生の報告・`run.json`・Container の要約と /status に出す。ふだんの生成は変わらない（記録は `PAPERPILOT_OFFLINE_EMBEDDING_TRACE` の再生だけ、batch は 16 のまま。テストで固定。**#870 で 1 に変えた**、下）。注: 今の 4 テーマは embed が 1 回なので、`embedding_drift` の数は #860 と同じになる（§4.1 の #864 の訂正）。

**実測（Mac arm64、2026-12-23、snapshot `acc3-20261223` の監査済み 4 テーマ、再生は 4/4 capture とバイト一致）**。判定の数は一次の数（記録した判定を新しい z で判定し直す。歩き方が変わって出会う論文は数えない）。同じ機械どうしで比べるので CPU の差は入らない。

| | flash-attention | graph-neural-network | mixture-of-experts | vision-transformer | 計 |
|---|---|---|---|---|---|
| 文の数 / z で判定した論文 | 147 / 130 | 161 / 150 | 187 / 161 | 148 / 137 | 643 / 578 |
| run の batch（うち 2 本以上） | 10（10） | 11（10） | 12（12） | 10（10） | |
| 1 本ずつ vs run の batch: 最大の差 / 判定が変わる | 0.0181 / 0 | 0.0156 / 0 | 0.0266 / 1 | 0.0155 / 0 | 1 / 578 |
| cache が温かい run（25・50・75 % が cache にある、各 4 通り）vs 空の cache の run: 判定が変わる（12 通りの合計） | 7 | 0 | 6 | 1 | 14 / 6936（1 run あたり 0〜2 件） |
| 参考: Mac vs runner（x64）、run の batch | 0.0121 / 1 | 0.0125 / 0 | 0.0204 / 1 | 0.0138 / 0 | 2 / 578 |

**案と費用（Mac の実測。runner・Container の時間は未測定）**

| 案 | batch の影響 | 1 回だけ変わる判定（今の q8 の空の cache の run と比べて） | 時間（1 テーマの全部の文、Mac） | モデル・cache | 残るもの |
|---|---|---|---|---|---|
| 今（q8、16 本ずつ） | あり: 上の表（1 run あたり 0〜2 件） | — | 3.2〜4.4 s | モデル 34.0 MB | cache の状態・Container で境目が揺れる |
| ★A q8 を 1 本ずつ（または batch を文だけで決まる形に。q8 では 1 本ずつだけがそれに当たる） | **0**（作りからして、同じ CPU なら cache の状態・並べ順によらない） | 1 / 578（mixture-of-experts） | 5.1〜6.0 s（+32〜61 %、32〜36 ms/文） | モデルは同じ | CPU の系統の差（Mac vs x64 で 0.012〜0.020、flash-attention の runner vs Container 0.0129 の原因が CPU なら x64 どうしも） |
| D fp32 | ほぼ 0（1 本ずつとの差 1e-4 = 丸めの 1 目盛り、判定 0 / 578） | 2 / 578（flash-attention 2） | 7.9〜10.4 s（q8 の 2.3〜2.5 倍、49〜64 ms/文）。1 本ずつでも 7.5〜9.5 s | モデル 133.1 MB（+99 MB、image も） | CPU の差は未測定（fp32 は一般に小さいが x64 で測っていない） |

**cache の作り直し**: GitHub の埋め込みの cache（`topic-embedding-vectors-…`、最新 57.0 MB の圧縮）は、flash-attention の 147 本の圧縮後 843〜1,005 B/本から **約 5.5〜6.8 万本**（推定、生のファイルは 2.9 KB/本で約 160〜200 MB）。A も D も **cache の鍵を変える必要がある**（今の鍵は model・revision・文だけで、dtype も batch の組み方も入っていない。変えないと古い batch の値が黙って残る）。作り直しは使うときに 1 テーマずつで、1 テーマ 150〜190 本 × A 32〜36 ms・D 49〜64 ms（Mac）= 5〜10 s。1 本あたりの大きさは変わらない（4 桁に丸める）。

**公開データへの影響**: 公開中は 16 テーマ。測れたのは snapshot のある監査済み 4 テーマだけ（判定 578 件で A は 1 件、D は 2 件変わる）。監査済みテーマの判定が 1 つでも変われば系譜が変わりうるので再監査が要る。残り 12 テーマは snapshot が無く、判定に使った論文の要旨が手元に無いので数えていない（数えるにはテーマごとに `snapshot-capture.yml` を 1 回、外の API を使う）。`data/` は変えていない。

**勧め**: 公開データが 1 回変わるので、実施は別の Issue で判断する（`needs-decision`）。その前に flash-attention を capture し直し（`capture.cpu` が残る）Container で再生して、§4.1 の (i)/(ii) を見分ける。(ii)（x64 の CPU の違い）なら A だけでは GitHub と Container は揃わないので D（fp32）を x64 で測ってから決める。(i) なら ★A（q8・1 本ずつ・cache の鍵を変える）が最も安い（+32〜61 % の時間、モデルは同じ、1 回の変化は 578 件中 1 件）。

**#870 で実施（オーナー判断 ★A、2026-12-23）**: 話題の門の埋め込みを 1 本ずつ計算する（`TOPIC_EMBEDDING_BATCH_SIZE` 16 → 1、上書きの口は削除。評価用の `computeRelevanceEmbeddings.ts` も 1 本ずつ）。モデルは今の q8（34 MB）のまま。ディスクの埋め込みの cache に名前空間 `b1` を入れ（鍵の sha256・ファイル名 `emb_<model>_<rev12>_b1_<key>.json`・中身の `namespace`）、Actions cache の鍵も `topic-embedding-vectors-b1-…` にした。古い（16 本ずつの）値は読まない。#870 より前の snapshot の凍結ベクトル（名前に `b1` が無い）は形を確かめるが復元せず、再生はその機械で 1 本ずつ計算し直す（なので古い snapshot の再生は capture とバイト一致を約束しない。ログに出す）。image の検査の参照ベクトルは v2（`topicEmbeddingReference-v2.json`、`batch_size` 1、runner run 51343338663・Intel Xeon 6975P-C）。v1 は削除。PR #894 の image の検査で差 5e-8（3 回とも同じ: Intel Xeon 8573C の run 51346426586、AMD EPYC 9V74 の run 51356211195、Intel Xeon 8370C の run 51362322850。#895 で CPU を全部書いた）。評価の正解の埋め込みスコア `relevance-eval-v1.scores.json`（2026-10-10）は #870 より前の **16 本ずつ**で計算した値のまま（作り直していない。評価で比べるときはこの違いを含む。作り直すなら `computeRelevanceEmbeddings.ts` で 1 本ずつ。#895 で注記）。#895 から、再生の後の計算し直しは trace の `batch_size` が `TOPIC_EMBEDDING_BATCH_SIZE`（1）でなければ拒む（trace は同じ run が書いて読むので、16 本ずつの trace は今のコードの run ではない）。テスト（develop で 7/7 落ち、ブランチで 7/7 通る）: ふだんの embedder はモデルに 1 本ずつしか渡さない、同じ文のベクトルは隣の文・並べ順によらず同じ、cache の状態（空・一部温かい）で z が変わらない、batch の影響のある模型で `batch_sensitivity` が 0、名前空間の無い・古い名前のファイルは読まない、古い snapshot の凍結ベクトルは使わない。

**#870 の実測（Mac arm64、2026-12-23、snapshot `acc3-20261223` の監査済み 4 テーマ、`snapshotReplayCli.ts` で前（develop `541c4497`）と後（このブランチ）を 1 テーマずつ、cache はモデルだけ・別名の表なし）**。前は capture の凍結ベクトル（runner の 16 本ずつ）を使い 4/4 capture とバイト一致。後は Mac が 1 本ずつ計算し直す。なので後と前の差は「1 本ずつ」と「Mac と runner の CPU の差」の合計（上の表では、1 本ずつだけで変わる判定は 1/578、Mac vs runner は 2/578）。後の `batch_sensitivity` は 4/4 とも batch 147〜187 個・2 本以上 0・差 0・判定 0（作りからして 0 になることを実際の run で確かめた）。後を 2 回ずつ流した 3 テーマは出力がバイト一致（決定的）。

| | flash-attention | graph-neural-network | mixture-of-experts | vision-transformer |
|---|---|---|---|---|
| 時間（全体、前 → 後、1 回目 / 2 回目） | 163.8 / 167.8 s → 148.3 / 162.8 s | 325.2 s → 327.2 s | 144.8 / 147.6 s → 173.4 / 176.8 s（後は exit 7、下） | 81.2 / 84.8 s → 132.6 / 87.3 s（後の 1 回目は別の重い仕事と重なった） |
| 話題の門で外した候補（前 → 後） | 128 → 129 | 112 → 112 | 150 → 152 | 132 → 132 |
| 出力の違い（後 vs 前） | ノード 15・辺 51・強い辺 8 は同じ。`meta.completeness.expansions_attempted` 13 → 12 だけ | なし（identical） | ノード 18 → 17（`W2940744433` "Generating Long Sequences with Sparse Transformers" が外れる）、辺 45 → 44、強い辺 1 は同じ、段階は同じ `blocked` | なし（identical） |
| 公開中の版との比較（前 / 後） | どちらも違う（共通ノード 4、上流が監査の後に動いた） | どちらも違う（共通 16） | どちらも違う（共通 6） | どちらも違う（共通 10） |

時間: 1 本ずつの計算は 1 テーマ 147〜187 本で数秒（上の表の +32〜61 %）で、全体の 81〜327 s の中では揺れの中に入る。mixture-of-experts の後は、外す候補が変わって snapshot に無い要求（DBLP の SPARQL 2・S2 の `/paper/batch` 2）が出て exit 7（再生の決まりどおり、出力は使わない）。歩き方の判定（ノードの集合）はそこまでに決まっているので上の数に入れた。flash-attention の `expansions_attempted` 12 は、#758 の最初の対の Container 側（12 vs GitHub 13、原因不明だった）と同じ値。

**監査済みテーマへの影響（作り直していない）**: 公開中の監査済み 4 テーマは、どれも次に作り直すと `lineage.json` が変わる（4/4 とも capture の時点で既に公開中の版と違う。上流の変化）。#870 だけで変わるのは mixture-of-experts（ノード 1・辺 1）と flash-attention（`meta` の数 1 つ。ノード・辺は同じ）。graph-neural-network と vision-transformer は #870 では変わらない（この snapshot・Mac で）。なので作り直すときは 4 テーマとも人の再監査が要り、#870 の変化の確認は mixture-of-experts（Sparse Transformers の扱い）と flash-attention が対象。runner（x64）での数は、マージ後に `snapshot-capture.yml` で新しい snapshot を取ると、そのまま `b1` の値で凍結される（CPU の差だけが `embedding_drift` に残る）。


**#902: CPU の差の正体と、image の検査（2026-12-24）**。1 本ずつにしても残る CPU の差は、q8 モデルの int8 の行列積（`MatMulInteger`、u8 の活性 × s8 の重み）を onnxruntime が CPU ごとに別の計算法で回すことによる。VNNI（AVX512-VNNI・AVX-VNNI・AMX）のある CPU は int8 の積を正確に足す。無い CPU（AVX2 だけ、または VNNI の無い AVX-512）は `VPMADDUBSW` を使い、2 つずつの和を int16 に飽和させる（onnxruntime の量子化の説明書にある既知のふるまい）。runner 12 本（run 51377072864、ブランチだけの一時ジョブ）で測った:

| 計算法（CPU の flags で決まる） | 当たった CPU | `MatMulInteger` の検査（255 × 127 を K=64 で足す。正しい値 2072640） | 5 文の参照との差 |
|---|---|---|---|
| `x64-vnni` | Xeon 6975P-C ×2・Xeon 8370C・EPYC 9V45 ×4・EPYC 9V74 ×2 | 2072640（正確） | 5e-8（v2 の参照と同じ） |
| `x64-maddubs` | EPYC 7763 ×2・**EPYC 9V74 ×1（AVX-512 が隠された VM）** | 1048544（2 つずつの和が 32767 に飽和） | 3.705e-3（毎回同じ値） |

- 同じ計算法の中では、5 文も 4,576 本の論文の文（公開中の 16 テーマのノードと追跡中の lineage-cache の論文、タイトル＋要約）も**差は 0**（7 桁）。違う計算法の間は 5 文で 3.7e-3、4,576 本では最大 **0.0123**・最小のコサイン 0.99771。CPU の名前では決まらない（同じ EPYC 9V74 でも VM が AVX-512 を隠すと飽和側になる）。この 12 本では 3 本（25 %）が飽和側。
- **判定への影響（測った、門の形の近似）**: 16 テーマの問い（`meta.keywords`）で、z ＝（コサイン − 平均）/ 標準偏差 を 0 と 1 の境（`z_lo`・`z_hi`）で 3 つに分けると、母集団を 4,576 本にしたとき 73,216 判定のうち **754（1.0 %）**、母集団を各テーマの公開ノードにしたとき 817 判定のうち **12（1.5 %）** が計算法で入れ替わる（|z の差| の最大 0.36、中央値 0.007〜0.014）。同じ計算法の中では 0。これは実際の門（seed の重心と問いの混ぜ方、役割ごとの境）の近似だが、#864 で測った EPYC 7763 の capture と Container の差（1/130 の判定）と同じ向き。つまり **GitHub の生成は、runner が飽和側に当たると境目の論文の採否が約 1 % 変わりうる**。公開の基準に関わるので、どう直すか（そのまま記録だけ / 量子化をやり直したモデル（U8U8 か reduce_range）/ fp32）は #870 のオーナー判断に足した。Container は 4/4 の比較で VNNI 側の capture と差 0 だったので `x64-vnni` 側と見られる。
- **image の検査（この PR）**: 許容は広げない（3.7e-3 を通す許容は 4,576 本で 0.0123 になる差と 1 % の判定の入れ替わりを見逃す）。代わりに参照を計算法ごとに持つ（`topicEmbeddingReference-v3.json`、`x64-vnni` = v2 と同じベクトル、`x64-maddubs` = EPYC 7763 で計算）。`embeddingReferenceCli.ts --check` は `/proc/cpuinfo` の flags でこの機械の計算法を決め、その参照と 1e-3・0.9999 で比べる（同じ計算法の差は 5e-8 なので、モデル・onnxruntime・image が変われば今までどおり落ちる）。もう一方の参照との差は報告だけ。参照の無い計算法・x64 でない CPU は落ちる（黙って通さない）。ブランチだけの一時ジョブで 10 本の runner に新しい検査を流し、両方の計算法で通ることを確かめた（PR に記録）。

**#905: 生成はずれない側の runner だけで（オーナー判断 ★D、2026-12-25）**。公開する生成（`theme-on-demand`・`regen-themes`・`theme-feeds`）は、生成の前にその runner の計算法を確かめ、`x64-vnni` でなければ止めてやり直す。モデル・公開データ・判定の規則は変えない。

| 決めたこと | 内容 | 理由 |
|---|---|---|
| 正とする側 | `x64-vnni` | 公開データの基準（参照 v2 ＝ v3 の `x64-vnni`、Xeon 6975P-C）、測った runner の 9/12、Container（#864 で Xeon の取得と差 0）がこちら |
| 確かめ方 | `/proc/cpuinfo` の flags（`avx512_vnni`・`avx_vnni`・`amx_int8` があれば `x64-vnni`）。`int8KernelClass()` と同じ分け方（テストで一致を固定） | onnxruntime は CPU の flags で計算法を選ぶので、flags と計算法は 12/12 で一致した。checkout の直後・pnpm install と外部 API の前に 1 秒で分かる。埋め込みで確かめる案はモデルと install が要り（落ちるまで約 1 分）、数値そのものの検査は image の検査（`embeddingReferenceCli.ts --check`）が既にしている |
| やり直し方 | ずれる側なら `generate`（`feeds`）を止め、同じ run の `cpu-retry` job が同じ入力と `cpu_attempt + 1` で workflow を dispatch し直す。最大 4 回（4 回とも外れるのは約 0.4 %）。4 回目も外れたら run は失敗（公開しない） | runner は選べない。新しい run は元の run がまだ動いている間にできるので、Worker の進み具合（request id の一番新しい run）と見張り（一番新しい run）は新しい run を追う。同じ run の再実行（rerun）は、run が終わってからしかできず、その間ページに「失敗」が出る |
| 見張り | 追従の run（expand・arxiv-rebuild）がずれる側で止まっただけなら報告しない（`CPU_DRIFT_SIGNATURE`）。`cpu-retry` まで失敗したら報告する | 想定どおりの停止で、やり直しが別の run で続くため |
| 止める場所に入れないもの | `collect-weekly`・`conference-*`（話題の埋め込みを使わない）、`snapshot-capture`・`pacer-measure`（公開しない） | テストで「生成の CLI を動かす workflow ＝ 止める 3 つ＋公開しない 2 つ」と固定 |
| 手元・Container | Mac の手元の生成は止めない（止めるのは workflow の段だけ）。Container も止めない | Container はずれない側と見られる（直接の flags は未確認。次の Container の run で確かめる） |
| 切り替え | repo variable `CPU_GATE_MODE=off` で報告だけにする | runner がみなずれる側になったときに生成を止めないため |

遅れ: ずれる側に当たった回だけ、runner の起動・checkout・dispatch で約 1 分増える（25 % の回）。埋め込みの計算の保存（cache）には、これまでにずれる側で作ったベクトルが混じっている可能性がある（今回は消していない。消すと次の生成で数値が揃う代わりに作り直しの時間がかかる）。

---

## 7. 決めること（D-56-*）

| ID | 決めること | 選択肢 | 推奨 | 決定 |
|---|---|---|---|---|
| D-56-1 | 生成をどう動かすか | ★ a. Containers で今の CLI をそのまま / b. Workers・Workflows に書き直す（55 §4.2、15〜25 PR 日、埋め込みは Workers AI で数値が変わる） | ★ a | 採用: ★（オーナー承認 2026-12-13） |
| D-56-2 | 「公開」と監査の記録 | ★ A. commit-then-flip / B. flip-then-mirror / C. R2 の目録だけ＋毎日の git snapshot / D. 今のまま（§2.2） | ★ A | 採用: ★（オーナー承認 2026-12-13） |
| D-56-3 | テーマのデータの配り方 | ★ a. R2 の版を Pages Functions（同じ origin、`_routes.json` で限定）で配る / b. 公開ごとに静的 assets を配備し直す / c. 今のまま Pages の配備に同梱 | ★ a | 採用: ★（オーナー承認 2026-12-13） |
| D-56-4 | 画面の置き場所 | ★ a. 今の Pages プロジェクト（URL そのまま） / b. Workers の静的 assets に移す（URL が変わるか独自ドメインが要る） | ★ a（独自ドメインを買うときに b を再検討） | 採用: ★（オーナー承認 2026-12-13） |
| D-56-5 | web build と画面・ビルド時のページの配備をどこで動かすか | a. Workers Builds（Cloudflare）でビルドと配備（要検証。今の Pages は Direct Upload で、Git 連携には後から切り替えられない） / ★ **b. GitHub の `pages.yml` をコードとビルドの配備に残す**（会議のページ・sitemap・JS なしのページはビルドが要る、§1.6） | ★ b（**前の版の ★a から変更**） | 採用: ★（オーナー承認 2026-12-13） |
| D-56-6 | GitHub への書き込みの資格情報 | ★ a. GitHub App（contents:write、`workflows` 権限なし、短命トークン、bot 名で commit。入れる先は D-56-15: 段階 3〜5 は本リポジトリ、段階 5 の後はデータ用の別リポジトリ） / b. 細かい権限の PAT（本人の名前で記録される） | ★ a | 採用: ★（オーナー承認 2026-12-13） |
| D-56-7 | 5 分のための G1 の枠 | ★ a. 10 のまま。段階 4 の後に中央値が 5 分を超えたら 5 に下げる規則を今決めておく / b. 今すぐ 5 / c. 0 にして裏 rebuild だけで埋める | ★ a | 採用: ★（オーナー承認 2026-12-13） |
| D-56-8 | S2 への上限の相談（= D-55-6） | する / しない | ~~★ する~~ | **しない（オーナー判断 2026-12-13）**。S2 の 429 は全体 Pacer・キャッシュ・要求の数を減らす・D-56-7 の arXiv の枠だけで扱う。D-55-6 も同じく「しない」 |
| D-56-9 | Workers Paid とカード登録（= D-55-5） | 段階 2 の開始時 / 今すぐ / しない | ★ 段階 2 の開始時 | 採用: ★（オーナー承認 2026-12-13） |
| D-56-10 | 予備の GitHub 経路をいつ消すか | ★ 段階 4 の後 30 日安定で無効、さらに 30 日で削除 / 残し続ける | ★ 30＋30 日 | 採用: ★（オーナー承認 2026-12-13） |
| D-56-11 | ブラウザの検査（lighthouse・prod-e2e） | ★ a. GitHub に残し、Worker の Cron が dispatch（`schedule:` を外す） / b. Container の Playwright に移す | ★ a | 採用: ★（オーナー承認 2026-12-13） |
| D-56-12 | watchdog の通知 | ★ a. 段階 5 まで今の `alert.yml`、段階 6 で Worker が App（issues:write）で直接 issue を開く / b. ずっと `alert.yml` | ★ a | 採用: ★（オーナー承認 2026-12-13） |
| D-56-13（新） | PUB-70 の web build と `@reads-built-site` のテストを、R2 への公開の前に流すか | ★ a. 読むもので分ける: 公開する JSON の写しを読むテストは R2 の候補の木に向けて公開前、HTML・sitemap を読むテストはそれを配る Pages の配備の前（PUB-CF-2） / b. 今どおり公開前に web build と全部を流す（+30〜40 s、推定） / c. 公開後だけにする（公開前の関門が減るので勧めない） | ★ a | 採用: ★（オーナー承認 2026-12-13） |
| D-56-14（新） | 公開後の全検査が落ちたとき自動で前の版に戻すか（今のオーナー決定 D2・PUB-72 は「警告だけ」） | ★ a. **D2 のまま警告だけ**（issue・known-good を書かない、運用者が戻す） / b. 指し先を自動で前の版に戻し、issue で知らせる（巻き戻しが数秒になったので検討の価値はあるが、検査の不安定さで正しい版まで戻る恐れ） | ★ a（b にするならオーナーの決定で D2 を改める） | 採用: ★（オーナー承認 2026-12-13） |
| D-56-15（新） | GitHub App の書ける範囲を GitHub 側でも絞るか | a. push ruleset の「Restrict file paths」（**使えない**: GitHub Team・Enterprise Cloud の private・internal リポジトリだけ、公式。public の個人リポジトリの本リポジトリでは作れない） / b. App を本リポジトリに入れて絞らず、毎日 App の commit のパスを検査して知らせる（事後の検出だけ、`apps/**`・`packages/**` を書けるリスクを受け入れる） / c. App の書き込み先をデータ用の別リポジトリにし、本リポジトリへは写しのワークフローが data のパスだけを写す（防止になる） / d. 同じリポジトリの別ブランチ＋develop の branch ruleset（今の書き手を bypass にできるか未確認） / ★ **時期で分ける: 段階 3〜5 は b（Publisher は develop に直接 commit）、段階 5 の後（GitHub の書き手が無くなってから）c**（§6.1。書き手 2 つの期間に写しを挟まない、§2.4） | ★ 時期で分ける（**承認の後に変更**。どの案でも App に `workflows` 権限は付けず、b の毎日の検査は保険として残す） | 承認時の ★「a（使えなければ b）」は a が使えないため b に落ちる。段階 3〜5 はその b のまま進める。c は新しい public リポジトリを作るので、**段階 6 の前にオーナーが確認**（確認されなければ b を続ける）。**b の期間は早くても 2〜3 か月**（段階 3・4 の 13〜19 PR 日＋段階 4 の後の 30 日の安定の待ち）で、c を確認しなければ**期限なし**。b の間は Publisher の commit で Pages のロールバックが待たされうるので、防ぐことを design 57 の要件にした（§2.4 I9） |
| D-56-16（新） | 段階 4・5 で GitHub に残る書き手（regen・collect・会議など）の更新を R2 にどう入れるか | ★ a. GitHub の release の最後に Publisher の取り込みを呼び、10 分ごとの確認で取りこぼしを拾う（要件は §2.4 の I1〜I12、手順は段階 3 の前に書く design 57） / b. GitHub の書き手もすべて Publisher に公開を頼むよう書き換える | ★ a | 採用: ★（オーナー承認 2026-12-13） |

オーナーは 2026-12-13 に「Cloudflare に移動で」と答え、移行と ★ のすべてを承認した。ただし同じ日に D-56-8 は「しない」（S2 に相談しない）に変えた。D-56-15 は事実の訂正（a が使えない）の後、時期で分ける形にした: 段階 3〜5 は承認時の ★ の落ちる先の b、段階 5 の後に c（新しい public リポジトリを作るので段階 6 の前にオーナーが確認）。D-56-12 ★a の App は、Publisher の App とは別の App（issues:write だけ）にする（§5.4）。D-55-1（案 C の全面の書き直し）は「進めない」のまま: 本計画は D1・Astro・Workers AI への書き直しを含まない。

---

## 8. 最後に GitHub Actions から外すもの

| ワークフロー | 扱い | 置き換え先 |
|---|---|---|
| `theme-on-demand.yml` | 外す（段階 6） | Workflow `theme-build` |
| `regen-themes.yml`・`regen-retry.yml` | 外す | Workflow ＋ Cron |
| `pages-release.yml`（データの公開の部分）・`pages-rollback.yml` | データの公開の部分は外す。画面の配備の部分は `pages.yml` に寄せて残す | Publisher DO の指し先・Pages の前の配備 |
| `pages.yml` | **残す**（コードとビルドの配備、D-56-5 ★b）。data だけの commit での起動はまとめての再ビルドに変える | — |
| `collect-weekly.yml`・`collect-daily-watch.yml`・`theme-feeds.yml` | 外す | Workflow ＋ Cron |
| `conference-watch.yml`・`conference-lineage-regen.yml`・`conference-on-demand.yml` | 外す（web build と配備は `pages.yml` の dispatch） | Workflow ＋ Cron（新規は手動の起動） |
| `data-audit.yml` | push の起動を外す（データの検査は Container のゲートへ）。データを変える PR の検査は残す | Container のゲート |
| `alert.yml` | D-56-12=a なら外す | Worker が直接 issue |
| `tests.yml`・`e2e.yml`・`lighthouse.yml` | 残す（PR の CI） | — |
| `prod-e2e.yml` | 残す（`schedule:` を外し、Worker の Cron が dispatch） | — |
| `legacy-redirects.yml` | 残す（GitHub Pages の転送サイト、手動だけ） | — |
| `data-mirror.yml`（新規、**段階 6** で D-56-15 を c に移すとき） | 残す（データ用リポジトリの commit で変わった `data/published/**`・`data/state/**` のファイルだけを develop の先端の上に写し、`data-audit.yml`・要るときの `pages.yml` を dispatch する。書き手は Publisher だけなので取り込みも compare-and-swap の繰り返しも要らない。D-56-15 c・§6.1） | — |

外した後に GitHub の secret から消すものは §5.5 の表のとおり。`CLOUDFLARE_API_TOKEN`・`CLOUDFLARE_ACCOUNT_ID` は `pages.yml` が使うので残す。

---

## 9. 確かめていないこと

- Container の cold start（約 1.5 GB の image）と R2 からの復元の時間。`standard-1` で生成と公開後の全検査の CPU が足りるか（#1033 で足りないと分かり、#1036 で既定を `standard-3` にした）。
- outbound intercept を通したときの S2・arXiv・OpenAlex の応答時間と 429 の率（段階 0 は Worker から、段階 2 で Container から測る）。
- CLI にキャッシュだけで動かす切り替えがあるか（無ければ段階 2 で足す）。
- コードの配備で known-good を記録すれば、コードのマージの後の最初の依頼も data-only になるか（§3.2 の「GitHub のまま最適化」の前提）。
- GitHub の Git Data API による commit の所要時間（3〜10 s と見ている）と、tree に中身を直接入れたときの大きさの上限。
- ~~public の個人リポジトリで push ruleset の「Restrict file paths」が使えるか~~ → **使えない**と確かめた（GitHub 公式、GitHub Team・Enterprise Cloud の private・internal だけ、§10）。D-56-15 は時期で分けた（段階 3〜5 は b、段階 5 の後は c）。
- **design 57（取り込みの手順）は案を書いた**（[`57-cloudflare-stage3-ingest-gate-release.md`](57-cloudflare-stage3-ingest-gate-release.md)、1・2 回目の Opus のレビューは FAIL、直して 3 回目のレビュー待ち。下の各点は 57 の §13 の D-57-* で ★ を決めた）。段階 3 の実装は 57 のレビューを通してから（§2.4）。design 57 で決めること: テーマに帰せないゲートの落ちの間に新しい分野の公開を止めるか古い設定で続けるか（I6）、公開と取り込みが使う `data/config`（I7）、`as_of` を決める入力（I2）、Pages のロールバックを待たせない手段（ビルドの前の stale の判定か、まとめた dispatch と paths の絞りか、I9）、sitemap・JS なしのページが commit 済みでまだ切り替えていないテーマを載せるのを許すか（§2.4 の注）、再試行の回数と定期の確認の間隔。
- 取り込みの実装の重さ。~~集計のファイルを作り直したバイトが GitHub の書き手の作ったバイトと一致する割合~~ → design 57 §3.4.1 で測った（2026-12-20、PR3b #789）: P5 の切り替えの後の集計を変えた develop の commit 136 件で、manifest と品質表は 130 件が一致（bot の data の commit 106 件はすべて一致、ずれは人の PR のマージ 6 件（人の commit 30 件のうち））、`_quality.json` は壁時計の時刻を伏せると 135 件（PR2 で時刻を `as_of` に固定した）。PR2 の後の commit での 3 ファイルの一致は、その commit が出てから数える。
- D-56-15 c の写しの遅れ（dispatch から develop の commit まで、数分と見ている。段階 6 で測る）。
- D-56-15 d を考え直す場合: branch ruleset の bypass に `github.token` の書き手（GitHub Actions）を入れられるか。
- data だけの commit で走るワークフローは確かめた: `tests`（develop への push は毎回、paths の絞り無し）、`pages.yml`（`data/published/**`）→ `pages-release.yml`、`data-audit`（テーマの `lineage.json`・manifest）。確かめていないのは、`tests.yml` に paths-ignore を足して data だけの commit を外してよいか（必須のチェック `tests / test` が PR で欠けないか）。
- 今の静的な JSON の応答が持つヘッダー（CORS を含む）の一覧（段階 3 で実測してテストにする）。
- 月額の見積もりの前提（回数・時間・ログの量）は推定。段階 2〜4 で実測して直す。

---

## 10. 出典（取得 2026-12-13）

公式ドキュメントは各ページの `index.md`（Markdown 版）を取得して確かめた。

| 内容 | URL | ページの更新日 |
|---|---|---|
| Workers の上限（CPU 5 分、メモリ 128 MB、Cron 1,000 本/アカウント、静的 assets 100,000 ファイル・25 MiB） | https://developers.cloudflare.com/workers/platform/limits/ | 2026-11-25 |
| Workers の料金（Paid $5、要求・CPU。Workers Logs は 2026-12-01 から Observability の料金。R2 の保存料金の改定） | https://developers.cloudflare.com/workers/platform/pricing/ | 2026-12-08 |
| Observability の料金（取り込み・保存、Containers のログを含む、2026-12-01 から） | https://developers.cloudflare.com/observability/pricing/ | — |
| Workers Logs（保持 7 日、標本化） | https://developers.cloudflare.com/workers/observability/logs/workers-logs/ | 2026-12-03 |
| Workflows の上限（step の CPU・wall time 無制限・状態 1 GB・`step.sleep` 1 年・schedules 100 本） | https://developers.cloudflare.com/workflows/reference/limits/ | 2026-12-08 |
| Workflows の料金（step・保存の課金は 2026-08-10 から） | https://developers.cloudflare.com/workflows/reference/pricing/ | 2026-12-08 |
| Containers と Sandboxes の GA（2026-04-13） | https://developers.cloudflare.com/changelog/post/2026-04-13-containers-sandbox-ga/ | 2026-04-13 |
| Containers の上限と種類（standard-1 など、image の保存 50 GB） | https://developers.cloudflare.com/containers/platform/limits/ | 2026-12-03 |
| Containers の料金（割り当て量で課金、眠るまで課金、R2 への送信も外向き通信、ログは Workers Logs と同じ料金） | https://developers.cloudflare.com/containers/platform/pricing/ | 2026-12-07 |
| Containers の FAQ（cold start 1〜3 秒、ディスクは一時、ホストの再起動、Workers Builds、秘密） | https://developers.cloudflare.com/containers/faq/ | 2026-12-03 |
| Containers の outbound intercept（`enableInternet: false`、HTTPS の一時 CA `/etc/cloudflare/certs/cloudflare-containers-ca.crt`、`NODE_EXTRA_CA_CERTS`、`Host` ヘッダーと `redirect: "manual"` の注意） | https://developers.cloudflare.com/containers/configuration/outbound-traffic/ | — |
| Container の無操作で眠るまでの時間（`setInactivityTimeout()`） | https://developers.cloudflare.com/containers/guides/migrate-to-durable-object-container-api/ | — |
| Container の設定（`max_instances`・`instance_type`・`observability`） | https://developers.cloudflare.com/workers/wrangler/configuration/#containers | — |
| R2 の料金（込み枠、上限で止まらない点は design 50） | https://developers.cloudflare.com/r2/pricing/ | 2026-12-08 |
| R2 の Workers API（条件つきの書き込み `onlyIf`） | https://developers.cloudflare.com/r2/api/workers/workers-api-reference/ | — |
| Durable Objects の上限 | https://developers.cloudflare.com/durable-objects/platform/limits/ | 2026-11-13 |
| Durable Objects の料金 | https://developers.cloudflare.com/durable-objects/platform/pricing/ | 2026-12-11 |
| 支払いの上限と通知（Workers・Durable Objects のみ、他の製品は対象外） | https://developers.cloudflare.com/billing/manage/spend-management/ | — |
| Cache API（`cache.delete` はそのデータセンターだけ、内容は他のデータセンターに複製されない） | https://developers.cloudflare.com/workers/runtime-apis/cache/ | — |
| Cron Triggers（UTC、反映に最大 15 分） | https://developers.cloudflare.com/workers/configuration/cron-triggers/ | 2026-11-18 |
| Pages Functions の料金（Workers の要求として課金、静的な要求は無料） | https://developers.cloudflare.com/pages/functions/pricing/ | 2026-12-03 |
| Pages Functions の `_routes.json`（既定ではすべての要求が Function を通る、規則 100 本・100 文字） | https://developers.cloudflare.com/pages/functions/routing/ | — |
| Pages の `_headers`（Function の応答には付かない） | https://developers.cloudflare.com/pages/configuration/headers/ | — |
| Pages の上限（20,000 ファイル、配備の保持） | https://developers.cloudflare.com/pages/platform/limits/ | 2026-11-28 |
| Pages の Direct Upload（Git 連携に後から切り替えられない） | https://developers.cloudflare.com/pages/get-started/direct-upload/ | — |
| Workers Builds の上限と料金 | https://developers.cloudflare.com/workers/ci-cd/builds/limits-and-pricing/ | 2026-10-28 |
| GitHub REST API の secondary rate limit（内容を作る要求は 1 分 80・1 時間 500） | https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api | — |
| ruleset の使える範囲（ruleset は public の Free でも使える。**push ruleset は internal・private リポジトリとその fork だけ（GitHub Team・GitHub Enterprise Cloud）**） | https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets | — |
| ruleset の規則（Restrict file paths は push ruleset の規則。同じ範囲の注記） | https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets | — |
| `GITHUB_TOKEN` が起こした出来事は新しい run を作らない（例外は `workflow_dispatch`・`repository_dispatch` など） | https://docs.github.com/en/actions/concepts/security/github_token | — |
| GitHub App の権限（`.github/workflows` の変更には contents とは別の「Workflows」権限が要る） | https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app | — |
| 実測 | run 48398184430（KD の初回）、48401211951（KD の expand: promote 105 s・fast-publish 53 s）、47628731415（Semantic Segmentation）、47544092117（warm）。design 54 §3.8〜§3.10、design 55（PR #692）。develop の ruleset（`gh api repos/<repo>/rulesets`、2026-12-13） | — |
