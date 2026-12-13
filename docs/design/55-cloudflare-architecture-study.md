# 55. Cloudflare だけの構成に移るか — 設計の調査（#691）

- 状態: 調査のみ（本番の変更・dispatch・deploy はしていない）。決定はオーナー（§8）。
- 依頼: オーナー、2026-12-06。「Cloudflare だけで再設計する場合」の図（Astro + React Islands / Hono・Workers / Queues / Consumer Workers / D1 / Vectorize / Workers AI / R2、外部は OpenAlex・Semantic Scholar・arXiv）を採るべきか。
- 関連: #570（新しい分野を 5 分で公開）、#522、design 50（インフラ。§4 で D1・R2・Queues・Vectorize を「今は入れない」と判断済み）、51（規約）、54（5 分公開の実測）。
- 数値の出典: Cloudflare の公式ドキュメント（§10、取得 2026-12-06）、run の jobs とログ（`gh run view`）、リポジトリの実測。確かめていないものには **（未確認）** を付けた。

---

## 0. 結論（先に）

1. **全面移行（案 C）は勧めない**。5 分の目標に効く部分がほとんどなく、作業は約 60〜100 PR 日、git を監査の記録とする今の公開の仕組み（PUB-*）を作り直すことになる。
2. **新しい分野（cold）の律速は、実行場所ではなく上流**: 実測（run 47628731415、Semantic Segmentation）で依頼から公開まで約 650 s のうち、生成 step が 450 s。その中で arXiv HTML の 15 s 間隔（17 件で 255 s 以上）と S2 の 429（101 要求中 65 件、1 回は 12 回の再試行で約 136 s 止まった）が大半を占める。どちらも Cloudflare に移しても変わらない（arXiv の間隔は robots.txt の Crawl-delay、S2 の上限は鍵ごと）。
3. Cloudflare に移して減らせるのは GitHub Actions の固定費（生成の前後のジョブ・checkout・setup・promote・配備、約 170〜200 s）のうち **約 110〜150 s まで**。
4. したがって cold で 5 分を切るには、**どの案でも G1（初回の arXiv 取得枠、#605）と S2 の 429 の解消が先に要る**。両方そろえば A で約 5.5 分、B で約 4 分弱の見込み。
5. **勧める順番**: まず A（保留中の PR #646・#647・#648 のマージ、G1・#604 の判断、S2 への上限引き上げの相談）。並行して **0.5〜1 PR 日の S2 送信元の実験（§6）** だけを行う。B の作り込みは、G1・S2 の結果と「公開」の定義（§8 D-55-4）が決まってから。
6. B を作るなら、Workers や Workflows に生成コードを移植するのではなく **Cloudflare Containers（2026-04 GA、Workers Paid）で今の CLI をそのまま動かす** 形が最小で安全（埋め込みの数値も今と同じ q8 の ONNX）。
7. 図のうち **R2 の論文 PDF と Workers AI の LLM は今の規則とぶつかる**（§7）。Vectorize と Astro は今の要件では不要。

---

## 1. いまの構成と、図の構成

### 1.1 いま（2026-12-06）

```
 ブラウザ（Next.js 静的 export、Cloudflare Pages: paperpilot.pages.dev）
   │  テーマ依頼 POST /api/themes          ▲ 静的 JSON（themes-manifest.json・
   ▼                                       │ lineage-quality-v1.json・themes/<slug>/lineage.json）
 Worker paperpilot-themes（Hono、Workers Free）                │
   入力検証・manifest 確認・上限（SQLite DO）・inflight 重複排除 │
   │ workflow_dispatch（PAT）   ▲ run の状態を polling（進み具合）│
   ▼                            │                               │
 GitHub Actions: theme-on-demand.yml                            │
   generate（contents: read）── 生成 CLI（Node 22 + tsx）       │
   │   OpenAlex / S2（鍵、1.25 s 間隔）/ arXiv HTML（15 s 間隔）│
   │   埋め込み: Xenova/bge-small-en-v1.5 q8（transformers.js）│
   │   fetch cache・埋め込み: actions/cache                     │
   ▼ 候補（artifact）                                           │
   promote（contents: write）── data-only 表の検査 → git push（develop）
   ▼ attested の木                                             │
   release / fast-publish ── 公開前の検査 → wrangler pages deploy ┘
   release / full-validation（公開後、全検査）→ record（known-good）
```

- 「公開」の意味: 検査を通った git の commit から作った Pages の配備（PUB-40〜47）。git が監査の記録（差分・作者・CHANGELOG）で、ロールバックは known-good の SHA へ（PUB-47）。
- テーマのページはクライアント側で JSON を読む（`apps/web/lib/data-themes.ts`: manifest → 品質表 → `lineage.json`）。新しいテーマで変わるのはデータファイルだけで、HTML は変わらない（data-only 経路、PUB-70）。

### 1.2 図の構成（オーナーが添付）

```
 Astro + React Islands（論文閲覧・テーマ検索・引用グラフ）
   │ HTTP / JSON
 Hono / Cloudflare Workers（API・入力検証・ジョブ受付）
   │ ジョブ登録                 │ 読み書き
 Cloudflare Queues（非同期・リトライ）   Cloudflare D1（論文・テーマ・引用関係・ジョブ状態）
   │                                       │ 意味検索（必要に応じて）
 Consumer Workers（収集・分類・引用解析）  Vectorize（埋め込みベクトル検索）
   │ AI 推論                               │ ファイル保存（必要に応じて）
 Workers AI（Embedding・LLM）              R2（論文 PDF・取得データのキャッシュ）
 外部: OpenAlex / Semantic Scholar / arXiv
```

すでに同じもの: Hono の Worker（`apps/api`、入力検証・受付・上限・進み具合）。違うもの: 生成の実行場所、データの置き場（git → D1/R2）、フロント（Next → Astro）、埋め込み（手元の ONNX → Workers AI）。

---

## 2. 時間の実測（何が 5 分を超えさせているか）

### 2.1 新しい分野（cold）: run 47628731415（Semantic Segmentation、2026-12-06）

| 区間（run 作成 08:36:07Z からの秒） | 秒 | 中身 |
|---|---|---|
| run 作成 → 生成 step の開始 | 25 | ジョブの待ち 3・checkout 6・setup-pnpm 8・cache の復元 6 ほか |
| **生成 step** | **450** | 下の表 |
| 付属ファイル（新着・コード） | 27 | D3（PR #648、未マージ）で公開の後に回せる |
| 候補の upload・cache の保存・ジョブ間 | 11 | |
| promote | 92 | checkout・setup 約 20、web build 約 35、データのテスト 約 28、監査・push |
| fast-publish（配備の完了まで） | 約 40 | 公開前の検査・`wrangler pages deploy` |
| **依頼 → 読者に見える** | **約 650（約 11 分）** | full-validation（190 s）は公開の後 |

生成 step 450 s の中（ログの時刻）:

| 要素 | 実測 | Cloudflare で変わるか |
|---|---|---|
| arXiv HTML の取得 17 件（＋先読み 4） | 15 s 間隔の直列。17 × 15 ≈ **255 s が下限** | **変わらない**（`arxiv.org/html` の robots.txt Crawl-delay。arXiv の規約は全マシン合算） |
| S2 の引用文の取得 | `requests=101 429=65`（64 %）、`gap_before_429_ms median=2096`。1 件は 12 回の再試行の後に諦め、その間 **約 136 s** 何も進まなかった（08:37:48 → 08:40:04） | **鍵ごとの上限なら変わらない**。送信元 IP で変わるかは未確認 → §6 の実験 |
| OpenAlex | `calls=84 429=0`、cross-node は先読みで数秒 | 変わらない（すでに速い） |
| 分類・仕上げ | 約 7 s | 変わらない |

- 同じ時間帯に S2 を使う別の run は無かった（`gh run list` で確認: tests・e2e・lighthouse・prod-e2e だけ）。**1 本の列で 1.25〜2 s 間隔でも 64 % が 429** なので、こちらの送り方が速すぎるのではなく、S2 側の絞り（混雑時の制限、エンドポイントの種類ごとの枠など）と読める（推定）。
- 全検査を公開前に流した run 47647630539 は 16.7 分（依頼から full-validation 後の公開まで）。

### 2.2 再依頼（warm）

design 54 §3.8: 基準 300 s（run 47544092117）。保留中の PR（#646 S2 abstract の先読み、#647、#648 D3）で **約 210〜245 s** の見込み。warm は Cloudflare に移らなくても 5 分を切る見込み。

### 2.3 Cloudflare で減らせる時間の上限

GitHub 側の固定費（生成の前 25・付属ファイル 27・保存とジョブ間 11・promote 92・配備 約 40）≈ 195 s。D3 を入れると約 170 s。Cloudflare に移しても検査そのもの（スキーマ・publish guard・監査・照合）は残る（§4.2）ので、残るのは約 40〜70 s（コンテナの起動 **（未確認）**・検査 20〜30 s・R2 への書き込みと配信の切り替え）。**減るのは約 110〜150 s**。

---

## 3. Cloudflare の制約（2026-12-06 の公式ドキュメント）

| 製品 | Workers Free | Workers Paid（月 $5〜） | PaperPilot から見た意味 |
|---|---|---|---|
| Workers | CPU 10 ms/呼び出し、subrequest 50、メモリ 128 MB | CPU 既定 30 s・最大 5 分、subrequest 10,000（最大 1,000 万）、メモリ 128 MB | 生成（数百要求、候補の pool、キャッシュ）は Free では不可能。Paid でも 128 MB と、onnxruntime-node（ネイティブ）が動かない点が壁 |
| Workflows（2025-04-07 GA） | **1 step の CPU 10 ms**、subrequest 50、1 step の結果 1 MiB、状態 100 MB、step 1,024 | 1 step の CPU 30 s〜5 分、wall time 無制限、step 10,000〜25,000、状態 1 GB、`step.sleep` 最大 1 年、再試行 step ごと | 15 s 間隔の待ちは `step.sleep` で表せ、耐久性もよい。ただし BFS を step に分け、状態を 1 MiB 以下に直列化する書き直しが要る。Free は実用外 |
| Queues | 消費者の wall time 15 分、メッセージ 128 KB | 同じ（CPU は最大 5 分） | expand の生成（最大 40〜60 分）は 1 回の消費者に入らない。受付と分配にしか使えない |
| Containers（2026-04-13 GA） | 使えない | 最大 4 vCPU・12 GiB・ディスク 20 GB。月 25 GiB-時・375 vCPU-分を含む | **今の Node の CLI をそのまま動かせる**（fs・onnxruntime-node・transformers.js）。起動時間は **（未確認）** |
| D1 | 1 DB 500 MB、合計 5 GB、1 呼び出し 50 クエリ | 1 DB 10 GB、1 呼び出し 1,000 クエリ、Time Travel 30 日、1 行 2 MB | データ量（`data/published` 119 MB）は入る。ただし git の監査記録の代わりにはならない（§4.3） |
| R2 | 10 GB-月 無料、egress 無料。**有効化にカード登録、超過は課金（上限で止まらない）**（design 50） | 同じ | 生成キャッシュ（`data/state` 54 MB）や候補の置き場には十分 |
| Workers AI | 1 日 1 万 Neurons | 超過 $0.011 / 1,000 Neurons。`@cf/baai/bge-small-en-v1.5` は $0.0202 / 100 万トークン | 費用は無視できる。問題は数値の同一性（§4.1） |
| Vectorize | 保存 500 万次元 | 1,000 万次元まで込み | カタログ 28,300 本 × 384 = 約 1,090 万次元。今は意味検索の機能が無い |
| Pages / Static Assets | 20,000 ファイル、1 ファイル 25 MiB | 同じ | 今の配信で足りている |

---

## 4. 移すときの技術的な論点

### 4.1 埋め込み（話題判定の z 値）

- 今: `apps/pipeline/src/lineage/theme/topicEmbedding.ts`。`Xenova/bge-small-en-v1.5`、**q8（量子化）**、revision を固定、`@huggingface/transformers` 3.8.1（optionalDependency、onnxruntime-node）、`pooling: "mean", normalize: true`、小数 4 桁に丸めてキャッシュ。キーは model＋revision＋sha256(text)。話題判定は pool の z 値（`(term ∧ z ≥ 0) ∨ z ≥ 1.0`）。
- Workers AI の `@cf/baai/bge-small-en-v1.5`: 同じ元のモデル・384 次元・`pooling` の既定は `mean`（`cls` も選べ、互換ではないと明記）。**精度（fp16/fp32 か量子化か）と正規化の有無は文書に無い（未確認）**。
- したがって **ベクトルはバイト一致しない**。z 値はずれ、境目の候補の採否が変わりうる。作り直すと監査済みテーマの出力が変わる可能性があり、「監査済みテーマは不変」の規則に触れる。採るなら doc 42 のラベル付き集合での再評価、公開中の全テーマの再生、オーナーの判断が要る。
- Containers なら今の q8 ONNX をそのまま動かせ、この論点は消える（CPU の違いは 4 桁の丸めとキャッシュで今も吸収している）。

### 4.2 生成コードの規模と Node 依存

| 対象 | 規模 | Workers（V8 isolate）への移植で問題になる点 |
|---|---|---|
| `apps/pipeline/src/lineage/**` | 96 ファイル・38,960 行（theme 54 ファイル・21,966 行、classify 4,662、quality 3,539、conference 3,063） | `node:fs` を使うファイルが 42。Workers の `node:fs` は**リクエストごとに消える** `/tmp` のメモリ上の仮想 FS で、キャッシュの永続には R2/D1 への置き換えが要る |
| 生成キャッシュ | `data/state/lineage-cache` 474 ファイル・54 MB（`arxiv_html_contexts.json` 469 KB、引用リスト 1 ファイル最大 250 KB）＋ Actions cache の fetch cache・埋め込み（依頼文では約 9 万文） | 128 MB の isolate には全部を載せられない。キーごとに読む形への書き換え |
| 埋め込み | onnxruntime-node（ネイティブ）、モデル約 34 MB | Workers では動かない。onnxruntime-web（WASM）は Worker の大きさ・メモリの面で **（未確認）**。Workers AI は §4.1 |
| `apps/pipeline/src` 全体 | 253 ファイル・68,743 行、テスト 566 ファイル | 検査（publish guard・監査・契約）も Node の CLI |
| 実行時間 | 生成 step 90〜450 s（expand は最大 40〜60 分） | Workers/Queues は 1 呼び出しの CPU 5 分・消費者 15 分。Workflows なら step に分ければ可 |

→ **Workers/Workflows への移植は書き直し（推定 15〜25 PR 日）**。Containers なら Dockerfile と入出力（R2 から cache を復元・保存、候補を R2 へ）だけで済む（推定 3〜5 PR 日）。

### 4.3 データの置き場と「公開」の意味

- 今の安全の仕組みは git を前提にしている: data-only の判定（known-good から git diff、PUB-70）、attested の木（PUB-39/40）、publish guard（公開済みファイルとの比較）、監査 fixture の sha256、ロールバック（known-good の SHA、PUB-47）、CHANGELOG と issue の記録。
- **D1 を正本にすると、これらをすべて D1 の上で作り直す**ことになり、git の履歴（だれが何をいつ公開したか）が監査記録でなくなる。D1 の Time Travel（Paid で 30 日）は履歴の代わりにならない。
- 勧める形: **git を正本のまま**にし、Cloudflare 側（R2）は「検査を通った候補を、git に bot が commit するのと同じ内容で、先に配る」ための置き場に限る（§5 案 B）。読者に見えるのが Pages の配備ではなく R2 の物になる点は「公開」の意味の変更で、オーナーの判断（D-55-4）。

### 4.4 送信の間隔（全 run 合算）

- Worker の重複排除はテーマ（slug）ごとで、別のテーマの依頼は同時に走れる（1 時間 10 件まで）。`theme-on-demand.yml` に concurrency group は無く、arXiv・S2 の pacer は run ごと。**別々の run が同時に走ると、arXiv の「全マシン合算で間隔を守る」と S2 の鍵 1 RPS を合算で超えうる**（今は依頼が少なく実害は見ていない）。
- Durable Object を 1 つ置いて全 run の pacer にする（「次に送ってよい時刻」を配る）のは、Cloudflare が得意な部分で、A のままでも使える（Actions の生成が Worker に許可を取りに行く）。別 issue にする候補。

---

## 5. 3 案の比較

前提: 時間は「依頼 → 読者に見える」。cold は Semantic Segmentation 型（arXiv 17 件）、warm は Prompt Tuning 型。G1 は初回の arXiv 取得枠を小さくする案（#605、要判断、−135 s 程度）。「S2 改善」は S2 の 429 の待ちがほぼ消えた場合（上限引き上げなど、−150 s 程度）。数値は見積もりで、±60 s 程度は揺れる。

| | A: 今のまま＋調整 | B: ハイブリッド（生成を Cloudflare Containers、検査は同じ、git は監査記録） | C: 図のとおり全面移行 |
|---|---|---|---|
| 中身 | 保留中の #646・#647・#648 をマージ。G1・#604 を判断。S2 に上限引き上げを相談。全 run 合算の pacer（任意） | Worker（既存）→ Workflow（オーケストレーション）→ Container で今の生成 CLI をそのまま → 候補を R2 → 同じ検査（data-only 表のうちデータの検査）を Container で → R2 から配信＋ bot が git に commit（監査記録）。Pages の通常の配備は後追い | Astro へ書き直し、D1 を正本、Workers/Queues で生成を書き直し、Workers AI で埋め込み、Vectorize・R2 |
| 作業量 | **2〜4 PR 日**（G1 の実装は #605 に設計あり） | 段階 1（§6 の実験）0.5〜1、段階 2（収集だけ Container で、公開しない）3〜5、段階 3（検査・R2 配信・bot commit・新しい PUB 契約とテスト）8〜12。**計 12〜18 PR 日** | **60〜100 PR 日**（web 151 ファイル・約 29,800 行＋テスト 169 ファイル、生成 39,000 行の移植、D1 のスキーマと移行、全 PUB 契約の作り直し） |
| リスク | 低（既存の検査・経路のまま） | 中: 配信の正本が 2 つ（R2 と Pages）になる期間の整合、資格情報の分け方（Container に GitHub の書き込み権限を持たせない設計が要る）、Paid とカード登録 | 高: 同等の検査をすべて作り直す間の品質低下、監査済みテーマの出力の変化（埋め込み）、E2E・Lighthouse・a11y の作り直し |
| cold（今 約 650 s） | 約 580 s（D3・#644）→ G1 で約 445 s → S2 改善も入れて **約 300〜340 s** | G1・S2 なしで約 510 s。G1＋S2 改善で **約 220〜260 s** | B と同じ（律速は上流）。＋移行中は止まる |
| warm（今 約 300 s） | **約 210〜245 s** | 約 130〜170 s | B と同じ |
| 品質検査の同等性 | 同じ（変更なし） | 同じ検査のコードを同じ木で流す設計にできる。ただし「公開前に web build と bundle 検証」は R2 配信の経路では意味が変わる → 新しい PUB 行が要る | 作り直し。埋め込みが Workers AI なら数値が変わる（§4.1） |
| 月額 | **$0**（public repo の Actions は無料、Workers Free） | **約 $5〜6**（Workers Paid の最低額。Container は 1 日 40 件の上限まで使っても約 $16 以下。R2 は 10 GB まで無料、カード登録が要る） | 約 $5〜10（Workers AI の埋め込み・D1・Vectorize は少量なら込み **（D1 の Paid 込み枠は未確認）**） |
| ロールバック | 今のまま（`pages-rollback.yml`、known-good） | R2 の配信を止めれば Pages（git）の版に戻る。git が正本なので known-good も今のまま | D1 Time Travel（30 日）と新しい仕組み。git の known-good は使えない |
| 保守 | 今の仕組み（ワークフロー 19、PUB 行約 100）のまま | 仕組みが 1 系統増える（Workflow・Container・R2・新しい PUB 行）。1 人保守には重い | 長期的には 1 社にまとまるが、移行期間は 2 系統。Astro の書き直しは製品上の利点が無い |
| S2 の 429 | 変わらない（上限引き上げの相談しだい） | §6 の実験で送信元の差が出たときだけ効く | B と同じ |

---

## 6. S2 の 429 が送信元で変わるかを確かめる実験（手順のみ、実施していない）

**目的**: 同じ鍵・同じ間隔・同じ要求で、GitHub の runner と Cloudflare の Worker から送ったときに 429 の割合が違うか。違わなければ、S2 の問題は送信元ではなく S2 側の絞りで、Cloudflare 移行の理由にならない。

**守ること**: S2 規約 §5.1（上限を超えない・回避しない）。鍵は 1 つ、両方を**同時に走らせない**（同時なら合算 1.6 RPS で約束違反、かつ結果も混ざる）。この実験は診断で、もし Cloudflare の方がよくても「両方から送って量を倍にする」ことには使わない（回避にあたる）。

| 項目 | 内容 |
|---|---|
| 要求 | 公開中のテーマ（例: Semantic Segmentation）のノードから S2 の paperId を 96 件固定。`GET https://api.semanticscholar.org/graph/v1/paper/{id}/references?fields=contexts,intents,isInfluential,externalIds,title,year&limit=100`（429 が最も多い種類）。ヘッダは生成と同じ `x-api-key` と User-Agent |
| 間隔 | 1.25 s に 1 回（0.8 RPS）。**再試行しない**（429 でも次へ進む。再試行で率が変わるのを避ける）。1 ブロック 2 分 = 96 要求 |
| 腕 G（GitHub） | scratch ブランチの使い捨て workflow（`workflow_dispatch`、`permissions: {}`、`PAPERPILOT_S2_API_KEY` を env に）。Node の 30 行ほどのスクリプト。本番のワークフローは触らない |
| 腕 C（Cloudflare） | 本番と別の使い捨て Worker `paperpilot-s2-probe`。SQLite Durable Object の alarm を 1.25 s ごとに張り直し、1 回の alarm で 1 要求だけ送る（Free の subrequest 50・CPU 10 ms に収まる。本文は読まずに cancel し、status・`retry-after`・`x-ratelimit-*`・`cf-ray`・所要時間を DO の SQLite に記録）。鍵は `wrangler secret put`（オーナーが入力）。終わったら Worker と secret を削除 |
| 順番 | G → C → G → C → G → C（各 2 分、間に 3 分空ける。同じ日・同じ時間帯に約 30 分）。計 576 要求 |
| 記録 | ブロックごとの 429 率・初回の 429 までの要求数・応答時間の中央値。比較は対にしたブロックの差 |
| 判断の目安 | 3 対すべてで C の 429 率が G より 20 ポイント以上低い → B の段階 2 に進む価値あり。差が無い・揺れの中 → S2 は送信元の問題ではない。上限引き上げの相談か、要求の数を減らす方向（#644 のようなまとめ取り） |
| 費用・承認 | Free の範囲（Worker 1 つ・DO・alarm）。要るのは使い捨て Worker の deploy と secret の登録（オーナーの承認） |

**実装（2026-12-13、Issue #724）**: 手順の道具（使い捨て Worker `apps/s2-probe`・腕 G の workflow・順番を回すスクリプト）を実装した。実施はオーナーの承認と secret の登録の後（`apps/s2-probe/README.md`）。design 56 §4.1 段階 0 と同じ実験で、arXiv HTML（6 件）と OpenAlex（36 件）の到達性も同じ Worker から調べる。

補足: Workers の送信元 IP は多くの利用者と共有される。鍵なしの 429 は Worker の proxy では減らないと以前の検討で判断した（共有 IP のため。実測ではない）。鍵ありで違いが出るかは未確認で、この実験の対象。

---

## 7. 図のうち、今の規則とぶつかるもの・要らないもの

| 図の要素 | 判定 | 理由 |
|---|---|---|
| R2「論文 PDF」 | **ぶつかる（採らない）** | design 51 B8・arXiv の利用規約: PDF やソースを保存・配信しない。CVF などの本文は権利留保。PaperPilot は PDF を使わない（arXiv HTML の引用文の 1 文だけ） |
| Workers AI「LLM」 | **ぶつかる（オーナーの判断なしに採らない）** | 系譜の生成に LLM を使わない（rules＋API＋埋め込み、D-R2-40 など）。今の生成は `context-llm asked=0` |
| R2「取得データのキャッシュ」 | 条件つきで可 | S2 の生応答のキャッシュは ODC-BY で可（design 51 B9）。ただし **S2 abstract fallback の答えは保存しない**（#560、NOTICE.md）、`classifications.json` は保存しない（規則の版に依存）、arXiv の HTML の原文は置かず引用文だけ。今の Actions cache と同じ除外表を R2 でも守る。非公開のバケットなので、公開リポジトリより露出は小さい |
| Workers AI「Embedding」 | 条件つき | 数値が今と一致しない（§4.1）。監査済みテーマの不変を示せない限り採らない。Container の ONNX なら不要 |
| D1（正本） | 採らない | git の監査記録と PUB-* が前提（§4.3）。依頼の状態は既存の SQLite DO で足りる（design 50 §4） |
| Vectorize | 今は不要 | 意味検索の機能が無い。Free にはカタログが入らない（design 50 §4） |
| Queues | 今は不要 | 依頼は 1 日最大 40 件。消費者の 15 分では expand が入らない。耐久の再試行は Workflows の方が合う。自動の再試行は S2・arXiv の間隔と publish guard を守る形でしか使えない |
| Astro + React Islands | 今は不要 | 製品上の要望が無い。Next の静的 export で表示は足りており、書き直しは E2E・Lighthouse・a11y の検査をすべて作り直すことになる。Astro は 2026-01 に Cloudflare が買収したが MIT のまま他の配備先も支える方針で、Next から移る理由にはならない |
| Hono / Workers | すでに採用済み | `apps/api` |

---

## 8. オーナーが決めること

| ID | 決めること | 推奨 |
|---|---|---|
| D-55-1 | 全面移行（案 C）を進めるか | ★ 進めない（今の要件では利点が小さく、規則とぶつかる部分がある） |
| D-55-2 | S2 の送信元の実験（§6）をするか（使い捨て Worker の deploy と S2 鍵の secret 登録） | ★ する（0.5〜1 PR 日、Free の範囲） |
| D-55-3 | cold 5 分のために G1（#605、初回の arXiv 取得枠を小さく）と #604（S2 abstract の答えの保持）を採るか | ★ G1 を先に判断（どの案でも cold の律速） |
| D-55-4 | B を作る場合、読者に見える「公開」を「検査を通った候補を R2 から配る（同じ内容を bot が git に commit、Pages は後追い）」に広げてよいか | 実験と G1 の結果を見てから。それまでは保留 |
| D-55-5 | Workers Paid（月 $5）と R2 のカード登録 | B の段階 2 に進むときだけ |
| D-55-6 | S2 に上限の引き上げ・429 の理由を相談するか（オーナーの連絡先で） | ★ する（費用 0、cold に最も効く可能性） |
| D-55-7 | 全 run 合算の pacer（Durable Object）を作るか（§4.4） | ★ 別 issue にして、A のままでも採る |

迷ったら全部★で。

---

## 9. 段階の計画（小さい順）

1. **A（今すぐ、費用 0）**: #646・#647・#648 をマージし、次の新しい分野の依頼で cold を測る。D-55-3・D-55-6 を決める。
2. **B-1（0.5〜1 PR 日、D-55-2）**: §6 の実験。結果を本書に追記。差が無ければ B はここで止め、S2 は相談と要求の削減で扱う。
3. **B-2（3〜5 PR 日、D-55-5）**: 生成の収集段だけを Cloudflare Workflow ＋ Container で動かす実験。今の CLI をそのまま、fetch cache と埋め込みは R2 から復元・保存、結果は非公開の R2 に置くだけで**公開しない**。同じテーマを Actions と同じ時刻帯に流し、`lineage.json` のバイト一致（キャッシュ条件をそろえて）、時間、S2 の 429 を比べる。
4. **B-3（8〜12 PR 日、D-55-4）**: 段階 2 で cold が 2 分以上縮むときだけ。候補 → 同じ data-only の検査（Container）→ R2 から配信＋ bot の git commit → 通常の Pages の release が後追いで同じバイトを配る。新しい PUB 行（R2 配信の前の検査、R2 と git のバイト一致、Pages が追いついたら R2 の上書きを消す、ロールバック）と契約テストを先に書く。
5. **C**: 意味検索・ログイン・SSR などの製品上の要望が出たときに改めて検討する。

---

## 10. 出典（取得 2026-12-06）

| 内容 | URL | ページの更新日 |
|---|---|---|
| Workers の上限（CPU・メモリ・subrequest・大きさ） | https://developers.cloudflare.com/workers/platform/limits/ | 2026-11-25 |
| Workers の料金（Paid $5、CPU・要求） | https://developers.cloudflare.com/workers/platform/pricing/ | 2026-12-03 |
| Workflows の上限（step の CPU・wall time・状態・step 数・Free の 10 ms） | https://developers.cloudflare.com/workflows/reference/limits/ | 2026-11-10 |
| Workflows の料金（2026-08-10 から step・storage 課金） | https://developers.cloudflare.com/workflows/reference/pricing/ | 2026-11-04 |
| Workflows の GA（2025-04-07） | https://developers.cloudflare.com/changelog/post/2025-04-07-workflows-ga | — |
| Queues の上限（消費者 15 分、128 KB） | https://developers.cloudflare.com/queues/platform/limits/ | 2026-10-30 |
| D1 の上限（10 GB / 500 MB、Time Travel） | https://developers.cloudflare.com/d1/platform/limits/ | 2026-11-30 |
| R2 の料金 | https://developers.cloudflare.com/r2/pricing/ | — |
| Workers AI の料金 | https://developers.cloudflare.com/workers-ai/platform/pricing/ | 2026-11-18 |
| Workers AI `@cf/baai/bge-small-en-v1.5`（384 次元、pooling mean/cls） | https://developers.cloudflare.com/workers-ai/models/bge-small-en-v1.5/ | — |
| Vectorize の料金 | https://developers.cloudflare.com/vectorize/platform/pricing/ | 2026-10-30 |
| Containers の上限・料金 | https://developers.cloudflare.com/containers/platform/limits/ 、https://developers.cloudflare.com/containers/platform/pricing/ | — |
| Containers の GA（2026-04-13） | https://developers.cloudflare.com/changelog/post/2026-04-13-containers-sandbox-ga/ | — |
| Workers の `node:fs`（/tmp はリクエストごと） | https://developers.cloudflare.com/workers/runtime-apis/nodejs/fs/ | — |
| Astro on Workers（静的なら adapter 不要） | https://developers.cloudflare.com/workers/framework-guides/web-apps/astro/ | 2026-11-05 |
| Astro の Cloudflare 参加（2026-01-16） | https://blog.cloudflare.com/astro-joins-cloudflare/ | — |
| S2 の鍵の上限（introductory 1 RPS） | https://www.semanticscholar.org/product/api | — |
| 今の構成・規約・安全の約束 | design 50・51・54、`docs/migration/safety-contracts.md`、`NOTICE.md` | — |
| 実測 | run 47628731415（cold、generate のログ）、47647630539（全検査）、47544092117（warm、design 54 §3.8） | — |

---

## 11. 確かめていないこと・残る問い

- S2 の 429 が送信元 IP で変わるか（§6 の実験で確かめる）。S2 の 429 の本当の理由（混雑時の絞り、エンドポイントの種類ごとの枠）。
- Workers AI の bge-small の数値精度と正規化。今の q8 ONNX とのコサインの差の大きさ（測っていない）。
- Containers の起動時間（イメージ約 1 GB の Node＋onnxruntime の場合）と、0.5〜1 vCPU での生成の CPU 時間。B の見積もりの 40〜70 s はこれに依存する。
- onnxruntime-web（WASM）が Worker の 128 MB・64 MiB の中で動くか。
- D1 の Paid の込み枠（読み書きの行数）は今回のページで確認していない。
- Workflows の step・storage 課金（2026-08-10 から）が本件の量で込み枠に収まるか（1 件あたりの step 数を作っていないので未計算。収まる見込み）。
- 全 run 合算の pacer が無いことによる実害（同時の依頼の記録を集計していない）。
- 依頼文の「約 9 万文のキャッシュ」「最後の run の backoff 285 s」はオーナー側の数値をそのまま使った（このリポジトリの記録では確かめていない）。
