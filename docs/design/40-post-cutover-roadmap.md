# 40. 切替後の設計とロードマップ

- 作成: 2026-10-10（切替の翌日）
- 前提: 39 番（移行の設計、2026-10-10 に削除）の移行（P0〜P5）は 2026-10-09 に完了。手順と記録は [`p5-runbook.md`](../migration/p5-runbook.md)
- この文書の役割: 切替後に何を、どの順で、どの条件で進めるかを決める。39 は移行の設計として残し、以後の計画はここで管理する

## 1. 現状（2026-12-26、develop の公開データから集計）

### 1.1 構成

```text
ブラウザ ──読み取り──> Cloudflare Pages「paperpilot」（https://paperpilot.pages.dev、静的サイト）
   │
   └─POST /api/themes─> Worker「paperpilot-themes」（Hono + KV + Durable Object の上限カウンタ）
                           ├─ 新しいテーマ（2026-12-31 23:34 から）─> Cloudflare の Workflow + Container（生成 → 検査）
                           │                                             └─ data/ を develop に commit ─> GitHub の pages.yml が Pages に公開
                           └─ Cloudflare で作れないとき・拡張版 ─> GitHub Actions（生成 → promote → release）
                                                       └─ data/ を develop に commit ─> Pages に公開
旧 https://taichiiiiiiii.github.io/automatic-paper-search/ ── 転送 ──> 新サイトの同じパス
```

- コード: pnpm workspace（`apps/web`・`apps/api`・`apps/pipeline`・`packages/core`）。Python は無し（tracked な `*.py` は 0 件。`.codex/` は 2026-10-11 に削除。2026-12-26 確認）
- データ: `data/{published,state,inputs,config}`（git 管理の 1,070 ファイル、約 330 MB。2026-12-26 確認）
- 公開: Node 版の 3 段 + 記録（validate → build → publish → record。#602 で 6 段から整理し、publish は admit・deploy・smoke を 1 ジョブに）。テーマのデータだけの変更は `fast-publish` 1 ジョブで出す（#603）。戻しは git（develop で revert か取り下げの PR、いつもの `pages.yml`）。`pages-rollback.yml` は本番で未確認の予備（D-57-46）

### 1.2 数字

| 項目 | 値 |
|---|---|
| 学会カタログ | 14 学会、43,555 本。データの日付は 2026-06-28〜2027-01-01（`conferences.json`、2027-01-01 確認） |
| テーマ | 22、合計 1,187 論文（公開 manifest `themes-manifest.json` の `paper_count` の合計。2026-10-29 時点は 10・444 論文）（2027-01-02 確認） |
| 系譜の品質状態（`lineage-quality-v1.json`、`as_of` 2027-01-01T14:53:58Z） | 会議 14（`ready` 10・`unavailable` 4。公開 tier は `blocked` 8 = 監査 `failed` 4 + `unavailable` 4、`unaudited` 6）、テーマ 22（すべて `ready`、監査済み 4・未監査 18）。未監査も「未監査（自動生成）」と明示して表示する D1 の混合方針（2027-01-01 確認） |
| 定期実行 | GitHub の `schedule` は `lighthouse`（週 1）・`prod-e2e`（週 1）の 2 本だけ（workflow 27 本。2026-12-28 確認）。Worker `paperpilot-themes` の cron（1 日 1 回、09:30 JST）が `regen-retry`（毎日）、月曜に `conference-watch`・`theme-feeds`、問題の集合が変わったときに `alert` を dispatch する（#711）。`collect-weekly`・`collect-daily-watch` の cron は 2026-06-04 に止めたまま（#245）で、dispatch のみ |
| 秘密 | Worker: `GH_DISPATCH_PAT`（2026-12-26 に作り直し、2027-03-26 失効。runbook「運用: 秘密と期限」）。GitHub（2026-12-26 確認、`gh secret list` で名前だけ）: リポジトリに `PAPERPILOT_GROQ_API_KEY`・`PAPERPILOT_S2_API_KEY`・`PAPERPILOT_OPENALEX_API_KEY`・`PAPERPILOT_PACER_TOKEN`・`PAPERPILOT_PIPELINE_TOKEN`・`PAPERPILOT_INGEST_TOKEN`、environment `cloudflare-pages-deploy` に Cloudflare の 2 つ、environment `cloudflare-pipeline-deploy` に `CLOUDFLARE_PIPELINE_DEPLOY_TOKEN`。Gemini・Claude・Slack の鍵は未登録のまま（コードは任意扱い） |

### 1.3 いま利用者から見えるもの / 見えないもの

- 見える（公開データと web の選別規則上）: 横断検索、学会別の一覧と論文詳細、仕組みのページ、テーマ系譜 22 件（品質表ですべて `ready`。監査済み 4・未監査 18 のバッジ付き）、テーマ依頼フォーム
- 会議系譜は品質表に `ready` の行があるが、トップの棚は種類ごとの対応条件でさらに絞る。2026-10-29 の時点で production の実表示までは確認していない

**残る中心課題は、未監査の 18 テーマ（2027-01-02。2026-10-29 時点は 6）を人手監査するか、監査対象として採用しない判断を記録すること（R2-3、§5 の 2）。家系図（テーマ系譜）の本番表示は design 41 の本番レビュー 1・2 周目（#463、R2-62・63）で確認済み。**

## 2. 設計方針

### 2.1 引き続き守るもの（38 番までの決定のうち、今も有効なもの）

1. ユーザー向けは 1 サイト。論文を中心にし、学会・テーマ・検索・系譜は入口またはビューとして扱う
2. 静的サイト（読み取り）と Worker（変更操作だけ）の分離。ブラウザは外部 API や Actions を直接呼ばない
3. 生成と公開の分離。生成物は検証・監査・テストを通ってから公開する（promote が公開先の tree 自身のテストを流す）
4. 系譜は fail-closed。自動検査を通った監査済み・未監査の成果物を、区分が分かる形で表示する。検査失敗・空の系譜は出さない（詳細は 41 D1）
5. リポジトリは分割しない。R2・D1 などへの早期移行もしない（§4 の条件を満たすまで）
6. workflow の dispatch・公開・秘密の変更・develop への merge は、ユーザーの承認を経て行う（定期実行の再開を含む）

### 2.2 切替で変わったもの

- 実行環境の正本は **Node 22 + pnpm**（Docker-first・`uv` は廃止）
- 品質ゲートは `tests.yml`（biome・typecheck・全 test）・`data-audit.yml`・`lighthouse.yml` と、リリース内の validate/smoke
- develop にブランチ保護は無い。必須チェックは強制されていない（R0 で設定する）

## 3. ロードマップ

> **第一目標（2026-10-24、ユーザー決定）**: サイトに分野を入力すると、その分野の家系図が出てくること（依頼の流れ）。以降の優先順位は、この流れが最後まで通るか（時間、必ず結果か理由が出る、論文と強い関係の質）にどれだけ効くかで決める。学会の系譜や画面の磨き込みは、その後に回す。
> 現在の弱点（2026-10-23 実測、設計 41 R2-43〜45）: 所要時間 15〜32 分、失敗した依頼は画面に理由が出ず再入力に 50 分待つ、強い関係が少ない（引用文が取れる組が約 14%）、論文の選びに応用事例が混ざる。

期間は目安。各段の「完了条件」を満たしてから次へ進む。☐ はユーザーの作業か承認。

### R0 安定化（観察期間、〜2026-10-16 頃）

切替で入れた仕組みを固め、戻しが要らないことを確かめる。

| # | 作業 | 完了条件 |
|---|---|---|
| R0-1 | 観察: 本番の 6 段リリースと Worker の状態を毎日確かめる（`pages`・`tests`・`/api/health`・Pages の deployment） | 1 週間、失敗なし（または原因が特定され直っている） |
| R0-2 | レビューで「低」とした残り 3 件を直す: `pagesApi` が一覧の 1 ページ目で探すのをやめる、`cloudflare-pages-production` environment に develop だけの branch policy、`S2_API_KEY` と `PAPERPILOT_S2_API_KEY` の名前の不一致 | 修正が develop に入り、契約テストが緑 |
| R0-3 | 負荷時の timeout（spawn する test の 5 秒上限）を見直し、全体実行で落ちないようにする | 手元の全体実行（`pnpm -r test`）が 3 回続けて緑 |
| R0-4 | GitHub Actions の Node 20 非推奨への対応（checkout・setup-node・upload/download-artifact・deploy-pages を Node 24 対応版に、SHA 固定のまま上げる） | 警告が出ない。全 workflow の契約テストが緑 |
| R0-5 | develop の保護: 必須チェック `tests / test`・`data-audit` を設定（Actions の bot による promote push は許可したまま） | ☐ 承認後に設定し、promote が通ることを確認 |
| R0-6 | ☐ Search Console に新しい sitemap を登録 | 登録済み |
| R0-7 | 観察が済んだら `feat/ts-migration`・`p5/consolidate` を削除 | 削除済み |

### R1 運用の自動化と鮮度（10 月下旬〜11 月）

学会カタログが 6 月で止まっている。鮮度の約束と実運用を一致させる。

| # | 作業 | 完了条件 |
|---|---|---|
| R1-1 | ☐ 鮮度の方針を決める（§5 判断 1）: 定期収集を戻すか、「スナップショット」と明示し続けるか | 決定 |
| R1-2 | 戻す場合: `collect-weekly` を dispatch で 1 回流して結果を確かめ、問題が無ければ cron を入れる。必要な鍵（S2・OpenAlex）を ☐ 登録 | 2 回続けて自動で緑、公開まで通る |
| R1-3 | 各学会・テーマの snapshot date を画面に出す（鮮度の表示）。済み（R4-1、`d1f6d6e` で develop に統合済み）: 学会カタログとテーマページに「データの日付」 | 全ページで日付が見える |
| R1-4 | Durable Object を `migrations` から `exports` 形式に移す（Worker を旧版へ戻せる期間が終わってから。39 の注意） | 移行後も `/api/health`・上限カウンタが動く |
| R1-5 | 期限の管理: PAT（`GH_DISPATCH_PAT`、2027-03-26 JST 失効）の更新手順を手順書に書き、失効 2 週間前に知らせる仕組みを置く。手順は runbook「運用: 秘密と期限」、通知は Worker の見張り（残り 14 日未満と 3 日未満） | 手順と通知がある |
| R1-6 | 見張りを Cloudflare Worker の Cron Trigger に移す（design 50 P1-1・P1-4）。異常は `alert.yml` → `watchdog` issue（メール）、PAT の失効 14 日前の通知（R1-5 の通知部分）、週 1 回の新しい回の検知（`conference-watch.yml`、design 52 §8）。実装・デプロイ済みで稼働中（通知先の例は #1004。design 50 §9、runbook「運用: Worker の見張り」） | デプロイ後、Hermes の見張りと 1〜2 週間並べて差が無い |

### R2 系譜を公開できる状態にする（11 月〜12 月、最優先の価値）

| # | 作業 | 完了条件 |
|---|---|---|
| R2-1 | 初期の失敗原因を監査項目ごとに洗い出す | 済み（2026-10-10 の途中経過。以後は新規テーマごとに品質表を確認） |
| R2-2 | 機械的に直せる失敗を修正し、生成・公開前ゲートを整える | 初期修正済み。R2-35〜52 の継続的な生成品質・回復性改善は [41](41-lineage-publication-and-reliability.md) を参照 |
| R2-3 | 人手監査のパイロットを行い、関係を根拠付きで fixture に記録する | 済み（監査済みテーマ 4 件）。未監査は 18 テーマ（2027-01-02。10-29 時点は 6）で、監査対象にするか要判断 |
| R2-4 | 系譜ページとテーマ投稿フォームが本番で表示・動作することを確認 | 済み。本番レビュー 1・2 周目（#463、[41](41-lineage-publication-and-reliability.md) の R2-62・63）で家系図の表示を確認。投稿フォームは本番の Worker が 2027-01-02 17:16 JST から計画的に停止中（`GET /api/health` の `accepting: false`、KV `planned_pause` の印つき。#1204、オーナーの決定） |
| R2-5 | 監査の手間を減らす: 機械分類の較正（`automated-calibrated-v1` の実測）を検討 | 方針の決定 |

#### R2 の初期調査（2026-10-10、当時の状態）

- **R2-1 の結果**: 28 行すべてが `golden_fixture`（人手監査の記録が 0 件）で止まっている。そのうえで、27 行は成果物が古い形式（`lineage-artifact-v1` でない、edge に `relation`・provenance が無い、focus に `seed_paper_id` が無い）。deep 14 本は manifest も古い形式。学会 8 つは系譜が空。形式の上で最も近いのは `graph-neural-network`（v1 で、孤立ノード 6 件だけ）だった
- **R2-2（済）**: テーマ生成で、どの edge にもつながらない focus 以外のノードを捨てるようにした。`graph-neural-network` の成果物も同じ処理で 26→20 ノードにした。人手監査の記録は `min(20, ノード数)` 件の異なるノードを必ず含むようにした（空のラベルで通ってしまう抜け穴を塞いだ）。いま `graph-neural-network` で通っていないのは `golden_fixture` だけ
- **ただし中身はテーマから外れている**: 20 ノードのうち GNN と言えるのは約 8〜9 件（グラフ信号処理・DeepWalk・LINE・Geometric Deep Learning・GCN と GNN のサーベイ・SuperGlue）。残り約 11 件（SLAM、SfM、ScanNet、SuperPoint、LoFTR、音声認識、機械翻訳、拡散モデルのサーベイ等）は、focus に選ばれた SuperGlue（GNN を使う特徴点マッチング）から引用をたどって広がったもの。関係はすべて「引用と年の差から後継と推定」、確信度は一律 0.7。監査基準（テーマ外 1 割以下）に対して約 55% で、**正直に監査すれば不合格**。公開しない
- **R2 の見直し**: 人手監査の前に、生成の質を上げる必要がある（クラス B）。次の作業を R2-3 の前に入れる
  - R2-2b: テーマから外れる原因を直す。focus の選び方（題名に語が入っているだけの論文を避ける）と、引用をたどる範囲（テーマとの関連が弱いノードを入れない）
    - **R2-2b の実装（2026-10-10、`2d83d55` で develop に統合済み）**: `apps/pipeline/src/lineage/theme/topicScope.ts` を追加。(1) seed の順位に「題名がテーマそのものか／手法の一部として使うだけか（with/using/via …）」の重みを掛ける、(2) root は「テーマが主題の seed」→「テーマ内ノードとの edge 数」の順で選ぶ（GNN は SuperGlue → GNN サーベイ）、(3) BFS は「題名・要旨・TL;DR にテーマ語（別名、`theme_aliases.json` の `_topic_terms`、複数形・頭字語を含む）がある」「foundational allowlist」「テーマ内ノード 2 件以上から引用でつながる」のどれかを満たす候補だけを入れる（`--topic-min-support`、`--no-topic-gate`）、(4) 年と引用数だけの推定（`year_cite`）は `citation_heuristic`・`successor`・確信度 0.4 に落とし、`contrasts` は LLM か引用文脈の分類からしか出さない。オフライン評価 `evalTopicDriftCli.ts` で、公開中の成果物に入場条件を当て直すと GNN 20→8、MoE 39→11、ViT 44→34、FlashAttention 15→3 ノード（成果物に残る TL;DR と edge だけで判定するので、実際の再生成より厳しめ）
  - R2-2c: 4 テーマを新しい生成で作り直す（`regen-themes` を dispatch。系譜は fail-closed のままなので公開には出ない）
  - その後に R2-3（人手監査）。私が根拠つきの判定案を作り、ユーザーが確認する
- 残しておく注意: 不完全な取得で作り直したとき（`--allow-incomplete` なし）、前回あった孤立ノードが消えることで「縮んだ」と判定され、公開が止まることがある。安全側に止まるだけなので、今は直さない

- **R2-2c 1 件目（2026-10-10、run 37963889302）**: `Graph Neural Network` を新しい生成で作り直し、本番まで通った。11 ノード・17 edge で、テーマ外は 1 件（ResNet のサーベイ）だけになった。root は GNN のサーベイ。ただし **Groq が `401`（鍵が無効）** で、LLM の分類は 1 件も使えていない。edge はすべて `citation_heuristic`（0.4）。鍵（`PAPERPILOT_GROQ_API_KEY`、2026-05-09 登録）の作り直しが、残り 3 テーマの作り直しと人手監査の前提になる

#### 現在の進捗（2026-12-29）

- `lineage-quality-v1.json`（`as_of` 2027-01-01T14:53:58Z）は会議 14 件（`ready` 10・`unavailable` 4。公開 tier は `blocked` 8・`unaudited` 6）、テーマ 22 件（すべて `ready`。監査済み 4・未監査 18）。監査済みの 4 件は 10-29 と同じ（Flash Attention・Graph Neural Network・Mixture of Experts・Vision Transformer）。公開 manifest は計 1,187 論文（22 テーマ。10-29 は 10 テーマ・444 論文）。
- R2 の経過（関係の質・作り直しの揺れ・速さ）は [41](41-lineage-publication-and-reliability.md) の作業表と #443 の一覧に記録。依頼の流れの速さは [56](56-cloudflare-migration-plan.md)（Cloudflare への移行）で進め、段階 2（Container での影の生成）まで完了（2026-12-23、#858）。段階 3 の影（取り込みの影・ゲート・`cf/shadow` の公開）は稼働中（#964・#999）。段階 4（本番の公開を運用者の公開の仕事にだけ開く）は 2026-12-29 01:19 JST に #1084 の merge で開き、最初の本番公開（Federated Learning、25 論文・127 関係）を 02:12 に済ませた（D-57-41 ★a: Cloudflare の Publisher が develop に App の commit を足し、`pages.yml` が配る。#1082 のコメント）。練習 B は行わないと決めた（D-57-46。戻し方は git の revert）。手順は [57](57-cloudflare-stage3-ingest-gate-release.md)。フォームからの依頼を Cloudflare で作って公開まで進める経路（#1108、57 §19.9）は、2026-12-31 に名指しの 3 件（Meta-Learning・Image Super-Resolution・Domain Adaptation）で合格した。3 件目は無人で、依頼から 11 分 47 秒で見えた。オーナーの承認を受けて、同じ日の 23:34 JST に**新しいテーマの依頼を全部 Cloudflare に切り替えた**（鍵 `theme_route` は `cloudflare`。鍵が無い・読めない・形が違うときは GitHub）。切り替え後の最初の依頼 Knowledge Graph Embedding は、人の手なしで、受付から見えるまで 13 分 22 秒（`2b41d605`）。失敗したときの引き継ぎ・公開の後の拡張版・配信（`pages.yml`）は GitHub Actions のまま。
- 定期実行は GitHub の `schedule` が `lighthouse`・`prod-e2e` の 2 本。Worker の cron（1 日 1 回）が `regen-retry`（毎日）、月曜に `conference-watch`（R3 の新しい回の検知）・`theme-feeds`（R4-3）、問題の集合が変わったときに `alert` を dispatch する（#711）。カタログの自動更新は無い（R3 の残り）。
- 秘密は S2・OpenAlex・Groq の鍵と Pacer・pipeline・ingest のトークンが登録済み。`GH_DISPATCH_PAT` は 2026-12-26 に作り直し（2027-03-26 失効）。
- R2-4（本番での表示・動作の確認）は本番レビュー 1・2 周目（#463、41 の R2-62・63）で済み。未監査テーマの扱い（R2-3、§5 の 2）は未決のまま。§5 の 1（鮮度）も未決で `collect-weekly` は dispatch のみ。この文書の §5 は変えていない。

#### 現在の進捗（2026-10-29）

- `lineage-quality-v1.json` は会議 13 件（`ready` 10・`unavailable` 3）、テーマ 10 件（すべて `ready`、監査済み 4・未監査 6）。監査済みは Flash Attention・Graph Neural Network・Mixture of Experts・Vision Transformer。未監査は Low-Rank Adaptation・Diffusion Models・Contrastive Learning・RLHF・Retrieval-Augmented Generation・Chain-of-Thought Prompting。未監査の成果物は D1 に従い、未監査であることを明示して表示する。
- R2-48〜52 で短い生成結果の段階公開、実行間キャッシュ、S2 取得失敗の遅延再試行を追加（詳細は [41](41-lineage-publication-and-reliability.md)）。新規5テーマは 2026-10-24〜25 に生成され、最初の短い結果の後に拡張された。10-26 に Contrastive Learning と RLHF、10-27 に Chain-of-Thought Prompting、10-29 に Low-Rank Adaptation と Chain-of-Thought Prompting を再生成。公開 manifest は計 444 論文。
- R2-56 は数え方の対比を強い関係にしない規則、R2-57 は S2 の influential+methodology 信号を引用のみの辺に表示する仕様を追加した（詳細とテストは [41](41-lineage-publication-and-reliability.md)）。関係種別や公開基準は変更していない。
- R2-3 の初期パイロットは完了し4テーマを監査済み。残り6テーマは、監査 fixture を整備して監査するか、監査対象外とする理由を決める。R2-4 は実装・データ上は利用可能だが、本番のブラウザー確認は未実施。このメンテナンスでは LLM 鍵や外部 API の疎通を確認していない。

### R3 学会の自動更新（12 月〜2027 年 1 月）

- OpenReview（ICLR・NeurIPS・ICML）の新しい回の検知 → dry-run の差分確認 → 承認後に反映、の流れを作る（`conference-on-demand.yml` を土台にする）
- 前年比のチェック（baseline/ratio）を反映の条件に入れる
- 完了条件: 新しい回が出てから、承認 1 回で一覧に載る

#### R3 の途中経過（2026-10-11、R3-1）

- 前提が変わった: OpenReview の `/notes` は機械からの取得に 403（`ChallengeRequiredError`）を返す（52 §0）。ユーザー決定 D5=A により、**一覧は公式の proceedings（PMLR・ACL Anthology・CVF Open Access・NeurIPS proceedings）から作り、新しい回は OpenReview の `/groups` で検知する**。詳細は 52 §8
- 済み: OpenReview の 403 を `source_blocked`（明示のエラー、件数 0 や縮小と判定しない）にした／PMLR アダプタ（ICML）・CVF の一覧だけのモード（要旨なし）・NeurIPS proceedings の突き合わせ・ACL の 2026 年 XML 形式への対応／各一覧に `source_license.json`（出所・ライセンス・帰属）／`/groups` による新しい回の検知（pending-edition を `pending_approval`・`auto_publish: false` で記録。公開はしない。設定 `data/config/conference-editions-v1.json`、CLI `conference/watch/groupsCli.ts`）
- 一覧: **ACL 2026（2,296 本）を生成**（リポジトリ内の生成器のみで作成、未公開・未 push）。**ICML 2026（PMLR v306、6,552 本）は取得できたが、JS なしの一覧ページの上限 6,000 本で `buildPages` が止まる**。→ R3-2 で解消（下）
- **R3-2（2026-10-11）**: ユーザー決定「JS なしのページを分ける」。`/<conf>/paper-links/` を 1 ページ目のまま残し、2 ページ目以降を `/<conf>/paper-links/<n>/`（1 ページ 3,000 行、3 MiB は 1 ページごと、全体の上限 60,000 本）にした。これで **ICML 2026（6,552 本、3 ページ）をリポジトリに追加**（未 push）。NeurIPS 2026（約 9,200 本）もそのまま載せられる。詳細は 52 §8.5
- 残り: 検知の定期実行（☐ cron の再開はユーザー判断）、pending-edition から承認 1 回で公開する流れ、画面への帰属表示（51 A3・A6）、ICLR・COLM・NeurIPS の一覧の情報源（52 D1・D2）
- **R3-4（2026-10-11）**: 共通の ID が無い公式の一覧（NeurIPS・ICLR の proceedings、ECVA、学会の virtual site）用に、識別子の種類 `conference_site` を足した（要旨は載せない）。**承認 1 回のコマンド** `conference/watch/approveCli.ts --edition <id> [--execute]`（収集 → 表示文 → summary → promote と同じ再生成。commit・公開はしない）を作り、`conference-watch` の Issue の本文をこれに変えた。**ICLR 2025（proceedings.iclr.cc、3,703 本、タイトル・著者・リンクのみ）を生成**（未 push）。ECCV 2026（ECVA にまだ無い）・NeurIPS 2026（papers.nips.cc にまだ無い）・EMNLP 2026（Anthology にまだ無い）は公式の一覧の公開待ち。今すぐ作れる唯一の情報源は virtual site の Downloads の書き出しで、使うかは **52 D6（ユーザー判断）**。詳細は 52 §8.6
- **R3-5（2026-10-11）**: ICLR 2025 の要旨を R2-26 の resolver で補完（arXiv CC0 2,945 本・S2 TLDR 97 本・なし 661 本、3,703 本中）。DBLP の SPARQL（CC0）で OpenReview forum ID を 3,701/3,703 本に対応させ `data/inputs/iclr-2025/external_ids.json` に記録（`/notes` 403・`/groups` に論文 ID なし・S2 に OpenReview 無し）。arXiv が 429 を続けたら止まる安全装置、`--s2-match` の再開の修正、LaTeX を無視したタイトル照合。詳細は 52 §8.6
- **EMNLP 2026（2027-01-01、#1145）**: ACL Anthology に出たので、オーナーの承認を受けて `approveCli.ts --edition emnlp-2026 --execute` で一覧を作った（本会議 2,704 本、全件に要旨、CC BY 4.0）。詳細は 52 §8.6
- 残り（R3-4 後）: 52 D6 の判断、公式の一覧が出た回の承認（ECCV 2026・NeurIPS 2026・CVPR 2027）、COLM（公式の一覧なし）

### R4 検索と使い勝手（R1〜R3 と並行）

- 固定クエリでの検索評価（precision@k・MRR）を作り、順位づけの変更をそれで判断する
- 狭い画面での系譜表示（R2 で公開が始まってから）
- **R4-1（2026-10-11、`d1f6d6e` で develop に統合済み）**: 48 の P0-1〜P0-4 を実装。家系図の本流強調、関係の誤り報告フォーム、BibTeX・CSV・共有 URL、データ日付を追加。詳細は 48 §4。☐ `lineage-feedback` ラベルの作成は残る。
- **R4-2（2026-10-11、`96d6ae4` で develop に統合済み）**: 48 の P0-5 第 1 段、P1-3、P1-5 を実装。系譜内の土台・発展、2 本間の経路、年×被引用表示、カタログ詳細からの系譜リンクを追加。グラフ外候補の取得・表示は未着手。詳細は 48 §4。

- **R4-3（2026-10-11、`a7ded62` で develop に統合済み）**: テーマの新着フィードとコード/HF バッジを実装。現在は5テーマ分の `new-papers.json`・Atom `feed.xml`・`code-links.json` がある。週 1 回（月曜）Worker の見張りが `theme-feeds.yml` を起動する（2026-10-11 設定）。詳細は 48 §4・52 §8.7。
- **データ更新（2026-10-19、origin commit `5348355`）**: 5 テーマの新着フィードと HF キャッシュを更新した。OpenAlex の直近 45 日窓は 2026-09-05〜2026-10-19。新着の採用件数は Flash Attention 0、GNN 21、LoRA 0、MoE 2、ViT 37。ViT は 1,000 件取得・5 ページで `truncated=true` のため、フィードは上限で打ち切られた候補を含まない可能性がある。2026-10-20 にページ上限を 12・credit 予算を 80 に上げた（キーありで 1 日 $1 の枠に十分収まる）。ほかのテーマは `truncated=false`。
- **R4-5（2026-10-12、`1ff3b75`）**: 家系図で論文が多い年を折り返し、狭い画面でも「全体」表示の倍率を保つ。判断・計測・テストは [53](53-ux-audit.md) に記録。

### R5 拡張の判断（2027 年 1〜3 月）

§5 の判断 3〜5 を、R2・R3 の結果を見て決める。

## 4. 構成を変える条件（今はやらない）

| 案 | 始める条件 |
|---|---|
| 独自ドメイン（`/api/*` を同じサイトに置き CORS をなくす） | ログインを入れる、または外部に案内を始める |
| D1（依頼の進捗 API） | テーマ依頼が週 10 件を超える、または状態の問い合わせが要る |
| R2（大きいデータを git の外へ） | `data/` が 1 GB を超える、または clone が遅くて困る |
| ログイン・マルチユーザー | 個人ごとの設定・保存の要望が出る |

## 5. 判断をお願いしたいこと

1. **鮮度**: 学会の定期収集を戻すか（戻すなら頻度と、鍵の登録）。戻さないなら「6 月時点のスナップショット」と明示する
2. **系譜の公開基準**: 人手監査（R2-3）を誰がどれだけやるか。私が根拠を集めて下書きし、最終確認をユーザーがする形を提案する
3. **独自ドメイン**: 取るか（§4）
4. **論文スライド**: 39 で削除した機能を作り直すか
5. **`AGENTS.md`・`.codex/`・Qwen 関係の文書**: 2026-10-11 に削除と決定し、削除した。規約は CLAUDE.md に一本化（絶対ルール 17〜19）
