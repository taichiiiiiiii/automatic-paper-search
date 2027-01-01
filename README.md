# PaperPilot

AI/ML 論文を arXiv / Semantic Scholar / OpenAlex から集め、品質シグナルで絞り込み、**系譜（家系図）として見せる**ツールです。補助出力として CSV / JSON / Slack にも配信できます。

**主な出力:** 14 学会・43,555 本の横断検索と学会別カタログ（静的サイト）。分野（テーマ）の家系図は、サイトのフォームから依頼できます。API（`apps/api`）が検査・重複確認・回数制限をしてから、Cloudflare でテーマの家系図を作ります（できないときは GitHub Actions の `theme-on-demand.yml` が引き継ぎます）。自動の品質検査（artifact hash・strict schema・分類の割合など）を通ったものが「未監査（自動生成）」の印つきで、人が確認した「監査済み」のものは別に示します。検査を通らない結果は公開しません（fail closed）。強い関係（拡張・対比）は、引用文の手がかりから規則で推定した候補で、判定できた件数が少ない分野には、その旨が表示されます。未監査の系譜では、基礎文献リストだけを根拠にした「拡張」は「基礎文献として引用（手法の発展かは未確認）」という控えめな表示にして、強い関係の数には数えません（監査済みの系譜では、人が確認した関係としてそのまま示します）。

> **構成（2027-01-01 時点）:** TypeScript（pnpm workspace）。サイトは Cloudflare Pages（プロジェクト `paperpilot`、https://paperpilot.pages.dev 。2026-10-09 に切替）、テーマ受付の API は Cloudflare Workers（`paperpilot-themes`）です。**利用者からの新しいテーマの依頼は、2026-12-31 23:34（日本時間）から全部 Cloudflare で作っています**（経路のスイッチ `theme_route` は `cloudflare`。スイッチの値が無い・読めないときは GitHub Actions で作ります）。Cloudflare で作れないとき（失敗・混雑・1 日 10 件か 1 か月 100 件の上限・Container が古いとき）は、GitHub Actions が引き継ぎます。論文の少ないテーマを公開の後に大きく作り直す仕事、サイトへの配信（`pages.yml`）、定期の仕事は、今も GitHub Actions が動かします。Cloudflare に実行・定期実行・データを一本化する移行は、オーナーが 2026-12-13 に承認した計画（[`docs/design/56-cloudflare-migration-plan.md`](docs/design/56-cloudflare-migration-plan.md)）で、途中です。段階 1 の全体 Pacer（Semantic Scholar・arXiv に送る前に、本番の Worker で送信間隔の予約を取る道具）は有効です。段階 2（Container による生成。Worker `paperpilot-pipeline`、配備は手動）と段階 3（Publisher による取り込み・検査・公開）は配備済み・有効で、2026-12-31 に試しの 3 件を公開まで通してから、新しいテーマの依頼を全部 Cloudflare に切り替えました（[#1108](https://github.com/taichiiiiiiii/automatic-paper-search/issues/1108)）。今後の計画は [`docs/design/40-post-cutover-roadmap.md`](docs/design/40-post-cutover-roadmap.md)、系譜の公開方針は [`docs/design/41-lineage-publication-and-reliability.md`](docs/design/41-lineage-publication-and-reliability.md)、運用は [`docs/migration/p5-runbook.md`](docs/migration/p5-runbook.md) を見てください。

**今の状態と目標:** 目標は、サイトで新しい分野を入力してから、そのページが見えるまで **5 分以内**で（[`docs/design/54-fast-publish.md`](docs/design/54-fast-publish.md)）、まだ達成できていません。依頼から見えるまでの 2026-12-31 までの実測は、GitHub の経路が 10 分 57 秒と 11 分 30 秒（新しい分野の 2 件）、Cloudflare の経路が 11 分 47 秒・13 分 7 秒・14 分 49 秒（切り替え前の 3 件。人が確かめた待ち時間を除く）と 13 分 22 秒（切り替え後の最初の 1 件）です。短縮の案と Cloudflare 移行での見込みは design 54 と design 56 §3 にあります。公開中のテーマは 21 件（監査済み 4・未監査 17、2027-01-01 時点。正本は [`data/published/lineage-quality-v1.json`](data/published/lineage-quality-v1.json)）です。

**運用の形**（GitHub Actions。workflow は 28 本、下の表）: 定期で動くのは、GitHub の `schedule` で動く Lighthouse と本番 e2e の 2 本と、Worker の cron（毎日 00:30 UTC、`apps/api/src/watchdog/scheduled.ts`）が起動する 4 本（見張りの通知 `alert`、毎日の `regen-retry`、月曜の `conference-watch` と `theme-feeds`）だけです。ほかは手動かフォームから起動します。主な流れ:

- **テーマ生成**（`theme-on-demand.yml`）— 1 テーマだけ作って公開する。フォームからの依頼は Cloudflare で作り、この workflow は、Cloudflare で作れなかった依頼と、まばらな結果の拡張版を受け持つ
- **テーマの一括再生成**（`regen-themes.yml`）— 家系図の規則や形式を変えたときの保守用
- **学会の家系図の再生成**（`conference-lineage-regen.yml`）— 指定した学会を LLM なしで作り直す
- **週次深掘り**（`collect-weekly.yml`）— 収集 → スコア → summary.csv → papers.json → 学会の家系図の全工程
- **毎日の著者ウォッチ**（`collect-daily-watch.yml`）— フォロー中の研究者の新作を Slack に通知する軽い経路（LLM なし）
- **学会カタログの追加**（`conference-on-demand.yml`）— arXiv の自己申告から新しい学会カタログを作る

収集の 2 本（週次・日次）は今は dispatch 専用で、定期では動いていません（最後の実行は 2026-05-29 と 2026-06-02）。

## 特徴

- **5 段のパイプライン**
  - Stage 0: arXiv + Semantic Scholar + OpenAlex から並列に収集
  - Stage 1: ルールでの絞り込み（カテゴリ・日付・除外語・既出）
  - Stage 2: 品質シグナル（venue / citation / author / GitHub Stars / keyword / **follow**）でスコア
  - Stage 3: Embedding 類似度（TypeScript 版では未対応。有効にすると記録して続行）
  - Stage 4: **LLM による並べ替えと日本語要約**（Ollama / Gemini / Claude / Groq）。任意で、出荷済みの設定では無効（`llm.enabled: false`）
- **家系図ビューア** — 分野（テーマ）ごとの家系図（`/themes/?theme=<slug>`）、学会ごとの家系図（`/<学会>/lineage/`）、一論文の Focus View（`/lineage/?paper=<paper_id>`）。自動検査に通った系譜（監査済み・未監査）だけを表示し、落ちたものは「監査待ち」の画面のまま出しません。Focus View が読む pilot index は今は空なので、Focus View で開ける論文はまだありません。テーマの家系図は **LLM を使わず**に作ります（「家系図」の節）。
- **FollowSignal** — 決めた研究者・組織の新作を初日から上位に出します。
- **プラグイン構造** — Source / Signal / Exporter / LLM provider は、決まったインターフェースを実装するだけで足せます。
- **設定で動く** — `data/config/config.yaml` でキーワード・カテゴリ・重み・LLM・フォローする研究者を変えます。
- **秘密の分離** — API キーは環境変数だけに置きます（`config.yaml` に書かない）。
- **冪等** — 既出の論文は seen_ids で除きます。同じ設定で 2 回動かしても重複しません。
- **失敗に強い** — 外部 API が落ちてもその部品だけ飛ばして続けます。失敗は実行履歴に残します。
- **学会横断検索** — トップページでタイトル・著者・タグを 2 文字以上入れると、学会・年・発表種別で絞り込めます。条件付き URL の共有、20 件ずつの表示、ブラウザの「戻る」に対応します。要旨全文・日本語の概念検索は未対応です。索引は `data/published/search-index-v2.json` で、canonical paper ID から学会カタログの該当カードへ移動します。

## 必要環境

- Node.js 22 以上
- pnpm 10.34.6（`package.json` の `packageManager` で固定。corepack で有効にするか `npx --yes pnpm@10.34.6 …`）
- 任意: GitHub Personal Access Token（環境変数 `PAPERPILOT_GITHUB_TOKEN`。GitHub API の上限を 60 → 5,000 req/h に上げる）

Python・uv・Docker はもう使いません。

## セットアップ

```bash
corepack enable                    # 使えなければ npx --yes pnpm@10.34.6 install --frozen-lockfile
pnpm install --frozen-lockfile
cp data/config/.env.example data/config/.env   # 使う API キーだけ埋める（git には入らない）
```

## よく使うコマンド

```bash
# 検証
pnpm exec biome check .
pnpm -r typecheck
pnpm --filter @paperpilot/web build      # apps/web/out に静的書き出し（契約テストの一部が使う）
pnpm -r test

# 収集（Stage 0〜4）
pnpm exec tsx apps/pipeline/src/collect/cli.ts --config data/config/config.yaml
pnpm exec tsx apps/pipeline/src/collect/cli.ts --config data/config/config.yaml --days 3
pnpm exec tsx apps/pipeline/src/collect/cli.ts --config data/config/config.yaml --keyword "diffusion model"
pnpm exec tsx apps/pipeline/src/collect/cli.ts --config data/config/config.yaml --full       # seen_ids を無視
pnpm exec tsx apps/pipeline/src/collect/cli.ts --config data/config/config.yaml --skip-llm   # Stage 4 を飛ばす

# サイトをローカルで見る
pnpm --filter @paperpilot/web dev
```

- `--config` の既定値は `data/config/config.yaml` です。毎日のウォッチ用の設定を使うときだけ `--config data/config/config.daily-watch.yaml` を渡します。
- 出力は `data/inputs/papers_YYYY-MM-DD.{csv,json}` です。同じ日のファイルがあれば上書きせず、`papers_YYYY-MM-DD-HHMMSS.*` という別名で足します。CSV の出力先を学会のフォルダ（`data/inputs/<conf>/`）にしないでください。カタログの道具は素の `papers_YYYY-MM-DD.csv` しか読まないので、別名のファイルは黙って無視されます。

## 学会カタログを作る・更新する

収集元は学会によって使い分けます。arXiv 以外の収集器は出力先を `PAPERPILOT_OUTPUT_ROOT` で受け取ります。

```bash
# arXiv の自己申告（採択の 3〜4 割の部分収録。どの学会でも可）
pnpm exec tsx apps/pipeline/src/conference/arxiv/cli.ts --conference <slug> --venue <TOKEN> \
  --query 'co:"<Conf Year>"' --max 1600 --output-root data/inputs
# OpenReview（ICLR / NeurIPS / ICML の全件、Oral/Spotlight の公式ラベル付き）
PAPERPILOT_OUTPUT_ROOT=data/inputs pnpm exec tsx apps/pipeline/src/conference/openreview/cli.ts \
  --conference iclr-2026 --venue ICLR --venueid "ICLR.cc/2026/Conference"
# CVF Open Access（CVPR / ICCV の全件）
PAPERPILOT_OUTPUT_ROOT=data/inputs pnpm exec tsx apps/pipeline/src/conference/cvf/cli.ts \
  --conference cvpr-2025 --venue CVPR --cvf-id CVPR2025 --oral-arxiv-query 'co:"CVPR 2025"'
# ACL Anthology（ACL / EMNLP / NAACL の全件）
PAPERPILOT_OUTPUT_ROOT=data/inputs pnpm exec tsx apps/pipeline/src/conference/acl/cli.ts \
  --conference acl-2025 --venue ACL --xml-id 2025.acl --oral-arxiv-query 'co:"ACL 2025"'
# PMLR（ICML など。巻番号を指定）
PAPERPILOT_OUTPUT_ROOT=data/inputs pnpm exec tsx apps/pipeline/src/conference/pmlr/cli.ts \
  --conference icml-2026 --venue ICML --volume 306
# 公式サイト（proceedings / ECVA など。対応サイトは conference/site/parsers.ts）
PAPERPILOT_OUTPUT_ROOT=data/inputs pnpm exec tsx apps/pipeline/src/conference/site/cli.ts \
  --conference iclr-2025 --venue ICLR --kind proceedings --site iclr --year 2025

# summary → ページ → 横断検索の索引
pnpm exec tsx apps/pipeline/src/catalog/buildSummaryCli.ts --conference <slug>
pnpm exec tsx apps/pipeline/src/catalog/buildPagesCli.ts        # --conference なしで conferences.json も作り直す
pnpm exec tsx apps/pipeline/src/release/derived/searchIndexCli.ts   # --check で差分検査
# 新しい学会なら、表示名と紹介文を書く（data/config/conference-copy/<slug>.json）
DISPLAY="<Display>" LEDE="<lede>" pnpm exec tsx apps/pipeline/src/conference/scaffold/cli.ts --conference <slug>
```

公開済みより件数・Oral 数が減る、論文が消える、要旨・著者が空になる場合、`buildPagesCli` は何も書かずに止まります。意図した変更だけ `--allow-shrink-for <slug>` で通します。

## 家系図

```bash
# テーマの家系図（LLM は未指定なら off）
pnpm exec tsx apps/pipeline/src/lineage/theme/cli.ts --theme "Vision Transformer" \
  --primary-source openalex
pnpm exec tsx apps/pipeline/src/lineage/theme/generateThemesManifestCli.ts --themes-dir data/published/themes

# 学会（1 回の開催）の家系図。workflow が使う経路で、LLM を使わない
pnpm exec tsx apps/pipeline/src/lineage/conference/editionLineageCli.ts --conference icml-2025
# 学会の家系図（S2 + LLM。arxiv_id が要る。PAPERPILOT_LINEAGE_LLM が未設定なら LLM を使う）
pnpm exec tsx apps/pipeline/src/lineage/conference/buildLineageCli.ts --conference iclr-2026
# 学会の家系図（OpenAlex のみ、LLM 不要。arxiv_id の無い学会向け）
pnpm exec tsx apps/pipeline/src/lineage/conference/buildConferenceLineageCli.ts --conference cvpr-2025
```

- **テーマの家系図は既定で LLM を使いません**（`PAPERPILOT_LINEAGE_LLM` が未設定か `off`。`--lineage-llm on|off` が優先）。関係は Semantic Scholar の引用文・引用の意図、OpenAlex / S2 の参照リスト、題名の版、基礎文献の allowlist から規則で決め、話題の絞り込みに `Xenova/bge-small-en-v1.5`（q8）の埋め込みを使います（`lineage/theme/noLlmRelation.ts`、`topicEmbedding.ts`）。LLM を使うのは `PAPERPILOT_LINEAGE_LLM=on` または `--lineage-llm on` のときだけで、そのときに限り `--llm-strict` が効きます（LLM なしのとき CLI は `ignored` と出します）。LLM を使うときの鍵は `PAPERPILOT_GROQ_API_KEY` を優先し、無ければ `PAPERPILOT_GEMINI_API_KEY` を使います。無料枠なら Groq を勧めます。
- テーマ CLI の主なフラグ: `--theme`（必須）、`--depth`（既定 2）、`--seeds`（既定 8）、`--width`（既定 8）、`--since-year`、`--primary-source`（`s2` / `openalex`、既定 `s2`）、`--llm-strict`（`off` / `ambiguous` / `all`、既定 `off`）、`--lineage-llm`（`on` / `off`）、`--auto-expand`、`--allow-incomplete`（展開の関門と #618 の関門の両方を外す。手元だけ）、`--allow-left-out`（#618 の「OpenAlex が公開済みの論文を返さなかった」関門だけを外す。展開の関門は残る。regen-themes の `allow_left_out` 入力が渡す）。workflow は `--llm-strict ambiguous` も渡しますが、既定の LLM なしでは効きません。失敗の終了コードは 2（引数・入力）、3（辺 0 件）、4（不完全な取得）、5（根拠のある関係の割合が閾値未満）、6（公開済みを隠す・縮める書き換え）。どれも公開済みのファイルを変えません。
- 家系図の JSON は builder だけが作ります。手で編集しません。
- テーマのビューアは「家系図」（年ごとの家系図）と「年×被引用」（横軸に年、縦軸に被引用数の対数）を切り替えられます。辺の色は関係の種別（`supersedes` / `successor` / `extends` / `ablation` / `baseline_only` / `contrasts`）で分かれます。

### Stage 4 をローカルの Ollama で使う（任意）

[Ollama](https://ollama.com) を入れ、モデル（例: `ollama pull qwen2.5:7b`）を取得し、`ollama serve` で起動します。そのあと `data/config/config.yaml` を `llm.enabled: true`・`llm.provider: ollama` にします。

## 設定（`data/config/config.yaml`）

```yaml
search:
  keywords: [large language model, retrieval augmented generation]
  categories: [cs.LG, cs.AI, cs.CL]
  days_back: 7

weights:
  venue: 3.0
  github: 2.0
  citation: 1.5
  author: 1.0
  keyword: 0.5
  embedding: 2.5
  follow: 3.5

llm:
  enabled: false
  provider: ollama   # ollama / gemini / claude / groq
```

実物はもっと項目があります（`sources`・`signals`・`pipeline`・`output`・`incremental` など）。毎日のウォッチ用は `data/config/config.daily-watch.yaml`（LLM・citation なし）です。

## スコアリング

各シグナルを 0〜100 に正規化し、`weights` で重み付けした合計が `total_score` になります。

| シグナル | 出典 | 正規化 |
|---|---|---|
| follow | フォローリスト | 著者一致=100 / 所属一致=50 / 不一致=0 |
| venue | arXiv の comment 欄を正規表現で解析 | Tier1=100 / Tier2=80 / Tier3=60 / Workshop=30 |
| citation | Semantic Scholar `/paper/batch` | `min(citations_per_day / saturation, 1) × 100` |
| author | Semantic Scholar `/author/batch` | `min(h_index / 50, 1) × 100` |
| github | 対応表 → GitHub 検索 → Stars | `log(stars+1) / log(10001) × 100` |
| keyword | タイトル・要旨のキーワード一致 | `min(match_count / 3, 1) × 100` |

Stage 4 を有効にすると、さらに `llm_relevance`（1..5）で並べ替えます。

## 公開と API

- **サイト:** `apps/web`（Next.js の静的書き出し）を Cloudflare Pages に出します。`pages.yml` → `pages-release.yml` が validate → build → publish（鮮度確認・deploy・smoke を 1 ジョブで）→ record の順に進め、検証した exact SHA だけを公開します。テーマのデータだけの変更は `fast-publish`（読者を守る検査だけを公開前に流し、全検査は公開後に並行）で出します。戻すときは develop で revert し、同じ `pages.yml` で出し直します。`pages-rollback.yml`（作り直さず、記録済みのデプロイに戻す）は本番で未確認の予備です。
- **API:** `apps/api`（Hono on Cloudflare Workers。本番の Worker 名は `paperpilot-themes`）。`POST /api/themes`（テーマ依頼）、`GET /api/themes/status?request_id=<id>`（依頼の進み具合。失敗・取消を画面に知らせる）、`GET /api/health`（受付状態の確認）。KV の `accepting` で受付を止められ、`origin_allowlist` で呼び出し元を絞ります。回数制限は Durable Object で正確に数えます（IP ごとに 5 件/時、全体で 10 件/時・40 件/日）。
- **旧 URL:** GitHub Pages には転送ページ（`legacy/redirect/`、`legacy-redirects.yml`）を置き、クエリと `#` を保って新しい URL に送ります。
- 本番の値は `packages/core/src/site/config.ts` にあります（Pages プロジェクト `paperpilot`、公開 origin `https://paperpilot.pages.dev`）。テーマのページは `/themes/?theme=<slug>` で、ブラウザー側で描きます。

## GitHub Actions

| workflow | 起動 | 内容 |
|---|---|---|
| `tests.yml` | PR、`develop`/`main` への push、手動 | Python が残っていないか、Biome、typecheck、本番 Worker の `wrangler deploy --dry-run`（`PublisherPointer` の entrypoint があり、Pages の Function のコードが無いこと。#1025）、web build、全テスト、bundle 検証 |
| `data-audit.yml` | 家系図 JSON・監査コードの push/PR（パス指定）、手動 | テーマ seed と家系図の品質監査 |
| `e2e.yml` | `apps/web`・`apps/api`・`packages/core`・`data/published` などの push/PR（`develop`）、手動 | Playwright（Chromium・WebKit・Firefox）と依頼フォームの結合テスト |
| `lighthouse.yml` | `apps/web` などの push/PR、毎週月曜 02:00 UTC、手動 | Lighthouse CI（デスクトップ・モバイル）。明確な後退は失敗させる |
| `container-image.yml` | パイプラインの image に触る PR（パス指定）、手動 | design 56 段階 2。GitHub の runner で `docker/pipeline/Dockerfile` を build し、秘密が入っていないこと・非 root で動くこと・ネットワークなしで CLI と埋め込みモデルが読めることを確かめる（image を push はしない） |
| `pages.yml` | `develop` の公開対象の push、手動 | `pages-release.yml` を呼ぶ |
| `pages-release.yml` | 呼び出し専用 | Cloudflare Pages への公開（validate → build → publish → record、data-only は `fast-publish`）と記録 |
| `pages-rollback.yml` | 手動（`ROLLBACK` 確認） | 記録済みのデプロイに戻す（対象を確かめ、待ちの公開を取り消してから `pages-rollback-apply.yml` を呼ぶ） |
| `pages-rollback-apply.yml` | 呼び出し専用（`pages-rollback.yml`） | ロールバック本体（切り替え → smoke → 記録）。`pages-release.yml` と同じ列で順番に動く |
| `cf-shadow-preview.yml` | 手動のみ（`develop` から。`confirm: cf-shadow`） | 段階 3 の影の版を Pages の preview `cf-shadow`（`https://cf-shadow.paperpilot.pages.dev`）で見る（#1025）。`deploy`・`stop`・`cleanup` の 3 つ。本番の Pages と同じ列で順番に動き、本番の設定と応答が前後で同じことを確かめて終わる。終わりは `cleanup` |
| `prod-e2e.yml` | 公開し得る workflow の完了後（`workflow_run`）、毎週月曜 03:40 UTC、手動 | 本番サイトをブラウザーで読み取りだけの smoke。失敗は `alert.yml` に知らせる |
| `alert.yml` | Worker の cron が問題の集合が変わったときに dispatch、手動 | 見張り用の Issue を開く・コメントする・閉じる |
| `collect-weekly.yml` | 手動 | 週次の深掘り収集 → 候補 → promote → 公開 |
| `collect-daily-watch.yml` | 手動 | 著者ウォッチ → Slack 通知 → 状態をコミット |
| `regen-themes.yml` | 手動（`regen-retry.yml` からも） | テーマの一括再生成 |
| `regen-retry.yml` | Worker の cron が毎日 dispatch、手動 | LLM の上限で劣化したテーマを `regen-themes.yml` で作り直す（既定の LLM なしでは対象が無い） |
| `theme-on-demand.yml` | Worker が dispatch（Cloudflare で作れなかった依頼・拡張版）、手動 | 1 テーマ生成 → promote → 公開 → 拡張版 |
| `theme-feeds.yml` | Worker の cron が月曜に dispatch、手動 | 各テーマの新着論文（OpenAlex）とコード・HF バッジの付属ファイルを更新 |
| `conference-on-demand.yml` | 手動 | 新しい学会カタログ → promote → 公開 |
| `conference-watch.yml` | Worker の cron が月曜に dispatch、手動 | OpenReview で新しい回を検知し、承認待ちの Issue を開く（公開はしない） |
| `conference-lineage-regen.yml` | 手動 | 指定した学会の家系図を LLM なしで作り直し → promote → 公開 |
| `pipeline-deploy.yml` | 手動、と `develop` への push（image か pipeline Worker の元を変えたものだけ。repo の変数 `PAPERPILOT_PIPELINE_AUTO_DEPLOY` が `on` のときだけ） | design 56 段階 2・design 57 §19.6 PR-b（#1043）。GitHub の runner で pipeline Worker（`paperpilot-pipeline`、Container つき）を deploy する。動いている Container（push では運用者の測定の窓も）が終わるまで待ち、配った後に版と commit・image を確かめ、失敗は issue で知らせる。secret を写すのは手動のときだけ。何も有効にしない |
| `pipeline-prune-images.yml` | 手動のみ（`develop` だけで動く） | #1049。pipeline の古い Container image を registry から消す。既定は一覧だけ（dry run）で、`delete` を入れたときだけ消す。`pipeline-deploy.yml` と同じ environment・Cloudflare token（権限は増やさない。GitHub の `actions: read` だけ足し、deploy の run が動いている・待っている間は何も消さない。concurrency group は deploy と別）。何を残すかは `apps/pipeline/src/containerImages/prunePlan.ts` |
| `pacer-measure.yml` | 手動のみ | design 56 段階 1 の使い捨ての測定。公開済みの 1 テーマを全体 Pacer の on/off で作り直し、Semantic Scholar・arXiv の送信間隔と出力を比べる（公開はしない。段階 1 の測定が済んだら削除） |
| `snapshot-capture.yml` | 手動のみ | design 56 段階 2 の受け入れ (1)（#849）。監査済みテーマの外部 API の答えを固めて（offline snapshot）、runner でネットワークなしに再生し、出力がバイト単位で同じかを確かめる。`upload=true` のときは pipeline Worker を通して非公開の R2 に置く（公開はしない） |
| `s2-store-fill.yml` | 手動のみ | よく引用される論文の参考文献リストを Semantic Scholar から夜（UTC 14〜20 時）に取り、非公開の R2 に置く（#1161、設計 54 §3.12）。公開はしない。pipeline Worker の受け口が閉じている間（既定）は何も取らずに止まる。`mode=purge` で置いたものを全部消す |
| `legacy-redirects.yml` | 手動（`REDIRECT` 確認） | 旧 GitHub Pages に転送サイトを出す |
| `stage0-s2-probe.yml` | 手動のみ（`apps/s2-probe/scripts/stage0-probe.mjs` から） | design 56 段階 0 の S2 送信元実験（GitHub runner 側）。使い捨てで、段階 0 が終わったら削除する |

GitHub の `schedule` を持つのは `lighthouse.yml`・`prod-e2e.yml` の 2 本です。Worker の cron（毎日 00:30 UTC。`apps/api/wrangler.jsonc` の `triggers.crons`、`apps/api/src/watchdog/scheduled.ts`）は、見張りの結果が変わったときに `alert.yml`（同じ問題が続く間は 7 日ごとにも）、毎日 `regen-retry.yml`、月曜（UTC）に `conference-watch.yml` と `theme-feeds.yml` を dispatch します（GitHub の `schedule` は数時間遅れ、60 日動かないと止まるため）。カタログは自動では更新されません。

収集の 2 本は `--fail-on-errors` で動きます（取得元や出力の失敗、不完全なキーワードで exit 1）。シグナルの劣化は失敗にせず、実行履歴の `degraded_signals` に残します。daily-watch は失敗した run でも出力・`data/state/seen_ids.daily.json`・`data/state/run_history.daily.jsonl` をコミットします（コミットしないと同じ論文を再通知するため）。weekly は失敗時に `data/state/run_history.jsonl` を artifact に残します。

### Secrets

登録は `gh secret list` と `gh secret list --env <環境名>`（`cloudflare-pages-deploy`・`cloudflare-pipeline-deploy`）で確かめられます（下は 2026-12-31 時点）。未登録のものは、workflow が参照するだけの secret です（「任意」のものは空なら使わない）。

| 名前 | 用途 | 登録 |
|---|---|:--:|
| `PAPERPILOT_GROQ_API_KEY` | Groq（家系図の関係分類。テーマは `PAPERPILOT_LINEAGE_LLM=on` のときだけ読む。`collect-weekly` は旧名 `GROQ_API_KEY` も予備として読む） | ✅ |
| `PAPERPILOT_S2_API_KEY` | Semantic Scholar（`collect-weekly`・`conference-lineage-regen` は旧名 `S2_API_KEY` も予備として読む） | ✅ |
| `PAPERPILOT_OPENALEX_API_KEY` | OpenAlex の無料 API キー（https://openalex.org/settings/api）。`Authorization: Bearer` で送る。1 日の予算がキーなし $0.10 から $1 に増える。テーマ家系図・週次/日次収集・新着フィードで使う。キーなしでも動くが、予算が尽きると OpenAlex をその実行中は止め、Semantic Scholar に切り替える（ログ行 `openalex budget: …`） | ✅ |
| `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` | Pages の公開・戻し・影の preview `cf-shadow`（`cf-shadow-preview`）（environment `cloudflare-pages-deploy` に置く） | ✅ |
| `PAPERPILOT_PACER_TOKEN` | 全体 Pacer（design 56 段階 1）の認証トークン。本番の Worker の secret `PACER_TOKEN` と同じ値。変数 `PAPERPILOT_PACER_URL` と両方あるときだけ、`theme-on-demand`・`regen-themes`・`collect-weekly`・`conference-lineage-regen`・`pacer-measure` が Semantic Scholar・arXiv に送る前に本番の Worker で予約を取る（無ければ run の中の pacer だけで動く）。`pipeline-deploy.yml` は pipeline Worker の `PACER_TOKEN` に写す | ✅ |
| `PAPERPILOT_PIPELINE_TOKEN` | pipeline Worker（`paperpilot-pipeline`）の `/api/pipeline/*` の bearer。`pipeline-deploy.yml` が Worker の secret `PIPELINE_TOKEN` に写す（値は stdin だけ）。`snapshot-capture.yml` も snapshot を置くときに読む | ✅ |
| `CLOUDFLARE_PIPELINE_DEPLOY_TOKEN` | `paperpilot-pipeline` の deploy（environment `cloudflare-pipeline-deploy` に置く。`pipeline-deploy.yml`・`pipeline-prune-images.yml`。無ければ deploy と削除の前に止まる） | ✅ |
| `PAPERPILOT_INGEST_TOKEN` | 段階 3 の取り込みの影と P の再生の知らせの bearer。Worker `paperpilot-themes` の secret `PUBLISHER_INGEST_TOKEN` と同じ値。`regen-themes`・`theme-feeds`・`collect-weekly`（変数 `PAPERPILOT_INGEST_SHADOW` が `on` のとき）と `theme-on-demand`・`conference-on-demand`・`conference-lineage-regen`（変数 `PAPERPILOT_REPLAY_SHADOW` が `on` のとき）が使う | ✅ |
| `PAPERPILOT_GEMINI_API_KEY` | 家系図の予備の分類器（任意） | 未登録 |
| `GEMINI_API_KEY` / `CLAUDE_API_KEY` | 週次収集の Stage 4（任意） | 未登録 |
| `OPENALEX_EMAIL` | `PAPERPILOT_OPENALEX_EMAIL`（連絡先。OpenAlex は polite pool を廃止したので送らない。任意） | 未登録 |
| `GH_PAT` | daily-watch の push（無ければ `github.token`） | 未登録 |
| `SLACK_WEBHOOK_URL` | 通知と失敗通知 | 未登録 |
| `LHCI_GITHUB_APP_TOKEN` | Lighthouse（任意） | 未登録 |

リポジトリの変数は `gh variable list` で確かめられます（secret ではないので値も見えます）。

| 名前 | 用途 | 登録 |
|---|---|:--:|
| `PAPERPILOT_PACER_URL` | 全体 Pacer の Worker の origin（`https`）。上の `PAPERPILOT_PACER_TOKEN` と組で使う | ✅ |
| `PAPERPILOT_ARXIV_HTML` | arXiv の HTML から引用文を取るか（`on`） | ✅ |
| `PAPERPILOT_CROSSREF_REFERENCES` | Crossref で参考文献を補うか（`on`。テーマの家系図だけ） | ✅ |
| `PAPERPILOT_DBLP_VENUES` | DBLP で venue を直すか（`on`。テーマの家系図だけ） | ✅ |
| `PAPERPILOT_INGEST_SHADOW` | 段階 3 の取り込みの影のスイッチ。ちょうど `on` のときだけ `regen-themes`・`theme-feeds`・`collect-weekly` の `ingest-shadow` job が動く | ✅ |
| `PAPERPILOT_REPLAY_SHADOW` | 段階 3 の P の再生の知らせのスイッチ。ちょうど `on` のときだけ `theme-on-demand`・`conference-on-demand`・`conference-lineage-regen` の `ingest-shadow` job が動く | ✅ |

未登録の `PAPERPILOT_ARXIV_HTML_MAX_FETCHES`・`PAPERPILOT_GROQ_RPM`・`PAPERPILOT_LINEAGE_LLM`・`PAPERPILOT_S2_DESCENDANT_SEARCH` は、workflow が参照するだけの任意の変数です（空なら CLI の既定値。`PAPERPILOT_LINEAGE_LLM` は既定で `off`）。

## ディレクトリ構成

```
automatic-paper-search/
├── apps/
│   ├── web/          # Next.js 静的書き出し（Cloudflare Pages）
│   ├── api/          # Hono on Cloudflare Workers（テーマ依頼 API・見張りの cron）
│   ├── pipeline/     # 収集（collect/）、学会収集器（conference/）、カタログ（catalog/）、
│   │                 # 家系図（lineage/）、公開道具（release/）
│   └── s2-probe/     # design 56 段階 0 の使い捨ての実験（終わったら削除）
├── packages/core/    # 共有のデータ形式・zod スキーマ・データ配置の切替・slug・identity・site 設定
├── schemas/          # JSON Schema（正本）
├── data/
│   ├── published/    # サイトが配信する JSON（conferences.json、search-index-v2.json、<学会>/、themes/、
│   │                 # lineage-quality-v1.json）
│   ├── state/        # seen_ids*.json、run_history*.jsonl、lineage-cache/（API のキャッシュ・regen-pending.json）、
│   │                 # conference-watch/、hf-papers/、identity-coverage-v1.json
│   ├── inputs/       # 収集器の CSV/JSON
│   └── config/       # config.yaml、config.daily-watch.yaml、denylist・alias、.env.example、conference-copy/
├── legacy/redirect/  # 旧 GitHub Pages の転送サイト
├── docs/             # design/（設計書 40〜56）、migration/（移行の記録と運用）、audit/（監査の記録）、policy/
└── .github/          # workflows/（28 本）、actions/setup-pnpm/
```

## 拡張ポイント

- **Source:** `apps/pipeline/src/collect/sources/source.ts` の `Source` を実装し、`collect/runner.ts` の `buildSources()` に登録
- **Signal:** `collect/signals/signal.ts` の `BaseSignal` を継承して `enrichOne()` か `enrichBatch()` を実装し、`buildSignals()` に登録
- **Exporter:** `collect/exporters/exporter.ts` の `Exporter` を実装し、`buildExporters()` に登録
- **LLM provider:** `collect/llm/provider.ts` の `LLMProvider` を `lineage/llm/` に実装し、`collect/runtime/llmProvider.ts`（収集の Stage 4）と `lineage/shared/providerFactory.ts`（家系図）に登録

開発のルールは [`CLAUDE.md`](CLAUDE.md)、設計は [`docs/design/`](docs/design/) を見てください。

## ライセンス

コードは MIT（[`LICENSE`](LICENSE)）。`data/` のデータは MIT の対象ではなく、各出典のライセンスに従います（[`NOTICE.md`](NOTICE.md)、[`data/README.md`](data/README.md)）。削除・訂正の依頼と脆弱性の報告は非公開の窓口へ（[`SECURITY.md`](SECURITY.md)）。
