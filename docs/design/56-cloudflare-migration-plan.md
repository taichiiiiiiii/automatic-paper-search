# 56. Cloudflare への移行計画 — 速さと運用の一本化（#718）

- 状態: **計画のみ**（コード・本番・Cloudflare/GitHub の設定は変えていない。dispatch・deploy もしていない）。決定はオーナー（§7）。
- 依頼: オーナー判断（2026-12-13）。Cloudflare に移る。目的は 2 つ。
  - **(a) 速さ**: 新しい分野の依頼から読者に見えるまで **5 分以内**（短いほどよい）。
  - **(b) 運用を 1 か所に**: 実行・定期実行・データ・公開を Cloudflare にまとめる。**コードと PR の CI は GitHub に残す**。
- 前の調査: design 55（Cloudflare だけの構成に移るか、#691、PR #692。**develop には未マージ**のため本書からはリンクせず PR で参照）。55 は「全面の書き直し（案 C）は勧めない、上流（arXiv・S2）が律速、移すなら Containers で今の CLI をそのまま動かす」と結論した。本書はその結論を引き継ぎ、**書き直しではなく「置き場所の移動」**として全体の運用を移す計画にする。
- 関連: #570（5 分公開）、#443（改善ループ）、design 50（インフラ）、51（規約）、54（5 分公開の実測、§3.10 は G1）、`docs/migration/safety-contracts.md`（PUB-*）、`docs/migration/p5-runbook.md`。
- 数値の出典: run の jobs とログ（`gh run view` / jobs API）、design 54・55 の実測、Cloudflare の公式ドキュメント（§10、**取得 2026-12-13**）。確かめていない値には **（未確認）** を付けた。

---

## 0. 結論（先に）

1. **構成**: 受付は今の Worker、段取りは **Workflows**、生成と検査は **Containers で今の Node の CLI をそのまま**（埋め込みも今の q8 ONNX のまま、数値はずれない）、データとキャッシュは **R2**、送信の間隔は **Durable Object 1 つの全体 pacer**、定期実行は **Cron Triggers / Workflow の schedules**。画面（HTML/JS）は今の Pages プロジェクトのまま（URL `paperpilot.pages.dev` を変えない）。GitHub に残すのはコード・PR の CI・ブラウザの検査だけ。
2. **「公開」の定義（推奨）**: Container の中で今と同じ品質ゲート（publish guard・監査済み 4 テーマの不変・品質表・data-only の検査）を通った版を、**先に git へ bot が commit し、その後で R2 の「いまの版」の指し先を切り替えた瞬間**を公開とする（commit-then-flip）。git は今と同じく監査の記録のまま。ロールバックは指し先を前の版に戻すだけ（数秒）。
3. **速さの見込み**: 新しい分野の初回は、今の実測 **690 s**（Knowledge Distillation、run 48398184430、G1 あり、依頼→公開）から、Cloudflare で **約 200〜305 s**（中央値で 5 分を切る見込み）。縮む主な理由は、GitHub のジョブの固定費と「コードが known-good から変わったときの全テスト（288 s）」が公開の前から消えること。
4. **Cloudflare でも直らないもの**: arXiv HTML の 15 s 間隔（robots.txt の Crawl-delay、全マシン合算）と、S2 の鍵ごとの上限と S2 側の絞り（429）。G1（arXiv 枠 10 = 最大 150 s）が生成の下限になる。**S2 の 429 が嵐になる回（55 §2.1 では 136 s 止まった）は 5 分を超える**。p90 まで 5 分以内にするには S2 の上限引き上げ（オーナーの相談）か、G1 の枠をさらに下げる判断（§3.4）が要る。
5. **段階**: 0（S2 の送信元の実験、無料）→ 1（全体 pacer、無料）→ 2（Workers Paid・R2、生成を影で動かしバイト一致を確かめる）→ 3（ゲートと公開の形式、二重化で一致を確かめる）→ 4（新しい分野を Cloudflare 経路に切り替え）→ 5（残りの定期の仕事を移す）→ 6（GitHub の運用ワークフローを外す）。**計 約 25〜40 PR 日**。各段は戻せる。**今の GitHub の経路は、監査済みテーマの `lineage.json` のバイト一致が示され、切り替え後 30 日安定するまで残す**。
6. **費用**: 月 **約 $5〜7**（Workers Paid の $5 ＋込み枠を超えた分。Containers・R2・Workflows・DO は今の量なら込み枠でほぼ足りる）。上限（1 日 40 件の依頼）まで使い切っても **約 $25**。オーナーがすること: Workers Paid への切り替えとカード登録（R2 にも必要）、GitHub App の作成、秘密の登録（`wrangler secret put`、本人が入力）、S2 への相談。

---

## 1. 目標の構成

### 1.1 図

```
 読者のブラウザ
   │ HTML/JS（今の Next.js 静的 export）           │ データ（themes/*.json など）
   ▼                                                ▼
 Cloudflare Pages「paperpilot」（URL そのまま）     Pages Functions（同じ origin の /themes/* 等）
   画面だけ。コードのマージで配備                     → R2 の「いまの版」を読む（Cache API で前に置く）
                                                    ▲
 Worker「paperpilot-themes」（今の Hono）            │ 指し先の切り替え（公開）
   POST /api/themes → 入力検証・上限（今の DO）      │
   │ Workflow の instance を作る                     │
   ▼                                                │
 Workflow「theme-build」（段取り。step ごとに再試行・step.sleep）
   1 受付記録 → 2 Container 起動・生成 → 3 ゲート（Container）→ 4 git に commit（Publisher）
   → 5 指し先の切り替え（Publisher DO）→ 6 公開後の全検査・付属ファイル・arXiv 40 の裏 rebuild
   │                         ▲
   ▼                         │ 外への通信は Worker の outbound intercept 経由
 Container「pipeline」（今の CLI・onnxruntime-node・q8 ONNX・Node 22）
   R2 からキャッシュと現在のデータを復元 → 生成 → 候補とゲートの結果を R2 へ
                             │
 Durable Object「Pacer」（全体で 1 つ）: S2 は鍵 1 本の間隔、arXiv は 15 s を全 run 合算で守る
 Durable Object「Publisher」（1 つ）: 公開を 1 本の列にする・指し先と版の台帳（SQLite）
 R2（非公開バケット）: キャッシュ・候補・版（中身のハッシュ名のファイル＋版の目録）
 Cron Triggers / Workflow schedules: watchdog・regen-retry・theme-feeds・collect・会議の見張り・
   lighthouse/prod-e2e の起動（GitHub の schedule: をすべて置き換え）
                             │ bot commit（GitHub App、contents:write、このリポジトリだけ）
                             ▼
 GitHub: コード・PR の CI（tests・e2e・lighthouse）・監査の記録としての data/published の履歴
```

### 1.2 部品ごとの置き場所

| 仕事 | 今 | 移行後 | 理由 |
|---|---|---|---|
| 画面（HTML/JS） | Pages（GitHub Actions の `pages.yml` が `wrangler pages deploy`） | **Pages のまま**。配備はコードのマージ時だけ（§7 D-56-4・5） | URL を変えない。テーマのページは JSON をクライアントで読むので、新しいテーマで画面のファイルは変わらない（PUB-70 の data-only 経路と同じ前提） |
| 公開データ（`data/published`、511 ファイル・120 MB） | git → Pages の配備に同梱 | **R2 の版**を Pages Functions（同じ origin）から配る | 公開のたびに配備しなくてよい（数秒で切り替え）。静的 assets を毎回配備し直す案は配備の権限（Workers Scripts の編集）を生成の経路に持たせることになり、版のずれも起きる |
| 依頼の受付・上限・重複排除 | Worker（今） | **Worker（今のまま）**。dispatch 先を GitHub から Workflow に替える（フラグで切り替え） | すでに動いている |
| 段取り（生成→検査→公開→後処理） | `theme-on-demand.yml` の jobs | **Workflows** | step ごとの再試行、wall time 無制限、`step.sleep`（最大 1 年）。Cron で起動もできる |
| 生成・検査の実行 | Actions の runner（Node 22＋tsx） | **Containers**（今の CLI を Docker の image に入れる） | 書き直し不要（55 §4.2 では Workers への移植は 15〜25 PR 日）。fs・onnxruntime-node・transformers.js がそのまま動く |
| 埋め込み | runner の q8 ONNX（`Xenova/bge-small-en-v1.5`） | **Container の中の同じ q8 ONNX**（モデルは image に入れる） | Workers AI の bge-small は精度・正規化が文書に無く、ベクトルはバイト一致しない（55 §4.1）。監査済みテーマの不変を守れない |
| キャッシュ（`data/state/lineage-cache` 55 MB、fetch cache、埋め込み） | git と Actions cache | **R2**（キーごとの小さなファイル、または run ごとの tar） | Actions cache の枝ごとの範囲・追い出しが無くなり、全 run で共有できる |
| 送信の間隔 | run ごとの pacer（run が重なると合算で超えうる、55 §4.4） | **Durable Object の Pacer 1 つ** | Cloudflare が得意な部分。S2 規約（上限を超えない）と arXiv の「全マシン合算」を構造で守る |
| 公開の直列化 | promoter の git の CAS | **Durable Object の Publisher 1 つ** | 強い整合（KV は書き込みの反映に遅れがある結果整合なので、指し先には使わない） |
| 版の台帳 | git の履歴＋known-good の記録 | Publisher DO の SQLite ＋ R2 の版の目録 ＋ **git の commit（監査の記録）** | §2 |
| 定期実行 | Worker の Cron 1 本（無料枠は 5 本/アカウント、他のプロジェクトと共有）から GitHub を dispatch、`lighthouse.yml`・`prod-e2e.yml` は GitHub の `schedule:` | **Cron Triggers（Paid は 1,000 本/アカウント）と Workflow の schedules（100 本/アカウント）** | 曜日で分岐する工夫が要らなくなる |
| D1・KV | 使っていない | **使わない** | 状態は DO の SQLite、ファイルは R2 で足りる。D1 を正本にしない（55 §4.3） |
| Queues・Vectorize・Workers AI | 使っていない | **使わない** | 55 §7 のとおり |
| GitHub に残るもの | — | コード、PR の CI（`tests`・`e2e`・`lighthouse`）、`prod-e2e`（Worker の Cron が dispatch）、`legacy-redirects.yml`（GitHub Pages の転送サイト）、data の監査の履歴（bot commit） | コードの置き場と、ブラウザを使う検査 |

### 1.3 Container の中身と動かし方

- image: Node 22・pnpm の lockfile どおりの依存・`apps/pipeline`・`packages/*`・q8 ONNX のモデル（約 34 MB）。image の大きさは **約 1 GB の見込み（未確認）**。base image は digest で固定。
- 形: `standard-1`（1/2 vCPU・4 GiB・ディスク 8 GB）から始める。生成は通信待ちが大半で、CPU を増やしても上流の待ちは縮まない。
- 入力: R2 から (1) 現在の版の `data/published` 一式（publish guard と品質表の作り直しに要る）と (2) キャッシュを復元。**git の checkout はしない**（コードは image、データは R2）。
- 出力: 候補・`--result-json`（G1 の打ち切りシグナルなど）・ゲートの結果を R2 に置き、Workflow に完了を知らせる。
- Container はいつでも止まりうる（ホストの再起動。公式 FAQ）。Workflow の step の再試行で起動し直し、キャッシュは段ごとに R2 へ書き出して途中から続けられるようにする。
- image のコードの版 = **配備済み（PR の CI と develop の tests を通った）commit**。image の tag と版の目録に commit SHA を記録する。今の「known-good からコードが変わっていたら全表を流す（KD の promote 288 s）」場合が、構造上起きなくなる（コードの検査はコードの配備のときに済んでいる）。

### 1.4 外への通信（outbound intercept と Pacer）

- Container は `enableInternet: false` で起動し、外への HTTP(S) は Worker の outbound intercept だけを通す（公式: Handle outbound traffic）。許すホストは `api.semanticscholar.org`・`api.openalex.org`・`arxiv.org`（HTML）・`export.arxiv.org` など今の CLI が使うものだけ。
- intercept の Worker が **Pacer DO に「送ってよい時刻」を聞いてから転送**し、**S2・OpenAlex の鍵はこの Worker が付ける**（Container は鍵を持たない）。
- 段階 1 では同じ Pacer を GitHub の run からも使えるようにする（Worker の認証つきの端点）。Worker に届かないときは今の run ごとの pacer に戻る（今より速くは送らない）。

---

## 2. 「公開」の定義と監査の記録

### 2.1 守る品質ゲート（今と同じコードを同じ順で）

| ゲート | 今の場所 | 移行後 |
|---|---|---|
| 生成の終了コード（exit 4/6 など）と freeze の検査（#699: `status=ok` と generate 開始より新しい `generated_at`） | generate job | Container（同じ CLI）＋ Workflow が結果 JSON を読む |
| publish guard（公開済みより縮む・壊れる候補を拒否、exit 6） | `build.ts`・`publishGuard.ts` | Container（同じコード、R2 から復元した現在の版と比べる） |
| 監査済み 4 テーマ（flash-attention・graph-neural-network・mixture-of-experts・vision-transformer）の不変（`input_sha256` に縛られ、1 バイトでも変われば BLOCKED） | promote の監査 | Container（同じコード）。**違えば公開しない** |
| 品質表（`lineage-quality-v1.json`）と manifest・`_quality.json` の作り直し | promote | Container |
| data-only の検査表（data-only check・データのテスト・no-skip・監査・bundle の照合、PUB-70） | promote | Container。画面のファイルは変わらないので web build は公開の前には要らない（§3.2） |
| 公開後の全検査（lint・typecheck・web build・全テスト、PUB-71・72） | `full-validation` | 公開後に Container で流す。失敗したら自動で前の版へ戻し、watchdog で知らせる（今は record を書かないだけ） |

新しい PUB 行（仮に PUB-CF-*）を段階 3 の最初に書き、契約テストで固定する。今の PUB 行（約 100）は「どの行がどこに移るか」の対応表を同じ PR で作る。

### 2.2 git の監査の記録の残し方（推奨と代わりの案）

| 案 | 中身 | 長所 | 短所 |
|---|---|---|---|
| ★ **A. commit-then-flip** | ゲートを通った版を、Publisher（Worker）が GitHub App の短命トークンで develop に commit（Git Data API、親を指定した fast-forward。develop が動いていたら新しい先端の上に作り直す。同じファイルが動いていたらゲートからやり直し）。commit が成功してから R2 の指し先を切り替える。版の目録に commit SHA と各ファイルの sha256 を書く | 公開されたバイトには必ず先に commit がある（今と同じ監査の強さ）。CHANGELOG・issue・`git log` の運用がそのまま | GitHub の API が落ちていると公開が止まる（fail-closed）。数秒（3〜10 s、未確認）遅くなる |
| B. flip-then-mirror | 先に指し先を切り替え、その後で commit（再試行と、毎日の突き合わせ） | 最も速い | commit が失敗し続けると、git に無いバイトが公開されたままになる。監査が「後追い」になる |
| C. R2 の版の目録だけ＋毎日の git snapshot | 版の台帳は R2/DO。git には 1 日 1 回まとめて commit | GitHub への依存が最小 | どの依頼で何が変わったかが git で追えなくなる（1 日分がまとまる） |
| D. 今のまま（git が正本、Actions が promote・配備） | — | 変更なし | (a)(b) を満たさない。段階 4 までの予備として残す |

- 推奨は **A**。速さの差は数秒で、監査の強さを今と同じに保てる。GitHub の障害で公開が止まる点は、「公開しない方に倒れる」ので安全側。
- 毎日の Cron で **R2 の「いまの版」と develop の `data/published` のバイトを突き合わせる**（違えば watchdog）。
- bot の commit は `data/published/**` と `data/state/**` のパスだけ（Publisher が許可リストで検査。今の `PRIMARY_PATH_RE` と同じ考え方）。commit の作者は App の bot（個人名は出さない）。
- data の commit が develop に入ると今は `pages.yml`・`tests`・`data-audit` が走る。段階 4 以降は data だけの commit では画面の配備を走らせない（paths の調整）。

### 2.3 版の形式（R2）

- ファイルは**中身の sha256 を名前にして 1 度だけ置く**（同じ中身は重ねて置かない。120 MB の全体を版ごとに複製しない）。
- 版の目録 `releases/<時刻>-<短い id>.json`: パス → sha256、コードの commit SHA、データの commit SHA、ゲートの結果、依頼 id。**目録は上書きしない**（追記だけ）。
- 「いまの版」の指し先は Publisher DO が持つ（比較つきの書き換え）。Pages Functions は指し先を短い TTL でキャッシュし、切り替え時に消す。

### 2.4 ロールバック

| 何を | どうやって | かかる時間 |
|---|---|---|
| データ（あるテーマが壊れた） | Publisher DO の指し先を前の版に戻す（Workflow かコマンド 1 つ）。git には revert の commit を bot が入れる | 数秒〜1 分（キャッシュの TTL しだい） |
| 公開後の全検査の失敗 | 上と同じことを自動で行い、watchdog で知らせる | 自動 |
| Worker・Workflow・Container のコード | Workers の版のロールバック（版の保持 30 日）。Container の image は前の tag | 数分 |
| 画面 | 今と同じ Pages の前の配備へ（Pages は直近 100 配備を保持） | 数分 |
| Cloudflare 経路まるごと | Worker のフラグ `PIPELINE_BACKEND=github` で今の GitHub 経路に戻す（段階 6 まで残す）。データの配信も Pages の配備に戻す | 5 分以内（フラグ＋Pages の再配備） |

---

## 3. 時間の予算

### 3.1 実測（依頼 → 読者に見える）

| run | 種類 | 依頼→公開 | 内訳 |
|---|---|---|---|
| 47628731415（Semantic Segmentation、2026-12-06、G1 前） | 新しい分野 | 約 650 s | 生成 step 450 s（arXiv 17 件 × 15 s ≥ 255 s、S2 101 要求のうち 429 が 65、1 件で 136 s 停止）、promote 92 s（data-only）、fast-publish 約 40 s（55 §2.1） |
| **48398184430（Knowledge Distillation、2026-12-09 UTC、G1 あり）** | 新しい分野 | **690 s**（run 全体 15.9 分） | 下の表 |
| 48401211951（同、expand の裏 run） | 深い版 | 全体 20.1 分 | 生成 step 656 s。S2 207 要求のうち 429 が 130、abstract の fallback で 21（計 約 152）。arXiv 23/40 |
| 47544092117（Prompt Tuning、再依頼） | warm | 300 s | 生成 step 89 s、promote 88 s、fast-publish 65 s（54 §3.8） |

KD の初回（run 作成 20:29:09Z からの秒）:

| 区間 | 秒 | 中身 |
|---|---|---|
| run 作成 → 生成 step | 39 | ジョブの待ち・checkout・setup-pnpm・install・cache の復元（2 つで約 6 s） |
| 生成 step | **179** | arXiv `fetches=10/10`（枠どおり、最大 150 s）、S2 `requests=60 429=28`（＋fallback 2・先読み 1 = 31）、OpenAlex `calls=67 429=0` |
| 付属ファイル（新着・コード） | 61 | 公開の前に走っている |
| upload・cache の保存・ジョブ間 | 21 | |
| promote | **288** | known-good（1f657e4）からコードが変わっていたため **全表**（web のテスト 86 s・pipeline のテスト 179 s）。data-only なら約 90 s |
| release（validate・build・publish） | 101 | fast-publish は対象外（全表の経路） |
| **依頼 → 公開** | **690** | この後 full-validation・record で計 15.9 分 |

### 3.2 Cloudflare での目標（新しい分野、G1 = 10）

| 段 | 今（KD） | 移行後の見込み | 根拠と不確かさ |
|---|---|---|---|
| 受付 → 生成の開始 | 39 | **10〜40** | Container の cold start は公式に「多くは 1〜3 秒、image の大きさしだい」。約 1 GB の image と R2 からの復元（Actions cache の復元は約 6 s）は**未確認**。依頼の受付と同時に起動して重ねる |
| 生成 | 179 | **150〜180** | arXiv の 10 ページ × 15 s = 150 s が下限（Cloudflare でも変わらない）。S2 の待ちは上流しだい |
| 付属ファイル | 61 | **0**（公開の後へ） | 公開に要らない |
| 保存・受け渡し | 21 | **3〜10** | R2 への書き込み |
| ゲート（promote 相当） | 288（全表）/ 約 90（data-only） | **30〜60** | image = 検査済みのコードなので常に data-only 表。checkout・setup・web build が無い。データのテストは約 28 s（55 §2.1） |
| 公開 | 101（fast-publish なら 40〜65） | **5〜15** | git の commit（API）＋指し先の切り替え。Pages の配備が無い |
| **合計** | **690** | **約 200〜305 s（3.3〜5.1 分）** | 中央値で 5 分を切る見込み。S2 の嵐の回は超える |

warm（再依頼）は 300 s → **約 120〜170 s** の見込み（生成 89 s ＋ゲート・公開）。

### 3.3 Cloudflare で直らないもの

| 律速 | 理由 | 直す手段（Cloudflare 以外） |
|---|---|---|
| arXiv HTML の 15 s 間隔 | `arxiv.org/html` の robots.txt の Crawl-delay。arXiv の規約は全マシン合算。送信元を増やして間隔を縮めるのは回避にあたる | G1 の枠（今 10）。枠を下げるのはオーナー判断（§3.4） |
| S2 の鍵ごとの上限と S2 側の絞り | 間隔を広げても 429 は減らなかった（1.25/2.5/5 s で 65/40/55 %）。1 本の列で 1.25〜2 s 間隔でも 64 % が 429 | S2 への上限引き上げ・理由の相談（D-55-6、オーナー）。段階 0 の実験で送信元の差を確かめる。**差が出ても「両方から送って量を倍にする」には使わない**（規約 §5.1） |
| 公開後の全検査の長さ（約 4.5 分） | 検査そのもの | 公開の後に回す（今も同じ） |

### 3.4 5 分を確実にするための組み合わせ

| 手段 | 効果（新しい分野） | 状態 |
|---|---|---|
| G1（arXiv 枠 10、公開後に枠 40 の裏 rebuild） | 450 → 179 s（KD） | 済み（#702） |
| 固定費の削減（Cloudflare） | 約 −390 s（KD の 690 → 200〜305） | 本計画 |
| 全 run 合算の Pacer | 速くはしない。重なった run 同士の 429 を防ぐ（自分で起こす 429 を消す） | 段階 1 |
| R2 の共有キャッシュ | 再依頼・近い分野で効く。KD の初回は S2 のキャッシュ命中 3/130 で、初回にはほぼ効かない | 段階 2 |
| S2 の上限引き上げ | 429 の待ちが消えれば −30〜−150 s（推定） | オーナーの相談 |
| G1 の枠を 5 に（D-56-7） | −75 s。質の損失は 54 §3.10.3 の測定で、典型分野（非 NeRF 14 テーマ）で 4 本 → 6 本 | 段階 4 の後に中央値が 5 分を超えたときの切り替え規則として決めておく |
| G1 の枠を 0 にし、arXiv は裏 rebuild だけで埋める | −150 s。初回の公開は S2 だけの強い辺になり、約 10 分後の裏 rebuild で埋まる | 選択肢として記録（推奨しない） |

正直な見込み: **中央値 5 分以内は高い確度、p90 まで 5 分以内は S2 しだい**。数値は 1〜2 本の run からの見積もりで、±60 s 程度は揺れる。段階 2・4 で実測して本書を直す。

---

## 4. 段階の計画（小さく、戻せる順）

| 段階 | 中身 | 受け入れ条件 | 戻し方 | 月額 | PR 日 |
|---|---|---|---|---|---|
| **0. S2 の送信元の実験** | 55 §6 の手順（使い捨て Worker `paperpilot-s2-probe`、DO の alarm で 1.25 s ごとに 1 要求、再試行なし。GitHub と交互に 2 分 × 3 対、計 576 要求、同時に走らせない）。並行してオーナーが S2 に上限の相談 | 3 対すべての 429 率と応答時間を記録し本書に追記。判断の目安は 55 §6 | Worker と secret を削除 | $0（Free） | 0.5〜1 |
| **1. 全体 Pacer** | 今の Worker に Pacer DO（SQLite）と認証つき端点。GitHub の run は S2・arXiv の前に許可を取る（届かなければ今の pacer） | 2 本の run を同時に流して、合算の間隔が S2 で鍵の上限以下・arXiv で 15 s 以上（ログで確認）。監査済み 4 テーマの作り直しでバイトが変わらない | フラグで無効にすれば今と同じ | $0（Free の DO の範囲） | 2〜3 |
| **2. Container で影の生成** | オーナーが Workers Paid とカード登録。R2 の非公開バケット。Dockerfile、Workflow の骨組み、outbound intercept（鍵の付与・Pacer）。**公開はしない**（結果は R2 に置くだけ） | (1) 監査済み 4 テーマの作り直しが、公開中の `lineage.json` と**バイト一致**。(2) 未監査 2 テーマで、同じキャッシュの snapshot から GitHub と Container の結果がバイト一致。(3) 段ごとの時間（cold start・復元・生成）を記録。(4) Container の環境に秘密が無い | Workflow を止め、R2 を消す。Paid は解約できる | 約 $5〜6 | 4〜6 |
| **3. ゲートと版の形式（二重化）** | PUB-CF-* と契約テストを先に書く。Container でゲート、R2 の版の形式、Publisher DO、GitHub App の commit（commit-then-flip）。**GitHub 経路が今どおり公開**し、同じ候補を Container のゲートにも通して比べる | 10 回続けて、同じ候補に対するゲートの判定と、作られる木（品質表・manifest を含む）のバイトが GitHub と一致。R2 の版は確認用の別 URL でだけ見える | Publisher を止める（公開に影響しない） | 同上 | 6〜9 |
| **4. 新しい分野を Cloudflare で公開** | Worker のフラグで依頼を Workflow へ。データの配信を Pages Functions ＋ R2 に。GitHub 経路は予備（フラグで戻せる） | 新しい分野 10 件で **中央値 ≤ 5 分・最大 ≤ 7 分**、移行が原因のゲートの失敗 0、毎日の突き合わせ（R2 = develop）が一致。戻す訓練（指し先の巻き戻し ≤ 1 分、GitHub 経路への切り替え ≤ 5 分）を 1 回ずつ | フラグを `github` に、データの配信を Pages の配備に | 約 $5〜7 | 4〜6 |
| **5. 残りの定期の仕事を移す** | regen（`regen-themes`・`regen-retry`）、`theme-feeds`、`collect-weekly`・`collect-daily-watch`、会議の見張り・作り直し・新規、watchdog を Workflows ＋ Container ＋ Cron に。`lighthouse`・`prod-e2e` は GitHub のまま Worker の Cron が dispatch（`schedule:` を外す） | 各仕事を 2 回ずつ Cloudflare で回し、結果が GitHub の回と同じ（データの差分が同じ、または説明できる）。GitHub の `schedule:` が 0 | 仕事ごとにフラグで GitHub に戻す | 同上 | 6〜10 |
| **6. GitHub の運用ワークフローを外す** | 段階 4 の後 30 日安定したら予備のワークフローを無効に、さらに 30 日で削除（§8）。runbook・safety-contracts・CLAUDE.md の手順を書き換え、GitHub の不要な secret を消す | 30 日間、Cloudflare 経路の失敗が予備で救われた例が 0、または原因が直っている | 削除前なら有効に戻すだけ。削除後は git の履歴から戻す | 同上 | 2〜4 |
| **計** | | | | | **約 25〜40** |

- 段階 0・1 は今の GitHub の経路の改善でもあり、移行をやめても無駄にならない。
- 段階 2 に進む条件: 段階 0 の結果に関係なく進めてよい（目的 (b) は速さとは別）。ただし段階 0 で「Cloudflare からの方が 429 が多い」と出たら、S2 の要求だけ GitHub に残す案を検討する。
- 段階 2 の「同じキャッシュの snapshot」: R2 に置いたキャッシュを両方に同じ時刻に復元する。ネットワークの答えが時刻で変わる分は、監査済み 4 テーマ（今も作り直しでバイトが変わらないことが保証されている）で確かめる。

---

## 5. 費用とオーナーがすること

### 5.1 料金（公式、取得 2026-12-13）

| 製品 | 込み枠（Workers Paid、月 $5） | 超過 |
|---|---|---|
| Workers | 1,000 万要求・CPU 3,000 万 ms | $0.30/100 万要求・$0.02/100 万 CPU ms |
| Workflows | 1,000 万要求・CPU 3,000 万 ms・保存 1 GB-月・step 50 万 | 保存 $0.20/GB-月・step $0.80/10 万（step と保存の課金は 2026-08-10 から） |
| Containers | メモリ 25 GiB-時・CPU 375 vCPU-分・ディスク 200 GB-時。外向き通信は北米・欧州 1 TB | $0.0000025/GiB-秒・$0.000020/vCPU-秒・$0.00000007/GB-秒。メモリとディスクは**割り当て量**で、CPU は実使用で課金 |
| Durable Objects | 100 万要求・40 万 GB-秒。SQLite の行の読み 250 億・書き 5,000 万・保存 5 GB-月 | $0.15/100 万要求ほか |
| R2（Standard） | 保存 10 GB-月・Class A 100 万・Class B 1,000 万・外向き無料 | $0.0185/GB-月・A $4.50/100 万・B $0.36/100 万。**上限で止まらない** |
| Cron Triggers | アカウントに 1,000 本（Free は 5 本） | — |
| 静的 assets | 要求は無料・無制限、保存も無料 | — |
| Workers Builds | ビルド 6,000 分/月（Free は 3,000 分） | $0.005/分 |

### 5.2 月額の見積もり

前提（推定）: quick 60 回（各 5 分）、裏 rebuild・expand 20 回（各 15 分）、定期の仕事 30 回（各 10 分）。Container は `standard-1`（4 GiB・ディスク 8 GB）、CPU の実使用率 30 %。

| 項目 | 量 | 費用 |
|---|---|---|
| Workers Paid の基本 | — | $5.00 |
| Containers のメモリ | 15 時間 × 4 GiB = 60 GiB-時（込み 25） | 約 $0.32 |
| Containers の CPU | 15 時間 × 0.5 vCPU × 30 % ≈ 135 vCPU-分（込み 375） | $0 |
| Containers のディスク | 15 時間 × 8 GB = 120 GB-時（込み 200） | $0 |
| R2 | 保存 1 GB 未満（版は中身のハッシュで重ねない）、書き込み 3 万、読み 30 万（Cache API の後ろ） | $0 |
| Workflows・DO・Workers の要求 | 込み枠の 1 % 未満 | $0 |
| **計** | | **約 $5〜7/月** |

上限まで使った場合（依頼の上限 1 日 40 件 × 30 日、各 20 分の Container）: メモリ 約 $14・CPU 約 $4・ディスク 約 $1 で **計 約 $25/月**。依頼の上限（今の QuotaCounter、1 時間 10 件・1 日 40 件）と Container の最大同時数の設定が費用の天井になる。GitHub Actions は public repo なので PR の CI は今も無料。

### 5.3 オーナーがすること（エージェントは秘密を入力しない）

1. Cloudflare のアカウントを Workers Paid（月 $5）に切り替え、支払いカードを登録（R2 の有効化にも必要）。**アカウント全体の契約なので、同じアカウントの他のプロジェクトにも Paid の上限と課金が及ぶ**。
2. 請求の通知（金額のしきい値）を設定する。
3. GitHub App を作り、このリポジトリだけに入れる（権限は contents:write。watchdog の issue も App で開くなら issues:write）。秘密鍵は `wrangler secret put` で本人が入力。
4. S2・OpenAlex の鍵を Worker に `wrangler secret put` で本人が入力（GitHub の secret とは別に）。
5. S2 に上限の引き上げ・429 の理由を相談（D-55-6）。
6. 各段階の deploy・フラグの切り替えの承認。

---

## 6. リスクとセキュリティ

### 6.1 秘密と権限

- **Container は GitHub の書き込み権限を持たない**。S2・OpenAlex の鍵も持たない（outbound intercept の Worker が付ける）。Container が持つのは R2 の読み書き（Worker 経由）だけ。
- GitHub への commit は Publisher（Worker）だけが、App の短命トークン（1 時間）で行う。許可するパスは `data/published/**`・`data/state/**` だけで、Publisher が commit の前に検査する。
- 秘密はすべて `wrangler secret put`（本人が入力、stdin）。runbook の秘密の表（期限つき）に載せる。リポジトリ・ログ・文書に秘密・アカウント ID・個人名・個人のメール・ローカルのパスを書かない（public repo）。bot の commit の作者は App の名前。
- R2 のバケットは非公開（公開バケットにしない）。配信は Pages Functions のパスの許可リスト経由だけ。
- 保存してはいけないものは今と同じ表を R2 でも守る: S2 abstract fallback の答え（#560、NOTICE.md）、`classifications.json`、arXiv HTML の原文（引用文だけ）、論文の PDF（design 51 B8）。
- 依頼の乱用は今の上限（QuotaCounter）＋ Container の最大同時数で止める。

### 6.2 リスク

| リスク | 影響 | 対策 |
|---|---|---|
| Containers は 2026-04 GA の新しい製品。ホストの再起動で途中で止まりうる | run の失敗・遅れ | step の再試行、段ごとに R2 へ書き出して途中から続ける。予備の GitHub 経路を段階 6 まで残す |
| image が大きく cold start が長い（未確認） | 5 分の予算を食う | 段階 2 で測る。依頼の受付と同時に起動。image を小さくする（dev 依存を除く） |
| 埋め込みの数値（CPU の違い） | 境目の候補の採否 | 同じ q8 ONNX と 4 桁の丸め・キャッシュ。段階 2 の監査済み 4 テーマのバイト一致で確かめる |
| 配信の正本が 2 つ（R2 と git）になる | 食い違い | commit-then-flip と毎日の突き合わせ。違えば watchdog |
| GitHub の API の障害 | 公開が止まる（fail-closed） | Workflow の再試行（指数の待ち）。一定時間で諦めて知らせる |
| R2・Containers の超過は上限で止まらない | 想定外の請求 | 請求の通知、依頼の上限、Container の最大同時数、Workflow の保持期間を短く |
| 1 社にすべてを集める | Cloudflare の障害で全部止まる | 目的 (b) の裏返しとして受け入れる。コードは GitHub にあり、CLI は書き換えないので他所でも動く |
| S2 の規約（上限を超えない・回避しない） | 鍵の停止 | Pacer で全呼び出し元の合算を守る。送信元を増やして量を増やさない |
| 移行中の保守の重さ（2 系統） | 1 人保守の負担 | 段階を小さく、予備は期限つきで消す（§8） |
| Workflows・Containers の料金や上限の変更 | 費用・設計の前提 | 段階ごとに公式ページを取り直す |

---

## 7. 決めること（D-56-*）

| ID | 決めること | 選択肢 | 推奨 |
|---|---|---|---|
| D-56-1 | 生成をどう動かすか | ★ a. Containers で今の CLI をそのまま / b. Workers・Workflows に書き直す（55 §4.2、15〜25 PR 日、埋め込みは Workers AI で数値が変わる） | ★ a |
| D-56-2 | 「公開」と監査の記録 | ★ A. commit-then-flip / B. flip-then-mirror / C. R2 の目録だけ＋毎日の git snapshot / D. 今のまま（§2.2） | ★ A |
| D-56-3 | 公開データの配り方 | ★ a. R2 の版を Pages Functions（同じ origin）で配る / b. 公開ごとに静的 assets を配備し直す / c. 今のまま Pages の配備に同梱 | ★ a |
| D-56-4 | 画面の置き場所 | ★ a. 今の Pages プロジェクト（URL そのまま） / b. Workers の静的 assets に移す（Cloudflare は Pages からの移行ガイドを出している。URL が `*.workers.dev` に変わるか独自ドメインが要る） | ★ a（独自ドメインを買うときに b を再検討） |
| D-56-5 | 画面の配備をどこで動かすか | ★ a. Workers Builds（Cloudflare）でビルドと `wrangler pages deploy`（要検証。今の Pages は Direct Upload で、Git 連携には後から切り替えられない） / b. GitHub の `pages.yml` をコードの配備だけに残す | ★ a、検証で無理なら b |
| D-56-6 | GitHub への書き込みの資格情報 | ★ a. GitHub App（このリポジトリだけ、contents:write、短命トークン、bot 名で commit） / b. 細かい権限の PAT（本人の名前で記録される） | ★ a |
| D-56-7 | 5 分のための G1 の枠 | ★ a. 10 のまま。段階 4 の後に中央値が 5 分を超えたら 5 に下げる規則を今決めておく / b. 今すぐ 5 / c. 0 にして裏 rebuild だけで埋める | ★ a |
| D-56-8 | S2 への上限の相談（= D-55-6） | する / しない | ★ する |
| D-56-9 | Workers Paid とカード登録（= D-55-5） | 段階 2 の開始時 / 今すぐ / しない | ★ 段階 2 の開始時 |
| D-56-10 | 予備の GitHub 経路をいつ消すか | ★ 段階 4 の後 30 日安定で無効、さらに 30 日で削除 / 残し続ける | ★ 30＋30 日 |
| D-56-11 | ブラウザの検査（lighthouse・prod-e2e） | ★ a. GitHub に残し、Worker の Cron が dispatch（`schedule:` を外す） / b. Container の Playwright に移す | ★ a |
| D-56-12 | watchdog の通知 | ★ a. 段階 5 まで今の `alert.yml`、段階 6 で Worker が App（issues:write）で直接 issue を開く / b. ずっと `alert.yml` | ★ a |

迷ったら全部★で。D-55-1（案 C の全面の書き直し）は「進めない」のまま: 本計画は D1・Astro・Workers AI への書き直しを含まない。

---

## 8. 最後に GitHub Actions から外すもの

| ワークフロー | 扱い | 置き換え先 |
|---|---|---|
| `theme-on-demand.yml` | 外す（段階 6） | Workflow `theme-build` |
| `regen-themes.yml`・`regen-retry.yml` | 外す | Workflow ＋ Cron |
| `pages-release.yml`（データの公開の部分）・`pages-rollback.yml` | 外す（D-56-5=b なら画面の配備の部分だけ残す） | Publisher DO の指し先・Pages の前の配備 |
| `pages.yml` | D-56-5=a なら外す | Workers Builds |
| `collect-weekly.yml`・`collect-daily-watch.yml`・`theme-feeds.yml` | 外す | Workflow ＋ Cron |
| `conference-watch.yml`・`conference-lineage-regen.yml`・`conference-on-demand.yml` | 外す | Workflow ＋ Cron（新規は手動の起動） |
| `data-audit.yml` | push の起動を外す（データの検査は Container のゲートへ）。データを変える PR の検査は残す | Container のゲート |
| `alert.yml` | D-56-12=a なら外す | Worker が直接 issue |
| `tests.yml`・`e2e.yml`・`lighthouse.yml` | 残す（PR の CI） | — |
| `prod-e2e.yml` | 残す（`schedule:` を外し、Worker の Cron が dispatch） | — |
| `legacy-redirects.yml` | 残す（GitHub Pages の転送サイト、手動だけ） | — |

外した後に GitHub の secret から消すもの: `PAPERPILOT_S2_API_KEY`・`S2_API_KEY`・`PAPERPILOT_OPENALEX_API_KEY`・`OPENALEX_EMAIL`・`GH_PAT`、使わなくなった LLM の鍵、`CLOUDFLARE_API_TOKEN`・`CLOUDFLARE_ACCOUNT_ID`（D-56-5=a のとき）。Worker の `GH_DISPATCH_PAT` は `prod-e2e`・`lighthouse` の dispatch に要るので、権限を actions:write だけに絞って残す。

---

## 9. 確かめていないこと

- Container の cold start（約 1 GB の image）と R2 からの復元の時間。`standard-1` で生成の CPU が足りるか。
- outbound intercept を通したときの S2・arXiv の応答時間と 429 の率（段階 0 は Worker から、段階 2 で Container から測る）。
- Workers Builds から `wrangler pages deploy` を動かせるか（D-56-5）。Workers Builds で Container の image を作れること自体は公式 FAQ にある。
- GitHub の Git Data API による commit の所要時間（3〜10 s と見ている）。
- data だけの commit で GitHub のどのワークフローが走るか（paths の調整の範囲）。
- 月額の見積もりの前提（回数・時間）は推定。段階 2〜4 で実測して直す。

---

## 10. 出典（取得 2026-12-13）

| 内容 | URL | ページの更新日 |
|---|---|---|
| Workers の上限（CPU 5 分、メモリ 128 MB、Cron 1,000 本/アカウント、静的 assets 100,000 ファイル・25 MiB） | https://developers.cloudflare.com/workers/platform/limits/ | 2026-11-25 |
| Workers の料金（Paid $5、要求・CPU、KV） | https://developers.cloudflare.com/workers/platform/pricing/ | 2026-12-08 |
| Workflows の上限（step の CPU・wall time 無制限・状態 1 GB・`step.sleep` 1 年・schedules 100 本） | https://developers.cloudflare.com/workflows/reference/limits/ | 2026-12-08 |
| Workflows の料金（step・保存の課金は 2026-08-10 から） | https://developers.cloudflare.com/workflows/reference/pricing/ | 2026-12-08 |
| Containers の上限と種類（standard-1 など、image の保存 50 GB） | https://developers.cloudflare.com/containers/platform/limits/ | 2026-12-03 |
| Containers の料金 | https://developers.cloudflare.com/containers/platform/pricing/ | 2026-12-07 |
| Containers の FAQ（cold start 1〜3 秒、ディスクは一時、ホストの再起動、Workers Builds、秘密） | https://developers.cloudflare.com/containers/faq/ | 2026-12-03 |
| Containers の outbound intercept（`enableInternet: false`、許可ホスト） | https://developers.cloudflare.com/containers/configuration/outbound-traffic/ | — |
| R2 の料金（込み枠、上限で止まらない点は design 50） | https://developers.cloudflare.com/r2/pricing/ | 2026-12-08 |
| R2 の Workers API（条件つきの書き込み `onlyIf`） | https://developers.cloudflare.com/r2/api/workers/workers-api-reference/ | — |
| Durable Objects の上限 | https://developers.cloudflare.com/durable-objects/platform/limits/ | 2026-11-13 |
| Durable Objects の料金 | https://developers.cloudflare.com/durable-objects/platform/pricing/ | 2026-12-11 |
| Cron Triggers（UTC、反映に最大 15 分） | https://developers.cloudflare.com/workers/configuration/cron-triggers/ | 2026-11-18 |
| 静的 assets の料金と制限（要求は無料・無制限） | https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/ | 2026-11-12 |
| Pages の上限（20,000 ファイル、配備の保持） | https://developers.cloudflare.com/pages/platform/limits/ | 2026-11-28 |
| Pages の Direct Upload（Git 連携に後から切り替えられない） | https://developers.cloudflare.com/pages/get-started/direct-upload/ | — |
| Workers Builds の上限と料金 | https://developers.cloudflare.com/workers/ci-cd/builds/limits-and-pricing/ | 2026-10-28 |
| 実測 | run 48398184430（KD の初回）、48401211951（KD の expand）、47628731415（Semantic Segmentation）、47544092117（warm）。design 54 §3.8〜§3.10、design 55（PR #692） | — |
